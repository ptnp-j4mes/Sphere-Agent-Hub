import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeHTTP from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { WebSocketServer } from "ws";
import { createRelay } from "./relay.mjs";
import { connectDevice } from "./device.mjs";
import { createNativeGateway } from "./native-gateway.mjs";
import { issue, enroll } from "./registry.mjs";
import { issueUser, enrollUser } from "./registry-sqlite.mjs";
import { secret } from "./protocol.mjs";

const host = "p4-relay.example.com";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeout = 2000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(10);
  }
  NodeAssert.fail("Timed out waiting for condition");
}
const listen = (s) =>
  new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve(s.address().port)));
async function fixture(t, options = {}) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p4-"));
  await NodeFSP.chmod(dir, 0o700);
  const disposers = [];
  t.after(async () => {
    for (const f of disposers.reverse()) await f();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  });
  const upstream = async (handler) => {
    const s = NodeHTTP.createServer(handler);
    disposers.push(() => {
      s.closeAllConnections();
      return new Promise((r) => s.close(r));
    });
    return listen(s);
  };
  const relay = await createRelay({ host, state: dir, port: 0, logger: () => {}, ...options });
  disposers.push(() => relay.close());
  const credential = async (user) =>
    options.multiUser
      ? enrollUser(dir, host, await issueUser(dir, host, user))
      : enroll(dir, host, await issue(dir, host));
  const connect = async (c, localPort, extra = {}) => {
    const d = connectDevice({
      credential: c,
      localPort,
      relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
      allowTestLoopback: true,
      ...extra,
    });
    disposers.push(() => {
      d.close();
      return d.done;
    });
    await d.ready;
    return d;
  };
  return { dir, relay, upstream, credential, connect, disposers };
}
function call(port, target = "/mcp", { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = NodeHTTP.request(
      {
        host: "127.0.0.1",
        port,
        path: target,
        method,
        headers: {
          host,
          ...headers,
          ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
        },
        agent: false,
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
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(4000, () => req.destroy(Error("Fixture deadline")));
    req.end(body);
  });
}
NodeTest.test(
  "P4 device watchdog detects a half-open relay without waiting for TCP close",
  async (t) => {
    const server = NodeHTTP.createServer();
    const ws = new WebSocketServer({ server, autoPong: false });
    t.after(async () => {
      for (const c of ws.clients) c.terminate();
      await new Promise((r) => ws.close(r));
      await new Promise((r) => server.close(r));
    });
    const port = await listen(server);
    const link = connectDevice({
      credential: { host, id: "fixture", key: secret() },
      localPort: 1,
      relayURL: "ws://127.0.0.1:" + port + "/device/connect",
      allowTestLoopback: true,
      heartbeatMs: 40,
    });
    t.after(() => {
      link.close();
      return link.done;
    });
    await link.ready;
    let ended = false;
    void link.done.then(() => {
      ended = true;
    });
    await until(() => ended, 1000);
  },
);
NodeTest.test(
  "P4 active SSE streams outlive the ordinary request timeout on both hops",
  async (t) => {
    const f = await fixture(t, { requestTimeout: 140, streamMaxMs: 2500 });
    const port = await f.upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 0\n\n");
      let i = 1;
      const timer = setInterval(() => {
        res.write("data: " + i + "\n\n");
        if (++i === 10) {
          clearInterval(timer);
          res.end();
        }
      }, 35);
      res.once("close", () => clearInterval(timer));
    });
    await f.connect(await f.credential(), port, { requestTimeout: 140, streamMaxMs: 2500 });
    const response = await call(f.relay.port);
    NodeAssert.equal(response.status, 200);
    NodeAssert.equal(
      response.text,
      Array.from({ length: 10 }, (_, i) => "data: " + i + "\n\n").join(""),
    );
  },
);
NodeTest.test("P4 SSE idle and absolute lifetime bounds release slots", async (t) => {
  const f = await fixture(t, { requestTimeout: 120, streamMaxMs: 450 });
  let ended = 0,
    count = 0;
  const port = await f.upstream((_req, res) => {
    count++;
    if (count > 2) {
      res.end("ok");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: start\n\n");
    let timer;
    if (count === 2) timer = setInterval(() => res.write(": alive\n\n"), 30);
    res.once("close", () => {
      clearInterval(timer);
      ended++;
    });
  });
  await f.connect(await f.credential(), port, { requestTimeout: 120, streamMaxMs: 450 });
  await NodeAssert.rejects(call(f.relay.port));
  await until(() => ended === 1);
  const started = Date.now();
  await NodeAssert.rejects(call(f.relay.port));
  NodeAssert.ok(
    Date.now() - started >= 250,
    "Active stream was incorrectly cut at the ordinary deadline",
  );
  await until(() => ended === 2);
  NodeAssert.equal((await call(f.relay.port)).text, "ok");
});
NodeTest.test(
  "P4 partial uploads reserve admission slots before buffering and release them on client close",
  async (t) => {
    const f = await fixture(t, { requestTimeout: 1500, uploadTimeoutMs: 3000 });
    let forwarded = 0;
    const port = await f.upstream((_req, res) => {
      forwarded++;
      res.end("ok");
    });
    await f.connect(await f.credential(), port);
    const uploads = [];
    f.disposers.push(() => uploads.forEach((r) => r.destroy()));
    for (let i = 0; i < 12; i++) {
      const req = NodeHTTP.request({
        host: "127.0.0.1",
        port: f.relay.port,
        path: "/mcp",
        method: "POST",
        headers: { host, "content-length": "1000" },
        agent: false,
      });
      req.on("error", () => {});
      req.write("x");
      uploads.push(req);
    }
    await sleep(150);
    NodeAssert.equal((await call(f.relay.port)).status, 503);
    NodeAssert.equal(forwarded, 0);
    uploads.forEach((r) => r.destroy());
    await until(async () => (await call(f.relay.port)).status === 200);
    NodeAssert.equal(forwarded, 1);
  },
);
NodeTest.test(
  "P4 stalled upload deadline closes the request without forwarding partial work",
  async (t) => {
    const f = await fixture(t, { uploadTimeoutMs: 120, requestTimeout: 1000 });
    let forwarded = 0;
    const port = await f.upstream((_req, res) => {
      forwarded++;
      res.end("ok");
    });
    await f.connect(await f.credential(), port);
    const req = NodeHTTP.request({
      host: "127.0.0.1",
      port: f.relay.port,
      path: "/mcp",
      method: "POST",
      headers: { host, "content-length": "1000" },
      agent: false,
    });
    let closed = false;
    req.on("error", () => {});
    req.on("response", (res) => res.resume());
    req.on("close", () => {
      closed = true;
    });
    f.disposers.push(() => req.destroy());
    req.write("partial");
    await until(() => closed, 1000);
    NodeAssert.equal(forwarded, 0);
    NodeAssert.equal((await call(f.relay.port)).status, 200);
  },
);
NodeTest.test(
  "P4 a multi-user restart admits more than 30 independently authorized devices",
  async (t) => {
    const f = await fixture(t, { multiUser: true });
    const port = await f.upstream((_req, res) => res.end("ok"));
    const credentials = [];
    for (let i = 0; i < 32; i++) credentials.push(await f.credential("user" + i));
    for (const c of credentials) await f.connect(c, port);
    NodeAssert.equal((await call(f.relay.port, credentials[31].scope)).text, "ok");
  },
);
NodeTest.test("P4 gateway propagates a client disconnect before upstream headers", async (t) => {
  const f = await fixture(t);
  const token = secret();
  let arrived = false,
    closed = false;
  const port = await f.upstream((req, res) => {
    if (req.url === "/oauth/mcp/token") {
      req.resume();
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ token_type: "Bearer", access_token: token, expires_in: 3600 }));
      return;
    }
    if (req.url === "/mcp") {
      arrived = true;
      res.once("close", () => {
        closed = true;
      });
      return;
    }
    res.end("{}");
  });
  const gateway = await createNativeGateway({
    host,
    folder: NodePath.join(f.dir, "gateway"),
    backend: async () => "http://127.0.0.1:" + port + "/",
  });
  f.disposers.push(() => gateway.close());
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    redirect_uri: "https://chatgpt.com/connector/oauth/test",
    code: "fixture",
  }).toString();
  NodeAssert.equal(
    (
      await call(gateway.publicPort, "/oauth/mcp/token", {
        method: "POST",
        body,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      })
    ).status,
    200,
  );
  const req = NodeHTTP.request({
    host: "127.0.0.1",
    port: gateway.publicPort,
    path: "/mcp",
    method: "POST",
    headers: {
      host,
      authorization: "Bearer " + token,
      "content-length": "2",
      "content-type": "application/json",
    },
    agent: false,
  });
  req.on("error", () => {});
  req.end("{}");
  await until(() => arrived);
  req.destroy();
  await until(() => closed, 1000);
});
NodeTest.test("P4 per-device upload byte budget leaves capacity for other tenants", async (t) => {
  const f = await fixture(t, {
    multiUser: true,
    maxBufferedBody: 3000,
    maxBufferedBodyPerDevice: 1500,
    uploadTimeoutMs: 3000,
  });
  const a = await f.credential("a"),
    b = await f.credential("b");
  const port = await f.upstream((req, res) => {
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  await f.connect(a, port);
  await f.connect(b, port);
  const hold = NodeHTTP.request({
    host: "127.0.0.1",
    port: f.relay.port,
    path: a.scope,
    method: "POST",
    headers: { host, "content-length": "1200" },
    agent: false,
  });
  hold.on("error", () => {});
  f.disposers.push(() => hold.destroy());
  hold.write("x");
  await sleep(120);
  const data = "a".repeat(500);
  const denied = await call(f.relay.port, a.scope, { method: "POST", body: data });
  NodeAssert.equal(denied.status, 503);
  NodeAssert.equal(denied.headers["x-t3-request-outcome"], "not-dispatched");
  NodeAssert.equal((await call(f.relay.port, b.scope, { method: "POST", body: data })).text, "ok");
  hold.destroy();
  await until(
    async () => (await call(f.relay.port, a.scope, { method: "POST", body: data })).status === 200,
  );
});
NodeTest.test(
  "P4 timeout after dispatch explicitly reports an uncertain outcome, not a safe replay",
  async (t) => {
    const f = await fixture(t, { requestTimeout: 120 });
    let count = 0;
    const port = await f.upstream((_req, _res) => {
      count++;
    });
    await f.connect(await f.credential(), port);
    const result = await call(f.relay.port, "/mcp", { method: "POST", body: "{}" });
    NodeAssert.equal(result.status, 504);
    NodeAssert.equal(result.headers["x-t3-request-outcome"], "unknown");
    NodeAssert.equal(result.headers["retry-after"], undefined);
    NodeAssert.equal(count, 1);
  },
);
NodeTest.test(
  "P4 shutdown closes partial uploads and pending work without waiting for their deadlines",
  async (t) => {
    const f = await fixture(t, { requestTimeout: 30000, uploadTimeoutMs: 30000 });
    const port = await f.upstream((_req, _res) => {});
    await f.connect(await f.credential(), port);
    const hold = NodeHTTP.request({
      host: "127.0.0.1",
      port: f.relay.port,
      path: "/mcp",
      method: "POST",
      headers: { host, "content-length": "1000" },
      agent: false,
    });
    hold.on("error", () => {});
    f.disposers.push(() => hold.destroy());
    hold.write("x");
    await sleep(100);
    const started = Date.now();
    await Promise.all([f.relay.close(), f.relay.close()]);
    NodeAssert.ok(Date.now() - started < 1000, "Shutdown waited for the upload timeout");
  },
);
