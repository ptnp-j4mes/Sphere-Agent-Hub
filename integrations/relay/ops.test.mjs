import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeHttp from "node:http";
import { createRelay } from "./relay.mjs";
import { connectDevice } from "./device.mjs";
import { issueUser, enrollUser } from "./registry-sqlite.mjs";
import { MAX_BODY } from "./protocol.mjs";
const host = "p9-monitor.example.com";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await pause(10);
  }
  NodeAssert.fail("Condition did not arrive");
}
async function request(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: {
          host,
          ...options.headers,
          ...(options.body === undefined
            ? {}
            : { "content-length": Buffer.byteLength(options.body) }),
        },
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: new Headers(res.headers),
            text: async () => Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("fixture deadline")));
    req.end(options.body);
  });
}
async function fixture(t, opts = {}) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p9-ops-"));
  const relay = await createRelay({
    host,
    state: dir,
    port: 0,
    multiUser: true,
    monitorPort: 0,
    logger: () => {},
    ...opts,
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
    await NodeFSP.rm(dir, { recursive: true, force: true });
  });
  const attach = async (user, handler) => {
    const credential = await enrollUser(dir, host, await issueUser(dir, host, user));
    const backend = NodeHttp.createServer(handler);
    servers.push(backend);
    await new Promise((r) => backend.listen(0, "127.0.0.1", r));
    const d = connectDevice({
      credential,
      localPort: backend.address().port,
      relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
      allowTestLoopback: true,
    });
    devices.push(d);
    await d.ready;
    return { credential, d };
  };
  const snapshot = async () => {
    NodeAssert.ok(
      Number.isInteger(relay.monitorPort) && relay.monitorPort > 0,
      "Monitor must bind a separate local port",
    );
    const res = await fetch("http://127.0.0.1:" + relay.monitorPort + "/metrics", {
      signal: AbortSignal.timeout(3000),
    });
    NodeAssert.equal(res.status, 200);
    return res.json();
  };
  return { relay, attach, snapshot };
}
NodeTest.test(
  "P9 private monitor aggregates real routed HTTP outcomes without user labels",
  async (t) => {
    const f = await fixture(t);
    const initial = await f.snapshot();
    NodeAssert.equal(initial.devices.active, 0);
    NodeAssert.equal(initial.http.routed, 0);
    NodeAssert.equal((await request(f.relay.port, "/metrics")).status, 404);
    const { credential } = await f.attach("privateuser", (_req, res) => {
      res.writeHead(401);
      res.end("fixture");
    });
    const res = await request(f.relay.port, credential.scope);
    NodeAssert.equal(res.status, 401);
    await res.text();
    const m = await f.snapshot();
    NodeAssert.equal(m.devices.active, 1);
    NodeAssert.equal(m.devices.connected, 1);
    NodeAssert.equal(m.http.routed, 1);
    NodeAssert.equal(m.http.completed, 1);
    NodeAssert.equal(m.http.status["4xx"], 1);
    NodeAssert.equal(m.transport.completed, 1);
    NodeAssert.equal(m.transport.unknown, 0);
    NodeAssert.equal(m.latencyMs.count, 1);
    NodeAssert.equal(m.pending.count, 0);
    const json = JSON.stringify(m);
    for (const value of [credential.scope, credential.id, credential.key, "privateuser", host])
      NodeAssert.ok(!json.includes(value));
    NodeAssert.equal(
      (await fetch("http://127.0.0.1:" + f.relay.monitorPort + "/oauth/mcp/token")).status,
      404,
    );
  },
);
NodeTest.test("P9 monitor observes actual reserved bytes, saturation and release", async (t) => {
  const f = await fixture(t);
  const { credential } = await f.attach("fixture", (_req, res) => res.end("ok"));
  const holds = [];
  try {
    for (let i = 0; i < 2; i++) {
      const req = NodeHttp.request({
        host: "127.0.0.1",
        port: f.relay.port,
        path: credential.scope,
        method: "POST",
        headers: { host, "content-length": MAX_BODY },
        agent: false,
      });
      req.on("error", () => {});
      req.flushHeaders();
      req.write("x");
      holds.push(req);
    }
    await until(async () => (await f.snapshot()).pending.bufferedBytes === 2 * MAX_BODY);
    const denied = await request(f.relay.port, credential.scope, { method: "POST", body: "x" });
    NodeAssert.equal(denied.status, 503);
    NodeAssert.equal(denied.headers.get("x-t3-request-outcome"), "not-dispatched");
    await denied.text();
    const during = await f.snapshot();
    NodeAssert.equal(during.pending.count, 2);
    NodeAssert.equal(during.http.notDispatched, 1);
    NodeAssert.equal(during.http.status["5xx"], 1);
    NodeAssert.equal(during.admission.capacityRefused, 1);
  } finally {
    holds.forEach((r) => r.destroy());
  }
  await until(async () => (await f.snapshot()).pending.count === 0);
  const after = await f.snapshot();
  NodeAssert.equal(after.pending.bufferedBytes, 0);
  NodeAssert.equal(after.http.aborted, 2);
});
NodeTest.test(
  "P9 timeout after dispatch is an uncertain outcome, not an HTTP success",
  async (t) => {
    const f = await fixture(t, { requestTimeout: 100 });
    const { credential } = await f.attach("timeout", () => {});
    const res = await request(f.relay.port, credential.scope);
    NodeAssert.equal(res.status, 504);
    await res.text();
    const m = await f.snapshot();
    NodeAssert.equal(m.transport.unknown, 1);
    NodeAssert.equal(m.transport.timeout, 1);
    NodeAssert.equal(m.http.status["5xx"], 1);
    NodeAssert.equal(m.http.notDispatched, 0);
    NodeAssert.equal(m.pending.count, 0);
  },
);

NodeTest.test("P9 private monitor refuses unexpected Host, Origin and methods", async (t) => {
  const f = await fixture(t);
  const port = f.relay.monitorPort;
  NodeAssert.equal(
    (await request(port, "/metrics", { headers: { host: "evil.example" } })).status,
    421,
  );
  NodeAssert.equal(
    (
      await request(port, "/metrics", {
        headers: { host: "127.0.0.1:" + port, origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  NodeAssert.equal(
    (
      await request(port, "/metrics", {
        headers: { host: "127.0.0.1:" + port },
        method: "POST",
        body: "x",
      })
    ).status,
    404,
  );
  NodeAssert.equal((await f.snapshot()).http.routed, 0);
});
