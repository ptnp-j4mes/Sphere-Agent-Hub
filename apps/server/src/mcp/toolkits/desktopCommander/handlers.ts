import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  DesktopCommanderToolkit,
  DesktopListResult,
  DesktopReadResult,
  DesktopActionResult,
  DesktopRecipesResult,
} from "./tools.ts";

const denied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Desktop Commander export access is disabled or not granted to this client.",
  });
const failed = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Desktop Commander export operation refused or failed.",
  });

/** Fail closed: the host must explicitly grant one OAuth client session
 * access to a curated export folder. The client cannot choose executables. */
export function desktopCommanderConfig(
  scope: McpInvocationContext.McpInvocationScope,
  env: NodeJS.ProcessEnv,
  isAbsolute: (value: string) => boolean,
) {
  const node = env.T3_AGENT_HUB_DC_NODE;
  const bridge = env.T3_AGENT_HUB_DC_BRIDGE;
  const root = env.T3_AGENT_HUB_DC_ROOT;
  const session = env.T3_AGENT_HUB_DC_CLIENT_SESSION;
  return env.T3_AGENT_HUB_DC_ENABLED === "1" &&
    scope.client !== undefined &&
    scope.thread === undefined &&
    scope.capabilities.has("orchestration") &&
    !!session &&
    scope.client.sessionId === session &&
    !!node &&
    isAbsolute(node) &&
    !!bridge &&
    isAbsolute(bridge) &&
    !!root &&
    isAbsolute(root)
    ? { node, bridge, root }
    : undefined;
}

const LocalGrant = Schema.Struct({
  enabled: Schema.Boolean,
  sessionId: Schema.String,
  root: Schema.String,
  state: Schema.String,
});
const decodeGrant = Schema.decodeUnknownEffect(Schema.fromJsonString(LocalGrant));
/** Read the local administrator's grant per request, so revocation needs no
 * restart. The packaged app supplies this trusted absolute config path. */
function loadLocalGrant(env: NodeJS.ProcessEnv) {
  return Effect.gen(function* () {
    if (!env.T3_AGENT_HUB_DC_CONFIG) return env;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const file = env.T3_AGENT_HUB_DC_CONFIG;
    if (!path.isAbsolute(file)) return yield* denied();
    const canonical = yield* fs.realPath(file).pipe(Effect.mapError(denied));
    const stat = yield* fs.stat(file).pipe(Effect.mapError(denied));
    if (
      canonical !== file ||
      stat.type !== "File" ||
      Number(stat.size) > 16 * 1024 ||
      (platform !== "win32" && (stat.mode & 0o077) !== 0)
    )
      return yield* denied();
    const grant = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(denied), Effect.flatMap(decodeGrant), Effect.mapError(denied));
    return {
      ...env,
      T3_AGENT_HUB_DC_ENABLED: grant.enabled ? "1" : "0",
      T3_AGENT_HUB_DC_CLIENT_SESSION: grant.sessionId,
      T3_AGENT_HUB_DC_ROOT: grant.root,
      T3_AGENT_HUB_DC_STATE: grant.state,
    };
  });
}
const encodePayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
function runBridge(
  operation: "list" | "read" | "recipes" | "status" | "request",
  relative: string,
  payload?: unknown,
) {
  return Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const path = yield* Path.Path;
    const env = yield* loadLocalGrant(process.env);
    const config = desktopCommanderConfig(scope, env, path.isAbsolute);
    if (!config) return yield* denied();
    if (relative.length > 512 || relative.includes("\0")) return yield* failed();
    const state = env.T3_AGENT_HUB_DC_STATE;
    if (operation !== "list" && operation !== "read" && (!state || !path.isAbsolute(state)))
      return yield* denied();
    if (operation === "request" && scope.client?.access === "read-only") return yield* denied();
    const body = payload === undefined ? undefined : encodePayload(payload);
    if (body !== undefined && new TextEncoder().encode(body).byteLength > 256 * 1024)
      return yield* failed();
    yield* Effect.logInfo("Desktop Commander export requested", {
      operation,
      client: scope.client?.label,
    });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const stdout = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(config.node, [config.bridge, operation, config.root, relative], {
          shell: false,
          extendEnv: false,
          stdin: body === undefined ? "ignore" : { stream: Stream.encodeText(Stream.make(body)) },
          env: {
            PATH: "/usr/bin:/bin",
            HOME: process.env.HOME ?? "",
            USERPROFILE: process.env.USERPROFILE ?? "",
            DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1",
            ...(process.env.ELECTRON_RUN_AS_NODE === "1" ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
            PUPPETEER_SKIP_DOWNLOAD: "true",
            T3_AGENT_HUB_DC_STATE: state ?? "",
            T3_AGENT_HUB_DC_CLIENT_SESSION: scope.client?.sessionId ?? "",
          },
        }),
      );
      const [out, , code] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: 4096 }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(code) !== 0 || out.truncated || out.invalidUtf8) return yield* failed();
      return out.text;
    }).pipe(Effect.scoped, Effect.timeout("22 seconds"), Effect.mapError(failed));
    return stdout;
  });
}
const isFailure = Schema.is(OrchestratorMcpFailure);
const actionResult = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopActionResult));
const recipesResult = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopRecipesResult));
const publicError = (error: unknown) => (isFailure(error) ? error : failed());
export const layer = McpToolAccess.toLayer(DesktopCommanderToolkit, {
  t3_desktop_list_files: McpToolAccess.reads((input) =>
    runBridge("list", input.path ?? ".").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopListResult))),
      Effect.mapError((error) => (isFailure(error) ? error : failed())),
    ),
  ),
  t3_desktop_list_recipes: McpToolAccess.reads(() =>
    runBridge("recipes", ".").pipe(Effect.flatMap(recipesResult), Effect.mapError(publicError)),
  ),
  t3_desktop_request_write: McpToolAccess.writes((input) =>
    runBridge("request", ".", { kind: "write_text", ...input }).pipe(
      Effect.flatMap(actionResult),
      Effect.mapError(publicError),
    ),
  ),
  t3_desktop_request_recipe: McpToolAccess.writes((input) =>
    runBridge("request", ".", { kind: "run_recipe", ...input }).pipe(
      Effect.flatMap(actionResult),
      Effect.mapError(publicError),
    ),
  ),
  t3_desktop_action_status: McpToolAccess.reads((input) =>
    runBridge("status", input.id).pipe(Effect.flatMap(actionResult), Effect.mapError(publicError)),
  ),
  t3_desktop_read_text: McpToolAccess.reads((input) =>
    runBridge("read", input.path).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopReadResult))),
      Effect.mapError((error) => (isFailure(error) ? error : failed())),
    ),
  ),
});
