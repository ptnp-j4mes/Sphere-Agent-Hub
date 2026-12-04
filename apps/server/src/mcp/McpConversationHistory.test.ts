import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as Access from "./McpToolAccess.ts";
import * as AccessTestkit from "./McpToolAccess.testkit.ts";
import * as Invocation from "./McpInvocationContext.ts";
import * as Registry from "./McpSessionRegistry.ts";

const Probe = Toolkit.make(
  Tool.make("t3_history_probe", {
    description: "Exercise MCP history recording",
    parameters: Schema.Struct({
      fail: Schema.optional(Schema.Boolean),
      secret: Schema.optional(Schema.String),
      goal: Schema.optional(Schema.String),
    }),
    success: Schema.Struct({ ok: Schema.Boolean, output: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);
const probe = McpHttpServer.toolkitRegistration(
  Probe,
  Access.toLayer(Probe, {
    t3_history_probe: Access.reads(({ fail }) =>
      fail
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Expected probe error",
            }),
          )
        : Effect.succeed({ ok: true, output: "secret fixture output" }),
    ),
  }),
);
type Result = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: ReadonlyArray<{ text?: string }>;
};
const decode = (text: string): Result => {
  const body = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? "");
  const rpc = JSON.parse(body) as { result?: Result; error?: unknown };
  if (!rpc.result) throw new Error("MCP RPC failed: " + JSON.stringify(rpc.error));
  return rpc.result;
};
it.effect(
  "records native and bridge metadata on authenticated HTTP calls, with scoped history and unchanged results",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-conversation-http-" });
        const folder = path.join(yield* fs.realPath(temp), "harness");
        const module = path.resolve(
          import.meta.dirname,
          "../../../../integrations/harness/store.mjs",
        );
        const env = { T3_HARNESS_MODULE: module, T3_HARNESS_STATE: folder };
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
        const clientScope = (
          sessionId: string,
          access: "full-access" | "read-only",
        ): Invocation.McpInvocationScope => ({
          environmentId: EnvironmentId.make("history-env"),
          requestNamespace: "client:" + sessionId,
          thread: undefined,
          client: { sessionId, access, label: "history-test" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        });
        const layers = Layer.mergeAll(probe, McpHttpServer.layerConversationToolkit).pipe(
          Layer.provideMerge(McpHttpServer.layerMcpTransport),
          Layer.provide(AccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(Registry.McpSessionRegistry)({ resolve: () => Effect.succeed(undefined) }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === "Bearer client.a"
                    ? clientScope("owner-a", "full-access")
                    : request.headers.authorization === "Bearer client.b"
                      ? clientScope("owner-b", "full-access")
                      : request.headers.authorization === "Bearer client.read"
                        ? clientScope("owner-read", "read-only")
                        : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(layers, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const http = yield* HttpClient.HttpClient;
        const connect = (token: string) =>
          Effect.gen(function* () {
            const base = {
              accept: "application/json, text/event-stream",
              authorization: "Bearer " + token,
            };
            const r = yield* http.post("/mcp", {
              headers: base,
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "history-test", version: "1" },
                  },
                }),
                "application/json",
              ),
            });
            expect(r.status).toBe(200);
            const headers = {
              ...base,
              "mcp-session-id": r.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            };
            return (
              name: string,
              args: Record<string, unknown> = {},
              meta?: Record<string, string>,
            ) =>
              Effect.gen(function* () {
                const response = yield* http.post("/mcp", {
                  headers,
                  body: HttpBody.text(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 2,
                      method: "tools/call",
                      params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
                    }),
                    "application/json",
                  ),
                });
                expect(response.status).toBe(200);
                return decode(yield* response.text);
              });
          });
        const a = yield* connect("client.a");
        const chat = { "openai/session": "fixture-chat" };
        const current = yield* a("t3_conversation_current", {}, chat);
        expect(current.structuredContent?.source).toBe("chatgpt");
        const id = current.structuredContent?.id;
        expect(typeof id).toBe("string");
        expect(
          (yield* a(
            "t3_history_probe",
            { secret: "fixture argument", goal: "safe fixture goal" },
            chat,
          )).structuredContent,
        ).toEqual({ ok: true, output: "secret fixture output" });
        expect((yield* a("t3_history_probe", { fail: true }, chat)).isError).toBe(true);
        expect(
          (yield* a(
            "t3_conversation_append",
            { text: "reviewed fixture", role: "assistant" },
            chat,
          )).isError,
        ).not.toBe(true);
        const reconnect = yield* connect("client.a");
        expect((yield* reconnect("t3_conversation_current", {}, chat)).structuredContent?.id).toBe(
          id,
        );
        const page = (yield* reconnect("t3_conversation_get", {}, chat)).structuredContent?.history;
        expect(page).toMatchObject({
          conversation: { id },
          events: [
            { tool: "t3_history_probe", status: "completed", text: null },
            { tool: "t3_history_probe", status: "failed", text: null },
            { kind: "assistant", text: "reviewed fixture", status: "completed" },
          ],
        });
        expect(JSON.stringify(page)).not.toContain("safe fixture goal");
        const historyModule = yield* Effect.promise(
          () => import(path.join(path.dirname(module), "conversation-history.mjs")),
        );
        const local = yield* Effect.sync(() => historyModule.historyGet(folder, undefined, id));
        expect(local.events[0].request).toMatchObject({ goal: "safe fixture goal" });
        expect(local.events[0].response).toMatchObject({ ok: true });
        expect(JSON.stringify(local)).not.toContain("fixture argument");
        expect(JSON.stringify(local)).not.toContain("secret fixture output");
        expect(JSON.stringify(page)).not.toContain("fixture argument");
        expect(JSON.stringify(page)).not.toContain("secret fixture output");
        const bridge = { "t3/conversation": "bridge-key" };
        const bc = yield* connect("client.b");
        yield* bc("t3_history_probe", {}, bridge);
        expect((yield* bc("t3_conversation_current", {}, bridge)).structuredContent?.source).toBe(
          "dc-bridge",
        );
        expect(
          (yield* bc("t3_conversation_get", { id }, bridge)).structuredContent?.history,
        ).toBeNull();
        expect(
          (yield* bc("t3_conversation_append", { id, text: "not mine" }, bridge)).isError,
        ).toBe(true);
        const read = yield* connect("client.read");
        expect((yield* read("t3_conversation_append", { text: "denied" }, chat)).isError).toBe(
          true,
        );
        expect(
          (yield* a("t3_conversation_search", { query: "reviewed" }, chat)).structuredContent,
        ).toMatchObject({ conversations: [{ id }] });
        expect(
          (yield* a("t3_conversation_archive", { id, archived: true }, chat)).structuredContent,
        ).toEqual({ updated: true });
        expect((yield* a("t3_conversation_list", {}, chat)).structuredContent).toEqual({
          conversations: [],
        });
        expect(
          (yield* a("t3_conversation_resume", { id }, chat)).structuredContent?.history,
        ).toMatchObject({ conversation: { id, archived: 1 } });
        expect(
          (yield* a("t3_conversation_archive", { id, archived: false }, chat)).structuredContent,
        ).toEqual({ updated: true });
        const nextChat = { "openai/session": "new-chat" };
        const next = yield* a("t3_conversation_current", {}, nextChat);
        expect(next.structuredContent?.id).not.toBe(id);
        expect((yield* a("t3_conversation_bind", { id }, nextChat)).structuredContent?.id).toBe(id);
        yield* a("t3_history_probe", {}, nextChat);
        expect(
          (yield* a("t3_conversation_summary", { id }, chat)).structuredContent?.history,
        ).toMatchObject({
          id,
          completed: 2,
          failed: 1,
          notes: [{ role: "assistant", text: "reviewed fixture" }],
        });
        expect(
          (yield* a("t3_conversation_export", { id, format: "markdown" }, chat)).structuredContent
            ?.data,
        ).toContain("reviewed fixture");
        expect((yield* bc("t3_conversation_bind", { id }, bridge)).isError).toBe(true);
        expect((yield* read("t3_conversation_bind", { id }, chat)).isError).toBe(true);
        expect((yield* a("t3_conversation_bind", {}, nextChat)).structuredContent?.id).toBe(
          next.structuredContent?.id,
        );
        expect(
          (yield* a("t3_conversation_create", { goal: "New task" }, nextChat)).structuredContent
            ?.id,
        ).toBe(next.structuredContent?.id);
        const fallback = yield* a("t3_conversation_current");
        expect(fallback.structuredContent?.source).toBe("mcp");
        expect((yield* a("t3_conversation_current")).structuredContent?.id).toBe(
          fallback.structuredContent?.id,
        );
        expect((yield* reconnect("t3_conversation_current")).structuredContent?.id).not.toBe(
          fallback.structuredContent?.id,
        );
        // A history failure must not block or retry an existing tool.
        yield* Effect.sync(() => {
          process.env.T3_HARNESS_STATE = path.join(
            folder,
            "conversation-history",
            "history.sqlite",
          );
        });
        expect((yield* a("t3_history_probe", {}, chat)).structuredContent).toEqual({
          ok: true,
          output: "secret fixture output",
        });
        yield* Effect.sync(() => {
          process.env.T3_HARNESS_STATE = folder;
        });
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);
