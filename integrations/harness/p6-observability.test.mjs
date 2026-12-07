import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createHarness } from "./controller.mjs";
import { managerAction } from "./agent-manager.mjs";
const healthy = () => ({
  available: true,
  checks: [
    { label: "Health", status: 200, expected: 200, passed: true, durationMs: 5 },
    { label: "OAuth resource", status: 200, expected: 200, passed: true, durationMs: 6 },
    { label: "OAuth issuer", status: 200, expected: 200, passed: true, durationMs: 7 },
    { label: "Unauthenticated MCP", status: 401, expected: 401, passed: true, durationMs: 8 },
  ],
});
async function fixture(t, options = {}) {
  const tmp = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p6-")),
  );
  const root = NodePath.join(tmp, "workspace"),
    folder = NodePath.join(tmp, "journal");
  await NodeFSP.mkdir(root);
  await NodeFSP.writeFile(NodePath.join(root, "note.txt"), "private-fixture-content");
  let h = await createHarness({
    folder,
    runtimeDir: tmp,
    authorizeFullAccess: async () => true,
    ...options,
  });
  t.after(async () => {
    await h.close();
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  });
  await h.configure({ root, provider: "mcp-driven" });
  return {
    get h() {
      return h;
    },
    root,
    folder,
    tmp,
    restart: async () => {
      await h.close();
      h = await createHarness({
        folder,
        runtimeDir: tmp,
        authorizeFullAccess: async () => true,
        ...options,
      });
      return h;
    },
    observe: (options = {}) =>
      managerAction(
        h,
        "observability",
        {},
        {
          localHealth: async () => healthy(),
          relayStatus: async () => ({ paired: true, phase: "connected", pending: 1 }),
          clients: async () => [
            {
              id: "owner-a",
              fullAccess: true,
              expiresAt: new Date(Date.now() + 60000).toISOString(),
            },
          ],
          ...options,
        },
      ),
  };
}
async function submit(
  h,
  owner,
  operation = "workflow_run",
  args = { requests: [{ operation: "context_read", arguments: { file: "note.txt" } }] },
  access = "approval-required",
) {
  return h.store.remote(
    owner,
    "request-agent",
    { operation, argumentsJson: JSON.stringify(args), goal: "private-job-goal" },
    access,
  );
}
async function approve(h, job) {
  return h.step(job.id, "run_agent", (await h.previewAgent(job.id)).hash);
}
NodeTest.test(
  "P6 readiness distinguishes reachable HTTP from usable MCP and never exposes probe payloads",
  async (t) => {
    const f = await fixture(t);
    await f.h.setRemote("owner-a", "full-access");
    const ready = await f.observe();
    NodeAssert.equal(ready.readiness.local, "ready");
    NodeAssert.equal(ready.readiness.remote, "ready");
    NodeAssert.equal(ready.backend.checks.length, 4);
    const degraded = await f.observe({
      localHealth: async () => ({
        ...healthy(),
        checks: healthy().checks.map((c) =>
          c.label === "Unauthenticated MCP" ? { ...c, status: 200, passed: true } : c,
        ),
        url: "private-endpoint",
        token: "private-secret",
      }),
      relayStatus: async () => ({
        paired: true,
        phase: "reconnecting",
        pending: 2,
        error: "private-transport-error",
      }),
    });
    NodeAssert.equal(degraded.backend.state, "degraded");
    NodeAssert.equal(degraded.readiness.local, "not-ready");
    NodeAssert.equal(degraded.readiness.remote, "not-ready");
    NodeAssert.equal(degraded.backend.checks[3].passed, false);
    NodeAssert.doesNotMatch(JSON.stringify(degraded), /private-|owner-a/);
  },
);
NodeTest.test(
  "P6 counts only the active owner's workspace and keeps supervised approvals distinct",
  async (t) => {
    const f = await fixture(t);
    await f.h.setRemote("owner-b");
    const other = await submit(f.h, "owner-b");
    await approve(f.h, other);
    await f.h.setRemote("owner-a");
    const queued = await submit(f.h, "owner-a");
    let s = await f.observe();
    NodeAssert.equal(s.journal.scope, "current-session");
    NodeAssert.equal(s.journal.counts.total, 1);
    NodeAssert.equal(s.journal.counts.awaitingApproval, 1);
    NodeAssert.equal(s.journal.counts.queuedAutomatic, 0);
    NodeAssert.deepEqual(
      s.journal.recent.map((r) => r.id),
      [queued.id],
    );
    NodeAssert.doesNotMatch(
      JSON.stringify(s),
      /private-job-goal|note.txt|owner-a|owner-b|private-fixture-content/,
    );
    await f.h.setRemote(null);
    s = await f.observe();
    NodeAssert.equal(s.journal.scope, "local-workspace");
    NodeAssert.equal(s.journal.counts.total, 2);
    const next = NodePath.join(f.tmp, "other");
    await NodeFSP.mkdir(next);
    await f.h.configure({ root: next, provider: "mcp-driven" });
    s = await f.observe();
    NodeAssert.equal(s.journal.counts.total, 0);
  },
);
NodeTest.test(
  "P6 terminal timing and completed progress survive sharing and runtime restart",
  async (t) => {
    const f = await fixture(t);
    await f.h.setRemote("owner-a");
    const j = await submit(f.h, "owner-a");
    const completed = await approve(f.h, j);
    NodeAssert.equal(completed.phase, "completed");
    const before = await f.observe();
    const row = before.journal.recent[0];
    NodeAssert.equal(before.journal.counts.completed, 1);
    NodeAssert.equal(before.journal.latency.elapsed.samples, 1);
    NodeAssert.ok(row.elapsedMs >= 0);
    NodeAssert.equal(row.progress.length, 1);
    NodeAssert.equal(row.progress[0].operation, "context_read");
    await new Promise((r) => setTimeout(r, 30));
    await f.h.share(j.id);
    const after = await f.observe();
    NodeAssert.equal(after.journal.recent[0].finishedAt, row.finishedAt);
    NodeAssert.equal(after.journal.recent[0].elapsedMs, row.elapsedMs);
    await f.restart();
    const restored = await f.observe();
    NodeAssert.equal(restored.journal.recent[0].elapsedMs, row.elapsedMs);
    NodeAssert.equal(restored.journal.latency.elapsed.samples, 1);
  },
);
NodeTest.test(
  "P6 shows real nested policy failure and recovery without source or raw errors",
  async (t) => {
    const f = await fixture(t);
    const hooks = await managerAction(f.h, "hooks");
    await managerAction(f.h, "hooks-save", {
      revision: hooks.revision,
      enableCommands: false,
      hooks: [
        {
          id: "private-hook",
          event: "PreToolUse",
          effect: "deny",
          match: { tool: "context_read" },
        },
      ],
    });
    await f.h.setRemote("owner-a");
    const j = await submit(f.h, "owner-a");
    const done = await approve(f.h, j);
    NodeAssert.equal(done.phase, "failed");
    const s = await f.observe();
    NodeAssert.equal(s.journal.counts.failed, 1);
    NodeAssert.equal(s.journal.counts.recoveryRequired, 1);
    NodeAssert.equal(s.journal.recent[0].reason, "reconciliation-required");
    NodeAssert.equal(s.journal.recent[0].progress[0].ok, false);
    NodeAssert.doesNotMatch(JSON.stringify(s), /private-hook|private-fixture|Operation refused/);
  },
);
NodeTest.test(
  "P6 heartbeat stays fresh during a running stage, with queue and running separated",
  async (t) => {
    let enter, release;
    const entered = new Promise((r) => {
      enter = r;
    });
    const blocked = new Promise((r) => {
      release = r;
    });
    const f = await fixture(t, {
      agentDecide: async () => {
        enter();
        await blocked;
        return { operation: "finish", arguments: { summary: "done" } };
      },
    });
    const p = await managerAction(f.h, "autonomy");
    await managerAction(f.h, "autonomy-save", {
      revision: p.revision,
      config: { version: 1, enabled: true, provider: "ollama", model: "fixture" },
    });
    await f.h.setRemote("owner-a", "full-access");
    const j = await submit(
      f.h,
      "owner-a",
      "agent_loop",
      { goal: "Private", maxRounds: 1 },
      "full-access",
    );
    try {
      await Promise.race([
        entered,
        new Promise((_, reject) => setTimeout(() => reject(Error("Model never started")), 3000)),
      ]);
      const first = await f.observe();
      await submit(f.h, "owner-a", "workflow_run", undefined, "full-access");
      await new Promise((r) => setTimeout(r, 450));
      const next = await f.observe();
      NodeAssert.equal(next.runtime.state, "running");
      NodeAssert.ok(Date.parse(next.runtime.heartbeatAt) > Date.parse(first.runtime.heartbeatAt));
      NodeAssert.equal(next.journal.counts.running, 1);
      NodeAssert.equal(next.journal.counts.queuedAutomatic, 1);
      NodeAssert.equal(next.journal.recent.find((r) => r.id === j.id).phase, "running_agent");
    } finally {
      release();
    }
  },
);
NodeTest.test("P6 a failed or timed-out probe is unknown, never ready", async (t) => {
  const f = await fixture(t);
  const s = await f.observe({
    localHealth: async () => {
      throw Error("private-error");
    },
    relayStatus: async () => {
      throw Error("private-error");
    },
    clients: async () => {
      throw Error("private-error");
    },
  });
  NodeAssert.equal(s.backend.state, "unknown");
  NodeAssert.equal(s.relay.state, "unknown");
  NodeAssert.equal(s.oauth.state, "unknown");
  NodeAssert.equal(s.readiness.remote, "not-ready");
  NodeAssert.doesNotMatch(JSON.stringify(s), /private-error/);
});
NodeTest.test(
  "P6 tool-call timing is separate from job completion and contains no history payload",
  async (t) => {
    const f = await fixture(t);
    const { historyStart, historyFinish, historyOwner, historyConversation } =
      await import("./conversation-history.mjs");
    const a = historyConversation(historyOwner("fixture-env", "owner-a"), {}, "a");
    const b = historyConversation(historyOwner("fixture-env", "owner-b"), {}, "b");
    const first = historyStart(f.folder, a, "t3_agent_loop", { goal: "private-history-payload" });
    historyFinish(f.folder, a, first, "completed", {
      structuredContent: { phase: "queued", kind: "agent", id: "private-job-reference" },
    });
    const second = historyStart(f.folder, b, "t3_agent_loop", { goal: "private-history-payload" });
    historyFinish(f.folder, b, second, "failed", {
      isError: true,
      structuredContent: { error: "private-error" },
    });
    historyStart(f.folder, b, "t3_agent_get_result", { id: "private-id" });
    const s = await f.observe();
    NodeAssert.equal(s.mcpCalls.scope, "local-host");
    NodeAssert.equal(s.mcpCalls.counts.completed, 1);
    NodeAssert.equal(s.mcpCalls.counts.failed, 1);
    NodeAssert.equal(s.mcpCalls.counts.running, 1);
    NodeAssert.equal(s.mcpCalls.latency.samples, 2);
    NodeAssert.equal(s.journal.counts.completed, 0);
    NodeAssert.doesNotMatch(JSON.stringify(s.mcpCalls), /private-|owner-a|owner-b/);
  },
);
NodeTest.test(
  "P6 old completed records do not acquire false finish time when shared later",
  async (t) => {
    const f = await fixture(t);
    await f.h.setRemote("owner-a");
    const j = await submit(f.h, "owner-a");
    await approve(f.h, j);
    const file = NodePath.join(f.folder, "jobs", j.id + ".json");
    const legacy = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    delete legacy.observedStartedAt;
    delete legacy.observedFinishedAt;
    await NodeFSP.writeFile(file, JSON.stringify(legacy), { mode: 0o600 });
    await f.h.share(j.id);
    const s = await f.observe();
    NodeAssert.equal(s.journal.counts.completed, 1);
    NodeAssert.equal(s.journal.recent[0].finishedAt, null);
    NodeAssert.equal(s.journal.latency.elapsed.samples, 0);
  },
);
NodeTest.test("P6 a grant change during a probe discards the old scoped snapshot", async (t) => {
  const f = await fixture(t);
  await f.h.setRemote("owner-a");
  let release;
  const wait = new Promise((r) => {
    release = r;
  });
  let enter;
  const entered = new Promise((r) => {
    enter = r;
  });
  const pending = f.observe({
    localHealth: async () => {
      enter();
      await wait;
      return healthy();
    },
  });
  await entered;
  await f.h.setRemote("owner-b");
  release();
  await NodeAssert.rejects(pending, /Workspace or grant changed/);
});

NodeTest.test(
  "P6 automatic stages and stale grants are distinct from manual approval",
  async (t) => {
    const f = await fixture(t);
    const { collectJournal } = await import("./runtime-observability.mjs");
    await f.h.setRemote("owner-a", "full-access");
    const cfg = await f.h.store.config();
    const receipt = await submit(f.h, "owner-a", "workflow_run", undefined, "full-access");
    const job = await f.h.store.get(receipt.id);
    const rows = [
      { ...job, phase: "awaiting_apply" },
      {
        ...job,
        id: "00000000-0000-4000-8000-000000000001",
        automationId: "stale",
        phase: "queued",
      },
    ];
    const result = collectJournal(rows, cfg, {});
    NodeAssert.equal(result.counts.queuedAutomatic, 1);
    NodeAssert.equal(result.counts.staleGrant, 1);
    NodeAssert.equal(result.counts.awaitingApproval, 0);
  },
);
NodeTest.test(
  "P6 reports remote degraded during a failed relay backend probe even while transport is connected",
  async (t) => {
    const f = await fixture(t);
    await f.h.setRemote("owner-a", "full-access");
    const s = await f.observe({
      relayStatus: async () => ({ paired: true, phase: "connected", lastProbePassed: false }),
    });
    NodeAssert.equal(s.readiness.local, "ready");
    NodeAssert.equal(s.readiness.remote, "not-ready");
    NodeAssert.equal(s.relay.state, "degraded");
  },
);
NodeTest.test(
  "P6 activity history correlates final job timings and agent progress without exposing it to remote history",
  async (t) => {
    const f = await fixture(t);
    const { historyStart, historyFinish, historyOwner, historyConversation, historyGet } =
      await import("./conversation-history.mjs");
    const owner = historyOwner("fixture-env", "owner-a");
    const convo = historyConversation(owner, {}, "a");
    await f.h.setRemote("owner-a");
    const j = await submit(f.h, "owner-a");
    const seq = historyStart(f.folder, convo, "t3_workflow_run", {});
    historyFinish(f.folder, convo, seq, "completed", { structuredContent: j });
    await approve(f.h, j);
    const event = historyGet(f.folder, undefined, convo.id).events[0];
    NodeAssert.equal(event.execution.phase, "completed");
    NodeAssert.ok(event.execution.observedFinishedAt);
    NodeAssert.equal(event.execution.agentProgress[0].operation, "context_read");
    NodeAssert.doesNotMatch(
      JSON.stringify(event.execution.agentProgress),
      /private-|argumentsHash|resultHash|workerId/,
    );
    NodeAssert.equal(historyGet(f.folder, owner, convo.id).events[0].execution, undefined);
  },
);
