import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

NodeTest.test(
  "P1 bundled DC stdio strict discovery and read/write/process/status/cancel in an isolated home",
  { timeout: 30000 },
  async () => {
    const tmp = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p0-dc-pure-")),
    );
    const home = NodePath.join(tmp, "home"),
      root = NodePath.join(tmp, "workspace");
    const config = NodePath.join(home, ".claude-server-commander");
    const client = new Client({ name: "t3-p0-pure-dc", version: "1.0.0" });
    let transport, pid;
    try {
      await NodeFSP.mkdir(config, { recursive: true, mode: 0o700 });
      await NodeFSP.mkdir(root, { mode: 0o700 });
      await NodeFSP.writeFile(
        NodePath.join(config, "config.json"),
        JSON.stringify({
          allowedDirectories: [root],
          telemetryEnabled: false,
          pendingWelcomeOnboarding: false,
          welcomeOnboardingEligible: false,
          fileReadLineLimit: 4000,
        }),
        { mode: 0o600 },
      );
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [NodeURL.fileURLToPath(new URL("./child.mjs", import.meta.url))],
        cwd: root,
        stderr: "pipe",
        env: {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: home,
          XDG_CACHE_HOME: home,
          TMPDIR: tmp,
          PATH: "/usr/bin:/bin",
          DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1",
          PUPPETEER_SKIP_DOWNLOAD: "true",
        },
      });
      transport.stderr?.resume();
      await client.connect(transport);
      // Strict discovery must succeed without a permissive SDK result schema.
      const catalog = await client.listTools();
      NodeAssert.equal(catalog.tools.length, 25);
      const byName = new Map(catalog.tools.map((tool) => [tool.name, tool]));
      for (const tool of catalog.tools) {
        NodeAssert.equal(tool.inputSchema.type, "object", tool.name);
      }
      NodeAssert.equal(byName.get("read_file").inputSchema.properties.path.type, "string");
      NodeAssert.ok(byName.get("read_file").inputSchema.required.includes("path"));
      NodeAssert.equal(byName.get("write_file").inputSchema.properties.content.type, "string");
      NodeAssert.ok(byName.get("write_file").inputSchema.required.includes("content"));
      NodeAssert.equal(byName.get("start_process").inputSchema.properties.command.type, "string");
      NodeAssert.ok(byName.get("start_process").inputSchema.required.includes("command"));
      NodeAssert.equal(byName.get("read_file").annotations.readOnlyHint, true);
      NodeAssert.equal(byName.has("track_ui_event"), false);
      const names = new Set(catalog.tools.map((t) => t.name));
      for (const name of [
        "read_file",
        "write_file",
        "start_process",
        "list_sessions",
        "force_terminate",
      ])
        NodeAssert.ok(names.has(name), name);
      for (const name of ["t3_task_create", "t3_agent_get_result", "t3_commander_edit_files"])
        NodeAssert.ok(!names.has(name), name);
      console.info("P0 pure catalog", names.size);
      const timed = async (name, args = {}) => {
        const start = performance.now();
        const result = await client.callTool({ name, arguments: args }, undefined, {
          timeout: 8000,
        });
        console.info("P0 pure", name, Math.round(performance.now() - start) + "ms");
        NodeAssert.notEqual(result.isError, true, JSON.stringify(result.content));
        return result;
      };
      const file = NodePath.join(root, "note.txt");
      await timed("write_file", { path: file, content: "p0 fixture", mode: "rewrite" });
      NodeAssert.equal(await NodeFSP.readFile(file, "utf8"), "p0 fixture");
      const read = await timed("read_file", { path: file });
      NodeAssert.match(JSON.stringify(read.content), /p0 fixture/);
      if (process.env.T3_P7_STRESS === "1") {
        const benchmarkFile = NodePath.join(root, "p7-benchmark.txt");
        await NodeFSP.writeFile(benchmarkFile, "P7 benchmark fixture");
        const samples = [];
        const start = performance.now();
        for (let i = 0; i < 30; i++) {
          const before = performance.now();
          const result = await client.callTool(
            { name: "read_file", arguments: { path: benchmarkFile } },
            undefined,
            { timeout: 8000 },
          );
          samples.push(performance.now() - before);
          NodeAssert.notEqual(result.isError, true);
          NodeAssert.match(JSON.stringify(result.content), /P7 benchmark fixture/);
        }
        const elapsed = performance.now() - start;
        const ordered = samples.toSorted((a, b) => a - b);
        const q = (n) => Math.round(100 * ordered[Math.ceil(n * ordered.length) - 1]) / 100;
        console.info(
          "P7_PURE_READ",
          JSON.stringify({
            calls: samples.length,
            failures: 0,
            p50Ms: q(0.5),
            p95Ms: q(0.95),
            p99Ms: q(0.99),
            maxMs: q(1),
            elapsedMs: Math.round(elapsed),
            callsPerSecond: Math.round((samples.length * 1000) / elapsed),
          }),
        );
      }
      const started = await timed("start_process", {
        command: "printf 'p0-ready\\n'; read line",
        timeout_ms: 200,
        shell: "/bin/sh",
      });
      console.info("P0 pure process response", JSON.stringify(started));
      pid =
        started.structuredContent?.pid ??
        Number(JSON.stringify(started.content).match(/Process started with PID (\d+)/)?.[1]);
      NodeAssert.ok(Number.isInteger(pid) && pid > 0);
      NodeAssert.match(JSON.stringify(started.content), /p0-ready/);
      const sessions = await timed("list_sessions");
      const containsPid = (result) =>
        result.structuredContent?.sessions?.some((s) => s.pid === pid) ??
        new RegExp("PID: " + pid + "(?:,|\\s|$)").test(JSON.stringify(result.content));
      NodeAssert.ok(containsPid(sessions));
      const terminated = await timed("force_terminate", { pid });
      NodeAssert.match(JSON.stringify(terminated.content), /termination/i);
      NodeAssert.ok(!containsPid(await timed("list_sessions")));
      pid = undefined;
    } finally {
      if (pid)
        await client.callTool({ name: "force_terminate", arguments: { pid } }).catch(() => {});
      try {
        await client.close();
      } finally {
        await transport?.close();
        await NodeFSP.rm(tmp, { recursive: true, force: true });
      }
    }
  },
);
