/** Host-only operational snapshot. Never include request payloads, paths,
 * owner identifiers, provider errors, file content, or model outputs. */
import { AGENT_OPERATIONS } from "./agent-runtime.mjs";
import { autoJob, accessMode, grantConfig, grantViews } from "./store.mjs";
import { historyCallMetrics, agentProgressMetadata } from "./conversation-history.mjs";
const RUNNING = new Set([
  "planning",
  "generating",
  "validating",
  "applying",
  "running_command",
  "running_dc",
  "running_external",
  "running_agent",
]);
const AUTO_QUEUE = new Set([
  "queued",
  "awaiting_snapshot_approval",
  "awaiting_plan",
  "awaiting_review",
  "awaiting_apply",
]);
const TERMINAL = new Set(["completed", "failed", "blocked", "rejected", "cancelled"]);
const PHASES = new Set([
  "queued",
  ...RUNNING,
  ...TERMINAL,
  "awaiting_snapshot_approval",
  "awaiting_plan",
  "awaiting_review",
  "awaiting_apply",
  "awaiting_remote_plan",
  "awaiting_remote_artifact",
]);
const KINDS = new Set(["agent", "command", "dc", "external", "batch", "analyze", "edit"]);
const OPS = new Set([...AGENT_OPERATIONS, "finish"]);
const RECOVERY = new Set([
  "needs_reapproval",
  "needs_reconciliation",
  "reviewed_no_replay",
  "cancelled_before_start",
]);
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RELAY_PHASES = new Set([
  "connected",
  "connecting",
  "reconnecting",
  "stopped",
  "waiting-for-backend",
]);
const RUNTIME_PHASES = new Set([
  "starting",
  "not-granted",
  "checking-authorization",
  "scanning",
  "idle",
  "dispatching",
  "running",
  "changing",
  "stalled",
  "authorization-unavailable",
  "dispatch-error",
  "closed",
]);
const CHECKS = [
  ["Health", 200],
  ["OAuth resource", 200],
  ["OAuth issuer", 200],
  ["Unauthenticated MCP", 401],
];
const iso = (v) =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const age = (now, value) => {
  const time = iso(value);
  return time ? Math.max(0, now - Date.parse(time)) : null;
};
const duration = (a, b) => {
  const start = iso(a),
    end = iso(b);
  return start && end && Date.parse(end) >= Date.parse(start)
    ? Date.parse(end) - Date.parse(start)
    : null;
};
const uint = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const metric = (values) => {
  const sorted = values.filter((v) => v !== null).sort((a, b) => a - b);
  const at = (p) => (sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null);
  return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: sorted.at(-1) ?? null };
};
function reason(job) {
  if (job.postPending) return "post-hook-pending";
  if (job.recoveryState === "needs_reconciliation") return "reconciliation-required";
  if (job.recoveryState === "needs_reapproval") return "reapproval-required";
  if (job.hookEvidence?.prePassed === false || job.hookEvidence?.postPassed === false)
    return "hook-failed";
  if (job.recoveryState === "reviewed_no_replay") return "reviewed-no-replay";
  if (job.phase === "cancelled") return "cancelled";
  if (job.phase === "rejected") return "rejected";
  if (job.gate?.passed === false) return "gate-failed";
  if (job.phase === "failed") return "execution-failed";
  if (job.phase === "blocked") return "blocked";
  return null;
}
function row(job, cfg, now) {
  const phase = PHASES.has(job.phase) ? job.phase : "unknown";
  const createdAt = iso(job.createdAt),
    startedAt = iso(job.observedStartedAt),
    finishedAt = iso(job.observedFinishedAt);
  return {
    id: job.id,
    phase,
    kind: KINDS.has(job.kind) ? job.kind : "unknown",
    operation: OPS.has(job.agentRequest?.operation) ? job.agentRequest.operation : null,
    accessMode: job.automationId ? "full-access" : "approval-required",
    currentGrant:
      !!grantConfig(cfg, job.owner) &&
      job.profile === grantConfig(cfg, job.owner)?.profile &&
      (!job.automationId || autoJob(job, cfg)),
    recoveryState: RECOVERY.has(job.recoveryState) ? job.recoveryState : null,
    reason: reason(job),
    createdAt,
    startedAt,
    finishedAt,
    updatedAt: iso(job.updatedAt),
    queueMs: duration(createdAt, startedAt),
    elapsedMs: duration(createdAt, finishedAt),
    ageMs: age(now, createdAt),
    postPending: job.postPending === true,
    progress: agentProgressMetadata(job.agentProgress),
  };
}
export function collectJournal(jobs, cfg, capacity, now = Date.now()) {
  const scope = cfg?.root
    ? cfg.remoteSession
      ? grantViews(cfg).length > 1
        ? "current-sessions"
        : "current-session"
      : "local-workspace"
    : "no-workspace";
  const scoped = jobs.filter(
    (j) =>
      cfg?.root &&
      j.root === cfg.root &&
      (!cfg.remoteSession || !!grantConfig(cfg, j.owner)) &&
      ID.test(j.id),
  );
  const rows = scoped
    .map((j) => row(j, cfg, now))
    .sort(
      (a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.id.localeCompare(b.id),
    );
  const counts = {
    total: rows.length,
    queuedAutomatic: 0,
    awaitingApproval: 0,
    staleGrant: 0,
    waitingRemote: 0,
    running: 0,
    postPending: 0,
    completed: 0,
    failed: 0,
    blocked: 0,
    cancelled: 0,
    rejected: 0,
    other: 0,
    recoveryRequired: 0,
    verifiedCompleted: 0,
  };
  const reasons = {};
  const automaticQueue = [];
  for (const r of rows) {
    if (r.postPending) counts.postPending++;
    else if (TERMINAL.has(r.phase)) counts[r.phase]++;
    else if (RUNNING.has(r.phase)) counts.running++;
    else if (r.accessMode === "full-access" && !r.currentGrant) {
      counts.staleGrant++;
      reasons["stale-grant"] = (reasons["stale-grant"] ?? 0) + 1;
    } else if (AUTO_QUEUE.has(r.phase) && r.currentGrant && r.accessMode === "full-access") {
      counts.queuedAutomatic++;
      automaticQueue.push(age(now, r.phase === "queued" ? r.createdAt : r.updatedAt));
    } else if (r.phase.startsWith("awaiting_remote_")) counts.waitingRemote++;
    else if (r.phase === "queued" || r.phase.startsWith("awaiting_")) counts.awaitingApproval++;
    else counts.other++;
    if (["needs_reapproval", "needs_reconciliation"].includes(r.recoveryState))
      counts.recoveryRequired++;
    if (r.phase === "completed" && !r.postPending && !r.reason) counts.verifiedCompleted++;
    if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  }
  const terminal =
    counts.completed + counts.failed + counts.blocked + counts.cancelled + counts.rejected;
  return {
    available: true,
    scope,
    coverage: "active-journal-only",
    counts,
    terminal,
    completionRate: terminal ? counts.verifiedCompleted / terminal : null,
    oldestAutomaticQueueMs: metric(automaticQueue).maxMs,
    latency: {
      queue: metric(rows.map((r) => r.queueMs)),
      elapsed: metric(rows.map((r) => r.elapsedMs)),
    },
    reasons,
    capacity,
    recent: rows.slice(0, 30),
  };
}
export function runtimeEvidence(scheduler, activeId, journal, now = Date.now()) {
  const heartbeatAt = iso(scheduler.heartbeatAt),
    heartbeatAgeMs = age(now, heartbeatAt);
  const state = RUNTIME_PHASES.has(scheduler.state) ? scheduler.state : "unknown";
  const active = journal.recent.find((r) => r.id === activeId);
  return {
    state,
    startedAt: iso(scheduler.startedAt),
    heartbeatAt,
    heartbeatAgeMs,
    lastDispatchAt: iso(scheduler.lastTickAt),
    lastSuccessAt: iso(scheduler.lastSuccessAt),
    activeJobId: active?.id ?? null,
    activeForMs: active ? age(now, active.startedAt ?? active.createdAt) : null,
    healthy:
      heartbeatAgeMs !== null &&
      heartbeatAgeMs <= 15000 &&
      ![
        "unknown",
        "closed",
        "stalled",
        "authorization-unavailable",
        "dispatch-error",
        "changing",
      ].includes(state),
  };
}
async function probe(fn, ms = 8500) {
  if (typeof fn !== "function") return null;
  const abort = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(abort.signal)),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve(null);
        }, ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
function backendEvidence(raw) {
  const checks = CHECKS.map(([label, expected]) => {
    const found = Array.isArray(raw?.checks) ? raw.checks.find((c) => c?.label === label) : null;
    const status =
      Number.isInteger(found?.status) && found.status >= 100 && found.status <= 599
        ? found.status
        : null;
    return {
      label,
      expected,
      status,
      passed: status === expected,
      durationMs: uint(found?.durationMs),
    };
  });
  return {
    state:
      raw === null || raw === undefined
        ? "unknown"
        : checks.every((c) => c.passed)
          ? "ready"
          : checks[0].passed
            ? "degraded"
            : "unavailable",
    checks,
  };
}
function relayEvidence(raw) {
  const phase = RELAY_PHASES.has(raw?.phase) ? raw.phase : "unknown";
  return {
    state:
      phase === "unknown"
        ? "unknown"
        : raw.paired && phase === "connected"
          ? raw.lastProbePassed === false
            ? "degraded"
            : "connected"
          : raw.paired
            ? phase
            : "not-enrolled",
    paired: raw?.paired === true,
    pending: uint(raw?.pending),
    autoStart: raw?.autoStart === true,
    connectionAttempts: uint(raw?.connectionAttempts),
    successfulConnections: uint(raw?.successfulConnections),
    disconnects: uint(raw?.disconnects),
    connectedSince: iso(raw?.connectedSince),
    lastDisconnectedAt: iso(raw?.lastDisconnectedAt),
    lastProbeAt: iso(raw?.lastProbeAt),
    lastProbePassed: typeof raw?.lastProbePassed === "boolean" ? raw.lastProbePassed : null,
  };
}
function oauthEvidence(raw, cfg, now) {
  const granted = !!cfg?.remoteSession;
  const rows = Array.isArray(raw)
    ? raw.filter((c) => typeof c?.id === "string" && Date.parse(c.expiresAt) > now)
    : null;
  const grants = grantViews(cfg);
  const sessions = grants.map((g) =>
    rows?.find(
      (c) => c.id === g.remoteSession && (accessMode(g) !== "full-access" || c.fullAccess === true),
    ),
  );
  const full = grants.length > 0 && grants.every((g) => accessMode(g) === "full-access");
  const live = granted && sessions.every(Boolean);
  const earliest = live ? sessions.map((s) => s.expiresAt).sort()[0] : null;
  return {
    state: !rows ? "unknown" : !granted ? "not-granted" : live ? "granted" : "invalid-grant",
    grantActive: granted,
    grantLive: rows ? (granted ? live : null) : null,
    accessMode: granted ? (full ? "full-access" : "approval-required") : null,
    expiresAt: live ? iso(earliest) : null,
    activeClients: rows?.length ?? null,
  };
}
export async function observeRuntime(controller, cfg, options = {}) {
  const [rawBackend, rawRelay, rawClients, observation, mcpCalls] = await Promise.all([
    probe(options.localHealth),
    probe(options.relayStatus),
    probe(options.clients),
    probe(() => controller.observation(cfg)),
    probe(() => historyCallMetrics(controller.store.folder)),
  ]);
  // A grant or workspace change during probing invalidates the whole snapshot.
  const current = await controller.store.config();
  for (const key of ["root", "profile", "remoteSession", "fullAccessGrant", "accessMode"])
    if (current?.[key] !== cfg?.[key])
      throw Error("Workspace or grant changed; refresh diagnostics.");
  if (
    JSON.stringify(current?.additionalGrants ?? []) !== JSON.stringify(cfg?.additionalGrants ?? [])
  )
    throw Error("Workspace or grant changed; refresh diagnostics.");
  const now = Date.now(),
    backend = backendEvidence(rawBackend),
    relay = relayEvidence(rawRelay),
    oauth = oauthEvidence(rawClients, cfg, now);
  const journal = observation?.journal ?? {
    available: false,
    scope: "unknown",
    coverage: "active-journal-only",
    counts: null,
    recent: [],
  };
  const runtime = observation?.runtime ?? {
    state: "unknown",
    healthy: false,
    heartbeatAt: null,
    heartbeatAgeMs: null,
  };
  const local =
    backend.state === "ready" &&
    runtime.healthy &&
    journal.available &&
    !!cfg?.root &&
    oauth.state === "granted";
  const blockers = [];
  if (backend.state !== "ready") blockers.push("native-mcp-" + backend.state);
  if (!runtime.healthy) blockers.push("runtime-" + runtime.state);
  if (!journal.available) blockers.push("journal-unavailable");
  if (!cfg?.root) blockers.push("workspace-not-configured");
  if (oauth.state !== "granted") blockers.push("oauth-" + oauth.state);
  if (relay.state !== "connected") blockers.push("relay-" + relay.state);
  return {
    version: 1,
    at: new Date(now).toISOString(),
    readiness: {
      local: local ? "ready" : "not-ready",
      remote: local && relay.state === "connected" ? "ready" : "not-ready",
      blockers,
    },
    backend,
    relay,
    oauth,
    runtime,
    journal,
    mcpCalls: mcpCalls ?? {
      available: false,
      scope: "local-host",
      coverage: "recorded-tool-calls-only",
    },
  };
}
