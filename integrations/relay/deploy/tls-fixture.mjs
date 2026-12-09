// Runs only inside a disposable Docker network using synthetic credentials.
// TLS certificate verification remains enabled for HTTPS and the device WSS.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import { connectDevice } from "./device.mjs";
import { probePublicMcp } from "./ops-public-probe.mjs";
import { publicUrls } from "./protocol.mjs";
const host = "mcp-dev.example.com",
  origin = "https://" + host;
const mode = process.argv[2];
const v2 = mode === "pair-v2" || mode === "resume-v2";
const pairing = mode === "pair" || mode === "pair-v2";
const file = v2 ? "/app/state/tls-fixture-v2.json" : "/app/state/tls-fixture.json";
const call = async (path, init) =>
  fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(10000), ...init });
const get = async (path, init) => {
  const response = await call(path, init);
  return { status: response.status, headers: response.headers, text: await response.text() };
};
let credential;
if (pairing) {
  let data = "";
  for await (const chunk of process.stdin) data += chunk.toString();
  const code = data.trim().split("\n").at(-1);
  NodeAssert.match(code, /^[A-Za-z0-9_-]{43}$/);
  const result = await get("/device/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, ...(v2 ? { routeVersion: 2 } : {}) }),
  });
  NodeAssert.equal(result.status, 200);
  credential = JSON.parse(result.text);
  await NodeFSP.writeFile(file, JSON.stringify(credential), { mode: 0o600, flag: "wx" });
  NodeAssert.equal(
    (
      await get("/device/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      })
    ).status,
    403,
  );
} else credential = JSON.parse(await NodeFSP.readFile(file, "utf8"));
NodeAssert.match(
  credential.scope,
  v2 ? /^\/mcp\/p8fixturev2\/[A-Za-z0-9_-]{43}$/ : /^\/p8fixture\/[A-Za-z0-9_-]{43}$/,
);
const untrusted = await new Promise((resolve) => {
  const req = NodeHttps.get(origin + credential.scope, { ca: [] }, (res) => {
    res.resume();
    resolve(false);
  });
  req.on("error", (error) =>
    resolve(
      [
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
      ].includes(error.code),
    ),
  );
  req.setTimeout(3000, () => req.destroy());
});
NodeAssert.equal(untrusted, true, "Untrusted certificate must not pass");
const urls = publicUrls(host, credential.scope);
let forwarded = 0;
const backend = NodeHttp.createServer(async (req, res) => {
  forwarded++;
  if (req.headers.authorization !== "Bearer fixture-oauth") {
    if (req.method === "GET" && req.url === "/.well-known/oauth-protected-resource/mcp") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ resource: urls.resource, authorization_servers: [urls.issuer] }));
      return;
    }
    if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          issuer: urls.issuer,
          authorization_endpoint: urls.issuer + "/oauth/mcp/authorize",
          token_endpoint: urls.issuer + "/oauth/mcp/token",
          registration_endpoint: urls.issuer + "/oauth/mcp/register",
        }),
      );
      return;
    }
    res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="' + urls.metadata + '"' });
    res.end("fixture unauthorized");
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      path: req.url,
      host: req.headers.host,
      body: Buffer.concat(chunks).toString(),
    }),
  );
});
await new Promise((r) => backend.listen(0, "127.0.0.1", r));
const device = connectDevice({ credential, localPort: backend.address().port });
try {
  await device.ready;
  const before = forwarded;
  const wrongHost = await new Promise((resolve, reject) => {
    const req = NodeHttps.get(
      origin + credential.scope,
      { servername: host, headers: { host: "evil.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("TLS host test deadline")));
  });
  NodeAssert.equal(wrongHost, 421, "Unexpected Host must be rejected by ingress");
  NodeAssert.equal(forwarded, before);
  const root = await get("/");
  NodeAssert.equal(root.status, pairing ? 303 : 404);
  if (pairing) {
    NodeAssert.equal(root.headers.get("location"), "https://access-dev.example.com/portal/login");
    NodeAssert.equal(root.headers.get("set-cookie"), null);
    NodeAssert.equal(root.headers.get("cache-control"), "no-store");
  }
  NodeAssert.equal(forwarded, before, "Root navigation must not reach a device");
  for (const path of [
    "/healthz",
    "/readyz",
    "/metrics",
    "/api/settings",
    "/oauth/mcp/decision",
    "/mcp",
    credential.scope + "/mcp",
  ]) {
    NodeAssert.equal((await get(path)).status, 404);
  }
  const alternate = v2 ? credential.scope.slice(4) : "/mcp" + credential.scope;
  NodeAssert.equal((await get(alternate)).status, 404);
  NodeAssert.equal((await get("/.well-known/oauth-protected-resource" + alternate)).status, 404);
  const unauthorized = await get(credential.scope);
  NodeAssert.equal(unauthorized.status, 401);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const allowed = await get(credential.scope, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer fixture-oauth" },
    body,
  });
  NodeAssert.equal(allowed.status, 200);
  NodeAssert.deepEqual(JSON.parse(allowed.text), { path: "/mcp", host, body });
  NodeAssert.match(allowed.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
  const metadata = await get("/.well-known/oauth-protected-resource" + credential.scope, {
    headers: { authorization: "Bearer fixture-oauth" },
  });
  NodeAssert.equal(metadata.status, 200);
  NodeAssert.equal(JSON.parse(metadata.text).path, "/.well-known/oauth-protected-resource/mcp");
  const suffixMetadata = await get(credential.scope + "/.well-known/oauth-authorization-server");
  NodeAssert.equal(suffixMetadata.status, 200);
  NodeAssert.equal(JSON.parse(suffixMetadata.text).issuer, urls.issuer);
  const probe = await probePublicMcp(host, credential.scope);
  NodeAssert.equal(probe.status, "ok");
  NodeAssert.equal(probe.authenticatedMcpVerified, false);
  console.info(
    "P8_TLS",
    JSON.stringify({
      mode,
      https: true,
      wss: true,
      untrustedRejected: true,
      wrongHostRejected: true,
      privateRoutesBlocked: true,
      scopedRoutes: true,
      hsts: true,
      externalProbe: true,
    }),
  );
} finally {
  device.close();
  await device.done;
  backend.closeAllConnections();
  await new Promise((r) => backend.close(r));
}
