import { harnessInputs } from "./contract-fixture.ts";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("native-dc-integration"),
  requestNamespace: "client:dc-integration",
  thread: undefined,
  client: { sessionId: "dc-integration", label: "DC fixture", access: "approval-required" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "dc-integration", version: "1.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "dc-integration", version: "1.0" },
  },
  getClient: Effect.die("unused"),
});

it.effect("native DC MCP aliases queue owned requests without remote execution or disclosure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-dc-mcp-" });
    const base = yield* fs.realPath(temp);
    const root = path.join(base, "workspace");
    const state = path.join(base, "harness");
    yield* fs.makeDirectory(root, { mode: 0o700 });
    yield* fs.makeDirectory(state, { mode: 0o700 });
    yield* fs.writeFileString(path.join(root, "note.txt"), "original");
    yield* fs.writeFileString(
      path.join(state, "config.json"),
      JSON.stringify({
        root,
        provider: "mcp-driven",
        model: "chatgpt-mcp",
        profile: "fixture",
        remoteSession: "dc-integration",
      }),
      { mode: 0o600 },
    );
    const modulePath = path.resolve(
      import.meta.dirname,
      "../../../../../../integrations/harness/store.mjs",
    );
    const env = { T3_HARNESS_MODULE: modulePath, T3_HARNESS_STATE: state };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    yield* Effect.acquireRelease(
      Effect.sync(() => Object.assign(process.env, env)),
      () =>
        Effect.sync(() => {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }),
    );
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>, invocation = scope) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const other = { ...scope, client: { ...scope.client!, sessionId: "other-client" } };
    const readOnly: McpInvocationContext.McpInvocationScope = {
      ...scope,
      client: { ...scope.client!, access: "read-only" },
    };
    // Exercise the actual registered handler of every published Harness tool
    // with schema-valid inputs but a different OAuth owner. No job may be
    // admitted, nor may any scoped result be disclosed.
    for (const { name, input } of harnessInputs()) {
      const result = yield* call(name, input, other);
      expect(result.isError, name + " must reject a foreign OAuth owner").toBe(true);
      expect(result.structuredContent, name + " must not disclose data").toBeUndefined();
    }
    const externalServers = yield* call("t3_mcp_list_servers", {});
    expect(externalServers.structuredContent).toMatchObject({
      servers: [
        { name: "firecrawl", transport: "http" },
        { name: "context7", transport: "http" },
        { name: "sequential-thinking", transport: "stdio" },
        { name: "memory", transport: "stdio" },
      ],
    });
    expect((yield* call("t3_mcp_discover", { server: "firecrawl" }, other)).isError).toBe(true);
    expect((yield* call("t3_mcp_discover", { server: "firecrawl" }, readOnly)).isError).toBe(true);
    expect(
      (yield* call("t3_mcp_call", {
        server: "firecrawl",
        tool: "firecrawl_parse",
        argumentsJson: "{}",
      })).isError,
    ).toBe(true);
    const external = yield* call("t3_mcp_discover", { server: "firecrawl" });
    expect(external.isError, JSON.stringify(external.content)).not.toBe(true);
    expect(external.structuredContent).toMatchObject({
      kind: "external",
      externalServer: "firecrawl",
      externalOperation: "discover",
      phase: "queued",
    });
    const externalId = (external.structuredContent as { id: string }).id;
    const externalStatus = yield* call("t3_mcp_get_result", { id: externalId });
    expect(externalStatus.structuredContent).not.toHaveProperty("externalResult");
    expect((yield* call("t3_mcp_get_result", { id: externalId }, other)).isError).toBe(true);
    expect((yield* call("t3_mcp_cancel", { id: externalId }, other)).isError).toBe(true);
    expect((yield* call("t3_mcp_cancel", { id: externalId }, readOnly)).isError).toBe(true);
    const cancelledExternalId = yield* call("t3_mcp_cancel", { id: externalId });
    expect(cancelledExternalId.isError).not.toBe(true);
    expect(cancelledExternalId.structuredContent).toMatchObject({
      id: externalId,
      phase: "cancelled",
      recoveryState: "cancelled_before_start",
    });
    const externalCall = yield* call("t3_mcp_call", {
      server: "firecrawl",
      tool: "firecrawl_scrape",
      argumentsJson: JSON.stringify({ url: "https://example.com" }),
    });
    expect(externalCall.isError, JSON.stringify(externalCall.content)).not.toBe(true);
    expect(externalCall.structuredContent).toMatchObject({
      kind: "external",
      externalTool: "firecrawl_scrape",
      phase: "queued",
    });
    expect(externalCall.structuredContent).not.toHaveProperty("externalRequest");

    expect((yield* call("t3_skills_list", {}, other)).isError).toBe(true);
    expect((yield* call("t3_context_collect", {}, readOnly)).isError).toBe(true);
    expect((yield* call("t3_context_parallel", { requestsJson: "not-json" })).isError).toBe(true);
    const agent = yield* call("t3_context_search", { query: "original" });
    expect(agent.isError, JSON.stringify(agent.content)).not.toBe(true);
    expect(agent.structuredContent).toMatchObject({
      kind: "agent",
      agentOperation: "context_search",
      phase: "queued",
    });
    const agentId = (agent.structuredContent as { id: string }).id;
    expect(
      (yield* call("t3_agent_get_result", { id: agentId })).structuredContent,
    ).not.toHaveProperty("agentResult");
    expect((yield* call("t3_agent_get_result", { id: agentId }, other)).isError).toBe(true);
    expect((yield* call("t3_agent_cancel", { id: agentId }, other)).isError).toBe(true);
    expect((yield* call("t3_agent_cancel", { id: agentId }, readOnly)).isError).toBe(true);
    const cancelledAgentId = yield* call("t3_agent_cancel", { id: agentId });
    expect(cancelledAgentId.isError).not.toBe(true);
    expect(cancelledAgentId.structuredContent).toMatchObject({
      id: agentId,
      phase: "cancelled",
      recoveryState: "cancelled_before_start",
    });
    expect((yield* call("t3_dc_read_file", { path: "note.txt" }, other)).isError).toBe(true);
    expect(
      (yield* call("t3_dc_write_file", { path: "note.txt", content: "changed" }, readOnly)).isError,
    ).toBe(true);
    expect((yield* call("t3_dc_read_file", { path: "../note.txt" })).isError).toBe(true);
    const queued = yield* call("t3_dc_write_file", {
      path: "note.txt",
      content: "changed",
      mode: "rewrite",
    });
    expect(queued.isError).not.toBe(true);
    expect(queued.structuredContent).toMatchObject({
      kind: "dc",
      dcTool: "write_file",
      phase: "queued",
    });
    const id = (queued.structuredContent as { id: string }).id;
    expect(yield* fs.readFileString(path.join(root, "note.txt"))).toBe("original");
    const status = yield* call("t3_dc_get_result", { id });
    expect(status.structuredContent).toMatchObject({ id, phase: "queued" });
    expect(status.structuredContent).not.toHaveProperty("dcResult");
    expect(status.structuredContent).not.toHaveProperty("dcRequest");
    expect((yield* call("t3_dc_get_result", { id }, other)).isError).toBe(true);
    expect((yield* call("t3_dc_get_config", {})).structuredContent).toMatchObject({
      version: "0.3.5",
      telemetryEnabled: false,
      hostProcessScope: "owned-worker",
    });
    expect((yield* call("t3_dc_get_usage_stats", {})).structuredContent).toMatchObject({
      totalRequests: 1,
      queued: 1,
      sharedResults: 0,
    });
    expect(
      (yield* call("t3_dc_get_recent_tool_calls", { toolName: "write_file" })).structuredContent,
    ).toMatchObject({ calls: [{ id, tool: "write_file", phase: "queued", resultShared: false }] });
    expect((yield* call("t3_dc_list_requests", {})).structuredContent).toMatchObject({
      jobs: [{ id, kind: "dc" }],
    });
    yield* fs.writeFileString(
      path.join(state, "config.json"),
      JSON.stringify({
        root,
        provider: "mcp-driven",
        model: "chatgpt-mcp",
        profile: "fixture",
        remoteSession: null,
      }),
      { mode: 0o600 },
    );
    expect((yield* call("t3_dc_get_result", { id })).isError).toBe(true);

    // Real local controller and real native DC worker. Only this fixture
    // supplies the trusted local session authorization callback.
    const fullScope: McpInvocationContext.McpInvocationScope = {
      ...scope,
      client: { ...scope.client!, access: "full-access" },
    };
    const harnessDir = path.dirname(modulePath);
    const controllerModule = path.join(harnessDir, "controller.mjs");
    const runtime = path.resolve(harnessDir, "../desktop-commander");
    const controller = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const mod: {
          createHarness(input: {
            folder: string;
            runtimeDir: string;
            dcRuntimeDir: string;
            authorizeFullAccess: (id: string) => Promise<boolean>;
          }): Promise<{
            setRemote(id: string | null, mode?: string): Promise<void>;
            close(): Promise<void>;
          }>;
        } = await import(NodeURL.pathToFileURL(controllerModule).href);
        return mod.createHarness({
          folder: state,
          runtimeDir: path.join(base, "sdk"),
          dcRuntimeDir: runtime,
          authorizeFullAccess: async (id) => id === "dc-integration",
        });
      }),
      (h) => Effect.promise(() => h.close()),
    );
    yield* Effect.promise(() => controller.setRemote("dc-integration", "full-access"));
    const fullConfig = yield* call("t3_dc_get_config", {}, fullScope);
    expect(fullConfig.structuredContent).toMatchObject({
      accessMode: "full-access",
      localApproval: false,
      outputReview: false,
    });
    expect((yield* call("t3_dc_write_file", { path: "denied.txt", content: "no" })).isError).toBe(
      true,
    );
    const result = yield* call(
      "t3_dc_write_file",
      { path: "automatic.txt", content: "no approval clicks" },
      fullScope,
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      kind: "dc",
      accessMode: "full-access",
      phase: "completed",
      dcResult: { isError: false },
    });
    expect(yield* fs.readFileString(path.join(root, "automatic.txt"))).toBe("no approval clicks");
    const read = yield* call("t3_dc_read_file", { path: "automatic.txt" }, fullScope);
    expect(read.structuredContent).toMatchObject({
      phase: "completed",
      dcResult: { text: expect.stringContaining("no approval clicks") },
    });
    const changes = {
      goal: "Edit two related files",
      changes: [
        { file: "note.txt", edits: [{ oldText: "original", newText: "updated" }] },
        {
          file: "automatic.txt",
          edits: [{ oldText: "no approval clicks", newText: "batch edit" }],
        },
      ],
    };
    expect((yield* call("t3_commander_edit_files", changes, readOnly)).isError).toBe(true);
    expect((yield* call("t3_commander_edit_files", changes, other)).isError).toBe(true);
    const batch = yield* call("t3_commander_edit_files", changes, fullScope);
    expect(batch.isError, JSON.stringify(batch.content)).not.toBe(true);
    expect(batch.structuredContent).toMatchObject({
      kind: "batch",
      phase: "completed",
      accessMode: "full-access",
      gate: { passed: true },
      batchOutcome: { ok: true, applied: ["note.txt", "automatic.txt"] },
      checkpointId: expect.any(String),
    });
    expect(batch.structuredContent).not.toHaveProperty("originals");
    expect(batch.structuredContent).not.toHaveProperty("proposals");
    expect(yield* fs.readFileString(path.join(root, "note.txt"))).toBe("updated");
    expect(yield* fs.readFileString(path.join(root, "automatic.txt"))).toBe("batch edit");
    const context = yield* call("t3_context_search", { query: "batch edit" }, fullScope);
    expect(context.isError, JSON.stringify(context.content)).not.toBe(true);
    expect(context.structuredContent).toMatchObject({
      kind: "agent",
      phase: "completed",
      agentResult: { isError: false, json: expect.stringContaining("automatic.txt") },
    });
    const parallel = yield* call(
      "t3_context_parallel",
      {
        requestsJson: JSON.stringify([
          { operation: "context_search", arguments: { query: "batch edit" } },
          { operation: "context_collect", arguments: {} },
        ]),
      },
      fullScope,
    );
    expect(parallel.isError, JSON.stringify(parallel.content)).not.toBe(true);
    expect(parallel.structuredContent).toMatchObject({
      phase: "completed",
      agentResult: { isError: false, json: expect.stringContaining("automatic.txt") },
    });
    const task = yield* call(
      "t3_task_create",
      { title: "Fixture", goal: "Track work", steps: ["Inspect"] },
      fullScope,
    );
    expect(task.structuredContent).toMatchObject({
      kind: "agent",
      agentOperation: "task_create",
      phase: "completed",
      agentResult: { isError: false, json: expect.stringContaining("Track work") },
    });
    const hooks = yield* call("t3_hooks_status", {}, fullScope);
    expect(hooks.structuredContent).toMatchObject({
      phase: "completed",
      agentResult: { json: expect.stringContaining("SessionStart") },
    });
    yield* Effect.promise(() => controller.setRemote(null));
    expect((yield* call("t3_dc_get_config", {}, fullScope)).isError).toBe(true);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHarnessToolkit.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
