import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { createRelay } from "./relay.mjs";
import {
  issueUser,
  enrollUser,
  revokeUser,
  listUsers,
  authenticateUser,
} from "./registry-sqlite.mjs";
import { createNativeGateway } from "./native-gateway.mjs";
import { connectDevice } from "./device.mjs";
import { publicUrls, scopedRoute, secret } from "./protocol.mjs";
const host = "multi-relay.example.com",
  origin = "https://" + host;
const callback = "https://chatgpt.com/connector/oauth/test";
const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
const close = (s) => {
  s.closeAllConnections();
  return new Promise((r) => s.close(r));
};
function call(port, target, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const b =
      body === undefined
        ? undefined
        : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: target,
        method,
        headers: {
          host,
          ...(b ? { "content-length": String(b.length), "content-type": "application/json" } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (x) => chunks.push(x));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("Test deadline")));
    req.end(b);
  });
}
async function fixture(t, options = {}) {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-multi-relay-")));
  const state = path.join(folder, "registry");
  const relay = await createRelay({
    host,
    state,
    port: 0,
    multiUser: true,
    logger: () => {},
    ...options,
  });
  const resources = [],
    links = [];
  t.after(async () => {
    for (const d of links) {
      d.close();
      await d.done;
    }
    await relay.close();
    for (const f of resources.reverse()) await f();
    await fs.rm(folder, { recursive: true, force: true });
  });
  const enroll = async (user, routeVersion) => {
    const code = await issueUser(state, host, user);
    const r = await call(relay.port, "/device/pair", {
      method: "POST",
      body: { code, ...(routeVersion === undefined ? {} : { routeVersion }) },
    });
    assert.equal(r.status, 200);
    assert.equal(
      (await call(relay.port, "/device/pair", { method: "POST", body: { code } })).status,
      403,
    );
    return JSON.parse(r.text);
  };
  const connect = async (credential, localPort) => {
    const d = connectDevice({
      credential,
      localPort,
      relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
      allowTestLoopback: true,
    });
    links.push(d);
    await d.ready;
    return d;
  };
  const server = async (fn) => {
    const s = http.createServer(fn);
    const port = await listen(s);
    resources.push(() => close(s));
    return port;
  };
  return { folder, state, relay, enroll, connect, server, resources };
}
test("SQLite enrollments are one-use, scoped, hash-only, durable and independently revoked", async (t) => {
  const f = await fixture(t);
  const a = await f.enroll("user01"),
    b = await f.enroll("user02");
  assert.match(a.scope, /^\/user01\/[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.scope, b.scope);
  assert.equal((await authenticateUser(f.state, host, a.key)).scope, a.scope);
  assert.equal(await authenticateUser(f.state, host, secret()), null);
  await assert.rejects(issueUser(f.state, host, "user01"));
  assert.equal((await listUsers(f.state)).length, 2);
  const db = path.join(f.state, "relay-users.sqlite");
  assert.equal((await fs.stat(db)).mode & 0o077, 0);
  assert.ok(!(await fs.readFile(db)).includes(Buffer.from(a.key)));
  await revokeUser(f.state, "user01");
  assert.equal(await authenticateUser(f.state, host, a.key), null);
  assert.equal((await authenticateUser(f.state, host, b.key)).scope, b.scope);
  const next = await f.enroll("user01");
  assert.notEqual(next.scope, a.scope);
  assert.equal((await listUsers(f.state)).length, 2);
  assert.equal(scopedRoute("GET", a.scope + "/mcp"), null);
  assert.equal(scopedRoute("POST", a.scope + "/oauth/mcp/decision"), null);
  assert.equal(scopedRoute("GET", a.scope + "/../api"), null);
  assert.equal(scopedRoute("POST", a.scope + "?token=x"), null);
  assert.deepEqual(scopedRoute("POST", next.scope), { scope: next.scope, path: "/mcp" });
});
test("legacy and v2 native gateways coexist with separate OAuth audiences and reject cross-tenant bearer and resource", async (t) => {
  const f = await fixture(t);
  const a = await f.enroll("user01"),
    b = await f.enroll("user02", 2);
  assert.match(b.scope, /^\/mcp\/user02\/[A-Za-z0-9_-]{43}$/);
  const privateOrigins = new Set();
  const tokens = { user01: secret(), user02: secret() };
  let callsA = 0,
    callsB = 0;
  async function gateway(credential, user) {
    const token = tokens[user];
    const port = await f.server(async (req, res) => {
      let data = "";
      for await (const chunk of req) data += chunk;
      let answer;
      const privateOrigin = "https://" + req.headers.host;
      privateOrigins.add(privateOrigin);
      if (req.url === "/.well-known/oauth-authorization-server")
        answer = {
          issuer: privateOrigin,
          authorization_endpoint: privateOrigin + "/oauth/mcp/authorize",
          token_endpoint: privateOrigin + "/oauth/mcp/token",
          registration_endpoint: privateOrigin + "/oauth/mcp/register",
        };
      else if (req.url.startsWith("/.well-known/oauth-protected-resource"))
        answer = { resource: privateOrigin + "/mcp", authorization_servers: [privateOrigin] };
      else if (req.url === "/oauth/mcp/token") {
        assert.equal(new URLSearchParams(data).get("resource"), privateOrigin + "/mcp");
        answer = { token_type: "Bearer", access_token: token, expires_in: 3600 };
      } else if (req.url === "/mcp") {
        if (user === "user01") callsA++;
        else callsB++;
        assert.equal(req.headers.authorization, "Bearer " + token);
        answer = { user };
      } else {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
    const g = await createNativeGateway({
      host,
      scope: credential.scope,
      folder: path.join(f.folder, user),
      backend: async () => "http://127.0.0.1:" + port + "/",
    });
    f.resources.push(() => g.close());
    return f.connect(credential, g.publicPort);
  }
  const da = await gateway(a, "user01"),
    db = await gateway(b, "user02");
  const urlsA = publicUrls(host, a.scope),
    urlsB = publicUrls(host, b.scope);
  const [ma, mb] = await Promise.all([
    call(f.relay.port, new URL(urlsA.metadata).pathname),
    call(f.relay.port, new URL(urlsB.metadata).pathname),
  ]);
  assert.equal(JSON.parse(ma.text).resource, urlsA.resource);
  assert.equal(JSON.parse(mb.text).resource, urlsB.resource);
  const meta = JSON.parse(
    (await call(f.relay.port, new URL(urlsA.authorizationMetadata).pathname)).text,
  );
  assert.equal(meta.issuer, urlsA.issuer);
  assert.equal(meta.token_endpoint, urlsA.issuer + "/oauth/mcp/token");
  for (const endpoint of [
    new URL(urlsB.authorizationMetadata).pathname,
    b.scope + "/.well-known/oauth-authorization-server",
  ]) {
    const metadata = await call(f.relay.port, endpoint);
    assert.equal(metadata.status, 200);
    const doc = JSON.parse(metadata.text);
    assert.equal(doc.issuer, urlsB.issuer);
    assert.equal(doc.authorization_endpoint, urlsB.issuer + "/oauth/mcp/authorize");
    assert.equal(doc.token_endpoint, urlsB.issuer + "/oauth/mcp/token");
    assert.equal(doc.registration_endpoint, urlsB.issuer + "/oauth/mcp/register");
  }
  assert.ok(privateOrigins.has(origin));
  assert.ok(
    [...privateOrigins].some((url) => /^https:\/\/[a-f0-9]{32}\.t3-mcp\.invalid$/.test(url)),
  );
  assert.equal(
    (await call(f.relay.port, b.scope)).headers["www-authenticate"],
    'Bearer resource_metadata="' + urlsB.metadata + '"',
  );
  // Route versions are distinct enrollments, not aliases or HTTP redirects.
  assert.equal((await call(f.relay.port, "/mcp" + a.scope)).status, 404);
  assert.equal((await call(f.relay.port, b.scope.slice(4))).status, 404);
  assert.equal((await call(f.relay.port, b.scope + "/oauth/mcp/decision")).status, 404);
  assert.equal(
    (await call(f.relay.port, a.scope)).headers["www-authenticate"],
    'Bearer resource_metadata="' + urlsA.metadata + '"',
  );
  assert.equal((await call(f.relay.port, "/mcp")).status, 404);
  const grant = (scope, resource, proof) =>
    call(f.relay.port, scope + "/oauth/mcp/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(proof ? { dpop: proof } : {}),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: callback,
        resource,
        code: "fixture",
      }).toString(),
    });
  assert.equal((await grant(a.scope, urlsA.resource, "unsupported-proof")).status, 400);
  assert.equal((await grant(a.scope, urlsB.resource)).status, 400);
  assert.equal((await grant(b.scope, urlsA.resource)).status, 400);
  assert.equal((await grant(b.scope, origin + b.scope.slice(4))).status, 400);
  assert.equal((await grant(a.scope, urlsA.resource)).status, 200);
  assert.equal((await grant(b.scope, urlsB.resource)).status, 200);
  const invoke = (scope, token) =>
    call(f.relay.port, scope, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
  assert.equal((await invoke(b.scope, tokens.user01)).status, 401);
  assert.equal((await invoke(a.scope, tokens.user02)).status, 401);
  assert.equal((await invoke("/mcp" + a.scope, tokens.user01)).status, 404);
  assert.equal((await invoke(b.scope.slice(4), tokens.user02)).status, 404);
  assert.equal(callsA, 0);
  assert.equal(callsB, 0);
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      i % 2 ? invoke(a.scope, tokens.user01) : invoke(b.scope, tokens.user02),
    ),
  );
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.text).user, i % 2 ? "user01" : "user02");
  }
  await revokeUser(f.state, "user01");
  assert.equal((await invoke(a.scope, tokens.user01)).status, 404);
  assert.equal((await invoke(b.scope, tokens.user02)).status, 200);
  assert.equal(callsB, 5);
  da.close();
  await da.done;
  db.close();
  await db.done;
});
test("interrupted requests are cancelled, never replayed, and reconnect does not affect a different user", async (t) => {
  const f = await fixture(t, { requestTimeout: 800 });
  const a = await f.enroll("user01"),
    b = await f.enroll("user02");
  let started, closed;
  const arrived = new Promise((r) => (started = r)),
    aborted = new Promise((r) => (closed = r));
  let count = 0;
  const pa = await f.server((req, res) => {
    count++;
    if (req.url === "/mcp" && req.method === "POST" && count === 1) {
      started();
      res.once("close", closed);
      return;
    }
    res.end("a");
  });
  const pb = await f.server((_req, res) => res.end("b"));
  const da = await f.connect(a, pa);
  await f.connect(b, pb);
  const pending = call(f.relay.port, a.scope, { method: "POST", body: {} });
  await arrived;
  da.close();
  await da.done;
  assert.equal((await pending).status, 503);
  await aborted;
  assert.equal((await call(f.relay.port, b.scope)).text, "b");
  await f.connect(a, pa);
  assert.equal(count, 1, "Interrupted work was replayed");
  assert.equal((await call(f.relay.port, a.scope)).text, "a");
  assert.equal(count, 2);
});
test("long request timeout cancels upstream and preserves other device capacity", async (t) => {
  const f = await fixture(t, { requestTimeout: 250 });
  const a = await f.enroll("user01"),
    b = await f.enroll("user02");
  let started, closed;
  const arrived = new Promise((r) => (started = r)),
    aborted = new Promise((r) => (closed = r));
  const pa = await f.server((_req, res) => {
    res.once("close", closed);
    started();
  });
  const pb = await f.server((_req, res) => res.end("b"));
  await f.connect(a, pa);
  await f.connect(b, pb);
  const pending = call(f.relay.port, a.scope, { method: "POST", body: {} });
  await arrived;
  assert.equal((await call(f.relay.port, b.scope)).text, "b");
  assert.equal((await pending).status, 504);
  await aborted;
});
test("per-device in-flight limit cannot consume another tenant's capacity", async (t) => {
  const f = await fixture(t, { requestTimeout: 5000 });
  const a = await f.enroll("user01"),
    b = await f.enroll("user02");
  const waiting = [];
  let all;
  const arrived = new Promise((r) => (all = r));
  const pa = await f.server((_req, res) => {
    waiting.push(res);
    if (waiting.length === 12) all();
  });
  const pb = await f.server((_req, res) => res.end("other"));
  await f.connect(a, pa);
  await f.connect(b, pb);
  const calls = Array.from({ length: 12 }, () =>
    call(f.relay.port, a.scope, { method: "POST", body: {} }),
  );
  await arrived;
  assert.equal((await call(f.relay.port, a.scope, { method: "POST", body: {} })).status, 503);
  assert.equal((await call(f.relay.port, b.scope)).text, "other");
  for (const r of waiting) r.end("done");
  assert.ok((await Promise.all(calls)).every((r) => r.status === 200 && r.text === "done"));
});
test("concurrent enrollment cannot consume a SQLite pairing code twice", async (t) => {
  const f = await fixture(t);
  const code = await issueUser(f.state, host, "user01");
  const result = await Promise.all(
    Array.from({ length: 4 }, () => enrollUser(f.state, host, code)),
  );
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal((await listUsers(f.state))[0].deviceId, result.find(Boolean).id);
});
test("a concurrent burst cannot race the per-tenant admission limit", async (t) => {
  const f = await fixture(t, { requestTimeout: 3000 });
  const a = await f.enroll("user01");
  const waiting = [];
  let reached;
  const admitted = new Promise((r) => (reached = r));
  const pa = await f.server((_req, res) => {
    waiting.push(res);
    if (waiting.length === 12) reached();
  });
  await f.connect(a, pa);
  let rejected = 0;
  let doneRejected;
  const rejectedAll = new Promise((r) => (doneRejected = r));
  const jobs = Array.from({ length: 20 }, () =>
    call(f.relay.port, a.scope, { method: "POST", body: {} }).then((r) => {
      if (r.status === 503 && ++rejected === 8) doneRejected();
      return r;
    }),
  );
  await Promise.all([admitted, rejectedAll]);
  assert.equal(waiting.length, 12);
  for (const r of waiting) r.end("done");
  const result = await Promise.all(jobs);
  assert.equal(result.filter((r) => r.status === 200).length, 12);
  assert.equal(result.filter((r) => r.status === 503).length, 8);
});

test("P2 refresh admission stays scoped, hash-only and durable across gateway restart", async (t) => {
  const f = await fixture(t);
  const a = await f.enroll("user01", 2),
    b = await f.enroll("user02");
  const first = {
    token_type: "Bearer",
    access_token: secret(),
    expires_in: 86400,
    refresh_token: secret(),
    refresh_expires_in: 2592000,
  };
  const second = { ...first, access_token: secret(), refresh_token: secret() };
  let refreshCalls = 0;
  const port = await f.server(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const fields = new URLSearchParams(data);
    if (req.url === "/oauth/mcp/token" && fields.get("grant_type") === "authorization_code") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(first));
    }
    if (req.url === "/oauth/mcp/token" && fields.get("grant_type") === "refresh_token") {
      refreshCalls++;
      assert.equal(fields.get("resource"), "https://" + req.headers.host + "/mcp");
      assert.equal(fields.get("refresh_token"), first.refresh_token);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(second));
    }
    if (req.url === "/mcp") {
      res.writeHead(200);
      return res.end("ok");
    }
    res.writeHead(404);
    res.end();
  });
  const gateway = (credential, folder) =>
    createNativeGateway({
      host,
      scope: credential.scope,
      folder,
      backend: async () => "http://127.0.0.1:" + port + "/",
    });
  const folder = path.join(f.folder, "refresh-a");
  let ga = await gateway(a, folder);
  f.resources.push(() => ga.close());
  const gb = await gateway(b, path.join(f.folder, "refresh-b"));
  f.resources.push(() => gb.close());
  const token = (g, grant, fields) =>
    call(g.publicPort, "/oauth/mcp/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: grant, ...fields }).toString(),
    });
  const issued = await token(ga, "authorization_code", {
    redirect_uri: callback,
    resource: publicUrls(host, a.scope).resource,
    code: "fixture",
  });
  assert.equal(issued.status, 200);
  assert.equal(JSON.parse(issued.text).refresh_token, first.refresh_token);
  const refresh = (g, credential) =>
    token(g, "refresh_token", {
      client_id: "fixture",
      resource: publicUrls(host, credential.scope).resource,
      refresh_token: first.refresh_token,
    });
  assert.equal((await refresh(gb, b)).status, 400);
  assert.equal(refreshCalls, 0);
  await ga.close();
  ga = await gateway(a, folder);
  const rotated = await refresh(ga, a);
  assert.equal(rotated.status, 200);
  assert.equal(JSON.parse(rotated.text).access_token, second.access_token);
  assert.equal(refreshCalls, 1);
  assert.equal(
    (
      await call(ga.publicPort, "/mcp", {
        headers: { authorization: "Bearer " + second.access_token },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call(gb.publicPort, "/mcp", {
        headers: { authorization: "Bearer " + second.access_token },
      })
    ).status,
    401,
  );
  for (const file of await fs.readdir(folder)) {
    const raw = await fs.readFile(path.join(folder, file), "utf8");
    for (const value of [
      first.access_token,
      first.refresh_token,
      second.access_token,
      second.refresh_token,
    ])
      assert.ok(!raw.includes(value));
  }
  // Old hashes stay available for backend replay detection.
  assert.equal((await refresh(ga, a)).status, 200);
  assert.equal(refreshCalls, 2);
});

test("v2 enrollment is negotiated, one-use and reserved profiles cannot take canonical tenant routes", async (t) => {
  const f = await fixture(t);
  const code = await issueUser(f.state, host, "user03");
  const pair = (routeVersion) =>
    call(f.relay.port, "/device/pair", {
      method: "POST",
      body: { code, routeVersion },
    });
  for (const invalid of [0, 3, "2", null]) assert.equal((await pair(invalid)).status, 400);
  const good = await pair(2);
  assert.equal(good.status, 200);
  const d = JSON.parse(good.text);
  assert.match(d.scope, /^\/mcp\/user03\/[A-Za-z0-9_-]{43}$/);
  assert.equal((await authenticateUser(f.state, host, d.key)).scope, d.scope);
  assert.equal((await pair(2)).status, 403);
  assert.equal((await pair(1)).status, 403);
  const reserved = await issueUser(f.state, host, "native-root-v1");
  assert.equal(
    (
      await call(f.relay.port, "/device/pair", {
        method: "POST",
        body: { code: reserved, routeVersion: 2 },
      })
    ).status,
    403,
  );
  const legacy = await call(f.relay.port, "/device/pair", {
    method: "POST",
    body: { code: reserved },
  });
  assert.equal(legacy.status, 200);
  assert.match(JSON.parse(legacy.text).scope, /^\/native-root-v1\//);
  const id = "a".repeat(43);
  const resource = "/mcp/user03/" + id;
  for (const invalid of [
    "/mcp/native-root-v1/" + id,
    "/mcp/desktop01/" + id,
    "/mcp/user03/" + id + "/mcp",
    resource + "?token=foo",
    resource + "/oauth/mcp/decision",
    "/mcp/user03/%61" + id.slice(1),
    "/mcp//user03/" + id,
    resource + "/../token",
    resource + "/",
  ])
    assert.equal(scopedRoute("GET", invalid), null, invalid);
  assert.deepEqual(scopedRoute("POST", resource), { scope: resource, path: "/mcp" });
  assert.deepEqual(scopedRoute("GET", "/.well-known/oauth-protected-resource" + resource), {
    scope: resource,
    path: "/.well-known/oauth-protected-resource/mcp",
  });
  assert.equal(scopedRoute("POST", resource + "/.well-known/oauth-authorization-server"), null);
  assert.deepEqual(scopedRoute("GET", resource + "/oauth/mcp/authorize?state=x"), {
    scope: resource,
    path: "/oauth/mcp/authorize?state=x",
  });
  const oldMcpUser = await f.enroll("mcp");
  assert.match(oldMcpUser.scope, /^\/mcp\/[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(scopedRoute("POST", oldMcpUser.scope), {
    scope: oldMcpUser.scope,
    path: "/mcp",
  });
});

// Use actual relay, native gateway and the portal. The fake backend represents
// the existing local OAuth authority and records the exact grants it issues.
test("central MCP brokers two independent locally approved grants, rotates and revokes without cross-routing", async (t) => {
  const { createHash } = await import("node:crypto");
  const { setPortalAccount, disablePortalAccount } = await import("./portal-store.mjs");
  const portalHost = "access-multi.example.com",
    portalOrigin = "https://" + portalHost;
  const password = "central-fixture-only-password";
  const f = await fixture(t, { centralMcp: true, userPortal: true, portalHost });
  await setPortalAccount(f.state, "user01", "member", password);
  await setPortalAccount(f.state, "user02", "member", password);
  const a = await f.enroll("user01", 2),
    b = await f.enroll("user02", 2);
  await setPortalAccount(f.state, "operator", "admin", password);
  const localTokens = new Map(),
    calls = [],
    decisions = [];
  const callbackPath = "/oauth/mcp/central-callback";
  const encode = (obj) => new URLSearchParams(obj).toString();
  const sha = (v) => createHash("sha256").update(v).digest("base64url");
  async function gateway(credential, user) {
    const localCodes = new Map(),
      localRefresh = new Map(),
      clients = new Map();
    const port = await f.server(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const url = new URL(req.url, "https://" + req.headers.host);
      const reply = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/oauth/mcp/register") {
        const data = JSON.parse(raw);
        assert.deepEqual(data.redirect_uris, [origin + callbackPath]);
        const id = secret();
        clients.set(id, data);
        return reply(201, { client_id: id });
      }
      if (url.pathname === "/oauth/mcp/authorize") {
        assert.ok(clients.has(url.searchParams.get("client_id")));
        res.writeHead(302, { location: "/connect-agent?fixture=1" });
        return res.end();
      }
      if (url.pathname === "/oauth/mcp/approval")
        return reply(200, { clientName: "Test connector", environmentHost: req.headers.host });
      if (url.pathname === "/oauth/mcp/decision") {
        const { authorization, decision } = JSON.parse(raw);
        decisions.push({ user, decision });
        assert.equal(decision._tag, "pairing-code");
        assert.equal(decision.access, "approval-required");
        const code = secret();
        localCodes.set(code, authorization);
        const dest = new URL(authorization.redirect_uri);
        dest.searchParams.set("code", code);
        dest.searchParams.set("state", authorization.state);
        dest.searchParams.set("iss", url.origin);
        return reply(200, { redirectTo: dest.href });
      }
      if (url.pathname === "/oauth/mcp/token") {
        const p = Object.fromEntries(new URLSearchParams(raw));
        const isRefresh = p.grant_type === "refresh_token";
        const grant = isRefresh ? localRefresh.get(p.refresh_token) : localCodes.get(p.code);
        if (
          !grant ||
          grant.client_id !== p.client_id ||
          p.resource !== url.origin + "/mcp" ||
          (!isRefresh && sha(p.code_verifier) !== grant.code_challenge)
        )
          return reply(400, { error: "invalid_grant" });
        if (isRefresh) localRefresh.delete(p.refresh_token);
        else localCodes.delete(p.code);
        const token = secret(),
          refresh = secret();
        localRefresh.set(refresh, grant);
        localTokens.set(token, user);
        return reply(200, {
          token_type: "Bearer",
          access_token: token,
          refresh_token: refresh,
          expires_in: 3600,
          refresh_expires_in: 7200,
          scope: "orchestration:read orchestration:operate",
        });
      }
      if (url.pathname === "/mcp") {
        const token = req.headers.authorization?.slice(7);
        if (localTokens.get(token) !== user) return reply(401, { error: "invalid_token" });
        calls.push(user);
        return reply(200, { user });
      }
      return reply(404, {});
    });
    const g = await createNativeGateway({
      host,
      scope: credential.scope,
      folder: path.join(f.folder, user),
      backend: async () => "http://127.0.0.1:" + port + "/",
    });
    f.resources.push(() => g.close());
    const link = await f.connect(credential, g.publicPort);
    return { g, link };
  }
  const da = await gateway(a, "user01"),
    db = await gateway(b, "user02");
  const req = (target, options) => call(f.relay.port, target, options);
  const formCall = (target, data, headers = {}) =>
    req(target, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: encode(data),
    });
  const invoke = (token, resource = "/mcp", extra = {}) =>
    req(resource, {
      method: "POST",
      headers: { authorization: "Bearer " + token, ...extra },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
  const meta = JSON.parse((await req("/.well-known/oauth-protected-resource/mcp")).text);
  assert.equal(meta.resource, origin + "/mcp");
  assert.equal(meta.sah_central_gateway_version, 1);
  assert.deepEqual(meta.authorization_servers, [origin]);
  assert.equal(
    (await req("/mcp")).headers["www-authenticate"],
    'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"',
  );
  assert.equal(
    (
      await req("/oauth/mcp/register", {
        method: "POST",
        body: { redirect_uris: ["https://evil.example"] },
      })
    ).status,
    400,
  );
  const registration = await req("/oauth/mcp/register", {
    method: "POST",
    body: { client_name: "ChatGPT fixture", redirect_uris: [callback] },
  });
  assert.equal(registration.status, 201, registration.text);
  const client = JSON.parse(registration.text).client_id;
  const registerToken = (code, verifier) =>
    formCall("/oauth/mcp/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: client,
      redirect_uri: callback,
      resource: origin + "/mcp",
    });
  async function consent(user, device) {
    const verifier = secret(),
      state = secret();
    const auth = await req(
      "/oauth/mcp/authorize?" +
        encode({
          client_id: client,
          redirect_uri: callback,
          response_type: "code",
          state,
          code_challenge_method: "S256",
          code_challenge: sha(verifier),
          resource: origin + "/mcp",
        }),
    );
    assert.equal(auth.status, 303, auth.text);
    const portalUrl = new URL(auth.headers.location);
    assert.equal(portalUrl.origin, portalOrigin);
    const ticket = portalUrl.searchParams.get("ticket");
    const signIn = await req(portalUrl.pathname + portalUrl.search, {
      headers: { host: portalHost },
    });
    assert.match(signIn.text, new RegExp(ticket));
    const login = await formCall(
      "/portal/login",
      { user, password, ticket },
      { host: portalHost, origin: portalOrigin },
    );
    assert.equal(login.status, 303, login.text);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const confirm = await req(login.headers.location, { headers: { host: portalHost, cookie } });
    assert.equal(confirm.status, 200, confirm.text);
    const csrf = /name="csrf" value="([^"]+)"/.exec(confirm.text)[1];
    assert.equal(
      (
        await formCall(
          "/portal/central",
          { csrf: "wrong", ticket },
          { host: portalHost, origin: portalOrigin, cookie },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await formCall(
          "/portal/central",
          { csrf, ticket, user: "other" },
          { host: portalHost, origin: portalOrigin, cookie },
        )
      ).status,
      403,
    );
    const next = await formCall(
      "/portal/central",
      { csrf, ticket },
      { host: portalHost, origin: portalOrigin, cookie },
    );
    assert.equal(next.status, 200, next.text);
    const link = new URL(/href="(https:[^"]+)"/.exec(next.text)[1].replaceAll("&amp;", "&"));
    const handoff = await req(link.pathname + link.search);
    assert.equal(handoff.status, 200, handoff.text);
    const local = new URL(
      /href='(http:\/\/127\.0\.0\.1:\d+\/approve\?ticket=[^']+)'/.exec(handoff.text)[1],
    );
    assert.equal(local.port, String(device.g.approvalPort));
    const approval = await fetch(local);
    assert.equal(approval.status, 200);
    const page = await approval.text();
    assert.match(page, /SAH Central Gateway/);
    assert.doesNotMatch(page, /value='full-access'/);
    const localCsrf = /name='csrf' value='([^']+)'/.exec(page)[1];
    const submit = await fetch(local.origin + "/approve", {
      method: "POST",
      redirect: "manual",
      headers: { origin: local.origin, "content-type": "application/x-www-form-urlencoded" },
      body: encode({
        ticket: local.searchParams.get("ticket"),
        csrf: localCsrf,
        decision: "approve",
        access: "approval-required",
        code: "fixture-pairing-code",
      }),
    });
    assert.equal(submit.status, 200);
    const approved = await submit.text();
    const redirect = new URL(/href='(https:[^']+)'/.exec(approved)[1].replaceAll("&amp;", "&"));
    assert.equal(redirect.pathname, callbackPath);
    const broker = await req(redirect.pathname + redirect.search);
    assert.equal(broker.status, 303, broker.text);
    const result = new URL(broker.headers.location);
    assert.equal(result.origin + result.pathname, callback);
    assert.equal(result.searchParams.get("iss"), origin);
    assert.equal(result.searchParams.get("state"), state);
    assert.equal((await req(redirect.pathname + redirect.search)).status, 400);
    return { code: result.searchParams.get("code"), verifier };
  }
  const ca = await consent("user01", da);
  const cb = await consent("user02", db);
  const ra = await registerToken(ca.code, ca.verifier),
    rb = await registerToken(cb.code, cb.verifier);
  assert.equal(ra.status, 200, ra.text);
  assert.equal(rb.status, 200, rb.text);
  assert.equal((await registerToken(ca.code, ca.verifier)).status, 400);
  const ta = JSON.parse(ra.text),
    tb = JSON.parse(rb.text);
  assert.notEqual(ta.access_token, tb.access_token);
  assert.equal(localTokens.has(ta.access_token), false);
  assert.equal((await invoke(ta.access_token, a.scope)).status, 401);
  assert.equal((await invoke(tb.access_token, a.scope)).status, 401);
  assert.equal((await invoke([...localTokens.keys()][0])).status, 401);
  for (const [i, result] of (
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => invoke(i % 2 ? ta.access_token : tb.access_token)),
    )
  ).entries()) {
    assert.equal(result.status, 200, result.text);
    assert.equal(JSON.parse(result.text).user, i % 2 ? "user01" : "user02");
  }
  // An offline target must never silently use another connected device.
  da.link.close();
  await da.link.done;
  assert.equal((await invoke(ta.access_token)).status, 503);
  assert.equal(JSON.parse((await invoke(tb.access_token)).text).user, "user02");
  await f.connect(a, da.g.publicPort);
  assert.equal(JSON.parse((await invoke(ta.access_token)).text).user, "user01");
  const bad = await consent("user01", da);
  assert.equal((await registerToken(bad.code, secret())).status, 400);
  assert.equal((await registerToken(bad.code, bad.verifier)).status, 400);
  const refresh = (token) =>
    formCall("/oauth/mcp/token", {
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: client,
      resource: origin + "/mcp",
    });
  const refreshed = await refresh(ta.refresh_token);
  assert.equal(refreshed.status, 200, refreshed.text);
  const tc = JSON.parse(refreshed.text);
  assert.equal(JSON.parse((await invoke(tc.access_token)).text).user, "user01");
  assert.equal((await refresh(ta.refresh_token)).status, 400);
  assert.equal((await invoke(tc.access_token)).status, 401);
  await disablePortalAccount(f.state, "user01");
  assert.equal((await invoke(ta.access_token)).status, 401);
  const disk = await fs.readFile(path.join(f.state, "central-mcp.sqlite"));
  for (const token of [ta.access_token, ta.refresh_token, ...localTokens.keys()])
    assert.equal(disk.includes(Buffer.from(token)), false, "plaintext credential persisted");
  const operatorLogin = await formCall(
    "/portal/login",
    { user: "operator", password },
    { host: portalHost, origin: portalOrigin },
  );
  assert.equal(operatorLogin.status, 303);
  const operatorCookie = operatorLogin.headers["set-cookie"][0].split(";")[0];
  const adminPage = await req("/portal/admin", {
    headers: { host: portalHost, cookie: operatorCookie },
  });
  const adminCsrf = /name="csrf" value="([^"]+)"/.exec(adminPage.text)[1];
  const adminChange = (action, target, extra = {}) =>
    formCall(
      "/portal/admin/accounts",
      { action, target, csrf: adminCsrf, adminPassword: password, ...extra },
      { host: portalHost, origin: portalOrigin, cookie: operatorCookie },
    );
  assert.equal((await adminChange("disable", "user02")).status, 303);
  assert.equal((await invoke(tb.access_token)).status, 401);
  assert.equal((await refresh(tb.refresh_token)).status, 400);
  const localB = [...localTokens.entries()].find(([, user]) => user === "user02")[0];
  assert.equal((await invoke(localB, b.scope)).status, 503);
  await db.link.done;
  assert.equal((await adminChange("enable", "user02")).status, 303);
  await f.connect(b, db.g.publicPort);
  assert.equal(
    (await invoke(tb.access_token)).status,
    401,
    "old account-version grant must not revive",
  );
  const replacement = await consent("user02", db);
  const newGrant = JSON.parse((await registerToken(replacement.code, replacement.verifier)).text);
  assert.equal(JSON.parse((await invoke(newGrant.access_token)).text).user, "user02");
  assert.equal((await adminChange("role", "user02", { role: "viewer" })).status, 303);
  assert.equal((await invoke(newGrant.access_token)).status, 401);
  assert.equal((await refresh(newGrant.refresh_token)).status, 400);
  assert.equal((await invoke(localB, b.scope)).status, 503);
  assert.equal((await adminChange("role", "user02", { role: "member" })).status, 303);
  assert.equal((await invoke(newGrant.access_token)).status, 401);
  await revokeUser(f.state, "user02");
  assert.equal((await invoke(newGrant.access_token)).status, 401);
  await f.enroll("user02", 2);
  assert.equal(
    (await invoke(newGrant.access_token)).status,
    401,
    "old device grant must not revive",
  );
  assert.ok(calls.includes("user01") && calls.includes("user02"));
  assert.equal(decisions.length, 4);
});
