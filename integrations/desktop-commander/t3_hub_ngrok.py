"""Narrow HTTPS/ngrok ingress for T3. OAuth approval is loopback-only.

The gateway never substitutes an administrator token. SAH issues and verifies
its own MCP client sessions. Only sessions exchanged through this gateway
are admitted on its public MCP route.
"""
import base64
import collections
import hashlib
import hmac
import html
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import tempfile
import threading
import time
import urllib.parse

PUBLIC_PORT = 43976
APPROVAL_PORT = 43977
INSPECTOR_PORT = 43978
MAX_BODY = 2 * 1024 * 1024
MAX_SMALL = 256 * 1024
META = {"/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-authorization-server"}
REG = "/oauth/mcp/register"
AUTH = "/oauth/mcp/authorize"
TOKEN = "/oauth/mcp/token"
APPROVAL = "/oauth/mcp/approval"
DECISION = "/oauth/mcp/decision"
DOMAIN_RE = re.compile(r"(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+")
NGROK_SUFFIXES = (".ngrok-free.app", ".ngrok-free.dev", ".ngrok.app", ".ngrok.dev", ".ngrok.io")


def domain_name(value, allow_custom=False):
    value = value.strip().lower()
    if value.startswith("https://"):
        value = value[8:]
    value = value.rstrip("/")
    if not DOMAIN_RE.fullmatch(value) or re.fullmatch(r"[0-9.]+", value) or (not allow_custom and not value.endswith(NGROK_SUFFIXES)):
        raise ValueError("Use an exact HTTPS DNS hostname, without /mcp")
    return value


def callback_ok(value, allow_response=False):
    if not isinstance(value, str) or len(value) > 4096:
        return False
    u = urllib.parse.urlsplit(value)
    return (u.scheme == "https" and u.netloc == "chatgpt.com" and not u.fragment
            and (allow_response or not u.query)
            and (u.path == "/connector_platform_oauth_redirect"
                 or re.fullmatch(r"/connector/oauth/[A-Za-z0-9_-]{1,200}", u.path) is not None))


def secure_save(path, data):
    fd, name = tempfile.mkstemp(dir=str(path.parent), prefix=".ngrok-")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, separators=(",", ":"))
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


class TokenLedger:
    def __init__(self, file, domain):
        self.file = file
        self.domain = domain
        self.lock = threading.Lock()
        try:
            st = file.lstat()
            if file.resolve() != file or not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077 or st.st_nlink != 1 or st.st_size > 65536:
                raise ValueError("Unsafe ngrok token ledger")
            data = json.loads(file.read_text())
            self.entries = data if isinstance(data, dict) else {}
        except FileNotFoundError:
            self.entries = {}

    def digest(self, token):
        return hashlib.sha256((self.domain + "\0" + token).encode()).hexdigest()

    def allows(self, token):
        with self.lock:
            return isinstance(token, str) and self.entries.get(self.digest(token), 0) > time.time()

    def add(self, token, ttl):
        with self.lock:
            now = time.time()
            entries = {k: v for k, v in self.entries.items()
                       if isinstance(v, (int, float)) and v > now}
            if len(entries) >= 128:
                raise ValueError("Too many sessions. Revoke old clients and reset the local ledger.")
            entries[self.digest(token)] = now + min(30 * 86400, max(1, int(ttl)))
            secure_save(self.file, entries)
            self.entries = entries


class Gateway:
    def __init__(self, domain, state, backend_port=43973, public_port=PUBLIC_PORT,
                 approval_port=APPROVAL_PORT, allow_custom_domain=False):
        self.domain = domain_name(domain, allow_custom=allow_custom_domain)
        self.origin = "https://" + self.domain
        self.backend_port = backend_port
        self.ledger = TokenLedger(state / "token-hashes.json", self.domain)
        self.pending = {}
        self.rates = collections.defaultdict(collections.deque)
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(12)
        self.public = self.server(public_port, False)
        try:
            self.local = self.server(approval_port, True)
        except BaseException:
            self.public.server_close()
            raise
        self.local_origin = "http://127.0.0.1:" + str(self.local.server_port)
        self.threads = []

    def server(self, port, local):
        gateway = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            server_version = "T3-Hub"
            sys_version = ""

            def setup(self):
                super().setup()
                self.connection.settimeout(20)

            def log_message(self, *_):
                pass  # OAuth codes, tokens and pairing codes never enter access logs.

            def do_GET(self):
                gateway.handle(self, local)

            def do_POST(self):
                gateway.handle(self, local)

            def do_DELETE(self):
                gateway.handle(self, local)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        server.daemon_threads = True
        return server

    def start(self):
        for server in (self.public, self.local):
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            self.threads.append(thread)

    def close(self):
        for server in (self.public, self.local):
            server.shutdown()
            server.server_close()

    def upstream(self, method, target, body=None, extra=None, timeout=180):
        conn = http.client.HTTPConnection("127.0.0.1", self.backend_port, timeout=timeout)
        headers = {"Host": self.domain, "X-Forwarded-Proto": "https",
                   "X-Forwarded-Host": self.domain, "Accept-Encoding": "identity"}
        headers.update(extra or {})
        try:
            conn.request(method, target, body=body, headers=headers)
            return conn, conn.getresponse()
        except BaseException:
            conn.close()
            raise

    def small(self, method, target, body=None, content_type="application/json"):
        conn, response = self.upstream(method, target, body,
                                      {"Content-Type": content_type} if body is not None else {},
                                      timeout=15)
        try:
            data = response.read(MAX_SMALL + 1)
            if len(data) > MAX_SMALL:
                raise ValueError("Oversized OAuth response")
            return response.status, dict(response.getheaders()), data
        finally:
            conn.close()

    def send(self, h, status, body=b"", headers=None, content_type="text/plain; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode()
        h.send_response(status)
        h.send_header("Content-Type", content_type)
        h.send_header("Content-Length", str(len(body)))
        h.send_header("Cache-Control", "no-store")
        h.send_header("Referrer-Policy", "no-referrer")
        h.send_header("X-Content-Type-Options", "nosniff")
        h.send_header("X-Frame-Options", "DENY")
        h.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        h.send_header("Connection", "close")
        for k, v in (headers or {}).items():
            if k.lower() in {"location", "www-authenticate", "allow", "retry-after"}:
                h.send_header(k, v)
        h.end_headers()
        h.close_connection = True
        if body:
            h.wfile.write(body)

    def json(self, h, status, obj, headers=None):
        self.send(h, status, json.dumps(obj).encode(), headers, "application/json")

    def page(self, h, title, body, status=200):
        self.send(h, status, """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sphere Agent Hub</title><style>
body{font:16px system-ui,sans-serif;max-width:600px;margin:60px auto;padding:0 24px;color:#20242b}
h1{font-size:25px}p{line-height:1.55}label{display:block;margin:18px 0}
input,select,button{font:inherit;padding:9px;max-width:100%}
input[type=password]{width:95%}button{background:#20344e;color:white;border:0;border-radius:7px}
small{overflow-wrap:anywhere;color:#555}a{color:#175aab}
</style><h1>""" + html.escape(title) + "</h1>" + body + "</html>", content_type="text/html; charset=utf-8")

    def body(self, h, limit=MAX_BODY):
        lengths = h.headers.get_all("Content-Length", [])
        if h.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,9}", lengths[0]):
            raise ValueError("Content-Length required")
        n = int(lengths[0])
        if n > limit:
            raise ValueError("Request too large")
        data = h.rfile.read(n)
        if len(data) != n:
            raise ValueError("Incomplete body")
        return data

    def limit(self, key, count):
        with self.lock:
            q = self.rates[key]
            now = time.monotonic()
            while q and q[0] < now - 60:
                q.popleft()
            if len(q) >= count:
                return False
            q.append(now)
            return True

    def handle(self, h, local):
        try:
            host = h.headers.get_all("Host", [])
            required = self.local_origin.split("//", 1)[1] if local else self.domain
            if host != [required]:
                return self.send(h, 421, "Host not allowed")
            if len(h.path) > 8192 or not h.path.startswith("/") or h.path.startswith("//") or "\\" in h.path:
                return self.send(h, 400, "Invalid request path")
            path = urllib.parse.urlsplit(h.path)
            if path.scheme or path.netloc or path.fragment or "%" in path.path:
                return self.send(h, 400, "Invalid request path")
            if local:
                return self.approve(h, path)
            if not self.slots.acquire(blocking=False):
                return self.send(h, 429, "Busy", {"Retry-After": "2"})
            try:
                return self.public_request(h, path)
            finally:
                self.slots.release()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            h.close_connection = True
        except (ValueError, KeyError, TypeError, json.JSONDecodeError):
            self.send(h, 400, "Request refused")
        except Exception:
            self.send(h, 502, "Local gateway request failed")

    def public_request(self, h, path):
        p = path.path
        if p == "/mcp" and not path.query and h.command in ("GET", "POST", "DELETE"):
            return self.mcp(h)
        if p in META and not path.query and h.command == "GET":
            status, headers, body = self.small("GET", p)
            if status != 200:
                return self.send(h, 502, "OAuth metadata unavailable")
            data = json.loads(body)
            if p.endswith("authorization-server"):
                if (data.get("issuer") != self.origin or data.get("authorization_endpoint") != self.origin + AUTH
                    or data.get("token_endpoint") != self.origin + TOKEN or data.get("registration_endpoint") != self.origin + REG):
                    return self.send(h, 502, "OAuth issuer mismatch")
            elif data.get("resource") != self.origin + "/mcp" or data.get("authorization_servers") != [self.origin]:
                return self.send(h, 502, "OAuth resource mismatch")
            return self.json(h, 200, data)
        if p not in (REG, AUTH, TOKEN):
            return self.send(h, 404, "Not exposed")
        if not self.limit(p, 60):
            return self.send(h, 429, "Try again later", {"Retry-After": "60"})
        if p == REG and h.command == "POST" and not path.query:
            data = json.loads(self.body(h, 32 * 1024))
            redirects = data.get("redirect_uris", [])
            if (not isinstance(redirects, list) or not redirects or len(redirects) > 5
                    or not all(callback_ok(r) for r in redirects)):
                return self.json(h, 400, {"error":"invalid_redirect_uri", "error_description":"Only ChatGPT callbacks are allowed"})
            status, _, body = self.small("POST", REG, json.dumps(data).encode())
            return self.send(h, status, body, content_type="application/json")
        if p == TOKEN and h.command == "POST" and not path.query:
            data = self.body(h, 32 * 1024)
            fields = urllib.parse.parse_qs(data.decode(), strict_parsing=True, max_num_fields=20)
            if (fields.get("grant_type") != ["authorization_code"] or len(fields.get("redirect_uri", [])) != 1
                    or not callback_ok(fields["redirect_uri"][0])):
                return self.json(h, 400, {"error":"invalid_request"})
            status, _, body = self.small("POST", TOKEN, data, "application/x-www-form-urlencoded")
            if status == 200:
                token = json.loads(body)
                if token.get("token_type") != "Bearer" or not isinstance(token.get("access_token"), str):
                    return self.send(h, 502, "Unexpected token response")
                self.ledger.add(token["access_token"], token["expires_in"])
            return self.send(h, status, body, content_type="application/json")
        if p == AUTH and h.command == "GET":
            fields = urllib.parse.parse_qs(path.query, strict_parsing=True, max_num_fields=20)
            if any(len(v) != 1 for v in fields.values()):
                return self.send(h, 400, "Duplicate authorization field")
            auth = {k: v[0] for k, v in fields.items()}
            if not callback_ok(auth.get("redirect_uri")):
                return self.send(h, 400, "Only ChatGPT callbacks are allowed")
            status, headers, _ = self.small("GET", h.path)
            loc = headers.get("location") or headers.get("Location") or ""
            if status != 302 or not loc.startswith("/connect-agent?"):
                if status == 302 and callback_ok(loc, True):
                    return self.send(h, 302, headers={"Location": loc})
                return self.send(h, 400, "SAH rejected the authorization request")
            status, _, body = self.small("POST", APPROVAL, json.dumps(auth).encode())
            detail = json.loads(body)
            if status != 200 or detail.get("redirectTo") or detail.get("environmentHost") != self.domain:
                return self.send(h, 400, "Authorization request could not be verified")
            ticket = secrets.token_urlsafe(32)
            with self.lock:
                now = time.monotonic()
                self.pending = {k:v for k,v in self.pending.items() if v["expires"] > now}
                if len(self.pending) >= 24:
                    return self.send(h, 429, "Too many pending authorizations")
                self.pending[ticket] = {"auth": auth, "detail": detail, "expires": now + 300}
            link = self.local_origin + "/approve?ticket=" + ticket
            return self.page(h, "Approve on your Mac",
                "<p>This request must be approved on the Mac running Sphere Agent Hub. "
                "Open this page on that Mac. The approval screen is not exposed through ngrok.</p>"
                '<p><a href="' + html.escape(link, quote=True) + '">Continue to local approval</a></p>'
                "<p>Only continue if you just started this connection from ChatGPT.</p>")
        return self.send(h, 405, "Method not allowed")

    def approve(self, h, path):
        if path.path != "/approve":
            return self.send(h, 404, "Not found")
        if h.command == "GET":
            params = urllib.parse.parse_qs(path.query, max_num_fields=3)
            ticket = params.get("ticket", [""])[0]
            with self.lock:
                entry = self.pending.get(ticket)
                if not entry or entry["expires"] <= time.monotonic():
                    return self.send(h, 404, "Expired approval")
                csrf = secrets.token_urlsafe(32)
                entry["csrf"] = csrf
                detail = entry["detail"]
                target = entry["auth"]["redirect_uri"]
            return self.page(h, "Authorize Sphere Agent Hub",
                "<p>App: <strong>" + html.escape(detail.get("clientName","")) + "</strong> (self-declared)</p>"
                "<p>Callback: <small>" + html.escape(target) + "</small></p>"
                "<p>Public endpoint: " + html.escape(self.origin) + "</p>"
                "<p>Only approve the ChatGPT connection you just started. Generate a one-time pairing code "
                "in your local Terminal with <code>t3-hub pairing</code>.</p>"
                '<form method="post" action="/approve">'
                '<input type="hidden" name="ticket" value="' + html.escape(ticket, quote=True) + '">'
                '<input type="hidden" name="csrf" value="' + html.escape(csrf, quote=True) + '">'
                '<label>Access <select name="access"><option value="read-only">Read only</option>'
                '<option value="approval-required">Supervised (requires approval)</option></select></label>'
                '<label>Local pairing code <input type="password" name="code" autocomplete="off" required maxlength="512"></label>'
                '<button name="decision" value="approve">Approve</button> '
                '<button name="decision" value="deny" formnovalidate>Reject</button></form>')
        if h.command != "POST" or path.query or h.headers.get("Origin") != self.local_origin:
            return self.send(h, 403, "Local approval only")
        fields = urllib.parse.parse_qs(self.body(h, 8192).decode(), max_num_fields=8)
        if any(len(v) != 1 for v in fields.values()):
            return self.send(h, 400, "Invalid form")
        f = {k:v[0] for k,v in fields.items()}
        with self.lock:
            ticket = f.get("ticket", "")
            entry = self.pending.get(ticket)
            if not entry or entry["expires"] <= time.monotonic() or not hmac.compare_digest(f.get("csrf",""), entry.get("csrf","missing")):
                return self.send(h, 403, "Expired or invalid approval")
            if f.get("decision") == "deny":
                decision = {"_tag":"deny"}
            elif f.get("decision") == "approve" and f.get("access") in ("read-only","approval-required") and 0 < len(f.get("code","")) <= 512:
                decision = {"_tag":"pairing-code","access":f["access"],"code":f["code"]}
            else:
                return self.send(h, 400, "Invalid approval")
            del self.pending[ticket]  # one use; a failed code requires a fresh OAuth flow.
        status, _, body = self.small("POST", DECISION,
            json.dumps({"authorization":entry["auth"],"decision":decision}).encode())
        result = json.loads(body)
        target = result.get("redirectTo")
        if status != 200 or not callback_ok(target, True):
            return self.page(h, "Approval not completed",
                "<p>The code was rejected or expired. Start a new sign-in from ChatGPT and generate a fresh pairing code.</p>")
        return self.send(h, 303, headers={"Location":target})

    def mcp(self, h):
        auth = h.headers.get_all("Authorization", [])
        if len(auth) != 1 or not auth[0].startswith("Bearer ") or not self.ledger.allows(auth[0][7:]):
            return self.send(h, 401, "Authentication required",
                {"WWW-Authenticate": 'Bearer resource_metadata="' + self.origin + '/.well-known/oauth-protected-resource/mcp"'})
        origin = h.headers.get("Origin")
        if origin and origin not in (self.origin, "https://chatgpt.com"):
            return self.send(h, 403, "Origin not allowed")
        headers = {"Authorization":auth[0]}
        for key in ("Accept","Content-Type","MCP-Protocol-Version","Mcp-Session-Id","Last-Event-ID","Origin"):
            values = h.headers.get_all(key, [])
            if len(values) > 1:
                return self.send(h, 400, "Duplicate header")
            if values:
                headers[key] = values[0]
        body = self.body(h) if h.command == "POST" else None
        conn, response = self.upstream(h.command, "/mcp", body, headers)
        try:
            h.send_response(response.status)
            for key, val in response.getheaders():
                if key.lower() in ("content-type","www-authenticate","mcp-session-id","mcp-protocol-version","retry-after"):
                    h.send_header(key, val)
            h.send_header("Cache-Control", "no-store")
            h.send_header("X-Content-Type-Options", "nosniff")
            # Close-delimited response preserves streamed SSE without buffering.
            h.send_header("Connection", "close")
            h.end_headers()
            h.close_connection = True
            while True:
                chunk = response.read1(65536)
                if not chunk:
                    break
                h.wfile.write(chunk)
                h.wfile.flush()
        except (OSError, http.client.HTTPException):
            h.close_connection = True
        finally:
            conn.close()


def ngrok_status(launcher):
    state = launcher.HUB / "agent-hub" / "ngrok"
    try:
        domain = domain_name(launcher.private_read(state / "domain"))
    except FileNotFoundError:
        print("ngrok gateway: not configured")
        return
    conn = http.client.HTTPConnection("127.0.0.1", PUBLIC_PORT, timeout=2)
    try:
        conn.request("GET", "/.well-known/oauth-authorization-server", headers={"Host":domain})
        r = conn.getresponse()
        if r.status != 200 or json.loads(r.read()).get("issuer") != "https://" + domain:
            raise RuntimeError("Gateway is not ready")
        print("ngrok gateway: local OAuth ready")
        print("Configured MCP URL: https://" + domain + "/mcp")
        # A local gateway is not evidence that the public ngrok service is online.
        print("Public connection: check READY in the running ngrok terminal")
    except (OSError, ValueError, RuntimeError, http.client.HTTPException):
        print("ngrok gateway: not ready")
    finally:
        conn.close()


def pairing_command(hub, exe, entry, env):
    return [str(exe), str(entry), "auth", "pairing", "create", "--base-dir", str(hub),
            "--scope", "orchestration:read", "--scope", "orchestration:operate",
            "--ttl", "5m", "--label", "SAH ngrok approval", "--json"]


def run_ngrok(launcher, domain=None):
    import sys
    if not sys.stdin.isatty():
        raise RuntimeError("Run ngrok mode from your local interactive Terminal")
    state = launcher.HUB / "agent-hub" / "ngrok"
    launcher.private_dir(state)
    file = state / "domain"
    if domain is None:
        try:
            domain = launcher.private_read(file)
        except FileNotFoundError:
            print("Get your assigned HTTPS domain at https://dashboard.ngrok.com/domains")
            domain = input("ngrok domain: ")
    domain = domain_name(domain)
    ngrok = Path("/opt/homebrew/bin/ngrok")
    if not ngrok.is_file():
        raise RuntimeError("Install ngrok first with brew install ngrok")
    config = launcher.HOME / "Library/Application Support/ngrok/ngrok.yml"
    if not config.is_file():
        raise RuntimeError("Configure the ngrok account locally first (ngrok config add-authtoken)")
    overlay = state / "ngrok-overrides.json"
    # The user's existing account config is not copied or printed.
    # The admin listener stays loopback-only and request recording is disabled.
    secure_save(overlay, {"version":"3","agent":{
        "web_addr":f"127.0.0.1:{INSPECTOR_PORT}","inspect_db_size":0}})
    config_flags = ["--config", str(config), "--config", str(overlay)]
    subprocess.run([str(ngrok), "config", "check", *config_flags], check=True)
    print("Public endpoint:", "https://" + domain + "/mcp")
    print("Only OAuth discovery, registration, token exchange and authenticated MCP are exposed.")
    print("OAuth approval happens on this Mac. Request inspection is disabled.")
    if input("Type start to open the public MCP gateway: ").strip() != "start":
        return
    launcher.private_write(file, domain)
    launcher.check_port(PUBLIC_PORT)
    launcher.check_port(APPROVAL_PORT)
    launcher.check_port(INSPECTOR_PORT)
    server = tunnel = gateway = None
    try:
        server = launcher.start_server()
        gateway = Gateway(domain, state)
        gateway.start()
        # Only start ngrok after the native issuer is verified through the gateway.
        conn = http.client.HTTPConnection("127.0.0.1", PUBLIC_PORT, timeout=8)
        try:
            conn.request("GET", "/.well-known/oauth-authorization-server", headers={"Host":domain})
            r = conn.getresponse()
            if r.status != 200 or json.loads(r.read()).get("issuer") != gateway.origin:
                raise RuntimeError("Public OAuth origin check failed")
        finally:
            conn.close()
        tunnel = subprocess.Popen([str(ngrok), "http", f"http://127.0.0.1:{PUBLIC_PORT}",
                    "--url", gateway.origin, "--inspect=false", "--log=stdout", "--log-level=warn", *config_flags],
                    start_new_session=True)
        # Use a real HTTPS readiness probe without credentials.
        ready = False
        for _ in range(30):
            if tunnel.poll() is not None:
                raise RuntimeError("ngrok exited; check account/domain configuration")
            result = subprocess.run(["/usr/bin/curl", "-fsS", "--connect-timeout", "2", "--max-time", "4",
                         "-H", "ngrok-skip-browser-warning: 1", gateway.origin + "/.well-known/oauth-authorization-server"],
                         capture_output=True, text=True)
            if result.returncode == 0:
                try:
                    ready = json.loads(result.stdout).get("issuer") == gateway.origin
                except ValueError:
                    pass
            if ready:
                break
            time.sleep(1)
        if not ready:
            raise RuntimeError("Public OAuth endpoint could not be verified")
        print("\nSphere Agent Hub remote gateway READY:", gateway.origin + "/mcp", flush=True)
        print("ChatGPT: Plugins > Add custom MCP server > public HTTPS URL > OAuth.", flush=True)
        print("Keep this terminal open. Ctrl+C stops ngrok and the local server.", flush=True)
        print("For local approval, open another Terminal and run t3-hub pairing.", flush=True)
        while tunnel.poll() is None and server.poll() is None:
            time.sleep(1)
        raise RuntimeError("Server or ngrok stopped")
    finally:
        launcher.stop(tunnel)
        if gateway:
            gateway.close()
        launcher.stop(server)
