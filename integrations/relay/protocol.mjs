import * as NodeCrypto from "node:crypto";
export const MAX_BODY = 2 * 1024 * 1024;
export const MAX_FRAME = 3 * 1024 * 1024;
export const MAX_CHUNK = 32 * 1024;
export const MAX_PENDING = 12;
export const TIMEOUT = 180_000;
export const HEARTBEAT_MS = 10_000;
export const STREAM_MAX_MS = 30 * 60_000;
export const UPLOAD_TIMEOUT_MS = 15_000;
export const MAX_BUFFERED_BODY = 16 * 1024 * 1024;
export const MAX_DEVICE_BODY = 4 * 1024 * 1024;
export const MAX_LINK_BUFFER = 8 * 1024 * 1024;
export const MAX_RELAY_BUFFER = 24 * 1024 * 1024;
export const STABLE_CONNECTION_MS = 30_000;
export const BACKEND_PROBE_MS = 15_000;
export const isEventStream = (headers) =>
  typeof headers["content-type"] === "string" &&
  /^text\/event-stream(?:\s*;|\s*$)/i.test(headers["content-type"]);
// Equal jitter avoids synchronized reconnect storms; only a stable connection
// resets the attempt counter. No request is retried by this transport.
export function reconnectDelay(attempt, random = Math.random) {
  const ceiling = Math.min(30_000, 1000 * 2 ** Math.min(5, Math.max(0, attempt)));
  return Math.floor(ceiling * (0.5 + random() * 0.5));
}
export function abortableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}
// Ordinary requests have a hard deadline. Active SSE streams instead get a
// progress deadline and a separate hard maximum lifetime, never synthetic SSE.
export function requestDeadline(onTimeout, timeout, streamMaxMs) {
  const started = Date.now();
  let timer,
    streaming = false,
    closed = false;
  const arm = () => {
    if (closed) return;
    clearTimeout(timer);
    const remaining = (streaming ? streamMaxMs : timeout) - (Date.now() - started);
    timer = setTimeout(
      onTimeout,
      Math.max(0, streaming ? Math.min(timeout, remaining) : remaining),
    );
    timer.unref();
  };
  arm();
  return {
    headers(headers) {
      if (isEventStream(headers)) {
        streaming = true;
        arm();
      }
    },
    progress() {
      if (streaming) arm();
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
const domainPattern =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const requestHeaders = new Set([
  "authorization",
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "last-event-id",
  "origin",
]);
const responseHeaders = new Set([
  "content-type",
  "www-authenticate",
  "mcp-session-id",
  "mcp-protocol-version",
  "retry-after",
  "location",
  "allow",
  "cache-control",
  "referrer-policy",
  "x-content-type-options",
  "x-frame-options",
  "content-security-policy",
  "x-t3-request-outcome",
]);
export function domain(value) {
  if (typeof value !== "string" || !domainPattern.test(value) || /^[0-9.]+$/.test(value))
    throw new Error("Configure one exact lowercase public DNS hostname");
  return value;
}
export function route(method, target) {
  if (
    typeof target !== "string" ||
    target.length > 8192 ||
    !target.startsWith("/") ||
    target.startsWith("//") ||
    // eslint-disable-next-line no-control-regex -- Reject ambiguous HTTP request targets.
    /[\\\x00-\x20#]/.test(target)
  )
    return false;
  const [path, ...query] = target.split("?");
  if (path.includes("%")) return false;
  if (path === "/mcp") return !query.length && ["GET", "POST", "DELETE"].includes(method);
  if (path === "/oauth/mcp/authorize") return method === "GET";
  if (query.length) return false;
  if (
    [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ].includes(path)
  )
    return method === "GET";
  return ["/oauth/mcp/register", "/oauth/mcp/token"].includes(path) && method === "POST";
}
export function filterHeaders(headers, direction) {
  const allowed = direction === "request" ? requestHeaders : responseHeaders;
  const output = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers))
    throw new Error("Invalid headers");
  for (const [raw, value] of Object.entries(headers)) {
    const k = raw.toLowerCase();
    if (!allowed.has(k)) continue;
    if (
      typeof value !== "string" ||
      value.length > 16384 ||
      // eslint-disable-next-line no-control-regex -- Reject header injection.
      /[\r\n\x00]/.test(value) ||
      Object.hasOwn(output, k)
    )
      throw new Error("Invalid header");
    output[k] = value;
  }
  return output;
}
export const digest = (value) => NodeCrypto.createHash("sha256").update(value).digest("hex");
export const secret = () => NodeCrypto.randomBytes(32).toString("base64url");
export const validSecret = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
export function matches(value, hash) {
  return (
    validSecret(value) &&
    typeof hash === "string" &&
    /^[a-f0-9]{64}$/.test(hash) &&
    NodeCrypto.timingSafeEqual(Buffer.from(digest(value), "hex"), Buffer.from(hash, "hex"))
  );
}
export function decodeBody(value, limit = MAX_BODY) {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(limit / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  )
    throw new Error("Invalid body");
  const data = Buffer.from(value, "base64");
  if (data.length > limit || data.toString("base64") !== value) throw new Error("Invalid body");
  return data;
}

// A route ID is a random base64url enrollment identifier, not an OAuth
// bearer token. The path is known before OAuth discovery. Never put actual
// access tokens, OAuth session IDs or device credentials into public URLs.
const reservedTenantUsers = new Set([
  "desktop01",
  "gemini-root-v1",
  "gemini-v1",
  "gemini-static-v2",
  "native-grouped-v1",
  "native-root-v1",
  "native-grouped-root-v1",
]);
export const dedicatedTenantUser = (value) =>
  typeof value === "string" &&
  /^[a-z][a-z0-9_-]{0,31}$/.test(value) &&
  !reservedTenantUsers.has(value);

function tenantParts(value) {
  if (typeof value !== "string") return null;
  const parts = value.match(/^\/(mcp\/)?([a-z][a-z0-9_-]{0,31})\/([A-Za-z0-9_-]{43})$/);
  // Named/compatibility profiles keep their exact legacy registry scope.
  return parts && parts[0] === value && (!parts[1] || dedicatedTenantUser(parts[2])) ? parts : null;
}
export function tenantScope(value) {
  if (!tenantParts(value)) throw Error("Invalid tenant route");
  return value;
}
export function dedicatedTenantScope(value) {
  const parts = tenantParts(value);
  return !!parts && dedicatedTenantUser(parts[2]);
}
export const canonicalTenantScope = (value) => !!tenantParts(value)?.[1];
export function tenantRoute(user, id, version = 1) {
  if (
    typeof user !== "string" ||
    !/^[a-z][a-z0-9_-]{0,31}$/.test(user) ||
    !validSecret(id) ||
    ![1, 2].includes(version) ||
    (version === 2 && !dedicatedTenantUser(user))
  )
    throw Error("Invalid tenant route version");
  return tenantScope((version === 2 ? "/mcp/" : "/") + user + "/" + id);
}
export function scopedRoute(method, target) {
  if (typeof target !== "string" || target.length > 8192) return null;
  const [pathname, ...query] = target.split("?");
  let scope, local;
  const well = pathname.match(
    /^\/(\.well-known\/oauth-(?:authorization-server|protected-resource))((?:\/mcp)?\/[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9_-]{43})$/,
  );
  if (well) {
    scope = well[2];
    local = "/" + well[1] + (well[1].endsWith("protected-resource") ? "/mcp" : "");
  } else {
    const m = pathname.match(/^((?:\/mcp)?\/[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9_-]{43})(.*)$/);
    if (!m) return null;
    scope = m[1];
    local = m[2] || "/mcp";
    // The canonical public MCP resource is precisely the tenant path.
    // Google Connected Apps also discovers metadata by appending this exact
    // suffix to a path-based issuer. Preserve the RFC 8414 prefixed route.
    if (
      m[2] &&
      ![
        "/oauth/mcp/authorize",
        "/oauth/mcp/register",
        "/oauth/mcp/token",
        "/.well-known/oauth-authorization-server",
      ].includes(m[2])
    )
      return null;
  }
  const forwarded = local + (query.length ? "?" + query.join("?") : "");
  return tenantParts(scope) && route(method, forwarded) ? { scope, path: forwarded } : null;
}
export function hostedRootScope(value) {
  if (!tenantScope(value).startsWith("/gemini-root-v1/"))
    throw Error("Root route requires a dedicated hosted profile enrollment");
  return value;
}
export function hostedGeminiV2Scope(value) {
  if (!tenantScope(value).startsWith("/gemini-static-v2/"))
    throw Error("Gemini v2 requires a dedicated enrollment");
  return value;
}
export const shortNativeProfiles = Object.freeze({
  "native-short": { prefix: "/native-root-v1/", path: "/mcp/native" },
  "grouped-short": { prefix: "/native-grouped-root-v1/", path: "/mcp/grouped" },
});
export function hostedNativeScope(profile, scope) {
  const definition = Object.hasOwn(shortNativeProfiles, profile)
    ? shortNativeProfiles[profile]
    : undefined;
  if (!definition || !tenantScope(scope).startsWith(definition.prefix))
    throw Error("Short native route requires a dedicated enrollment");
  return scope;
}
export function publishedScope(scope = "") {
  if (!scope) return "";
  tenantScope(scope);
  if (scope.startsWith("/gemini-static-v2/")) return "/mcp/v2";
  return Object.values(shortNativeProfiles).find((p) => scope.startsWith(p.prefix))?.path ?? scope;
}
// Public named routes are exact, and only translated by the configured relay.
// Internal device routing retains the original allowlisted paths.
export function versionedGeminiRoute(method, target) {
  return publishedMcpRoute(method, target, "/mcp/v2");
}
export function publishedMcpRoute(method, target, resource) {
  if (!["/mcp/v2", ...Object.values(shortNativeProfiles).map((p) => p.path)].includes(resource))
    return null;
  if (typeof target !== "string" || target.length > 8192) return null;
  const [path, ...query] = target.split("?");
  let local;
  if (path === resource) local = "/mcp";
  else if (path === "/.well-known/oauth-protected-resource" + resource)
    local = "/.well-known/oauth-protected-resource/mcp";
  else if (
    path === "/.well-known/oauth-authorization-server" + resource ||
    path === resource + "/.well-known/oauth-authorization-server"
  )
    local = "/.well-known/oauth-authorization-server";
  else if (
    ["/oauth/mcp/authorize", "/oauth/mcp/register", "/oauth/mcp/token"]
      .map((p) => resource + p)
      .includes(path)
  )
    local = path.slice(resource.length);
  else return null;
  const translated = local + (query.length ? "?" + query.join("?") : "");
  return route(method, translated) ? translated : null;
}
export function publicUrls(host, scope = "") {
  domain(host);
  if (
    scope &&
    !["/mcp/v2", ...Object.values(shortNativeProfiles).map((p) => p.path)].includes(scope)
  )
    tenantScope(scope);
  const origin = "https://" + host,
    issuer = origin + scope;
  return {
    origin,
    issuer,
    resource: scope ? issuer : origin + "/mcp",
    metadata: origin + "/.well-known/oauth-protected-resource" + (scope || "/mcp"),
    authorizationMetadata: origin + "/.well-known/oauth-authorization-server" + scope,
  };
}
