/** Standalone agent operations: explicit, model-driven, policy-gated jobs. */
import {
  hash,
  collectContext,
  searchCode,
  codeIntelligence,
  readBounded,
} from "./agent-context.mjs";
import { skillOperation } from "./agent-skills.mjs";
import { hookOperation } from "./agent-hooks.mjs";
import {
  taskOperation,
  checkpointOperation,
  createIsolatedWorktree,
  listWorktrees,
  securityAudit,
} from "./agent-state.mjs";
import { prepareCommand, runPreparedCommand } from "./process-runner.mjs";
import { compactContext } from "./agent-compaction.mjs";
import { inspectUntrustedText } from "./agent-security.mjs";
import {
  BUILTIN_PLUGINS,
  createPluginRegistry,
  normalizeRequests,
  readPlugins,
  runWorkflow,
} from "./agent-plugins.mjs";
import {
  readAutonomyConfig,
  normalizeLoop,
  normalizeWorkers,
  runLoop,
  runWorkers,
} from "./agent-autonomy.mjs";
const FIELDS = {
  context_read: ["file"],
  context_compact: ["goal", "entries", "budgetBytes"],
  agent_loop: ["goal", "maxRounds", "budgetBytes"],
  subagents_run: ["workers", "maxRounds", "budgetBytes"],
  workflow_run: ["requests"],
  plugins_list: [],
  plugin_run: ["id"],
  context_collect: ["path"],
  context_search: ["path", "query"],
  code_intelligence: ["file", "kind", "line", "column"],
  context_parallel: ["requests"],
  skills_list: ["offset"],
  skills_search: ["query", "offset"],
  skills_load: ["id", "sha256", "offset", "length"],
  skills_read_resource: ["id", "path", "offset", "length"],
  hooks_list: [],
  hooks_status: [],
  task_create: ["title", "goal", "steps", "parentTaskId", "worker"],
  task_list: [],
  task_get: ["id"],
  task_update: [
    "id",
    "expectedRevision",
    "status",
    "summary",
    "nextAction",
    "step",
    "evidenceJobId",
  ],
  task_handoff: ["id"],
  checkpoint_create: ["files", "label"],
  checkpoint_list: [],
  checkpoint_restore: ["id", "expectedHashes"],
  worktree_create: ["name"],
  worktree_list: [],
};
export const AGENT_OPERATIONS = Object.freeze(Object.keys(FIELDS));
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export function normalize(operation, args) {
  if (
    typeof operation !== "string" ||
    !Object.hasOwn(FIELDS, operation) ||
    !plain(args) ||
    Object.keys(args).some((k) => !FIELDS[operation].includes(k))
  )
    throw Error("Unsupported agent operation or arguments");
  if (operation === "context_parallel") {
    if (!Array.isArray(args.requests) || args.requests.length < 2 || args.requests.length > 4)
      throw Error("Provide 2-4 read-only context requests");
    for (const r of args.requests) {
      if (
        !plain(r) ||
        !["context_collect", "context_search", "skills_list", "skills_search"].includes(r.operation)
      )
        throw Error("Parallel mode permits bounded read-only operations only");
      normalize(r.operation, r.arguments ?? {});
    }
  }
  if (operation === "context_compact") compactContext(args);
  if (operation === "agent_loop") args = normalizeLoop(args);
  if (operation === "subagents_run") args = normalizeWorkers(args, normalize);
  if (operation === "workflow_run")
    args = { requests: normalizeRequests(args.requests, normalize) };
  if (
    operation === "plugin_run" &&
    (typeof args.id !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(args.id))
  )
    throw Error("Invalid plugin ID");
  return { operation, argumentsJson: JSON.stringify(args) };
}
export function normalizeAgentRequest(input) {
  if (typeof input.argumentsJson !== "string" || Buffer.byteLength(input.argumentsJson) > 24 * 1024)
    throw Error("Agent arguments must be bounded JSON");
  return normalize(input.operation, JSON.parse(input.argumentsJson));
}
export function prepareAgentRequest(request) {
  const fresh = normalizeAgentRequest(request);
  if (JSON.stringify(fresh) !== JSON.stringify(request)) throw Error("Agent request changed");
  return { request: fresh, hash: hash(JSON.stringify(fresh)) };
}
const sliceText = (value, args) => {
  const offset = args.offset ?? 0,
    length = args.length ?? 16000;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(length) ||
    length < 1 ||
    length > 16000
  )
    throw Error("Invalid text page");
  const total = value.length;
  return {
    text: value.slice(offset, offset + length),
    offset,
    total,
    nextOffset: offset + length < total ? offset + length : null,
  };
};
function pagedSkill(result, args) {
  if (typeof result.text === "string") return { ...result, ...sliceText(result.text, args) };
  if (result.resource?.text !== undefined)
    return {
      ...result,
      resource: { ...result.resource, ...sliceText(result.resource.text, args) },
    };
  return result;
}
export async function runAgentOperation(
  folder,
  job,
  prepared,
  {
    signal,
    guard = async () => {},
    readFile,
    readJob,
    relativeDirectory,
    home,
    nestedGuard,
    decide,
    recordProgress,
  } = {},
) {
  await guard();
  signal?.throwIfAborted();
  const { operation, argumentsJson } = prepared.request,
    args = JSON.parse(argumentsJson);
  // Composite stages have a hard per-job deadline independent of the MCP wait.
  if (["agent_loop", "subagents_run", "workflow_run", "plugin_run"].includes(operation))
    signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180000)]);
  const services = { readFile, readJob, guard, signal };
  const registry = createPluginRegistry();
  async function dispatch(op, input) {
    await guard();
    signal?.throwIfAborted();
    return registry.run(op, input);
  }
  async function nestedRun(op, input) {
    // Nested actions use the same session guard and per-tool hooks.
    return nestedGuard ? nestedGuard(op, () => dispatch(op, input), signal) : dispatch(op, input);
  }
  async function execute(op, input) {
    signal?.throwIfAborted();
    if (op === "context_read") return readBounded(job.root, input.file, { maxBytes: 16000 });
    if (op === "context_compact") return compactContext(input);
    if (op === "plugins_list")
      return { builtins: BUILTIN_PLUGINS, local: await readPlugins(folder, normalize, job.root) };
    if (op === "plugin_run") {
      const plugin = (await readPlugins(folder, normalize, job.root)).find(
        (p) => p.id === input.id,
      );
      if (!plugin) throw Error("Unknown local workflow plugin");
      return runWorkflow(plugin.requests, nestedRun, guard, signal, recordProgress);
    }
    if (op === "workflow_run")
      return runWorkflow(input.requests, nestedRun, guard, signal, recordProgress);
    if (op === "agent_loop" || op === "subagents_run") {
      const needsModel =
        op === "agent_loop" || input.workers.some((worker) => worker.requests === undefined);
      const config = needsModel ? await readAutonomyConfig(folder, job.root) : { enabled: false };
      const svc = { config, normalize, run: nestedRun, guard, signal, decide, recordProgress };
      return op === "agent_loop" ? runLoop(input, svc) : runWorkers(input, svc);
    }
    if (op === "context_collect") {
      const result = await collectContext(job.root, input, signal);
      for (const item of result.instructions) {
        const findings = inspectUntrustedText(item.text);
        if (!findings.length) continue;
        await securityAudit(folder, job, op, "quarantined", findings).catch(() => {});
        item.text = "Security policy: repository instructions quarantined.";
        item.securityFindings = findings;
      }
      return result;
    }
    if (op === "context_search") return searchCode(job.root, input, signal);
    if (op === "code_intelligence") return codeIntelligence(job.root, input, signal);
    if (op === "context_parallel") {
      const results = await Promise.all(
        input.requests.map(async (r) => {
          try {
            return {
              operation: r.operation,
              ok: true,
              result: await nestedRun(r.operation, r.arguments ?? {}),
            };
          } catch {
            return {
              operation: r.operation,
              ok: false,
              error: "Read-only context request refused or failed",
            };
          }
        }),
      );
      await guard();
      signal?.throwIfAborted();
      return { results };
    }
    if (op.startsWith("skills_"))
      return pagedSkill(await skillOperation(job.root, op, input, { signal, home, folder, job }), input);
    if (op.startsWith("hooks_")) return hookOperation(folder, job, op);
    if (op.startsWith("task_")) return taskOperation(folder, job, op, input, services);
    if (op.startsWith("checkpoint_")) return checkpointOperation(folder, job, op, input, services);
    if (op === "worktree_list") return listWorktrees(folder, job);
    if (op === "worktree_create")
      return createIsolatedWorktree(folder, job, input, {
        prepareCommand: (spec) => prepareCommand(job.root, spec, relativeDirectory),
        runCommand: runPreparedCommand,
        guard,
        signal,
      });
    throw Error("Unsupported agent operation");
  }
  for (const plugin of BUILTIN_PLUGINS)
    registry.register(
      plugin,
      Object.fromEntries(plugin.operations.map((op) => [op, (input) => execute(op, input)])),
    );
  const result = await dispatch(operation, args);
  await guard();
  signal?.throwIfAborted();
  const json = JSON.stringify(result);
  // Never silently clip JSON. A caller can request smaller pages or a narrower scope.
  if (Buffer.byteLength(json) > 80 * 1024)
    throw Error("Agent output exceeds result budget; request a smaller scope/page");
  return { json, isError: result?.ok === false };
}
