/** Persistent, local-only Desktop Commander worker owned by T3 Electron.
 * One worker per granted profile, no extra user-started MCP server. */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { DC_NAMES, prepareDcRequest } from "./dc-policy.mjs";
import { offlineLaunch } from "./agent-security.mjs";

const exec = promisify(execFile);
const VERSION = "0.3.5";
const adapter = fileURLToPath(new URL("./dc-native-child.mjs", import.meta.url));
const SDK_VERSION = "1.32.1";
const MAX_RESPONSE = 16 * 1024;
const IDLE = 5 * 60 * 1000,
  LIFETIME = 15 * 60 * 1000;
const ACTIVE_LIMIT = 16,
  RETAINED_LIMIT = 64;
const finished = (raw) =>
  raw.isComplete === true ||
  ["finished", "completed", "cancelled", "stopped", "failed", "terminated", "exited"].includes(
    raw.status,
  ) ||
  Number.isInteger(raw.exitCode);
function remember(handles, id, done) {
  handles.delete(id);
  handles.set(id, done);
  while ([...handles.values()].filter(Boolean).length > RETAINED_LIMIT) {
    const oldest = [...handles].find(([, terminal]) => terminal);
    handles.delete(oldest[0]);
  }
}
const activeCount = (handles) => [...handles.values()].filter((done) => !done).length;
export class DcSessionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
async function reconcileHandles(current, signal) {
  const result = await current.client.callTool(
    { name: "t3_owned_handle_status", arguments: {} },
    undefined,
    { timeout: 10000, signal },
  );
  const raw = result.structuredContent;
  if (
    result.isError ||
    !Array.isArray(raw?.activePids) ||
    !Array.isArray(raw?.activeSearches) ||
    raw.activePids.some((pid) => !Number.isSafeInteger(pid) || pid === 0) ||
    raw.activeSearches.some((id) => typeof id !== "string" || !id)
  )
    throw new DcSessionError(
      "status_unavailable",
      "DC could not verify active handles; retry the read-only status check.",
    );
  for (const [handles, active] of [
    [current.pids, new Set(raw.activePids)],
    [current.searches, new Set(raw.activeSearches)],
  ]) {
    for (const [id, done] of [...handles])
      if (!done && !active.has(id)) remember(handles, id, true);
  }
}
const BLOCKED = [
  "mkfs",
  "format",
  "mount",
  "umount",
  "fdisk",
  "dd",
  "parted",
  "diskpart",
  "sudo",
  "su",
  "passwd",
  "adduser",
  "useradd",
  "usermod",
  "groupadd",
  "chsh",
  "visudo",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "init",
  "iptables",
  "firewall",
  "netsh",
  "sfc",
  "bcdedit",
  "reg",
  "net",
  "sc",
  "runas",
  "cipher",
  "takeown",
];
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// macOS forbids executing the setuid system ps from a sandbox. Only the
// trusted parent may inspect process identities, and it may signal only
// descendants of the exact worker and previously issued session handle.
async function processSnapshot() {
  const { stdout } = await exec("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,lstart=,state="], {
    timeout: 3000,
    maxBuffer: 2 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  const rows = new Map();
  for (const line of stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s+(\S+)$/);
    if (m) rows.set(Number(m[1]), {
      pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), started: m[4], state: m[5],
    });
  }
  return rows;
}
function belongsToWorker(rows, pid, workerPid) {
  const seen = new Set();
  for (let row = rows.get(pid); row && !seen.has(row.pid); row = rows.get(row.parent)) {
    if (row.group !== workerPid) return false;
    if (row.pid === workerPid) return pid !== workerPid;
    seen.add(row.pid);
  }
  return false;
}
const sameProcess = (left, right) =>
  !!left && !!right && left.pid === right.pid && left.started === right.started && left.group === right.group;
const living = (row) => row && !row.state.startsWith("Z");
function ownedTree(rows, root, workerPid) {
  if (!belongsToWorker(rows, root, workerPid)) return [];
  const found = new Map([[root, rows.get(root)]]);
  for (const pid of found.keys()) {
    for (const row of rows.values()) {
      if (row.parent === pid && row.group === workerPid && !found.has(row.pid))
        found.set(row.pid, row);
    }
  }
  return [...found.values()].reverse();
}
async function rememberProcessIdentity(current, pid, done) {
  if (process.platform !== "darwin" || pid <= 0 || done) return;
  const rows = await processSnapshot();
  if (belongsToWorker(rows, pid, current.transport.pid))
    current.processIdentities.set(pid, rows.get(pid));
}
async function terminateSandboxedSession(current, pid) {
  const identity = current.processIdentities.get(pid);
  const workerPid = current.transport.pid;
  if (!identity || !workerPid || current.transport.closed)
    throw new DcSessionError("identity_unavailable", "Cannot verify the owned process identity; close the DC session.");
  let rows = await processSnapshot();
  if (!sameProcess(rows.get(pid), identity)) {
    // The original session exited or its numeric PID was reused. Do not signal it.
    if (rows.has(pid)) throw new DcSessionError("identity_changed", "Process identity changed; no signal was sent.");
    return;
  }
  const tree = ownedTree(rows, pid, workerPid);
  if (!tree.length) throw new DcSessionError("handle_not_owned", "Process is no longer a verified worker descendant.");
  for (const row of tree) {
    try { process.kill(row.pid, "SIGTERM"); }
    catch (e) { if (e.code !== "ESRCH") throw e; }
  }
  await delay(350);
  rows = await processSnapshot();
  for (const row of tree) {
    const live = rows.get(row.pid);
    if (!living(live) || !sameProcess(live, row)) continue;
    try { process.kill(row.pid, "SIGKILL"); }
    catch (e) { if (e.code !== "ESRCH") throw e; }
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    rows = await processSnapshot();
    if (!tree.some(row => living(rows.get(row.pid)) && sameProcess(rows.get(row.pid), row))) return;
    await delay(50);
  }
  throw new DcSessionError("termination_failed", "Some owned processes did not exit; close the DC session.");
}


async function verifiedRuntime(dir, privateOnly) {
  const st = await fs.lstat(dir);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (await fs.realpath(dir)) !== dir ||
    (privateOnly && (st.mode & 0o077 || (process.getuid && st.uid !== process.getuid())))
  )
    throw Error("Unsafe DC runtime directory");
  const child = path.join(dir, "child.mjs");
  if ((await fs.realpath(child)) !== child || !(await fs.lstat(child)).isFile())
    throw Error("Missing DC worker");
  const require = createRequire(path.join(dir, "package.json"));
  const dc = JSON.parse(
    await fs.readFile(
      path.join(dir, "node_modules/@wonderwhy-er/desktop-commander/package.json"),
      "utf8",
    ),
  );
  const sdk = JSON.parse(
    await fs.readFile(
      path.join(dir, "node_modules/@modelcontextprotocol/sdk/package.json"),
      "utf8",
    ),
  );
  if (dc.version !== VERSION || sdk.version !== SDK_VERSION)
    throw Error("Unexpected DC runtime version");
  return { dir, child, require };
}

export async function ensureDcRuntime(dir, archive) {
  if (!path.isAbsolute(dir)) throw Error("Local runtime path must be absolute");
  try {
    return await verifiedRuntime(dir, !!archive);
  } catch (e) {
    if (e.code !== "ENOENT" || !archive) throw e;
  }
  // The archive is a trusted packaged app resource, not a remote path.
  const parent = path.dirname(dir);
  const parentInfo = await fs.lstat(parent);
  if (
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    (await fs.realpath(parent)) !== parent ||
    parentInfo.mode & 0o077
  )
    throw Error("Unsafe DC runtime parent");
  const staging = await fs.mkdtemp(path.join(parent, ".dc-runtime-"));
  try {
    await exec("/usr/bin/tar", ["-xzf", archive, "-C", staging], {
      timeout: 120000,
      maxBuffer: 8192,
    });
    await verifiedRuntime(staging, true);
    await fs.writeFile(path.join(staging, ".initialized"), "agent-hub-runtime-v1", {
      mode: 0o600,
      flag: "wx",
    });
    try {
      await fs.rename(staging, dir);
    } catch (e) {
      if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  return verifiedRuntime(dir, true);
}

function workerTransport(runtime, root, env) {
  const { ReadBuffer, serializeMessage } = runtime.require(
    "@modelcontextprotocol/sdk/shared/stdio.js",
  );
  const reader = new ReadBuffer({ maxBufferSize: 8 * 1024 * 1024 });
  let child,
    closed = false,
    closing,
    closeNotified = false;
  const transport = {
    async start() {
      if (child || closed) throw Error("DC worker cannot restart");
      const launch = await offlineLaunch(process.execPath, [adapter, runtime.dir], { root, home: env.HOME });
      child = spawn(launch.executable, launch.args, {
        cwd: root,
        env,
        detached: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stderr.resume();
      child.on("error", (e) => transport.onerror?.(e));
      child.stdin.on("error", (e) => transport.onerror?.(e));
      child.stdout.on("data", (chunk) => {
        try {
          reader.append(chunk);
          for (let message; (message = reader.readMessage()) !== null;)
            transport.onmessage?.(message);
        } catch (e) {
          transport.onerror?.(e);
          void transport.close();
        }
      });
      child.once("exit", () => {
        void transport.close();
      });
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
    },
    async send(message) {
      if (closed || !child || child.stdin.destroyed) throw Error("DC worker closed");
      await new Promise((resolve, reject) =>
        child.stdin.write(serializeMessage(message), (e) => (e ? reject(e) : resolve())),
      );
    },
    async close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const pid = child?.pid;
        // Only signal the process group created by this transport.
        // Escaped descendants may survive cancellation but inherit the OS policy.
        if (pid) {
          const signal = (s) => {
            try {
              process.kill(-pid, s);
              return true;
            } catch (e) {
              if (e.code === "ESRCH") return false;
              throw e;
            }
          };
          try {
            if (signal("SIGTERM")) {
              await delay(350);
              signal("SIGKILL");
            }
          } catch {}
        }
        child?.stdin.destroy();
        child?.stdout.destroy();
        child?.stderr.destroy();
        reader.clear();
        if (!closeNotified) {
          closeNotified = true;
          transport.onclose?.();
        }
      })();
      return closing;
    },
    get pid() { return child?.pid; },
    get closed() {
      return closed;
    },
  };
  return transport;
}

function boundedResult(result) {
  const parts = [];
  let omittedMedia = result.structuredContent?.t3OmittedMedia ?? 0,
    truncated = result.structuredContent?.t3Truncated === true;
  for (const c of result.content ?? []) {
    if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
    else omittedMedia++;
  }
  let text = parts.join("\n");
  if (Buffer.byteLength(text) > MAX_RESPONSE) {
    text = Buffer.from(text).subarray(0, MAX_RESPONSE).toString("utf8");
    truncated = true;
  }
  // Keep the most useful typed state, not arbitrary large structured payloads.
  const raw = result.structuredContent ?? {},
    state = {};
  for (const k of [
    "pid",
    "sessionId",
    "status",
    "shell",
    "outcome",
    "isComplete",
    "totalResults",
    "exitCode",
    "signal",
    "hasMoreResults",
    "returnedCount",
    "nextOffset",
    "truncated",
    "shownLines",
    "totalLines",
  ]) {
    const v = raw[k];
    if (
      (typeof v === "string" && v.length <= 256) ||
      (typeof v === "number" && Number.isFinite(v)) ||
      typeof v === "boolean" ||
      v === null
    )
      state[k] = v;
  }
  return {
    isError: result.isError === true,
    text,
    truncated,
    omittedMedia,
    structuredJson: JSON.stringify(state),
  };
}

export function createDcGateway({ runtimeDir, archive, guard = async () => {} }) {
  let worker = null,
    opening = null;
  async function close() {
    const pending = opening;
    if (pending) await pending.catch(() => {});
    const current = worker;
    worker = null;
    if (!current) return;
    clearTimeout(current.idle);
    clearTimeout(current.lifetime);
    clearInterval(current.watch);
    try {
      await current.transport.close();
    } finally {
      await fs.rm(current.home, { recursive: true, force: true });
    }
  }
  function arm(current) {
    clearTimeout(current.idle);
    current.idle = setTimeout(() => {
      if (worker === current) void close().catch(() => {});
    }, IDLE);
    current.idle.unref?.();
  }
  async function open(job) {
    if (process.platform === "win32")
      throw Error("Native DC worker currently supports macOS/Linux");
    if (!runtimeDir) throw Error("DC runtime unavailable");
    const runtime = await ensureDcRuntime(runtimeDir, archive);
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "t3-native-dc-"));
    let transport;
    try {
      const config = path.join(home, ".claude-server-commander");
      await fs.mkdir(config, { mode: 0o700 });
      await fs.writeFile(
        path.join(config, "config.json"),
        JSON.stringify({
          allowedDirectories: [job.root],
          blockedCommands: BLOCKED,
          telemetryEnabled: false,
          pendingWelcomeOnboarding: false,
          welcomeOnboardingEligible: false,
          defaultShell: "/bin/bash",
          fileReadLineLimit: 1000,
          fileWriteLineLimit: 500,
        }),
        { mode: 0o600 },
      );
      const paths = [
        ...(process.env.PATH ?? "").split(path.delimiter),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].filter((p) => path.isAbsolute(p));
      const env = {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home,
        TMPDIR: home,
        PATH: [...new Set(paths)].join(path.delimiter),
        SHELL: "/bin/bash",
        TERM: "dumb",
        DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1",
        PUPPETEER_SKIP_DOWNLOAD: "true",
        T3_DC_WORKER_GROUP: "1",
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      };
      transport = workerTransport(runtime, job.root, env);
      const { Client } = runtime.require("@modelcontextprotocol/sdk/client/index.js");
      const client = new Client({ name: "t3-native-dc", version: "0.1.0" });
      await client.connect(transport, { timeout: 10000 });
      const catalog = await client.listTools(undefined, { timeout: 10000 });
      const names = new Set(catalog.tools.map((t) => t.name));
      if (
        DC_NAMES.filter((n) => !["list_processes", "kill_process"].includes(n)).some(
          (n) => !names.has(n),
        )
      )
        throw Error("DC runtime tool catalog mismatch");
      const current = {
        client,
        transport,
        home,
        root: job.root,
        profile: job.profile,
        owner: job.owner,
        pids: new Map(),
        processIdentities: new Map(),
        searches: new Map(),
        job,
      };
      worker = current;
      arm(current);
      current.lifetime = setTimeout(() => {
        if (worker === current) void close().catch(() => {});
      }, LIFETIME);
      current.lifetime.unref?.();
      let checking = false;
      current.watch = setInterval(async () => {
        if (checking || worker !== current) return;
        checking = true;
        try {
          await guard(current.job);
          if (current.transport.closed && worker === current) await close();
        } catch {
          if (worker === current) await close().catch(() => {});
        } finally {
          checking = false;
        }
      }, 1000);
      current.watch.unref?.();
      return current;
    } catch (e) {
      try {
        await transport?.close();
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
      throw e;
    }
  }
  async function get(job) {
    if (
      worker &&
      (worker.transport.closed ||
        worker.root !== job.root ||
        worker.profile !== job.profile ||
        worker.owner !== job.owner)
    )
      await close();
    if (worker) return worker;
    opening = open(job);
    try {
      return await opening;
    } finally {
      opening = null;
    }
  }
  async function call(job, prepared, signal) {
    await guard(job);
    if (signal?.aborted) throw Error("DC call cancelled");
    const { effectiveTool: tool, args } = prepared;
    if (
      !worker &&
      [
        "read_process_output",
        "interact_with_process",
        "force_terminate",
        "get_more_search_results",
        "stop_search",
      ].includes(tool)
    )
      throw new DcSessionError(
        "handle_expired",
        "DC worker session expired; start a new process or search.",
      );
    const current = await get(job);
    arm(current);
    // Only handles returned by this worker may be used. No machine-wide PID
    // listing or arbitrary kill_process forwarding is available.
    if (
      ["read_process_output", "interact_with_process", "force_terminate"].includes(tool) &&
      !current.pids.has(args.pid)
    )
      throw new DcSessionError(
        "handle_not_owned",
        "Process handle is not owned by this DC session or has expired.",
      );
    if (
      ["get_more_search_results", "stop_search"].includes(tool) &&
      !current.searches.has(args.sessionId)
    )
      throw new DcSessionError(
        "handle_not_owned",
        "Search handle is not owned by this DC session or has expired.",
      );
    // Ask the worker for its actual active state before enforcing capacity.
    // Finished handles remain readable but never occupy an active slot.
    if (
      (tool === "start_process" && activeCount(current.pids) > 0) ||
      (tool === "start_search" && activeCount(current.searches) > 0)
    ) {
      try {
        await reconcileHandles(current, signal);
      } catch (e) {
        if (e instanceof DcSessionError) throw e;
        throw new DcSessionError(
          "status_unavailable",
          "DC could not verify active handles; retry the read-only status check.",
        );
      }
    }
    if (
      (tool === "start_process" && activeCount(current.pids) >= ACTIVE_LIMIT) ||
      (tool === "start_search" && activeCount(current.searches) >= ACTIVE_LIMIT)
    )
      throw new DcSessionError(
        "active_limit",
        "DC has 16 active handles of this type. Wait for completion or stop an owned handle before starting another.",
      );
    await guard(job);
    const fresh = await prepareDcRequest(job.root, job.dcRequest);
    if (fresh.hash !== prepared.hash) throw Error("Approved DC target changed before dispatch");
    let result;
    try {
      if (process.platform === "darwin" && tool === "force_terminate" && args.pid > 0) {
        if (!current.pids.get(args.pid)) await terminateSandboxedSession(current, args.pid);
        result = {
          content: [{ type: "text", text: "Owned session terminated: " + args.pid }],
          structuredContent: { pid: args.pid, status: "terminated" },
        };
      } else {
        result = await current.client.callTool({ name: tool, arguments: fresh.args }, undefined, {
          timeout: 60000,
          signal,
        });
      }
    } catch (e) {
      await close();
      throw e;
    }
    const raw = result.structuredContent ?? {};
    if (!result.isError && tool === "start_process") {
      if (!Number.isSafeInteger(raw.pid) || raw.pid === 0) {
        await close();
        throw Error("DC returned no owned PID");
      }
      remember(current.pids, raw.pid, finished(raw));
      await rememberProcessIdentity(current, raw.pid, finished(raw));
      for (const pid of current.processIdentities.keys())
        if (!current.pids.has(pid) || current.pids.get(pid)) current.processIdentities.delete(pid);
    }
    if (!result.isError && tool === "start_search") {
      if (typeof raw.sessionId !== "string" || !raw.sessionId) {
        await close();
        throw Error("DC returned no search ID");
      }
      remember(current.searches, raw.sessionId, finished(raw));
    }
    if (
      !result.isError &&
      ["read_process_output", "interact_with_process", "force_terminate"].includes(tool)
    )
      remember(
        current.pids,
        args.pid,
        current.pids.get(args.pid) || tool === "force_terminate" || finished(raw),
      );
    if (!result.isError && ["get_more_search_results", "stop_search"].includes(tool))
      remember(
        current.searches,
        args.sessionId,
        current.searches.get(args.sessionId) || finished(raw),
      );
    return boundedResult(result);
  }
  return { call, close };
}
