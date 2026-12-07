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
  const enroll = async (user) => {
    const code = await issueUser(state, host, user);
    const r = await call(relay.port, "/device/pair", { method: "POST", body: { code } });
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
test("two concurrent native gateways publish separate OAuth resources and reject cross-tenant bearer and resource", async (t) => {
  const f = await fixture(t);
  const a = await f.enroll("user01"),
    b = await f.enroll("user02");
  const tokens = { user01: secret(), user02: secret() };
  let callsA = 0,
    callsB = 0;
  async function gateway(credential, user) {
    const token = tokens[user];
    const port = await f.server(async (req, res) => {
      let data = "";
      for await (const chunk of req) data += chunk;
      let answer;
      if (req.url === "/.well-known/oauth-authorization-server")
        answer = {
          issuer: origin,
          authorization_endpoint: origin + "/oauth/mcp/authorize",
          token_endpoint: origin + "/oauth/mcp/token",
          registration_endpoint: origin + "/oauth/mcp/register",
        };
      else if (req.url.startsWith("/.well-known/oauth-protected-resource"))
        answer = { resource: origin + "/mcp", authorization_servers: [origin] };
      else if (req.url === "/oauth/mcp/token") {
        assert.equal(new URLSearchParams(data).get("resource"), origin + "/mcp");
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
  const a = await f.enroll("user01"),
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
      assert.equal(fields.get("resource"), origin + "/mcp");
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
