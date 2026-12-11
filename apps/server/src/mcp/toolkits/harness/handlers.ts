import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as NodeURL from "node:url";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  HarnessJobSummary,
  HarnessJobList,
  HarnessBrowse,
  HarnessSnapshot,
  HarnessBatchSnapshot,
  DcConfig,
  DcUsage,
  DcHistory,
  HarnessToolkit,
  ExternalMcpServers,
  CommanderLineWindow,
  CommanderSearchResult,
  CommanderSuggestion,
} from "./tools.ts";

const denied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Standalone Harness is unavailable or not explicitly granted to this OAuth session.",
  });
const operationFailure = (error: unknown) => {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "SECURITY_POLICY_DENIED")
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "SAH security policy refused this operation. Use a separate trusted host workflow for network or Git remote changes.",
    });
  if (code === "JOB_UNAVAILABLE")
    return new OrchestratorMcpFailure({
      code: "task_not_found",
      message:
        "Job unavailable in this grant. Poll the original ID; for the same owner and workspace after regrant, use includeHistorical=true.",
    });
  if (code === "IDEMPOTENCY_CONFLICT" || code === "INVALID_REQUEST_ID")
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        code === "IDEMPOTENCY_CONFLICT"
          ? "Client request ID conflicts with earlier work. Poll the original receipt; use a new ID only for intentionally new work."
          : "Invalid clientRequestId.",
    });
  if (code === "EEXIST" || code === "JOURNAL_FULL")
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message:
        code === "EEXIST"
          ? "Journal busy; retry the same clientRequestId or poll the existing job."
          : "Journal capacity reached; existing job receipts were retained. Local maintenance is required.",
    });
  return refused();
};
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
    ? { modulePath, state, owner: scope.client.sessionId, access: scope.client.access }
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
  | "commander-suggest"
  | "request-command"
  | "list-commands"
  | "command-get"
  | "cancel-command"
  | "request-batch"
  | "request-direct-batch"
  | "batch-snapshot"
  | "batch-submit-plan"
  | "batch-submit-result"
  | "request-agent"
  | "agent-get"
  | "cancel-agent"
  | "request-external"
  | "external-servers"
  | "external-get"
  | "cancel-external"
  | "request-dc"
  | "dc-get"
  | "list-dc"
  | "dc-config"
  | "dc-usage"
  | "dc-history";
interface HarnessStore {
  remote(owner: string, action: HarnessAction, input: unknown, access: string): Promise<unknown>;
  waitForAutomatic(
    owner: string,
    job: unknown,
    access: string,
    signal: AbortSignal,
    waitMs?: number,
  ): Promise<unknown>;
}
function invoke(action: HarnessAction, input: unknown) {
  return Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const path = yield* Path.Path;
    const config = harnessConfig(scope, process.env, path.isAbsolute);
    if (!config) return yield* denied();
    if (
      [
        "request",
        "submit-plan",
        "submit-result",
        "request-command",
        "cancel-command",
        "request-batch",
        "request-direct-batch",
        "batch-submit-plan",
        "batch-submit-result",
        "request-dc",
        "request-external",
        "cancel-external",
        "request-agent",
        "cancel-agent",
      ].includes(action) &&
      scope.client?.access === "read-only"
    )
      return yield* denied();
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const loaded: { createStore: (folder: string) => Promise<HarnessStore> } = await import(
          NodeURL.pathToFileURL(config.modulePath).href
        );
        const store = await loaded.createStore(config.state);
        const waitMs =
          typeof input === "object" && input !== null && "waitMs" in input
            ? input.waitMs
            : undefined;
        if (
          waitMs !== undefined &&
          (typeof waitMs !== "number" || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 12000)
        )
          throw Object.assign(Error("Invalid waitMs"), { code: "INVALID_WAIT_MS" });
        const result = await store.remote(config.owner, action, input, config.access);
        if (
          config.access === "full-access" &&
          [
            "request",
            "request-command",
            "request-batch",
            "request-direct-batch",
            "request-dc",
            "request-external",
            "request-agent",
            "submit-plan",
            "submit-result",
            "batch-submit-plan",
            "batch-submit-result",
          ].includes(action)
        ) {
          return store.waitForAutomatic(config.owner, result, config.access, signal, waitMs);
        }
        return result;
      },
      catch: operationFailure,
    });
  });
}
const failure = Schema.is(OrchestratorMcpFailure);
const mapFailure = (error: unknown) => (failure(error) ? error : refused());
const decodeJob = Schema.decodeUnknownEffect(HarnessJobSummary);
type AdmissionOptions = {
  readonly clientRequestId?: string | undefined;
  readonly waitMs?: number | undefined;
};
function queueDc(
  tool: string,
  goal: string | undefined,
  args: AdmissionOptions & Record<string, unknown>,
) {
  const { clientRequestId, waitMs, ...toolArgs } = args;
  return invoke("request-dc", {
    tool,
    goal: goal ?? "Desktop Commander: " + tool,
    args: toolArgs,
    clientRequestId,
    waitMs,
  }).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure));
}
function queueAgent(operation: string, args: AdmissionOptions & Record<string, unknown>) {
  const { clientRequestId, waitMs, ...toolArgs } = args;
  return invoke("request-agent", {
    operation,
    argumentsJson: JSON.stringify(toolArgs),
    goal: "Agent: " + operation,
    clientRequestId,
    waitMs,
  }).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure));
}
function parseParallel({
  requestsJson,
  ...admission
}: AdmissionOptions & { readonly requestsJson: string }) {
  return Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(requestsJson).pipe(
    Effect.flatMap((requests) => queueAgent("context_parallel", { requests, ...admission })),
    Effect.mapError(mapFailure),
  );
}
export const layer = McpToolAccess.toLayer(HarnessToolkit, {
  t3_context_read: McpToolAccess.writes((input) => queueAgent("context_read", input)),
  t3_context_compact: McpToolAccess.writes((input) => queueAgent("context_compact", input)),
  t3_agent_loop: McpToolAccess.writes((input) => queueAgent("agent_loop", input)),
  t3_subagents_run: McpToolAccess.writes((input) => queueAgent("subagents_run", input)),
  t3_workflow_run: McpToolAccess.writes((input) => queueAgent("workflow_run", input)),
  t3_plugins_list: McpToolAccess.writes((input) => queueAgent("plugins_list", input)),
  t3_plugin_run: McpToolAccess.writes((input) => queueAgent("plugin_run", input)),
  t3_context_collect: McpToolAccess.writes((input) => queueAgent("context_collect", input)),
  t3_context_search: McpToolAccess.writes((input) => queueAgent("context_search", input)),
  t3_context_code_intelligence: McpToolAccess.writes((input) =>
    queueAgent("code_intelligence", input),
  ),
  t3_context_parallel: McpToolAccess.writes((input) => parseParallel(input)),
  t3_skills_list: McpToolAccess.writes((input) => queueAgent("skills_list", input)),
  t3_skills_search: McpToolAccess.writes((input) => queueAgent("skills_search", input)),
  t3_skills_load: McpToolAccess.writes((input) => queueAgent("skills_load", input)),
  t3_skills_read_resource: McpToolAccess.writes((input) =>
    queueAgent("skills_read_resource", input),
  ),
  t3_hooks_list: McpToolAccess.writes((input) => queueAgent("hooks_list", input)),
  t3_hooks_status: McpToolAccess.writes((input) => queueAgent("hooks_status", input)),
  t3_task_create: McpToolAccess.writes((input) => queueAgent("task_create", input)),
  t3_task_list: McpToolAccess.writes((input) => queueAgent("task_list", input)),
  t3_task_get: McpToolAccess.writes((input) => queueAgent("task_get", input)),
  t3_task_update: McpToolAccess.writes((input) => queueAgent("task_update", input)),
  t3_task_handoff: McpToolAccess.writes((input) => queueAgent("task_handoff", input)),
  t3_checkpoint_create: McpToolAccess.writes((input) => queueAgent("checkpoint_create", input)),
  t3_checkpoint_list: McpToolAccess.writes((input) => queueAgent("checkpoint_list", input)),
  t3_checkpoint_restore: McpToolAccess.writes(({ id, expectedHashes, ...admission }) =>
    queueAgent("checkpoint_restore", {
      ...admission,
      id,
      expectedHashes: Object.fromEntries(expectedHashes.map(({ file, sha256 }) => [file, sha256])),
    }),
  ),
  t3_agent_worktree_create: McpToolAccess.writes((input) => queueAgent("worktree_create", input)),
  t3_agent_worktree_list: McpToolAccess.writes((input) => queueAgent("worktree_list", input)),
  t3_agent_get_result: McpToolAccess.reads((input) =>
    invoke("agent-get", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_agent_cancel: McpToolAccess.writes((input) =>
    invoke("cancel-agent", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_mcp_list_servers: McpToolAccess.reads(() =>
    invoke("external-servers", {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ExternalMcpServers)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_mcp_discover: McpToolAccess.writes(({ server, goal, ...admission }) =>
    invoke("request-external", {
      ...admission,
      server,
      goal: goal ?? "Discover MCP tools: " + server,
      operation: "discover",
    }).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_mcp_call: McpToolAccess.writes(({ server, tool, argumentsJson, goal, ...admission }) =>
    invoke("request-external", {
      ...admission,
      server,
      tool,
      argumentsJson,
      goal: goal ?? "Call MCP tool: " + tool,
      operation: "call",
    }).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_mcp_get_result: McpToolAccess.reads((input) =>
    invoke("external-get", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_mcp_cancel: McpToolAccess.writes((input) =>
    invoke("cancel-external", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_dc_read_file: McpToolAccess.writes(({ goal, ...args }) => queueDc("read_file", goal, args)),
  t3_dc_read_multiple_files: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("read_multiple_files", goal, args),
  ),
  t3_dc_write_file: McpToolAccess.writes(({ goal, ...args }) => queueDc("write_file", goal, args)),
  t3_dc_write_pdf: McpToolAccess.writes(({ goal, ...args }) => queueDc("write_pdf", goal, args)),
  t3_dc_create_directory: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("create_directory", goal, args),
  ),
  t3_dc_list_directory: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("list_directory", goal, args),
  ),
  t3_dc_move_file: McpToolAccess.writes(({ goal, ...args }) => queueDc("move_file", goal, args)),
  t3_dc_get_file_info: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("get_file_info", goal, args),
  ),
  t3_dc_edit_block: McpToolAccess.writes(({ goal, ...args }) => queueDc("edit_block", goal, args)),
  t3_dc_start_search: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("start_search", goal, args),
  ),
  t3_dc_get_more_search_results: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("get_more_search_results", goal, args),
  ),
  t3_dc_stop_search: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("stop_search", goal, args),
  ),
  t3_dc_list_searches: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("list_searches", goal, args),
  ),
  t3_dc_start_process: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("start_process", goal, args),
  ),
  t3_dc_read_process_output: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("read_process_output", goal, args),
  ),
  t3_dc_interact_with_process: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("interact_with_process", goal, args),
  ),
  t3_dc_force_terminate: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("force_terminate", goal, args),
  ),
  t3_dc_list_sessions: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("list_sessions", goal, args),
  ),
  t3_dc_list_processes: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("list_processes", goal, args),
  ),
  t3_dc_kill_process: McpToolAccess.writes(({ goal, ...args }) =>
    queueDc("kill_process", goal, args),
  ),
  t3_dc_get_config: McpToolAccess.reads(() =>
    invoke("dc-config", {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(DcConfig)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_dc_get_usage_stats: McpToolAccess.reads(() =>
    invoke("dc-usage", {}).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(DcUsage)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_dc_get_recent_tool_calls: McpToolAccess.reads((input) =>
    invoke("dc-history", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(DcHistory)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_dc_get_result: McpToolAccess.reads((input) =>
    invoke("dc-get", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_dc_list_requests: McpToolAccess.reads(() =>
    invoke("list-dc", {}).pipe(
      Effect.flatMap((jobs) => Schema.decodeUnknownEffect(HarnessJobList)({ jobs })),
      Effect.mapError(mapFailure),
    ),
  ),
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
  t3_commander_start_process: McpToolAccess.writes((input) =>
    invoke("request-command", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_commander_list_processes: McpToolAccess.reads(() =>
    invoke("list-commands", {}).pipe(
      Effect.flatMap((jobs) => Schema.decodeUnknownEffect(HarnessJobList)({ jobs })),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_commander_read_process_output: McpToolAccess.reads((input) =>
    invoke("command-get", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_commander_terminate_process: McpToolAccess.writes((input) =>
    invoke("cancel-command", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_commander_edit_files: McpToolAccess.writes((input) =>
    invoke("request-direct-batch", input).pipe(
      Effect.flatMap(decodeJob),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_harness_request_batch: McpToolAccess.writes((input) =>
    invoke("request-batch", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_harness_batch_snapshot: McpToolAccess.reads((input) =>
    invoke("batch-snapshot", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(HarnessBatchSnapshot)),
      Effect.mapError(mapFailure),
    ),
  ),
  t3_harness_submit_batch_plan: McpToolAccess.writes((input) =>
    invoke("batch-submit-plan", input).pipe(Effect.flatMap(decodeJob), Effect.mapError(mapFailure)),
  ),
  t3_harness_submit_batch_result: McpToolAccess.writes((input) =>
    invoke("batch-submit-result", input).pipe(
      Effect.flatMap(decodeJob),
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
