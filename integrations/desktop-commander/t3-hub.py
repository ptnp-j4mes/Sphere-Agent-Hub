#!/usr/bin/python3
"""Foreground launcher for the private Sphere Agent Hub and OpenAI Secure MCP Tunnel."""
import argparse
import base64
import getpass
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

HOME = Path.home()
HUB = HOME / ".t3-agent-hub"
STATE = HUB / "agent-hub" / "tunnel"
_APP_CANDIDATES = (
    Path("/Applications/Sphere Agent Hub.app"),
    HOME / "Applications" / "Sphere Agent Hub.app",
    Path("/Applications/T3 Agent Hub.app"),
    HOME / "Applications" / "T3 Agent Hub.app",
)
APP = next(
    (candidate for candidate in _APP_CANDIDATES if candidate.is_dir()),
    _APP_CANDIDATES[0],
)
def resolve_app_executable(app_path: Path) -> Path:
    for name in ("Sphere Agent Hub", "T3 Agent Hub"):
        candidate = app_path / "Contents/MacOS" / name
        if candidate.is_file():
            return candidate
    return app_path / "Contents/MacOS/Sphere Agent Hub"


EXE = resolve_app_executable(APP)
ENTRY = APP / "Contents/Resources/app.asar/apps/server/dist/bin.mjs"
RESOURCES = APP / "Contents/Resources/agent-hub"
CLIENT = HOME / ".local/bin/tunnel-client"
PORT = 43973
HEALTH_PORT = 43974
ORIGIN = f"http://127.0.0.1:{PORT}"
RESOURCE = ORIGIN + "/mcp"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def private_dir(path):
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = path.lstat()
    if path.resolve() != path or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Unsafe private directory")


def private_read(path):
    info = path.lstat()
    if path.resolve() != path or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size > 65536:
        raise RuntimeError("Unsafe private file")
    return path.read_text().strip()


def private_write(path, content):
    fd, name = tempfile.mkstemp(dir=str(path.parent), prefix=".new-")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(content)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def request(url, data=None, headers=None, timeout=5):
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1":
        raise RuntimeError("Local authentication endpoint must use loopback")
    req = urllib.request.Request(url, data=data, headers=headers or {})
    with OPENER.open(req, timeout=timeout) as r:
        return r.read(256 * 1024)


def json_request(url, body):
    return json.loads(request(url, json.dumps(body).encode(), {"Content-Type": "application/json"}))


def check_port(port):
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            raise RuntimeError(f"Port {port} is occupied. Close any existing Agent Hub server/tunnel first.")


def cli_env(home=HUB):
    env = dict(os.environ)
    env.update({
        "ELECTRON_RUN_AS_NODE": "1",
        "T3CODE_HOME": str(home),
        "T3_AGENT_HUB_DC_NODE": str(EXE),
        "T3_AGENT_HUB_DC_BRIDGE": str(RESOURCES / "bridge.mjs"),
        "T3_AGENT_HUB_DC_CONFIG": str(home / "agent-hub/config.json"),
        "T3CODE_DISABLE_AUTO_UPDATE": "1",
    })
    for name in list(env):
        if name.startswith(("T3_AGENT_HUB_DC_", "CONTROL_PLANE_", "MCP_", "TUNNEL_CLIENT_")) and name not in (
            "T3_AGENT_HUB_DC_NODE", "T3_AGENT_HUB_DC_BRIDGE", "T3_AGENT_HUB_DC_CONFIG"
        ):
            env.pop(name, None)
    return env


def stop(proc):
    if proc is not None and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
        except ProcessLookupError:
            pass


def start_server(home=HUB, port=PORT, quiet=False):
    check_port(port)
    state_file = home / "userdata/server-runtime.json"
    if state_file.exists():
        try:
            pid = int(json.loads(state_file.read_text())["pid"])
            if pid > 1:
                os.kill(pid, 0)
                raise RuntimeError("Agent Hub is already running. Quit its GUI or server first.")
        except ProcessLookupError:
            pass
        except (ValueError, KeyError, TypeError, json.JSONDecodeError):
            raise RuntimeError("Cannot verify existing Agent Hub runtime state")
    args = [str(EXE), str(ENTRY), "serve", "--mode", "web", "--host", "127.0.0.1",
            "--port", str(port), "--base-dir", str(home), "--no-browser"]
    proc = subprocess.Popen(args, env=cli_env(home), start_new_session=True,
                            stdout=subprocess.DEVNULL if quiet else None,
                            stderr=subprocess.DEVNULL if quiet else None)
    try:
        origin = f"http://127.0.0.1:{port}"
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError("Agent Hub server exited during startup")
            try:
                data = json.loads(request(origin + "/.well-known/oauth-authorization-server", timeout=1))
                runtime = json.loads(state_file.read_text())
                if (data.get("issuer") == origin and runtime.get("pid") == proc.pid and
                        runtime.get("port") == port):
                    return proc
            except (OSError, urllib.error.URLError, ValueError, FileNotFoundError):
                pass
            time.sleep(.3)
        raise RuntimeError("Agent Hub server did not become ready")
    except BaseException:
        stop(proc)
        raise


def mcp_probe(header):
    try:
        request(RESOURCE, json.dumps({"jsonrpc":"2.0","id":1,"method":"initialize",
            "params":{"protocolVersion":"2025-06-18","capabilities":{},
                      "clientInfo":{"name":"SAH tunnel check","version":"1"}}}).encode(),
            {"Content-Type":"application/json","Accept":"application/json, text/event-stream",
             "Authorization":header})
        return True
    except urllib.error.HTTPError as err:
        if err.code in (401, 403):
            return False
        raise RuntimeError(f"Local MCP check returned HTTP {err.code}")


def oauth_login():
    # Local OAuth PKCE, not a privileged token or an authentication bypass.
    label = "SAH Tunnel " + secrets.token_hex(4)
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    received = {}

    class Callback(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_GET(self):
            target = urllib.parse.urlsplit(self.path)
            query = urllib.parse.parse_qs(target.query)
            if target.path != "/callback" or query.get("state") != [state]:
                self.send_error(400)
                return
            if query.get("iss", [ORIGIN]) != [ORIGIN]:
                self.send_error(400)
                return
            if "code" not in query or len(query["code"]) != 1:
                received["denied"] = True
            else:
                received["code"] = query["code"][0]
            self.send_response(200)
            self.send_header("Content-Type","text/plain; charset=utf-8")
            self.send_header("Cache-Control","no-store")
            self.end_headers()
            self.wfile.write(b"Return to the SAH terminal to finish setup.")

    with http.server.HTTPServer(("127.0.0.1", 0), Callback) as callback:
        callback.timeout = 1
        redirect = f"http://127.0.0.1:{callback.server_port}/callback"
        registration = json_request(ORIGIN + "/oauth/mcp/register", {
            "client_name": label, "redirect_uris": [redirect], "token_endpoint_auth_method": "none"
        })
        client_id = registration["client_id"]
        params = {"response_type":"code","client_id":client_id,"redirect_uri":redirect,
                  "code_challenge":challenge,"code_challenge_method":"S256","state":state,"resource":RESOURCE}
        url = ORIGIN + "/oauth/mcp/authorize?" + urllib.parse.urlencode(params)
        print("Approve the new SAH Tunnel client in the browser. Choose Read only or Supervised.")
        print("Use the pairing code shown by the local server if SAH asks for one.")
        subprocess.run(["/usr/bin/open", url], check=True)
        deadline = time.monotonic() + 300
        while not received and time.monotonic() < deadline:
            callback.handle_request()
        if "code" not in received:
            raise RuntimeError("SAH OAuth was denied or timed out")
        token = json.loads(request(ORIGIN + "/oauth/mcp/token", urllib.parse.urlencode({
            "grant_type":"authorization_code","code":received["code"],"client_id":client_id,
            "redirect_uri":redirect,"code_verifier":verifier,"resource":RESOURCE,
        }).encode(), {"Content-Type":"application/x-www-form-urlencoded"}))
    header = "Bearer " + token["access_token"]
    if token.get("token_type") != "Bearer" or "\n" in header or "\r" in header or not mcp_probe(header):
        raise RuntimeError("SAH rejected the new OAuth session")
    private_write(STATE / "t3-authorization", header)
    private_write(STATE / "client-label", label)
    print("SAH OAuth approved. Session is stored locally and can be revoked in SAH Connections.")
    print("For direct Desktop tools, grant this exact client in SAH's local admin command.")
    print("Client label:", label)
    return header


def setup():
    if not sys.stdin.isatty():
        raise RuntimeError("Setup requires your local interactive terminal")
    private_dir(STATE)
    print("Create or select a private tunnel: https://platform.openai.com/settings/organization/tunnels")
    print("Use a restricted runtime API key, not an organization admin key.")
    tunnel = input("Tunnel ID: ").strip()
    if not re.fullmatch(r"tunnel_[A-Za-z0-9]{16,128}", tunnel):
        raise RuntimeError("Invalid tunnel ID")
    key = getpass.getpass("Runtime API key (hidden): ").strip()
    if not key or not key.startswith("sk-") or any(c.isspace() for c in key):
        raise RuntimeError("Invalid runtime API key")
    print("Only use a private tunnel restricted to your approved account/workspace.")
    print("Everyone authorized to use this tunnel shares the SAH client's approved access.")
    if input("Type private to save this configuration: ").strip() != "private":
        raise RuntimeError("Configuration not saved")
    if (STATE / "tunnel-id").exists() and private_read(STATE / "tunnel-id") != tunnel:
        for name in ("t3-authorization", "client-label"):
            target = STATE / name
            if target.exists():
                target.unlink()
        print("Tunnel changed: a new SAH OAuth approval is required. Revoke the old client in T3.")
    private_write(STATE / "tunnel-id", tunnel)
    private_write(STATE / "runtime-key", key)
    print("Configuration saved locally with mode 0600. Run t3-hub run.")


def run():
    if not sys.stdin.isatty():
        raise RuntimeError("Run this in your local interactive terminal")
    private_dir(STATE)
    if not (STATE / "tunnel-id").is_file() or not (STATE / "runtime-key").is_file():
        setup()
    tunnel = private_read(STATE / "tunnel-id")
    if not re.fullmatch(r"tunnel_[A-Za-z0-9]{16,128}", tunnel):
        raise RuntimeError("Invalid stored tunnel ID")
    private_read(STATE / "runtime-key")
    check_port(HEALTH_PORT)
    server = runtime = None
    try:
        server = start_server()
        try:
            header = private_read(STATE / "t3-authorization")
            authorized = mcp_probe(header)
        except FileNotFoundError:
            authorized = False
        if not authorized:
            oauth_login()
        print("Local server is authenticated. Checking private tunnel configuration...")
        flags = ["--control-plane.base-url", "https://api.openai.com",
                 "--control-plane.tunnel-id", tunnel,
                 "--control-plane.api-key", "file:" + str(STATE / "runtime-key"),
                 "--mcp.server-url", RESOURCE,
                 "--mcp.extra-headers", "Authorization: file:" + str(STATE / "t3-authorization"),
                 "--mcp.discovery-extra-headers", "Authorization: file:" + str(STATE / "t3-authorization"),
                 "--health.listen-addr", f"127.0.0.1:{HEALTH_PORT}"]
        env = {k:v for k,v in os.environ.items() if not k.startswith(("CONTROL_PLANE_", "MCP_", "TUNNEL_CLIENT_", "HARPOON_", "HEALTH_", "ALLOW_REMOTE_UI", "CLOUDFLARED_", "ADMIN_UI_"))}
        subprocess.run([str(CLIENT), "doctor", *flags, "--explain"], env=env, check=True)
        runtime = subprocess.Popen([str(CLIENT), "run", *flags], env=env, start_new_session=True)
        print(f"Tunnel status: http://127.0.0.1:{HEALTH_PORT}/ui")
        print("In ChatGPT create a private custom MCP plugin with Connection: Tunnel.")
        print("The upstream T3 OAuth session is supplied by this local runtime, not by ChatGPT.")
        print("Stop both local processes with Ctrl+C.")
        while server.poll() is None and runtime.poll() is None:
            time.sleep(1)
        raise RuntimeError("Agent Hub or tunnel process exited")
    finally:
        stop(runtime)
        stop(server)


def grant_desktop():
    if not sys.stdin.isatty():
        raise RuntimeError("Desktop grant requires your local interactive terminal")
    label = private_read(STATE / "client-label")
    result = subprocess.run([str(EXE), str(ENTRY), "auth", "session", "list",
                             "--base-dir", str(HUB), "--json"],
                            env=cli_env(), capture_output=True, text=True, check=True)
    matches = [session for session in json.loads(result.stdout)
               if session.get("subject") == "mcp-client"
               and session.get("client", {}).get("label") == label]
    if len(matches) != 1:
        raise RuntimeError("No unique approved Tunnel client. Run t3-hub run and approve OAuth first.")
    subprocess.run([str(EXE), str(RESOURCES / "admin.mjs"), "grant", matches[0]["sessionId"]],
                   env=cli_env(), check=True)


def status():
    for name, port, endpoint in [("SAH Hub", PORT, "/.well-known/oauth-authorization-server"),
                                  ("Tunnel", HEALTH_PORT, "/readyz")]:
        try:
            request(f"http://127.0.0.1:{port}" + endpoint)
            print(name + ": reachable")
        except Exception:
            print(name + ": not ready")


def main():
    parser = argparse.ArgumentParser(description="Sphere Agent Hub private foreground remote launcher")
    parser.add_argument("command", choices=["setup","run","status","grant-desktop","revoke-desktop","self-test","ngrok","pairing","sessions","ngrok-test","remote","relay-pair","relay-forget","relay-test"], nargs="?", default="run")
    parser.add_argument("--domain", help="Assigned ngrok domain or self-hosted relay hostname")
    parser.add_argument("--session", help="Explicit approved MCP session ID for grant-desktop")
    args = parser.parse_args()
    if args.command in ("remote", "relay-pair", "relay-forget"):
        import t3_hub_relay
        if args.command == "relay-pair":
            t3_hub_relay.pair(sys.modules[__name__], args.domain)
        elif args.command == "relay-forget":
            t3_hub_relay.forget(sys.modules[__name__])
        else:
            def relay_interrupted(signum, frame):
                raise KeyboardInterrupt
            signal.signal(signal.SIGHUP, relay_interrupted)
            signal.signal(signal.SIGTERM, relay_interrupted)
            t3_hub_relay.run(sys.modules[__name__], args.domain)
        return
    if args.command == "relay-test":
        import t3_hub_relay_test
        t3_hub_relay_test.run(sys.modules[__name__])
        return
    if args.command == "ngrok":
        # Children use their own process groups. Convert normal terminal
        # shutdown signals to an exception so run_ngrok's finally runs.
        def interrupted(signum, frame):
            raise KeyboardInterrupt
        signal.signal(signal.SIGHUP, interrupted)
        signal.signal(signal.SIGTERM, interrupted)
        import t3_hub_ngrok
        t3_hub_ngrok.run_ngrok(sys.modules[__name__], args.domain)
        return
    if args.command == "pairing":
        if not sys.stdin.isatty():
            raise RuntimeError("Generate the pairing code in your local interactive Terminal")
        import t3_hub_ngrok
        result = subprocess.run(t3_hub_ngrok.pairing_command(HUB, EXE, ENTRY, cli_env()),
                                env=cli_env(), capture_output=True, text=True, check=True)
        print("One-time code (valid for 5 minutes):", json.loads(result.stdout)["credential"])
        return
    if args.command == "sessions":
        subprocess.run([str(EXE), str(ENTRY), "auth", "session", "list", "--base-dir", str(HUB)], env=cli_env(), check=True)
        return
    if args.command == "ngrok-test":
        import t3_hub_ngrok_test
        t3_hub_ngrok_test.run(sys.modules[__name__])
        return
    if args.command == "setup":
        setup()
    elif args.command == "run":
        run()
    elif args.command == "status":
        status()
        import t3_hub_ngrok
        t3_hub_ngrok.ngrok_status(sys.modules[__name__])
        import t3_hub_relay
        t3_hub_relay.status(sys.modules[__name__])
    elif args.command == "grant-desktop":
        if args.session:
            if not sys.stdin.isatty():
                raise RuntimeError("Grant desktop access in your local interactive Terminal")
            result = subprocess.run([str(EXE), str(ENTRY), "auth", "session", "list", "--base-dir", str(HUB), "--json"], env=cli_env(), capture_output=True, text=True, check=True)
            matches = [session for session in json.loads(result.stdout) if session.get("subject") == "mcp-client" and session.get("sessionId") == args.session]
            if len(matches) != 1:
                raise RuntimeError("Use an active MCP client session ID from t3-hub sessions")
            print("Client:", matches[0].get("client", {}).get("label", "MCP client"))
            subprocess.run([str(EXE), str(RESOURCES / "admin.mjs"), "grant", args.session], env=cli_env(), check=True)
        else:
            grant_desktop()
    elif args.command == "revoke-desktop":
        if not sys.stdin.isatty():
            raise RuntimeError("Use your local interactive terminal")
        subprocess.run([str(EXE), str(RESOURCES / "admin.mjs"), "revoke"], env=cli_env(), check=True)
    else:
        # No network tunnel, no user credentials, no production state.
        with tempfile.TemporaryDirectory(prefix="t3-hub-test-", dir="/private/tmp") as name:
            p = start_server(Path(name), port=43975, quiet=True)
            try:
                try:
                    request("http://127.0.0.1:43975/mcp", b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
                        {"Content-Type":"application/json","Accept":"application/json, text/event-stream"})
                    raise RuntimeError("Unexpected unauthenticated MCP access")
                except urllib.error.HTTPError as error:
                    if error.code != 401:
                        raise
                print("PASS: packaged headless server and authenticated MCP boundary (401 without credentials)")
            finally:
                stop(p)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nStopped.")
    except Exception as error:
        # Do not dump request bodies or secret-bearing tracebacks.
        print("SAH:", str(error), file=sys.stderr)
        sys.exit(1)
