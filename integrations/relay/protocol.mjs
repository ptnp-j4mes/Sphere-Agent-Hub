import { createHash, timingSafeEqual, randomBytes } from "node:crypto";
export const MAX_BODY = 2 * 1024 * 1024;
export const MAX_FRAME = 3 * 1024 * 1024;
export const MAX_CHUNK = 32 * 1024;
export const MAX_PENDING = 12;
export const TIMEOUT = 180_000;
const domainPattern = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const requestHeaders = new Set(["authorization","accept","content-type","mcp-protocol-version","mcp-session-id","last-event-id","origin"]);
const responseHeaders = new Set(["content-type","www-authenticate","mcp-session-id","mcp-protocol-version","retry-after","location","allow","cache-control","referrer-policy","x-content-type-options","x-frame-options","content-security-policy"]);
export function domain(value) {
  if (typeof value !== "string" || !domainPattern.test(value) || /^[0-9.]+$/.test(value)) throw new Error("Configure one exact lowercase public DNS hostname");
  return value;
}
export function route(method, target) {
  if (typeof target !== "string" || target.length > 8192 || !target.startsWith("/") || target.startsWith("//") || /[\\\x00-\x20#]/.test(target)) return false;
  const [path, ...query] = target.split("?");
  if (path.includes("%")) return false;
  if (path === "/mcp") return !query.length && ["GET","POST","DELETE"].includes(method);
  if (path === "/oauth/mcp/authorize") return method === "GET";
  if (query.length) return false;
  if (["/.well-known/oauth-authorization-server","/.well-known/oauth-protected-resource","/.well-known/oauth-protected-resource/mcp"].includes(path)) return method === "GET";
  return ["/oauth/mcp/register","/oauth/mcp/token"].includes(path) && method === "POST";
}
export function filterHeaders(headers, direction) {
  const allowed = direction === "request" ? requestHeaders : responseHeaders;
  const output = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw new Error("Invalid headers");
  for (const [raw,value] of Object.entries(headers)) {
    const k = raw.toLowerCase();
    if (!allowed.has(k)) continue;
    if (typeof value !== "string" || value.length > 16384 || /[\r\n\x00]/.test(value) || Object.hasOwn(output,k)) throw new Error("Invalid header");
    output[k] = value;
  }
  return output;
}
export const digest = value => createHash("sha256").update(value).digest("hex");
export const secret = () => randomBytes(32).toString("base64url");
export const validSecret = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
export function matches(value, hash) {
  return validSecret(value) && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) &&
    timingSafeEqual(Buffer.from(digest(value),"hex"),Buffer.from(hash,"hex"));
}
export function decodeBody(value, limit = MAX_BODY) {
  if (typeof value !== "string" || value.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error("Invalid body");
  const data = Buffer.from(value,"base64");
  if (data.length > limit || data.toString("base64") !== value) throw new Error("Invalid body");
  return data;
}
