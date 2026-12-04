import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("hub-integration"),
  requestNamespace: "client:hub-test",
  thread: undefined,
  client: { sessionId: "hub-test", label: "Test client", access: "approval-required" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "hub-test", version: "1.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "hub-test", version: "1.0" },
  },
  getClient: Effect.die("unused"),
});

it.effect(
  "registered MCP tools enforce the grant, read a real sidecar, and queue but never apply a write",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-mcp-" });
      const base = yield* fs.realPath(temp);
      const root = path.join(base, "export");
      const state = path.join(base, "state");
      const grant = path.join(base, "config.json");
      yield* fs.makeDirectory(root, { mode: 0o700 });
      yield* fs.makeDirectory(state, { mode: 0o700 });
      yield* fs.writeFileString(path.join(root, ".t3-agent-hub-export"), "t3-agent-hub-export-v1");
      yield* fs.writeFileString(path.join(root, "note.txt"), "original");
      const configText = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        enabled: true,
        sessionId: "hub-test",
        root,
        state,
      });
      yield* fs.writeFileString(grant, configText, { mode: 0o600 });
      const bridge = path.resolve(
        import.meta.dirname,
        "../../../../../../integrations/desktop-commander/bridge.mjs",
      );
      const env = {
        T3_AGENT_HUB_DC_NODE: process.execPath,
        T3_AGENT_HUB_DC_BRIDGE: bridge,
        T3_AGENT_HUB_DC_CONFIG: grant,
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
      const server = yield* McpServer.McpServer;
      const call = (name: string, args: Record<string, unknown>, invocation = scope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const denied = yield* call(
        "t3_desktop_read_text",
        { path: "note.txt" },
        { ...scope, client: { ...scope.client!, sessionId: "different" } },
      );
      expect(denied.isError).toBe(true);
      const read = yield* call("t3_desktop_read_text", { path: "note.txt" });
      expect(read.isError).not.toBe(true);
      expect(read.structuredContent).toMatchObject({ content: "original", bytes: 8 });
      const hash = (read.structuredContent as { sha256: string }).sha256;
      const args = { path: "note.txt", expectedSha256: hash, content: "new text" };
      const readonly = yield* call("t3_desktop_request_write", args, {
        ...scope,
        client: { ...scope.client!, access: "read-only" },
      });
      expect(readonly.isError).toBe(true);
      const request = yield* call("t3_desktop_request_write", args);
      expect(request.isError).not.toBe(true);
      expect(request.structuredContent).toMatchObject({ status: "pending", kind: "write_text" });
      expect(yield* fs.readFileString(path.join(root, "note.txt"))).toBe("original");
      const id = (request.structuredContent as { id: string }).id;
      const status = yield* call("t3_desktop_action_status", { id });
      expect(status.structuredContent).toMatchObject({ id, status: "pending" });
      yield* fs.writeFileString(grant, configText.replace('"enabled":true', '"enabled":false'));
      expect((yield* call("t3_desktop_list_files", {})).isError).toBe(true);
    }).pipe(
      Effect.provideService(HostProcess.Platform, HostProcess.Platform.defaultValue()),
      Effect.provide(
        McpHttpServer.layerDesktopCommanderToolkit.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
