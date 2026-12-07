// Real relay + reverse WebSockets + tenant registry, synthetic HTTP backend.
// This is a transport benchmark, not an authenticated MCP or cloud benchmark.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createRelay } from "./relay.mjs";
import { connectDevice } from "./device.mjs";
import { issueUser, enrollUser } from "./registry-sqlite.mjs";
import { MAX_BODY, requestDeadline } from "./protocol.mjs";
const host = "p7-load.example.com",
  stress = process.env.T3_P7_STRESS === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function call(port, target, body, pauseMs = 0) {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        path: target,
        method: "POST",
        headers: {
          host,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        agent: false,
      },
      (res) => {
        const chunks = [];
        if (pauseMs) {
          res.pause();
          setTimeout(() => res.resume(), pauseMs);
        }
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString(),
            headers: res.headers,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(10000, () => req.destroy(Error("P7 relay request deadline")));
    req.end(body);
  });
}
const metric = (samples, elapsed) => {
  const ordered = samples.toSorted((a, b) => a - b);
  const p = (n) => Math.round(100 * ordered[Math.ceil(n * ordered.length) - 1]) / 100;
  return {
    calls: samples.length,
    p50Ms: p(0.5),
    p95Ms: p(0.95),
    p99Ms: p(0.99),
    maxMs: p(1),
    elapsedMs: Math.round(elapsed),
    callsPerSecond: Math.round((samples.length * 1000) / elapsed),
  };
};
async function fixture(t, devices) {
  const state = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p7-relay-")),
  );
  await NodeFSP.chmod(state, 0o700);
  const relay = await createRelay({ host, state, port: 0, multiUser: true, logger: () => {} });
  const servers = [],
    links = [],
    tenants = [];
  t.after(async () => {
    for (const l of links) l.close();
    await Promise.all(links.map((l) => l.done));
    await relay.close();
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
    await NodeFSP.rm(state, { recursive: true, force: true });
  });
  const attach = async (tenant) => {
    const link = connectDevice({
      credential: tenant.credential,
      localPort: tenant.port,
      relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
      allowTestLoopback: true,
    });
    links.push(link);
    await link.ready;
    return link;
  };
  for (let i = 0; i < devices; i++) {
    const name = "user" + i;
    const credential = await enrollUser(state, host, await issueUser(state, host, name));
    let forwarded = 0;
    const server = NodeHttp.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString();
      forwarded++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ name, body }));
    });
    servers.push(server);
    const port = await new Promise((r) =>
      server.listen(0, "127.0.0.1", () => r(server.address().port)),
    );
    const tenant = { name, credential, port, forwarded: () => forwarded };
    tenant.link = await attach(tenant);
    tenants.push(tenant);
  }
  return { relay, tenants, attach };
}
NodeTest.test(
  "P7 concurrent tenants route bounded transport calls without leakage",
  { timeout: 120000 },
  async (t) => {
    const n = stress ? 20 : 4,
      count = stress ? 500 : 25;
    const f = await fixture(t, n);
    const baseline = process.memoryUsage().rss;
    let peak = baseline,
      failed = 0,
      wrongTenant = 0;
    const sample = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 50);
    const durations = [],
      started = performance.now();
    try {
      await Promise.all(
        f.tenants.map(async (tenant) => {
          let next = 0;
          await Promise.all(
            [0, 1].map(async () => {
              for (;;) {
                const seq = next++;
                if (seq >= count) return;
                const payload = JSON.stringify({ tenant: tenant.name, seq });
                const start = performance.now();
                try {
                  const response = await call(f.relay.port, tenant.credential.scope, payload);
                  if (response.status !== 200) {
                    failed++;
                    continue;
                  }
                  const parsed = JSON.parse(response.body);
                  if (parsed.name !== tenant.name || parsed.body !== payload) wrongTenant++;
                } catch (e) {
                  if (failed < 3) console.error("P7 relay error", String(e));
                  failed++;
                } finally {
                  durations.push(performance.now() - start);
                }
              }
            }),
          );
        }),
      );
    } finally {
      clearInterval(sample);
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    const elapsed = performance.now() - started;
    const evidence = {
      ...metric(durations, elapsed),
      devices: n,
      concurrency: n * 2,
      failures: failed,
      wrongTenant,
      forwarded: f.tenants.reduce((sum, t) => sum + t.forwarded(), 0),
      rssBaselineMiB: Math.round(baseline / 1048576),
      rssPeakMiB: Math.round(peak / 1048576),
    };
    console.info("P7_RELAY_FLEET", JSON.stringify(evidence));
    NodeAssert.equal(failed, 0);
    NodeAssert.equal(wrongTenant, 0);
    NodeAssert.equal(evidence.forwarded, n * count);
    NodeAssert.equal(durations.length, n * count);
    NodeAssert.ok(evidence.p95Ms <= 2000);
  },
);
NodeTest.test(
  "P7 enrolled tenant links recover repeatedly without replaying requests",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 4);
    const cycles = stress ? 25 : 2,
      times = [],
      started = performance.now();
    for (let i = 0; i < cycles; i++) {
      await Promise.all(
        f.tenants.map(async (tenant) => {
          const start = performance.now();
          const before = tenant.forwarded();
          tenant.link.close();
          await tenant.link.done;
          // Observe offline before reconnect; never force-replace a live link.
          let offline = false;
          for (let j = 0; j < 100 && !offline; j++) {
            const response = await call(f.relay.port, tenant.credential.scope, "{}");
            offline =
              response.status === 503 &&
              response.headers["x-t3-request-outcome"] === "not-dispatched";
            if (!offline) await sleep(5);
          }
          NodeAssert.ok(offline);
          const forwardedBeforeReconnect = tenant.forwarded();
          tenant.link = await f.attach(tenant);
          const payload = JSON.stringify({ cycle: i });
          const response = await call(f.relay.port, tenant.credential.scope, payload);
          NodeAssert.equal(response.status, 200);
          NodeAssert.deepEqual(JSON.parse(response.body), { name: tenant.name, body: payload });
          NodeAssert.equal(tenant.forwarded(), forwardedBeforeReconnect + 1);
          NodeAssert.ok(tenant.forwarded() >= before + 1);
          times.push(performance.now() - start);
        }),
      );
    }
    console.info(
      "P7_RECONNECT",
      JSON.stringify({
        cycles: times.length,
        failures: 0,
        ...metric(times, performance.now() - started),
      }),
    );
  },
);

NodeTest.test(
  "P7 maximum-size payloads and stalled uploads preserve per-tenant admission",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, 2),
      [a, b] = f.tenants;
    const payload = "x".repeat(MAX_BODY);
    const start = performance.now();
    const exact = await call(f.relay.port, a.credential.scope, payload, 100);
    NodeAssert.equal(exact.status, 200);
    NodeAssert.deepEqual(JSON.parse(exact.body), { name: a.name, body: payload });
    const tooLarge = await call(f.relay.port, a.credential.scope, payload + "x");
    NodeAssert.equal(tooLarge.status, 413);
    const holds = [];
    try {
      for (let i = 0; i < 2; i++) {
        const req = NodeHttp.request({
          host: "127.0.0.1",
          port: f.relay.port,
          path: a.credential.scope,
          method: "POST",
          headers: { host, "content-length": MAX_BODY },
          agent: false,
        });
        req.on("error", () => {});
        req.flushHeaders();
        req.write("x");
        holds.push(req);
      }
      // Synchronize on actual reservation, not repeated requests that can
      // succeed before either upload has reached the server.
      const deadline = performance.now() + 5000;
      while (
        f.relay.snapshot().pending.bufferedBytes !== 2 * MAX_BODY &&
        performance.now() < deadline
      )
        await sleep(10);
      NodeAssert.equal(
        f.relay.snapshot().pending.bufferedBytes,
        2 * MAX_BODY,
        "Both partial uploads must actually hold reservations",
      );
      const denied = await call(f.relay.port, a.credential.scope, "x");
      NodeAssert.equal(denied.status, 503);
      NodeAssert.equal(denied.headers["x-t3-request-outcome"], "not-dispatched");
      const other = await call(f.relay.port, b.credential.scope, payload);
      NodeAssert.equal(other.status, 200);
      NodeAssert.deepEqual(JSON.parse(other.body), { name: b.name, body: payload });
    } finally {
      holds.forEach((r) => r.destroy());
    }
    let recovered;
    for (let i = 0; i < 100; i++) {
      recovered = await call(f.relay.port, a.credential.scope, "released");
      if (recovered.status === 200) break;
      await sleep(10);
    }
    NodeAssert.equal(recovered.status, 200);
    NodeAssert.deepEqual(JSON.parse(recovered.body), { name: a.name, body: "released" });
    console.info(
      "P7_LARGE_PAYLOAD",
      JSON.stringify({
        maxBodyBytes: MAX_BODY,
        oversizeRejected: true,
        otherTenantAvailable: true,
        elapsedMs: Math.round(performance.now() - start),
      }),
    );
  },
);
NodeTest.test(
  "P7 deterministic SSE deadline preserves progress but never exceeds lifetime",
  (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    let expired = 0;
    const stream = requestDeadline(() => expired++, 100, 500);
    stream.headers({ "content-type": "text/event-stream" });
    for (let i = 0; i < 9; i++) {
      t.mock.timers.tick(50);
      NodeAssert.equal(expired, 0);
      stream.progress();
    }
    t.mock.timers.tick(50);
    NodeAssert.equal(expired, 1);
    stream.close();
    const idle = requestDeadline(() => expired++, 100, 500);
    idle.headers({ "content-type": "text/event-stream" });
    t.mock.timers.tick(100);
    NodeAssert.equal(expired, 2);
    idle.close();
    const ordinary = requestDeadline(() => expired++, 100, 500);
    t.mock.timers.tick(50);
    ordinary.progress();
    t.mock.timers.tick(50);
    NodeAssert.equal(expired, 3);
    ordinary.close();
  },
);
const soakSeconds = Number(process.env.T3_P7_SOAK_SECONDS ?? 0);
if (!Number.isInteger(soakSeconds) || soakSeconds < 0 || soakSeconds > 86400)
  throw Error("T3_P7_SOAK_SECONDS must be 0-86400");
if (soakSeconds > 0)
  NodeTest.test("P7 paced relay soak", { timeout: (soakSeconds + 60) * 1000 }, async (t) => {
    const f = await fixture(t, 2);
    const start = performance.now(),
      end = start + soakSeconds * 1000,
      durations = [];
    let failed = 0,
      wrongTenant = 0,
      nextReport = start + 60000;
    while (performance.now() < end) {
      const tick = performance.now();
      await Promise.all(
        f.tenants.map(async (tenant) => {
          const payload = JSON.stringify({ name: tenant.name, seq: durations.length });
          const began = performance.now();
          try {
            const res = await call(f.relay.port, tenant.credential.scope, payload);
            if (res.status !== 200) {
              failed++;
              return;
            }
            const decoded = JSON.parse(res.body);
            if (decoded.name !== tenant.name || decoded.body !== payload) wrongTenant++;
          } catch {
            failed++;
          } finally {
            durations.push(performance.now() - began);
          }
        }),
      );
      if (performance.now() >= nextReport) {
        console.info(
          "P7_SOAK_PROGRESS",
          JSON.stringify({
            elapsedSeconds: Math.round((performance.now() - start) / 1000),
            calls: durations.length,
            failed,
            wrongTenant,
          }),
        );
        nextReport += 60000;
      }
      await sleep(Math.max(0, 250 - (performance.now() - tick)));
    }
    const evidence = {
      ...metric(durations, performance.now() - start),
      seconds: soakSeconds,
      failures: failed,
      wrongTenant,
    };
    console.info("P7_SOAK", JSON.stringify(evidence));
    NodeAssert.equal(failed, 0);
    NodeAssert.equal(wrongTenant, 0);
  });
