// @effect-diagnostics-next-line nodeBuiltinImport:off -- The external SDK/controller fixture verifies actual files from a plain Promise boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter, HttpServer } from "effect/http";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import { EXPECTED_HARNESS_TOOLS } from "./contract-fixture.ts";

type Result = {
  isError?: boolean;
  content?: unknown;
  structuredContent?: Record<string, unknown>;
};
type TestClient = {
  list(): Promise<ReadonlyArray<{ name: string; inputSchema: unknown; annotations?: unknown }>>;
  call(name: string, input: Record<string, unknown>): Promise<Result>;
  close(): Promise<void>;
};
type Controller = {
  store: { list(): Promise<Array<{ goal: string; phase: string; id: string }>> };
  status(): Promise<{ active: string | null; scheduler: { state: string } }>;
  setRemote(owner: string | null, access?: string): Promise<void>;
  close(): Promise<void>;
};
const scope = (owner: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("native-parity-p0"),
  requestNamespace: "client:" + owner,
  thread: undefined,
  client: { sessionId: owner, label: owner, access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

it.effect(
  "P0 native HTTP and DC Bridge use the same reviewed tools and real fixture execution",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-parity-p0-" });
      const base = yield* fs.realPath(temp);
      const root = path.join(base, "workspace");
      const state = path.join(base, "harness");
      yield* fs.makeDirectory(root, { mode: 0o700 });
      yield* fs.makeDirectory(state, { mode: 0o700 });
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
      const integrations = path.resolve(import.meta.dirname, "../../../../../../integrations");
      const env = {
        T3_HARNESS_MODULE: path.join(integrations, "harness/store.mjs"),
        T3_HARNESS_STATE: state,
      };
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
      const controller = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const mod: { createHarness(options: Record<string, unknown>): Promise<Controller> } =
            await import(
              NodeURL.pathToFileURL(path.join(integrations, "harness/controller.mjs")).href
            );
          return mod.createHarness({
            folder: state,
            runtimeDir: path.join(base, "sdk"),
            dcRuntimeDir: path.join(integrations, "desktop-commander"),
            authorizeFullAccess: async (owner: string) => owner === "native" || owner === "bridge",
            agentDecide: async (_config: unknown, context: { entries: unknown[] }) =>
              context.entries.length === 0
                ? { operation: "context_read", arguments: { file: "p5-fixture.txt" } }
                : { operation: "finish", arguments: { summary: "Fixture inspected" } },
          });
        }),
        (h) => Effect.promise(() => h.close()),
      );
      // Only the authorization boundary is substituted; the HTTP server,
      // bridge client, harness store, controller and local workers are real.
      yield* fs.writeFileString(path.join(root, "p5-fixture.txt"), "p5 fixture evidence");
      yield* Effect.promise(async () => {
        const {
          managerAction,
        }: {
          managerAction(
            controller: Controller,
            operation: string,
            params?: Record<string, unknown>,
          ): Promise<{ revision: string }>;
        } = await import(
          NodeURL.pathToFileURL(path.join(integrations, "harness/agent-manager.mjs")).href
        );
        const policy = await managerAction(controller, "autonomy");
        await managerAction(controller, "autonomy-save", {
          revision: policy.revision,
          config: { version: 1, enabled: true, provider: "ollama", model: "test-only" },
        });
        const plugins = await managerAction(controller, "plugins");
        await managerAction(controller, "plugins-save", {
          revision: plugins.revision,
          plugins: [
            {
              id: "p5-inspect",
              version: 1,
              description: "Fixture",
              requests: [{ operation: "context_read", arguments: { file: "p5-fixture.txt" } }],
            },
          ],
        });
      });
      const layer = McpHttpServer.layerHarnessToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerMcpTransport),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(NodeServices.layer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.succeed(undefined),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer p0.native"
                  ? scope("native")
                  : request.headers.authorization === "Bearer p0.bridge"
                    ? scope("bridge")
                    : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const address = (yield* HttpServer.HttpServer).address;
      if (!("port" in address)) throw Error("Expected TCP test server");
      const url = new URL("http://127.0.0.1:" + address.port + "/mcp");

      const logs: Array<Array<unknown>> = [];
      yield* Effect.promise(async () => {
        const log = (...values: Array<unknown>) => {
          logs.push(values);
        };
        // SDK 1.x declares sessionId as string | undefined on its concrete transport,
        // but as an exact optional string on Transport. Use the same SDK instance.
        const asTransport = (value: StreamableHTTPClientTransport): Transport => value as Transport;
        const native = new Client({ name: "native-parity-fixture", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: "Bearer p0.native" } },
        });
        const {
          BridgeClient,
        }: {
          BridgeClient: new (
            url: string,
            token: string,
          ) => TestClient & { connect(): Promise<unknown> };
        } = await import(
          NodeURL.pathToFileURL(path.join(integrations, "dc-bridge/client.mjs")).href
        );
        const bridge = new BridgeClient(url.href, "p0.bridge");
        const nativeRoute: TestClient = {
          list: async () => (await native.listTools()).tools,
          call: async (name, input) =>
            (await native.callTool({ name, arguments: input })) as Result,
          close: async () => {
            await transport.terminateSession();
            await native.close();
          },
        };
        try {
          await native.connect(asTransport(transport));
          await bridge.connect();
          const nativeTools = (await nativeRoute.list()).toSorted((a, b) =>
            a.name.localeCompare(b.name),
          );
          const bridgeTools = (await bridge.list()).toSorted((a, b) =>
            a.name.localeCompare(b.name),
          );
          expect(nativeTools.map((t) => t.name).sort()).toEqual([...EXPECTED_HARNESS_TOOLS]);
          expect(bridgeTools).toEqual(nativeTools);
          let previousJob: string | undefined;
          for (const [owner, client] of [
            ["native", nativeRoute],
            ["bridge", bridge],
          ] as const) {
            await controller.setRemote(owner, "full-access");
            if (previousJob) {
              const foreign = await client.call("t3_agent_get_result", { id: previousJob });
              expect(foreign.isError).toBe(true);
              expect(foreign.structuredContent).toBeUndefined();
              log("P0", owner, "foreign-job", JSON.stringify(foreign.content));
            }
            const first = owner + "-a.txt";
            const second = owner + "-b.txt";
            await NodeFSP.writeFile(path.join(root, first), "original");
            const timed = async (name: string, input: Record<string, unknown>) => {
              const start = performance.now();
              const result = await client.call(name, input);
              log("P0", owner, name, Math.round(performance.now() - start) + "ms");
              expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
              expect(result.structuredContent).toBeDefined();
              return result.structuredContent!;
            };
            expect(
              await timed("t3_dc_write_file", { path: second, content: "original" }),
            ).toMatchObject({ phase: "completed" });
            expect(await timed("t3_dc_read_file", { path: second })).toMatchObject({
              phase: "completed",
              dcResult: { text: expect.stringContaining("original") },
            });
            expect(
              await timed("t3_commander_edit_files", {
                goal: "P0 two fixture files",
                changes: [first, second].map((file) => ({
                  file,
                  edits: [{ oldText: "original", newText: "updated" }],
                })),
              }),
            ).toMatchObject({ phase: "completed", batchOutcome: { ok: true } });
            expect(await NodeFSP.readFile(path.join(root, first), "utf8")).toBe("updated");
            expect(await NodeFSP.readFile(path.join(root, second), "utf8")).toBe("updated");
            expect(
              await timed("t3_commander_start_process", {
                goal: "P0 finite command",
                program: "node",
                args: ["-e", "console.log('p0-ok')"],
              }),
            ).toMatchObject({
              phase: "completed",
              commandResult: { stdout: expect.stringContaining("p0-ok") },
            });
            const durableArgs = {
              goal: "P3 idempotent append " + owner,
              path: owner + "-once.txt",
              content: "once",
              mode: "append",
              clientRequestId: "p3-append",
              waitMs: 0,
            };
            const firstReceipt = await timed("t3_dc_write_file", durableArgs);
            expect(firstReceipt).toMatchObject({ phase: "queued", revision: 0 });
            expect(typeof firstReceipt.id).toBe("string");
            const again = await timed("t3_dc_write_file", durableArgs);
            expect(again.id).toBe(firstReceipt.id);
            const conflict = await client.call("t3_dc_write_file", {
              ...durableArgs,
              content: "different",
            });
            expect(conflict.isError).toBe(true);
            let once;
            for (let attempt = 0; attempt < 100; attempt++) {
              once = await timed("t3_dc_get_result", { id: firstReceipt.id });
              if (once.phase === "completed") break;
              // @effect-diagnostics-next-line globalTimers:off -- Real controller fixture.
              await new Promise<void>((resolve) => setTimeout(resolve, 50));
            }
            expect(once).toMatchObject({ phase: "completed" });
            expect(await NodeFSP.readFile(path.join(root, owner + "-once.txt"), "utf8")).toBe(
              "once",
            );
            const read = await timed("t3_context_read", {
              file: first,
              clientRequestId: "p5-read",
            });
            expect(JSON.parse(String((read.agentResult as { json: string }).json))).toMatchObject({
              text: "updated",
            });
            const compact = await timed("t3_context_compact", {
              goal: "Preserve evidence",
              entries: [{ role: "tool", text: "fixture" }],
              budgetBytes: 4096,
            });
            expect(compact.phase).toBe("completed");
            const requests = [{ operation: "context_read", arguments: { file: first } }];
            const workflow = await timed("t3_workflow_run", { requests });
            expect(
              JSON.parse(String((workflow.agentResult as { json: string }).json)),
            ).toMatchObject({ ok: true });
            const workers = await timed("t3_subagents_run", {
              workers: [
                { id: "a", goal: "Inspect first", requests },
                {
                  id: "b",
                  goal: "Inspect second",
                  requests: [{ operation: "context_read", arguments: { file: second } }],
                },
              ],
              clientRequestId: "p5-workers",
            });
            expect(
              JSON.parse(String((workers.agentResult as { json: string }).json)),
            ).toMatchObject({
              ok: true,
              workers: [
                { id: "a", ok: true },
                { id: "b", ok: true },
              ],
            });
            const plugins = await timed("t3_plugins_list", {});
            expect(
              JSON.parse(String((plugins.agentResult as { json: string }).json)).builtins,
            ).toHaveLength(8);
            const loop = await timed("t3_agent_loop", {
              goal: "Inspect fixture",
              maxRounds: 2,
              clientRequestId: "p5-loop",
            });
            expect(JSON.parse(String((loop.agentResult as { json: string }).json))).toMatchObject({
              ok: true,
              status: "completed",
              summarySource: "local-model-unverified",
              trace: [{ operation: "context_read", ok: true }],
            });
            expect(loop.agentProgress).toMatchObject([
              { round: 1, operation: "context_read", ok: true },
              { round: 2, operation: "finish", ok: true },
            ]);
            const plugin = await timed("t3_plugin_run", { id: "p5-inspect" });
            expect(JSON.parse(String((plugin.agentResult as { json: string }).json))).toMatchObject(
              { ok: true },
            );
            const invalid = await client.call("t3_workflow_run", {
              requests: [{ operation: "context_read", arguments: { unexpected: true } }],
            });
            expect(invalid.isError).toBe(true);
            const task = await timed("t3_task_create", {
              title: "P0",
              goal: "Track fixture",
              steps: ["Inspect"],
            });
            expect(task).toMatchObject({ phase: "completed", agentResult: { isError: false } });
            expect(typeof task.id).toBe("string");
            const jobId = String(task.id);
            expect(await timed("t3_agent_get_result", { id: jobId })).toMatchObject({
              id: jobId,
              phase: "completed",
            });
            const cancelled = await client.call("t3_agent_cancel", { id: jobId });
            expect(cancelled.isError).toBe(true); // a completed job cannot be cancelled
            const missing = await client.call("t3_agent_get_result", {
              id: "00000000-0000-4000-8000-000000000000",
            });
            expect(missing.isError).toBe(true);
            expect(missing.structuredContent).toBeUndefined();
            expect(JSON.stringify(missing.content)).toContain("task_not_found");
            log("P0", owner, "missing-job", JSON.stringify(missing.content));
            // A new transport session with the same authorized OAuth owner can
            // still read the old job. It must not queue or replay any operation.
            if (owner === "native") {
              const reopened = new Client({ name: "p0-reconnect", version: "1.0.0" });
              const retransport = new StreamableHTTPClientTransport(url, {
                requestInit: { headers: { authorization: "Bearer p0.native" } },
              });
              try {
                await reopened.connect(asTransport(retransport));
                const result = await reopened.callTool({
                  name: "t3_agent_get_result",
                  arguments: { id: jobId },
                });
                expect(result.structuredContent).toMatchObject({ id: jobId, phase: "completed" });
              } finally {
                await retransport.terminateSession().catch(() => {});
                await reopened.close();
              }
            } else {
              const reopened = new BridgeClient(url.href, "p0.bridge");
              try {
                await reopened.connect();
                expect(
                  (await reopened.call("t3_agent_get_result", { id: jobId })).structuredContent,
                ).toMatchObject({ id: jobId, phase: "completed" });
              } finally {
                await reopened.close();
              }
            }
            // Use only the disposable fixture's finite command, and cancel by
            // the owned job ID while its original HTTP request is pending.
            const goal = "P0 cancel " + owner;
            const pending = client.call("t3_commander_start_process", {
              goal,
              program: "node",
              args: ["-e", "setInterval(()=>{},1000)"],
              timeoutMs: 20000,
            });
            void pending.catch(() => {});
            try {
              let runningId: string | undefined;
              for (let attempt = 0; attempt < 70 && !runningId; attempt++) {
                // Observe the fixture's journal without contending for its
                // admission lock while the start request is creating the job.
                const jobs = await controller.store.list();
                runningId = jobs.find((j) => j.goal === goal && j.phase === "running_command")?.id;
                if (!runningId) {
                  // @effect-diagnostics-next-line globalTimers:off -- Poll the external controller on real time, not the Effect test clock.
                  await new Promise<void>((resolve) => setTimeout(resolve, 50));
                }
              }
              if (!runningId) log("P0 pending start", JSON.stringify(await pending));
              expect(runningId).toBeDefined();
              const status = await client.call("t3_commander_read_process_output", {
                id: runningId,
              });
              expect(status.structuredContent).toMatchObject({
                id: runningId,
                phase: "running_command",
              });
              const requested = await client.call("t3_commander_terminate_process", {
                id: runningId,
              });
              expect(requested.isError).not.toBe(true);
              expect(requested.structuredContent).toMatchObject({ cancelRequested: true });
              const stopped = await pending;
              expect(stopped.structuredContent).toMatchObject({
                id: runningId,
                phase: "cancelled",
                commandResult: { status: "cancelled" },
              });
              log("P0", owner, "owned cancellation confirmed");
            } finally {
              await pending.catch(() => {});
            }
            // The terminal receipt is durable before the controller finishes
            // its local history observation and releases the stage.
            const idleDeadline = performance.now() + 10000;
            let runtime = await controller.status();
            while (
              (runtime.active !== null || runtime.scheduler.state === "changing") &&
              performance.now() < idleDeadline
            ) {
              // @effect-diagnostics-next-line globalTimers:off -- Poll the external controller on real time.
              await new Promise<void>((resolve) => setTimeout(resolve, 50));
              runtime = await controller.status();
            }
            expect(runtime.active).toBeNull();
            expect(runtime.scheduler.state).not.toBe("changing");
            await controller.setRemote(owner, "full-access");
            const historical = await client.call("t3_agent_get_result", {
              id: jobId,
              includeHistorical: true,
            });
            expect(historical.structuredContent).toMatchObject({
              id: jobId,
              phase: "completed",
              historical: true,
              goal: "Historical job",
            });
            expect(historical.structuredContent?.agentResult).toBeUndefined();
            previousJob = jobId;
            await controller.setRemote(null);
            const stale = await client.call("t3_agent_get_result", { id: jobId });
            expect(stale.isError).toBe(true);
            log("P0", owner, "stale-grant", JSON.stringify(stale.content));
          }
          const { runP7 }: { runP7(options: Record<string, unknown>): Promise<void> } =
            await import(
              NodeURL.pathToFileURL(path.join(import.meta.dirname, "p7-chaos.fixture.mjs")).href
            );
          await runP7({
            base,
            root,
            controller,
            backendPort: address.port,
            nativeRoute,
            bridge,
            stress: process.env.T3_P7_STRESS === "1",
            benchmark: process.env.T3_P7_STRESS === "1" || process.env.T3_P7_BENCH === "1",
          });
        } finally {
          await Promise.allSettled([nativeRoute.close(), bridge.close()]);
        }
      });
      for (const values of logs) yield* Effect.logInfo(...values);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  240_000,
);
