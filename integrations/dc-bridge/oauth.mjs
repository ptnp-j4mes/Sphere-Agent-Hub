/** T3 OAuth public client: the owner approves the ordinary T3 consent page.
 * No pairing code, admin credential or approval endpoint is used by the bridge. */
import http from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { endpoint, config, saveCredential } from "./state.mjs";
import { jsonResponse } from "./client.mjs";
const random = () => randomBytes(32).toString("base64url");
async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error("T3 OAuth HTTP " + response.status);
  }
  return jsonResponse(response, 65536);
}
export async function login(dir, { onAuthorize, timeoutMs = 300000 } = {}) {
  const c = await config(dir);
  if (!c.enabled) throw Error("Enable DC Bridge in the local Agent Manager first");
  const resource = endpoint(c.url),
    issuer = resource.origin;
  const state = random(),
    verifier = random();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  // Pin metadata to the same exact loopback origin; never follow redirects.
  const protectedResource = await request(issuer + "/.well-known/oauth-protected-resource/mcp");
  const metadata = await request(issuer + "/.well-known/oauth-authorization-server");
  const routes = {
    authorization_endpoint: issuer + "/oauth/mcp/authorize",
    token_endpoint: issuer + "/oauth/mcp/token",
    registration_endpoint: issuer + "/oauth/mcp/register",
  };
  if (
    protectedResource.resource !== resource.href ||
    JSON.stringify(protectedResource.authorization_servers) !== JSON.stringify([issuer]) ||
    metadata.issuer !== issuer ||
    Object.entries(routes).some(([k, v]) => metadata[k] !== v)
  )
    throw Error("T3 OAuth metadata mismatch");
  let resolveCode, rejectCode, timer, callback;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // An early error during registration must not produce an unhandled rejection.
  codePromise.catch(() => {});
  const server = http.createServer((req, res) => {
    const reply = (status, message) => {
      res.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'",
      });
      res.end(message);
    };
    if (!callback || req.method !== "GET" || req.headers.host !== new URL(callback).host)
      return reply(400, "Invalid callback");
    let u;
    try {
      u = new URL(req.url, callback);
    } catch {
      return reply(400, "Invalid callback");
    }
    if (
      u.origin !== new URL(callback).origin ||
      u.pathname !== "/callback" ||
      u.searchParams.getAll("state").length !== 1 ||
      u.searchParams.get("state") !== state ||
      u.searchParams.getAll("iss").length !== 1 ||
      u.searchParams.get("iss") !== issuer
    )
      return reply(400, "Invalid callback");
    if (u.searchParams.has("error")) {
      rejectCode(Error("T3 sign-in was declined"));
      return reply(400, "Sign-in declined. Return to your terminal.");
    }
    const code = u.searchParams.get("code");
    if (!code || u.searchParams.getAll("code").length !== 1 || code.length > 4096)
      return reply(400, "Invalid authorization code");
    resolveCode(code);
    reply(200, "Authorization received. Return to your terminal to verify sign-in.");
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    callback = "http://127.0.0.1:" + server.address().port + "/callback";
    const registration = await request(routes.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "T3 Desktop Commander Bridge",
        redirect_uris: [callback],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (
      typeof registration.client_id !== "string" ||
      !registration.client_id ||
      registration.client_id.length > 8192
    )
      throw Error("Invalid T3 OAuth client registration");
    const authorization = new URL(routes.authorization_endpoint);
    authorization.search = new URLSearchParams({
      response_type: "code",
      client_id: registration.client_id,
      redirect_uri: callback,
      resource: resource.href,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    timer = setTimeout(() => rejectCode(Error("T3 OAuth approval timed out")), timeoutMs);
    await onAuthorize?.(authorization.href);
    const code = await codePromise;
    const token = await request(routes.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: registration.client_id,
        redirect_uri: callback,
        code_verifier: verifier,
        resource: resource.href,
      }),
    });
    if (String(token.token_type).toLowerCase() !== "bearer")
      throw Error("Unsupported OAuth token type");
    await saveCredential(dir, c, token.access_token, token.expires_in);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}
