/** Local MCP activity and explicit notes, with bounded desktop-local detail previews. */
import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  lstatSync,
  openSync,
  closeSync,
  constants,
  realpathSync,
  fstatSync,
  readSync,
} from "node:fs";
import { join, isAbsolute, resolve, relative, sep } from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";

const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const validId = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const bounded = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 512 &&
  !/[\x00-\x1f\x7f]/.test(value);
const boot = randomUUID();
const MAX_EVENTS = 20000;
const MAX_AGE = 30 * 86400000;
// Never store arbitrary raw payloads, file contents, stdin or binary data.
// Free-text preview filtering is best effort; omit whole fields with common secret indicators.
const sensitive =
  /(?:bearer\s+\S+|basic\s+[A-Za-z0-9+/=]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+)|(?:api[_ -]?key|password|passwd|token|secret|authorization|credential|cookie|private[_ -]?key|connection[_ -]?string|database[_ -]?url)|:\/\/[^/\s]+:[^@\s]+@|(?:^|[\/\s])\.env(?:[.\s/]|$))/i;
function preview(value, limit = 1000) {
  if (typeof value !== "string") return undefined;
  if (sensitive.test(value)) return "[redacted: sensitive value]";
  const text = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return text.length > limit ? text.slice(0, limit) + "… [truncated]" : text;
}
const object = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
const strings = (value, limit = 16) =>
  Array.isArray(value)
    ? value
        .slice(0, limit)
        .map((item) => preview(item, 400))
        .filter((item) => item !== undefined)
    : undefined;
function pick(value, keys) {
  const source = object(value),
    result = {};
  for (const key of keys) {
    const item = source[key];
    if (typeof item === "string") result[key] = preview(item);
    else if (
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item)) ||
      item === null
    )
      result[key] = item;
  }
  return result;
}
function boundedJson(value, limit) {
  const json = JSON.stringify(value);
  if (json === "{}") return null;
  return Buffer.byteLength(json) <= limit
    ? json
    : JSON.stringify({ omitted: "Detail exceeded storage limit" });
}
function requestDetails(tool, payload) {
  if (!tool.startsWith("t3_")) return null;
  const p = object(payload);
  const result = pick(p, [
    "goal",
    "id",
    "kind",
    "program",
    "command",
    "cwd",
    "file",
    "path",
    "file_path",
    "source",
    "destination",
    "outputPath",
    "mode",
    "pid",
    "timeoutMs",
    "timeout_ms",
    "offset",
    "length",
    "expected_replacements",
    "server",
    "tool",
  ]);
  if (Array.isArray(p.args)) {
    // If a flag is sensitive, its following argument may also be a secret.
    result.args = p.args.some(
      (arg) =>
        typeof arg === "string" &&
        (sensitive.test(arg) ||
          /^(?:-p|-H|--header|-u|--user|--data(?:-raw|-binary)?|-d)$/i.test(arg)),
    )
      ? ["[redacted: sensitive arguments]"]
      : strings(p.args, 24);
  }
  if (Array.isArray(p.paths)) result.paths = strings(p.paths);
  if (Array.isArray(p.files))
    result.files = p.files
      .slice(0, 16)
      .map((file) =>
        typeof file === "string" ? preview(file, 400) : pick(file, ["file", "path"]),
      );
  if (Array.isArray(p.changes))
    result.changes = p.changes.slice(0, 16).map((file) => ({
      ...pick(file, ["file", "path"]),
      editCount: Array.isArray(file?.edits) ? file.edits.length : undefined,
    }));
  if (Array.isArray(p.edits)) result.editCount = p.edits.length;
  for (const key of ["content", "old_string", "new_string", "input", "plan"]) {
    if (Object.hasOwn(p, key)) result[key + "Omitted"] = true;
  }
  return boundedJson(result, 6144);
}
const PROGRESS_OPERATIONS = new Set([
  "context_collect",
  "context_search",
  "context_read",
  "code_intelligence",
  "finish",
]);
function safeIso(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}
export function agentProgressMetadata(value) {
  return (Array.isArray(value) ? value : [])
    .slice(-40)
    .filter(
      (p) =>
        PROGRESS_OPERATIONS.has(p?.operation) &&
        Number.isInteger(p.round) &&
        p.round >= 1 &&
        p.round <= 8 &&
        typeof p.ok === "boolean" &&
        safeIso(p.at),
    )
    .map((p) => ({
      round: p.round,
      operation: p.operation,
      ok: p.ok,
      at: safeIso(p.at),
      worker: typeof p.workerId === "string",
    }));
}
function responseDetails(tool, value) {
  const envelope = object(value),
    p = object(envelope.structuredContent);
  if (!tool.startsWith("t3_")) return null;
  const result = {
    isError: envelope.isError === true,
    ...pick(p, [
      "id",
      "phase",
      "kind",
      "file",
      "accessMode",
      "mode",
      "checkpointId",
      "dcTool",
      "agentOperation",
      "externalTool",
      "error",
      "summary",
      "ok",
      "code",
      "status",
      "linesRead",
      "totalLines",
      "filesSearched",
      "truncated",
    ]),
  };
  if (Array.isArray(p.files)) result.files = strings(p.files);
  if (envelope.isError === true) {
    const errorText = Array.isArray(envelope.content)
      ? envelope.content.find((c) => c?.type === "text")?.text
      : undefined;
    if (typeof errorText === "string") {
      try {
        const error = JSON.parse(errorText);
        Object.assign(result, pick(error, ["code", "message"]));
      } catch {
        /* arbitrary text payload is not recorded */
      }
    }
  }
  if (p.batchOutcome) {
    const batch = object(p.batchOutcome);
    result.batchOutcome = {
      ...pick(batch, ["ok"]),
      applied: strings(batch.applied),
      rolledBack: strings(batch.rolledBack),
      conflicts: strings(batch.conflicts),
    };
  }
  if (p.commandResult) {
    const cmd = object(p.commandResult);
    result.commandResult = {
      ...pick(cmd, [
        "exitCode",
        "signal",
        "status",
        "durationMs",
        "stdoutTruncated",
        "stderrTruncated",
      ]),
      stdoutPreview: preview(cmd.stdout, 1600),
      stderrPreview: preview(cmd.stderr, 1600),
    };
  }
  if (p.dcResult) {
    const dc = object(p.dcResult);
    const processTool = /(?:start_process|read_process_output|interact_with_process)$/.test(
      String(p.dcTool ?? tool),
    );
    let state = {};
    try {
      state = pick(JSON.parse(dc.structuredJson ?? "{}"), [
        "pid",
        "sessionId",
        "status",
        "exitCode",
        "isComplete",
        "signal",
        "outcome",
      ]);
    } catch {}
    result.dcResult = {
      ...pick(dc, ["isError", "truncated", "omittedMedia"]),
      ...state,
      ...(processTool ? { outputPreview: preview(dc.text, 2400) } : { contentOmitted: true }),
    };
  }
  if (p.agentResult)
    result.agentResult = { ...pick(p.agentResult, ["isError"]), contentOmitted: true };
  if (p.externalResult)
    result.externalResult = {
      ...pick(p.externalResult, ["isError", "truncated"]),
      contentOmitted: true,
    };
  return boundedJson(result, 8192);
}
const JOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const exec = promisify(execFile);
const MAX_TRACKED = 40;
const MAX_CAPTURE_BYTES = 24 * 1024;
const excludedPath =
  /(?:^|\/)(?:\.|[^/]*(?:secret|password|credential|token|private[_-]?key|id_rsa|id_ed25519)[^/]*|node_modules|vendor|dist|build)(?:\/|$)|(?:^|\/)\.[^/]+/i;
function eligible(name) {
  return (
    typeof name === "string" &&
    name.length <= 400 &&
    !!name &&
    !isAbsolute(name) &&
    !/[\\\x00-\x1f\x7f]/.test(name) &&
    !name.split("/").some((part) => !part || part === "." || part === "..") &&
    !excludedPath.test(name)
  );
}
function captureFile(root, name) {
  if (!eligible(name)) return { unavailable: true };
  const target = resolve(root, name);
  if (!target.startsWith(root + sep)) return { unavailable: true };
  try {
    if (realpathSync(target) !== target) return { unavailable: true };
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (st.isDirectory()) return { kind: "directory" };
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_CAPTURE_BYTES)
        return { unavailable: true };
      // Fixed-size synchronous reads avoid the Electron FileHandle idle stall;
      // no unbounded read even if a concurrent writer grows the file.
      const buffer = Buffer.alloc(st.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const current = lstatSync(target),
        opened = fstatSync(fd);
      if (
        offset !== st.size ||
        opened.size !== st.size ||
        opened.mtimeMs !== st.mtimeMs ||
        current.ino !== st.ino ||
        current.dev !== st.dev ||
        current.isSymbolicLink() ||
        realpathSync(target) !== target
      )
        return { unavailable: true };
      const bytes = buffer.subarray(0, offset);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const text = bytes.toString("utf8");
      return {
        digest,
        ...(Buffer.from(text).equals(bytes) && !text.includes("\0") ? { text } : {}),
      };
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return e.code === "ENOENT" ? { missing: true } : { unavailable: true };
  }
}
async function git(cwd, args, signal) {
  const result = await exec(
    "/usr/bin/git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      signal,
      encoding: "buffer",
      timeout: 1500,
      maxBuffer: 96 * 1024,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/var/empty",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  return result.stdout;
}
async function gitState(cwd, root, signal) {
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"], signal)).toString().trim();
  if (top !== root && !top.startsWith(root + sep)) throw Error("Git root outside workspace");
  if ((await fs.realpath(top)) !== top) throw Error("Noncanonical git root");
  const head = (await git(top, ["rev-parse", "HEAD"], signal).catch(() => Buffer.alloc(0)))
    .toString()
    .trim();
  const raw = (
    await git(
      top,
      ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
      signal,
    )
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const paths = raw.map((row) => row.slice(3)).filter(eligible);
  return {
    top,
    head: /^[a-f0-9]{40,64}$/.test(head) ? head : null,
    paths: paths.slice(0, MAX_TRACKED),
    truncated: paths.length > MAX_TRACKED,
    limited: paths.length > MAX_TRACKED || raw.length !== paths.length,
  };
}
async function workspacePaths(root, signal) {
  const pending = [""],
    paths = [];
  let directories = 0,
    limited = false;
  while (pending.length && paths.length < MAX_TRACKED && directories < MAX_TRACKED) {
    signal?.throwIfAborted();
    const dir = pending.shift();
    directories++;
    let entries;
    try {
      entries = await fs.readdir(resolve(root, dir), { withFileTypes: true });
    } catch {
      limited = true;
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const name = dir ? dir + "/" + entry.name : entry.name;
      if (!eligible(name)) continue;
      if (
        paths.length >= MAX_TRACKED ||
        (pending.length + directories >= MAX_TRACKED && entry.isDirectory())
      ) {
        limited = true;
        continue;
      }
      if (entry.isSymbolicLink()) {
        limited = true;
        continue;
      }
      if (entry.isDirectory()) pending.push(name);
      else if (entry.isFile()) paths.push(name);
    }
  }
  return { paths, limited: limited || pending.length > 0 };
}
async function gitBefore(state, name, signal) {
  if (!state.head) return { missing: true };
  try {
    const bytes = await git(state.top, ["show", state.head + ":" + name], signal);
    if (bytes.length > MAX_CAPTURE_BYTES) return { unavailable: true };
    const text = bytes.toString("utf8");
    return {
      digest: createHash("sha256").update(bytes).digest("hex"),
      ...(Buffer.from(text).equals(bytes) && !text.includes("\0") ? { text } : {}),
    };
  } catch {
    return { unavailable: true };
  }
}
function changeFor(file, before, after) {
  if (
    !eligible(file) ||
    before?.unavailable ||
    after?.unavailable ||
    JSON.stringify(before) === JSON.stringify(after)
  )
    return null;
  if (
    (before.digest && before.digest === after.digest) ||
    (before.missing && after.missing) ||
    (before.kind && before.kind === after.kind)
  )
    return null;
  const change = {
    file,
    status: before.missing ? "created" : after.missing ? "deleted" : "modified",
  };
  if (before.kind || after.kind) return { ...change, kind: "directory" };
  const oldText = before.missing ? "" : before.text,
    newText = after.missing ? "" : after.text;
  if (typeof oldText !== "string" || typeof newText !== "string")
    return { ...change, diffOmitted: true };
  // Only save changed lines, never a full snapshot. Skip all text for sensitive source.
  if (sensitive.test(oldText) || sensitive.test(newText)) return { ...change, diffOmitted: true };
  const a = oldText === "" ? [] : oldText.split("\n"),
    b = newText === "" ? [] : newText.split("\n");
  let start = 0,
    end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const removed = a.slice(start, a.length - end),
    added = b.slice(start, b.length - end);
  const lines = [
    "@@ -" +
      (removed.length ? start + 1 : start) +
      "," +
      removed.length +
      " +" +
      (added.length ? start + 1 : start) +
      "," +
      added.length +
      " @@",
    ...removed.slice(0, 30).map((line) => "-" + line.slice(0, 240)),
    ...added.slice(0, 30).map((line) => "+" + line.slice(0, 240)),
  ];
  return {
    ...change,
    removed: removed.length,
    added: added.length,
    diff: preview(lines.join("\n"), 1600),
    truncated: removed.length > 30 || added.length > 30 || lines.join("\n").length > 1600,
  };
}
/** Observe actual changes around a reviewed stage. No filesystem writes or replay.
 * Git captures dirty paths including changes to previously dirty files. Explicit DC
 * targets are tracked even outside Git. Concurrent edits can be observed too. */
export async function captureHistoryStage(job, action, signal) {
  if (
    !job.owner ||
    !JOB_ID.test(job.id) ||
    !["run", "run_dc", "run_agent", "apply"].includes(action)
  )
    return null;
  const root = job.root;
  if (!isAbsolute(root) || (await fs.realpath(root)) !== root) return null;
  let state,
    fallback,
    paths = [];
  if (action === "apply") paths = job.files ?? [job.file];
  else if (
    action === "run_dc" &&
    ["write_file", "write_pdf", "edit_block", "move_file", "create_directory"].includes(
      job.dcRequest?.tool,
    )
  ) {
    const a = job.dcRequest.args;
    paths = [a.file_path, a.path, a.outputPath, a.source, a.destination].filter(Boolean);
  } else if (
    action === "run" ||
    action === "run_agent" ||
    (action === "run_dc" &&
      [
        "start_process",
        "interact_with_process",
        "read_process_output",
        "force_terminate",
        "kill_process",
      ].includes(job.dcRequest?.tool))
  ) {
    const cwd = action === "run" ? resolve(root, job.command?.cwd ?? ".") : root;
    if (cwd !== root && !cwd.startsWith(root + sep)) return null;
    state = await gitState(cwd, root, signal).catch(() => null);
    if (!state) {
      signal?.throwIfAborted();
      fallback = await workspacePaths(cwd, signal);
      fallback.root = cwd;
      paths = fallback.paths;
    } else paths = state.paths;
  } else return null;
  const base = state?.top ?? fallback?.root ?? root;
  const allowed = [...new Set(paths.filter(eligible))].slice(0, MAX_TRACKED);
  signal?.throwIfAborted();
  const before = new Map(
    await Promise.all(allowed.map(async (name) => [name, await captureFile(base, name)])),
  );
  return {
    scope: state ? "git-worktree" : fallback ? "workspace-snapshot" : "explicit-targets",
    root: base,
    workspace: root,
    state,
    fallback,
    paths: allowed,
    before,
    limited: !!state?.limited || !!fallback?.limited || allowed.length !== paths.length,
  };
}
export async function finishHistoryStage(snapshot, signal) {
  if (!snapshot) return undefined;
  if (snapshot.scope === "unavailable")
    return { scope: snapshot.scope, limited: true, changes: [] };
  const { root, before, state, fallback } = snapshot;
  let paths = [...snapshot.paths],
    limited = snapshot.limited;
  if (state) {
    const after = await gitState(root, snapshot.workspace, signal).catch(() => null);
    if (!after || after.top !== root) return { scope: snapshot.scope, limited: true, changes: [] };
    paths.push(...after.paths);
    limited ||= after.limited;
    if (state.head && after.head && state.head !== after.head) {
      const committed = await git(
        root,
        ["diff", "--name-only", "-z", "--no-renames", state.head, after.head],
        signal,
      ).catch(() => null);
      if (committed) paths.push(...committed.toString().split("\0").filter(Boolean));
      else limited = true;
    }
  } else if (fallback) {
    const after = await workspacePaths(root, signal);
    paths.push(...after.paths);
    limited ||= after.limited;
  }
  paths = [...new Set(paths)];
  if (paths.length > MAX_TRACKED || paths.some((name) => !eligible(name))) limited = true;
  const changes = [];
  const candidates = paths.filter(eligible).slice(0, MAX_TRACKED);
  for (let i = 0; i < candidates.length; i += 8) {
    signal?.throwIfAborted();
    const group = await Promise.all(
      candidates.slice(i, i + 8).map(async (name) => {
        const after = await captureFile(root, name);
        let old = before.get(name);
        if (!old && state && !state.truncated) {
          old = await gitBefore(state, name, signal);
          if (old.unavailable && !state.paths.includes(name)) {
            const tracked = state.head
              ? await git(root, ["ls-tree", "-z", state.head, "--", name], signal).catch(() => null)
              : Buffer.alloc(0);
            if (tracked && tracked.length === 0) old = { missing: true };
          }
        }
        if (!old && fallback && !fallback.limited) old = { missing: true };
        if (!old || old.unavailable || after.unavailable) {
          limited = true;
          return null;
        }
        const change = changeFor(name, old, after);
        if (change && snapshot.workspace && snapshot.workspace !== root)
          change.file = relative(snapshot.workspace, join(root, name));
        return change;
      }),
    );
    changes.push(...group.filter(Boolean));
  }
  return { scope: snapshot.scope, limited, changes };
}
export function historyRecordJob(folder, job, observed) {
  if (!job.owner || !JOB_ID.test(job.id)) return;
  const detail = responseDetails("t3_runtime", {
    isError: job.phase !== "completed",
    structuredContent: {
      ...job,
      dcTool: job.dcRequest?.tool,
      // These previews stay local; MCP sharing/approval remains unchanged.
      commandResult: job.commandResult,
      dcResult: job.dcResult,
    },
  });
  const result = JSON.parse(detail ?? "{}");
  result.updatedAt = preview(job.updatedAt);
  const started = safeIso(job.observedStartedAt),
    finished = safeIso(job.observedFinishedAt);
  if (started) result.observedStartedAt = started;
  if (finished) result.observedFinishedAt = finished;
  if (
    [
      "needs_reapproval",
      "needs_reconciliation",
      "reviewed_no_replay",
      "cancelled_before_start",
    ].includes(job.recoveryState)
  )
    result.recoveryState = job.recoveryState;
  const progress = agentProgressMetadata(job.agentProgress);
  if (progress.length) result.agentProgress = progress;
  if (observed) {
    // Bound size by keeping metadata even if the diff preview budget is exhausted.
    result.fileActivity = { scope: observed.scope, limited: observed.limited, changes: [] };
    for (const change of observed.changes.slice(0, MAX_TRACKED)) {
      const entry = { ...change, file: preview(change.file, 400) };
      if (Buffer.byteLength(JSON.stringify(result.fileActivity)) > 12000) {
        delete entry.diff;
        entry.diffOmitted = true;
      }
      result.fileActivity.changes.push(entry);
    }
  }
  return useDb(folder, (db) => {
    const previous = db.prepare("SELECT detail_json FROM job_activity WHERE id=?").get(job.id);
    if (!observed && previous) {
      const old = JSON.parse(previous.detail_json);
      if (old.fileActivity) result.fileActivity = old.fileActivity;
    }
    db.prepare(
      "INSERT INTO job_activity(id,updated,detail_json) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,detail_json=excluded.detail_json",
    ).run(job.id, Date.now(), boundedJson(result, 32768));
    db.prepare(
      "DELETE FROM job_activity WHERE updated<? OR id IN (SELECT id FROM job_activity ORDER BY updated DESC LIMIT -1 OFFSET 2000)",
    ).run(Date.now() - MAX_AGE);
  });
}
const TITLE = `COALESCE(
  (SELECT substr(e.text,1,100) FROM events e WHERE e.conversation_id=c.id AND e.kind='user' AND e.text IS NOT NULL ORDER BY e.seq LIMIT 1),
  (SELECT substr(e.text,1,100) FROM events e WHERE e.conversation_id=c.id AND e.text IS NOT NULL ORDER BY e.seq LIMIT 1),
  (SELECT e.tool FROM events e WHERE e.conversation_id=c.id AND e.tool IS NOT NULL ORDER BY e.seq LIMIT 1)
) AS title`;
export function historyOwner(environment, session) {
  if (!bounded(environment) || !bounded(session)) throw Error("Invalid history owner");
  return hash(environment, session);
}
export function historyConversation(owner, meta, clientId) {
  if (!validId(owner)) throw Error("Invalid history owner");
  const openai = meta?.["openai/session"],
    bridge = meta?.["t3/conversation"];
  const source = bounded(openai) ? "chatgpt" : bounded(bridge) ? "dc-bridge" : "mcp";
  const key =
    source === "chatgpt" ? openai : source === "dc-bridge" ? bridge : boot + ":" + String(clientId);
  return { id: hash(owner, source, key), owner, source };
}
function safe(stat, dir) {
  if (
    (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    stat.isSymbolicLink() ||
    stat.mode & 0o077 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw Error("Unsafe MCP history storage");
}
function useDb(folder, fn, readOnly = false) {
  if (!isAbsolute(folder)) throw Error("History needs a private absolute state path");
  const dir = join(folder, "conversation-history");
  const file = join(dir, "history.sqlite");
  if (readOnly) {
    try {
      safe(lstatSync(folder), true);
      safe(lstatSync(dir), true);
      safe(lstatSync(file), false);
    } catch (e) {
      if (e.code === "ENOENT") return undefined;
      throw e;
    }
  } else {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    safe(lstatSync(folder), true);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    safe(lstatSync(dir), true);
    try {
      closeSync(
        openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    safe(lstatSync(file), false);
  }
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;");
    if (!readOnly)
      db.exec(`
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE, kind TEXT NOT NULL, tool TEXT, status TEXT NOT NULL,
        text TEXT, created INTEGER NOT NULL, finished INTEGER, run_id TEXT);
      CREATE TABLE IF NOT EXISTS job_activity (
        id TEXT PRIMARY KEY, updated INTEGER NOT NULL, detail_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_details (
        seq INTEGER PRIMARY KEY REFERENCES events(seq) ON DELETE CASCADE, request_json TEXT, response_json TEXT);
      CREATE TABLE IF NOT EXISTS conversation_aliases (
        source_id TEXT PRIMARY KEY, owner TEXT NOT NULL, target_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS conversation_owner_updated ON conversations(owner, updated DESC);
      CREATE INDEX IF NOT EXISTS event_conversation_seq ON events(conversation_id, seq DESC);
      CREATE INDEX IF NOT EXISTS event_created_seq ON events(created DESC, seq DESC);
    `);
    if (
      !readOnly &&
      !db
        .prepare("PRAGMA table_info(events)")
        .all()
        .some((column) => column.name === "run_id")
    )
      db.exec("ALTER TABLE events ADD COLUMN run_id TEXT");
    return fn(db);
  } finally {
    db.close();
  }
}
function touch(db, conversation, now) {
  if (
    !validId(conversation.id) ||
    !validId(conversation.owner) ||
    !["chatgpt", "dc-bridge", "mcp"].includes(conversation.source)
  )
    throw Error("Invalid conversation");
  const existing = db.prepare("SELECT owner FROM conversations WHERE id=?").get(conversation.id);
  if (existing && existing.owner !== conversation.owner) throw Error("Invalid conversation owner");
  db.prepare(
    "INSERT INTO conversations(id,owner,source,created,updated) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, archived=0 WHERE owner=excluded.owner",
  ).run(conversation.id, conversation.owner, conversation.source, now, now);
}
function recover(db, now) {
  db.prepare(
    "UPDATE events SET status='interrupted', finished=? WHERE status='running' AND (run_id IS NULL OR run_id<>?)",
  ).run(now, boot);
}
// The server is the sole recorder. Desktop handoffs never recover its live calls.
export function historyRecover(folder) {
  if (!isAbsolute(folder)) throw Error("History needs a private absolute state path");
  const file = join(folder, "conversation-history", "history.sqlite");
  try {
    safe(lstatSync(file), false);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  return useDb(folder, (db) => recover(db, Date.now()));
}
export function historyResolve(folder, identity) {
  if (!validId(identity.id) || !validId(identity.owner))
    throw Error("Invalid conversation identity");
  return (
    useDb(
      folder,
      (db) => {
        if (
          !db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_aliases'",
            )
            .get()
        )
          return identity;
        const row = db
          .prepare(`SELECT c.id,c.source FROM conversation_aliases a JOIN conversations c ON c.id=a.target_id
      WHERE a.source_id=? AND a.owner=? AND c.owner=? AND c.updated>=?`)
          .get(identity.id, identity.owner, identity.owner, Date.now() - MAX_AGE);
        return row ? { id: row.id, source: row.source, owner: identity.owner } : identity;
      },
      true,
    ) ?? identity
  );
}
export function historyBind(folder, identity, targetId) {
  if (
    !validId(identity.id) ||
    !validId(identity.owner) ||
    (targetId !== undefined && !validId(targetId))
  )
    throw Error("Invalid conversation binding");
  return useDb(folder, (db) => {
    if (targetId === undefined || targetId === identity.id) {
      db.prepare("DELETE FROM conversation_aliases WHERE source_id=? AND owner=?").run(
        identity.id,
        identity.owner,
      );
      return { id: identity.id, source: identity.source };
    }
    const target = db
      .prepare("SELECT id,source FROM conversations WHERE id=? AND owner=? AND updated>=?")
      .get(targetId, identity.owner, Date.now() - MAX_AGE);
    if (!target) throw Error("Conversation not found");
    const result = db
      .prepare(`INSERT INTO conversation_aliases(source_id,owner,target_id) VALUES(?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET target_id=excluded.target_id WHERE owner=excluded.owner`)
      .run(identity.id, identity.owner, targetId);
    if (!result.changes) throw Error("Invalid binding owner");
    db.prepare(
      "DELETE FROM conversation_aliases WHERE owner=? AND rowid NOT IN (SELECT rowid FROM conversation_aliases WHERE owner=? ORDER BY rowid DESC LIMIT 2000)",
    ).run(identity.owner, identity.owner);
    return target;
  });
}
function prune(db, now, owner) {
  db.prepare("DELETE FROM conversations WHERE updated < ?").run(now - MAX_AGE);
  db.prepare("DELETE FROM events WHERE created < ?").run(now - MAX_AGE);
  db.prepare(`DELETE FROM events WHERE conversation_id IN (SELECT id FROM conversations WHERE owner=?)
    AND seq <= COALESCE((SELECT e.seq FROM events e JOIN conversations c ON c.id=e.conversation_id
      WHERE c.owner=? ORDER BY e.seq DESC LIMIT 1 OFFSET ?),-1)`).run(owner, owner, MAX_EVENTS);
  db.exec(
    "DELETE FROM conversations WHERE NOT EXISTS (SELECT 1 FROM events WHERE conversation_id=conversations.id)",
  );
  // Aliases have no raw host metadata. Bound their count per owner as well.
  db.prepare(
    "DELETE FROM conversation_aliases WHERE owner=? AND rowid NOT IN (SELECT rowid FROM conversation_aliases WHERE owner=? ORDER BY rowid DESC LIMIT 2000)",
  ).run(owner, owner);
}
export function historyStart(folder, conversation, tool, payload) {
  if (typeof tool !== "string" || !/^[\w.-]{1,128}$/.test(tool)) throw Error("Invalid tool name");
  return useDb(folder, (db) => {
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      recover(db, now);
      touch(db, conversation, now);
      const row = db
        .prepare(
          "INSERT INTO events(conversation_id,kind,tool,status,created,run_id) VALUES(?, 'tool', ?, 'running', ?, ?)",
        )
        .run(conversation.id, tool, now, boot);
      const details = requestDetails(tool, payload);
      if (details !== null)
        db.prepare("INSERT INTO event_details(seq,request_json) VALUES(?,?)").run(
          row.lastInsertRowid,
          details,
        );
      prune(db, now, conversation.owner);
      db.exec("COMMIT");
      return Number(row.lastInsertRowid);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
export function historyFinish(folder, conversation, seq, status, result) {
  if (!["completed", "failed", "interrupted"].includes(status) || !Number.isSafeInteger(seq))
    throw Error("Invalid outcome");
  return useDb(folder, (db) => {
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const updated = db
        .prepare(
          "UPDATE events SET status=?, finished=? WHERE seq=? AND conversation_id=? AND status='running' AND EXISTS (SELECT 1 FROM conversations WHERE id=? AND owner=?)",
        )
        .run(status, now, seq, conversation.id, conversation.id, conversation.owner);
      if (updated.changes) {
        const event = db.prepare("SELECT tool FROM events WHERE seq=?").get(seq);
        const details = responseDetails(event.tool, result);
        if (details !== null)
          db.prepare(
            "INSERT INTO event_details(seq,response_json) VALUES(?,?) ON CONFLICT(seq) DO UPDATE SET response_json=excluded.response_json",
          ).run(seq, details);
        db.prepare("UPDATE conversations SET updated=? WHERE id=? AND owner=?").run(
          now,
          conversation.id,
          conversation.owner,
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
// Explicit notes are supplied for storage; refuse common credential patterns rather than persist them.
export function historyNote(folder, conversation, text, role = "note", recoverInterrupted = true) {
  if (!["note", "user", "assistant"].includes(role)) throw Error("Invalid note role");
  if (
    typeof text !== "string" ||
    !text.trim() ||
    Buffer.byteLength(text) > 4096 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ||
    /(?:(?:bearer|basic)\s+\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AKIA[A-Z0-9]{16})|(?:api[_ -]?key|password|passwd|token|secret)["\']?\s*[:=]\s*\S+)/i.test(
      text,
    )
  )
    throw Error("Use a short non-sensitive conversation note");
  return useDb(folder, (db) => {
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (recoverInterrupted) recover(db, now);
      touch(db, conversation, now);
      db.prepare(
        "INSERT INTO events(conversation_id,kind,status,text,created,finished) VALUES(?, ?, 'completed', ?, ?, ?)",
      ).run(conversation.id, role, text.trim(), now, now);
      prune(db, now, conversation.owner);
      db.exec("COMMIT");
      return { id: conversation.id };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
// Host-only aggregate: no conversation ids, session ids, tool names or payloads.
export function historyCallMetrics(folder, now = Date.now()) {
  const limit = 2000,
    windowMs = 86400000;
  const counts = { completed: 0, failed: 0, interrupted: 0, running: 0, other: 0 };
  const rows =
    useDb(
      folder,
      (db) =>
        db
          .prepare(
            "SELECT status,created,finished FROM events WHERE created>=? AND created<=? AND kind='tool' ORDER BY created DESC,seq DESC LIMIT ?",
          )
          .all(now - windowMs, now, limit + 1),
      true,
    ) ?? [];
  const capped = rows.length > limit;
  const durations = [];
  for (const row of rows.slice(0, limit)) {
    counts[Object.hasOwn(counts, row.status) ? row.status : "other"]++;
    if (
      ["completed", "failed", "interrupted"].includes(row.status) &&
      Number.isSafeInteger(row.finished) &&
      row.finished >= row.created &&
      row.finished <= now
    )
      durations.push(row.finished - row.created);
  }
  durations.sort((a, b) => a - b);
  const quantile = (p) =>
    durations.length ? durations[Math.ceil(durations.length * p) - 1] : null;
  const terminal = counts.completed + counts.failed + counts.interrupted;
  return {
    available: true,
    scope: "local-host",
    coverage: "recorded-tool-calls-only",
    windowMs,
    limit,
    capped,
    counts,
    responseSuccessRate: terminal ? counts.completed / terminal : null,
    latency: {
      samples: durations.length,
      p50Ms: quantile(0.5),
      p95Ms: quantile(0.95),
      maxMs: durations.at(-1) ?? null,
    },
  };
}
export function historyList(folder, owner, includeArchived = false) {
  if (owner !== undefined && !validId(owner)) throw Error("Invalid owner");
  return (
    useDb(
      folder,
      (db) =>
        db
          .prepare(`SELECT id,source,created,updated,archived,${TITLE},
      (SELECT count(*) FROM events WHERE conversation_id=c.id) AS eventCount
      FROM conversations c WHERE (? IS NULL OR owner=?) AND (? OR archived=0) AND updated>=?
      ORDER BY updated DESC LIMIT 100`)
          .all(owner ?? null, owner ?? null, Number(includeArchived), Date.now() - MAX_AGE),
      true,
    ) ?? []
  );
}
export function historyGet(folder, owner, id, before = Number.MAX_SAFE_INTEGER) {
  if (
    (owner !== undefined && !validId(owner)) ||
    !validId(id) ||
    !Number.isSafeInteger(before) ||
    before < 1
  )
    throw Error("Invalid history query");
  return (
    useDb(
      folder,
      (db) => {
        const conversation = db
          .prepare(
            `SELECT id,source,created,updated,archived,${TITLE} FROM conversations c WHERE id=? AND (? IS NULL OR owner=?) AND updated>=?`,
          )
          .get(id, owner ?? null, owner ?? null, Date.now() - MAX_AGE);
        if (!conversation) return null;
        const events = db
          .prepare(
            "SELECT seq,kind,tool,status,text,created,finished FROM events WHERE conversation_id=? AND seq<? AND created>=? ORDER BY seq DESC LIMIT 31",
          )
          .all(id, before, Date.now() - MAX_AGE);
        const more = events.length > 30;
        if (more) events.pop();
        // Detailed payload previews are desktop-local only. MCP resume/export keeps the old contract.
        if (
          owner === undefined &&
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_details'")
            .get()
        ) {
          const detail = db.prepare(
            "SELECT request_json,response_json FROM event_details WHERE seq=?",
          );
          for (const event of events) {
            const row = detail.get(event.seq);
            if (row) {
              if (row.request_json) event.request = JSON.parse(row.request_json);
              if (row.response_json) {
                event.response = JSON.parse(row.response_json);
                const id = event.response.id;
                if (
                  typeof id === "string" &&
                  JOB_ID.test(id) &&
                  event.response.kind &&
                  event.response.phase &&
                  db
                    .prepare(
                      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_activity'",
                    )
                    .get()
                ) {
                  const job = db
                    .prepare("SELECT detail_json FROM job_activity WHERE id=? AND updated>=?")
                    .get(id, Date.now() - MAX_AGE);
                  if (job) event.execution = JSON.parse(job.detail_json);
                }
              }
            }
          }
        }
        return { conversation, events: events.reverse(), nextBefore: more ? events[0].seq : null };
      },
      true,
    ) ?? null
  );
}
export function historyArchive(folder, owner, id, archived) {
  if ((owner !== undefined && !validId(owner)) || !validId(id) || typeof archived !== "boolean")
    throw Error("Invalid archive request");
  return useDb(
    folder,
    (db) =>
      Number(
        db
          .prepare("UPDATE conversations SET archived=? WHERE id=? AND (? IS NULL OR owner=?)")
          .run(Number(archived), id, owner ?? null, owner ?? null).changes,
      ) > 0,
  );
}

export function historyExisting(folder, owner, id) {
  if (!validId(owner) || !validId(id)) throw Error("Invalid history identity");
  const source = useDb(
    folder,
    (db) =>
      db
        .prepare("SELECT source FROM conversations WHERE id=? AND owner=? AND updated>=?")
        .get(id, owner, Date.now() - MAX_AGE)?.source,
    true,
  );
  if (!source) throw Error("Conversation not found");
  return { id, owner, source };
}
export function historySearch(folder, owner, query, includeArchived = false) {
  if (
    (owner !== undefined && !validId(owner)) ||
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 200
  )
    throw Error("Invalid search");
  return (
    useDb(
      folder,
      (db) => {
        const localDetails =
          owner === undefined &&
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_details'")
            .get();
        const localJobs =
          localDetails &&
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_activity'")
            .get();
        const extra = localDetails
          ? " || ' ' || COALESCE((SELECT COALESCE(d.request_json,'') || ' ' || COALESCE(d.response_json,'')" +
            (localJobs
              ? " || ' ' || COALESCE((SELECT j.detail_json FROM job_activity j WHERE j.id=json_extract(d.response_json,'$.id') AND j.updated >= (strftime('%s','now') * 1000 - 2592000000)), '')"
              : "") +
            " FROM event_details d WHERE d.seq=e.seq),'')"
          : "";
        return db
          .prepare(`SELECT c.id,c.source,c.created,c.updated,c.archived,${TITLE},
    (SELECT count(*) FROM events WHERE conversation_id=c.id) AS eventCount
    FROM conversations c WHERE (? IS NULL OR c.owner=?) AND (? OR c.archived=0) AND c.updated>=?
    AND EXISTS (SELECT 1 FROM events e WHERE e.conversation_id=c.id AND e.created>=?
      AND instr(lower(COALESCE(e.tool,'') || ' ' || COALESCE(e.text,'')${extra}),lower(?))>0)
    ORDER BY c.updated DESC LIMIT 100`)
          .all(
            owner ?? null,
            owner ?? null,
            Number(includeArchived),
            Date.now() - MAX_AGE,
            Date.now() - MAX_AGE,
            query.trim(),
          );
      },
      true,
    ) ?? []
  );
}

// Local desktop only: transfer one explicitly chosen note, never tool output or credentials.
export function historyHandoffPreview(folder, sourceId, destinationId, seq) {
  if (
    !validId(sourceId) ||
    !validId(destinationId) ||
    sourceId === destinationId ||
    !Number.isSafeInteger(seq)
  )
    throw Error("Invalid handoff request");
  return (
    useDb(
      folder,
      (db) => {
        const now = Date.now() - MAX_AGE;
        const note = db
          .prepare(`SELECT e.text FROM events e JOIN conversations c ON c.id=e.conversation_id
      WHERE c.id=? AND e.seq=? AND e.kind IN ('note','user','assistant') AND e.text IS NOT NULL AND e.created>=? AND c.updated>=?`)
          .get(sourceId, seq, now, now);
        const dest = db
          .prepare(
            `SELECT c.id,c.source,${TITLE} FROM conversations c WHERE c.id=? AND c.updated>=?`,
          )
          .get(destinationId, now);
        if (!note || !dest) throw Error("Note or destination not found");
        return { text: note.text, destination: dest };
      },
      true,
    ) ?? null
  );
}
export function historyHandoff(folder, sourceId, destinationId, seq) {
  const preview = historyHandoffPreview(folder, sourceId, destinationId, seq);
  if (!preview) throw Error("History unavailable");
  // Only local IPC can call this operation. The destination owner's future
  // MCP reads still pass normal owner checks.
  const target = useDb(
    folder,
    (db) =>
      db
        .prepare("SELECT id,owner,source FROM conversations WHERE id=? AND updated>=?")
        .get(destinationId, Date.now() - MAX_AGE),
    true,
  );
  if (!target) throw Error("Destination not found");
  return historyNote(folder, target, preview.text, "note", false);
}
export function historyDelete(folder, id) {
  if (!validId(id)) throw Error("Invalid conversation id");
  return useDb(
    folder,
    (db) => Number(db.prepare("DELETE FROM conversations WHERE id=?").run(id).changes) > 0,
  );
}
