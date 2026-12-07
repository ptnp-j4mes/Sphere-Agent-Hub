/** Versioned host-owned registry. Workspace/model input cannot load JavaScript. */
import * as NodePath from "node:path";
import { hash } from "./agent-context.mjs";
import { readPrivateJson } from "./agent-state.mjs";
export const SAFE_READS = Object.freeze([
  "context_collect",
  "context_search",
  "context_read",
  "code_intelligence",
]);
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, n) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= n && !v.includes("\0");
const idOK = (v) => typeof v === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(v);
export const BUILTIN_PLUGINS = Object.freeze(
  [
    {
      id: "context",
      version: 1,
      operations: [
        "context_collect",
        "context_search",
        "context_read",
        "code_intelligence",
        "context_parallel",
        "context_compact",
      ],
    },
    {
      id: "skills",
      version: 1,
      operations: ["skills_list", "skills_search", "skills_load", "skills_read_resource"],
    },
    { id: "hooks", version: 1, operations: ["hooks_list", "hooks_status"] },
    {
      id: "tasks",
      version: 1,
      operations: ["task_create", "task_list", "task_get", "task_update", "task_handoff"],
    },
    {
      id: "checkpoints",
      version: 1,
      operations: ["checkpoint_create", "checkpoint_list", "checkpoint_restore"],
    },
    { id: "worktrees", version: 1, operations: ["worktree_create", "worktree_list"] },
    {
      id: "orchestration",
      version: 1,
      operations: ["agent_loop", "subagents_run", "workflow_run"],
    },
    { id: "plugins", version: 1, operations: ["plugins_list", "plugin_run"] },
  ].map((p) => Object.freeze({ ...p, operations: Object.freeze(p.operations) })),
);
export function createPluginRegistry() {
  const operations = new Map(),
    plugins = new Set();
  return Object.freeze({
    register(manifest, handlers) {
      if (
        !idOK(manifest.id) ||
        manifest.version !== 1 ||
        plugins.has(manifest.id) ||
        !Array.isArray(manifest.operations) ||
        new Set(manifest.operations).size !== manifest.operations.length ||
        manifest.operations.some((op) => operations.has(op) || typeof handlers[op] !== "function")
      )
        throw Error("Invalid or duplicate plugin registration");
      for (const op of manifest.operations) operations.set(op, handlers[op]);
      plugins.add(manifest.id);
    },
    run(op, args) {
      const handler = operations.get(op);
      if (!handler) throw Error("Unsupported plugin operation");
      return handler(args);
    },
  });
}
export function normalizeRequests(requests, normalize, max = 8) {
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > max)
    throw Error("Invalid bounded workflow");
  return requests.map((r) => {
    if (
      !plain(r) ||
      Object.keys(r).some((k) => !["operation", "arguments"].includes(k)) ||
      !SAFE_READS.includes(r.operation)
    )
      throw Error("Workflow permits read-only context operations only");
    const req = normalize(r.operation, r.arguments ?? {});
    return { operation: req.operation, arguments: JSON.parse(req.argumentsJson) };
  });
}
export function validatePlugins(config, normalize) {
  if (
    !plain(config) ||
    Object.keys(config).some((k) => !["version", "plugins", "workspace"].includes(k)) ||
    config.version !== 1 ||
    (config.workspace !== undefined &&
      (typeof config.workspace !== "string" || !NodePath.isAbsolute(config.workspace))) ||
    !Array.isArray(config.plugins) ||
    config.plugins.length > 20
  )
    throw Error("Invalid local plugin configuration");
  const names = new Set(BUILTIN_PLUGINS.map((p) => p.id));
  return config.plugins.map((p) => {
    if (
      !plain(p) ||
      Object.keys(p).some((k) => !["id", "version", "description", "requests"].includes(k)) ||
      !idOK(p.id) ||
      names.has(p.id) ||
      p.version !== 1 ||
      !text(p.description, 300)
    )
      throw Error("Invalid local plugin manifest");
    names.add(p.id);
    return {
      id: p.id,
      version: 1,
      description: p.description,
      requests: normalizeRequests(p.requests, normalize),
    };
  });
}
export async function readPlugins(folder, normalize, workspace) {
  const raw = await readPrivateJson(folder, "agent-plugins.json");
  if (!raw) return [];
  const plugins = validatePlugins(raw, normalize);
  return workspace && raw.workspace === workspace ? plugins : [];
}
export async function runWorkflow(requests, run, guard, signal, recordProgress = async () => {}) {
  const results = [];
  for (const [index, request] of requests.entries()) {
    await guard();
    signal?.throwIfAborted();
    try {
      const result = await run(request.operation, request.arguments);
      const json = JSON.stringify(result);
      const resultHash = hash(json);
      results.push({
        operation: request.operation,
        ok: true,
        resultHash,
        ...(Buffer.byteLength(json) <= 8192
          ? { result }
          : { excerpt: json.slice(0, 1800), truncated: true }),
      });
    } catch {
      await guard();
      signal?.throwIfAborted();
      results.push({
        operation: request.operation,
        ok: false,
        error: "Operation refused or failed",
      });
    }
    const step = results.at(-1);
    await recordProgress({
      round: index + 1,
      operation: request.operation,
      ok: step.ok,
      argumentsHash: hash(JSON.stringify(request.arguments)),
      ...(step.resultHash ? { resultHash: step.resultHash } : {}),
    });
    if (!step.ok) break;
  }
  return { ok: results.length === requests.length && results.every((r) => r.ok), results };
}
