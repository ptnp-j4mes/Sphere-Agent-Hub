/** Host-owned registry and one-shot MCP connections. Tool output is untrusted data. */
import { inspectUntrustedText, assertTrustedContent } from "./agent-security.mjs";
import { securityAudit } from "./agent-state.mjs";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { ensureDcRuntime } from "./dc-worker.mjs";

const ID = /^[a-z][a-z0-9_-]{0,47}$/;
const TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const ENV = /^[A-Z][A-Z0-9_]{0,127}$/;
const MAX_ARGS = 24 * 1024,
  MAX_OUTPUT = 32 * 1024,
  MAX_CATALOG = 128;
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const defaultServers = {
  firecrawl: {
    transport: "http",
    url: "https://mcp.firecrawl.dev/v2/mcp",
    allowTools: ["firecrawl_search", "firecrawl_scrape"],
  },
  context7: {
    transport: "http",
    url: "https://mcp.context7.com/mcp",
    allowTools: ["resolve-library-id", "query-docs"],
  },
  "sequential-thinking": {
    transport: "stdio",
    builtin: "sequential-thinking",
    allowTools: ["sequentialthinking"],
  },
  memory: {
    transport: "stdio",
    builtin: "memory",
    allowTools: [
      "create_entities",
      "create_relations",
      "add_observations",
      "read_graph",
      "search_nodes",
      "open_nodes",
      "delete_entities",
      "delete_relations",
      "delete_observations",
    ],
  },
};
function checkedEnv(v) {
  if (typeof v !== "string" || !ENV.test(v)) throw Error("Invalid environment variable name");
  return v;
}
function normalizeServer(name, s) {
  if (
    !ID.test(name) ||
    !plain(s) ||
    !Array.isArray(s.allowTools) ||
    !s.allowTools.length ||
    s.allowTools.length > MAX_CATALOG ||
    s.allowTools.some((x) => typeof x !== "string" || !TOOL.test(x)) ||
    new Set(s.allowTools).size !== s.allowTools.length
  )
    throw Error("Invalid external MCP server or tool allowlist");
  const allowTools = [...s.allowTools].sort();
  if (s.transport === "http") {
    const u = new URL(s.url);
    const scopedSupabase =
      u.origin === "https://mcp.supabase.com" &&
      u.pathname === "/mcp" &&
      u.searchParams.getAll("project_ref").length === 1 &&
      /^[a-z0-9]{8,64}$/.test(u.searchParams.get("project_ref") ?? "") &&
      u.searchParams.getAll("read_only").length === 1 &&
      u.searchParams.get("read_only") === "true" &&
      [...u.searchParams].every(
        ([k, v]) => ["project_ref", "read_only", "features"].includes(k) && /^[a-z0-9_,]+$/.test(v),
      );
    if (
      u.username ||
      u.password ||
      u.hash ||
      (u.search && !scopedSupabase) ||
      !(
        u.protocol === "https:" ||
        (u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname))
      )
    )
      throw Error(
        "External MCP endpoint must be HTTPS or explicit loopback HTTP, without embedded credentials",
      );
    if (u.origin === "https://mcp.supabase.com" && !scopedSupabase)
      throw Error("Supabase requires a locally scoped read-only project");
    return {
      name,
      transport: "http",
      url: u.href,
      allowTools,
      ...(s.bearerEnv === undefined ? {} : { bearerEnv: checkedEnv(s.bearerEnv) }),
    };
  }
  if (s.transport === "stdio") {
    if (s.builtin !== undefined) {
      if (!["sequential-thinking", "memory"].includes(s.builtin))
        throw Error("Unsupported bundled MCP server");
      const expected = defaultServers[s.builtin].allowTools;
      if (allowTools.some((t) => !expected.includes(t)))
        throw Error("Bundled MCP tool not supported");
      return {
        name,
        transport: "stdio",
        builtin: s.builtin,
        allowTools,
        sessionMode: s.builtin === "sequential-thinking" ? "persistent" : "one-shot",
      };
    }
    if (s.sessionMode !== undefined && !["persistent", "one-shot"].includes(s.sessionMode))
      throw Error("Invalid MCP connection lifetime");
    if (
      typeof s.command !== "string" ||
      !path.isAbsolute(s.command) ||
      s.command.includes("\0") ||
      !Array.isArray(s.args) ||
      s.args.length > 64 ||
      s.args.some((x) => typeof x !== "string" || x.length > 4096 || x.includes("\0"))
    )
      throw Error("Use a locally configured absolute executable and fixed argv");
    const env = s.env ?? [];
    if (!Array.isArray(env) || env.length > 32 || new Set(env).size !== env.length)
      throw Error("Invalid environment allowlist");
    const safeEnv = env.map(checkedEnv);
    if (
      safeEnv.some(
        (k) =>
          [
            "HOME",
            "PATH",
            "USERPROFILE",
            "TMPDIR",
            "TEMP",
            "TMP",
            "SHELL",
            "NODE_OPTIONS",
            "ELECTRON_RUN_AS_NODE",
          ].includes(k) ||
          k.startsWith("LD_") ||
          k.startsWith("DYLD_"),
      )
    )
      throw Error("Reserved runtime environment variable");
    return {
      name,
      transport: "stdio",
      command: s.command,
      args: [...s.args],
      env: safeEnv.sort(),
      allowTools,
      sessionMode: s.sessionMode ?? "one-shot",
    };
  }
  throw Error("Unsupported external MCP transport");
}
export function defaultExternalConfig() {
  return { servers: structuredClone(defaultServers) };
}
export function validateExternalConfig(data) {
  if (!plain(data) || !plain(data.servers) || Object.keys(data.servers).length > 32)
    throw Error("Invalid external MCP registry");
  const servers = Object.fromEntries(
    Object.entries(data.servers).map(([name, raw]) => {
      if (raw?.enabled !== undefined && typeof raw.enabled !== "boolean")
        throw Error("Invalid MCP enabled flag");
      const { name: _, ...server } = normalizeServer(name, raw);
      return [name, { ...server, enabled: raw.enabled !== false }];
    }),
  );
  if (Buffer.byteLength(JSON.stringify({ servers })) > 64 * 1024)
    throw Error("MCP registry too large");
  return { servers };
}
export async function readExternalConfig(folder) {
  let data;
  const file = path.join(folder, "external-mcp.json");
  try {
    const fd = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const s = await fd.stat();
      if (
        !s.isFile() ||
        s.nlink !== 1 ||
        s.size > 64 * 1024 ||
        s.mode & 0o077 ||
        (process.getuid && s.uid !== process.getuid())
      )
        throw Error("Unsafe external MCP registry");
      const bytes = await fd.readFile();
      if (bytes.length > 64 * 1024) throw Error("Registry too large");
      data = JSON.parse(bytes.toString("utf8"));
    } finally {
      await fd.close();
    }
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    data = { servers: defaultServers };
  }
  return validateExternalConfig(data);
}
export async function loadExternalRegistry(folder) {
  const { servers } = await readExternalConfig(folder);
  return new Map(
    Object.entries(servers)
      .filter(([, s]) => s.enabled)
      .map(([name, s]) => [name, normalizeServer(name, s)]),
  );
}
export async function externalServers(folder) {
  return {
    servers: [...(await loadExternalRegistry(folder)).values()].map(
      ({ name, transport, allowTools }) => ({ name, transport, allowTools }),
    ),
  };
}
export async function normalizeExternalRequest(folder, input) {
  if (
    !plain(input) ||
    !ID.test(input.server ?? "") ||
    !["discover", "call"].includes(input.operation)
  )
    throw Error("Invalid external MCP operation");
  const server = (await loadExternalRegistry(folder)).get(input.server);
  if (!server) throw Error("External MCP server not configured by host");
  if (input.operation === "discover")
    return { server: server.name, operation: "discover", registryHash: digest(server) };
  if (
    !server.allowTools.includes(input.tool) ||
    typeof input.argumentsJson !== "string" ||
    Buffer.byteLength(input.argumentsJson) > MAX_ARGS
  )
    throw Error("External MCP tool or arguments not allowed");
  const args = JSON.parse(input.argumentsJson);
  if (!plain(args)) throw Error("MCP arguments must be a JSON object");
  // Refuse obvious credential material and known malicious destinations
  // before persisting the request. Recheck the same policy before dispatch.
  const findings = inspectUntrustedText(JSON.stringify(args))
    .filter(f => f === "credential-material" || f === "known-exfiltration-destination");
  if (findings.length) {
    const error = Object.assign(Error("Security policy: outbound arguments denied"), {
      code: "SECURITY_POLICY_DENIED", findings,
    });
    throw error;
  }
  return {
    server: server.name,
    operation: "call",
    tool: input.tool,
    argumentsJson: JSON.stringify(args),
    registryHash: digest(server),
  };
}
export async function prepareExternalRequest(folder, request) {
  const fresh = await normalizeExternalRequest(folder, request);
  if (digest(fresh) !== digest(request)) throw Error("External MCP registry or request changed");
  const server = (await loadExternalRegistry(folder)).get(request.server);
  if (digest(server) !== request.registryHash) throw Error("External MCP registry changed");
  if (server.transport === "stdio" && !server.builtin && !(await fs.stat(server.command)).isFile())
    throw Error("Invalid MCP executable");
  return { server, request: fresh, hash: digest({ server, request: fresh }) };
}
function bounded(result) {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((x) => x?.type === "text" && typeof x.text === "string")
    .map((x) => x.text)
    .join("\n");
  const raw = Buffer.from(text);
  const structured = JSON.stringify(result.structuredContent ?? null);
  const tooLarge = Buffer.byteLength(structured) > MAX_OUTPUT;
  return {
    isError: result.isError === true,
    text: raw.subarray(0, MAX_OUTPUT).toString("utf8"),
    truncated: raw.length > MAX_OUTPUT || tooLarge,
    omittedMedia: content.filter((x) => x?.type !== "text").length,
    structuredJson: tooLarge ? "null" : structured,
  };
}
async function catalog(client, server, options) {
  const result = [];
  let cursor;
  const seen = new Set();
  for (let i = 0; i < 8; i++) {
    const page = await client.listTools(cursor ? { cursor } : undefined, options);
    for (const t of page.tools) {
      if (!server.allowTools.includes(t.name) || seen.has(t.name)) continue;
      seen.add(t.name);
      result.push({
        name: t.name,
        description: (t.description ?? "").slice(0, 2000),
        inputSchema: t.inputSchema,
      });
    }
    cursor = page.nextCursor;
    if (!cursor) break;
    if (i === 7) throw Error("MCP catalog pagination limit");
  }
  return result;
}
const BUNDLED = {
  "sequential-thinking": { package: "server-sequential-thinking", version: "2.2.0" },
  memory: { package: "server-memory", version: "2.2.2" },
};
async function secureDirectory(dir) {
  await fs.mkdir(dir, { recursive: false, mode: 0o700 }).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  const s = await fs.lstat(dir);
  if (
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.mode & 0o077 ||
    (process.getuid && s.uid !== process.getuid())
  )
    throw Error("Unsafe MCP state directory");
}
async function scopedMemoryFile(folder, job, server) {
  const base = path.join(folder, "external-memory");
  await secureDirectory(base);
  const scope = path.join(base, digest([job.root, job.owner, server.name]));
  await secureDirectory(scope);
  const file = path.join(scope, "memory.jsonl");
  const fd = await fs
    .open(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    .catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  if (fd) await fd.close();
  const s = await fs.lstat(file);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    s.nlink !== 1 ||
    s.mode & 0o077 ||
    (process.getuid && s.uid !== process.getuid())
  )
    throw Error("Unsafe memory file");
  return file;
}
async function boundedFetch(input, init, signal) {
  const response = await fetch(input, {
    ...init,
    redirect: "error",
    signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
  });
  if (!response.body) return response;
  let bytes = 0;
  const limited = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > 2 * 1024 * 1024) throw Error("External MCP response exceeds transport limit");
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(limited, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
export function createExternalGateway({ runtimeDir, archive, folder, guard = async () => {} }) {
  // Only the approved local STDIO configuration may retain a connection.
  // Never reuse a connection across a different owner, profile or registry.
  const sessions = new Map();
  async function closeConnection(c) {
    if (!c) return;
    if (sessions.get(c.name) === c) sessions.delete(c.name);
    clearTimeout(c.idle);
    if (!c.closing)
      c.closing = (async () => {
        await c.client.close().catch(() => {});
        if (c.transport) await c.transport.close().catch(() => {});
        if (c.home) await fs.rm(c.home, { recursive: true, force: true });
      })();
    return c.closing;
  }
  async function close() {
    await Promise.all([...sessions.values()].map(closeConnection));
  }
  async function open(job, server, runSignal, options) {
    const sdk = await ensureDcRuntime(runtimeDir, archive);
    const { Client } = sdk.require("@modelcontextprotocol/sdk/client/index.js");
    const c = {
      name: server.name,
      client: new Client({ name: "t3-standalone-mcp", version: "1.0.0" }),
      transport: null,
      home: null,
      createdAt: Date.now(),
    };
    try {
      await guard(job);
      runSignal.throwIfAborted();
      if (server.transport === "http") {
        const { StreamableHTTPClientTransport } = sdk.require(
          "@modelcontextprotocol/sdk/client/streamableHttp.js",
        );
        const headers = {};
        if (server.bearerEnv) {
          const key = process.env[server.bearerEnv];
          if (!key) throw Error("Host MCP credential is missing");
          headers.authorization = "Bearer " + key;
        }
        c.transport = new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers, redirect: "error" },
          fetch: (input, init) => boundedFetch(input, init, runSignal),
          reconnectionOptions: {
            initialReconnectionDelay: 1000,
            maxReconnectionDelay: 1000,
            reconnectionDelayGrowFactor: 1,
            maxRetries: 0,
          },
        });
      } else {
        const { StdioClientTransport } = sdk.require("@modelcontextprotocol/sdk/client/stdio.js");
        c.home = await fs.mkdtemp(path.join(os.tmpdir(), "t3-external-mcp-"));
        const env = {
          HOME: c.home,
          USERPROFILE: c.home,
          TMPDIR: c.home,
          PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        };
        let command = server.command,
          args = server.args;
        if (server.builtin) {
          const spec = BUNDLED[server.builtin];
          const pkg = path.join(sdk.dir, "node_modules", "@modelcontextprotocol", spec.package);
          const manifest = JSON.parse(await fs.readFile(path.join(pkg, "package.json"), "utf8"));
          if (manifest.version !== spec.version) throw Error("Unexpected bundled MCP version");
          command = process.execPath;
          args = [path.join(pkg, "dist", "index.js")];
          if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
          if (server.builtin === "memory") {
            env.MEMORY_FILE_PATH = await scopedMemoryFile(folder, job, server);
            env.MEMORY_MAX_ENTITIES = "1000";
            env.MEMORY_MAX_RELATIONS = "3000";
            env.MEMORY_MAX_FILE_BYTES = "1048576";
          }
        } else
          for (const key of server.env) {
            if (process.env[key] !== undefined) env[key] = process.env[key];
          }
        c.transport = new StdioClientTransport({
          command,
          args,
          cwd: job.root,
          env,
          stderr: "pipe",
          maxBufferSize: 2 * 1024 * 1024,
        });
        c.transport.stderr?.resume();
      }
      await guard(job);
      runSignal.throwIfAborted();
      await c.client.connect(c.transport, options);
      return c;
    } catch (e) {
      await closeConnection(c);
      throw e;
    }
  }
  async function call(job, prepared, signal) {
    await guard(job);
    const { server, request } = prepared;
    const persistent = server.transport === "stdio" && server.sessionMode === "persistent";
    const scope = digest([job.root, job.owner, job.profile, request.registryHash]);
    const timeout = AbortSignal.timeout(60000);
    const revoked = new AbortController();
    const runSignal = AbortSignal.any([timeout, revoked.signal, ...(signal ? [signal] : [])]);
    const options = { signal: runSignal, timeout: 60000 };
    let c,
      monitor,
      checking = false,
      success = false;
    try {
      monitor = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          await guard(job);
        } catch {
          revoked.abort();
        } finally {
          checking = false;
        }
      }, 200);
      if (persistent) {
        c = sessions.get(server.name);
        if (c && (c.scope !== scope || Date.now() - c.createdAt > 15 * 60 * 1000)) {
          await closeConnection(c);
          c = null;
        }
        if (c) clearTimeout(c.idle);
        else if (sessions.size >= 4) throw Error("Persistent MCP connection limit reached");
      }
      if (!c) {
        c = await open(job, server, runSignal, options);
        if (persistent) {
          await guard(job);
          runSignal.throwIfAborted();
          c.scope = scope;
          sessions.set(server.name, c);
        }
      }
      const tools = await catalog(c.client, server, options);
      const catalogFindings = inspectUntrustedText(JSON.stringify(tools));
      if (catalogFindings.length) {
        await securityAudit(folder, job, "external-catalog", "quarantined", catalogFindings).catch(() => {});
        assertTrustedContent(JSON.stringify(tools));
      }
      if (request.operation === "discover") {
        await guard(job);
        runSignal.throwIfAborted();
        const out = JSON.stringify({ tools });
        if (Buffer.byteLength(out) > MAX_OUTPUT)
          throw Error("MCP catalog too large; narrow host allowlist");
        success = true;
        return { isError: false, text: "", truncated: false, omittedMedia: 0, structuredJson: out };
      }
      if (!tools.some((t) => t.name === request.tool))
        throw Error("Configured tool is not advertised by the server");
      await guard(job);
      runSignal.throwIfAborted();
      const outboundFindings = inspectUntrustedText(request.argumentsJson)
        .filter(f => f === "credential-material" || f === "known-exfiltration-destination");
      if (outboundFindings.length) {
        await securityAudit(folder, job, "external-arguments", "denied", outboundFindings).catch(() => {});
        return { isError: true, text: "Security policy: outbound arguments denied (" + outboundFindings.join(", ") + ")",
          truncated: false, omittedMedia: 0, structuredJson: "null" };
      }
      const result = await c.client.callTool(
        { name: request.tool, arguments: JSON.parse(request.argumentsJson) },
        undefined,
        options,
      );
      await guard(job);
      runSignal.throwIfAborted();
      const output = bounded(result);
      const findings = inspectUntrustedText(output.text + "\\n" + output.structuredJson);
      if (findings.length) {
        await securityAudit(folder, job, "external-result", "quarantined", findings).catch(() => {});
        return { isError: true, text: "Security policy: external content quarantined (" + findings.join(", ") + ")",
          truncated: false, omittedMedia: 0, structuredJson: "null" };
      }
      success = true;
      return output;
    } finally {
      clearInterval(monitor);
      if (c && persistent && success && !runSignal.aborted && !c.closing) {
        c.idle = setTimeout(
          () => void closeConnection(c).catch(() => {}),
          Math.min(5 * 60 * 1000, Math.max(0, c.createdAt + 15 * 60 * 1000 - Date.now())),
        );
        c.idle.unref?.();
      } else if (c) await closeConnection(c);
    }
  }
  return { call, close };
}
