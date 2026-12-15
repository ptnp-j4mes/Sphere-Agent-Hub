/** T3 OAuth public client: the owner approves the ordinary T3 consent page.
 * No pairing code, admin credential or approval endpoint is used by the bridge. */
import http from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { endpoint, config, credential, saveCredential, withRefreshReservation } from "./state.mjs";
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
    throw Error("SAH OAuth HTTP " + response.status);
  }
  return jsonResponse(response, 65536);
}
export async function login(dir, { onAuthorize, timeoutMs = 300000, signal } = {}) {
  signal?.throwIfAborted();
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
    throw Error("SAH OAuth metadata mismatch");
  let resolveCode, rejectCode, timer, callback;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // An early error during registration must not produce an unhandled rejection.
  codePromise.catch(() => {});
  const cancel = () => rejectCode(Error("SAH OAuth sign-in cancelled"));
  signal?.addEventListener("abort", cancel, { once: true });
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
      rejectCode(Error("SAH sign-in was declined"));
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
        client_name: "SAH Desktop Commander Bridge",
        redirect_uris: [callback],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (
      typeof registration.client_id !== "string" ||
      !registration.client_id ||
      registration.client_id.length > 8192
    )
      throw Error("Invalid SAH OAuth client registration");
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
    signal?.throwIfAborted();
    timer = setTimeout(() => rejectCode(Error("SAH OAuth approval timed out")), timeoutMs);
    await onAuthorize?.(authorization.href);
    const code = await codePromise;
    signal?.throwIfAborted();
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
    signal?.throwIfAborted();
    if (String(token.token_type).toLowerCase() !== "bearer")
      throw Error("Unsupported OAuth token type");
    await saveCredential(
      dir,
      c,
      token.access_token,
      token.expires_in,
      token.refresh_token === undefined
        ? undefined
        : {
            clientId: registration.client_id,
            refreshToken: token.refresh_token,
            refreshExpiresIn: token.refresh_expires_in,
          },
    );
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

// Refresh only before a new MCP connection. Never refresh/replay a failed
// tool call, and never retry an uncertain token exchange.
export async function refreshCredential(dir, c) {
  const live = await credential(dir, c);
  if (live) return live;
  const saved = await credential(dir, c, { allowExpired: true });
  if (
    !saved ||
    typeof saved.clientId !== "string" ||
    typeof saved.refreshToken !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(saved.refreshToken) ||
    !Number.isFinite(saved.refreshExpiresAt) ||
    saved.refreshExpiresAt <= Date.now()
  )
    return null;
  const resource = endpoint(c.url);
  return withRefreshReservation(dir, saved, async () => {
    const current = await credential(dir, c, { allowExpired: true });
    if (!current || current.refreshToken !== saved.refreshToken) return credential(dir, c);
    const token = await request(resource.origin + "/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: saved.clientId,
        refresh_token: saved.refreshToken,
        resource: resource.href,
      }),
    });
    if (
      String(token.token_type).toLowerCase() !== "bearer" ||
      typeof token.refresh_token !== "string" ||
      token.refresh_token === saved.refreshToken
    )
      throw Error("Invalid OAuth refresh response");
    await saveCredential(dir, c, token.access_token, token.expires_in, {
      clientId: saved.clientId,
      refreshToken: token.refresh_token,
      refreshExpiresIn: token.refresh_expires_in,
    });
    return credential(dir, c);
  });
}
