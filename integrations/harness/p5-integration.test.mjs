import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { createHarness } from "./controller.mjs";
import { managerAction } from "./agent-manager.mjs";

async function fixture(t, options = {}) {
  const tmp = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p5-")),
  );
  const root = NodePath.join(tmp, "workspace"),
    folder = NodePath.join(tmp, "journal");
  await NodeFSP.mkdir(root);
  await NodeFSP.writeFile(NodePath.join(root, "a.txt"), "marker-a");
  await NodeFSP.writeFile(NodePath.join(root, "b.txt"), "marker-b");
  const h = await createHarness({
    folder,
    runtimeDir: tmp,
    authorizeFullAccess: async (id) => id === "a",
    ...options,
  });
  t.after(async () => {
    await h.close();
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  });
  await h.configure({ root, provider: "mcp-driven" });
  return { h, root, folder };
}
const submit = (h, operation, args, clientRequestId) =>
  h.store.remote(
    "a",
    "request-agent",
    { goal: "P5 " + operation, operation, argumentsJson: JSON.stringify(args), clientRequestId },
    "full-access",
  );
async function result(h, op, args, key) {
  const receipt = await submit(h, op, args, key);
  const job = await h.store.waitForAutomatic("a", receipt, "full-access", undefined, 10000);
  NodeAssert.equal(job.phase, "completed", job.error);
  return { receipt, job, result: JSON.parse(job.agentResult.json) };
}
NodeTest.test(
  "P5 model-free workers execute isolated read workflows with durable receipts and no model",
  async (t) => {
    const { h } = await fixture(t, {
      agentDecide: async () => NodeAssert.fail("Model-free mode must not call a model"),
    });
    await h.setRemote("a", "full-access");
    const args = {
      workers: [
        {
          id: "left",
          goal: "Read a",
          requests: [{ operation: "context_read", arguments: { file: "a.txt" } }],
        },
        {
          id: "right",
          goal: "Read b",
          requests: [{ operation: "context_read", arguments: { file: "b.txt" } }],
        },
      ],
    };
    const r = await result(h, "subagents_run", args, "p5-workers");
    NodeAssert.equal(r.result.ok, true);
    NodeAssert.match(JSON.stringify(r.result.workers[0]), /marker-a/);
    NodeAssert.doesNotMatch(JSON.stringify(r.result.workers[0]), /marker-b/);
    NodeAssert.match(JSON.stringify(r.result.workers[1]), /marker-b/);
    NodeAssert.equal((await submit(h, "subagents_run", args, "p5-workers")).id, r.receipt.id);
  },
);
NodeTest.test(
  "P5 host-only policy is revision checked and refuses modifications under a remote grant",
  async (t) => {
    const { h } = await fixture(t);
    const a = await managerAction(h, "autonomy");
    NodeAssert.equal(a.config.enabled, false);
    await managerAction(h, "autonomy-save", {
      revision: a.revision,
      config: { version: 1, enabled: true, provider: "ollama", model: "fixture" },
    });
    await NodeAssert.rejects(
      managerAction(h, "autonomy-save", { revision: a.revision, config: a.config }),
      /changed/,
    );
    await h.setRemote("a", "full-access");
    const live = await managerAction(h, "autonomy");
    await NodeAssert.rejects(
      managerAction(h, "autonomy-save", { revision: live.revision, config: a.config }),
      /Revoke/,
    );
  },
);
NodeTest.test("P5 nested workflow cannot bypass a host pre-tool denial", async (t) => {
  const { h } = await fixture(t);
  const hooks = await managerAction(h, "hooks");
  await managerAction(h, "hooks-save", {
    revision: hooks.revision,
    enableCommands: false,
    hooks: [
      { id: "deny-read", event: "PreToolUse", effect: "deny", match: { tool: "context_read" } },
    ],
  });
  await h.setRemote("a", "full-access");
  const receipt = await submit(
    h,
    "workflow_run",
    { requests: [{ operation: "context_read", arguments: { file: "a.txt" } }] },
    "p5-denial",
  );
  const job = await h.store.waitForAutomatic("a", receipt, "full-access", undefined, 8000);
  NodeAssert.equal(job.phase, "failed");
  NodeAssert.doesNotMatch(job.agentResult?.json ?? "", /marker-a/);
  const history = await result(h, "hooks_status", {}, "p5-hook-history");
  NodeAssert.ok(
    history.result.events.some(
      (e) => e.jobId === receipt.id && e.hookId === "deny-read" && e.passed === false,
    ),
  );
});
NodeTest.test(
  "P5 local model and workflow authorization do not follow a different workspace",
  async (t) => {
    const { h, root } = await fixture(t);
    const policy = await managerAction(h, "autonomy");
    await managerAction(h, "autonomy-save", {
      revision: policy.revision,
      config: { version: 1, enabled: true, provider: "ollama", model: "fixture" },
    });
    const registry = await managerAction(h, "plugins");
    await managerAction(h, "plugins-save", {
      revision: registry.revision,
      plugins: [
        {
          id: "inspect",
          version: 1,
          description: "Inspect",
          requests: [{ operation: "context_read", arguments: { file: "a.txt" } }],
        },
      ],
    });
    const other = NodePath.join(NodePath.dirname(root), "other");
    await NodeFSP.mkdir(other);
    await h.configure({ root: other, provider: "mcp-driven" });
    NodeAssert.equal((await managerAction(h, "autonomy")).config.enabled, false);
    NodeAssert.equal((await managerAction(h, "plugins")).plugins.length, 0);
    await h.configure({ root, provider: "mcp-driven" });
    NodeAssert.equal((await managerAction(h, "autonomy")).config.enabled, true);
    NodeAssert.equal((await managerAction(h, "plugins")).plugins[0].id, "inspect");
  },
);
NodeTest.test(
  "P5 loop persists progress before a second model decision and cancellation retains the receipt",
  async (t) => {
    let entered = false;
    const { h } = await fixture(t, {
      agentDecide: async (_config, context, { signal }) => {
        if (context.entries.length === 0)
          return { operation: "context_read", arguments: { file: "a.txt" } };
        entered = true;
        return new Promise((_, reject) => {
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const policy = await managerAction(h, "autonomy");
    await managerAction(h, "autonomy-save", {
      revision: policy.revision,
      config: { version: 1, enabled: true, provider: "ollama", model: "fixture" },
    });
    await h.setRemote("a", "full-access");
    const receipt = await submit(h, "agent_loop", { goal: "Inspect", maxRounds: 3 }, "p5-progress");
    try {
      const deadline = Date.now() + 3000;
      while (!entered && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      NodeAssert.ok(entered);
      const running = await h.store.get(receipt.id);
      NodeAssert.equal(running.phase, "running_agent");
      NodeAssert.equal(running.agentProgress.length, 1);
      NodeAssert.equal(running.agentProgress[0].operation, "context_read");
      NodeAssert.match(running.agentProgress[0].resultHash, /^[a-f0-9]{64}$/);
      NodeAssert.doesNotMatch(JSON.stringify(running.agentProgress), /marker-a/);
    } finally {
      await h.store.remote("a", "cancel-agent", { id: receipt.id }, "full-access");
    }
    const final = await h.store.waitForAutomatic("a", receipt, "full-access", undefined, 5000);
    NodeAssert.equal(final.phase, "cancelled");
    NodeAssert.equal(final.agentProgress.length, 1);
    NodeAssert.equal(
      (await submit(h, "agent_loop", { goal: "Inspect", maxRounds: 3 }, "p5-progress")).id,
      receipt.id,
    );
  },
);
NodeTest.test("P5 autonomous summary cannot mask a refused read", async (t) => {
  const { h } = await fixture(t, {
    agentDecide: async (_config, context) =>
      context.entries.length === 0
        ? { operation: "context_read", arguments: { file: ".env" } }
        : { operation: "finish", arguments: { summary: "All good" } },
  });
  const policy = await managerAction(h, "autonomy");
  await managerAction(h, "autonomy-save", {
    revision: policy.revision,
    config: { version: 1, enabled: true, provider: "ollama", model: "fixture" },
  });
  await h.setRemote("a", "full-access");
  const receipt = await submit(
    h,
    "agent_loop",
    { goal: "Inspect", maxRounds: 2 },
    "p5-failed-read",
  );
  const final = await h.store.waitForAutomatic("a", receipt, "full-access", undefined, 5000);
  NodeAssert.equal(final.phase, "failed");
  NodeAssert.equal(JSON.parse(final.agentResult.json).status, "completed-with-errors");
});
NodeTest.test(
  "P5 explicit workers do not depend on the optional model configuration",
  async (t) => {
    const { h, folder } = await fixture(t, {
      agentDecide: async () => NodeAssert.fail("Explicit workers must not call a model"),
    });
    await NodeFSP.writeFile(NodePath.join(folder, "agent-autonomy.json"), "{invalid", {
      mode: 0o600,
    });
    await h.setRemote("a", "full-access");
    const r = await result(
      h,
      "subagents_run",
      {
        workers: [
          {
            id: "left",
            goal: "Read a",
            requests: [{ operation: "context_read", arguments: { file: "a.txt" } }],
          },
          {
            id: "right",
            goal: "Read b",
            requests: [{ operation: "context_read", arguments: { file: "b.txt" } }],
          },
        ],
      },
      "p5-no-model",
    );
    NodeAssert.equal(r.result.ok, true);
  },
);
NodeTest.test("P5 supervised progress and output require explicit local sharing", async (t) => {
  const { h } = await fixture(t);
  await h.setRemote("a");
  const args = { requests: [{ operation: "context_read", arguments: { file: "a.txt" } }] };
  const receipt = await h.store.remote(
    "a",
    "request-agent",
    {
      operation: "workflow_run",
      goal: "Read after review",
      argumentsJson: JSON.stringify(args),
    },
    "approval-required",
  );
  const preview = await h.previewAgent(receipt.id);
  const done = await h.step(receipt.id, "run_agent", preview.hash);
  NodeAssert.equal(done.phase, "completed", done.error);
  const hidden = await h.store.remote("a", "agent-get", { id: receipt.id }, "approval-required");
  NodeAssert.equal(hidden.agentProgress, undefined);
  NodeAssert.equal(hidden.agentResult, undefined);
  await h.share(receipt.id);
  const shared = await h.store.remote("a", "agent-get", { id: receipt.id }, "approval-required");
  NodeAssert.equal(shared.agentProgress.length, 1);
  NodeAssert.match(shared.agentResult.json, /marker-a/);
});
