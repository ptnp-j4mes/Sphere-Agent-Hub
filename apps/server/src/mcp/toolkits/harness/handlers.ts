import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import { pathToFileURL } from "node:url";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  HarnessJobSummary,
  HarnessJobList,
  HarnessBrowse,
  HarnessSnapshot,
  HarnessToolkit,
  CommanderLineWindow,
  CommanderSearchResult,
  CommanderSuggestion,
} from "./tools.ts";

const denied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Standalone Harness is unavailable or not explicitly granted to this OAuth session.",
  });
const refused = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Harness operation refused. Check the local profile, grant and task.",
  });
export function harnessConfig(
  scope: McpInvocationContext.McpInvocationScope,
  env: NodeJS.ProcessEnv,
  isAbsolute: (value: string) => boolean,
) {
  const modulePath = env.T3_HARNESS_MODULE;
  const state = env.T3_HARNESS_STATE;
  return scope.client &&
    !scope.thread &&
    scope.capabilities.has("orchestration") &&
    modulePath &&
    isAbsolute(modulePath) &&
    state &&
    isAbsolute(state)
    ? { modulePath, state, owner: scope.client.sessionId }
    : undefined;
}
type HarnessAction =
  | "request"
  | "get"
  | "list"
  | "browse"
  | "snapshot"
  | "submit-plan"
  | "submit-result"
  | "commander-read-lines"
  | "commander-search"
  | "commander-suggest";
interface HarnessStore {
  remote(owner: string, action: HarnessAction, input: unknown): Promise<unknown>;
}
function invoke(action: HarnessAction, input: unknown) {
  return Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const path = yield* Path.Path;
    const config = harnessConfig(scope, process.env, path.isAbsolute);
    if (!config) return yield* denied();
    if (
      ["request", "submit-plan", "submit-result"].includes(action) &&
      scope.client?.access === "read-only"
    )
      return yield* denied();
    return yield* Effect.tryPromise({
      try: async () => {
        const loaded: { createStore: (folder: string) => Promise<HarnessStore> } = await import(
          pathToFileURL(config.modulePath).href
        );
        const store = await loaded.createStore(config.state);
        return store.remote(config.owner, action, input);
      },
      catch: refused,
    });
  });
}
const failure = Schema.is(OrchestratorMcpFailure);
const mapFailure = (error: unknown) => (failure(error) ? error : refused());
const decodeJob = Schema.decodeUnknownEffect(HarnessJobSummary);
export const layer = McpToolAccess.toLayer(HarnessToolkit, {
  t3_harness_request: McpToolAccess.writes((input) =>
    invoke("request", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_harness_get: McpToolAccess.reads((input) =>
    invoke("get", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_harness_browse: McpToolAccess.reads((input) =>
    invoke("browse", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(HarnessBrowse)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_harness_snapshot: McpToolAccess.reads((input) =>
    invoke("snapshot", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(HarnessSnapshot)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_harness_submit_plan: McpToolAccess.writes((input) =>
    invoke("submit-plan", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_harness_submit_result: McpToolAccess.writes((input) =>
    invoke("submit-result", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_commander_read_lines: McpToolAccess.reads((input) =>
    invoke("commander-read-lines", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CommanderLineWindow)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_commander_search: McpToolAccess.reads((input) =>
    invoke("commander-search", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CommanderSearchResult)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_commander_suggest_match: McpToolAccess.reads((input) =>
    invoke("commander-suggest", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CommanderSuggestion)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_harness_list: McpToolAccess.reads(() =>
    invoke("list", {}).pipe(
      Effect.flatMap((jobs) => Schema.decodeUnknownEffect(HarnessJobList)({ jobs })),
      Effect.mapError(mapFailure),
    ),
  ),
});
