/** Standalone agent operations: explicit, model-driven, policy-gated jobs. */
import { hash, collectContext, searchCode, codeIntelligence } from "./agent-context.mjs";
import { skillOperation } from "./agent-skills.mjs";
import { hookOperation } from "./agent-hooks.mjs";
import {
  taskOperation,
  checkpointOperation,
  createIsolatedWorktree,
  listWorktrees,
} from "./agent-state.mjs";
import { prepareCommand, runPreparedCommand } from "./process-runner.mjs";
const FIELDS = {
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
function normalize(operation, args) {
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
  { signal, guard = async () => {}, readFile, readJob, relativeDirectory, home } = {},
) {
  await guard();
  signal?.throwIfAborted();
  const { operation, argumentsJson } = prepared.request,
    args = JSON.parse(argumentsJson);
  const services = { readFile, readJob, guard, signal };
  async function dispatch(op, input) {
    signal?.throwIfAborted();
    if (op === "context_collect") return collectContext(job.root, input, signal);
    if (op === "context_search") return searchCode(job.root, input, signal);
    if (op === "code_intelligence") return codeIntelligence(job.root, input, signal);
    if (op === "context_parallel") {
      const results = await Promise.all(
        input.requests.map(async (r) => {
          try {
            return {
              operation: r.operation,
              ok: true,
              result: await dispatch(r.operation, r.arguments ?? {}),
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
      return { results };
    }
    if (op.startsWith("skills_"))
      return pagedSkill(await skillOperation(job.root, op, input, { signal, home, folder }), input);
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
  const result = await dispatch(operation, args);
  await guard();
  signal?.throwIfAborted();
  const json = JSON.stringify(result);
  // Never silently clip JSON. A caller can request smaller pages or a narrower scope.
  if (Buffer.byteLength(json) > 80 * 1024)
    throw Error("Agent output exceeds result budget; request a smaller scope/page");
  return { json, isError: result?.ok === false };
}
