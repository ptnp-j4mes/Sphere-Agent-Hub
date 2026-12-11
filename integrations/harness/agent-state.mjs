/** Private durable task/checkpoint ledger. The model supplies decisions; SQLite
 * records them. No task is automatically replayed after a restart. */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hash } from "./agent-context.mjs";
import { MAX_BATCH_FILES, captureBatch, snapshotHash, proposalHash, applyReviewedBatch } from "./batch.mjs";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const TASK_STATUS = ["pending", "running", "paused", "completed", "failed", "cancelled"];
const STEP_STATUS = ["pending", "running", "done", "blocked"];
const text = (v, n) => typeof v === "string" && v.length <= n && !v.includes("\0");
const bounded = (v, n) => text(v, n) && v.trim().length > 0;
const scopeFor = (j) => hash(JSON.stringify([j.root, j.owner]));
const now = () => new Date().toISOString();
const checkId = (id) => {
  if (typeof id !== "string" || !UUID.test(id)) throw Error("Invalid record ID");
  return id;
};
const encode = (v) => {
  const s = JSON.stringify(v);
  if (Buffer.byteLength(s) > 128 * 1024) throw Error("Agent state record too large");
  return s;
};
export async function privateDirectory(dir) {
  await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  const s = await fs.lstat(dir);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.mode & 0o077 ||
    (process.getuid && s.uid !== process.getuid()) ||
    (await fs.realpath(dir)) !== dir
  )
    throw Error("Unsafe agent state directory");
  return dir;
}
export async function readPrivateJson(folder, name, limit = 64 * 1024) {
  await privateDirectory(folder);
  let fd;
  try {
    fd = await fs.open(
      path.join(folder, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  try {
    const s = await fd.stat();
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.size > limit ||
      s.mode & 0o077 ||
      (process.getuid && s.uid !== process.getuid())
    )
      throw Error("Unsafe private agent configuration");
    const data = await fd.readFile();
    if (data.length > limit) throw Error("Private configuration too large");
    return JSON.parse(data.toString("utf8"));
  } finally {
    await fd.close();
  }
}
export async function withAgentDb(folder, fn) {
  await privateDirectory(folder);
  const file = path.join(folder, "agent-state.sqlite");
  const fd = await fs.open(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const s = await fd.stat();
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.mode & 0o077 ||
      (process.getuid && s.uid !== process.getuid())
    )
      throw Error("Unsafe agent database");
  } finally {
    await fd.close();
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS agent_tasks(id TEXT PRIMARY KEY, scope TEXT NOT NULL, updated TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_tasks_scope ON agent_tasks(scope,updated);
      CREATE TABLE IF NOT EXISTS agent_checkpoints(id TEXT PRIMARY KEY, scope TEXT NOT NULL, created TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_checkpoints_scope ON agent_checkpoints(scope,created);
      CREATE TABLE IF NOT EXISTS agent_hooks(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_hooks_scope ON agent_hooks(scope,id);
      CREATE TABLE IF NOT EXISTS agent_worktrees(id TEXT PRIMARY KEY, scope TEXT NOT NULL, created TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_worktrees_scope ON agent_worktrees(scope,created);`);
    return fn(db);
  } finally {
    db.close();
  }
}
function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function getRecord(db, table, scope, id) {
  // Table names are internal constants, never supplied by a tool caller.
  const row = db
    .prepare("SELECT data FROM " + table + " WHERE id=? AND scope=?")
    .get(checkId(id), scope);
  if (!row) throw Error("Record unavailable in this workspace and OAuth session");
  return JSON.parse(row.data);
}
const listRecords = (db, table, scope, order, limit = 100) =>
  db
    .prepare("SELECT data FROM " + table + " WHERE scope=? ORDER BY " + order + " DESC LIMIT ?")
    .all(scope, limit)
    .map((r) => JSON.parse(r.data));
function assertCapacity(db, table, scope, perScope, globalLimit) {
  if (
    Number(db.prepare("SELECT COUNT(*) AS n FROM " + table + " WHERE scope=?").get(scope).n) >=
      perScope ||
    Number(db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n) >= globalLimit
  )
    throw Error("Private agent state limit reached; review local records");
}
export async function taskOperation(folder, job, op, input, { readJob } = {}) {
  const scope = scopeFor(job);
  let evidence;
  if (input.evidenceJobId !== undefined) {
    if (!readJob) throw Error("Task evidence unavailable");
    const j = await readJob(checkId(input.evidenceJobId));
    if (
      j.owner !== job.owner ||
      j.root !== job.root ||
      j.phase !== "completed" ||
      j.gate?.passed === false
    )
      throw Error("Evidence must be a completed successful owned job");
    evidence = { id: j.id, kind: j.kind, phase: j.phase, gate: j.gate ?? null };
  }
  return withAgentDb(folder, (db) =>
    transaction(db, () => {
      if (op === "task_create") {
        if (
          !bounded(input.title, 200) ||
          !bounded(input.goal, 4000) ||
          !Array.isArray(input.steps) ||
          input.steps.length < 1 ||
          input.steps.length > 24 ||
          input.steps.some((s) => !bounded(s, 500))
        )
          throw Error("Invalid task plan");
        if (input.worker !== undefined && !bounded(input.worker, 100))
          throw Error("Invalid worker label");
        if (input.parentTaskId !== undefined)
          getRecord(db, "agent_tasks", scope, input.parentTaskId);
        assertCapacity(db, "agent_tasks", scope, 100, 1500);
        const t = {
          id: randomUUID(),
          title: input.title,
          goal: input.goal,
          status: "pending",
          revision: 1,
          createdAt: now(),
          updatedAt: now(),
          steps: input.steps.map((title) => ({ title, status: "pending" })),
          summary: "",
          nextAction: "",
          ...(input.worker ? { worker: input.worker } : {}),
          ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
        };
        db.prepare("INSERT INTO agent_tasks(id,scope,updated,data) VALUES(?,?,?,?)").run(
          t.id,
          scope,
          t.updatedAt,
          encode(t),
        );
        return t;
      }
      if (op === "task_list") {
        const tasks = listRecords(db, "agent_tasks", scope, "updated", 100).map(
          ({ id, title, status, revision, parentTaskId, worker, updatedAt, steps }) => ({
            id,
            title,
            status,
            revision,
            parentTaskId: parentTaskId ?? null,
            worker: worker ?? null,
            updatedAt,
            done: steps.filter((s) => s.status === "done").length,
            total: steps.length,
          }),
        );
        return { tasks };
      }
      const t = getRecord(db, "agent_tasks", scope, input.id);
      if (op === "task_get") return t;
      if (op === "task_handoff")
        return {
          task: t,
          remaining: t.steps.map((s, i) => ({ ...s, index: i })).filter((s) => s.status !== "done"),
          note: "Resume only after the model reviews this handoff and chooses the next action. No commands are replayed.",
        };
      if (
        op !== "task_update" ||
        !Number.isInteger(input.expectedRevision) ||
        input.expectedRevision !== t.revision
      )
        throw Error("Task revision changed");
      if (["completed", "cancelled"].includes(t.status))
        throw Error("Terminal task cannot be modified");
      if (input.status !== undefined && !TASK_STATUS.includes(input.status))
        throw Error("Invalid task status");
      if (
        (input.summary !== undefined && !text(input.summary, 4000)) ||
        (input.nextAction !== undefined && !text(input.nextAction, 1500))
      )
        throw Error("Invalid handoff text");
      if (input.step !== undefined) {
        const s = input.step;
        if (
          !s ||
          !Number.isInteger(s.index) ||
          !t.steps[s.index] ||
          !STEP_STATUS.includes(s.status) ||
          (s.note !== undefined && !text(s.note, 1000))
        )
          throw Error("Invalid task step");
        if (evidence && s.status !== "done") throw Error("Evidence requires a completed step");
        t.steps[s.index] = {
          ...t.steps[s.index],
          status: s.status,
          ...(s.note !== undefined ? { note: s.note } : {}),
          ...(evidence ? { evidence } : {}),
        };
        if (s.status !== "done") delete t.steps[s.index].evidence;
      } else if (evidence) throw Error("Evidence requires a step");
      if (input.status === "completed" && t.steps.some((s) => s.status !== "done"))
        throw Error("Complete all task steps before closing");
      for (const k of ["status", "summary", "nextAction"])
        if (input[k] !== undefined) t[k] = input[k];
      t.revision++;
      t.updatedAt = now();
      db.prepare("UPDATE agent_tasks SET updated=?,data=? WHERE id=? AND scope=?").run(
        t.updatedAt,
        encode(t),
        t.id,
        scope,
      );
      return t;
    }),
  );
}
function checkpointMeta(c) {
  return {
    id: c.id,
    label: c.label,
    createdAt: c.createdAt,
    sourceJobId: c.sourceJobId ?? null,
    files: c.originals.map(({ file, sourceHash, mode }) => ({ file, sha256: sourceHash, mode })),
  };
}
export async function saveCheckpoint(
  folder,
  job,
  files,
  { readFile, label = "Before reviewed edit", sourceJobId = null, guard = async () => {} },
) {
  if (
    !job.owner ||
    !Array.isArray(files) ||
    files.length < 1 ||
    files.length > MAX_BATCH_FILES ||
    new Set(files.map((f) => String(f).normalize("NFC").toLowerCase())).size !== files.length ||
    !bounded(label, 200)
  )
    throw Error("Invalid checkpoint");
  await guard();
  const snap = await captureBatch(job.root, files, readFile);
  await guard();
  const scope = scopeFor(job);
  const c = {
    id: randomUUID(),
    label,
    createdAt: now(),
    sourceJobId,
    originals: snap.originals,
    originalHash: snap.originalHash,
  };
  await withAgentDb(folder, (db) =>
    transaction(db, () => {
      assertCapacity(db, "agent_checkpoints", scope, 128, 2000);
      db.prepare("INSERT INTO agent_checkpoints(id,scope,created,data) VALUES(?,?,?,?)").run(
        c.id,
        scope,
        c.createdAt,
        encode(c),
      );
    }),
  );
  return checkpointMeta(c);
}
export async function checkpointOperation(folder, job, op, input, { readFile, guard }) {
  const scope = scopeFor(job);
  if (op === "checkpoint_create")
    return saveCheckpoint(folder, job, input.files, {
      readFile,
      label: input.label ?? "Manual checkpoint",
      sourceJobId: job.id,
      guard,
    });
  if (op === "checkpoint_list")
    return withAgentDb(folder, (db) => ({
      checkpoints: listRecords(db, "agent_checkpoints", scope, "created", 50).map(checkpointMeta),
    }));
  if (op !== "checkpoint_restore") throw Error("Unsupported checkpoint operation");
  const c = await withAgentDb(folder, (db) => getRecord(db, "agent_checkpoints", scope, input.id));
  if (
    snapshotHash(c.originals) !== c.originalHash ||
    c.originals.some((o) => hash(o.text) !== o.sourceHash)
  )
    throw Error("Invalid checkpoint contents");
  const expected = input.expectedHashes;
  if (
    !expected ||
    typeof expected !== "object" ||
    Array.isArray(expected) ||
    Object.keys(expected).length !== c.originals.length ||
    c.originals.some(
      (o) =>
        !Object.hasOwn(expected, o.file) ||
        typeof expected[o.file] !== "string" ||
        !SHA.test(expected[o.file]),
    )
  )
    throw Error("Provide exact current SHA256 for every checkpoint file");
  const files = c.originals.map((o) => o.file);
  const current = await captureBatch(job.root, files, readFile);
  for (const o of current.originals) {
    const saved = c.originals.find((x) => x.file === o.file);
    if (o.sourceHash !== expected[o.file] || o.mode !== saved.mode)
      throw Error("Restore refused: current hash or file mode changed");
  }
  const proposals = current.originals
    .filter((o) => o.sourceHash !== c.originals.find((x) => x.file === o.file).sourceHash)
    .map((o) => {
      const saved = c.originals.find((x) => x.file === o.file);
      return {
        file: o.file,
        sourceHash: o.sourceHash,
        content: saved.text,
        proposedHash: saved.sourceHash,
      };
    });
  if (!proposals.length) return { ok: true, restored: [], checkpointId: c.id };
  const before = await saveCheckpoint(folder, job, files, {
    readFile,
    label: "Before checkpoint restore",
    sourceJobId: job.id,
    guard,
  });
  const outcome = await applyReviewedBatch(
    { root: job.root, files, ...current, proposals, proposedHash: proposalHash(proposals) },
    { readFile, guard },
  );
  return { ...outcome, checkpointId: c.id, preRestoreCheckpointId: before.id };
}
export async function appendHookEvent(folder, job, event) {
  const scope = scopeFor(job);
  return withAgentDb(folder, (db) =>
    transaction(db, () => {
      db.prepare("INSERT INTO agent_hooks(scope,at,data) VALUES(?,?,?)").run(
        scope,
        now(),
        encode(event),
      );
      db.prepare(
        "DELETE FROM agent_hooks WHERE id IN (SELECT id FROM agent_hooks ORDER BY id DESC LIMIT -1 OFFSET 2500)",
      ).run();
    }),
  );
}
// Security events share the bounded, private, OAuth/workspace-scoped audit
// journal. Only stable reason codes are recorded, never matched text or argv.
export async function securityAudit(folder, job, tool, outcome, findings = []) {
  if (!job?.root || !job?.owner) return;
  await appendHookEvent(folder, job, {
    hookId: "security-policy", event: "SecurityPolicy", jobId: job.id ?? null,
    tool, outcome, passed: false,
    findings: findings.filter(v => typeof v === "string" && /^[a-z-]{1,64}$/.test(v)).slice(0, 8),
  });
}
export async function hookHistory(folder, job) {
  const scope = scopeFor(job);
  return withAgentDb(folder, (db) =>
    db
      .prepare("SELECT at,data FROM agent_hooks WHERE scope=? ORDER BY id DESC LIMIT 60")
      .all(scope)
      .map((r) => ({ ...JSON.parse(r.data), at: r.at })),
  );
}
export async function listWorktrees(folder, job) {
  return withAgentDb(folder, (db) => ({
    worktrees: listRecords(db, "agent_worktrees", scopeFor(job), "created", 50),
  }));
}
export async function createIsolatedWorktree(
  folder,
  job,
  input,
  { prepareCommand, runCommand, guard, signal },
) {
  if (typeof input.name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(input.name))
    throw Error("Invalid worktree name");
  const scope = scopeFor(job);
  await withAgentDb(folder, (db) => assertCapacity(db, "agent_worktrees", scope, 20, 300));
  const base = await privateDirectory(path.join(folder, "agent-worktrees"));
  const parent = await privateDirectory(path.join(base, scope));
  const target = path.join(parent, input.name);
  try {
    await fs.lstat(target);
    throw Error("Worktree path already exists");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const run = async (args, worktreeTarget) => {
    await guard();
    signal?.throwIfAborted();
    const prepared = await prepareCommand({ program: "git", args, cwd: ".", timeoutMs: 120000 });
    const r = await runCommand(prepared, { signal, worktreeTarget });
    if (r.status !== "succeeded")
      throw Error("Git worktree command failed; inspect local state before retrying");
    await guard();
    return r.stdout.trim();
  };
  const top = await run(["rev-parse", "--show-toplevel"]);
  if ((await fs.realpath(top)) !== job.root) throw Error("Select the actual Git repository root");
  const revision = await run(["rev-parse", "HEAD"]);
  if (!/^[a-f0-9]{40,64}$/.test(revision)) throw Error("Invalid Git HEAD");
  // The host creates the unique, empty target; the command runner grants
  // writes only to that directory for this exact offline worktree operation.
  await fs.mkdir(target, { mode: 0o700 });
  await run(["worktree", "add", "--detach", target, revision], target);
  const w = {
    id: randomUUID(),
    name: input.name,
    revision,
    path: target,
    createdAt: now(),
    note: "Detached worktree created. The local owner must select it as the dedicated Harness workspace before use; no workspace was switched automatically.",
  };
  await withAgentDb(folder, (db) =>
    transaction(db, () =>
      db
        .prepare("INSERT INTO agent_worktrees(id,scope,created,data) VALUES(?,?,?,?)")
        .run(w.id, scope, w.createdAt, encode(w)),
    ),
  );
  return w;
}
