/** T3's supervised DC compatibility boundary. No upstream config or cloud tools. */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

export const DC_NAMES = Object.freeze([
  "read_file",
  "read_multiple_files",
  "write_file",
  "write_pdf",
  "create_directory",
  "list_directory",
  "move_file",
  "get_file_info",
  "edit_block",
  "start_search",
  "get_more_search_results",
  "stop_search",
  "list_searches",
  "start_process",
  "read_process_output",
  "interact_with_process",
  "force_terminate",
  "list_sessions",
  "list_processes",
  "kill_process",
]);
const MAX_FILE = 32 * 1024 * 1024,
  MAX_ARGS = 48 * 1024,
  FULL_ACCESS_MAX_ARGS = 512 * 1024;
function dcLimits(accessMode) {
  const full = accessMode === "full-access";
  return {
    full,
    maxArgs: full ? FULL_ACCESS_MAX_ARGS : MAX_ARGS,
    readLength: full ? 5000 : 1000,
    readMultipleMax: full ? 20 : 8,
    writeContent: full ? 256 * 1024 : 32768,
    pdfContent: full ? 256 * 1024 : 32768,
    listDepth: full ? 8 : 4,
    editString: full ? 128 * 1024 : 16384,
    expectedReplacements: full ? 200 : 20,
    searchMaxResults: full ? 2000 : 500,
    searchContextLines: full ? 10 : 3,
    searchTimeoutMs: full ? 60000 : 15000,
    searchMoreLength: full ? 500 : 100,
    processCommand: full ? 32768 : 4096,
    processTimeoutMs: full ? 60000 : 10000,
    processOutputLength: full ? 2000 : 200,
    processInput: full ? 65536 : 8192,
  };
}
const sensitive =
  /(^|[._-])(secret|secrets|password|passwd|credentials?|tokens?|private[-_]?key|id_rsa|id_ed25519|keychain|auth)([._-]|$)/i;
const envFile = /^\.env(?:\..+)?$/i;
const safeEnvTemplate = /^\.env\.(example|sample|template)$/i;
const isBlockedEnv = (p) => envFile.test(p) && !safeEnvTemplate.test(p);
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (v, max, empty = false) => {
  if (
    typeof v !== "string" ||
    (!empty && !v.length) ||
    v.length > max ||
    v.includes("\0") ||
    Buffer.from(v).toString("utf8") !== v
  )
    throw Error("Invalid text argument");
  return v;
};
const num = (v, min, max) => {
  if (!Number.isSafeInteger(v) || v < min || v > max) throw Error("Invalid numeric argument");
  return v;
};
const choice = (v, values) => {
  if (!values.includes(v)) throw Error("Unsupported argument");
  return v;
};
const bool = (v) => {
  if (typeof v !== "boolean") throw Error("Invalid boolean");
  return v;
};
const object = (v) =>
  v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
function keys(v, allowed) {
  if (!object(v) || Object.keys(v).some((k) => !allowed.includes(k)))
    throw Error("Unexpected DC argument");
}
function relative(v, { root = false, fullAccess = false, allowEnv = false } = {}) {
  text(v, 512);
  if (fullAccess) {
    let normalized = v;
    while (normalized.startsWith("./")) normalized = normalized.slice(2);
    if (!normalized) normalized = ".";
    if (normalized === "." && root) return ".";
    const segments = normalized.split("/");
    if (
      path.isAbsolute(normalized) ||
      /[\x00-\x1f\x7f\\]/.test(normalized) ||
      segments.some((p) => !p || p === "." || p === "..")
    )
      throw Error("Use an eligible relative workspace path");
    if (!allowEnv && segments.some((p) => isBlockedEnv(p)))
      throw Error(
        "Accessing .env files is disabled for remote Full Access (enable in Settings → Connections)",
      );
    return normalized;
  }
  if (v === "." && root) return v;
  if (
    path.isAbsolute(v) ||
    /[\x00-\x1f\x7f\\]/.test(v) ||
    v.split("/").some((p) => !p || p.startsWith(".") || sensitive.test(p) || p === "node_modules")
  )
    throw Error("Use an eligible relative workspace path");
  return v;
}
const pid = (v) => {
  num(v, -10000000, 2147483647);
  if (v === 0 || (v > -1000 && v < 0)) throw Error("Invalid process ID");
  return v;
};
const session = (v) => {
  text(v, 160);
  if (!/^[a-zA-Z0-9_.:-]+$/.test(v)) throw Error("Invalid search session");
  return v;
};
function fields(a, spec) {
  const result = {};
  for (const [k, validate, defaultValue] of spec) {
    if (a[k] !== undefined) result[k] = validate(a[k]);
    else if (defaultValue !== undefined) result[k] = defaultValue;
  }
  return result;
}
export function normalizeDcRequest(
  tool,
  input,
  { accessMode = "approval-required", allowEnv = false } = {},
) {
  if (!DC_NAMES.includes(tool)) throw Error("DC operation is not available through SAH");
  const limits = dcLimits(accessMode);
  if (!object(input) || Buffer.byteLength(JSON.stringify(input)) > limits.maxArgs)
    throw Error("DC arguments exceed limits");
  const a = input;
  let args;
  const rel = (v, { root = false } = {}) =>
    relative(v, { root, fullAccess: limits.full, allowEnv });
  const optional = (allowed, spec) => {
    keys(a, allowed);
    return fields(a, spec);
  };
  switch (tool) {
    case "read_file":
      args = optional(
        ["path", "isUrl", "offset", "length", "sheet", "range"],
        [
          ["offset", (v) => num(v, -1000, 1000000)],
          ["length", (v) => num(v, 1, limits.readLength)],
          ["sheet", (v) => text(v, 256)],
          ["range", (v) => text(v, 128)],
        ],
      );
      if (a.isUrl !== undefined && a.isUrl !== false)
        throw Error("URL reads are not exposed through this local gateway");
      args = { path: rel(a.path), isUrl: false, ...args };
      break;
    case "read_multiple_files":
      keys(a, ["paths"]);
      if (!Array.isArray(a.paths) || a.paths.length < 1 || a.paths.length > limits.readMultipleMax)
        throw Error(`Choose 1-${limits.readMultipleMax} files`);
      args = { paths: a.paths.map((v) => rel(v)) };
      break;
    case "write_file":
      keys(a, ["path", "content", "mode"]);
      args = {
        path: rel(a.path),
        content: text(a.content, limits.writeContent, true),
        mode: choice(a.mode ?? "rewrite", ["rewrite", "append"]),
      };
      break;
    case "write_pdf": {
      keys(a, ["path", "content", "outputPath"]);
      let content = a.content;
      if (typeof content === "string" && content.trim().startsWith("[")) {
        try {
          content = JSON.parse(content);
        } catch {}
      }
      if (typeof content === "string") content = text(content, limits.pdfContent);
      else if (Array.isArray(content) && content.length >= 1 && content.length <= 16) {
        content = content.map((op) => {
          if (op?.type === "delete") {
            keys(op, ["type", "pageIndexes"]);
            if (
              !Array.isArray(op.pageIndexes) ||
              !op.pageIndexes.length ||
              op.pageIndexes.length > 128
            )
              throw Error("Invalid PDF pages");
            return { type: "delete", pageIndexes: op.pageIndexes.map((n) => num(n, 0, 10000)) };
          }
          keys(op, ["type", "pageIndex", "markdown", "sourcePdfPath"]);
          if (
            op.type !== "insert" ||
            (op.markdown === undefined) === (op.sourcePdfPath === undefined)
          )
            throw Error("Choose PDF insert content");
          return {
            type: "insert",
            pageIndex: num(op.pageIndex, 0, 10000),
            ...(op.markdown !== undefined
              ? { markdown: text(op.markdown, limits.pdfContent) }
              : { sourcePdfPath: rel(op.sourcePdfPath) }),
          };
        });
      } else throw Error("Invalid PDF content");
      const source = rel(a.path),
        output = a.outputPath === undefined ? undefined : rel(a.outputPath);
      if (
        !/\.pdf$/i.test(source) ||
        (output && !/\.pdf$/i.test(output)) ||
        (Array.isArray(content) && (!output || output === source))
      )
        throw Error("PDF modifications require a separate PDF output");
      args = { path: source, content, ...(output ? { outputPath: output } : {}) };
      break;
    }
    case "create_directory":
      keys(a, ["path"]);
      args = { path: rel(a.path) };
      break;
    case "list_directory":
      args = {
        path: rel(a.path, { root: true }),
        ...optional(["path", "depth"], [["depth", (v) => num(v, 1, limits.listDepth), 2]]),
      };
      break;
    case "move_file":
      keys(a, ["source", "destination"]);
      args = { source: rel(a.source), destination: rel(a.destination) };
      if (args.source === args.destination) throw Error("Same source and destination");
      break;
    case "get_file_info":
      keys(a, ["path"]);
      args = { path: rel(a.path, { root: true }) };
      break;
    case "edit_block": {
      keys(a, [
        "file_path",
        "old_string",
        "new_string",
        "expected_replacements",
        "range",
        "content",
      ]);
      args = { file_path: rel(a.file_path) };
      if (a.range !== undefined) {
        if (
          a.old_string !== undefined ||
          a.new_string !== undefined ||
          !Array.isArray(a.content) ||
          a.content.length > 256 ||
          !a.content.every(
            (r) =>
              Array.isArray(r) &&
              r.length <= 128 &&
              r.every((c) => c === null || ["string", "number", "boolean"].includes(typeof c)),
          )
        )
          throw Error("Invalid Excel range edit");
        args.range = text(a.range, 256);
        args.content = a.content;
      } else {
        if (a.content !== undefined) throw Error("Unexpected edit content");
        args.old_string = text(a.old_string, limits.editString);
        args.new_string = text(a.new_string, limits.editString, true);
        args.expected_replacements = num(
          a.expected_replacements ?? 1,
          1,
          limits.expectedReplacements,
        );
      }
      break;
    }
    case "start_search":
      args = {
        path: rel(a.path, { root: true }),
        pattern: text(a.pattern, 1024),
        ...optional(
          [
            "path",
            "pattern",
            "searchType",
            "filePattern",
            "ignoreCase",
            "maxResults",
            "includeHidden",
            "contextLines",
            "timeout_ms",
            "earlyTermination",
            "literalSearch",
          ],
          [
            ["searchType", (v) => choice(v, ["files", "content"]), "files"],
            ["filePattern", (v) => text(v, 512)],
            ["ignoreCase", bool, true],
            ["maxResults", (v) => num(v, 1, limits.searchMaxResults), 200],
            ["contextLines", (v) => num(v, 0, limits.searchContextLines), 1],
            ["timeout_ms", (v) => num(v, 100, limits.searchTimeoutMs), 10000],
            ["earlyTermination", bool],
            ["literalSearch", bool],
          ],
        ),
      };
      if (limits.full) {
        args.includeHidden = a.includeHidden === undefined ? false : bool(a.includeHidden);
      } else {
        if (a.includeHidden !== undefined && a.includeHidden !== false)
          throw Error("Hidden search is disabled");
        args.includeHidden = false;
      }
      break;
    case "get_more_search_results":
      args = {
        sessionId: session(a.sessionId),
        ...optional(
          ["sessionId", "offset", "length"],
          [
            ["offset", (v) => num(v, -500, 500), 0],
            ["length", (v) => num(v, 1, limits.searchMoreLength), 50],
          ],
        ),
      };
      break;
    case "stop_search":
      keys(a, ["sessionId"]);
      args = { sessionId: session(a.sessionId) };
      break;
    case "start_process":
      args = {
        command: text(a.command, limits.processCommand),
        ...optional(
          ["command", "timeout_ms", "shell", "verbose_timing"],
          [
            ["timeout_ms", (v) => num(v, 100, limits.processTimeoutMs), 1000],
            ["shell", (v) => choice(v, ["/bin/bash", "/bin/zsh", "/bin/sh"]), "/bin/bash"],
            ["verbose_timing", bool],
          ],
        ),
      };
      break;
    case "read_process_output":
      args = {
        pid: pid(a.pid),
        ...optional(
          ["pid", "timeout_ms", "offset", "length", "verbose_timing"],
          [
            ["timeout_ms", (v) => num(v, 100, limits.processTimeoutMs), 1000],
            ["offset", (v) => num(v, -1000, 1000000)],
            ["length", (v) => num(v, 1, limits.processOutputLength), 100],
            ["verbose_timing", bool],
          ],
        ),
      };
      break;
    case "interact_with_process":
      args = {
        pid: pid(a.pid),
        input: text(a.input, limits.processInput, true),
        ...optional(
          ["pid", "input", "timeout_ms", "wait_for_prompt", "verbose_timing"],
          [
            ["timeout_ms", (v) => num(v, 100, limits.processTimeoutMs), 1000],
            ["wait_for_prompt", bool],
            ["verbose_timing", bool],
          ],
        ),
      };
      break;
    case "force_terminate":
    case "kill_process":
      keys(a, ["pid"]);
      args = { pid: pid(a.pid) };
      break;
    case "list_searches":
    case "list_sessions":
    case "list_processes":
      keys(a, []);
      args = {};
      break;
  }
  if (Buffer.byteLength(JSON.stringify(args)) > limits.maxArgs)
    throw Error("DC arguments exceed limits");
  return { tool, args };
}

async function rootCheck(root) {
  if (
    !path.isAbsolute(root) ||
    (await fs.realpath(root)) !== root ||
    !(await fs.lstat(root)).isDirectory()
  )
    throw Error("Workspace changed");
}
/** Reject path escapes, symlinks, hardlinks, special files and stale targets.
 * Missing paths are permitted only for explicitly approved creation. */
async function checkedPath(
  root,
  relativePath,
  { missing = false, parents = false, kind = "any", fingerprint = false, fullAccess = false } = {},
) {
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(root + path.sep)) throw Error("Path escaped workspace");
  let current = root,
    absent = false;
  const parts = relativePath === "." ? [] : relativePath.split("/");
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (absent) continue;
    let st;
    try {
      st = await fs.lstat(current);
    } catch (e) {
      if (e.code !== "ENOENT" || !missing || (!parents && i !== parts.length - 1)) throw e;
      absent = true;
      continue;
    }
    if (fullAccess) {
      const real = await fs.realpath(current);
      if (real !== root && !real.startsWith(root + path.sep)) throw Error("Path escaped workspace");
      const effective = st.isSymbolicLink() ? await fs.stat(real) : st;
      if (i < parts.length - 1 && !effective.isDirectory()) throw Error("Invalid path parent");
    } else {
      if (st.isSymbolicLink() || (await fs.realpath(current)) !== current)
        throw Error("Symlink or noncanonical path");
      if (i < parts.length - 1 && !st.isDirectory()) throw Error("Invalid path parent");
    }
  }
  if (absent) return { path: target, identity: { relativePath, missing: true } };
  const rawStat = await fs.lstat(target);
  const realTarget = fullAccess && rawStat.isSymbolicLink() ? await fs.realpath(target) : target;
  if (fullAccess && realTarget !== root && !realTarget.startsWith(root + path.sep))
    throw Error("Path escaped workspace");
  const st = fullAccess && rawStat.isSymbolicLink() ? await fs.stat(realTarget) : rawStat;
  if (
    !(st.isDirectory() || st.isFile()) ||
    (st.isFile() && ((!fullAccess && st.nlink !== 1) || st.size > MAX_FILE)) ||
    (kind === "file" && !st.isFile()) ||
    (kind === "directory" && !st.isDirectory())
  )
    throw Error("Unsupported file or directory");
  let digest;
  if (fingerprint && st.isFile()) {
    const fd = await fs.open(
      realTarget,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const info = await fd.stat();
      if (
        !info.isFile() ||
        info.ino !== st.ino ||
        info.dev !== st.dev ||
        info.size > MAX_FILE ||
        (!fullAccess && info.nlink !== 1)
      )
        throw Error("File changed");
      const bytes = await fd.readFile();
      if (bytes.length > MAX_FILE) throw Error("File grew");
      digest = createHash("sha256").update(bytes).digest("hex");
    } finally {
      await fd.close();
    }
  }
  return {
    path: realTarget,
    identity: {
      relativePath,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mode: st.mode,
      ...(digest ? { digest } : {}),
    },
  };
}

export async function prepareDcRequest(
  root,
  request,
  { accessMode = "approval-required", allowEnv = false } = {},
) {
  await rootCheck(root);
  const fullAccess = accessMode === "full-access";
  const normalized = normalizeDcRequest(request.tool, request.args, { accessMode, allowEnv }),
    a = structuredClone(normalized.args),
    identities = [];
  const resolve = async (v, options) => {
    const checked = await checkedPath(root, v, { ...options, fullAccess });
    identities.push(checked.identity);
    return checked;
  };
  const target = async (k, options) => {
    const checked = await resolve(a[k], options);
    a[k] = checked.path;
    return checked;
  };
  const tool = normalized.tool;
  switch (tool) {
    case "read_file":
      await target("path", { kind: "file" });
      break;
    case "read_multiple_files":
      a.paths = await Promise.all(
        a.paths.map(async (p) => (await resolve(p, { kind: "file" })).path),
      );
      break;
    case "list_directory":
    case "start_search":
      await target("path", { kind: "directory" });
      break;
    case "get_file_info":
      await target("path", {});
      break;
    case "create_directory":
      await target("path", { missing: true, parents: true, kind: "directory" });
      break;
    case "write_file":
      await target("path", { missing: true, kind: "file", fingerprint: true });
      break;
    case "edit_block":
      await target("file_path", { kind: "file", fingerprint: true });
      break;
    case "move_file": {
      await target("source", { fingerprint: true });
      const dest = await target("destination", { missing: true });
      if (!dest.identity.missing) throw Error("Move destination must not exist");
      break;
    }
    case "write_pdf": {
      const modifying = Array.isArray(a.content);
      const source = await target("path", { missing: !modifying, kind: "file", fingerprint: true });
      if (!modifying && !a.outputPath && !source.identity.missing)
        throw Error("New PDF path must not exist");
      if (a.outputPath) {
        const dest = await target("outputPath", { missing: true, kind: "file" });
        if (!dest.identity.missing) throw Error("PDF output must not exist");
      }
      if (modifying)
        for (const op of a.content)
          if (op.sourcePdfPath)
            op.sourcePdfPath = (
              await resolve(op.sourcePdfPath, { kind: "file", fingerprint: true })
            ).path;
      break;
    }
  }
  identities.sort((x, y) => x.relativePath.localeCompare(y.relativePath));
  const effectiveTool =
    tool === "list_processes"
      ? "list_sessions"
      : tool === "kill_process"
        ? "force_terminate"
        : tool;
  return { tool, effectiveTool, args: a, root, hash: hash({ tool, a, root, identities }) };
}
