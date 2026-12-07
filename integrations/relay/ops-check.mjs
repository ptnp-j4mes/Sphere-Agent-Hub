// Local operator check. No credentials, routes or payloads leave the monitor.
import * as NodeURL from "node:url";
import * as NodeFSP from "node:fs/promises";
const nonnegative = (n) => Number.isFinite(n) && n >= 0;
const counter = (n) => Number.isSafeInteger(n) && n >= 0;
const time = (value) => (typeof value === "string" ? Date.parse(value) : NaN);
const keys = ["2xx", "3xx", "4xx", "5xx"];
function counters(s) {
  return [
    s?.http?.routed,
    s?.http?.completed,
    s?.http?.aborted,
    s?.http?.notDispatched,
    ...keys.map((k) => s?.http?.status?.[k]),
    s?.transport?.dispatched,
    s?.transport?.completed,
    s?.transport?.unknown,
    s?.transport?.timeout,
    s?.devices?.connected,
    s?.devices?.disconnected,
    s?.admission?.capacityRefused,
    s?.admission?.unavailable,
    s?.admission?.rateLimited,
    s?.latencyMs?.count,
  ];
}
function valid(s) {
  return (
    s?.version === 1 &&
    typeof s.instanceId === "string" &&
    s.instanceId.length > 0 &&
    Number.isFinite(time(s.observedAt)) &&
    Number.isFinite(time(s.startedAt)) &&
    time(s.startedAt) <= time(s.observedAt) &&
    (s.heartbeatAt === null ||
      (Number.isFinite(time(s.heartbeatAt)) && time(s.heartbeatAt) <= time(s.observedAt))) &&
    counters(s).every(counter) &&
    [
      s.devices?.active,
      s.pending?.count,
      s.pending?.limit,
      s.pending?.bufferedBytes,
      s.pending?.bufferLimit,
      s.memory?.rssBytes,
    ].every(counter) &&
    s.pending.limit > 0 &&
    s.pending.bufferLimit > 0 &&
    s.pending.count <= s.pending.limit &&
    s.pending.bufferedBytes <= s.pending.bufferLimit &&
    nonnegative(s.uptimeSeconds) &&
    typeof s.closing === "boolean" &&
    keys.reduce((sum, k) => sum + s.http.status[k], 0) === s.http.completed &&
    s.latencyMs.count === s.http.completed &&
    s.http.completed + s.http.aborted <= s.http.routed &&
    s.http.notDispatched <= s.http.completed
  );
}
export function evaluateRelayHealth(
  current,
  previous = null,
  {
    now = Date.now(),
    expectedDevices = 1,
    memoryLimitBytes = 256 * 1024 * 1024,
    maxAgeMs = 30000,
    maxWindowMs = 300000,
  } = {},
) {
  const invalid = (code) => ({ status: "invalid", alerts: [{ code }], window: null });
  if (
    !counter(expectedDevices) ||
    expectedDevices > 64 ||
    !nonnegative(memoryLimitBytes) ||
    memoryLimitBytes === 0 ||
    !nonnegative(now) ||
    !nonnegative(maxAgeMs) ||
    maxAgeMs === 0 ||
    !nonnegative(maxWindowMs) ||
    maxWindowMs === 0
  )
    return invalid("invalid_options");
  if (!valid(current)) return invalid("invalid_snapshot");
  const observed = time(current.observedAt);
  if (observed > now + 1000 || now - observed > maxAgeMs)
    return invalid("stale_or_future_snapshot");
  const alerts = [];
  const alert = (code) => alerts.push({ code });
  if (current.closing) alert("relay_closing");
  if (current.devices.active < expectedDevices) alert("devices_offline");
  if (
    current.heartbeatAt === null
      ? current.uptimeSeconds > 30
      : now - time(current.heartbeatAt) > 30000
  )
    alert("heartbeat_stale");
  if (current.pending.count / current.pending.limit >= 0.8) alert("pending_pressure");
  if (current.pending.bufferedBytes / current.pending.bufferLimit >= 0.8) alert("upload_pressure");
  if (current.memory.rssBytes / memoryLimitBytes >= 0.85) alert("memory_pressure");
  let window = null;
  if (previous !== null) {
    if (!valid(previous)) return invalid("invalid_previous_snapshot");
    const elapsed = observed - time(previous.observedAt);
    if (elapsed <= 0) return invalid("nonmonotonic_sample_time");
    if (current.instanceId !== previous.instanceId) alert("relay_restarted");
    else if (elapsed > maxWindowMs) alert("monitoring_gap");
    else {
      const a = counters(current),
        b = counters(previous);
      if (
        a.some((value, i) => value < b[i]) ||
        current.startedAt !== previous.startedAt ||
        current.uptimeSeconds < previous.uptimeSeconds
      )
        return invalid("counter_reset");
      const responses = current.http.completed - previous.http.completed;
      const http5xx = current.http.status["5xx"] - previous.http.status["5xx"];
      const unknown = current.transport.unknown - previous.transport.unknown;
      const http5xxRatio = responses ? http5xx / responses : null;
      window = {
        elapsedMs: elapsed,
        responses,
        http5xx,
        http5xxRatio,
        unknown,
        aborted: current.http.aborted - previous.http.aborted,
        capacityRefused: current.admission.capacityRefused - previous.admission.capacityRefused,
      };
      if (unknown > 0) alert("uncertain_outcome");
      if (responses >= 20 && http5xxRatio > 0.01) alert("http_5xx_rate");
      if (window.capacityRefused > 0) alert("capacity_refusal");
    }
  }
  return { status: alerts.length ? "alert" : "ok", alerts, window };
}
async function main() {
  const args = process.argv.slice(2);
  let expectedDevices = 1,
    previous = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--expected-devices") expectedDevices = Number(args[++i]);
    else if (args[i] === "--previous") {
      const file = args[++i];
      let raw;
      if (file === "-") {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of process.stdin) {
          bytes += chunk.length;
          if (bytes > 128 * 1024) throw Error("Previous sample too large");
          chunks.push(chunk);
        }
        raw = Buffer.concat(chunks).toString("utf8");
      } else {
        const stat = await NodeFSP.lstat(file);
        if (!stat.isFile() || stat.size > 128 * 1024) throw Error("Invalid previous sample");
        raw = await NodeFSP.readFile(file, "utf8");
      }
      const document = JSON.parse(raw);
      previous = document.snapshot ?? document;
    } else throw Error("Usage: node ops-check.mjs [--expected-devices N] [--previous FILE]");
  }
  const port = Number(process.env.RELAY_MONITOR_PORT ?? 44081);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid monitoring port");
  const response = await fetch("http://127.0.0.1:" + port + "/metrics", {
    signal: AbortSignal.timeout(3000),
    redirect: "error",
  });
  if (!response.ok) throw Error("Monitor unavailable");
  const snapshot = await response.json();
  const result = evaluateRelayHealth(snapshot, previous, {
    expectedDevices,
    memoryLimitBytes: Number(process.env.RELAY_MEMORY_LIMIT_BYTES ?? 256 * 1024 * 1024),
  });
  console.log(JSON.stringify({ snapshot, ...result }));
  process.exitCode = result.status === "ok" ? 0 : result.status === "alert" ? 2 : 1;
}
if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.log(
      JSON.stringify({
        status: "invalid",
        alerts: [{ code: "monitor_unavailable_or_invalid" }],
        window: null,
      }),
    );
    process.exitCode = 1;
  });
