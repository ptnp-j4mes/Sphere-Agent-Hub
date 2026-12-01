/** Host-owned hook policy, not repository-supplied executable instructions. */
import { readPrivateJson, appendHookEvent, hookHistory } from "./agent-state.mjs";
import { prepareCommand, runPreparedCommand, normalizeCommand } from "./process-runner.mjs";
import path from "node:path";
const EVENTS = ["PreToolUse", "PostToolUse", "SessionStart", "SessionEnd"];
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const allowedMatch = ["kind", "action", "tool"];
const safeDir = (v) => {
  if (v === ".") return v;
  if (
    typeof v !== "string" ||
    v.length > 512 ||
    path.isAbsolute(v) ||
    /[\\\x00-\x1f\x7f]/.test(v) ||
    v.split("/").some((p) => !p || p.startsWith("."))
  )
    throw Error("Invalid hook working directory");
  return v;
};
export function validateHookConfig(cfg) {
  if (
    !cfg ||
    typeof cfg !== "object" ||
    Array.isArray(cfg) ||
    typeof cfg.workspace !== "string" ||
    !path.isAbsolute(cfg.workspace) ||
    !Array.isArray(cfg.hooks) ||
    cfg.hooks.length > 24
  )
    throw Error("Invalid local hook configuration");
  const ids = new Set();
  const hooks = cfg.hooks.map((h) => {
    if (
      !h ||
      typeof h !== "object" ||
      !ID.test(h.id ?? "") ||
      ids.has(h.id) ||
      !EVENTS.includes(h.event) ||
      !["audit", "deny", "command"].includes(h.effect)
    )
      throw Error("Invalid hook");
    ids.add(h.id);
    const match = h.match ?? {};
    if (
      !match ||
      typeof match !== "object" ||
      Array.isArray(match) ||
      Object.entries(match).some(
        ([k, v]) =>
          !allowedMatch.includes(k) ||
          typeof v !== "string" ||
          !v ||
          v.length > 150 ||
          /[\r\n\0]/.test(v),
      )
    )
      throw Error("Invalid hook matcher");
    if (h.effect !== "audit" && !["PreToolUse", "PostToolUse"].includes(h.event))
      throw Error("Session hooks are audit-only");
    if (h.effect === "deny" && h.event !== "PreToolUse")
      throw Error("Only pre-tool hooks can deny execution");
    const command = h.effect === "command" ? normalizeCommand(h.command, safeDir) : undefined;
    if (command && (cfg.enableCommands !== true || command.timeoutMs > 30000))
      throw Error("Hook commands require explicit local enablement and a timeout <=30 seconds");
    return { id: h.id, event: h.event, effect: h.effect, match, ...(command ? { command } : {}) };
  });
  return { workspace: cfg.workspace, enableCommands: cfg.enableCommands === true, hooks };
}
export async function loadHooks(folder, root) {
  const cfg = await readPrivateJson(folder, "agent-hooks.json");
  if (!cfg) return [];
  const normalized = validateHookConfig(cfg);
  return normalized.workspace === root ? normalized.hooks : [];
}
export function hookContext(job, action) {
  return {
    kind: job.kind,
    action,
    tool:
      job.agentRequest?.operation ??
      job.externalRequest?.tool ??
      job.dcRequest?.tool ??
      job.command?.program ??
      job.kind,
  };
}
const matches = (h, ctx) => Object.entries(h.match).every(([k, v]) => ctx[k] === v);
export async function runHooks(
  folder,
  job,
  event,
  ctx,
  { signal, guard = async () => {}, status = "unknown" } = {},
) {
  const hooks = (await loadHooks(folder, job.root)).filter(
    (h) => h.event === event && matches(h, ctx),
  );
  const evidence = [];
  for (const h of hooks) {
    let passed = true,
      outcome = h.effect;
    if (h.effect === "deny") {
      passed = false;
      outcome = "denied";
    }
    if (h.effect === "command") {
      try {
        await guard();
        signal?.throwIfAborted();
        const cmd = await prepareCommand(job.root, h.command, safeDir);
        const revoked = new AbortController();
        const combined = AbortSignal.any([revoked.signal, ...(signal ? [signal] : [])]);
        let checking = false;
        const monitor = setInterval(async () => {
          if (checking) return;
          checking = true;
          try {
            await guard();
          } catch {
            revoked.abort();
          } finally {
            checking = false;
          }
        }, 200);
        try {
          const result = await runPreparedCommand(cmd, { signal: combined });
          await guard();
          combined.throwIfAborted();
          passed = result.status === "succeeded";
          outcome = result.status;
        } finally {
          clearInterval(monitor);
        }
      } catch {
        passed = false;
        outcome = "interrupted";
      }
    }
    const record = {
      hookId: h.id,
      event,
      jobId: job.id ?? null,
      kind: ctx.kind,
      action: ctx.action,
      tool: ctx.tool,
      status,
      passed,
      outcome,
    };
    await appendHookEvent(folder, job, record);
    evidence.push(record);
    if (event === "PreToolUse" && !passed) break;
  }
  return { passed: evidence.every((r) => r.passed), evidence };
}
export async function recordSessionEvent(folder, config, event) {
  if (!config?.remoteSession || config.provider !== "mcp-driven") return;
  const job = { root: config.root, owner: config.remoteSession, id: null };
  const ctx = { kind: "session", action: event, tool: "session" };
  // Session audit must never prevent revocation or alter the local grant.
  await appendHookEvent(folder, job, {
    hookId: "session",
    event,
    jobId: null,
    ...ctx,
    status: "recorded",
    passed: true,
    outcome: "audit",
  });
  await runHooks(folder, job, event, ctx, { status: "recorded" });
}
export async function hookOperation(folder, job, operation) {
  if (operation === "hooks_list")
    return {
      hooks: (await loadHooks(folder, job.root)).map(({ id, event, effect, match }) => ({
        id,
        event,
        effect,
        match,
      })),
    };
  if (operation === "hooks_status") return { events: await hookHistory(folder, job) };
  throw Error("Unsupported hook operation");
}
