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

// A route ID is a random base64url enrollment identifier, not an OAuth
// bearer token. The path is known before OAuth discovery. Never put actual
// access tokens, OAuth session IDs or device credentials into public URLs.
export function tenantScope(value) {
  if(typeof value!=="string"||!/^\/[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9_-]{43}$/.test(value))throw Error("Invalid tenant route");
  return value;
}
export function scopedRoute(method,target) {
  if(typeof target!=="string"||target.length>8192)return null;
  const [pathname,...query]=target.split("?");
  let scope,local;
  const well=pathname.match(/^\/(\.well-known\/oauth-(?:authorization-server|protected-resource))(\/[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9_-]{43})$/);
  if(well){scope=well[2];local="/"+well[1]+(well[1].endsWith("protected-resource")?"/mcp":"");}
  else{
    const m=pathname.match(/^(\/[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9_-]{43})(.*)$/);
    if(!m)return null;scope=m[1];local=m[2]||"/mcp";
    // The canonical public MCP resource is precisely the tenant path.
    if(m[2]&&!["/oauth/mcp/authorize","/oauth/mcp/register","/oauth/mcp/token"].includes(m[2]))return null;
  }
  const forwarded=local+(query.length?"?"+query.join("?"):"");
  return route(method,forwarded)?{scope:tenantScope(scope),path:forwarded}:null;
}
export function publicUrls(host,scope=""){
  domain(host);if(scope)tenantScope(scope);
  const origin="https://"+host,issuer=origin+scope;
  return {origin,issuer,resource:scope?issuer:origin+"/mcp",metadata:origin+"/.well-known/oauth-protected-resource"+(scope||"/mcp"),authorizationMetadata:origin+"/.well-known/oauth-authorization-server"+scope};
}
