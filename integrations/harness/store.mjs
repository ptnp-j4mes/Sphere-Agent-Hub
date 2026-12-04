/** Local private job journal. Only the local controller can grant automation or advance approvals. */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { MCP_MODE, normalizePlan, planHash, artifactFor, browse } from "./mcp-driven.mjs";
import { readLines, searchSnapshots, suggestMatch } from "./commander/engine.mjs";
import { normalizeCommand } from "./process-runner.mjs";
import {
  normalizeFiles,
  normalizeDirectChanges,
  assertFreshBatch,
  batchArtifact,
} from "./batch.mjs";
import { normalizeDcRequest } from "./dc-policy.mjs";
import { normalizeExternalRequest, externalServers } from "./external-mcp.mjs";
import { normalizeAgentRequest } from "./agent-runtime.mjs";
import { historyRecordJob } from "./conversation-history.mjs";
export const MAX_FILE = 24 * 1024;
export const MAX_JOBS = 100;
const MAX_FULL_ACCESS_JOBS = 256;
const TERMINAL = new Set(["completed", "failed", "blocked", "rejected", "cancelled"]);
export const accessMode = (c) =>
  c?.accessMode === "full-access" &&
  typeof c.fullAccessGrant === "string" &&
  ID.test(c.fullAccessGrant) &&
  c.provider === MCP_MODE &&
  !!c.remoteSession
    ? "full-access"
    : "approval-required";
export const autoJob = (job, c) =>
  accessMode(c) === "full-access" &&
  job?.automationId === c.fullAccessGrant &&
  job.owner === c.remoteSession &&
  job.profile === c.profile &&
  job.root === c.root &&
  job.mode === MCP_MODE;
function requireAccess(c, access) {
  if (access === "read-only" || (accessMode(c) === "full-access" && access !== "full-access"))
    throw Error("OAuth access ceiling does not permit this operation");
}
const MAX_RECORD = 256 * 1024;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SENSITIVE =
  /(^|[._-])(secret|secrets|password|passwd|credentials?|tokens?|private[-_]?key|id_rsa|id_ed25519|keychain|auth)([._-]|$)/i;
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export function relativeDirectory(value) {
  if (value === ".") return value;
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 512 ||
    /[\\\x00-\x1f\x7f]/.test(value) ||
    path.isAbsolute(value)
  )
    throw Error("Use one relative path");
  if (
    value
      .split("/")
      .some(
        (p) =>
          !p ||
          p.startsWith(".") ||
          SENSITIVE.test(p) ||
          ["node_modules", "vendor", "dist", "build"].includes(p),
      )
  )
    throw Error("Path is outside the allowed source scope");
  return value;
}
// Git worktrees are a dedicated source subtree; keep other hidden paths denied.
export function commandDirectory(value) {
  if (typeof value === "string" && value.startsWith(".worktrees/")) {
    const rest = value.slice(".worktrees/".length);
    if (rest === ".") throw Error("Choose a worktree directory");
    relativeDirectory(rest);
    return value;
  }
  return relativeDirectory(value);
}
export function relativeFile(value) {
  relativeDirectory(value);
  if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|css|html|sql|yaml|yml)$/i.test(value))
    throw Error("Unsupported source file type");
  if (/(?:package-lock|pnpm-lock|bun\.lock|yarn\.lock)/i.test(value))
    throw Error("Generated lockfile is not supported");
  return value;
}
export async function privateFolder(folder) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(folder);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.mode & 0o077 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw Error("Unsafe private harness folder");
  return folder;
}
export async function readJSON(file, limit = MAX_RECORD) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const fd = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = await fd.stat();
      if (
        !st.isFile() ||
        st.nlink > 1 ||
        st.size > limit ||
        st.mode & 0o077 ||
        (process.getuid && st.uid !== process.getuid())
      )
        throw Error("Unsafe harness record");
      // Atomic rename may unlink the inode between open() and fstat().
      // Reopen the current record instead of failing or returning stale data.
      if (st.nlink === 0) continue;
      const data = await fd.readFile("utf8");
      if ((await fd.stat()).nlink === 0) continue;
      return JSON.parse(data);
    } finally {
      await fd.close();
    }
  }
  throw Error("Harness record changed repeatedly; retry");
}
export async function atomicJSON(file, data) {
  const payload = JSON.stringify(data);
  if (Buffer.byteLength(payload) > MAX_RECORD) throw Error("Harness record too large");
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, payload, { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}
export async function existingFile(root, relative) {
  relative = relativeFile(relative);
  if (
    !path.isAbsolute(root) ||
    (await fs.realpath(root)) !== root ||
    !(await fs.lstat(root)).isDirectory()
  )
    throw Error("Workspace is not canonical");
  const file = path.join(root, relative);
  if (!file.startsWith(root + path.sep) || (await fs.realpath(file)) !== file)
    throw Error("Symlink or escaped workspace");
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_FILE || st.mode & 0o111)
      throw Error("File is not a bounded non-executable source file");
    const bytes = await fd.readFile();
    if (bytes.length > MAX_FILE) throw Error("File grew beyond the limit");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0") || !Buffer.from(text).equals(bytes))
      throw Error("Not an exact UTF-8 text file");
    return { file, text, hash: sha(bytes), mode: st.mode & 0o777 };
  } finally {
    await fd.close();
  }
}
export function publicJob(job, includeOutput = true) {
  return {
    id: job.id,
    goal: job.goal,
    file: job.file,
    kind: job.kind,
    phase: job.phase,
    updatedAt: job.updatedAt,
    ...(job.mode ? { mode: job.mode } : {}),
    accessMode: job.automationId ? "full-access" : "approval-required",
    ...(job.error ? { error: job.error } : {}),
    ...(job.gate ? { gate: job.gate } : {}),
    ...(includeOutput && job.sharedSummary ? { summary: job.sharedSummary } : {}),
    ...(job.command ? { command: job.command } : {}),
    ...(includeOutput && job.sharedCommandResult ? { commandResult: job.sharedCommandResult } : {}),
    ...(job.files ? { files: job.files } : {}),
    ...(job.batchOutcome ? { batchOutcome: job.batchOutcome } : {}),
    ...(job.dcRequest ? { dcTool: job.dcRequest.tool } : {}),
    ...(includeOutput && job.dcResultShared && job.dcResult ? { dcResult: job.dcResult } : {}),
    ...(job.externalRequest
      ? {
          externalServer: job.externalRequest.server,
          externalOperation: job.externalRequest.operation,
          ...(job.externalRequest.tool ? { externalTool: job.externalRequest.tool } : {}),
        }
      : {}),
    ...(includeOutput && job.externalResultShared && job.externalResult
      ? { externalResult: job.externalResult }
      : {}),
    ...(job.agentRequest ? { agentOperation: job.agentRequest.operation } : {}),
    ...(includeOutput && job.agentResultShared && job.agentResult
      ? { agentResult: job.agentResult }
      : {}),
    ...(job.checkpointId ? { checkpointId: job.checkpointId } : {}),
    ...(job.hookEvidence ? { hookEvidence: job.hookEvidence } : {}),
    ...(job.postPending ? { postPending: true } : {}),
  };
}
export async function createStore(folder) {
  if (!path.isAbsolute(folder)) throw Error("Absolute state directory required");
  await privateFolder(folder);
  const jobs = await privateFolder(path.join(folder, "jobs"));
  const configFile = path.join(folder, "config.json");
  const cancelFile = (id) => {
    if (typeof id !== "string" || !ID.test(id)) throw Error("Invalid job ID");
    return path.join(folder, "cancel-" + id + ".json");
  };
  async function cancelRequested(id) {
    try {
      return (await readJSON(cancelFile(id), 1024)).requested === true;
    } catch (e) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
  }
  async function clearCancel(id) {
    await fs.unlink(cancelFile(id)).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
  const jobFile = (id) => {
    if (typeof id !== "string" || !ID.test(id)) throw Error("Invalid job ID");
    return path.join(jobs, id + ".json");
  };
  async function config() {
    try {
      return await readJSON(configFile, 16384);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }
  async function get(id) {
    return readJSON(jobFile(id));
  }
  async function list() {
    const result = [];
    for (const entry of await fs.readdir(jobs)) {
      if (!entry.endsWith(".json") || !ID.test(entry.slice(0, -5))) continue;
      try {
        result.push(await get(entry.slice(0, -5)));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async function lock(key, fn) {
    if (key !== "admission" && !ID.test(key)) throw Error("Invalid lock ID");
    const file = path.join(folder, "." + key + ".lock");
    const fd = await fs.open(file, "wx", 0o600);
    try {
      await fd.writeFile(JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
      return await fn();
    } finally {
      await fd.close();
      await fs.unlink(file);
    }
  }
  // Recover only new-format locks whose owning process is definitely dead.
  // A live PID, unknown legacy empty file, or reused PID is never removed.
  async function recoverDeadLocks() {
    for (const entry of await fs.readdir(folder)) {
      const key = entry.startsWith(".") && entry.endsWith(".lock") ? entry.slice(1, -5) : "";
      if (key !== "admission" && !ID.test(key)) continue;
      const file = path.join(folder, entry),
        claim = file + ".recovery";
      let marker, fd;
      try {
        marker = await fs.open(claim, "wx", 0o600);
        fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = await fd.stat();
        if (
          !st.isFile() ||
          st.nlink !== 1 ||
          st.size > 1024 ||
          st.mode & 0o077 ||
          (process.getuid && st.uid !== process.getuid())
        )
          continue;
        let owner;
        try {
          owner = JSON.parse(await fd.readFile("utf8"));
        } catch {
          continue;
        }
        if (
          !Number.isSafeInteger(owner.pid) ||
          owner.pid < 1 ||
          typeof owner.nonce !== "string" ||
          !ID.test(owner.nonce)
        )
          continue;
        try {
          process.kill(owner.pid, 0);
          continue;
        } catch (e) {
          if (e.code !== "ESRCH") continue;
        }
        const current = await fs.lstat(file);
        if (current.dev === st.dev && current.ino === st.ino) await fs.unlink(file);
      } catch (e) {
        if (!["ENOENT", "EEXIST"].includes(e.code)) continue;
      } finally {
        await fd?.close().catch(() => {});
        if (marker) {
          await marker.close().catch(() => {});
          await fs.unlink(claim).catch(() => {});
        }
      }
    }
  }
  async function create(input, owner = null, access = "approval-required") {
    return lock("admission", async () => {
      const c = await config();
      if (!c?.root || !c.provider || !c.model) throw Error("Configure the harness locally first");
      if (owner !== null) {
        if (c.remoteSession !== owner) throw Error("Remote harness access not granted");
        requireAccess(c, access);
      }
      if (c.provider === MCP_MODE && !owner)
        throw Error("MCP-driven jobs require an explicitly granted remote owner");
      if (
        !["analyze", "edit", "command", "batch", "dc", "external", "agent"].includes(input.kind) ||
        typeof input.goal !== "string" ||
        !input.goal.trim() ||
        input.goal.length > 4000
      )
        throw Error("Invalid task");
      if (
        ["command", "batch", "dc", "external", "agent"].includes(input.kind) &&
        c.provider !== MCP_MODE
      )
        throw Error("Project tasks require MCP Driven mode");
      const command =
        input.kind === "command" ? normalizeCommand(input.command, commandDirectory) : null;
      const directChanges =
        input.kind === "batch" && input.directChanges !== undefined
          ? normalizeDirectChanges(input.directChanges, relativeFile)
          : null;
      const files =
        input.kind === "batch"
          ? directChanges
            ? directChanges.map((c) => c.file)
            : normalizeFiles(input.files, relativeFile)
          : null;
      const dcRequest = input.kind === "dc" ? normalizeDcRequest(input.tool, input.args) : null;
      const externalRequest =
        input.kind === "external" ? await normalizeExternalRequest(folder, input) : null;
      const agentRequest = input.kind === "agent" ? normalizeAgentRequest(input) : null;
      const file =
        dcRequest || externalRequest || agentRequest
          ? "."
          : command
            ? command.cwd
            : files
              ? files[0]
              : relativeFile(input.file);
      const automatic = owner !== null && accessMode(c) === "full-access";
      const records = await list(),
        limit = MAX_FULL_ACCESS_JOBS;
      if (!automatic && records.filter((j) => !j.automationId).length >= MAX_JOBS)
        throw Error("Supervised job journal is full");
      if (records.length >= limit) {
        // Preserve supervised jobs and nonterminal work. Full-access keeps a
        // bounded rolling audit of completed automatic requests only.
        const remove = records
          .filter((j) => j.automationId && TERMINAL.has(j.phase))
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
          .slice(0, records.length - limit + 1);
        if (remove.length < records.length - limit + 1) throw Error("Job journal is full");
        for (const j of remove) await fs.unlink(jobFile(j.id));
      }
      const time = new Date().toISOString(),
        id = randomUUID();
      const job = {
        id,
        owner,
        root: c.root,
        profile: c.profile,
        mode: c.provider === MCP_MODE ? MCP_MODE : "model",
        kind: input.kind,
        file,
        goal: input.goal.trim(),
        phase: "queued",
        createdAt: time,
        updatedAt: time,
        events: [{ phase: "queued", at: time }],
        ...(automatic ? { automationId: c.fullAccessGrant } : {}),
        ...(command ? { command } : {}),
        ...(files ? { files } : {}),
        ...(directChanges ? { directChanges } : {}),
        ...(dcRequest ? { dcRequest, dcRequestHash: sha(JSON.stringify(dcRequest)) } : {}),
        ...(externalRequest
          ? { externalRequest, externalRequestHash: sha(JSON.stringify(externalRequest)) }
          : {}),
        ...(agentRequest
          ? { agentRequest, agentRequestHash: sha(JSON.stringify(agentRequest)) }
          : {}),
      };
      await atomicJSON(jobFile(id), job);
      return job;
    });
  }
  async function update(job, phase, patch = {}) {
    const at = new Date().toISOString();
    const next = {
      ...job,
      ...patch,
      phase,
      updatedAt: at,
      events: [...job.events, { phase, at }].slice(-40),
    };
    if (TERMINAL.has(phase) && !next.postPending && autoJob(next, await config())) {
      // The one-time local Full Access grant authorizes disclosure of
      // results for new jobs bound to that grant, never historical jobs.
      if (next.dcResult) next.dcResultShared = true;
      if (next.externalResult) next.externalResultShared = true;
      if (next.agentResult) next.agentResultShared = true;
      if (next.commandResult) next.sharedCommandResult = next.commandResult;
      if (phase === "completed" && typeof next.summary === "string")
        next.sharedSummary = next.summary;
    }
    await atomicJSON(jobFile(job.id), next);
    // Terminal outcomes also include early refusals, hook denials and cancellations.
    // History is local-only and cannot alter an already persisted job outcome.
    if (next.owner && TERMINAL.has(phase) && !next.postPending) {
      try {
        historyRecordJob(folder, next);
      } catch {}
    }
    return next;
  }
  async function grant(owner) {
    const c = await config();
    if (!owner || c?.remoteSession !== owner) throw Error("Remote harness access not granted");
    return c;
  }
  function owned(job, c, owner) {
    if (job.owner !== owner || job.profile !== c.profile || job.root !== c.root)
      throw Error("Job unavailable in this profile");
    return job;
  }
  async function approvedSnapshot(job, c, owner) {
    owned(job, c, owner);
    if (job.automationId && !autoJob(job, c)) throw Error("Full Access grant changed");
    if (
      job.postPending ||
      c.provider !== MCP_MODE ||
      job.mode !== MCP_MODE ||
      !["analyze", "edit"].includes(job.kind) ||
      !["awaiting_remote_plan", "awaiting_remote_artifact"].includes(job.phase) ||
      job.snapshotApprovedHash !== job.originalHash ||
      typeof job.originalText !== "string" ||
      sha(job.originalText) !== job.originalHash
    )
      throw Error("Local snapshot approval required");
    if ((await existingFile(job.root, job.file)).hash !== job.originalHash)
      throw Error("Source changed; create a new task");
    return { id: job.id, file: job.file, sourceHash: job.originalHash, text: job.originalText };
  }
  async function withJobLocks(ids, fn) {
    const next = async (index) =>
      index === ids.length ? fn() : lock(ids[index], () => next(index + 1));
    return next(0);
  }
  async function remote(owner, action, input, access = "approval-required") {
    if (
      action === "request" ||
      action === "request-command" ||
      action === "request-batch" ||
      action === "request-direct-batch" ||
      action === "request-dc" ||
      action === "request-external" ||
      action === "request-agent"
    ) {
      const c = await grant(owner);
      requireAccess(c, access);
      if (action === "request" && !["analyze", "edit"].includes(input.kind))
        throw Error("Use the dedicated command request");
      return publicJob(
        await create(
          action === "request-command"
            ? { kind: "command", goal: input.goal, command: input }
            : action === "request-batch"
              ? { kind: "batch", goal: input.goal, files: input.files }
              : action === "request-direct-batch"
                ? { kind: "batch", goal: input.goal, directChanges: input.changes }
                : action === "request-dc"
                  ? { kind: "dc", goal: input.goal, tool: input.tool, args: input.args }
                  : action === "request-external"
                    ? {
                        kind: "external",
                        goal: input.goal,
                        server: input.server,
                        operation: input.operation,
                        tool: input.tool,
                        argumentsJson: input.argumentsJson,
                      }
                    : action === "request-agent"
                      ? {
                          kind: "agent",
                          goal: input.goal,
                          operation: input.operation,
                          argumentsJson: input.argumentsJson,
                        }
                      : input,
          owner,
          access,
        ),
      );
    }
    // Serialize access against profile and grant changes. Revocation affects
    // subsequent calls, but cannot retract a snapshot already delivered.
    return lock("admission", async () => {
      const c = await grant(owner);
      if (accessMode(c) === "full-access" && access !== "full-access")
        throw Error("Full Access OAuth session required");
      if (action === "external-servers") {
        if (c.provider !== MCP_MODE) throw Error("MCP Driven required");
        return externalServers(folder);
      }
      if (action === "agent-get" || action === "cancel-agent") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "agent" || job.mode !== MCP_MODE)
          throw Error("Agent job unavailable");
        if (action === "agent-get") return publicJob(job);
        requireAccess(c, access);
        if (job.phase !== "running_agent")
          throw Error("Only a running owned agent request can be cancelled");
        await atomicJSON(cancelFile(job.id), { requested: true });
        return { ...publicJob(job), cancelRequested: true };
      }
      if (action === "external-get" || action === "cancel-external") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "external" || job.mode !== MCP_MODE)
          throw Error("External MCP job unavailable");
        if (action === "external-get") return publicJob(job);
        requireAccess(c, access);
        if (job.phase !== "running_external")
          throw Error("Only a running owned external request can be cancelled");
        await atomicJSON(cancelFile(job.id), { requested: true });
        return { ...publicJob(job), cancelRequested: true };
      }
      if (action === "list" || action === "list-commands" || action === "list-dc")
        return (await list())
          .filter(
            (j) =>
              j.owner === owner &&
              j.profile === c.profile &&
              j.root === c.root &&
              (action === "list" || j.kind === (action === "list-dc" ? "dc" : "command")),
          )
          .map((j) => publicJob(j, accessMode(c) !== "full-access"));
      if (["dc-config", "dc-usage", "dc-history"].includes(action)) {
        if (c.provider !== MCP_MODE) throw Error("MCP Driven required");
        if (action === "dc-config")
          return {
            runtime: "desktop-commander",
            version: "0.3.5",
            workspace: ".",
            mode: MCP_MODE,
            telemetryEnabled: false,
            accessMode: accessMode(c),
            localApproval: accessMode(c) !== "full-access",
            outputReview: accessMode(c) !== "full-access",
            hostProcessScope: "owned-worker",
            maxHandles: 16,
            idleTimeoutMs: 300000,
            lifetimeMs: 900000,
          };
        const ownedJobs = (await list()).filter(
          (j) =>
            j.kind === "dc" && j.owner === owner && j.profile === c.profile && j.root === c.root,
        );
        if (action === "dc-usage") {
          const counts = {};
          for (const j of ownedJobs) counts[j.phase] = (counts[j.phase] ?? 0) + 1;
          return {
            totalRequests: ownedJobs.length,
            completed: counts.completed ?? 0,
            failed: counts.failed ?? 0,
            queued: counts.queued ?? 0,
            running: counts.running_dc ?? 0,
            rejected: counts.rejected ?? 0,
            cancelled: counts.cancelled ?? 0,
            sharedResults: ownedJobs.filter((j) => j.dcResultShared).length,
          };
        }
        const max = input.maxResults ?? 50;
        if (!Number.isInteger(max) || max < 1 || max > 100) throw Error("Invalid history limit");
        if (input.toolName !== undefined && typeof input.toolName !== "string")
          throw Error("Invalid tool filter");
        const since = input.since === undefined ? undefined : Date.parse(input.since);
        if (since !== undefined && !Number.isFinite(since))
          throw Error("Invalid history timestamp");
        return {
          calls: ownedJobs
            .filter(
              (j) =>
                (!input.toolName ||
                  j.dcRequest.tool === input.toolName ||
                  "t3_dc_" + j.dcRequest.tool === input.toolName) &&
                (since === undefined || Date.parse(j.updatedAt) >= since),
            )
            .slice(0, max)
            .map((j) => ({
              id: j.id,
              tool: j.dcRequest.tool,
              phase: j.phase,
              createdAt: j.createdAt,
              updatedAt: j.updatedAt,
              resultShared: !!j.dcResultShared,
            })),
        };
      }
      if (action === "dc-get") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "dc" || job.mode !== MCP_MODE)
          throw Error("DC job unavailable");
        return publicJob(job);
      }
      if (action === "command-get" || action === "cancel-command") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "command" || job.mode !== MCP_MODE)
          throw Error("Command job unavailable");
        if (action === "command-get") return publicJob(job);
        if (job.phase !== "running_command")
          throw Error("Only a running owned command can be cancelled");
        await atomicJSON(cancelFile(job.id), { requested: true });
        return { ...publicJob(job), cancelRequested: true };
      }
      if (action === "browse") {
        if (c.provider !== MCP_MODE) throw Error("MCP-driven mode required");
        return browse(c.root, input.path, relativeDirectory, relativeFile);
      }
      if (action === "get") return publicJob(owned(await get(input.id), c, owner));
      if (["batch-snapshot", "batch-submit-plan", "batch-submit-result"].includes(action)) {
        return lock(input.id, async () => {
          const job = owned(await get(input.id), c, owner);
          if (c.provider !== MCP_MODE || job.mode !== MCP_MODE || job.kind !== "batch")
            throw Error("MCP Driven batch required");
          if (job.automationId && !autoJob(job, c)) throw Error("Full Access grant changed");
          const expected =
            action === "batch-submit-plan"
              ? ["awaiting_remote_plan"]
              : action === "batch-submit-result"
                ? ["awaiting_remote_artifact"]
                : ["awaiting_remote_plan", "awaiting_remote_artifact"];
          if (
            job.postPending ||
            !expected.includes(job.phase) ||
            job.snapshotApprovedHash !== job.originalHash
          )
            throw Error("Local batch snapshot approval required");
          await assertFreshBatch(job, existingFile);
          if (action === "batch-snapshot") {
            const result = {
              id: job.id,
              goal: job.goal,
              phase: job.phase,
              sourceHash: job.originalHash,
              files: job.originals.map(({ file, sourceHash, text }) => ({
                file,
                sourceHash,
                text,
              })),
            };
            if (job.phase === "awaiting_remote_artifact") {
              if (planHash(job.plan) !== job.approvedPlanHash)
                throw Error("Approved batch plan changed");
              Object.assign(result, { plan: job.plan, planHash: job.approvedPlanHash });
            }
            return result;
          }
          if (action === "batch-submit-plan") {
            if (input.sourceHash !== job.originalHash) throw Error("Stale batch snapshot");
            const plan = normalizePlan(input.plan);
            return publicJob(
              await update(job, "awaiting_plan", { plan, planHash: planHash(plan) }),
            );
          }
          return publicJob(await update(job, "awaiting_review", batchArtifact(job, input)));
        });
      }
      if (action === "commander-search") {
        const ids = input.ids;
        if (
          !Array.isArray(ids) ||
          ids.length < 1 ||
          ids.length > 8 ||
          ids.some((id) => typeof id !== "string" || !ID.test(id)) ||
          new Set(ids).size !== ids.length
        )
          throw Error("Use 1-8 distinct approved job IDs");
        return withJobLocks([...ids].sort(), async () => {
          const snapshots = [];
          for (const id of ids) snapshots.push(await approvedSnapshot(await get(id), c, owner));
          return searchSnapshots(snapshots, input);
        });
      }
      if (action === "commander-read-lines" || action === "commander-suggest") {
        return lock(input.id, async () => {
          const snap = await approvedSnapshot(await get(input.id), c, owner);
          if (input.sourceHash !== snap.sourceHash) throw Error("Stale source hash");
          const { text, ...meta } = snap;
          const result =
            action === "commander-read-lines" ? readLines(text, input) : suggestMatch(text, input);
          return { ...meta, ...result };
        });
      }
      if (!["snapshot", "submit-plan", "submit-result"].includes(action))
        throw Error("Unsupported remote operation");
      return lock(input.id, async () => {
        const job = owned(await get(input.id), c, owner);
        if (
          c.provider !== MCP_MODE ||
          job.mode !== MCP_MODE ||
          !["analyze", "edit"].includes(job.kind)
        )
          throw Error("MCP-driven file task required");
        if (job.automationId && !autoJob(job, c)) throw Error("Full Access grant changed");
        // Approval is recorded by the local controller, never set via MCP.
        const expected =
          action === "submit-plan"
            ? ["awaiting_remote_plan"]
            : action === "submit-result"
              ? ["awaiting_remote_artifact"]
              : ["awaiting_remote_plan", "awaiting_remote_artifact"];
        if (
          job.postPending ||
          !expected.includes(job.phase) ||
          job.snapshotApprovedHash !== job.originalHash ||
          typeof job.originalText !== "string" ||
          sha(job.originalText) !== job.originalHash
        )
          throw Error("Local approval is required");
        if ((await existingFile(job.root, job.file)).hash !== job.originalHash)
          throw Error("Source changed; create a new task");
        if (action === "snapshot") {
          const result = {
            id: job.id,
            file: job.file,
            kind: job.kind,
            goal: job.goal,
            sourceHash: job.originalHash,
            text: job.originalText,
            phase: job.phase,
          };
          if (job.phase === "awaiting_remote_artifact") {
            if (planHash(job.plan) !== job.approvedPlanHash) throw Error("Approved plan changed");
            Object.assign(result, { plan: job.plan, planHash: job.approvedPlanHash });
          }
          return result;
        }
        if (action === "submit-plan") {
          if (input.sourceHash !== job.originalHash) throw Error("Stale source");
          const plan = normalizePlan(input.plan);
          return publicJob(await update(job, "awaiting_plan", { plan, planHash: planHash(plan) }));
        }
        const artifact = artifactFor(job, input);
        return publicJob(
          await update(job, job.kind === "analyze" ? "completed" : "awaiting_review", artifact),
        );
      });
    });
  }
  // Wait only for locally authorized automation, without holding the admission
  // lock. Slow/long-running work still returns a job ID for later polling.
  async function waitForAutomatic(owner, job, access, signal, waitMs = 12000) {
    if (job.accessMode !== "full-access" || access !== "full-access") return job;
    const until = Date.now() + waitMs;
    while (!signal?.aborted && Date.now() < until) {
      const c = await grant(owner);
      const current = owned(await get(job.id), c, owner);
      if (!autoJob(current, c)) throw Error("Full Access grant changed");
      if (
        !current.postPending &&
        (TERMINAL.has(current.phase) ||
          ["awaiting_remote_plan", "awaiting_remote_artifact"].includes(current.phase))
      )
        return publicJob(current);
      await new Promise((r) => setTimeout(r, 100));
    }
    if (signal?.aborted) throw Error("MCP wait cancelled");
    const c = await grant(owner),
      current = owned(await get(job.id), c, owner);
    if (!autoJob(current, c)) throw Error("Full Access grant changed");
    return publicJob(current);
  }
  return {
    folder,
    config,
    saveConfig: (c) => lock("admission", () => atomicJSON(configFile, c)),
    get,
    list,
    create,
    update,
    lock,
    remote,
    waitForAutomatic,
    cancelRequested,
    clearCancel,
    recoverDeadLocks,
  };
}
