const el = (id) => document.getElementById(id);
let state = null,
  job = null,
  busy = false,
  initialized = false;
const phaseActions = {
  queued: ["plan", "Run planning"],
  awaiting_plan: ["generate", "Approve plan & generate"],
  awaiting_review: ["validate", "Validate proposal"],
  awaiting_apply: ["apply", "Apply reviewed change"],
};
const running = [
  "planning",
  "generating",
  "validating",
  "applying",
  "running_command",
  "running_dc",
  "running_external",
  "running_agent",
];
const terminal = ["completed", "failed", "rejected", "blocked", "cancelled"];
const nextAction = (j) =>
  j.kind === "agent"
    ? j.phase === "queued"
      ? ["run_agent", "Review and run agent tool"]
      : undefined
    : j.kind === "external"
      ? j.phase === "queued"
        ? ["run_external", "Review and run external MCP"]
        : undefined
      : j.kind === "dc"
        ? j.phase === "queued"
          ? ["run_dc", "Review and run DC tool"]
          : undefined
        : j.kind === "command"
          ? j.phase === "queued"
            ? ["run", "Review and run command"]
            : undefined
          : j.mode === "mcp-driven"
            ? {
                queued: ["plan", "Inspect file locally"],
                awaiting_snapshot_approval: ["release", "Approve snapshot sharing"],
                awaiting_plan: ["generate", "Approve plan"],
                awaiting_review: ["validate", "Validate proposal"],
                awaiting_apply: ["apply", "Apply reviewed change"],
              }[j.phase]
            : phaseActions[j.phase];
function runtimeFields() {
  const mode = el("provider").value;
  el("modellabel").hidden = mode === "mcp-driven";
  el("keylabel").hidden = !["claude-sdk", "openrouter"].includes(mode);
  el("runtime").textContent =
    mode === "mcp-driven" ? "MCP Driven / No model calls" : "Optional model runtime";
}
function activeGrants(config) {
  return (
    config?.remoteGrants ??
    (config?.remoteSession ? [{ id: config.remoteSession, accessMode: config.accessMode }] : [])
  );
}
function renderJob(j) {
  job = j;
  el("detail").hidden = !j;
  if (!j) return;
  el("phase").textContent = j.phase.replaceAll("_", " ") + (j.automationId ? " · Full Access" : "");
  el("jobfile").textContent =
    j.kind === "agent"
      ? j.agentRequest.operation
      : j.kind === "external"
        ? j.externalRequest.server + " / " + (j.externalRequest.tool ?? "discover")
        : j.kind === "dc"
          ? j.dcRequest.tool
          : j.kind === "command"
            ? j.command.program + " " + JSON.stringify(j.command.args)
            : j.kind === "batch"
              ? j.files.length + " files"
              : j.file;
  el("taskgoal").textContent = j.goal;
  el("plan").hidden = !j.plan;
  el("plan").textContent = j.plan
    ? j.plan.summary +
      "\n\n" +
      j.plan.steps.map((s, i) => i + 1 + ". " + s).join("\n") +
      "\n\nRisks: " +
      j.plan.risks.join("; ")
    : "";
  el("summary").hidden =
    !j.summary && !j.commandResult && !j.dcRequest && !j.externalRequest && !j.agentRequest;
  el("summary").textContent = j.agentRequest
    ? JSON.stringify(j.agentRequest, null, 2) +
      (j.agentResult
        ? (j.agentResultShared ? "\n\nResult (shared):\n" : "\n\nResult (private):\n") +
          j.agentResult.json
        : "")
    : j.externalRequest
      ? JSON.stringify(j.externalRequest, null, 2) +
        (j.externalResult
          ? (j.externalResultShared ? "\n\nResult (shared):\n" : "\n\nResult (private):\n") +
            JSON.stringify(j.externalResult, null, 2)
          : "")
      : j.dcRequest
        ? JSON.stringify(j.dcRequest, null, 2) +
          (j.dcResult
            ? (j.dcResultShared ? "\n\nResult (shared):\n" : "\n\nResult (private):\n") +
              JSON.stringify(j.dcResult, null, 2)
            : "")
        : j.commandResult
          ? JSON.stringify(j.commandResult, null, 2)
          : (j.summary ?? "");
  el("snapshot").hidden = j.phase !== "awaiting_snapshot_approval";
  el("snapshot-text").textContent =
    j.phase === "awaiting_snapshot_approval"
      ? j.originals
        ? j.originals.map((o) => o.file + "\n" + o.text).join("\n\n---\n\n")
        : (j.originalText ?? "")
      : "";
  el("snapshot-hash").textContent = j.originalHash ? "Snapshot SHA256: " + j.originalHash : "";
  const waiting = {
    awaiting_remote_plan:
      "Snapshot shared with the granted MCP session. ChatGPT can now submit a plan.",
    awaiting_remote_artifact: "Plan approved. ChatGPT can now submit an analysis or exact edits.",
  }[j.phase];
  el("waiting").hidden = !waiting;
  el("waiting").textContent = waiting ?? "";
  el("review").hidden = typeof j.proposed !== "string" && !j.proposals;
  el("original").textContent = j.proposals
    ? j.proposals
        .map((p) => p.file + "\n" + j.originals.find((o) => o.file === p.file).text)
        .join("\n\n---\n\n")
    : (j.originalText ?? "");
  el("proposed").textContent = j.proposals
    ? j.proposals.map((p) => p.file + "\n" + p.content).join("\n\n---\n\n")
    : (j.proposed ?? "");
  el("hash").textContent = j.proposedHash ? "Proposed SHA256: " + j.proposedHash : "";
  el("evidence").textContent = [
    j.gate ? j.gate.name + " — " + (j.gate.passed ? "PASS" : "FAIL") : "",
    j.error ?? "",
    j.recoveryState ? "Recovery: " + j.recoveryState.replaceAll("_", " ") : "",
    j.appliedHash ? "Applied SHA256: " + j.appliedHash : "",
    j.batchGates
      ? j.batchGates
          .map((g) => g.file + ": " + g.name + " — " + (g.passed ? "PASS" : "FAIL"))
          .join("\n")
      : "",
    j.batchOutcome ? JSON.stringify(j.batchOutcome, null, 2) : "",
    j.checkpointId ? "Checkpoint: " + j.checkpointId : "",
    j.hookEvidence
      ? "Hooks: pre=" + j.hookEvidence.prePassed + ", post=" + j.hookEvidence.postPassed
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const next = nextAction(j);
  el("next").hidden = !next || !!j.automationId;
  el("next").textContent = next?.[1] ?? "";
  el("next").disabled = busy || !!state?.active;
  el("resume").hidden = j.recoveryState !== "needs_reapproval" || typeof j.revision !== "number";
  el("resume").disabled =
    busy ||
    !!state?.active ||
    !activeGrants(state?.config).some((g) => g.id === j.owner && g.accessMode === "full-access");
  el("ack-recovery").hidden =
    !["needs_reapproval", "needs_reconciliation"].includes(j.recoveryState) ||
    typeof j.revision !== "number";
  el("ack-recovery").disabled = busy || !!state?.active;
  el("reject").hidden = terminal.includes(j.phase) || running.includes(j.phase) || !!j.automationId;
  el("reject").disabled = busy || !!state?.active;
  el("cancel").hidden = !running.includes(j.phase) || state?.active !== j.id;
  el("share").hidden = !(
    j.owner &&
    (j.kind === "agent"
      ? j.agentResult && !j.agentResultShared && !j.postPending
      : j.kind === "external"
        ? j.externalResult && !j.externalResultShared
        : j.kind === "dc"
          ? j.dcResult && !j.dcResultShared
          : j.kind === "command"
            ? j.commandResult && !j.sharedCommandResult
            : j.phase === "completed" && j.summary && !j.sharedSummary)
  );
  el("share").disabled = busy;
}
function render(s) {
  state = s;
  if (!initialized && s.config) {
    el("root").textContent = s.config.root;
    el("provider").value = s.config.provider;
    el("model").value = s.config.model;
    initialized = true;
  }
  runtimeFields();
  const grants = activeGrants(s.config);
  const full = grants.filter((g) => g.accessMode === "full-access").length;
  el("grant-status").textContent = s.config?.securityPaused ? "Security paused" : grants.length
    ? `${grants.length} active workspace grant(s) · ${full} Full Access`
    : "Not granted";
  el("grant-status").classList.toggle("full-access", full > 0);
  el("revoke-selected").disabled =
    busy || !!s.active || !grants.some((g) => g.id === el("session").value);
  const scheduler = s.scheduler;
  el("scheduler-status").textContent = scheduler
    ? [
        "Scheduler: " + scheduler.state.replaceAll("-", " "),
        "Pending: " + scheduler.pendingCount,
        scheduler.lastTickAt
          ? "Heartbeat: " + new Date(scheduler.lastTickAt).toLocaleTimeString()
          : "",
        scheduler.error ?? "",
        scheduler.staleQueuedCount
          ? "Old grant: " + scheduler.staleQueuedCount + " queued request(s) will not replay."
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const selected = el("jobs").value;
  el("jobs").replaceChildren(new Option("Choose a task", ""));
  for (const j of s.jobs)
    el("jobs").append(
      new Option(
        j.phase +
          " · " +
          (j.kind === "agent"
            ? "Agent tool"
            : j.kind === "external"
              ? "External MCP"
              : j.kind === "dc"
                ? "Desktop Commander"
                : j.kind === "command"
                  ? "Project command"
                  : j.kind === "batch"
                    ? "Batch edit"
                    : j.file) +
          (j.owner ? " · Remote" : ""),
        j.id,
      ),
    );
  el("jobs").value = selected || job?.id || "";
  for (const id of ["save", "pick", "create", "grant", "grant-full-access", "close-dc"])
    el(id).disabled = busy || !!s.active;
  el("grant-full-access").disabled =
    busy ||
    !!s.active ||
    s.config?.provider !== "mcp-driven" ||
    el("session").selectedOptions[0]?.dataset.fullAccess !== "true";
  el("revoke").disabled = !s.config?.remoteSession;
  el("grant").disabled ||= !!s.config?.securityPaused;
  el("grant-full-access").disabled ||= !!s.config?.securityPaused;
  el("security-pause").textContent = s.config?.securityPaused ? "Resume security access" : "Emergency pause";
  el("security-pause").disabled = !s.config || (!!s.config.securityPaused && (busy || !!s.active));
}
async function call(a, p) {
  const r = await window.harness.call(a, p);
  if (!r.ok) throw Error(r.message);
  if (r.state) render(r.state);
  if (r.job) renderJob(r.job);
  return r;
}
async function action(a, p) {
  if (busy) return;
  busy = true;
  el("message").textContent = "";
  if (job) renderJob(job);
  try {
    return await call(a, p);
  } catch (e) {
    el("message").textContent = e.message ?? "Operation failed";
  } finally {
    busy = false;
    if (state) render(state);
    if (job) renderJob(job);
  }
}
el("provider").onchange = () => {
  runtimeFields();
  el("key").value = "";
};
el("pick").onclick = async () => {
  const r = await action("pick");
  if (r?.root) el("root").textContent = r.root;
};
el("save").onclick = async () => {
  const p = {
    provider: el("provider").value,
    model: el("model").value.trim(),
    key: el("key").value,
  };
  el("key").value = "";
  await action("configure", p);
};
el("clients").onclick = async () => {
  const r = await action("clients");
  if (r) {
    el("session").replaceChildren(new Option("Select a session", ""));
    for (const c of r.clients) {
      const opt = new Option(
        c.label + " (" + c.id.slice(0, 8) + ")" + (c.fullAccess ? " · Full Access" : ""),
        c.id,
      );
      opt.dataset.fullAccess = String(c.fullAccess);
      el("session").append(opt);
    }
    if (state) render(state);
  }
};
el("session").onchange = () => {
  if (state) render(state);
};
el("grant").onclick = () => void action("grant", { id: el("session").value });
el("grant-full-access").onclick = () =>
  void action("grant-full-access", { id: el("session").value });
el("revoke").onclick = () =>
  void call("revoke").catch((e) => {
    el("message").textContent = e.message ?? "Revoke failed";
  });
el("security-pause").onclick = () =>
  void call(state?.config?.securityPaused ? "security-resume" : "security-pause").catch(e => {
    el("message").textContent = e.message ?? "Security action failed";
  });
el("revoke-selected").onclick = () => void action("revoke", { id: el("session").value });
el("close-dc").onclick = () => void action("close-dc");
el("create").onclick = async () => {
  const r = await action("create", {
    kind: el("kind").value,
    file: el("file").value.trim(),
    goal: el("goal").value,
  });
  if (r?.job) el("jobs").value = r.job.id;
};
el("jobs").onchange = () => {
  const id = el("jobs").value;
  if (id) void action("get", { id });
  else renderJob(null);
};
el("next").onclick = () => {
  if (!job || !nextAction(job)) return;
  const stage = nextAction(job)[0];
  const expectedHash =
    stage === "run_agent"
      ? job.agentRequestHash
      : stage === "run_external"
        ? job.externalRequestHash
        : stage === "run_dc"
          ? job.dcRequestHash
          : stage === "release"
            ? job.originalHash
            : stage === "generate"
              ? job.planHash
              : stage === "apply"
                ? job.proposedHash
                : undefined;
  void action("step", { id: job.id, action: stage, expectedHash });
};
el("resume").addEventListener("click", () => {
  if (job) void action("resume-unstarted", { id: job.id, expectedRevision: job.revision });
});
el("ack-recovery").addEventListener("click", () => {
  if (job) void action("acknowledge-recovery", { id: job.id, expectedRevision: job.revision });
});
el("reject").onclick = () => {
  if (job) void action("step", { id: job.id, action: "reject" });
};
el("share").onclick = () => {
  if (job) void action("share", { id: job.id });
};
el("cancel").onclick = () => void call("cancel").catch(() => {});
async function refresh() {
  if (busy && !["command", "dc", "external", "agent"].includes(job?.kind)) return;
  try {
    await call("status");
    if (job) {
      const r = await window.harness.call("get", { id: job.id });
      if (r.ok && r.job) renderJob(r.job);
    }
  } catch {}
}
el("refresh").onclick = () => void refresh();
runtimeFields();
void refresh();
setInterval(refresh, 1500);
