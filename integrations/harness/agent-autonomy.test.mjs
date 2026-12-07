import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { compactContext } from "./agent-compaction.mjs";
import { createPluginRegistry, validatePlugins } from "./agent-plugins.mjs";
import { normalize, prepareAgentRequest, runAgentOperation } from "./agent-runtime.mjs";
import { runLoop, localDecision } from "./agent-autonomy.mjs";
import { createHarness } from "./controller.mjs";
import { managerAction } from "./agent-manager.mjs";

NodeTest.test("compaction obeys byte budget, retains recent evidence and original hashes", () => {
  const input = {
    goal: "Inspect",
    budgetBytes: 2048,
    entries: Array.from({ length: 12 }, (_, i) => ({
      role: "tool",
      id: String(i),
      text: "evidence " + i + " " + "x".repeat(1200),
    })),
  };
  const a = compactContext(input);
  NodeAssert.deepEqual(a, compactContext(input));
  NodeAssert.ok(Buffer.byteLength(JSON.stringify(a)) <= 2048);
  NodeAssert.equal(a.entries.at(-1).id, "11");
  NodeAssert.ok(a.compacted && a.omitted && a.omittedSha256);
  NodeAssert.throws(() => compactContext({ ...input, budgetBytes: 1 }));
});
NodeTest.test("plugin registry rejects duplicate operations and executable manifests", () => {
  const registry = createPluginRegistry();
  registry.register({ id: "a", version: 1, operations: ["inspect"] }, { inspect: () => 42 });
  NodeAssert.equal(registry.run("inspect", {}), 42);
  NodeAssert.throws(() =>
    registry.register({ id: "b", version: 1, operations: ["inspect"] }, { inspect: () => 0 }),
  );
  NodeAssert.throws(() =>
    validatePlugins(
      {
        version: 1,
        plugins: [
          {
            id: "bad",
            version: 1,
            description: "Bad",
            requests: [{ operation: "checkpoint_restore" }],
          },
        ],
      },
      normalize,
    ),
  );
  NodeAssert.throws(() =>
    validatePlugins(
      {
        version: 1,
        plugins: [
          {
            id: "bad",
            version: 1,
            description: "Bad",
            requests: [{ operation: "context_collect" }],
            script: "evil",
          },
        ],
      },
      normalize,
    ),
  );
});
NodeTest.test(
  "bounded local loop compacts and traces, rejects write tools, stops on cancellation",
  async () => {
    const config = { enabled: true, provider: "ollama", model: "fixture" };
    let i = 0;
    const svc = {
      config,
      normalize,
      guard: async () => {},
      run: async () => ({ text: "x".repeat(6000) }),
      decide: async () =>
        ++i < 3
          ? { operation: "context_read", arguments: { file: "a.txt" } }
          : { operation: "finish", arguments: { summary: "Done" } },
    };
    const result = await runLoop({ goal: "Inspect", maxRounds: 3, budgetBytes: 4096 }, svc);
    NodeAssert.equal(result.status, "completed");
    NodeAssert.equal(result.trace.length, 2);
    NodeAssert.ok(result.compaction);
    const denied = { ...svc, decide: async () => ({ operation: "shell", arguments: {} }) };
    await NodeAssert.rejects(runLoop({ goal: "Inspect" }, denied), /not permitted/);
    const exhausted = await runLoop(
      { goal: "Inspect", maxRounds: 1 },
      { ...svc, decide: async () => ({ operation: "context_read", arguments: { file: "a.txt" } }) },
    );
    NodeAssert.equal(exhausted.status, "budget-exhausted");
    NodeAssert.equal(exhausted.ok, false);
    const abort = new AbortController();
    abort.abort();
    await NodeAssert.rejects(runLoop({ goal: "Inspect" }, { ...svc, signal: abort.signal }));
  },
);
NodeTest.test("local model adapter uses fixed endpoint and structured tool calling", async () => {
  const result = await localDecision(
    { enabled: true, provider: "ollama", model: "fixture" },
    { goal: "test" },
    {
      fetcher: async (url, opts) => {
        NodeAssert.equal(url, "http://127.0.0.1:11434/v1/chat/completions");
        NodeAssert.equal(opts.redirect, "error");
        NodeAssert.equal(JSON.parse(opts.body).tools.length, 5);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [{ function: { name: "finish", arguments: '{"summary":"ok"}' } }],
                },
              },
            ],
          }),
        );
      },
    },
  );
  NodeAssert.equal(result.operation, "finish");
});
NodeTest.test(
  "supervised controller integration: model-free workers, local plugin and optional autonomous model",
  async (t) => {
    const tmp = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-autonomy-")),
    );
    const root = NodePath.join(tmp, "root"),
      folder = NodePath.join(tmp, "state");
    await NodeFSP.mkdir(root);
    await NodeFSP.writeFile(NodePath.join(root, "a.txt"), "marker");
    let decisions = 0;
    const h = await createHarness({
      folder,
      runtimeDir: tmp,
      agentDecide: async () =>
        ++decisions === 1
          ? { operation: "context_read", arguments: { file: "a.txt" } }
          : { operation: "finish", arguments: { summary: "marker observed" } },
    });
    t.after(async () => {
      await h.close();
      await NodeFSP.rm(tmp, { recursive: true, force: true });
    });
    await h.configure({ root, provider: "mcp-driven" });
    const cfg = await managerAction(h, "autonomy");
    NodeAssert.equal(cfg.config.enabled, false);
    await managerAction(h, "autonomy-save", {
      revision: cfg.revision,
      config: { version: 1, enabled: true, provider: "ollama", model: "fixture" },
    });
    const plugins = await managerAction(h, "plugins");
    await managerAction(h, "plugins-save", {
      revision: plugins.revision,
      plugins: [
        {
          id: "inspect",
          version: 1,
          description: "Inspect",
          requests: [{ operation: "context_read", arguments: { file: "a.txt" } }],
        },
      ],
    });
    await h.setRemote("a");
    await NodeAssert.rejects(
      managerAction(h, "autonomy-save", { revision: cfg.revision, config: cfg.config }),
    );
    async function call(op, args) {
      const job = await h.store.remote(
        "a",
        "request-agent",
        { operation: op, argumentsJson: JSON.stringify(args), goal: "test" },
        "approval-required",
      );
      const preview = await h.previewAgent(job.id);
      const done = await h.step(job.id, "run_agent", preview.hash);
      NodeAssert.equal(done.phase, "completed", done.error);
      return JSON.parse(done.agentResult.json);
    }
    const workers = await call("subagents_run", {
      workers: [
        {
          id: "a",
          goal: "Read",
          requests: [{ operation: "context_read", arguments: { file: "a.txt" } }],
        },
        {
          id: "b",
          goal: "Search",
          requests: [{ operation: "context_search", arguments: { query: "marker" } }],
        },
      ],
    });
    NodeAssert.equal(workers.workers.length, 2);
    NodeAssert.ok(workers.ok);
    NodeAssert.equal(decisions, 0);
    const result = await call("agent_loop", { goal: "Inspect", maxRounds: 3 });
    NodeAssert.equal(result.summary, "marker observed");
    NodeAssert.equal(result.trace.length, 1);
    NodeAssert.ok((await call("plugin_run", { id: "inspect" })).ok);
    NodeAssert.equal((await call("plugins_list", {})).local[0].id, "inspect");
  },
);
