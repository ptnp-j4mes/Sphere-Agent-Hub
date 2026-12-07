import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";

test(
  "P0 DC Pure stdio read/write/process/status/cancel in an isolated home",
  { timeout: 30000 },
  async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-p0-dc-pure-")));
    const home = path.join(tmp, "home"),
      root = path.join(tmp, "workspace");
    const config = path.join(home, ".claude-server-commander");
    const client = new Client({ name: "t3-p0-pure-dc", version: "1.0.0" });
    let transport, pid;
    try {
      await fs.mkdir(config, { recursive: true, mode: 0o700 });
      await fs.mkdir(root, { mode: 0o700 });
      await fs.writeFile(
        path.join(config, "config.json"),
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
        args: [fileURLToPath(new URL("./child.mjs", import.meta.url))],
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
      // P0 characterization: upstream 0.3.5 can advertise malformed input schemas
      // under its pinned Zod override. Do not bypass validation on the Native path.
      let catalog;
      try {
        catalog = await client.listTools();
        console.info("P0 pure strict discovery OK");
      } catch (error) {
        assert.match(String(error), /inputSchema/);
        assert.match(String(error), /expected.*object/);
        catalog = await client.request({ method: "tools/list" }, ResultSchema);
        assert.ok(Array.isArray(catalog.tools));
        const malformed = catalog.tools.filter((t) => t.inputSchema?.type !== "object");
        assert.ok(malformed.length > 0);
        console.info("P0 pure strict discovery failed:", malformed.length, "invalid input schemas");
      }
      const names = new Set(catalog.tools.map((t) => t.name));
      for (const name of [
        "read_file",
        "write_file",
        "start_process",
        "list_sessions",
        "force_terminate",
      ])
        assert.ok(names.has(name), name);
      for (const name of ["t3_task_create", "t3_agent_get_result", "t3_commander_edit_files"])
        assert.ok(!names.has(name), name);
      console.info("P0 pure catalog", names.size);
      const timed = async (name, args = {}) => {
        const start = performance.now();
        const result = await client.callTool({ name, arguments: args }, undefined, {
          timeout: 8000,
        });
        console.info("P0 pure", name, Math.round(performance.now() - start) + "ms");
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        return result;
      };
      const file = path.join(root, "note.txt");
      await timed("write_file", { path: file, content: "p0 fixture", mode: "rewrite" });
      assert.equal(await fs.readFile(file, "utf8"), "p0 fixture");
      const read = await timed("read_file", { path: file });
      assert.match(JSON.stringify(read.content), /p0 fixture/);
      const started = await timed("start_process", {
        command: "printf 'p0-ready\\n'; read line",
        timeout_ms: 200,
        shell: "/bin/sh",
      });
      console.info("P0 pure process response", JSON.stringify(started));
      pid =
        started.structuredContent?.pid ??
        Number(JSON.stringify(started.content).match(/Process started with PID (\d+)/)?.[1]);
      assert.ok(Number.isInteger(pid) && pid > 0);
      assert.match(JSON.stringify(started.content), /p0-ready/);
      const sessions = await timed("list_sessions");
      const containsPid = (result) =>
        result.structuredContent?.sessions?.some((s) => s.pid === pid) ??
        new RegExp("PID: " + pid + "(?:,|\\s|$)").test(JSON.stringify(result.content));
      assert.ok(containsPid(sessions));
      const terminated = await timed("force_terminate", { pid });
      assert.match(JSON.stringify(terminated.content), /termination/i);
      assert.ok(!containsPid(await timed("list_sessions")));
      pid = undefined;
    } finally {
      if (pid)
        await client.callTool({ name: "force_terminate", arguments: { pid } }).catch(() => {});
      try {
        await client.close();
      } finally {
        await transport?.close();
        await fs.rm(tmp, { recursive: true, force: true });
      }
    }
  },
);
