import {
  APPROVAL_VFX_MARKUP,
  APPROVAL_VFX_PARENT,
  VFX_PATH,
  approvalParentHash,
  approvalVfxDocument,
  approvalVfxReady,
} from "./approval-vfx.mjs";
import { admitGroupedRequest, adaptGroupedResponse, normalizeGroupIds } from "./tool-groups.mjs";
import { dedicatedPortalScope, portalSessionId } from "./portal-telemetry.mjs";
// Native desktop OAuth/MCP gateway. No CLI process or administrator token
// is used for public requests. Only T3 can issue and revoke MCP sessions.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import {
  profileForScope,
  admitGeminiRequest,
  adaptsGeminiResponse,
  adaptGeminiResponse,
} from "./mcp-client-profiles.mjs";
import {
  domain,
  route,
  publicUrls,
  publishedScope,
  canonicalTenantScope,
  hostedRootScope,
  filterHeaders,
  MAX_BODY,
  MAX_PENDING,
  TIMEOUT,
} from "./protocol.mjs";

const AUTH = "/oauth/mcp/authorize",
  REG = "/oauth/mcp/register",
  TOKEN = "/oauth/mcp/token";
const APPROVAL = "/oauth/mcp/approval",
  DECISION = "/oauth/mcp/decision";
const META = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);
const MAX_SMALL = 256 * 1024;
const random = () => NodeCrypto.randomBytes(32).toString("base64url");
const esc = (v) =>
  String(v).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
// Official Connected Apps OAuth redirects. Restrict to the documented
// exact hosts and opaque r/a callback paths, never arbitrary googleusercontent
// subdomains, URL normalization tricks, or redirect targets from query data.
const geminiCallbackHosts = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
const isGeminiCallback = (url) => geminiCallbackHosts.has(url.host);
const claudeCallbackHosts = new Set(["claude.ai", "claude.com"]);
const isClaudeCallback = (url) =>
  claudeCallbackHosts.has(url.host) && url.pathname === "/api/mcp/auth_callback";
const callbackProviderLabel = (url) =>
  isGeminiCallback(url) ? "Gemini / Google" : isClaudeCallback(url) ? "Claude" : "ChatGPT";
export function callbackOK(value, response = false) {
  // eslint-disable-next-line no-control-regex -- Reject ambiguous URL control characters.
  if (typeof value !== "string" || value.length > 4096 || /[\\#\x00-\x20\x7f]/.test(value))
    return false;
  try {
    const u = new URL(value);
    const base = value.split("?")[0];
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      (!response && value.includes("?")) ||
      base.includes("%") ||
      base.includes("..") ||
      base !== u.origin + u.pathname
    )
      return false;
    if (u.host === "chatgpt.com")
      return (
        u.pathname === "/connector_platform_oauth_redirect" ||
        /^\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/.test(u.pathname)
      );
    if (isClaudeCallback(u)) return true;
    return (
      isGeminiCallback(u) && /^\/[ra]\/[A-Za-z0-9_~.-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}
export async function privateFolder(folder) {
  await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
  const st = await NodeFSP.lstat(folder);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    st.mode & 0o077 ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw new Error("Unsafe private state directory");
}
export async function privateJSON(file, maxBytes = 65536) {
  const st = await NodeFSP.lstat(file);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    st.nlink !== 1 ||
    st.size > maxBytes ||
    st.mode & 0o077 ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw new Error("Unsafe private record");
  return JSON.parse(await NodeFSP.readFile(file, "utf8"));
}
export async function atomicJSON(file, data) {
  const tmp = file + "." + random() + ".tmp";
  try {
    await NodeFSP.writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await NodeFSP.rename(tmp, file);
  } finally {
    await NodeFSP.unlink(tmp).catch(() => {});
  }
}
export function loopbackPort(value) {
  const u = new URL(value);
  if (
    u.protocol !== "http:" ||
    u.hostname !== "127.0.0.1" ||
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash
  )
    throw new Error("Only the primary loopback SAH backend is supported");
  const port = Number(u.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local backend");
  return port;
}
function headerOnce(req, key) {
  const v = req.headersDistinct[key];
  if (v && v.length !== 1) throw new Error("Duplicate header");
  return v?.[0];
}
async function body(req, max = MAX_BODY) {
  const len = headerOnce(req, "content-length");
  if (req.headers["transfer-encoding"] || !len || !/^\d{1,9}$/.test(len) || Number(len) > max)
    throw new Error("Invalid length");
  let n = 0;
  const chunks = [];
  for await (const chunk of req) {
    n += chunk.length;
    if (n > max) throw new Error("Request too large");
    chunks.push(chunk);
  }
  if (n !== Number(len)) throw new Error("Incomplete body");
  return Buffer.concat(chunks);
}
function params(raw, max = 20) {
  const pairs = [...new URLSearchParams(raw)];
  if (pairs.length > max) throw new Error("Too many fields");
  const result = Object.create(null);
  for (const [k, v] of pairs) {
    if (Object.hasOwn(result, k)) throw new Error("Duplicate field");
    result[k] = v;
  }
  return result;
}
const safeHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; script-src 'none'; style-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
function send(res, status, data = "", headers = {}) {
  if (res.destroyed) return;
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    ...safeHeaders,
    ...headers,
    "content-length": String(b.length),
    connection: "close",
  });
  res.end(b);
}
const json = (res, status, obj) =>
  send(res, status, JSON.stringify(obj), { "content-type": "application/json" });
// Static, first-party CSS only. The hash in CSP authorizes exactly this style
// block; neither client-controlled values nor external assets enter it.
const APPROVAL_CSS = `
  :root{color-scheme:dark;--bg:#0c111a;--panel:#151d29;--surface:#0f1622;--line:#293547;--line-strong:#3c4d66;--ink:#edf2f8;--muted:#9eabc0;--accent:#8bb7ff;--btn:#2c5489;--btn-hover:#365e9b;--btn-border:#5075aa;--good:#68d6b0;--warn:#f3c382;--danger:#f08da0;--danger-border:#8f4657;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;padding:32px 16px;display:grid;place-items:center;background:radial-gradient(ellipse at 12% 8%,#192b46 0,transparent 48%),radial-gradient(ellipse at 88% 92%,#162238 0,transparent 44%),var(--bg);font-size:15px;line-height:1.55}
  main{width:min(100%,620px);min-width:0;background:var(--panel);border:1px solid var(--line);border-radius:20px;box-shadow:0 20px 56px rgba(0,0,0,.45);overflow:hidden}
  header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 24px;border-bottom:1px solid var(--line);background:rgba(12,17,26,.45)}
  .brand-wrap{display:flex;align-items:center;gap:12px;min-width:0}
  .logo{display:grid;place-items:center;flex:0 0 38px;height:38px;border:1px solid #6885b3;border-radius:50%;background:rgba(139,183,255,.08);color:var(--accent);font-size:21px;line-height:1}
  .brand{font-weight:750;letter-spacing:.01em;line-height:1.25}.eyebrow,.meta-label{display:block;color:var(--muted);font-size:12px;letter-spacing:.04em;font-weight:600}.eyebrow{font-size:12px;letter-spacing:.02em;font-weight:500}
  .pill{flex:none;padding:4px 10px;border-radius:999px;border:1px solid var(--line-strong);background:#1b283b;color:var(--accent);font-size:12px;font-weight:600;white-space:nowrap}
  .body{padding:26px 24px 24px}.art{height:58px;display:flex;align-items:center;justify-content:center;gap:12px;margin:0 0 20px;pointer-events:none}
  .node{display:grid;place-items:center;min-width:54px;height:44px;padding:0 12px;border:1px solid var(--line-strong);border-radius:12px;background:var(--surface);color:var(--ink);font-size:12px;font-weight:750;letter-spacing:.06em}
  .node.accent{border-color:#5075aa;color:var(--accent);background:rgba(44,84,137,.2)}
  .connector{position:relative;width:72px;height:1px;border-top:1.5px dashed #5075aa}.spark{position:absolute;top:-14px;left:22px;width:28px;height:28px;display:grid;place-items:center;background:#1c304d;border:1px solid #6885b3;color:var(--accent);border-radius:50%;font-size:15px;line-height:1;box-shadow:0 0 0 4px rgba(139,183,255,.1);animation:arrive .45s cubic-bezier(.2,1.4,.5,1) both}
  h1{margin:0 0 8px;font-size:clamp(23px,4.5vw,29px);font-weight:750;letter-spacing:-.03em;line-height:1.2;color:var(--ink)}
  p{margin:0 0 14px;color:var(--muted);overflow-wrap:anywhere}
  p strong{color:var(--ink)}
  .notice{padding:12px 14px;background:rgba(243,195,130,.08);border:1px solid rgba(243,195,130,.3);border-left:3px solid var(--warn);border-radius:10px;color:#f6d4a1;font-size:13px;margin:0 0 18px}
  .notice strong{color:var(--warn)}
  .details{margin:16px 0;padding:0 16px;border:1px solid var(--line);border-radius:13px;background:var(--surface)}
  .details>div{padding:12px 0;min-width:0}.details>div+div{border-top:1px solid var(--line)}.details dd{margin:4px 0 0;color:var(--ink);overflow-wrap:anywhere;unicode-bidi:isolate;white-space:normal}.details .unverified{display:inline-block;margin-left:6px;padding:1px 7px;border-radius:999px;border:1px solid var(--line);background:var(--panel);font-size:11px;color:var(--muted);font-weight:500;vertical-align:middle}
  .address{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.6;color:#c7d5e8;overflow-wrap:anywhere;direction:ltr}
  .steps{padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:rgba(15,22,34,.7);font-size:13px;color:var(--muted);margin:0 0 18px}
  form{margin:18px 0 0}fieldset{border:0;padding:0;margin:0 0 20px;min-width:0}legend,.field-label{font-size:13px;font-weight:700;letter-spacing:.02em;color:var(--ink);margin-bottom:10px}
  .choice{display:flex;align-items:flex-start;gap:12px;padding:13px 14px;border:1px solid var(--line);border-radius:12px;margin:8px 0;background:var(--surface);cursor:pointer;transition:background .16s,border-color .16s,transform .16s}
  .choice:hover{border-color:#5075aa;background:#131d2d;transform:translateY(-1px)}.choice:has(input:checked){background:rgba(44,84,137,.22);border-color:var(--accent)}.choice:focus-within{outline:2px solid var(--accent);outline-offset:2px}
  .choice input{flex:none;width:18px;height:18px;margin:2px 0 0;accent-color:var(--accent)}.choice-copy{display:block;min-width:0}.choice-copy strong{display:block;font-size:14px;color:var(--ink)}.choice-copy small{display:block;color:var(--muted);font-size:12.5px;margin-top:2px}.choice.danger:hover{border-color:var(--danger-border)}.choice.danger:has(input:checked){background:rgba(143,70,87,.2);border-color:var(--danger)}.choice.danger strong{color:var(--danger)}
  .field-label{display:block}.field-help{display:block;font-size:12px;color:var(--muted);margin:7px 0 0}.pairing{display:block;width:100%;min-height:46px;font:inherit;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;border:1px solid var(--line);border-radius:11px;background:var(--bg);color:var(--ink);padding:10px 14px;letter-spacing:.06em;transition:border-color .15s,box-shadow .15s}
  .pairing:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(139,183,255,.18);outline:none}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:20px}.action{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;position:relative;overflow:hidden;text-align:center;min-height:46px;border:1px solid var(--btn-border);border-radius:11px;padding:10px 18px;font:inherit;font-weight:650;text-decoration:none;cursor:pointer;background:var(--btn);color:#fff;transition:transform .15s,box-shadow .15s,background .15s,border-color .15s}
  .action:hover{background:var(--btn-hover);border-color:var(--accent);transform:translateY(-1px)}.action:active{transform:scale(.98)}.action.primary:active::after{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(circle at center,#8bb7ff55 0 8%,transparent 58%);animation:impact .22s ease-out both}
  .secondary{background:transparent;color:var(--ink);border-color:var(--line-strong)}.secondary:hover{background:rgba(255,255,255,.05);border-color:#6885b3}
  .vfx-stage{position:relative;isolation:isolate;height:90px;margin:16px 0 0;border:1px dashed var(--line);border-radius:12px;background:radial-gradient(ellipse,rgba(139,183,255,.08),transparent 72%);overflow:hidden;pointer-events:none}
  .vfx-caption{position:absolute;left:12px;top:8px;color:var(--muted);font-size:10px;letter-spacing:.05em;text-transform:uppercase}
  .vfx-stage iframe{position:absolute;inset:0;width:100%;height:100%;border:0;pointer-events:none}
  .vfx-stage+.actions{margin-top:14px}
  .choice:active{transform:scale(.99)}.action.primary:active{transform:scale(1.01,.96)}
  @media(prefers-reduced-motion:reduce){.vfx-stage{display:none}}
  footer{padding:14px 24px;text-align:center;background:var(--surface);border-top:1px solid var(--line);color:var(--muted);font-size:12px}
  @keyframes arrive{from{transform:scale(.7) rotate(-20deg);opacity:.5}to{transform:scale(1) rotate(0);opacity:1}}@keyframes impact{from{transform:scale(.2);opacity:1}to{transform:scale(2.6);opacity:0}}
  @media(max-width:480px){body{padding:14px 10px;place-items:start center}header,.body,footer{padding-left:16px;padding-right:16px}main{border-radius:16px}.actions{grid-template-columns:1fr}}
  @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;transform:none!important;scroll-behavior:auto!important}}
  @media(forced-colors:active){.choice:has(input:checked){outline:2px solid Highlight}.action{border:2px solid ButtonText}}
`;
const APPROVAL_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'sha256-" +
    NodeCrypto.createHash("sha256").update(APPROVAL_CSS).digest("base64") +
    "'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");
const page = (res, title, content, status = 200, headers = {}, animationOrigin) => {
  const animated = Boolean(animationOrigin && approvalVfxReady);
  const csp = animated
    ? APPROVAL_CSP.replace("script-src 'none'", "script-src " + approvalParentHash) +
      "; frame-src " +
      animationOrigin +
      VFX_PATH
    : APPROVAL_CSP;
  const badge = animationOrigin ? "Local approval" : "OAuth handoff";
  return send(
    res,
    status,
    "<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>" +
      esc(title) +
      " | SAH</title><style>" +
      APPROVAL_CSS +
      "</style></head><body><main><header><div class='brand-wrap'><span class='logo' aria-hidden='true'>&#9678;</span><div><div class='brand'>SAH</div><span class='eyebrow'>MCP Gateway</span></div></div><span class='pill'>" +
      badge +
      "</span></header><section class='body'><div class='art' aria-hidden='true'><span class='node accent'>SAH</span><span class='connector'><span class='spark'>&#10022;</span></span><span class='node'>MCP</span></div><h1>" +
      esc(title) +
      "</h1>" +
      content +
      "</section><footer>SAH &middot; " +
      (animated ? "Isolated local approval" : "No third-party scripts or assets") +
      "</footer></main>" +
      (animated ? "<script>" + APPROVAL_VFX_PARENT + "</script>" : "") +
      "</body></html>",
    {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "permissions-policy":
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()",
      ...headers,
    },
  );
};

// A valid allowlisted callback is not sufficient: bind it to the exact
// original authorization request, including the client-specific path.
function matchesCallback(value, expected) {
  return callbackOK(value, true) && value.split("?")[0] === expected;
}
// Limit unverified application names to visible text; directional overrides
// and invisible format/control characters must not impersonate the provider.
function displayClientName(value) {
  const name = typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
  if (!name) return "Unknown application";
  const characters = Array.from(name);
  return characters.length > 160 ? characters.slice(0, 160).join("") + "..." : name;
}
function accessChoice(value, title, description, selected = false, danger = false) {
  return (
    "<label class='choice" +
    (danger ? " danger" : "") +
    "'><input type='radio' name='access' value='" +
    esc(value) +
    "'" +
    (selected ? " checked" : "") +
    " required><span class='choice-copy'><strong>" +
    esc(title) +
    "</strong><small>" +
    esc(description) +
    "</small></span></label>"
  );
}
function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && NodeCrypto.timingSafeEqual(x, y);
}

export async function createNativeGateway({
  host,
  scope = "",
  rootPublic = false,
  groupIds,
  folder,
  backend,
  publicPort = 0,
  approvalPort = 0,
  onApproval = () => {},
}) {
  host = domain(host);
  if (rootPublic !== false && rootPublic !== true) throw Error("Invalid hosted root option");
  if (rootPublic) hostedRootScope(scope);
  const urls = publicUrls(host, rootPublic ? "" : publishedScope(scope)),
    origin = urls.origin;
  const profile = profileForScope(scope);
  const grouped = profile === "native-grouped-v1";
  const gemini = profile === "gemini-v1" || profile === "gemini-v2";
  const selected = grouped ? normalizeGroupIds(groupIds) : undefined;
  if (!grouped && groupIds !== undefined)
    throw Error("Tool groups require the native grouped profile");
  // Both profiles may now share the primary T3 OAuth authority. Give the
  // root profile its own backend-only audience, so an authorization code,
  // refresh credential or bearer cannot be exchanged on the native route.
  // This name is never resolved on the network and never advertised publicly.
  const backendHost =
    rootPublic ||
    grouped ||
    profile === "gemini-v2" ||
    scope.startsWith("/native-root-v1/") ||
    canonicalTenantScope(scope)
      ? NodeCrypto.createHash("sha256")
          .update(host + "\0" + scope)
          .digest("hex")
          .slice(0, 32) + ".t3-mcp.invalid"
      : host;
  const backendOrigin = "https://" + backendHost;

  // The backend issues its normal origin-bound authorization codes. On a
  // tenant device the gateway translates only its own exact public resource,
  // and publishes the scoped issuer. Other tenant resources are rejected.
  function translateResource(fields) {
    if (!scope) return fields;
    if (Object.hasOwn(fields, "resource")) {
      if (fields.resource !== urls.resource) throw Error("Wrong tenant OAuth resource");
      fields.resource = backendOrigin + "/mcp";
    }
    return fields;
  }
  function callback(value) {
    if (!callbackOK(value, true)) throw Error("Invalid callback");
    if (!scope) return value;
    const u = new URL(value);
    if (u.searchParams.getAll("iss").length !== 1 || u.searchParams.get("iss") !== backendOrigin)
      throw Error("Unexpected backend issuer");
    u.searchParams.set("iss", urls.issuer);
    return u.href;
  }
  const challenge = 'Bearer resource_metadata="' + urls.metadata + '"';
  await privateFolder(folder);
  const ledgerFile = NodePath.join(
    folder,
    scope
      ? "token-hashes-" +
          NodeCrypto.createHash("sha256")
            .update(scope + (rootPublic ? "\0root-audience-v2" : ""))
            .digest("hex") +
          ".json"
      : "token-hashes.json",
  );
  let ledger;
  try {
    ledger = await privateJSON(ledgerFile, 524288);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    ledger = {};
  }
  if (!ledger || Array.isArray(ledger) || typeof ledger !== "object")
    throw new Error("Invalid token ledger");
  let ledgerQueue = Promise.resolve();
  const tokenHash = (token) =>
    NodeCrypto.createHash("sha256")
      .update(
        host +
          (scope ? "\0" + scope : "") +
          (rootPublic ? "\0root-audience-v2" : "") +
          "\0" +
          token,
      )
      .digest("hex");
  // Retain spent refresh hashes until the family expires, so a same-scope
  // replay reaches the authoritative backend and revokes the entire family.
  // Never keep raw credentials. Access and refresh hashes use separate domains.
  const refreshHash = (token) => "r:" + tokenHash(token);
  const portalEnabled = dedicatedPortalScope(scope);
  const portalResource = backendOrigin + "/mcp";
  const portalKey = (token) => {
    const sid = portalEnabled ? portalSessionId(token, portalResource) : null;
    return sid ? "s:" + sid : null;
  };
  // Session markers carry no credentials and do not authorize calls.
  function markPortalSession(next, token, expires) {
    const key = portalKey(token);
    if (!key) return;
    if (
      !Object.hasOwn(next, key) &&
      Object.keys(next).filter((k) => k.startsWith("s:")).length >= 256
    )
      return;
    next[key] = Math.max(next[key] ?? 0, expires);
  }
  function observePortalToken(token) {
    const key = portalKey(token);
    if (!key || ledger[key] > Date.now() / 1000) return;
    const write = ledgerQueue.then(async () => {
      const expires = ledger[tokenHash(token)];
      if (!(expires > Date.now() / 1000) || ledger[key] > Date.now() / 1000) return;
      const next = { ...ledger };
      markPortalSession(next, token, expires);
      if (!Object.hasOwn(next, key)) return;
      await atomicJSON(ledgerFile, next);
      ledger = next;
    });
    ledgerQueue = write.catch(() => {});
  }
  const portalSessionIds = () =>
    Object.entries(ledger)
      .filter(([key, expires]) => key.startsWith("s:") && expires > Date.now() / 1000)
      .map(([key]) => key.slice(2));
  function addTokens(response, refreshing = false) {
    const result = ledgerQueue.then(async () => {
      const {
        access_token: token,
        expires_in: ttl,
        refresh_token: refresh,
        refresh_expires_in: refreshTtl,
      } = response;
      if (
        typeof token !== "string" ||
        !token.length ||
        token.length > 16384 ||
        !Number.isFinite(ttl) ||
        ttl <= 0
      )
        throw Error("Invalid token response");
      if (
        (refreshing || refresh !== undefined) &&
        (typeof refresh !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(refresh) ||
          !Number.isFinite(refreshTtl) ||
          refreshTtl <= 0)
      )
        throw Error("Invalid refresh response");
      const now = Date.now() / 1000;
      const next = Object.fromEntries(
        Object.entries(ledger).filter(([, v]) => typeof v === "number" && v > now),
      );
      next[tokenHash(token)] = now + Math.min(30 * 86400, ttl);
      if (refresh !== undefined)
        next[refreshHash(refresh)] = now + Math.min(30 * 86400, refreshTtl);
      markPortalSession(
        next,
        token,
        now + Math.min(30 * 86400, refresh === undefined ? ttl : refreshTtl),
      );
      if (Object.keys(next).filter((key) => !key.startsWith("s:")).length > 4096)
        throw new Error("Token ledger full");
      await atomicJSON(ledgerFile, next);
      ledger = next;
    });
    ledgerQueue = result.catch(() => {});
    return result;
  }
  const pending = new Map(),
    rates = new Map(),
    requests = new Set();
  let active = 0,
    closing = false;
  const port = async () => loopbackPort(await backend());
  const limit = (key, max) => {
    const now = Date.now();
    let item = rates.get(key);
    if (!item || item.until < now) {
      item = { until: now + 60000, count: 0 };
      rates.set(key, item);
    }
    return ++item.count <= max;
  };
  async function upstream(method, target, data, headers = {}, timeout = 15000, signal) {
    if (closing || signal?.aborted) throw new Error("Gateway stopped");
    const backendPort = await port();
    if (closing || signal?.aborted) throw new Error("Gateway stopped");
    return await new Promise((resolve, reject) => {
      const h = {
        ...headers,
        host: backendHost,
        "x-forwarded-host": backendHost,
        "x-forwarded-proto": "https",
        "accept-encoding": "identity",
      };
      if (data !== undefined) h["content-length"] = String(data.length);
      const req = NodeHttp.request(
        {
          hostname: "127.0.0.1",
          port: backendPort,
          path: target,
          method,
          headers: h,
          agent: false,
          signal,
        },
        (res) => resolve(res),
      );
      requests.add(req);
      req.once("close", () => requests.delete(req));
      req.once("error", reject);
      req.setTimeout(timeout, () => req.destroy(new Error("Backend timeout")));
      req.end(data);
    });
  }
  async function small(method, target, data, contentType = "application/json") {
    const res = await upstream(
      method,
      target,
      data,
      data === undefined ? {} : { "content-type": contentType },
    );
    const chunks = [];
    let size = 0;
    try {
      for await (const c of res) {
        size += c.length;
        if (size > MAX_SMALL) throw new Error("Oversized response");
        chunks.push(c);
      }
    } catch (e) {
      res.destroy();
      throw e;
    }
    return { status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) };
  }
  function cleanupPending() {
    const now = Date.now();
    for (const [id, p] of pending) if (p.expires <= now) pending.delete(id);
  }
  // Full Access is opt-in only for non-Gemini Native and Hosted endpoints with
  // an approved OAuth callback. Gemini compatibility profiles retain their
  // static contract without Full Access.
  // The locally issued code is bound to that one approval ticket in memory.
  const eligibleFullAccess = (p) => !!p && !gemini && callbackOK(p.auth.redirect_uri);
  function fullAccessTicket() {
    cleanupPending();
    if (pending.size !== 1) return null;
    const [ticket, approval] = pending.entries().next().value;
    return eligibleFullAccess(approval) ? ticket : null;
  }
  function bindFullAccessCode(ticket, code) {
    if (fullAccessTicket() !== ticket || typeof code !== "string" || !code || code.length > 512)
      throw Error("Pending Full Access sign-in changed");
    pending.get(ticket).fullAccessCodeHash = tokenHash(code);
  }
  function clearPending() {
    const cleared = pending.size;
    if (cleared > 0) {
      pending.clear();
      try {
        onApproval();
      } catch {}
    }
    return cleared;
  }
  let localOrigin;
  async function publicRequest(req, res) {
    if (!route(req.method, req.url)) return send(res, 404, "Not exposed");
    if (++active > MAX_PENDING) {
      active--;
      return send(res, 429, "Busy", { "retry-after": "2" });
    }
    try {
      const [target, query = ""] = req.url.split(/\?(.*)/s, 2);
      if (target === "/mcp") {
        const auth = headerOnce(req, "authorization");
        if (
          !auth?.startsWith("Bearer ") ||
          !(ledger[tokenHash(auth.slice(7))] > Date.now() / 1000)
        ) {
          if (gemini)
            return send(
              res,
              401,
              JSON.stringify({
                error: "invalid_token",
                error_description: "Authentication required",
              }),
              {
                "content-type": "application/json; charset=utf-8",
                "www-authenticate": challenge,
              },
            );
          return send(res, 401, "Authentication required", { "www-authenticate": challenge });
        }
        observePortalToken(auth.slice(7));
        if (profile === "gemini-v2" && req.method === "GET")
          return send(res, 405, "GET streaming unavailable", { allow: "POST, DELETE" });
        const requestOrigin = headerOnce(req, "origin");
        if (requestOrigin && ![origin, "https://chatgpt.com"].includes(requestOrigin))
          return send(res, 403, "Origin not allowed");
        for (const key of [
          "accept",
          "content-type",
          "mcp-protocol-version",
          "mcp-session-id",
          "last-event-id",
        ])
          headerOnce(req, key);
        let data = req.method === "POST" ? await body(req) : undefined;
        let profileRequest, groupedRequest;
        if (grouped && data !== undefined) {
          if (!/^application\/json(?:\s*;|\s*$)/i.test(headerOnce(req, "content-type") ?? ""))
            return send(res, 415, "Unsupported media type");
          const admission = admitGroupedRequest(data, selected);
          if (admission.error) return json(res, admission.status, admission.error);
          if (admission.kind === "list" || admission.kind === "describe")
            groupedRequest = admission;
          data = admission.data;
        }
        if (gemini && data !== undefined) {
          // Keep the backend's HTTP/media checks for accepted requests, and
          // reject hidden tools even if their names are known by the client.
          if (!/^application\/json(?:\s*;|\s*$)/i.test(headerOnce(req, "content-type") ?? ""))
            return send(res, 415, "Unsupported media type");
          const admission = admitGeminiRequest(data, profile);
          if (admission.error) return json(res, admission.status, admission.error);
          profileRequest = admission.request;
          data = admission.data;
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once("close", cancel);
        try {
          if (res.destroyed) controller.abort();
          const upstreamResponse = await upstream(
            req.method,
            "/mcp",
            data,
            filterHeaders(req.headers, "request"),
            TIMEOUT,
            controller.signal,
          );
          const headers = filterHeaders(upstreamResponse.headers, "response");
          if (scope && upstreamResponse.statusCode === 401) headers["www-authenticate"] = challenge;
          if (
            upstreamResponse.statusCode === 200 &&
            (groupedRequest || (profileRequest && adaptsGeminiResponse(profileRequest.method)))
          ) {
            // Native T3 stateful POSTs return JSON. Bound the buffered adapter
            // response and fail closed on a format this profile cannot handle.
            if (!/^application\/json(?:\s*;|\s*$)/i.test(headers["content-type"] ?? "")) {
              upstreamResponse.destroy();
              return send(res, 502, "Unsupported profile response");
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of upstreamResponse) {
              size += chunk.length;
              if (size > MAX_BODY) {
                upstreamResponse.destroy();
                return send(res, 502, "Profile response too large");
              }
              chunks.push(chunk);
            }
            let adapted;
            try {
              adapted = Buffer.from(
                JSON.stringify(
                  groupedRequest
                    ? adaptGroupedResponse(groupedRequest, Buffer.concat(chunks))
                    : adaptGeminiResponse(profileRequest, Buffer.concat(chunks), profile),
                ),
              );
            } catch {
              return send(res, 502, "Invalid profile response");
            }
            if (adapted.length > MAX_BODY) return send(res, 502, "Profile response too large");
            return send(res, 200, adapted, { ...headers, "content-type": "application/json" });
          }
          res.writeHead(upstreamResponse.statusCode, {
            ...headers,
            ...safeHeaders,
            connection: "close",
          });
          res.flushHeaders();
          await NodeStreamPromises.pipeline(upstreamResponse, res);
        } catch {
          if (!res.destroyed && !res.headersSent)
            send(res, 503, "Backend unavailable; poll the existing Job ID before retrying", {
              "x-t3-request-outcome": "unknown",
            });
          else if (!res.destroyed) res.destroy();
        } finally {
          res.off("close", cancel);
          controller.abort();
        }
        return;
      }
      if (META.has(target)) {
        const r = await small("GET", target);
        if (r.status !== 200) return send(res, 502, "OAuth metadata unavailable");
        const d = JSON.parse(r.data);
        if (target.endsWith("authorization-server")) {
          delete d.dpop_signing_alg_values_supported;
          if (
            d.issuer !== backendOrigin ||
            d.authorization_endpoint !== backendOrigin + AUTH ||
            d.token_endpoint !== backendOrigin + TOKEN ||
            d.registration_endpoint !== backendOrigin + REG
          )
            return send(res, 502, "OAuth issuer mismatch");
        } else if (
          d.resource !== backendOrigin + "/mcp" ||
          JSON.stringify(d.authorization_servers) !== JSON.stringify([backendOrigin])
        )
          return send(res, 502, "OAuth resource mismatch");
        if (scope) {
          if (target.endsWith("authorization-server"))
            Object.assign(d, {
              issuer: urls.issuer,
              authorization_endpoint: urls.issuer + AUTH,
              token_endpoint: urls.issuer + TOKEN,
              registration_endpoint: urls.issuer + REG,
            });
          else Object.assign(d, { resource: urls.resource, authorization_servers: [urls.issuer] });
        }
        return json(res, 200, d);
      }
      if (!limit(target, 60)) return send(res, 429, "Try again later", { "retry-after": "60" });
      if (target === REG) {
        const data = JSON.parse(await body(req, 32768));
        const redirects = data.redirect_uris;
        if (
          !Array.isArray(redirects) ||
          !redirects.length ||
          redirects.length > 6 ||
          !redirects.every((r) => callbackOK(r))
        )
          return json(res, 400, {
            error: "invalid_redirect_uri",
            error_description: "Only approved ChatGPT and Gemini callbacks are allowed",
          });
        const r = await small("POST", REG, Buffer.from(JSON.stringify(data)));
        return send(res, r.status, r.data, { "content-type": "application/json" });
      }
      if (target === TOKEN) {
        const data = await body(req, 32768);
        const f = params(data.toString());
        if (headerOnce(req, "dpop") !== undefined || f.dpop_jkt !== undefined)
          return json(res, 400, { error: "invalid_request" });
        const refreshing = f.grant_type === "refresh_token";
        if (refreshing) {
          if (
            typeof f.refresh_token !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(f.refresh_token) ||
            !f.client_id ||
            !(ledger[refreshHash(f.refresh_token)] > Date.now() / 1000)
          )
            return json(res, 400, { error: "invalid_grant" });
        } else if (f.grant_type !== "authorization_code" || !callbackOK(f.redirect_uri)) {
          return json(res, 400, { error: "invalid_request" });
        }
        const forwarded = scope
          ? Buffer.from(new URLSearchParams(translateResource(f)).toString())
          : data;
        const r = await small("POST", TOKEN, forwarded, "application/x-www-form-urlencoded");
        if (r.status === 200) {
          const d = JSON.parse(r.data);
          if (d.token_type !== "Bearer") return send(res, 502, "Unexpected token");
          await addTokens(d, refreshing);
        }
        return send(res, r.status, r.data, { "content-type": "application/json" });
      }
      if (target === AUTH) {
        const auth = translateResource(params(query));
        if (auth.dpop_jkt !== undefined)
          return send(res, 400, "Device proof is not supported by this relay");
        if (!callbackOK(auth.redirect_uri))
          return send(res, 400, "Only approved ChatGPT, Claude and Gemini callbacks are allowed");
        const r = await small(
          "GET",
          scope ? AUTH + "?" + new URLSearchParams(auth).toString() : req.url,
        );
        const loc = r.headers.location ?? "";
        if (r.status !== 302 || !loc.startsWith("/connect-agent?")) {
          if (r.status === 302 && matchesCallback(loc, auth.redirect_uri))
            return send(res, 302, "", { location: callback(loc) });
          return send(res, 400, "SAH rejected authorization");
        }
        const approval = await small("POST", APPROVAL, Buffer.from(JSON.stringify(auth)));
        const detail = JSON.parse(approval.data);
        if (approval.status !== 200 || detail.redirectTo || detail.environmentHost !== backendHost)
          return send(res, 400, "Authorization could not be verified");
        cleanupPending();
        if (pending.size >= 24) return send(res, 429, "Too many pending requests");
        const ticket = random();
        pending.set(ticket, { auth, detail, expires: Date.now() + 300000 });
        try {
          onApproval();
        } catch {}
        const providerLabel = callbackProviderLabel(new URL(auth.redirect_uri));
        return page(
          res,
          "Approve on your Mac",
          "<p>Open this page on the Mac running <strong>SAH</strong>. Only continue if you started this connection in ChatGPT, Claude, or Gemini.</p>" +
            "<dl class='details'><div><dt class='meta-label'>Callback provider</dt><dd><strong>" +
            providerLabel +
            "</strong></dd></div><div><dt class='meta-label'>Requesting application</dt><dd><strong><bdi>" +
            esc(displayClientName(detail.clientName)) +
            "</bdi></strong><span class='unverified'>self-declared, not verified</span></dd></div><div><dt class='meta-label'>Public MCP endpoint</dt><dd class='address'>" +
            esc(urls.resource) +
            "</dd></div></dl>" +
            "<p><a href='" +
            esc(localOrigin + "/approve?ticket=" + ticket) +
            "' class='action primary' rel='noreferrer'>Continue to local approval &rarr;</a></p>",
        );
      }
      return send(res, 404, "Not exposed");
    } finally {
      active--;
    }
  }
  async function localRequest(req, res) {
    const parsed = new URL(req.url, localOrigin);
    if (parsed.origin !== localOrigin) return send(res, 404, "Not found");
    if (parsed.pathname === VFX_PATH) {
      // Same-origin iframe navigation only; never expose the vendor document
      // through the public gateway or as a directly navigated top-level page.
      if (
        req.method !== "GET" ||
        parsed.search ||
        headerOnce(req, "sec-fetch-dest") !== "iframe" ||
        headerOnce(req, "sec-fetch-site") !== "same-origin"
      )
        return send(res, 404, "Not found");
      const vfx = approvalVfxDocument(localOrigin);
      if (!vfx) return send(res, 404, "Not found");
      return send(res, 200, vfx.html, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": vfx.csp,
        "x-frame-options": "SAMEORIGIN",
        "permissions-policy":
          "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()",
      });
    }
    if (parsed.pathname !== "/approve") return send(res, 404, "Not found");
    cleanupPending();
    if (req.method === "GET") {
      const ticket = params(parsed.search, 1).ticket;
      if (!/^[A-Za-z0-9_-]{43}$/.test(ticket ?? "")) return send(res, 404, "Expired approval");
      const p = pending.get(ticket);
      if (!p) return send(res, 404, "Expired approval");
      p.csrf = random();
      return page(
        res,
        "Authorize SAH",
        "<p>Review the request before allowing an external agent to access this Mac.</p>" +
          "<div class='notice'><strong>Only approve a connection you started.</strong> Never paste a pairing code into a chat, external website, or a request you do not recognize.</div>" +
          "<dl class='details'><div><dt class='meta-label'>Callback provider</dt><dd><strong>" +
          callbackProviderLabel(new URL(p.auth.redirect_uri)) +
          "</strong></dd></div><div><dt class='meta-label'>Requesting application</dt><dd><strong><bdi>" +
          esc(displayClientName(p.detail.clientName)) +
          "</bdi></strong><span class='unverified'>self-declared, not verified</span></dd></div><div><dt class='meta-label'>OAuth callback</dt><dd class='address'>" +
          esc(p.auth.redirect_uri) +
          "</dd></div><div><dt class='meta-label'>Public MCP endpoint</dt><dd class='address'>" +
          esc(urls.resource) +
          "</dd></div></dl>" +
          "<div class='steps'>In <strong>SAH</strong>, open <strong>Settings &rarr; Connections &rarr; MCP Pairing</strong>. Choose the matching access level and create a one-time pairing code. This approval request expires after five minutes.</div>" +
          "<form method='post' action='/approve' autocomplete='off'><input type='hidden' name='ticket' value='" +
          esc(ticket) +
          "'><input type='hidden' name='csrf' value='" +
          esc(p.csrf) +
          "'><fieldset><legend>Access permissions</legend>" +
          accessChoice(
            "read-only",
            "Read only",
            "Inspect permitted workspace data without write access.",
            true,
          ) +
          accessChoice(
            "approval-required",
            "Supervised",
            "Operations requiring approval remain subject to local confirmation.",
          ) +
          (fullAccessTicket() === ticket
            ? accessChoice(
                "full-access",
                "Full Access (trusted client only)",
                "Broad operating and write privileges. Use only for a trusted client with a matching local code.",
                false,
                true,
              )
            : "") +
          "</fieldset><label class='field-label' for='pairing-code'>Local pairing code</label><input class='pairing' id='pairing-code' type='password' name='code' autocomplete='off' autocapitalize='off' spellcheck='false' required maxlength='512' aria-describedby='pairing-help'><small class='field-help' id='pairing-help'>Enter only the code generated in the local SAH app. It is not sent to the external agent.</small>" +
          (approvalVfxReady ? APPROVAL_VFX_MARKUP : "") +
          "<div class='actions'><button class='action primary' type='submit' name='decision' value='approve' data-vfx='approve'>Approve</button><button class='action secondary' type='submit' name='decision' value='deny' data-vfx='reject' formnovalidate>Reject</button></div></form>",
        200,
        // Preserve Origin on same-origin browser form POSTs, without sending
        // the local approval URL (ticket) to any external origin.
        { "referrer-policy": "same-origin" },
        localOrigin,
      );
    }
    if (req.method !== "POST" || parsed.search || headerOnce(req, "origin") !== localOrigin)
      return send(res, 403, "Local approval only");
    if (
      !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(
        headerOnce(req, "content-type") ?? "",
      )
    )
      return send(res, 415, "Expected a local form submission");
    const f = params((await body(req, 8192)).toString(), 5);
    if (
      Object.keys(f).some((key) => !["ticket", "csrf", "access", "code", "decision"].includes(key))
    )
      return send(res, 400, "Unexpected approval field");
    cleanupPending(); // The ticket may expire while the form body is being read.
    const p = pending.get(f.ticket);
    if (!p || !equal(f.csrf, p.csrf)) return send(res, 403, "Invalid approval");
    let decision;
    if (f.decision === "deny") decision = { _tag: "deny" };
    else if (
      f.decision === "approve" &&
      f.code?.length > 0 &&
      f.code.length <= 512 &&
      (["read-only", "approval-required"].includes(f.access) ||
        (f.access === "full-access" &&
          fullAccessTicket() === f.ticket &&
          equal(p.fullAccessCodeHash, tokenHash(f.code))))
    )
      decision = { _tag: "pairing-code", access: f.access, code: f.code };
    else return send(res, 400, "Invalid approval");
    pending.delete(f.ticket);
    const r = await small(
      "POST",
      DECISION,
      Buffer.from(JSON.stringify({ authorization: p.auth, decision })),
    );
    const d = JSON.parse(r.data);
    if (r.status !== 200 || !matchesCallback(d.redirectTo, p.auth.redirect_uri))
      return page(
        res,
        "Approval not completed",
        "<p>The approval code or callback was refused, or the request expired. Start sign-in again from the original client.</p>",
        400,
      );
    const destination = callback(d.redirectTo);
    if (isGeminiCallback(new URL(destination))) {
      // Do not relax the local consent form CSP for Google's multi-hop
      // redirect. A fresh user-initiated link navigation keeps that policy.
      return page(
        res,
        "Continue to Gemini",
        "<p>Return to the app promptly to finish the OAuth sign-in.</p><p><a rel='noreferrer' href='" +
          esc(destination) +
          "' class='action primary'>Continue to Gemini</a></p>",
      );
    }
    return send(res, 303, "", { location: destination });
  }
  function makeServer(local) {
    return NodeHttp.createServer(
      { maxHeaderSize: 32768, requestTimeout: 20000, headersTimeout: 10000 },
      async (req, res) => {
        try {
          if (headerOnce(req, "host") !== (local ? new URL(localOrigin).host : host))
            return send(res, 421, "Host not allowed");
          if (
            typeof req.url !== "string" ||
            req.url.length > 8192 ||
            !req.url.startsWith("/") ||
            req.url.startsWith("//") ||
            // eslint-disable-next-line no-control-regex -- Reject unsafe raw HTTP request targets.
            /[\\\x00-\x20#]/.test(req.url) ||
            req.url.split("?")[0].includes("%")
          )
            return send(res, 400, "Invalid path");
          await (local ? localRequest(req, res) : publicRequest(req, res));
        } catch {
          if (!res.headersSent) send(res, 400, "Request refused or backend unavailable");
          else res.destroy();
        }
      },
    );
  }
  const pub = makeServer(false),
    local = makeServer(true);
  const listen = (server, p) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, "127.0.0.1", () => resolve(server.address().port));
    });
  const close = async () => {
    closing = true;
    for (const req of requests) req.destroy();
    pending.clear();
    for (const s of [pub, local]) s.closeAllConnections();
    await Promise.all([pub, local].map((s) => new Promise((resolve) => s.close(() => resolve()))));
    await ledgerQueue;
  };
  try {
    const p = await listen(pub, publicPort),
      l = await listen(local, approvalPort);
    localOrigin = "http://127.0.0.1:" + l;
    return {
      publicPort: p,
      approvalPort: l,
      close,
      fullAccessTicket,
      bindFullAccessCode,
      clearPending,
      portalSessionIds,
      pending: () => {
        cleanupPending();
        return pending.size;
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
