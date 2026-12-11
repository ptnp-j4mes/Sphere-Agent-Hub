import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  createStore,
  existingFile,
  sha,
  MAX_FILE,
  relativeDirectory,
  commandDirectory,
  accessMode,
  autoJob,
  grantViews,
  grantConfig,
  MAX_REMOTE_GRANTS,
} from "./store.mjs";
import { PROVIDERS, generate } from "./models.mjs";
import { MCP_MODE, MCP_MODEL, planHash } from "./mcp-driven.mjs";
import { commitReviewedText } from "./commander/engine.mjs";
import { prepareCommand, runPreparedCommand } from "./process-runner.mjs";
import {
  captureBatch,
  assertFreshBatch,
  verifyProposals,
  applyReviewedBatch,
  directBatchArtifact,
} from "./batch.mjs";
import { prepareDcRequest } from "./dc-policy.mjs";
import { createDcGateway, DcSessionError } from "./dc-worker.mjs";
import {
  createExternalGateway,
  prepareExternalRequest,
  normalizeExternalRequest,
} from "./external-mcp.mjs";
import { prepareAgentRequest, runAgentOperation } from "./agent-runtime.mjs";
import { loadHooks, hookContext, runHooks, recordSessionEvent } from "./agent-hooks.mjs";
import { saveCheckpoint, securityAudit } from "./agent-state.mjs";
import {
  captureHistoryStage,
  finishHistoryStage,
  historyRecordJob,
} from "./conversation-history.mjs";
import { collectJournal, runtimeEvidence } from "./runtime-observability.mjs";
const exec = promisify(execFile);
const RUNNING = new Set([
  "planning",
  "generating",
  "validating",
  "applying",
  "running_command",
  "running_dc",
  "running_external",
  "running_agent",
]);
const TERMINAL = new Set(["completed", "failed", "rejected", "blocked", "cancelled"]);
const AUTH_UNAVAILABLE = "AUTH_UNAVAILABLE";
// Bound the entire async operation, not only its final HTTP request.
// The abort signal prevents a late authorization result from starting a request.
export async function withDeadline(operation, ms) {
  const abort = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(abort.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = Object.assign(Error("Operation timed out"), { code: "DEADLINE_EXCEEDED" });
          reject(error);
          abort.abort(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function validConfig(input) {
  if (
    input.provider !== MCP_MODE &&
    (!PROVIDERS.includes(input.provider) ||
      typeof input.model !== "string" ||
      !input.model.trim() ||
      input.model.length > 160 ||
      /[\r\n\0]/.test(input.model))
  )
    throw Error("Select a provider and exact model ID");
  if (!path.isAbsolute(input.root) || input.root === "/" || input.root === os.homedir())
    throw Error("Choose a dedicated workspace directory");
  return input;
}
export async function qualityGate(file, content) {
  if (
    typeof content !== "string" ||
    content.includes("\0") ||
    Buffer.byteLength(content) > MAX_FILE
  )
    return { name: "bounded UTF-8", passed: false };
  const ext = path.extname(file).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(content);
      return { name: "JSON parse", passed: true };
    } catch {
      return { name: "JSON parse", passed: false };
    }
  }
  if ([".md", ".txt"].includes(ext)) return { name: "bounded UTF-8 text", passed: true };
  if ([".ts", ".tsx", ".mts", ".cts", ".jsx"].includes(ext)) {
    try {
      const require = createRequire(import.meta.url);
      let ts;
      try {
        ts = require("./vendor/typescript.cjs");
      } catch (e) {
        if (e.code !== "MODULE_NOT_FOUND") throw e;
        ts = require("typescript");
      }
      const parsed = ts.createSourceFile(
        path.basename(file),
        content,
        ts.ScriptTarget.Latest,
        true,
      );
      return { name: "TypeScript syntax parse", passed: parsed.parseDiagnostics.length === 0 };
    } catch {
      return { name: "TypeScript syntax parse unavailable", passed: false };
    }
  }
  if (![".js", ".mjs", ".cjs"].includes(ext))
    return { name: "No supported syntax gate for " + ext, passed: false };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "t3-harness-gate-"));
  try {
    const target = path.join(dir, ext === ".js" ? "candidate.mjs" : "candidate" + ext);
    await fs.writeFile(target, content, { mode: 0o600 });
    // Node syntax checking does not execute the candidate file. In packaged
    // Electron, use the application's own Node runtime, not a separate CLI.
    await exec(process.execPath, ["--check", target], {
      timeout: 10000,
      maxBuffer: 16384,
      env: { PATH: "/usr/bin:/bin", HOME: dir, ELECTRON_RUN_AS_NODE: "1" },
    });
    return { name: "Node syntax check", passed: true };
  } catch {
    return { name: "Node syntax check", passed: false };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
export async function createHarness(options) {
  const store = await createStore(options.folder);
  await store.recoverDeadLocks();
  const releaseRuntime = await store.acquireRuntime();
  try {
    return await createHarnessWithLease(options, store, releaseRuntime);
  } catch (error) {
    await releaseRuntime();
    throw error;
  }
}
async function createHarnessWithLease(
  {
    folder,
    runtimeDir,
    model = generate,
    unseal = () => "",
    seal = () => {
      throw Error("No secure key storage");
    },
    gate = qualityGate,
    dcRuntimeDir,
    dcArchive,
    authorizeFullAccess = async () => false,
    authorizeRemoteSession,
    authorizationTimeoutMs = 10000,
    skillHome,
    agentDecide,
  },
  store,
  releaseRuntime,
) {
  let active = null,
    changing = false,
    closed = false,
    autoTick = null,
    retryAt = 0,
    lastWarningAt = 0,
    lastWarningCode = null,
    closePromise = null;
  const startedAt = new Date().toISOString();
  const scheduler = {
    state: "starting",
    startedAt,
    heartbeatAt: startedAt,
    lastTickAt: null,
    lastSuccessAt: null,
    error: null,
  };
  const timestamp = () => new Date().toISOString();
  function schedulerState(state, error = null) {
    scheduler.state = state;
    scheduler.error = error;
    if (error) {
      const now = Date.now();
      if (lastWarningCode !== state || now - lastWarningAt >= 30000) {
        // Fixed local diagnostics only: never log OAuth credentials, paths or request contents.
        console.warn("[T3 Harness Scheduler]", state, error);
        lastWarningAt = now;
        lastWarningCode = state;
      }
    }
  }
  async function verifyFullAccess(id) {
    return verifyAuthorization(authorizeFullAccess, id);
  }
  async function verifyAuthorization(authorizer, id) {
    try {
      const allowed = await withDeadline(
        (signal) => authorizer(id, signal),
        authorizationTimeoutMs,
      );
      if (typeof allowed !== "boolean") throw Error("Invalid authorization response");
      return allowed;
    } catch {
      throw Object.assign(
        Error(
          "Full Access authorization temporarily unavailable; retry after connection recovers.",
        ),
        { code: AUTH_UNAVAILABLE },
      );
    }
  }
  // Each live grant owns its worker and process handles. Stages are still
  // serialized globally; switching clients does not destroy their handles.
  function scopedGateway(factory) {
    const gateways = new Map();
    return {
      async call(job, ...args) {
        await guard(job);
        const key = JSON.stringify([job.owner, job.profile, job.root]);
        if (!gateways.has(key)) {
          if (gateways.size >= MAX_REMOTE_GRANTS) throw Error("Workspace worker limit reached");
          gateways.set(key, { owner: job.owner, gateway: factory() });
        }
        return gateways.get(key).gateway.call(job, ...args);
      },
      async close(owner) {
        const entries = [...gateways].filter(
          ([, entry]) => owner === undefined || entry.owner === owner,
        );
        for (const [key] of entries) gateways.delete(key);
        await Promise.all(entries.map(([, entry]) => entry.gateway.close()));
      },
    };
  }
  const dc = scopedGateway(() =>
    createDcGateway({ runtimeDir: dcRuntimeDir, archive: dcArchive, guard }),
  );
  const external = scopedGateway(() =>
    createExternalGateway({
      runtimeDir: dcRuntimeDir,
      archive: dcArchive,
      folder,
      guard: async (job) => {
        await guard(job);
        if (await store.cancelRequested(job.id)) throw Error("External MCP request cancelled");
      },
    }),
  );
  function withGrants(config, views, emptyProfile = config.profile) {
    const { additionalGrants: _old, ...base } = config;
    const fields = (g) => ({
      remoteSession: g.remoteSession,
      profile: g.profile,
      accessMode: accessMode(g),
      fullAccessGrant: g.fullAccessGrant ?? null,
    });
    return views.length
      ? {
          ...base,
          ...fields(views[0]),
          ...(views.length > 1 ? { additionalGrants: views.slice(1).map(fields) } : {}),
        }
      : {
          ...base,
          remoteSession: null,
          profile: emptyProfile,
          accessMode: "approval-required",
          fullAccessGrant: null,
        };
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Keep a bounded original observation window for live DC process handles.
  // This does not start a watcher, poll a process, or change DC authorization.
  const historyProcesses = new Map();
  const historyProcessKey = (job, pid) => JSON.stringify([job.owner, job.profile, job.root, pid]);
  async function recordHistoryExecution(result, snapshot) {
    const observed = await withDeadline(
      (signal) => finishHistoryStage(snapshot, signal),
      2500,
    ).catch(() => ({ scope: "unavailable", limited: true, changes: [] }));
    try {
      historyRecordJob(folder, result, observed);
    } catch {}
    if (result.kind !== "dc" || !result.dcResult || result.dcResult.isError) return;
    let state;
    try {
      state = JSON.parse(result.dcResult.structuredJson);
    } catch {
      return;
    }
    const tool = result.dcRequest?.tool,
      pid = state.pid ?? result.dcRequest?.args?.pid;
    if (!Number.isSafeInteger(pid) || pid === 0) return;
    const key = historyProcessKey(result, pid),
      finished =
        state.isComplete === true ||
        Number.isInteger(state.exitCode) ||
        [
          "finished",
          "completed",
          "cancelled",
          "stopped",
          "failed",
          "terminated",
          "exited",
        ].includes(state.status) ||
        ["force_terminate", "kill_process"].includes(tool);
    for (const [k, entry] of historyProcesses)
      if (Date.now() - entry.at > 30 * 60 * 1000) historyProcesses.delete(k);
    if (tool === "start_process") {
      if (!finished && snapshot && snapshot.scope !== "unavailable") {
        historyProcesses.set(key, { job: result, snapshot, at: Date.now() });
        while (historyProcesses.size > 16)
          historyProcesses.delete(historyProcesses.keys().next().value);
      }
      return;
    }
    const entry = historyProcesses.get(key);
    if (
      !entry ||
      !["read_process_output", "interact_with_process", "force_terminate", "kill_process"].includes(
        tool,
      )
    )
      return;
    const cumulative = await withDeadline(
      (signal) => finishHistoryStage(entry.snapshot, signal),
      2500,
    ).catch(() => ({ scope: "unavailable", limited: true, changes: [] }));
    if (cumulative) cumulative.scope = "dc-process-lifetime:" + cumulative.scope;
    try {
      historyRecordJob(
        folder,
        { ...entry.job, updatedAt: result.updatedAt, dcResult: result.dcResult },
        cumulative,
      );
    } catch {}
    if (finished) historyProcesses.delete(key);
  }
  // A crash/restart must not replay old queued remote shell commands.
  // Full Access is a live-app grant; enable it again for a fresh epoch.
  const previous = await store.config();
  const previousGrants = grantViews(previous);
  const survivingGrants = previousGrants.filter((g) => accessMode(g) !== "full-access");
  if (previousGrants.length !== survivingGrants.length)
    await saveConfig(withGrants(previous, survivingGrants, randomUUID()));
  for (const grant of previousGrants)
    await recordSessionEvent(
      folder,
      grant,
      accessMode(grant) === "full-access" ? "SessionEnd" : "SessionStart",
    ).catch(() => {});
  // Never replay interrupted execution. Only recover records whose existing lock can be acquired.
  for (const j of await store.list())
    if (RUNNING.has(j.phase) || j.postPending)
      await store
        .lock(j.id, async () => {
          const fresh = await store.get(j.id);
          if (RUNNING.has(fresh.phase) || fresh.postPending)
            await store.update(fresh, "blocked", {
              postPending: false,
              recoveryState: "needs_reconciliation",
              error: "Interrupted runtime stage; inspect evidence before submitting a new request.",
            });
        })
        .catch(() => {});
  // A revoked or replaced grant may leave queued records in the journal.
  // Retire them without replay; keep supervised and running jobs untouched.
  async function retireStaleAutomaticJobs() {
    const c = await store.config();
    for (const job of await store.list()) {
      if (
        !job.automationId ||
        autoJob(job, c) ||
        TERMINAL.has(job.phase) ||
        RUNNING.has(job.phase) ||
        job.id === active?.id
      )
        continue;
      try {
        await store.lock(job.id, async () => {
          const fresh = await store.get(job.id),
            cfg = await store.config();
          if (
            fresh.automationId &&
            !autoJob(fresh, cfg) &&
            !TERMINAL.has(fresh.phase) &&
            !RUNNING.has(fresh.phase) &&
            fresh.id !== active?.id
          )
            await store.update(fresh, "blocked", {
              postPending: false,
              recoveryState:
                fresh.durabilityVersion === 1 &&
                fresh.phase === "queued" &&
                !fresh.postPending &&
                !fresh.hookEvidence &&
                fresh.events.every((e) => ["queued", "blocked"].includes(e.phase))
                  ? "needs_reapproval"
                  : "needs_reconciliation",
              error:
                "Full Access grant is no longer current. Submit a new request after granting access; this job will not be replayed.",
            });
        });
      } catch (e) {
        if (e?.code !== "EEXIST" && e?.code !== "ENOENT") throw e;
      }
    }
  }
  await retireStaleAutomaticJobs();
  async function saveConfig(value) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await store.saveConfig(value);
      } catch (e) {
        if (e.code !== "EEXIST" || attempt >= 50) throw e;
        await sleep(20);
      }
    }
  }
  async function configure(input) {
    if (active || changing || closed) throw Error("Finish the running stage first");
    changing = true;
    try {
      validConfig(input);
      const root = await fs.realpath(input.root);
      validConfig({ ...input, root });
      if (!(await fs.stat(root)).isDirectory()) throw Error("Workspace is not a directory");
      // An agent-writable workspace must not contain the policy/journal.
      // Only host-created detached worktrees may live inside private state.
      const stateRoot = await fs.realpath(folder);
      const worktrees = path.join(stateRoot, "agent-worktrees");
      if (stateRoot === root || stateRoot.startsWith(root + path.sep) ||
          (root.startsWith(stateRoot + path.sep) && !root.startsWith(worktrees + path.sep)))
        throw Error("Workspace overlaps private harness policy state");
      const old = await store.config();
      const provider = input.provider,
        model = provider === MCP_MODE ? MCP_MODEL : input.model.trim();
      const sealedKey = ["openrouter", "claude-sdk"].includes(provider)
        ? input.key
          ? seal(input.key)
          : old?.provider === provider
            ? old.sealedKey
            : null
        : null;
      if (["openrouter", "claude-sdk"].includes(provider) && !sealedKey)
        throw Error("Enter an API key");
      const unchanged =
        old?.root === root && old?.provider === provider && old?.model === model && !input.key;
      if (!unchanged) {
        await dc.close();
        await external.close();
        for (const grant of grantViews(old))
          await recordSessionEvent(folder, grant, "SessionEnd").catch(() => {});
      }
      if (closed) throw Error("Harness is closing");
      await saveConfig({
        root,
        provider,
        model,
        sealedKey,
        profile: unchanged ? old.profile : randomUUID(),
        remoteSession: unchanged ? (old.remoteSession ?? null) : null,
        accessMode: unchanged ? accessMode(old) : "approval-required",
        fullAccessGrant: unchanged ? (old.fullAccessGrant ?? null) : null,
        securityPaused: old?.securityPaused === true,
        ...(unchanged && old.additionalGrants ? { additionalGrants: old.additionalGrants } : {}),
      });
      if (!unchanged) await retireStaleAutomaticJobs();
    } finally {
      changing = false;
    }
  }
  async function setRemote(session, mode = "approval-required", { append = false, revokeId } = {}) {
    if (changing || closed || (session && active) || (revokeId && active))
      throw Error("Finish the running stage first; Revoke all is available for immediate stop");
    if (!["approval-required", "full-access"].includes(mode))
      throw Error("Unsupported access mode");
    const validSession = (id) => typeof id === "string" && !!id && id.length <= 256;
    if (
      (session !== null && !validSession(session)) ||
      (revokeId !== undefined && (!validSession(revokeId) || session !== null))
    )
      throw Error("Invalid OAuth session");
    changing = true;
    try {
      const c = await store.config();
      if (!c) throw Error("Configure harness first");
      if (session && c.securityPaused) throw Error("SAH security pause is active; resume locally first");
      const old = grantViews(c);
      if (append && c.provider !== MCP_MODE) throw Error("Multiple grants require MCP Driven mode");
      if (
        session &&
        mode === "full-access" &&
        (c.provider !== MCP_MODE || !(await verifyFullAccess(session)))
      )
        throw Error("An active Full Access OAuth session is required");
      if (
        session &&
        mode !== "full-access" &&
        authorizeRemoteSession &&
        !(await verifyAuthorization(authorizeRemoteSession, session))
      )
        throw Error("An active OAuth session is required");
      if (closed) throw Error("Harness is closing");
      if (!session && !revokeId) active?.abort.abort();
      let next;
      if (!session) next = revokeId ? old.filter((g) => g.remoteSession !== revokeId) : [];
      else {
        const prior = grantConfig(c, session);
        if (
          prior &&
          accessMode(prior) === mode &&
          mode !== "full-access" &&
          (append || old.length === 1)
        )
          return;
        if (append && !prior && old.length >= MAX_REMOTE_GRANTS)
          throw Error("Workspace grant limit reached");
        const rotate =
          mode === "full-access" ||
          (prior && accessMode(prior) === "full-access") ||
          (append && !prior && old.length > 0) ||
          (!append && accessMode(c) === "full-access");
        const grant = {
          ...c,
          additionalGrants: undefined,
          remoteSession: session,
          profile: rotate ? randomUUID() : (prior?.profile ?? c.profile),
          accessMode: mode,
          fullAccessGrant: mode === "full-access" ? randomUUID() : null,
        };
        next = append
          ? prior
            ? old.map((g) => (g.remoteSession === session ? grant : g))
            : [...old, grant]
          : [grant];
      }
      const same = (a, b) =>
        a?.remoteSession === b?.remoteSession &&
        a?.profile === b?.profile &&
        accessMode(a) === accessMode(b) &&
        (a?.fullAccessGrant ?? null) === (b?.fullAccessGrant ?? null);
      const ended = old.filter((g) => !next.some((n) => same(g, n)));
      const started = next.filter((g) => !old.some((o) => same(g, o)));
      if (!ended.length && !started.length) return;
      const emptyProfile = ended.some((g) => accessMode(g) === "full-access")
        ? randomUUID()
        : c.profile;
      await saveConfig(withGrants(c, next, emptyProfile));
      for (const grant of ended) {
        await dc.close(grant.remoteSession);
        await external.close(grant.remoteSession);
        await recordSessionEvent(folder, grant, "SessionEnd").catch(() => {});
      }
      await retireStaleAutomaticJobs();
      for (const grant of started)
        await recordSessionEvent(folder, grant, "SessionStart").catch(() => {});
    } finally {
      changing = false;
    }
  }
  // Only the trusted local UI/controller calls this. Persist before closing
  // workers, revoke every grant, and never resurrect those grants on resume.
  async function setSecurityPaused(paused) {
    if (typeof paused !== "boolean" || changing || closed || (!paused && active))
      throw Error("Security state cannot change during this operation");
    changing = true;
    try {
      const c = await store.config();
      if (!c) throw Error("Configure harness first");
      if (!paused && !c.securityPaused) return;
      const old = grantViews(c);
      if (paused) active?.abort.abort();
      await saveConfig({ ...withGrants(c, [], randomUUID()), securityPaused: paused });
      await dc.close();
      await external.close();
      await retireStaleAutomaticJobs();
      for (const grant of old)
        await securityAudit(folder, { root: c.root, owner: grant.remoteSession },
          "security-pause", "revoked").catch(() => {});
    } finally {
      changing = false;
    }
  }
  function assertGrant(job, config) {
    const c = job.owner ? grantConfig(config, job.owner) : config;
    if (
      closed ||
      changing ||
      config?.securityPaused === true ||
      !c ||
      c.profile !== job.profile ||
      c.root !== job.root ||
      (job.owner && c.remoteSession !== job.owner) ||
      (job.automationId && !autoJob(job, c))
    )
      throw Error("Workspace, model profile or remote grant changed; create a new task");
    return c;
  }
  async function guard(job) {
    let c = assertGrant(job, await store.config());
    if (job.automationId || (job.owner && accessMode(c) === "full-access")) {
      if (!(await verifyFullAccess(job.owner)))
        throw Error("Full Access OAuth session expired or revoked");
      c = assertGrant(job, await store.config());
    } else if (job.owner && authorizeRemoteSession) {
      if (!(await verifyAuthorization(authorizeRemoteSession, job.owner)))
        throw Error("OAuth session expired or revoked");
      c = assertGrant(job, await store.config());
    }
    return c;
  }
  async function previewDc(id) {
    const job = await store.get(id);
    await guard(job);
    if (
      job.kind !== "dc" ||
      job.phase !== "queued" ||
      job.mode !== MCP_MODE ||
      sha(JSON.stringify(job.dcRequest)) !== job.dcRequestHash
    )
      throw Error("No valid queued DC request");
    return prepareDcRequest(job.root, job.dcRequest);
  }
  async function previewExternal(id) {
    const job = await store.get(id);
    await guard(job);
    if (
      job.kind !== "external" ||
      job.phase !== "queued" ||
      job.mode !== MCP_MODE ||
      sha(JSON.stringify(job.externalRequest)) !== job.externalRequestHash
    )
      throw Error("No valid external MCP request");
    return prepareExternalRequest(folder, job.externalRequest);
  }
  async function previewAgent(id) {
    const job = await store.get(id);
    await guard(job);
    if (
      job.kind !== "agent" ||
      job.phase !== "queued" ||
      job.mode !== MCP_MODE ||
      sha(JSON.stringify(job.agentRequest)) !== job.agentRequestHash
    )
      throw Error("No valid queued agent request");
    return prepareAgentRequest(job.agentRequest);
  }
  async function previewCommand(id) {
    const job = await store.get(id);
    await guard(job);
    if (job.kind !== "command" || job.phase !== "queued" || job.mode !== MCP_MODE)
      throw Error("No queued command");
    const { paths, identity, ...preview } = await prepareCommand(
      job.root,
      job.command,
      commandDirectory,
    );
    return preview;
  }
  async function step(id, action, expectedHash) {
    if (active || changing || closed) throw Error("One stage at a time");
    const abort = new AbortController();
    active = { id, abort };
    try {
      return await store.lock(id, async () => {
        let job = await store.get(id);
        if (TERMINAL.has(job.phase) || RUNNING.has(job.phase) || job.postPending)
          throw Error("Task cannot advance in its current state");
        const expected = {
          plan: "queued",
          release: "awaiting_snapshot_approval",
          generate: "awaiting_plan",
          validate: "awaiting_review",
          apply: "awaiting_apply",
          run: "queued",
          run_dc: "queued",
          run_external: "queued",
          run_agent: "queued",
          reject: job.phase,
        };
        if (!Object.hasOwn(expected, action) || expected[action] !== job.phase)
          throw Error("Invalid workflow transition");
        if (action === "reject") return store.update(job, "rejected");
        const c = await guard(job);
        if (abort.signal.aborted) throw Error("Stage cancelled");
        const ctx = hookContext(job, action);
        let hooks = [],
          pre = { passed: true, evidence: [] },
          post = { passed: true, evidence: [] },
          hooked = false;
        if (c.provider === MCP_MODE) {
          // Verify reviewed operations before any host-configured executable hook.
          if (
            (action === "run_agent" && (await previewAgent(id)).hash !== expectedHash) ||
            (action === "run_dc" && (await previewDc(id)).hash !== expectedHash) ||
            (action === "run_external" && (await previewExternal(id)).hash !== expectedHash) ||
            (action === "run" && (await previewCommand(id)).hash !== expectedHash)
          )
            throw Error("Reviewed operation changed");
          try {
            hooks = await loadHooks(folder, job.root);
            hooked = hooks.some(
              (h) =>
                ["PreToolUse", "PostToolUse"].includes(h.event) &&
                Object.entries(h.match).every(([k, v]) => ctx[k] === v),
            );
            if (hooked) {
              // Persist the execution intent BEFORE any executable hook.
              // A crash at this point requires reconciliation, not replay.
              job = await store.update(job, job.phase, { postPending: true });
              pre = await runHooks(folder, job, "PreToolUse", ctx, {
                signal: abort.signal,
                guard: () => guard(job),
              });
            }
          } catch {
            pre = { passed: false, evidence: [] };
          }
          if (!pre.passed)
            return store.update(job, "blocked", {
              hookEvidence: { prePassed: false, postPassed: true, events: pre.evidence.length },
              postPending: false,
              ...(hooked ? { recoveryState: "needs_reconciliation" } : {}),
              error: "Local pre-tool hook blocked execution",
            });
          try {
            await guard(job);
          } catch (error) {
            if (!hooked) throw error;
            return store.update(job, "blocked", {
              postPending: false,
              recoveryState: "needs_reconciliation",
              error:
                "Authorization changed after hook intent was recorded; inspect effects before retrying.",
            });
          }
        }
        const executeStage = async () => {
          if (job.kind === "agent") {
            if (
              action !== "run_agent" ||
              c.provider !== MCP_MODE ||
              job.mode !== MCP_MODE ||
              sha(JSON.stringify(job.agentRequest)) !== job.agentRequestHash
            )
              throw Error("Agent operation requires local authorization");
            const prepared = prepareAgentRequest(job.agentRequest);
            if (prepared.hash !== expectedHash)
              throw Error("Agent request changed; reopen approval");
            job = await store.update(job, "running_agent", { approvedAgentHash: prepared.hash });
            let checking = false;
            const monitor = setInterval(async () => {
              if (checking) return;
              checking = true;
              try {
                await guard(job);
                if (await store.cancelRequested(job.id)) abort.abort();
              } catch {
                abort.abort();
              } finally {
                checking = false;
              }
            }, 200);
            try {
              const agentGuard = async () => {
                await guard(job);
                if (abort.signal.aborted || (await store.cancelRequested(job.id)))
                  throw Error("Agent request cancelled");
              };
              // Nested reads cannot bypass local policy. Serialize hook-bearing
              // operations so trusted command hooks do not race one another.
              let nestedTail = Promise.resolve();
              let progressTail = Promise.resolve();
              const recordProgress = (event) => {
                const next = progressTail.then(async () => {
                  await agentGuard();
                  // Metadata only, bounded and persisted under the job lease.
                  job = await store.update(job, "running_agent", {
                    agentProgress: [
                      ...(job.agentProgress ?? []),
                      { ...event, at: timestamp() },
                    ].slice(-40),
                  });
                });
                progressTail = next.catch(() => {});
                return next;
              };
              const nestedGuard = (op, run, stageSignal = abort.signal) => {
                const execute = async () => {
                  const nestedContext = { kind: "agent", action: "run_agent", tool: op };
                  const nestedCheck = async () => {
                    await agentGuard();
                    stageSignal.throwIfAborted();
                  };
                  await nestedCheck();
                  const pre = await runHooks(folder, job, "PreToolUse", nestedContext, {
                    signal: stageSignal,
                    guard: nestedCheck,
                  });
                  if (!pre.passed) throw Error("Nested pre-tool hook blocked execution");
                  let outcome,
                    ok = false;
                  try {
                    outcome = await run();
                    await nestedCheck();
                    ok = outcome?.ok !== false;
                  } finally {
                    await nestedCheck();
                    const post = await runHooks(folder, job, "PostToolUse", nestedContext, {
                      signal: stageSignal,
                      guard: nestedCheck,
                      status: ok ? "completed" : "failed",
                    });
                    if (!post.passed) throw Error("Nested post-tool hook blocked result");
                  }
                  return outcome;
                };
                const matchingCommand = hooks.some(
                  (h) => h.effect === "command" && ["PreToolUse", "PostToolUse"].includes(h.event),
                );
                if (!matchingCommand) return execute();
                const next = nestedTail.then(execute);
                nestedTail = next.catch(() => {});
                return next;
              };
              const agentResult = await runAgentOperation(folder, job, prepared, {
                signal: abort.signal,
                guard: agentGuard,
                readFile: existingFile,
                readJob: store.get,
                relativeDirectory,
                home: skillHome,
                nestedGuard,
                recordProgress,
                decide: agentDecide,
              });
              await agentGuard();
              return store.update(job, agentResult.isError ? "failed" : "completed", {
                agentResult,
                ...(agentResult.isError ? { recoveryState: "needs_reconciliation" } : {}),
                gate: { name: "Agent operation", passed: !agentResult.isError },
              });
            } catch (e) {
              return store.update(
                job,
                abort.signal.aborted || (await store.cancelRequested(job.id))
                  ? "cancelled"
                  : "failed",
                {
                  recoveryState: "needs_reconciliation",
                  error: e?.code === "SECURITY_POLICY_DENIED" ? e.message :
                    "Agent operation refused, failed or interrupted. Inspect the local request before retrying.",
                },
              );
            } finally {
              clearInterval(monitor);
              await store.clearCancel(job.id);
            }
          }
          if (action === "run_agent") throw Error("Only an agent job can run");
          if (job.kind === "external") {
            if (
              action !== "run_external" ||
              c.provider !== MCP_MODE ||
              job.mode !== MCP_MODE ||
              sha(JSON.stringify(job.externalRequest)) !== job.externalRequestHash
            )
              throw Error("External MCP requires local authorization");
            const prepared = await prepareExternalRequest(folder, job.externalRequest);
            if (prepared.hash !== expectedHash)
              throw Error("External MCP request changed; reopen approval");
            job = await store.update(job, "running_external", {
              approvedExternalHash: prepared.hash,
            });
            try {
              const externalResult = await external.call(job, prepared, abort.signal);
              await guard(job);
              if (abort.signal.aborted || (await store.cancelRequested(job.id)))
                throw Error("Cancelled");
              return store.update(job, externalResult.isError ? "failed" : "completed", {
                externalResult,
                ...(externalResult.isError ? { recoveryState: "needs_reconciliation" } : {}),
                gate: { name: "External MCP tool result", passed: !externalResult.isError },
              });
            } catch {
              return store.update(
                job,
                abort.signal.aborted || (await store.cancelRequested(job.id))
                  ? "cancelled"
                  : "failed",
                {
                  recoveryState: "needs_reconciliation",
                  error:
                    "External MCP call refused, failed or interrupted. Remote effects may already have occurred; do not retry blindly.",
                },
              );
            } finally {
              await store.clearCancel(job.id);
            }
          }
          if (action === "run_external") throw Error("Only an external MCP job can run");
          if (job.kind === "dc") {
            if (
              action !== "run_dc" ||
              c.provider !== MCP_MODE ||
              job.mode !== MCP_MODE ||
              sha(JSON.stringify(job.dcRequest)) !== job.dcRequestHash
            )
              throw Error("DC call requires explicit local approval");
            const prepared = await prepareDcRequest(job.root, job.dcRequest);
            if (prepared.hash !== expectedHash)
              throw Error("DC request or target changed; reopen approval");
            job = await store.update(job, "running_dc", { approvedDcHash: prepared.hash });
            try {
              const dcResult = await dc.call(job, prepared, abort.signal);
              await guard(job);
              return store.update(job, dcResult.isError ? "failed" : "completed", {
                dcResult,
                ...(dcResult.isError ? { recoveryState: "needs_reconciliation" } : {}),
                gate: { name: "Desktop Commander tool result", passed: !dcResult.isError },
              });
            } catch (e) {
              return store.update(job, abort.signal.aborted ? "cancelled" : "failed", {
                recoveryState: "needs_reconciliation",
                error:
                  e instanceof DcSessionError
                    ? e.message
                    : "DC call refused or interrupted. Inspect the workspace and worker session before retrying.",
              });
            }
          }
          if (action === "run_dc") throw Error("Only a DC job can run");
          if (job.kind === "command") {
            if (action !== "run" || c.provider !== MCP_MODE || job.mode !== MCP_MODE)
              throw Error("Command requires explicit local execution approval");
            const prepared = await prepareCommand(job.root, job.command, commandDirectory);
            if (prepared.hash !== expectedHash)
              throw Error("Reviewed command changed; reopen approval");
            job = await store.update(job, "running_command", {
              approvedCommandHash: prepared.hash,
              approvedExecutable: prepared.executable,
            });
            let checking = false;
            const monitor = setInterval(async () => {
              if (checking) return;
              checking = true;
              try {
                await guard(job);
                if (await store.cancelRequested(job.id)) abort.abort();
              } catch {
                abort.abort();
              } finally {
                checking = false;
              }
            }, 200);
            try {
              const commandResult = await runPreparedCommand(prepared, { signal: abort.signal });
              const passed = commandResult.status === "succeeded";
              return store.update(
                job,
                passed
                  ? "completed"
                  : commandResult.status === "cancelled"
                    ? "cancelled"
                    : "failed",
                {
                  commandResult,
                  gate: { name: "Project command exit code", passed },
                  ...(!passed ? { recoveryState: "needs_reconciliation" } : {}),
                },
              );
            } catch (e) {
              return store.update(job, "failed", {
                recoveryState: "needs_reconciliation",
                error: e?.code === "SECURITY_POLICY_DENIED"
                  ? e.message
                  : "Command could not start or was interrupted; inspect the workspace before retrying.",
              });
            } finally {
              clearInterval(monitor);
              await store.clearCancel(job.id);
            }
          }
          if (job.kind === "batch") {
            if (c.provider !== MCP_MODE || job.mode !== MCP_MODE)
              throw Error("MCP Driven batch required");
            if (action === "plan") {
              if (job.directChanges) {
                try {
                  const snapshot = await captureBatch(job.root, job.files, existingFile);
                  const proposal = directBatchArtifact(job, snapshot);
                  await guard(job);
                  if (abort.signal.aborted) throw Error("Cancelled");
                  // The local owner reviews the complete original/proposed files
                  // in supervised mode; Full Access advances the same stages.
                  return store.update(job, "awaiting_review", proposal);
                } catch {
                  return store.update(job, "blocked", {
                    error:
                      "Direct batch preparation refused: check file scope, size, source hashes and unique exact edit context.",
                  });
                }
              }
              const snapshot = await captureBatch(job.root, job.files, existingFile);
              return store.update(job, "awaiting_snapshot_approval", snapshot);
            }
            try {
              await assertFreshBatch(job, existingFile);
            } catch {
              return store.update(job, "blocked", {
                error: "Batch source changed; create a new task",
              });
            }
            if (action === "release")
              return store.update(job, "awaiting_remote_plan", {
                snapshotApprovedHash: job.originalHash,
              });
            if (action === "generate") {
              const h = planHash(job.plan);
              if (h !== job.planHash || job.snapshotApprovedHash !== job.originalHash)
                throw Error("Batch plan changed");
              return store.update(job, "awaiting_remote_artifact", { approvedPlanHash: h });
            }
            if (action === "validate") {
              verifyProposals(job);
              job = await store.update(job, "validating");
              const batchGates = [];
              try {
                for (const p of job.proposals) {
                  if (abort.signal.aborted) throw Error("Cancelled");
                  batchGates.push({ file: p.file, ...(await gate(p.file, p.content)) });
                }
                const passed = batchGates.every((g) => g.passed);
                return store.update(job, passed ? "awaiting_apply" : "blocked", {
                  batchGates,
                  gate: { name: "Batch syntax gates (" + batchGates.length + " files)", passed },
                });
              } catch {
                return store.update(job, "failed", {
                  error: "Batch validation failed or was cancelled",
                });
              }
            }
            if (action === "apply") {
              verifyProposals(job);
              if (
                !job.gate?.passed ||
                !job.batchGates ||
                job.batchGates.length !== job.proposals.length ||
                !job.batchGates.every((g, i) => g.passed && g.file === job.proposals[i].file)
              )
                throw Error("Batch validation missing");
              job = await store.update(job, "applying");
              try {
                const before = await saveCheckpoint(folder, job, job.files, {
                  readFile: existingFile,
                  sourceJobId: job.id,
                  guard: async () => {
                    if (abort.signal.aborted) throw Error("Cancelled");
                    await guard(job);
                  },
                });
                job = await store.update(job, "applying", { checkpointId: before.id });
                const batchOutcome = await applyReviewedBatch(job, {
                  readFile: existingFile,
                  guard: async () => {
                    if (abort.signal.aborted) throw Error("Cancelled");
                    await guard(job);
                  },
                });
                return store.update(job, batchOutcome.ok ? "completed" : "failed", {
                  batchOutcome,
                  ...(batchOutcome.ok
                    ? { appliedHash: job.proposedHash }
                    : {
                        recoveryState: "needs_reconciliation",
                        error:
                          "Batch apply failed; inspect the rollback report and any conflicting files.",
                      }),
                });
              } catch {
                return store.update(job, "failed", {
                  recoveryState: "needs_reconciliation",
                  error:
                    "Batch apply did not complete; inspect the private journal before retrying.",
                });
              }
            }
            throw Error("Unsupported batch transition");
          }
          if (action === "run") throw Error("Only a command job can run");
          const current = await existingFile(job.root, job.file);
          if (job.originalHash && current.hash !== job.originalHash)
            return store.update(job, "blocked", {
              error: "Source changed after planning; create a new task",
            });
          const mcp = c.provider === MCP_MODE && job.mode === MCP_MODE;
          // MCP mode never decrypts a model credential, imports an SDK, or calls
          // the model function. The only brain is the external MCP client.
          if (mcp) {
            if (action === "plan")
              return store.update(job, "awaiting_snapshot_approval", {
                originalHash: current.hash,
                originalText: current.text,
                originalMode: current.mode,
              });
            if (action === "release")
              return store.update(job, "awaiting_remote_plan", {
                snapshotApprovedHash: current.hash,
              });
            if (action === "generate") {
              const h = planHash(job.plan);
              if (h !== job.planHash || job.snapshotApprovedHash !== current.hash)
                throw Error("Plan or approved snapshot changed");
              return store.update(job, "awaiting_remote_artifact", { approvedPlanHash: h });
            }
          }
          if (action === "release") throw Error("MCP-driven mode required");
          const input = {
            config: c,
            key: mcp ? "" : c.sealedKey ? unseal(c.sealedKey) : "",
            runtimeDir,
            job,
            snapshot: current.text,
            signal: abort.signal,
          };
          try {
            if (action === "plan") {
              job = await store.update(job, "planning", {
                originalHash: current.hash,
                originalText: current.text,
                originalMode: current.mode,
              });
              const plan = await model({ ...input, stage: "plan" });
              if (abort.signal.aborted) throw Error("Cancelled");
              return store.update(job, "awaiting_plan", { plan });
            }
            if (action === "generate") {
              job = await store.update(job, "generating");
              const output = await model({
                ...input,
                stage: job.kind === "analyze" ? "analyze" : "edit",
              });
              if (abort.signal.aborted) throw Error("Cancelled");
              if (job.kind === "analyze")
                return store.update(job, "completed", { summary: output.summary });
              if (output.content === current.text)
                return store.update(job, "blocked", { error: "Model proposed no change" });
              return store.update(job, "awaiting_review", {
                summary: output.summary,
                proposed: output.content,
                proposedHash: sha(output.content),
              });
            }
            if (action === "validate") {
              job = await store.update(job, "validating");
              const evidence = await gate(job.file, job.proposed);
              return store.update(job, evidence.passed ? "awaiting_apply" : "blocked", {
                gate: evidence,
              });
            }
            if (action === "apply") {
              if (!job.gate?.passed || sha(job.proposed) !== job.proposedHash)
                throw Error("Validation evidence is missing or stale");
              // Only a local explicit confirmation or an active locally granted
              // Full Access epoch can reach this transition.
              // Keep the original in the private journal; never retry an
              // interrupted applying state or overwrite a changed source file.
              job = await store.update(job, "applying");
              const fresh = await existingFile(job.root, job.file);
              if (fresh.hash !== job.originalHash)
                return store.update(job, "blocked", { error: "Source changed before apply" });
              if (mcp && job.owner) {
                const before = await saveCheckpoint(folder, job, [job.file], {
                  readFile: existingFile,
                  sourceJobId: job.id,
                  guard: async () => {
                    if (abort.signal.aborted) throw Error("Cancelled");
                    await guard(job);
                  },
                });
                if (before.files[0].sha256 !== job.originalHash)
                  return store.update(job, "blocked", {
                    error: "Source changed during checkpoint",
                  });
                job = await store.update(job, "applying", { checkpointId: before.id });
              }
              await commitReviewedText(fresh.file, job.proposed, {
                mode: fresh.mode,
                beforeCommit: async () => {
                  if (abort.signal.aborted) throw Error("Cancelled");
                  await guard(job);
                  if ((await existingFile(job.root, job.file)).hash !== job.originalHash)
                    throw Error("Concurrent source change");
                },
              });
              if ((await existingFile(job.root, job.file)).hash !== job.proposedHash)
                throw Error("Applied hash mismatch");
              return store.update(job, "completed", { appliedHash: job.proposedHash });
            }
            throw Error("Unsupported stage");
          } catch {
            return store.update(job, "failed", {
              ...(action === "apply" ? { recoveryState: "needs_reconciliation" } : {}),
              error:
                action === "apply"
                  ? "Apply interrupted or failed; inspect the file and journal before retrying."
                  : "Stage failed or was cancelled. Check model configuration, limits and the selected file.",
            });
          }
        };
        const historySnapshot = await withDeadline(
          (signal) => captureHistoryStage(job, action, signal),
          2500,
        ).catch(() => ({ scope: "unavailable", limited: true }));
        let result;
        try {
          result = await executeStage();
        } catch (e) {
          if (!hooked) throw e;
          const current = await store.get(id);
          result = await store.update(current, "blocked", {
            recoveryState: "needs_reconciliation",
            error: "Reviewed operation failed or was refused; inspect before retrying.",
          });
        }
        if (hooked) {
          try {
            post = await runHooks(folder, result, "PostToolUse", ctx, {
              signal: abort.signal,
              guard: () => guard(result),
              status: result.phase,
            });
          } catch {
            post = { passed: false, evidence: [] };
          }
          result = await store.update(result, result.phase, {
            postPending: false,
            ...(!post.passed ? { recoveryState: "needs_reconciliation" } : {}),
            hookEvidence: {
              prePassed: pre.passed,
              postPassed: post.passed,
              events: pre.evidence.length + post.evidence.length,
            },
          });
        }
        // Record observed effects independently of client polling. Never change the
        // outcome or grant if observation fails; no commands are replayed.
        if (result.owner && TERMINAL.has(result.phase)) {
          await recordHistoryExecution(result, historySnapshot).catch(() => {});
        }
        return result;
      });
    } finally {
      active = null;
    }
  }
  // Only new jobs stamped by the server with this local grant epoch enter
  // the automatic workflow. Old supervised jobs and interrupted stages are
  // never replayed. One local stage at a time, no model or CLI involved.
  const automaticAction = (job) =>
    job.postPending
      ? undefined
      : job.phase === "queued"
        ? job.kind === "dc"
          ? "run_dc"
          : job.kind === "external"
            ? "run_external"
            : job.kind === "agent"
              ? "run_agent"
              : job.kind === "command"
                ? "run"
                : "plan"
        : {
            awaiting_snapshot_approval: "release",
            awaiting_plan: "generate",
            awaiting_review: "validate",
            awaiting_apply: "apply",
          }[job.phase];
  async function advanceAutomatic() {
    if (active || changing || closed) return;
    const c = await store.config();
    const grants = grantViews(c);
    const fullGrants = grants.filter((g) => accessMode(g) === "full-access");
    if (fullGrants.length && scheduler.state !== "authorization-unavailable")
      schedulerState("checking-authorization");
    // Check each grant independently. A stale or revoked client cannot
    // invalidate another client's grant; transient failures pause dispatch.
    const results = await Promise.all(
      grants.map(async (grant) => ({
        grant,
        allowed:
          accessMode(grant) === "full-access"
            ? await verifyFullAccess(grant.remoteSession)
            : authorizeRemoteSession
              ? await verifyAuthorization(authorizeRemoteSession, grant.remoteSession)
              : true,
      })),
    );
    for (const { grant, allowed } of results) {
      if (allowed) continue;
      const fresh = grantConfig(await store.config(), grant.remoteSession);
      if (
        !active &&
        !changing &&
        !closed &&
        fresh?.profile === grant.profile &&
        fresh?.fullAccessGrant === grant.fullAccessGrant &&
        accessMode(fresh) === accessMode(grant)
      )
        await setRemote(null, "approval-required", { revokeId: grant.remoteSession });
      schedulerState("not-granted");
      return;
    }
    if (!fullGrants.length) {
      schedulerState("not-granted");
      return;
    }
    schedulerState("scanning");
    const candidates = (await store.list())
      .filter((j) => autoJob(j, c) && automaticAction(j))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
    const job = candidates[0];
    if (!job) {
      schedulerState("idle");
      return;
    }
    const action = automaticAction(job);
    let enteredStep = false;
    try {
      await guard(job);
      const expectedHash =
        action === "run_dc"
          ? (await previewDc(job.id)).hash
          : action === "run_external"
            ? (await previewExternal(job.id)).hash
            : action === "run_agent"
              ? (await previewAgent(job.id)).hash
              : action === "run"
                ? (await previewCommand(job.id)).hash
                : undefined;
      if (active || changing || closed) return;
      schedulerState("dispatching");
      enteredStep = true;
      await step(job.id, action, expectedHash);
      schedulerState("idle");
    } catch (e) {
      // Before entering a stage, a transient OAuth failure is safe to retry.
      // Never replay a stage that might have run a hook or started a process.
      if (e.code === AUTH_UNAVAILABLE && !enteredStep) throw e;
      // Lock contention means another caller is briefly updating the
      // journal; retry only when the job remains in its pre-stage state.
      if (e.code === "EEXIST" || active || changing || closed) return;
      await store.lock(job.id, async () => {
        const fresh = await store.get(job.id),
          cfg = await store.config();
        if (autoJob(fresh, cfg) && fresh.phase === job.phase && !active && !changing && !closed)
          await store.update(fresh, "blocked", {
            ...(fresh.postPending
              ? { postPending: false, recoveryState: "needs_reconciliation" }
              : {}),
            error:
              "Full Access stage refused. Check source path, command, grant and local audit journal.",
          });
      });
      if (e?.code === AUTH_UNAVAILABLE) throw e;
      schedulerState("idle");
    }
  }
  const timer = setInterval(() => {
    if (closed) return;
    // Heartbeat tracks the event loop, not just idle dispatch attempts.
    scheduler.heartbeatAt = timestamp();
    if (autoTick || active || changing || Date.now() < retryAt) return;
    scheduler.lastTickAt = timestamp();
    autoTick = advanceAutomatic()
      .then(() => {
        scheduler.lastSuccessAt = timestamp();
        retryAt = 0;
      })
      .catch((e) => {
        retryAt = Date.now() + 1000;
        if (e?.code === AUTH_UNAVAILABLE)
          schedulerState(
            "authorization-unavailable",
            "OAuth check failed or timed out. Execution is paused; retrying authorization.",
          );
        else
          schedulerState(
            "dispatch-error",
            "Automatic dispatch failed. Check the local runtime and job journal.",
          );
      })
      .finally(() => {
        autoTick = null;
      });
  }, 200);
  timer.unref?.();
  // Host-only configuration changes cannot race an executing controller stage.
  // Revoke before edits; rotate the profile so old queued approvals cannot
  // silently execute under a new hook/tool/skill policy.
  async function manageLocal(fn, { write = false } = {}) {
    if (!write) return fn(await store.config());
    if (active || changing || closed) throw Error("Finish the running stage first");
    changing = true;
    try {
      const cfg = await store.config();
      if (cfg?.remoteSession)
        throw Error("Revoke remote access before changing local agent policy");
      let committed = false;
      const commit = async (operation) => {
        if (committed || closed) throw Error("Management operation is no longer available");
        committed = true;
        if (cfg)
          await saveConfig({
            ...cfg,
            profile: randomUUID(),
            fullAccessGrant: null,
            accessMode: "approval-required",
          });
        await external.close();
        return operation();
      };
      return await fn(cfg, commit);
    } finally {
      changing = false;
    }
  }
  // Local diagnostics, not an MCP operation. Only called inside the
  // manager's exclusive (no grant/no active job) operation after consent.
  async function probeExternal(name, cfg) {
    if (!changing || closed || active || cfg?.remoteSession)
      throw Error("Local diagnostic not authorized");
    const request = await normalizeExternalRequest(folder, { server: name, operation: "discover" });
    const prepared = await prepareExternalRequest(folder, request);
    const start = Date.now();
    if (prepared.server.bearerEnv && !process.env[prepared.server.bearerEnv])
      return { state: "credential-missing", tools: 0, durationMs: 0 };
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-mcp-probe-")));
    const custom = prepared.server.transport === "stdio" && !prepared.server.builtin;
    const root = custom ? cfg?.root : tmp;
    let gateway;
    try {
      if (!root || (await fs.realpath(root)) !== root)
        throw Error("Select a valid workspace before testing a custom STDIO server");
      const guardProbe = async () => {
        const fresh = await store.config();
        if (
          closed ||
          !changing ||
          active ||
          fresh?.remoteSession ||
          fresh?.profile !== cfg?.profile ||
          (await prepareExternalRequest(folder, request)).hash !== prepared.hash
        )
          throw Error("Diagnostic scope changed");
      };
      gateway = createExternalGateway({
        runtimeDir: dcRuntimeDir,
        archive: dcArchive,
        folder: tmp,
        guard: guardProbe,
      });
      const result = await gateway.call(
        { root, owner: "local-diagnostic", profile: "diagnostic" },
        prepared,
        AbortSignal.timeout(20000),
      );
      const count = JSON.parse(result.structuredJson).tools.length;
      return {
        state: count ? "reachable" : "no-allowed-tools",
        tools: count,
        durationMs: Date.now() - start,
      };
    } catch {
      return { state: "unavailable", tools: 0, durationMs: Date.now() - start };
    } finally {
      await gateway?.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
  return {
    store,
    configure,
    setRemote,
    setSecurityPaused,
    step,
    previewCommand,
    previewDc,
    previewExternal,
    previewAgent,
    resumeUnstarted: async (id, expectedRevision) => {
      if (active || changing || closed) throw Error("Finish the running stage first");
      changing = true;
      try {
        const job = await store.get(id);
        const c = grantConfig(await store.config(), job.owner);
        if (accessMode(c) !== "full-access" || !(await verifyFullAccess(c.remoteSession)))
          throw Error("Current local Full Access grant required for recovery");
        return await store.resumeUnstarted(
          id,
          expectedRevision,
          c.remoteSession,
          c.profile,
          c.fullAccessGrant,
        );
      } finally {
        changing = false;
      }
    },
    acknowledgeRecovery: async (id, expectedRevision) => {
      if (active || changing || closed) throw Error("Finish the running stage first");
      changing = true;
      try {
        return await store.acknowledgeRecovery(id, expectedRevision);
      } finally {
        changing = false;
      }
    },
    manageLocal,
    probeExternal,
    closeDc: async () => {
      if (active) throw Error("A stage is running");
      await dc.close();
    },
    create: async (input) => {
      const c = await store.config();
      return store.create(
        input,
        c?.provider === MCP_MODE ? (c.remoteSession ?? null) : null,
        accessMode(c),
      );
    },
    cancel: () => active?.abort.abort(),
    observation: async (c) => {
      const [jobs, capacity] = await Promise.all([store.list(), store.capacity()]);
      const now = Date.now();
      const journal = collectJournal(jobs, c, capacity, now);
      const pending = jobs.filter((j) => autoJob(j, c) && automaticAction(j));
      const oldest = pending
        .filter((j) => j.phase === "queued")
        .map((j) => j.createdAt)
        .sort()[0];
      const stalled =
        !active &&
        !changing &&
        oldest &&
        now - Date.parse(oldest) > 15000 &&
        (!scheduler.lastTickAt || now - Date.parse(scheduler.lastTickAt) > 15000);
      const state = closed
        ? "closed"
        : active
          ? "running"
          : changing
            ? "changing"
            : stalled
              ? "stalled"
              : scheduler.state;
      return {
        journal,
        runtime: runtimeEvidence({ ...scheduler, state }, active?.id, journal, now),
      };
    },
    status: async () => {
      const [c, jobs] = await Promise.all([store.config(), store.list()]);
      const pending = jobs.filter((j) => autoJob(j, c) && automaticAction(j));
      const queued = pending.filter((j) => j.phase === "queued");
      const oldestQueuedAt = queued.map((j) => j.createdAt).sort()[0] ?? null;
      const stalled =
        !active &&
        !changing &&
        oldestQueuedAt &&
        Date.now() - Date.parse(oldestQueuedAt) > 15000 &&
        (!scheduler.lastTickAt || Date.now() - Date.parse(scheduler.lastTickAt) > 15000);
      return {
        active: active?.id ?? null,
        config: c
          ? {
              root: c.root,
              provider: c.provider,
              model: c.model,
              hasKey: !!c.sealedKey,
              remoteSession: c.remoteSession,
              accessMode: accessMode(c),
              securityPaused: c.securityPaused === true,
              remoteGrants: grantViews(c).map((g) => ({
                id: g.remoteSession,
                accessMode: accessMode(g),
              })),
            }
          : null,
        scheduler: {
          ...scheduler,
          state: closed
            ? "closed"
            : active
              ? "running"
              : changing
                ? "changing"
                : stalled
                  ? "stalled"
                  : scheduler.state,
          pendingCount: pending.length,
          oldestQueuedAt,
          staleQueuedCount: jobs.filter(
            (j) => j.automationId && j.phase === "queued" && !autoJob(j, c),
          ).length,
        },
        jobs: jobs.map((j) => ({
          id: j.id,
          goal: j.goal,
          file: j.file,
          kind: j.kind,
          phase: j.phase,
          revision: j.revision,
          recoveryState: j.recoveryState,
          owner: j.owner,
          accessMode: j.automationId ? "full-access" : "approval-required",
          updatedAt: j.updatedAt,
        })),
      };
    },
    share: async (id) => {
      if (active) throw Error("A stage is running");
      return store.lock(id, async () => {
        const j = await store.get(id);
        await guard(j);
        if (j.kind === "agent") {
          if (!j.owner || !TERMINAL.has(j.phase) || !j.agentResult || j.postPending)
            throw Error("No completed agent output to share");
          return store.update(j, j.phase, { agentResultShared: true });
        }
        if (j.kind === "external") {
          if (!j.owner || !TERMINAL.has(j.phase) || !j.externalResult)
            throw Error("No completed external MCP output to share");
          return store.update(j, j.phase, { externalResultShared: true });
        }
        if (j.kind === "dc") {
          if (!j.owner || !TERMINAL.has(j.phase) || !j.dcResult)
            throw Error("No completed DC output to share");
          return store.update(j, j.phase, { dcResultShared: true });
        }
        if (j.kind === "command") {
          if (!j.owner || !TERMINAL.has(j.phase) || !j.commandResult)
            throw Error("No completed command output to share");
          return store.update(j, j.phase, { sharedCommandResult: j.commandResult });
        }
        if (!j.owner || j.phase !== "completed" || typeof j.summary !== "string")
          throw Error("No completed remote result to share");
        return store.update(j, j.phase, { sharedSummary: j.summary });
      });
    },
    close: () =>
      (closePromise ??= (async () => {
        closed = true;
        clearInterval(timer);
        active?.abort.abort();
        while (changing) await sleep(20);
        const c = await store.config();
        const grants = grantViews(c);
        const surviving = grants.filter((g) => accessMode(g) !== "full-access");
        if (grants.length !== surviving.length)
          await saveConfig(withGrants(c, surviving, randomUUID()));
        for (const grant of grants)
          await recordSessionEvent(folder, grant, "SessionEnd").catch(() => {});
        await dc.close();
        await external.close();
        if (autoTick) await autoTick;
        while (active) await sleep(50);
        await dc.close();
        await external.close();
        await retireStaleAutomaticJobs();
        await releaseRuntime();
      })()),
  };
}
