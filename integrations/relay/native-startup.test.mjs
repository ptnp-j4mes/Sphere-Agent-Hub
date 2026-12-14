import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { createNativeController } from "./native-controller.mjs";
import { privateFolder, atomicJSON } from "./native-gateway.mjs";
import { createRelay } from "./relay.mjs";
import { issue, enroll } from "./registry.mjs";
import { issueUser, enrollUser } from "./registry-sqlite.mjs";
import { connectDevice } from "./device.mjs";
import { secret, reconnectDelay } from "./protocol.mjs";

const host = "startup-fixture.example.com";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function fixture(t, multiUser = false, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-startup-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "agent-hub", "relay"),
    registry = path.join(root, "registry");
  await privateFolder(folder);
  await privateFolder(registry);
  const code = await (multiUser
    ? issueUser(registry, host, options.tenant ?? "user01")
    : issue(registry, host));
  const credential = await (multiUser
    ? enrollUser(registry, host, code, options.routeVersion)
    : enroll(registry, host, code));
  const routeOption = options.shortScopeOption
    ? { [options.shortScopeOption]: credential.scope }
    : {};
  let relay = await createRelay({
    host,
    state: registry,
    port: 0,
    logger: () => {},
    multiUser,
    ...routeOption,
  });
  await atomicJSON(path.join(folder, "credential.json"), credential);
  const backend = http.createServer(
    options.backendHandler ??
      ((req, res) => {
        const backendOrigin = "https://" + req.headers.host;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: backendOrigin,
            authorization_endpoint: backendOrigin + "/oauth/mcp/authorize",
            token_endpoint: backendOrigin + "/oauth/mcp/token",
            registration_endpoint: backendOrigin + "/oauth/mcp/register",
          }),
        );
      }),
  );
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  let ready = true,
    connections = 0,
    lastLink;
  const controllers = [];
  const create = async () => {
    const c = await createNativeController({
      baseDir: root,
      ...options,
      backend: async () => {
        if (!ready) throw Error("SAH booting");
        return "http://127.0.0.1:" + backend.address().port + "/";
      },
      bearer:
        options.bearer ??
        (async () => {
          assert.fail("Startup must not mint OAuth tokens");
        }),
      connect: (opts) => {
        connections++;
        return (lastLink = connectDevice({
          ...opts,
          relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
          allowTestLoopback: true,
        }));
      },
    });
    controllers.push(c);
    return c;
  };
  t.after(async () => {
    for (const c of controllers.reverse()) await c.close();
    await relay.close();
    await new Promise((r) => backend.close(r));
  });
  async function connected(c) {
    const deadline = Date.now() + 5000;
    while (c.state().phase !== "connected" && Date.now() < deadline) await delay(25);
    assert.equal(c.state().phase, "connected");
  }
  return {
    create,
    folder,
    credential,
    relay,
    restartRelay: async () => {
      const port = relay.port;
      await relay.close();
      relay = await createRelay({
        host,
        state: registry,
        port,
        logger: () => {},
        multiUser,
        ...routeOption,
      });
    },
    ready: (v) => {
      ready = v;
    },
    connections: () => connections,
    disconnect: () => lastLink?.close(),
    connected,
  };
}

test("startup is off by default; local opt-in reconnects after primary backend starts", async (t) => {
  const f = await fixture(t);
  const first = await f.create();
  assert.equal(first.state().autoStart, false);
  await first.startOnLaunch();
  assert.equal(f.connections(), 0);
  await first.setAutoStart(true);
  assert.equal(first.state().autoStart, true);
  await first.close();
  f.ready(false);
  const second = await f.create();
  assert.equal(second.state().autoStart, true);
  const boot = second.startOnLaunch();
  await delay(50);
  assert.equal(second.state().phase, "waiting-for-backend");
  assert.equal(f.connections(), 0);
  f.ready(true);
  await boot;
  await f.connected(second);
  assert.equal(f.connections(), 1);
  await second.stop();
  assert.equal(second.state().autoStart, false);
  assert.equal(second.state().phase, "stopped");
  await second.close();
  const third = await f.create();
  await third.startOnLaunch();
  assert.equal(f.connections(), 1);
  assert.equal(third.state().autoStart, false);
});

test("quit during startup cancels connection and preserves explicit preference", async (t) => {
  const f = await fixture(t);
  const c = await f.create();
  await c.setAutoStart(true);
  f.ready(false);
  const boot = c.startOnLaunch();
  await delay(40);
  await c.close();
  await boot;
  f.ready(true);
  assert.equal(f.connections(), 0);
  const d = await f.create();
  assert.equal(d.state().autoStart, true);
  await d.startOnLaunch();
  await f.connected(d);
  await d.close();
  assert.equal(f.connections(), 1);
});

test("stale or corrupt auto-start preference is fail-closed", async (t) => {
  const f = await fixture(t);
  const c = await f.create();
  await c.setAutoStart(true);
  await c.close();
  const file = path.join(f.folder, "auto-start.json");
  await atomicJSON(file, {
    version: 1,
    enabled: true,
    host: "different.example.com",
    id: f.credential.id,
  });
  const d = await f.create();
  assert.equal(d.state().autoStart, false);
  await d.startOnLaunch();
  await atomicJSON(file, { version: 1, enabled: true, host, id: "different-id" });
  const e = await f.create();
  assert.equal(e.state().autoStart, false);
  await fs.writeFile(file, "invalid JSON", { mode: 0o600 });
  const g = await f.create();
  assert.equal(g.state().autoStart, false);
  assert.ok(g.state().startupError);
  assert.equal(f.connections(), 0);
});

test("scoped native controller reconnects automatically and preserves the enrolled route", async (t) => {
  const f = await fixture(t, true);
  const c = await f.create();
  await c.setAutoStart(true);
  await c.startOnLaunch();
  await f.connected(c);
  const url = c.state().mcpUrl;
  assert.equal(url, "https://" + host + f.credential.scope);
  assert.equal(f.connections(), 1);
  assert.equal(c.state().connectionAttempts, 1);
  assert.equal(c.state().successfulConnections, 1);
  assert.ok(c.state().connectedSince);
  f.disconnect();
  const deadline = Date.now() + 5000;
  while ((f.connections() < 2 || c.state().phase !== "connected") && Date.now() < deadline)
    await delay(25);
  assert.equal(c.state().phase, "connected");
  assert.equal(f.connections(), 2);
  assert.ok(c.state().connectionAttempts >= 2);
  assert.equal(c.state().successfulConnections, 2);
  assert.ok(c.state().disconnects >= 1);
  assert.ok(c.state().lastDisconnectedAt);
  assert.ok(c.state().connectedSince);
  assert.equal(c.state().mcpUrl, url);
  await c.close();
  const d = await f.create();
  assert.equal(d.state().autoStart, true);
  assert.equal(d.state().mcpUrl, url);
  await d.startOnLaunch();
  await f.connected(d);
  assert.equal(f.connections(), 3);
});

test("P4 native controller drops readiness on backend loss and reconnects after recovery", async (t) => {
  const f = await fixture(t, true, { backendProbeMs: 60 });
  const c = await f.create();
  await c.start();
  await f.connected(c);
  const original = c.state().mcpUrl;
  f.ready(false);
  const deadline = Date.now() + 2000;
  while (c.state().phase === "connected" && Date.now() < deadline) await delay(20);
  assert.notEqual(c.state().phase, "connected");
  f.ready(true);
  await f.connected(c);
  assert.ok(f.connections() >= 2);
  assert.equal(c.state().mcpUrl, original);
  await c.stop();
  assert.equal(c.state().phase, "stopped");
});

test("P4 backend readiness probe does not consume public MCP capacity or disconnect a busy device", async (t) => {
  const token = secret(),
    held = [];
  const f = await fixture(t, false, {
    backendProbeMs: 50,
    backendHandler: (req, res) => {
      if (req.url === "/mcp") {
        held.push(res);
        return;
      }
      if (req.url === "/oauth/mcp/token") {
        req.resume();
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ token_type: "Bearer", access_token: token, expires_in: 3600 }));
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          issuer: "https://" + host,
          authorization_endpoint: "https://" + host + "/oauth/mcp/authorize",
          token_endpoint: "https://" + host + "/oauth/mcp/token",
          registration_endpoint: "https://" + host + "/oauth/mcp/register",
        }),
      );
    },
  });
  const c = await f.create();
  await c.start();
  await f.connected(c);
  const call = (target, method = "GET", body) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        {
          hostname: "127.0.0.1",
          port: f.relay.port,
          path: target,
          method,
          headers: {
            host,
            authorization: "Bearer " + token,
            ...(body
              ? {
                  "content-type": "application/x-www-form-urlencoded",
                  "content-length": Buffer.byteLength(body),
                }
              : {}),
          },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
          res.on("error", reject);
        },
      );
      r.on("error", reject);
      r.end(body);
    });
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    redirect_uri: "https://chatgpt.com/connector/oauth/test",
    code: "fixture",
  }).toString();
  assert.equal(await call("/oauth/mcp/token", "POST", body), 200);
  const requests = Array.from({ length: 12 }, () => call("/mcp").catch(() => 0));
  try {
    const deadline = Date.now() + 1500;
    while (held.length !== 12 && Date.now() < deadline) await delay(10);
    assert.equal(held.length, 12);
    await delay(250);
    assert.equal(c.state().phase, "connected");
    assert.equal(f.connections(), 1);
  } finally {
    for (const res of held) res.end("ok");
    await Promise.all(requests);
    await c.stop();
  }
});
test("P4 reconnect backoff has jitter, grows during flapping, and remains bounded", () => {
  assert.equal(
    reconnectDelay(0, () => 0),
    500,
  );
  assert.equal(
    reconnectDelay(0, () => 0.999),
    999,
  );
  assert.equal(
    reconnectDelay(2, () => 0),
    2000,
  );
  assert.equal(
    reconnectDelay(50, () => 0),
    15000,
  );
  assert.ok(reconnectDelay(50, () => 0.999) < 30000);
});

test("P4 native controller reconnects to a restarted relay using the existing enrollment", async (t) => {
  const f = await fixture(t, true);
  const c = await f.create();
  await c.start();
  await f.connected(c);
  const url = c.state().mcpUrl;
  await f.restartRelay();
  const deadline = Date.now() + 5000;
  while ((f.connections() < 2 || c.state().phase !== "connected") && Date.now() < deadline)
    await delay(25);
  assert.equal(c.state().phase, "connected");
  assert.ok(f.connections() >= 2);
  assert.equal(c.state().mcpUrl, url);
  await c.stop();
});

test("native Settings pairing uses the pending local consent and exact requested scopes", async (t) => {
  const origin = "https://" + host;
  const approvals = [];
  const f = await fixture(t, true, {
    bearer: async () => "fixture-admin-bearer",
    backendHandler: async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const pathname = new URL(req.url, origin).pathname;
      if (pathname === "/oauth/mcp/authorize") {
        res.writeHead(302, { location: "/connect-agent?fixture=1" });
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      if (pathname === "/.well-known/oauth-authorization-server") {
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: origin + "/oauth/mcp/authorize",
            token_endpoint: origin + "/oauth/mcp/token",
            registration_endpoint: origin + "/oauth/mcp/register",
          }),
        );
      } else if (pathname === "/oauth/mcp/approval") {
        res.end(JSON.stringify({ clientName: "Gemini fixture", environmentHost: host }));
      } else if (pathname === "/api/auth/pairing-token") {
        assert.equal(req.headers.authorization, "Bearer fixture-admin-bearer");
        approvals.push(JSON.parse(raw).scopes);
        res.end(
          JSON.stringify({
            credential: "fixture-one-time-code",
            expiresAt: new Date(Date.now() + 300000).toISOString(),
          }),
        );
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    },
  });
  const c = await f.create();
  await c.start();
  await f.connected(c);
  await assert.rejects(c.createOAuthCode("read-only"), /sign-in/);
  assert.equal(approvals.length, 0);
  const query = new URLSearchParams({
    client_id: "fixture",
    response_type: "code",
    redirect_uri: "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture",
    resource: origin + f.credential.scope,
  });
  const response = await new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: f.relay.port,
        path: f.credential.scope + "/oauth/mcp/authorize?" + query.toString(),
        headers: { host },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("fixture deadline")));
  });
  assert.equal(response, 200);
  assert.equal(c.state().pending, 1);
  assert.equal(c.state().fullAccessPairing, true);
  await assert.rejects(c.createOAuthCode("invalid-scope"), /Unsupported/);
  assert.equal(approvals.length, 0);
  const read = await c.createOAuthCode("read-only");
  assert.equal(read.code, "fixture-one-time-code");
  assert.ok(Date.parse(read.expiresAt) > Date.now());
  await c.createOAuthCode("approval-required");
  await c.createOAuthCode("full-access");
  assert.deepEqual(approvals, [
    ["orchestration:read"],
    ["orchestration:read", "orchestration:operate"],
    ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"],
  ]);
  await c.stop();
  await assert.rejects(c.createOAuthCode("approval-required"), /sign-in/);
  assert.equal(approvals.length, 3);
});

test("named Native Full Access requires exactly one pending OAuth sign-in and a ticket-bound locally issued code", async (t) => {
  const origin = "https://" + host;
  const approvals = [],
    decisions = [];
  const f = await fixture(t, true, {
    tenant: "native-root-v1",
    shortScopeOption: "nativeShortScope",
    bearer: async () => "fixture-admin-bearer",
    backendHandler: async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const target = new URL(req.url, origin).pathname;
      const issuer = "https://" + req.headers.host;
      if (target === "/oauth/mcp/authorize") {
        res.writeHead(302, { location: "/connect-agent?fixture=1" });
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      if (target === "/.well-known/oauth-authorization-server")
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: issuer + "/oauth/mcp/authorize",
            token_endpoint: issuer + "/oauth/mcp/token",
            registration_endpoint: issuer + "/oauth/mcp/register",
          }),
        );
      else if (target === "/oauth/mcp/approval")
        res.end(
          JSON.stringify({ clientName: "Fixture client", environmentHost: req.headers.host }),
        );
      else if (target === "/api/auth/pairing-token") {
        assert.equal(req.headers.authorization, "Bearer fixture-admin-bearer");
        approvals.push(JSON.parse(raw).scopes);
        res.end(
          JSON.stringify({
            credential: "fixture-one-time-full-code-" + approvals.length,
            expiresAt: new Date(Date.now() + 300000).toISOString(),
          }),
        );
      } else if (target === "/oauth/mcp/decision") {
        const { authorization, decision } = JSON.parse(raw);
        decisions.push(decision);
        const callback = new URL(authorization.redirect_uri);
        callback.searchParams.set("iss", issuer);
        callback.searchParams.set("code", "fixture-code");
        res.end(JSON.stringify({ redirectTo: callback.href }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    },
  });
  const c = await f.create();
  await c.start();
  await f.connected(c);
  const openApproval = async (callback) => {
    const query = new URLSearchParams({
      client_id: "fixture",
      response_type: "code",
      redirect_uri: callback,
      resource: origin + "/mcp/native",
    });
    const html = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port: f.relay.port,
          path: "/mcp/native/oauth/mcp/authorize?" + query,
          headers: { host },
          agent: false,
        },
        (res) => {
          let html = "";
          res.on("data", (chunk) => (html += chunk));
          res.on("end", () => {
            if (res.statusCode !== 200) reject(Error("Public consent failed: " + res.statusCode));
            else resolve(html);
          });
        },
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(Error("fixture deadline")));
    });
    const link = html.match(/href='(http:\/\/127\.0\.0\.1:\d+\/approve\?ticket=[^']+)'/)[1];
    const form = await fetch(link);
    assert.equal(form.status, 200);
    const page = await form.text();
    return {
      url: new URL(link),
      page,
      csrf: page.match(/name='csrf' value='([^']+)'/)[1],
      ticket: new URL(link).searchParams.get("ticket"),
    };
  };
  const submit = (p, decision, access, code) =>
    fetch(p.url.origin + "/approve", {
      method: "POST",
      redirect: "manual",
      headers: { origin: p.url.origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ticket: p.ticket, csrf: p.csrf, decision, access, code }),
    });
  const google = await openApproval("https://oauth-redirect.googleusercontent.com/r/fixture");
  assert.equal(c.state().fullAccessPairing, true);
  assert.match(google.page, /value='full-access'/);
  assert.equal((await submit(google, "approve", "full-access", "unbound")).status, 400);
  assert.equal(decisions.length, 0);
  const googleFull = await c.createOAuthCode("full-access");
  assert.equal((await submit(google, "approve", "full-access", googleFull.code)).status, 200);
  assert.equal(decisions.at(-1).access, "full-access");
  assert.equal(c.state().fullAccessPairing, false);
  const chatgpt = await openApproval("https://chatgpt.com/connector_platform_oauth_redirect");
  assert.equal(c.state().fullAccessPairing, true);
  assert.match(chatgpt.page, /value='full-access'/);
  assert.equal((await submit(chatgpt, "approve", "full-access", "unbound")).status, 400);
  const another = await openApproval("https://chatgpt.com/connector_platform_oauth_redirect");
  assert.equal(c.state().fullAccessPairing, false);
  await assert.rejects(c.createOAuthCode("full-access"), /Unsupported/);
  await submit(another, "deny", "read-only", "");
  const full = await c.createOAuthCode("full-access");
  assert.deepEqual(approvals, [
    ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"],
    ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"],
  ]);
  assert.equal((await submit(chatgpt, "approve", "full-access", "wrong-code")).status, 400);
  assert.equal((await submit(chatgpt, "approve", "full-access", full.code)).status, 303);
  assert.equal(decisions.at(-1).access, "full-access");
  assert.equal(c.state().fullAccessPairing, false);
  await assert.rejects(c.createOAuthCode("full-access"), /sign-in/);
});

test("Hosted mode accepts a dedicated tenant, reconnects with its scoped URL, and rejects reserved or unscoped enrollment", async (t) => {
  const tenant = await fixture(t, true, { dedicatedOnly: true, tenant: "user01", routeVersion: 2 });
  const c = await tenant.create();
  assert.match(c.state().mcpUrl, /^https:\/\/[^/]+\/mcp\/user01\/[A-Za-z0-9_-]{43}$/);
  assert.equal(c.state().mcpUrl, "https://" + host + tenant.credential.scope);
  assert.equal(c.state().autoStart, false);
  await c.start();
  await tenant.connected(c);
  tenant.disconnect();
  const deadline = Date.now() + 5000;
  while (tenant.connections() < 2 && Date.now() < deadline) await delay(25);
  await tenant.connected(c);
  assert.ok(tenant.connections() >= 2);
  await c.stop();
  const legacy = await fixture(t, true, { dedicatedOnly: true, tenant: "legacy" });
  const legacyController = await legacy.create();
  assert.equal(legacyController.state().mcpUrl, "https://" + host + legacy.credential.scope);
  await legacyController.start();
  await legacy.connected(legacyController);
  await legacyController.stop();
  const reserved = await fixture(t, true, { dedicatedOnly: true, tenant: "desktop01" });
  await assert.rejects(reserved.create(), /dedicated user enrollment/);
  const unscoped = await fixture(t, false, { dedicatedOnly: true });
  await assert.rejects(unscoped.create(), /dedicated user enrollment/);
});

test("legacy Native profile allows Full Access while Gemini compatibility profiles keep it disabled", async (t) => {
  const revokedIds = [];
  const runCase = async (tenant) => {
    const f = await fixture(t, true, {
      tenant,
      bearer: async () => "fixture-admin-bearer",
      backendHandler: (req, res, raw) => {
        const target = req.url.split("?")[0];
        const issuer = "https://" + req.headers.host;
        if (target === "/oauth/mcp/authorize") {
          res.writeHead(302, { location: "/connect-agent?fixture=1" });
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        if (target === "/.well-known/oauth-authorization-server") {
          res.end(
            JSON.stringify({
              issuer,
              authorization_endpoint: issuer + "/oauth/mcp/authorize",
              token_endpoint: issuer + "/oauth/mcp/token",
              registration_endpoint: issuer + "/oauth/mcp/register",
            }),
          );
        } else if (target === "/oauth/mcp/approval") {
          res.end(JSON.stringify({ clientName: "MCP Client", environmentHost: req.headers.host }));
        } else if (target === "/api/auth/pairing-token") {
          assert.equal(req.headers.authorization, "Bearer fixture-admin-bearer");
          res.end(
            JSON.stringify({
              id: "pairing-link-" + tenant,
              credential: "legacy-full-code",
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            }),
          );
        } else if (target === "/api/auth/pairing-links/revoke") {
          assert.equal(req.headers.authorization, "Bearer fixture-admin-bearer");
          let rawBody = "";
          req.on("data", (chunk) => (rawBody += chunk));
          req.on("end", () => {
            revokedIds.push(JSON.parse(rawBody).id);
            res.end(JSON.stringify({ revoked: true }));
          });
        } else if (target === "/oauth/mcp/decision") {
          const { authorization } = JSON.parse(raw);
          const callback = new URL(authorization.redirect_uri);
          callback.searchParams.set("iss", issuer);
          callback.searchParams.set("code", "fixture-code");
          res.end(JSON.stringify({ redirectTo: callback.href }));
        } else {
          res.statusCode = 404;
          res.end("{}");
        }
      },
    });
    const c = await f.create();
    await c.start();
    await f.connected(c);
    const resource = c.state().mcpUrl;
    const basePath = new URL(resource).pathname;
    const query = new URLSearchParams({
      client_id: "fixture",
      response_type: "code",
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      resource,
    });
    const html = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port: f.relay.port,
          path: basePath + "/oauth/mcp/authorize?" + query,
          headers: { host },
        },
        (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => (res.statusCode === 200 ? resolve(body) : reject(Error(body))));
        },
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(Error("fixture deadline")));
    });
    const link = html.match(/href='(http:\/\/127\.0\.0\.1:\d+\/approve\?ticket=[^']+)'/)[1];
    const page = await (await fetch(link)).text();
    return { c, page };
  };

  const legacyNative = await runCase("desktop01");
  assert.equal(legacyNative.c.state().fullAccessPairing, true);
  assert.match(legacyNative.page, /value='full-access'/);
  const issued = await legacyNative.c.createOAuthCode("full-access");
  assert.equal(issued.code, "legacy-full-code");
  await legacyNative.c.clearPending();
  assert.equal(legacyNative.c.state().pending, 0);
  assert.equal(legacyNative.c.state().fullAccessPairing, false);
  assert.deepEqual(revokedIds, ["pairing-link-desktop01"]);
  await legacyNative.c.stop();

  const geminiV1 = await runCase("gemini-v1");
  assert.equal(geminiV1.c.state().fullAccessPairing, false);
  assert.doesNotMatch(geminiV1.page, /value='full-access'/);
  await assert.rejects(geminiV1.c.createOAuthCode("full-access"), /Unsupported/);
  await geminiV1.c.stop();
});

test("Claude official MCP OAuth callback is permitted for Full Access pairing", async (t) => {
  const f = await fixture(t, true, {
    tenant: "user01",
    routeVersion: 2,
    bearer: async () => "fixture-admin-bearer",
    backendHandler: (req, res) => {
      const target = req.url.split("?")[0];
      const issuer = "https://" + req.headers.host;
      if (target === "/oauth/mcp/authorize") {
        res.writeHead(302, { location: "/connect-agent?fixture=1" });
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      if (target === "/.well-known/oauth-authorization-server") {
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: issuer + "/oauth/mcp/authorize",
            token_endpoint: issuer + "/oauth/mcp/token",
            registration_endpoint: issuer + "/oauth/mcp/register",
          }),
        );
      } else if (target === "/oauth/mcp/approval") {
        res.end(JSON.stringify({ clientName: "Claude", environmentHost: req.headers.host }));
      } else if (target === "/api/auth/pairing-token") {
        res.end(
          JSON.stringify({
            credential: "claude-full-code",
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }),
        );
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    },
  });
  const c = await f.create();
  await c.start();
  await f.connected(c);
  const resource = c.state().mcpUrl;
  const basePath = new URL(resource).pathname;
  const query = new URLSearchParams({
    client_id: "fixture",
    response_type: "code",
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    resource,
  });
  const html = await new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port: f.relay.port,
        path: basePath + "/oauth/mcp/authorize?" + query,
        headers: { host },
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => (res.statusCode === 200 ? resolve(body) : reject(Error(body))));
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("fixture deadline")));
  });
  const link = html.match(/href='(http:\/\/127\.0\.0\.1:\d+\/approve\?ticket=[^']+)'/)[1];
  const page = await (await fetch(link)).text();
  assert.match(page, /<strong>Claude<\/strong>/);
  assert.match(page, /value='full-access'/);
  assert.equal(c.state().fullAccessPairing, true);
  const issued = await c.createOAuthCode("full-access");
  assert.equal(issued.code, "claude-full-code");
  await c.stop();
});
