import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { evaluateRelayHealth } from "./ops-check.mjs";
const now = Date.parse("2026-12-07T06:00:00Z");
const stamp = (ms) => new Date(ms).toISOString();
const sample = (time = now) => ({
  version: 1,
  instanceId: "fixture-instance",
  startedAt: stamp(now - 60000),
  observedAt: stamp(time),
  heartbeatAt: stamp(time - 1000),
  uptimeSeconds: 60,
  devices: { active: 1, connected: 1, disconnected: 0, enrolled: 1 },
  pending: { count: 0, limit: 96, bufferedBytes: 0, bufferLimit: 16 * 1024 * 1024 },
  http: {
    routed: 100,
    completed: 100,
    aborted: 0,
    notDispatched: 0,
    status: { "2xx": 100, "3xx": 0, "4xx": 0, "5xx": 0 },
  },
  transport: {
    dispatched: 100,
    completed: 100,
    unknown: 0,
    timeout: 0,
    disconnected: 0,
    deviceError: 0,
    clientClosed: 0,
    uploadTimeout: 0,
    overloaded: 0,
    shutdown: 0,
    other: 0,
  },
  admission: { capacityRefused: 0, unavailable: 0, rateLimited: 0, oversize: 0 },
  latencyMs: {
    count: 100,
    sum: 3000,
    buckets: { 50: 100, 100: 0, 250: 0, 500: 0, 1000: 0, 2000: 0, 5000: 0, 30000: 0, ">30000": 0 },
  },
  memory: { rssBytes: 40 * 1024 * 1024 },
  closing: false,
});
const check = (current, previous = null, options = {}) =>
  evaluateRelayHealth(current, previous, { now, expectedDevices: 1, ...options });
NodeTest.test("P9 no baseline is not a zero-error window", () => {
  const r = check(sample());
  NodeAssert.equal(r.status, "ok");
  NodeAssert.equal(r.window, null);
});
NodeTest.test("P9 monitor alerts on unavailable devices, heartbeat, capacity and memory", () => {
  const s = sample();
  s.devices.active = 0;
  s.heartbeatAt = stamp(now - 40000);
  s.pending.count = 90;
  s.pending.bufferedBytes = s.pending.bufferLimit;
  s.memory.rssBytes = 240 * 1024 * 1024;
  const r = check(s);
  NodeAssert.equal(r.status, "alert");
  NodeAssert.deepEqual(
    r.alerts.map((a) => a.code).sort(),
    [
      "devices_offline",
      "heartbeat_stale",
      "memory_pressure",
      "pending_pressure",
      "upload_pressure",
    ].sort(),
  );
});
NodeTest.test(
  "P9 unknown outcomes alert immediately while HTTP 4xx is not called a transport failure",
  () => {
    const prev = sample(now - 5000),
      s = sample();
    s.http.routed = 125;
    s.http.completed = 125;
    s.http.status = { "2xx": 100, "3xx": 0, "4xx": 24, "5xx": 1 };
    s.transport.dispatched = 125;
    s.transport.completed = 124;
    s.transport.unknown = 1;
    s.transport.timeout = 1;
    s.latencyMs.count = 125;
    s.latencyMs.buckets["50"] = 125;
    const r = check(s, prev);
    NodeAssert.equal(r.window.responses, 25);
    NodeAssert.equal(r.window.http5xx, 1);
    NodeAssert.equal(r.window.unknown, 1);
    NodeAssert.equal(r.window.http5xxRatio, 0.04);
    NodeAssert.deepEqual(r.alerts.map((a) => a.code).sort(), [
      "http_5xx_rate",
      "uncertain_outcome",
    ]);
  },
);
NodeTest.test(
  "P9 restart, stale samples, counter resets and clock anomalies never yield a valid delta",
  () => {
    const prev = sample(now - 5000),
      s = sample();
    s.instanceId = "replacement";
    s.startedAt = stamp(now - 1000);
    s.uptimeSeconds = 1;
    NodeAssert.equal(check(s, prev).window, null);
    NodeAssert.ok(check(s, prev).alerts.some((a) => a.code === "relay_restarted"));
    const stale = sample(now - 90000);
    NodeAssert.equal(check(stale).status, "invalid");
    const future = sample(now + 60000);
    NodeAssert.equal(check(future).status, "invalid");
    const reset = sample();
    reset.http.completed = 99;
    reset.http.status["2xx"] = 99;
    reset.latencyMs.count = 99;
    NodeAssert.equal(check(reset, prev).status, "invalid");
  },
);
