import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, stat, mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { connectDevice } from "./device.mjs";
import {
  portalSessionId,
  readPortalSnapshot,
  sanitizePortalSnapshot,
  dedicatedPortalScope,
} from "./portal-telemetry.mjs";
import { privateJSON, loopbackPort } from "./native-gateway.mjs";
import { portalToken } from "./portal-store.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRelay } from "./relay.mjs";
import { setPortalAccount, disablePortalAccount } from "./portal-store.mjs";
import { issueUser, enrollUser, ownRelayDevice } from "./registry-sqlite.mjs";

const host = "mcp-test.example.com",
  portalHost = "access-test.example.com";
const origin = "https://" + portalHost;
const password = "test-fixture-only-password";
function request(
  port,
  url,
  { method = "GET", hostname = portalHost, cookie, fields, json, headers = {} } = {},
) {
  return new Promise((resolve, reject) => {
    const body =
      json !== undefined
        ? JSON.stringify(json)
        : fields === undefined
          ? undefined
          : new URLSearchParams(fields).toString();
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: url,
        method,
        headers: {
          host: hostname,
          ...(cookie ? { cookie } : {}),
          ...(body === undefined
            ? {}
            : {
                "content-type":
                  json !== undefined ? "application/json" : "application/x-www-form-urlencoded",
                "content-length": Buffer.byteLength(body),
              }),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(9000, () => req.destroy(Error("test timeout")));
    req.end(body);
  });
}
const post = (port, url, cookie, fields, headers = {}) =>
  request(port, url, { method: "POST", cookie, fields, headers: { origin, ...headers } });
async function login(port, user, pw = password) {
  const r = await post(port, "/portal/login", null, { user, password: pw });
  assert.equal(r.status, 303, r.text);
  assert.match(r.headers["set-cookie"][0], /Secure; HttpOnly; SameSite=Strict/);
  return r.headers["set-cookie"][0].split(";")[0];
}
async function me(port, cookie) {
  const r = await request(port, "/portal/api/me", { cookie });
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text);
}
async function csrf(port, cookie) {
  const r = await request(port, "/portal", { cookie });
  assert.equal(r.status, 200, r.text);
  assert.match(r.headers["content-security-policy"], /frame-ancestors 'none'/);
  return /name="csrf" value="([A-Za-z0-9_-]+)"/.exec(r.text)[1];
}
async function fixture(t, options = {}) {
  const state = await mkdtemp(join(tmpdir(), "sah-portal-test-"));
  const relay = await createRelay({
    host,
    portalHost,
    state,
    port: 0,
    multiUser: true,
    userPortal: true,
    logger: () => {},
    ...options,
  });
  const devices = [],
    servers = [];
  t.after(async () => {
    for (const d of devices) {
      d.close();
      await d.done;
    }
    await relay.close();
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
    await rm(state, { recursive: true, force: true });
  });
  const pair = async (user, routeVersion) =>
    enrollUser(state, host, await issueUser(state, host, user), routeVersion);
  const connect = async (credential, portalSnapshot) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    servers.push(server);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const d = connectDevice({
      credential,
      localPort: server.address().port,
      relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
      allowTestLoopback: true,
      portalSnapshot,
    });
    devices.push(d);
    await d.ready;
    return d;
  };
  return { state, port: relay.port, pair, connect };
}
test("separate origins, default off, and authentication required", async (t) => {
  const f = await fixture(t);
  for (const [path, method] of [
    ["/", "GET"],
    ["/", "HEAD"],
    ["/?next=https://untrusted.example", "GET"],
  ]) {
    const root = await request(f.port, path, { hostname: host, method });
    assert.equal(root.status, 303);
    assert.equal(root.headers.location, origin + "/portal/login");
    assert.equal(root.headers["cache-control"], "no-store");
    assert.equal(root.headers["referrer-policy"], "no-referrer");
    assert.equal(root.headers["set-cookie"], undefined);
  }
  assert.equal((await request(f.port, "/", { hostname: host, method: "POST" })).status, 404);
  assert.equal((await request(f.port, "/", { hostname: "untrusted.example" })).status, 421);
  assert.equal((await request(f.port, "/portal", { hostname: host })).status, 404);
  assert.equal((await request(f.port, "/mcp")).status, 404);
  assert.equal((await request(f.port, "/portal")).headers.location, "/portal/login");
  assert.equal((await request(f.port, "/portal/api/me")).status, 401);
  assert.match((await request(f.port, "/portal/login")).text, /Sign in/);
  await assert.rejects(
    createRelay({
      host,
      portalHost: host,
      state: f.state,
      port: 0,
      multiUser: true,
      userPortal: true,
    }),
    /separate/,
  );
  const off = await fixture(t, { userPortal: false });
  assert.equal((await request(off.port, "/portal")).status, 421);
  assert.equal((await request(off.port, "/", { hostname: host })).status, 404);
});
test("account isolation, CSRF, roles, password rotation and revocation", async (t) => {
  const f = await fixture(t);
  for (const [u, role] of [
    ["alice", "member"],
    ["bob", "viewer"],
    ["operator", "admin"],
  ])
    await setPortalAccount(f.state, u, role, password);
  const a = await login(f.port, "alice"),
    b = await login(f.port, "bob"),
    admin = await login(f.port, "operator");
  const second = await login(f.port, "alice");
  assert.equal((await me(f.port, a)).user, "alice");
  assert.equal((await me(f.port, a)).accounts, undefined);
  assert.equal((await me(f.port, b)).role, "viewer");
  assert.equal((await me(f.port, admin)).accounts.length, 3);
  const ca = await csrf(f.port, a),
    cb = await csrf(f.port, b);
  assert.equal((await post(f.port, "/portal/devices/pair", b, { csrf: cb })).status, 403);
  assert.equal((await post(f.port, "/portal/devices/pair", a, { csrf: cb })).status, 403);
  assert.equal(
    (await post(f.port, "/portal/devices/pair", a, { csrf: ca, user: "bob" })).status,
    400,
  );
  assert.equal(
    (await post(f.port, "/portal/devices/pair", a, { csrf: ca }, { origin: "https://" + host }))
      .status,
    403,
  );
  const paired = await post(f.port, "/portal/devices/pair", a, { csrf: ca });
  assert.equal(paired.status, 200, paired.text);
  const code = /<code>([A-Za-z0-9_-]{43})<\/code>/.exec(paired.text)[1];
  const d = await enrollUser(f.state, host, code);
  assert.ok(d);
  assert.equal((await me(f.port, b)).device, null);
  assert.equal((await me(f.port, a)).device.id, d.id);
  assert.equal((await me(f.port, a)).webSessions, 2);
  assert.equal((await post(f.port, "/portal/sessions/revoke-others", a, { csrf: ca })).status, 303);
  assert.equal((await request(f.port, "/portal/api/me", { cookie: second })).status, 401);
  assert.equal((await stat(join(f.state, "relay-portal.sqlite"))).mode & 0o077, 0);
  assert.equal((await post(f.port, "/portal/devices/revoke", a, { csrf: ca })).status, 200);
  assert.equal(await ownRelayDevice(f.state, host, "alice"), null);
  const next = "another-test-fixture-password";
  assert.equal(
    (
      await post(f.port, "/portal/password", a, {
        csrf: ca,
        currentPassword: password,
        newPassword: next,
      })
    ).status,
    303,
  );
  assert.equal((await request(f.port, "/portal/api/me", { cookie: a })).status, 401);
  const replacement = await login(f.port, "alice", next);
  await disablePortalAccount(f.state, "alice");
  assert.equal((await request(f.port, "/portal/api/me", { cookie: replacement })).status, 401);
  assert.equal((await me(f.port, b)).user, "bob");
  assert.equal((await post(f.port, "/portal/logout", b, { csrf: cb })).status, 303);
});
test("concurrent device snapshots are scoped, metadata-only and backward compatible", async (t) => {
  const f = await fixture(t);
  for (const user of ["alice", "bob", "legacy"])
    await setPortalAccount(f.state, user, "member", password);
  const a = await f.pair("alice", 2),
    b = await f.pair("bob"),
    old = await f.pair("legacy");
  const calls = { a: 0, b: 0 };
  const report = (label, id) => ({
    sessions: [
      {
        id,
        label,
        access: "approval-required",
        workspaceGrant: "approval-required",
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        extra: "fixture-only-field",
      },
    ],
    jobs: [
      {
        id: randomUUID(),
        sessionId: id,
        kind: "command",
        phase: "queued",
        updatedAt: new Date().toISOString(),
        extra: "fixture-only-field",
      },
      {
        id: randomUUID(),
        sessionId: "00000000000000000000",
        kind: "dc",
        phase: "queued",
        updatedAt: new Date().toISOString(),
      },
    ],
  });
  await f.connect(a, () => {
    calls.a++;
    return report("Alice client", "11111111111111111111");
  });
  await f.connect(b, () => {
    calls.b++;
    return report("Bob & client", "22222222222222222222");
  });
  await f.connect(old);
  const ca = await login(f.port, "alice"),
    cb = await login(f.port, "bob"),
    cl = await login(f.port, "legacy");
  const [aa, aa2, bb, legacy] = await Promise.all([
    me(f.port, ca),
    me(f.port, ca),
    me(f.port, cb),
    me(f.port, cl),
  ]);
  assert.equal(calls.a, 1);
  assert.equal(calls.b, 1);
  assert.deepEqual(aa.monitor, aa2.monitor);
  assert.equal(aa.device.mcpUrl, "https://" + host + a.scope);
  assert.match(aa.device.mcpUrl, /^https:\/\/[^/]+\/mcp\/alice\/[A-Za-z0-9_-]{43}$/);
  assert.equal(bb.device.mcpUrl, "https://" + host + b.scope);
  assert.equal(aa.monitor.sessions[0].label, "Alice client");
  assert.equal(bb.monitor.sessions[0].label, "Bob & client");
  assert.equal(aa.monitor.jobs.length, 1);
  assert.equal(bb.monitor.jobs.length, 1);
  assert.equal(legacy.monitor, null);
  assert.doesNotMatch(JSON.stringify(aa), /Bob|fixture-only-field/);
  const html = await request(f.port, "/portal", { cookie: cb });
  assert.match(html.text, /Bob &amp; client/);
  const mcp = await request(f.port, a.scope, { hostname: host, method: "POST" });
  assert.equal(mcp.status, 200);
  assert.equal((await me(f.port, ca)).traffic.length, 1);
  assert.equal((await me(f.port, cb)).traffic.length, 0);
  assert.equal(
    (await post(f.port, "/portal/devices/revoke", ca, { csrf: await csrf(f.port, ca) })).status,
    200,
  );
  assert.equal((await me(f.port, ca)).monitor, null);
  assert.equal((await me(f.port, cb)).monitor.sessions.length, 1);
});
test("local monitoring filters active OAuth owners, grants and job metadata", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "sah-portal-snapshot-"));
  const root = join(folder, "agent-hub", "harness");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(join(root, "jobs"), { mode: 0o700 });
  const one = randomUUID(),
    two = randomUUID(),
    jobId = randomUUID(),
    foreignJob = randomUUID();
  const scope = "/alice/" + portalToken(),
    resource = "https://" + host + "/mcp";
  const now = new Date().toISOString(),
    expiresAt = new Date(Date.now() + 60000).toISOString();
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({
      provider: "mcp-driven",
      remoteSession: one,
      accessMode: "full-access",
      fullAccessGrant: randomUUID(),
      root: "/fixture/workspace",
      additionalGrants: [{ remoteSession: two, accessMode: "approval-required" }],
    }),
    { mode: 0o600 },
  );
  for (const [id, owner] of [
    [jobId, one],
    [foreignJob, two],
  ])
    await writeFile(
      join(root, "jobs", id + ".json"),
      JSON.stringify({
        id,
        owner,
        kind: "command",
        phase: "queued",
        updatedAt: now,
        extra: "fixture-only-field",
      }),
      { mode: 0o600 },
    );
  const row = (id, label) => ({
    sessionId: id,
    subject: "mcp-client",
    client: { label },
    permissions: ["orchestration:operate", "settings:write", "source-control:write"],
    expiresAt,
  });
  const server = http.createServer((req, res) => {
    assert.equal(req.url, "/api/auth/clients");
    res.end(JSON.stringify([row(one, "Owned client"), row(two, "Other client")]));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(folder, { recursive: true, force: true });
  });
  const data = await readPortalSnapshot({
    scope,
    sessionIds: () => [one],
    baseDir: folder,
    backend: async () => "http://127.0.0.1:" + server.address().port,
    bearer: async () => "fixture",
    loopbackPort,
    readPrivate: privateJSON,
  });
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0].label, "Owned client");
  assert.equal(data.sessions[0].workspaceGrant, "full-access");
  assert.equal(data.jobs.length, 1);
  assert.equal(data.jobs[0].id, jobId);
  assert.doesNotMatch(JSON.stringify(data), /fixture-only-field|Other client|workspace\//);
  const token =
    Buffer.from(
      JSON.stringify({ kind: "session", sub: "mcp-client", sid: one, mcpResource: resource }),
    ).toString("base64url") + ".fixture";
  assert.equal(portalSessionId(token, resource), one);
  assert.equal(portalSessionId(token, resource + "x"), null);
  assert.equal(dedicatedPortalScope("/desktop01/" + portalToken()), false);
  assert.equal(sanitizePortalSnapshot({ sessions: Array(257).fill({}), jobs: [] }), null);
});

test("Admin manages only User/Viewer accounts with step-up, CSRF, password rotation and audited revocation", async (t) => {
  const f = await fixture(t, { centralMcp: true });
  for (const [user, role] of [
    ["operator", "admin"],
    ["second-admin", "admin"],
    ["alice", "member"],
    ["viewer01", "viewer"],
  ])
    await setPortalAccount(f.state, user, role, password);
  const admin = await login(f.port, "operator"),
    alice = await login(f.port, "alice"),
    viewer = await login(f.port, "viewer01");
  const ac = await csrf(f.port, admin),
    uc = await csrf(f.port, alice),
    vc = await csrf(f.port, viewer);
  const mutate = (action, target, extra = {}, cookie = admin, token = ac) =>
    post(f.port, "/portal/admin/accounts", cookie, {
      action,
      target,
      csrf: token,
      adminPassword: password,
      ...extra,
    });
  assert.equal((await request(f.port, "/portal/admin")).status, 401);
  assert.equal((await request(f.port, "/portal/admin", { cookie: alice })).status, 403);
  assert.equal((await request(f.port, "/portal/admin", { cookie: viewer })).status, 403);
  assert.equal((await mutate("role", "alice", { role: "admin" }, alice, uc)).status, 403);
  assert.equal((await mutate("create", "evil", { role: "member" }, viewer, vc)).status, 403);
  assert.equal((await mutate("disable", "alice", {}, admin, "wrong")).status, 403);
  assert.equal(
    (
      await post(
        f.port,
        "/portal/admin/accounts",
        admin,
        {
          csrf: ac,
          action: "disable",
          target: "alice",
          adminPassword: password,
        },
        { origin: "https://" + host },
      )
    ).status,
    403,
  );
  assert.equal((await mutate("disable", "operator")).status, 403);
  assert.equal((await mutate("reset-password", "second-admin")).status, 403);
  assert.equal((await mutate("role", "alice", { role: "admin" })).status, 403);
  assert.equal(
    (await mutate("disable", "alice", { adminPassword: "wrong-fixture-password" })).status,
    403,
  );
  const page = await request(f.port, "/portal/admin", { cookie: admin });
  assert.equal(page.status, 200);
  assert.match(page.text, /Permission matrix/);
  assert.match(page.text, /Operator-managed Admin/);
  assert.match(page.text, /Administration audit/);
  assert.equal((await me(f.port, alice)).accounts, undefined);
  assert.equal((await me(f.port, alice)).adminActivity, undefined);
  assert.deepEqual((await me(f.port, alice)).permissions, [
    "account:self",
    "device:self",
    "mcp:self",
  ]);
  assert.deepEqual((await me(f.port, viewer)).permissions, ["account:self"]);
  const created = await mutate("create", "new-user", { role: "member" });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.headers["cache-control"], "no-store");
  const temp = /id="temporary-password">([A-Za-z0-9_-]{43})<\/code>/.exec(created.text)[1];
  const temporaryCookie = await login(f.port, "new-user", temp);
  const tc = await csrf(f.port, temporaryCookie);
  assert.match(
    (await request(f.port, "/portal", { cookie: temporaryCookie })).text,
    /Change temporary password/,
  );
  assert.equal((await request(f.port, "/portal/api/me", { cookie: temporaryCookie })).status, 403);
  assert.equal(
    (await post(f.port, "/portal/devices/pair", temporaryCookie, { csrf: tc })).status,
    403,
  );
  const next = "new-user-rotated-fixture-password";
  assert.equal(
    (
      await post(f.port, "/portal/password", temporaryCookie, {
        csrf: tc,
        currentPassword: temp,
        newPassword: next,
      })
    ).status,
    303,
  );
  assert.equal((await request(f.port, "/portal/api/me", { cookie: temporaryCookie })).status, 401);
  const userCookie = await login(f.port, "new-user", next);
  assert.equal((await me(f.port, userCookie)).role, "member");
  const pending = await issueUser(f.state, host, "alice");
  assert.equal((await mutate("role", "alice", { role: "viewer" })).status, 303);
  const enrollment = await request(f.port, "/device/pair", {
    method: "POST",
    hostname: host,
    json: { code: pending, routeVersion: 2 },
  });
  assert.equal(enrollment.status, 403);
  assert.equal(await ownRelayDevice(f.state, host, "alice"), null);
  assert.equal((await request(f.port, "/portal/api/me", { cookie: alice })).status, 401);
  const downgraded = await login(f.port, "alice");
  assert.deepEqual((await me(f.port, downgraded)).permissions, ["account:self"]);
  assert.equal(
    (
      await post(f.port, "/portal/devices/pair", downgraded, {
        csrf: await csrf(f.port, downgraded),
      })
    ).status,
    403,
  );
  assert.equal((await mutate("revoke-sessions", "new-user")).status, 303);
  assert.equal((await request(f.port, "/portal/api/me", { cookie: userCookie })).status, 401);
  const reset = await mutate("reset-password", "new-user");
  assert.equal(reset.status, 200, reset.text);
  const resetTemp = /id="temporary-password">([A-Za-z0-9_-]{43})<\/code>/.exec(reset.text)[1];
  assert.notEqual(resetTemp, temp);
  const resetCookie = await login(f.port, "new-user", resetTemp);
  assert.equal((await request(f.port, "/portal/api/me", { cookie: resetCookie })).status, 403);
  const directory = await me(f.port, admin);
  assert.equal(directory.accounts.find((a) => a.user === "new-user").passwordRequired, 1);
  assert.ok(
    directory.adminActivity.some(
      (a) => a.actor === "operator" && a.target === "alice" && a.event === "admin_role",
    ),
  );
  for (const secret of [temp, resetTemp, password, next])
    assert.equal(JSON.stringify(directory).includes(secret), false);
});

test("User Management navigation is isolated and directory filters expose metadata to Admin only", async (t) => {
  const f = await fixture(t, { centralMcp: true });
  for (const [user, role] of [
    ["operator", "admin"],
    ["alpha", "member"],
    ["beta", "viewer"],
    ["offline-user", "member"],
  ])
    await setPortalAccount(f.state, user, role, password);
  await disablePortalAccount(f.state, "beta");
  const device = await f.pair("alpha", 2);
  await f.connect(device);
  await f.pair("offline-user", 2);
  for (const method of ["GET", "HEAD"]) {
    const shortcut = await request(f.port, "/admin", { hostname: host, method });
    assert.equal(shortcut.status, 303);
    assert.equal(shortcut.headers.location, origin + "/portal/login?view=admin");
    assert.equal(shortcut.headers["set-cookie"], undefined);
    assert.equal(shortcut.headers["referrer-policy"], "no-referrer");
  }
  assert.equal(
    (await request(f.port, "/admin?next=https://evil.example", { hostname: host })).status,
    404,
  );
  assert.equal((await request(f.port, "/admin", { hostname: host, method: "POST" })).status, 404);
  assert.equal((await request(f.port, "/portal/admin", { hostname: host })).status, 404);
  const screen = await request(f.port, "/portal/login?view=admin");
  assert.match(screen.text, /name="view" value="admin"/);
  assert.equal(
    (
      await post(f.port, "/portal/login", null, {
        user: "operator",
        password,
        view: "https://evil.example",
      })
    ).status,
    400,
  );
  const signedIn = await post(f.port, "/portal/login", null, {
    user: "operator",
    password,
    view: "admin",
  });
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.location, "/portal/admin");
  const cookie = signedIn.headers["set-cookie"][0].split(";")[0];
  const userCookie = await login(f.port, "alpha");
  assert.equal(
    (await request(f.port, "/portal/admin?role=member", { cookie: userCookie })).status,
    403,
  );
  assert.equal((await request(f.port, "/portal/admin?role=member")).status, 401);
  const page = await request(f.port, "/portal/admin", { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /Total accounts/);
  assert.match(page.text, /Devices online/);
  assert.match(page.text, /4 of 4 accounts/);
  assert.match(page.text, /<td>alpha<\/td>[\s\S]*?Online/);
  assert.match(page.text, /<td>offline-user<\/td>[\s\S]*?Offline/);
  assert.doesNotMatch(page.text, new RegExp(device.key));
  assert.ok(!page.text.includes(device.scope));
  assert.ok(!page.text.includes(device.id));
  const filtered = await request(f.port, "/portal/admin?q=ALP&role=member&status=enabled", {
    cookie,
  });
  assert.equal(filtered.status, 200);
  assert.match(filtered.text, /1 of 4 accounts/);
  assert.match(filtered.text, /<td>alpha<\/td>/);
  assert.doesNotMatch(filtered.text, /<td>offline-user<\/td>|<td>beta<\/td>/);
  const disabled = await request(f.port, "/portal/admin?status=disabled", { cookie });
  assert.match(disabled.text, /<td>beta<\/td>/);
  assert.doesNotMatch(disabled.text, /<td>alpha<\/td>/);
  const none = await request(f.port, "/portal/admin?q=absent", { cookie });
  assert.match(none.text, /No matching accounts/);
  for (const query of [
    "q=%3Cscript%3E",
    "role=owner",
    "status=bad",
    "role=member&role=admin",
    "next=https://evil.example",
  ])
    assert.equal((await request(f.port, "/portal/admin?" + query, { cookie })).status, 400);
  const off = await fixture(t, { userPortal: false, centralMcp: false });
  assert.equal((await request(off.port, "/admin", { hostname: host })).status, 404);
});
