/** Local private job journal. Only the local controller can grant automation or advance approvals. */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import * as NodeAsyncHooks from "node:async_hooks";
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
import { securityAudit } from "./agent-state.mjs";
import { historyRecordJob } from "./conversation-history.mjs";
export const MAX_FILE = 24 * 1024;
export const MAX_JOBS = 100;
const MAX_FULL_ACCESS_JOBS = 256;
const MAX_ARCHIVED_JOBS = 4096;
const JOURNAL_SCAN_CONCURRENCY = 64;
const ADMISSION_TIMEOUT_MS = 2500;
const MAX_LOCAL_ADMISSION_WAITERS = 128;
const admissionQueues = new Map();
const journalBusy = () => Object.assign(Error("Journal busy"), { code: "EEXIST" });
// FIFO per canonical journal within this process. Only the head competes
// for the existing durable interprocess file lock. The original total
// deadline and fail-closed busy semantics remain in effect.
function admissionTurn(folder, deadline) {
  return new Promise((resolve, reject) => {
    if (Date.now() >= deadline) {
      reject(journalBusy());
      return;
    }
    let queue = admissionQueues.get(folder);
    if (!queue) {
      queue = { waiters: [] };
      admissionQueues.set(folder, queue);
      resolve(admissionRelease(folder, queue));
      return;
    }
    if (queue.waiters.length >= MAX_LOCAL_ADMISSION_WAITERS) {
      reject(journalBusy());
      return;
    }
    const waiter = { resolve, reject, deadline, timer: null };
    waiter.timer = setTimeout(
      () => {
        const index = queue.waiters.indexOf(waiter);
        if (index < 0) return;
        queue.waiters.splice(index, 1);
        reject(journalBusy());
      },
      Math.max(0, deadline - Date.now()),
    );
    queue.waiters.push(waiter);
  });
}
function admissionRelease(folder, queue) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    while (queue.waiters.length) {
      const next = queue.waiters.shift();
      clearTimeout(next.timer);
      if (Date.now() >= next.deadline) {
        next.reject(journalBusy());
        continue;
      }
      next.resolve(admissionRelease(folder, queue));
      return;
    }
    if (admissionQueues.get(folder) === queue) admissionQueues.delete(folder);
  };
}

const TERMINAL = new Set(["completed", "failed", "blocked", "rejected", "cancelled"]);
const OBSERVED_RUNNING = new Set([
  "planning",
  "generating",
  "validating",
  "applying",
  "running_command",
  "running_dc",
  "running_external",
  "running_agent",
]);
export const accessMode = (c) =>
  c?.accessMode === "full-access" &&
  typeof c.fullAccessGrant === "string" &&
  ID.test(c.fullAccessGrant) &&
  c.provider === MCP_MODE &&
  !!c.remoteSession
    ? "full-access"
    : "approval-required";
// The legacy primary grant stays readable for older local integrations. Each
// additional session receives a separate profile and automation epoch. Never
// resolve a remote operation against the primary grant of a different owner.
export const MAX_REMOTE_GRANTS = 8;
export function grantViews(config) {
  if (!config || config.securityPaused === true) return [];
  const { additionalGrants, ...base } = config;
  const views = base.remoteSession ? [base] : [];
  if (additionalGrants === undefined) return views;
  if (
    !Array.isArray(additionalGrants) ||
    additionalGrants.length >= MAX_REMOTE_GRANTS ||
    !base.remoteSession ||
    base.provider !== MCP_MODE
  )
    throw Error("Invalid additional workspace grants");
  const owners = new Set(views.map((v) => v.remoteSession));
  const profiles = new Set(views.map((v) => v.profile));
  for (const row of additionalGrants) {
    if (
      !row ||
      typeof row.remoteSession !== "string" ||
      !row.remoteSession ||
      row.remoteSession.length > 256 ||
      owners.has(row.remoteSession) ||
      !ID.test(row.profile ?? "") ||
      profiles.has(row.profile) ||
      !["approval-required", "full-access"].includes(row.accessMode) ||
      (row.accessMode === "full-access"
        ? !ID.test(row.fullAccessGrant ?? "")
        : row.fullAccessGrant !== null)
    )
      throw Error("Invalid additional workspace grant");
    owners.add(row.remoteSession);
    profiles.add(row.profile);
    views.push({
      ...base,
      remoteSession: row.remoteSession,
      profile: row.profile,
      accessMode: row.accessMode,
      fullAccessGrant: row.fullAccessGrant,
    });
  }
  return views;
}
export const grantConfig = (config, owner) =>
  owner ? grantViews(config).find((v) => v.remoteSession === owner) : undefined;
export function autoJob(job, config) {
  const c = grantConfig(config, job?.owner);
  return (
    job?.kind !== "external" &&
    accessMode(c) === "full-access" &&
    job.automationId === c.fullAccessGrant &&
    job.profile === c.profile &&
    job.root === c.root &&
    job.mode === MCP_MODE
  );
}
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
async function syncDirectory(folder) {
  const dir = await fs.open(folder, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
export async function atomicJSON(file, data) {
  const payload = JSON.stringify(data);
  if (Buffer.byteLength(payload) > MAX_RECORD) throw Error("Harness record too large");
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    const fd = await fs.open(tmp, "wx", 0o600);
    try {
      await fd.writeFile(payload);
      await fd.sync();
    } finally {
      await fd.close();
    }
    await fs.rename(tmp, file);
    await syncDirectory(path.dirname(file));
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
    revision: job.revision ?? 0,
    ...(job.recoveryState ? { recoveryState: job.recoveryState } : {}),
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
    ...(includeOutput &&
    (job.automationId || job.agentResultShared) &&
    Array.isArray(job.agentProgress)
      ? { agentProgress: job.agentProgress }
      : {}),
    ...(includeOutput && job.agentResultShared && job.agentResult
      ? { agentResult: job.agentResult }
      : {}),
    ...(job.checkpointId ? { checkpointId: job.checkpointId } : {}),
    ...(job.hookEvidence ? { hookEvidence: job.hookEvidence } : {}),
    ...(job.postPending ? { postPending: true } : {}),
  };
}
// A historical receipt is deliberately metadata-only. A fresh grant never
// reauthorizes old commands, file names, artifacts or output.
function historicalJob(job) {
  return {
    id: job.id,
    goal: "Historical job",
    file: ".",
    kind: job.kind,
    phase: job.phase,
    updatedAt: job.updatedAt,
    revision: job.revision ?? 0,
    historical: true,
    ...(job.recoveryState ? { recoveryState: job.recoveryState } : {}),
  };
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
function requestIdentity(owner, root, key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
    throw Object.assign(Error("Invalid client request ID"), { code: "INVALID_REQUEST_ID" });
  const digest = sha(JSON.stringify([owner, root, key]));
  // The UUID-shaped identifier is derived from an opaque scope/key digest.
  // It is not authorization; every lookup still checks owner and workspace.
  return (
    digest.slice(0, 8) +
    "-" +
    digest.slice(8, 12) +
    "-8" +
    digest.slice(13, 16) +
    "-8" +
    digest.slice(17, 20) +
    "-" +
    digest.slice(20, 32)
  );
}
export async function createStore(folder) {
  if (!path.isAbsolute(folder)) throw Error("Absolute state directory required");
  await privateFolder(folder);
  const canonicalFolder = await fs.realpath(folder);
  const jobs = await privateFolder(path.join(folder, "jobs"));
  const archive = await privateFolder(path.join(folder, "archive"));
  const heldLocks = new NodeAsyncHooks.AsyncLocalStorage();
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
    const file = jobFile(id);
    let job;
    try {
      job = await readJSON(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      job = await readJSON(path.join(archive, path.basename(file)));
    }
    if (job.id !== id) throw Error("Harness record identity mismatch");
    return job;
  }
  async function list() {
    const result = [];
    const entries = (await fs.readdir(jobs)).filter(
      (entry) => entry.endsWith(".json") && ID.test(entry.slice(0, -5)),
    );
    // A full journal is rescanned for each admission. Larger bounded read
    // windows reduce per-window disk latency while preserving the lock deadline.
    // Every record still passes through get() and its identity validation.
    for (let offset = 0; offset < entries.length; offset += JOURNAL_SCAN_CONCURRENCY) {
      const settled = await Promise.allSettled(
        entries.slice(offset, offset + JOURNAL_SCAN_CONCURRENCY).map(async (entry) => {
          try {
            return await get(entry.slice(0, -5));
          } catch (e) {
            if (e.code !== "ENOENT") throw e;
            return undefined;
          }
        }),
      );
      for (const row of settled) {
        if (row.status === "rejected") throw row.reason;
        if (row.value !== undefined) result.push(row.value);
      }
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async function acquireLock(key, deadline = Date.now() + ADMISSION_TIMEOUT_MS) {
    if (key !== "admission" && key !== "runtime" && !ID.test(key)) throw Error("Invalid lock ID");
    const file = path.join(folder, "." + key + ".lock"),
      nonce = randomUUID();
    const candidate = path.join(folder, ".lock-candidate-" + nonce);
    if (key === "admission" && Date.now() >= deadline) throw journalBusy();
    const fd = await fs.open(candidate, "wx", 0o600);
    let stat;
    try {
      try {
        await fd.writeFile(JSON.stringify({ pid: process.pid, nonce }));
        await fd.sync();
        stat = await fd.stat();
      } finally {
        await fd.close();
      }
      // A crash can no longer leave an empty published lock.
      let checkedDeadOwner = false;
      for (;;) {
        if (key === "admission" && Date.now() >= deadline) throw journalBusy();
        try {
          await fs.link(candidate, file);
          break;
        } catch (error) {
          if (error.code !== "EEXIST" || key !== "admission" || Date.now() >= deadline) throw error;
          if (!checkedDeadOwner) {
            checkedDeadOwner = true;
            await recoverDeadLocks(key);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    } finally {
      await fs.unlink(candidate).catch(() => {});
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const current = await fs.lstat(file);
      if (current.dev !== stat.dev || current.ino !== stat.ino)
        throw Error("Harness lock ownership changed");
      await fs.unlink(file);
    };
  }
  async function lock(key, fn) {
    const deadline = Date.now() + ADMISSION_TIMEOUT_MS;
    const releaseTurn = key === "admission" ? await admissionTurn(canonicalFolder, deadline) : null;
    try {
      const release = await acquireLock(key, deadline);
      const lease = { active: true };
      try {
        const context = new Map(heldLocks.getStore());
        context.set(key, lease);
        return await heldLocks.run(context, fn);
      } finally {
        lease.active = false;
        await release();
      }
    } finally {
      releaseTurn?.();
    }
  }
  // Recover only new-format locks whose owning process is definitely dead.
  // A live PID, unknown legacy empty file, or reused PID is never removed.
  async function recoverDeadLocks(onlyKey) {
    for (const entry of await fs.readdir(folder)) {
      const key = entry.startsWith(".") && entry.endsWith(".lock") ? entry.slice(1, -5) : "";
      if (onlyKey && key !== onlyKey) continue;
      if (key !== "admission" && key !== "runtime" && !ID.test(key)) continue;
      const file = path.join(folder, entry),
        claim = file + ".recovery";
      let marker, fd;
      try {
        marker = await fs.open(claim, "wx", 0o600);
        fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = await fd.stat();
        if (
          !st.isFile() ||
          st.nlink > 2 ||
          st.nlink < 1 ||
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
        if (st.nlink === 2) {
          // Only the known publication candidate may be the second hardlink.
          const candidate = path.join(folder, ".lock-candidate-" + owner.nonce);
          const linked = await fs.lstat(candidate);
          if (linked.dev !== st.dev || linked.ino !== st.ino) continue;
          await fs.unlink(candidate);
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
  async function create(input, owner = null, access = "approval-required", clientRequestId) {
    return lock("admission", async () => {
      const base = await config();
      if (base?.securityPaused) throw Object.assign(Error("SAH security pause is active"), { code: "SECURITY_POLICY_DENIED" });
      if (!base?.root || !base.provider || !base.model)
        throw Error("Configure the harness locally first");
      const c = owner === null ? base : grantConfig(base, owner);
      if (owner !== null) {
        if (!c) throw Error("Remote harness access not granted");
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
      let command = null;
      if (input.kind === "command") {
        try { command = normalizeCommand(input.command, commandDirectory); }
        catch (e) {
          if (e?.code === "SECURITY_POLICY_DENIED")
            await securityAudit(folder, { root: c.root, owner }, "command", "denied").catch(() => {});
          throw e;
        }
      }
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
      let externalRequest = null;
      if (input.kind === "external") {
        try { externalRequest = await normalizeExternalRequest(folder, input); }
        catch (e) {
          if (e?.code === "SECURITY_POLICY_DENIED")
            await securityAudit(folder, { root: c.root, owner }, "external-arguments", "denied", e.findings).catch(() => {});
          throw e;
        }
      }
      const agentRequest = input.kind === "agent" ? normalizeAgentRequest(input) : null;
      const file =
        dcRequest || externalRequest || agentRequest
          ? "."
          : command
            ? command.cwd
            : files
              ? files[0]
              : relativeFile(input.file);
      // External tools are an independent data-transfer boundary. A workspace
      // Full Access grant never substitutes for exact per-request host approval.
      const automatic = owner !== null && accessMode(c) === "full-access" && input.kind !== "external";
      const normalized = {
        kind: input.kind,
        goal: input.goal.trim(),
        file,
        command,
        files,
        directChanges,
        dcRequest,
        externalRequest,
        agentRequest,
      };
      const requestHash = sha(
        JSON.stringify(
          canonical({
            ...normalized,
            agentRequest: agentRequest
              ? { ...agentRequest, argumentsJson: JSON.parse(agentRequest.argumentsJson) }
              : null,
            externalRequest: externalRequest?.argumentsJson
              ? { ...externalRequest, argumentsJson: JSON.parse(externalRequest.argumentsJson) }
              : externalRequest,
          }),
        ),
      );
      const id =
        clientRequestId === undefined
          ? randomUUID()
          : requestIdentity(owner, c.root, clientRequestId);
      if (clientRequestId !== undefined) {
        let prior;
        try {
          prior = await get(id);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        if (prior) {
          if (prior.owner !== owner || prior.root !== c.root || prior.requestHash !== requestHash)
            throw Object.assign(Error("Client request ID conflicts with an earlier request"), {
              code: "IDEMPOTENCY_CONFLICT",
            });
          return prior;
        }
      }
      const records = await list(),
        limit = MAX_FULL_ACCESS_JOBS;
      if (!automatic && records.filter((j) => !j.automationId).length >= MAX_JOBS)
        throw Object.assign(Error("Supervised job journal is full"), { code: "JOURNAL_FULL" });
      if (records.length >= limit) {
        const needed = records.length - limit + 1;
        const candidates = records
          .filter(
            (j) =>
              j.automationId &&
              TERMINAL.has(j.phase) &&
              !j.postPending &&
              !["needs_reapproval", "needs_reconciliation"].includes(j.recoveryState),
          )
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
        const archivedCount = (await fs.readdir(archive)).filter((n) => n.endsWith(".json")).length;
        if (archivedCount + needed > MAX_ARCHIVED_JOBS || candidates.length < needed)
          throw Object.assign(Error("Job journal is full; acknowledged jobs are retained"), {
            code: "JOURNAL_FULL",
          });
        let moved = 0;
        for (const candidate of candidates) {
          try {
            await lock(candidate.id, async () => {
              const fresh = await readJSON(jobFile(candidate.id));
              if (
                !TERMINAL.has(fresh.phase) ||
                fresh.postPending ||
                !fresh.automationId ||
                ["needs_reapproval", "needs_reconciliation"].includes(fresh.recoveryState)
              )
                return;
              const target = path.join(archive, path.basename(jobFile(fresh.id)));
              // Never overwrite a retained receipt.
              try {
                await fs.lstat(target);
                throw Error("Archive identity conflict");
              } catch (error) {
                if (error.code !== "ENOENT") throw error;
              }
              await fs.rename(jobFile(fresh.id), target);
              await syncDirectory(archive);
              await syncDirectory(jobs);
              moved++;
            });
          } catch (error) {
            if (!["EEXIST", "ENOENT"].includes(error.code)) throw error;
          }
          if (moved === needed) break;
        }
        if (moved !== needed)
          throw Object.assign(Error("Job journal is busy or full"), { code: "JOURNAL_FULL" });
      }
      const time = new Date().toISOString();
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
        revision: 0,
        durabilityVersion: 1,
        requestHash,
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
  const localResume = Symbol("local resume");
  async function update(job, phase, patch = {}, permission) {
    if (!heldLocks.getStore()?.get(job.id)?.active)
      return lock(job.id, () => update(job, phase, patch, permission));
    // Compare with the current persisted revision while holding the job lock.
    // Only active records can be updated; archive entries are immutable.
    const current = await readJSON(jobFile(job.id));
    if (current.id !== job.id || (current.revision ?? 0) !== (job.revision ?? 0))
      throw Object.assign(Error("Stale job revision"), { code: "STALE_REVISION" });
    if (
      TERMINAL.has(current.phase) &&
      phase !== current.phase &&
      permission !== localResume &&
      !(
        current.postPending &&
        phase === "blocked" &&
        patch.recoveryState === "needs_reconciliation"
      )
    )
      throw Error("Terminal job cannot be replayed");
    const at = new Date().toISOString();
    const next = {
      ...current,
      ...patch,
      phase,
      revision: (current.revision ?? 0) + 1,
      updatedAt: at,
      events: [...current.events, { phase, at }].slice(-40),
    };
    // Operational timing is part of the same durable revision as the outcome.
    // Later result sharing, polling and recovery review never rewrite it.
    if (!next.observedStartedAt && (OBSERVED_RUNNING.has(phase) || next.postPending))
      next.observedStartedAt = at;
    if (
      TERMINAL.has(phase) &&
      !next.postPending &&
      !next.observedFinishedAt &&
      (!TERMINAL.has(current.phase) || current.postPending)
    )
      next.observedFinishedAt = at;
    if (permission === localResume && phase === "queued") {
      delete next.observedStartedAt;
      delete next.observedFinishedAt;
    }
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
  // Host-only: the controller must verify fresh local authorization.
  // A completed, interrupted, hooked or legacy job is never eligible.
  async function resumeUnstarted(id, expectedRevision, owner, profile, grantId) {
    return lock("admission", () =>
      lock(id, async () => {
        const c = grantConfig(await config(), owner),
          job = await readJSON(jobFile(id));
        if (
          !c ||
          accessMode(c) !== "full-access" ||
          c.remoteSession !== owner ||
          c.profile !== profile ||
          c.fullAccessGrant !== grantId ||
          job.owner !== owner ||
          job.root !== c.root ||
          job.mode !== MCP_MODE
        )
          throw Error("Current local Full Access grant required for recovery");
        if (job.revision !== expectedRevision) throw Error("Stale job revision");
        if (
          job.kind === "external" ||
          job.durabilityVersion !== 1 ||
          job.phase !== "blocked" ||
          job.recoveryState !== "needs_reapproval" ||
          job.postPending ||
          job.hookEvidence ||
          !job.events.every((e) => ["queued", "blocked"].includes(e.phase))
        )
          throw Error(
            "Only a proven never-started job can resume; otherwise reconciliation is required",
          );
        return publicJob(
          await update(
            job,
            "queued",
            {
              profile: c.profile,
              automationId: c.fullAccessGrant,
              recoveryState: undefined,
              error: undefined,
            },
            localResume,
          ),
        );
      }),
    );
  }
  // Local review closes recovery without asserting the original effects succeeded.
  async function acknowledgeRecovery(id, expectedRevision) {
    return lock("admission", () =>
      lock(id, async () => {
        const job = await readJSON(jobFile(id)),
          c = await config();
        if (
          job.id !== id ||
          job.root !== c?.root ||
          job.revision !== expectedRevision ||
          !TERMINAL.has(job.phase) ||
          job.postPending ||
          !["needs_reapproval", "needs_reconciliation"].includes(job.recoveryState)
        )
          throw Error("Recovery review is stale or unavailable in this workspace");
        return update(job, job.phase, {
          recoveryState: "reviewed_no_replay",
          recoveryReviewedAt: new Date().toISOString(),
        });
      }),
    );
  }
  async function grant(owner) {
    const c = grantConfig(await config(), owner);
    if (!c) throw Error("Remote harness access not granted");
    return c;
  }
  function owned(job, c, owner) {
    if (job.owner !== owner || job.profile !== c.profile || job.root !== c.root)
      throw Error("Job unavailable in this profile");
    return job;
  }
  const jobUnavailable = () =>
    Object.assign(Error("Job unavailable in this profile"), { code: "JOB_UNAVAILABLE" });
  function receipt(job, c, owner, includeHistorical = false) {
    if (job.owner !== owner || job.root !== c.root) throw jobUnavailable();
    if (job.profile !== c.profile || (job.automationId && !autoJob(job, c))) {
      if (!includeHistorical) throw jobUnavailable();
      return historicalJob(job);
    }
    return publicJob(job);
  }
  async function cancelJob(job, c, owner, access, running) {
    requireAccess(c, access);
    if (job.phase === "queued") {
      try {
        return await lock(job.id, async () => {
          const fresh = owned(await get(job.id), c, owner);
          if (fresh.phase !== "queued" || fresh.postPending)
            throw Error("Job started; poll before cancelling");
          return publicJob(
            await update(fresh, "cancelled", { recoveryState: "cancelled_before_start" }),
          );
        });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        job = owned(await get(job.id), c, owner);
      }
    }
    if (job.phase !== running)
      throw Error("Only a queued or running owned request can be cancelled");
    await atomicJSON(cancelFile(job.id), { requested: true });
    return { ...publicJob(job), cancelRequested: true };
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
      const job = await create(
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
        input.clientRequestId,
      );
      // The grant may change between admission and delivery. No historical
      // artifacts are implicitly disclosed, even to the same OAuth owner.
      const current = grantConfig(await config(), owner);
      if (
        !current ||
        current.root !== job.root ||
        current.profile !== job.profile ||
        (job.automationId && !autoJob(job, current))
      )
        return historicalJob(job);
      return publicJob(job);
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
      if (["get", "agent-get", "external-get", "dc-get", "command-get"].includes(action)) {
        let job;
        try {
          job = await get(input.id);
        } catch (error) {
          if (error.code === "ENOENT" || !ID.test(input.id ?? "")) throw jobUnavailable();
          throw error;
        }
        const kinds = {
          "agent-get": "agent",
          "external-get": "external",
          "dc-get": "dc",
          "command-get": "command",
        };
        if (
          action !== "get" &&
          (c.provider !== MCP_MODE || job.mode !== MCP_MODE || job.kind !== kinds[action])
        )
          throw jobUnavailable();
        return receipt(job, c, owner, input.includeHistorical === true);
      }
      if (action === "cancel-agent") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "agent" || job.mode !== MCP_MODE)
          throw Error("Agent job unavailable");
        return cancelJob(job, c, owner, access, "running_agent");
      }
      if (action === "cancel-external") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "external" || job.mode !== MCP_MODE)
          throw Error("External MCP job unavailable");
        return cancelJob(job, c, owner, access, "running_external");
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
      if (action === "cancel-command") {
        const job = owned(await get(input.id), c, owner);
        if (c.provider !== MCP_MODE || job.kind !== "command" || job.mode !== MCP_MODE)
          throw Error("Command job unavailable");
        return cancelJob(job, c, owner, access, "running_command");
      }
      if (action === "browse") {
        if (c.provider !== MCP_MODE) throw Error("MCP-driven mode required");
        return browse(c.root, input.path, relativeDirectory, relativeFile);
      }
      if (["batch-snapshot", "batch-submit-plan", "batch-submit-result"].includes(action)) {
        return lock(input.id, async () => {
          const job = owned(await get(input.id), c, owner);
          if (c.provider !== MCP_MODE || job.mode !== MCP_MODE || job.kind !== "batch")
            throw Error("MCP Driven batch required");
          if (job.automationId && !autoJob(job, c)) throw Error("Full Access grant changed");
          const submissionHash =
            action === "batch-snapshot" ? undefined : sha(JSON.stringify(canonical(input)));
          if (submissionHash) {
            requireAccess(c, access);
            const prior = job.submissionReceipts?.[action];
            if (prior) {
              if (prior !== submissionHash)
                throw Object.assign(Error("Stage submission conflicts with an earlier receipt"), {
                  code: "IDEMPOTENCY_CONFLICT",
                });
              return publicJob(job);
            }
          }
          const submissionReceipts = submissionHash
            ? { ...job.submissionReceipts, [action]: submissionHash }
            : job.submissionReceipts;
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
              await update(job, "awaiting_plan", {
                plan,
                planHash: planHash(plan),
                submissionReceipts,
              }),
            );
          }
          return publicJob(
            await update(job, "awaiting_review", {
              ...batchArtifact(job, input),
              submissionReceipts,
            }),
          );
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
        const submissionHash =
          action === "snapshot" ? undefined : sha(JSON.stringify(canonical(input)));
        if (submissionHash) {
          requireAccess(c, access);
          const prior = job.submissionReceipts?.[action];
          if (prior) {
            if (prior !== submissionHash)
              throw Object.assign(Error("Stage submission conflicts with an earlier receipt"), {
                code: "IDEMPOTENCY_CONFLICT",
              });
            return publicJob(job);
          }
        }
        const submissionReceipts = submissionHash
          ? { ...job.submissionReceipts, [action]: submissionHash }
          : job.submissionReceipts;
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
          return publicJob(
            await update(job, "awaiting_plan", {
              plan,
              planHash: planHash(plan),
              submissionReceipts,
            }),
          );
        }
        const artifact = artifactFor(job, input);
        return publicJob(
          await update(job, job.kind === "analyze" ? "completed" : "awaiting_review", {
            ...artifact,
            submissionReceipts,
          }),
        );
      });
    });
  }
  // Wait only for locally authorized automation, without holding the admission
  // lock. Slow/long-running work still returns a job ID for later polling.
  async function waitForAutomatic(owner, job, access, signal, waitMs = 12000) {
    if (
      job.historical ||
      job.accessMode !== "full-access" ||
      access !== "full-access" ||
      signal?.aborted ||
      waitMs === 0
    )
      return job;
    const until = Date.now() + waitMs;
    async function readCurrent() {
      const c = grantConfig(await config(), owner);
      if (!c) return historicalJob(job);
      const current = await get(job.id);
      if (current.owner !== owner || current.root !== c.root || !autoJob(current, c))
        return historicalJob(job);
      return publicJob(current);
    }
    try {
      while (!signal?.aborted && Date.now() < until) {
        const current = await readCurrent();
        if (
          current.historical ||
          (!current.postPending &&
            (TERMINAL.has(current.phase) ||
              ["awaiting_remote_plan", "awaiting_remote_artifact"].includes(current.phase)))
        )
          return current;
        await new Promise((r) => setTimeout(r, Math.min(100, Math.max(0, until - Date.now()))));
      }
      return signal?.aborted ? job : await readCurrent();
    } catch {
      // Submission was already persisted. Poll the returned ID rather than
      // reporting a failed submission and inviting a duplicate execution.
      return job;
    }
  }
  return {
    folder,
    config,
    saveConfig: (c) => lock("admission", () => atomicJSON(configFile, c)),
    get,
    list,
    // Host-level capacity only; do not read archived job payloads on refresh.
    capacity: async () => ({
      active: (await fs.readdir(jobs)).filter((n) => n.endsWith(".json") && ID.test(n.slice(0, -5)))
        .length,
      activeLimit: MAX_FULL_ACCESS_JOBS,
      archived: (await fs.readdir(archive)).filter(
        (n) => n.endsWith(".json") && ID.test(n.slice(0, -5)),
      ).length,
      archiveLimit: MAX_ARCHIVED_JOBS,
    }),
    create,
    update,
    lock,
    remote,
    waitForAutomatic,
    cancelRequested,
    clearCancel,
    recoverDeadLocks,
    acquireRuntime: () => acquireLock("runtime"),
    resumeUnstarted,
    acknowledgeRecovery,
  };
}
