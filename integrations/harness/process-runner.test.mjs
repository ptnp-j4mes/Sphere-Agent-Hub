import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHarness } from "./controller.mjs";
import { normalizeCommand, prepareCommand, runPreparedCommand } from "./process-runner.mjs";
import { relativeDirectory } from "./store.mjs";

async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-project-command-")));
  const root = path.join(tmp, "workspace");
  await fs.mkdir(root);
  const h = await createHarness({
    folder: path.join(tmp, "journal"),
    runtimeDir: path.join(tmp, "sdk"),
    model: () => assert.fail("No model may run"),
  });
  t.after(async () => {
    await h.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("client-a");
  return { h, root, tmp };
}
async function queue(h, args, extra = {}) {
  return h.store.remote("client-a", "request-command", {
    goal: "Validate the project",
    program: "node",
    args,
    ...extra,
  });
}
async function execute(h, j) {
  const preview = await h.previewCommand(j.id);
  return h.step(j.id, "run", preview.hash);
}
async function waitPhase(h, id, phase) {
  for (let i = 0; i < 100; i++) {
    const j = await h.store.get(id);
    if (j.phase === phase) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Job did not enter " + phase);
}
test("command queue cannot execute without local exact approval; output remains private until released", async (t) => {
  const { h, root } = await fixture(t);
  const j = await queue(h, [
    "-e",
    "require('node:fs').writeFileSync('result.txt','ok'); console.log('pass')",
  ]);
  assert.equal(j.phase, "queued");
  await assert.rejects(fs.stat(path.join(root, "result.txt")));
  await assert.rejects(h.store.remote("client-a", "run", { id: j.id }));
  await assert.rejects(h.step(j.id, "run", "wrong-hash"));
  await assert.rejects(h.store.remote("client-b", "command-get", { id: j.id }));
  await assert.rejects(h.store.remote("client-a", "snapshot", { id: j.id }));
  const finished = await execute(h, j);
  assert.equal(finished.phase, "completed");
  assert.equal(finished.commandResult.exitCode, 0);
  assert.equal(await fs.readFile(path.join(root, "result.txt"), "utf8"), "ok");
  assert.equal(
    (await h.store.remote("client-a", "command-get", { id: j.id })).commandResult,
    undefined,
  );
  await h.share(j.id);
  const visible = await h.store.remote("client-a", "command-get", { id: j.id });
  assert.match(visible.commandResult.stdout, /pass/);
  assert.equal(visible.gate.passed, true);
  assert.equal((await h.store.remote("client-a", "list-commands", {})).length, 1);
  await h.setRemote(null);
  await assert.rejects(h.store.remote("client-a", "command-get", { id: j.id }));
});
test("project test failure is recorded and may be separately shared", async (t) => {
  const { h } = await fixture(t);
  const j = await queue(h, ["-e", "console.error('failed'); process.exit(7)"]);
  const result = await execute(h, j);
  assert.equal(result.phase, "failed");
  assert.equal(result.gate.passed, false);
  assert.equal(result.commandResult.exitCode, 7);
  await h.share(j.id);
  assert.match(
    (await h.store.remote("client-a", "command-get", { id: j.id })).commandResult.stderr,
    /failed/,
  );
});
test("owned remote cancellation stops the running child, not arbitrary host PIDs", async (t) => {
  const { h } = await fixture(t);
  const j = await queue(h, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 10000 });
  const done = execute(h, j);
  await waitPhase(h, j.id, "running_command");
  await assert.rejects(h.store.remote("client-b", "cancel-command", { id: j.id }));
  const requested = await h.store.remote("client-a", "cancel-command", { id: j.id });
  assert.equal(requested.cancelRequested, true);
  const finished = await done;
  assert.equal(finished.phase, "cancelled");
  assert.equal(finished.commandResult.status, "cancelled");
  await assert.rejects(h.store.remote("client-a", "cancel-command", { id: j.id }));
});
test("timeout and bounded output are enforced; inherited secrets not forwarded", async (t) => {
  const { h } = await fixture(t);
  const old = process.env.T3_PRIVATE_TEST_SECRET;
  process.env.T3_PRIVATE_TEST_SECRET = "must-not-leak";
  t.after(() => {
    if (old === undefined) delete process.env.T3_PRIVATE_TEST_SECRET;
    else process.env.T3_PRIVATE_TEST_SECRET = old;
  });
  const j = await queue(
    h,
    [
      "-e",
      "console.log(String(process.env.T3_PRIVATE_TEST_SECRET)); console.error('x'.repeat(50000));setInterval(()=>{},1000)",
    ],
    { timeoutMs: 300 },
  );
  const result = await execute(h, j);
  assert.equal(result.phase, "failed");
  assert.equal(result.commandResult.status, "timed_out");
  assert.match(result.commandResult.stdout, /undefined/);
  assert.equal(result.commandResult.stderrTruncated, true);
  assert.ok(Buffer.byteLength(result.commandResult.stderr) <= 12 * 1024);
});
test("command arguments, root, cwd and toolchain executable are validated", async (t) => {
  const { h, root, tmp } = await fixture(t);
  for (const extra of [
    { program: "/bin/sh" },
    { program: "sh" },
    { cwd: "../" },
    { cwd: ".git" },
    { timeoutMs: 0 },
    { args: ["line\nnew"] },
  ]) {
    await assert.rejects(queue(h, ["--version"], extra));
  }
  await fs.symlink(tmp, path.join(root, "outside"));
  const j = await queue(h, ["--version"], { cwd: "outside" });
  await assert.rejects(h.previewCommand(j.id));
  assert.equal(
    (await h.store.remote("client-a", "cancel-command", { id: j.id })).phase,
    "cancelled",
  );
  const dir = path.join(root, "nested");
  await fs.mkdir(dir);
  const k = await queue(h, ["-e", "console.log(process.cwd())"], { cwd: "nested" });
  const result = await execute(h, k);
  assert.equal(result.commandResult.stdout.trim(), dir);
});
test("project command only works in MCP Driven profile", async (t) => {
  const { h, root } = await fixture(t);
  await h.configure({ root, provider: "ollama", model: "fixture" });
  await h.setRemote("client-a");
  await assert.rejects(queue(h, ["--version"]));
});
test("direct engine rejects command changed since local review", async (t) => {
  const { root } = await fixture(t);
  const prepared = await prepareCommand(
    root,
    { program: "node", args: ["--version"] },
    relativeDirectory,
  );
  await assert.rejects(
    runPreparedCommand({ ...prepared, identity: { ...prepared.identity, size: 0 } }),
  );
  assert.throws(() => normalizeCommand({ program: "../node" }, relativeDirectory));
});

test("Commander runs in a canonical nested worktree without allowing hidden or escaping cwd", async (t) => {
  const { h, root, tmp } = await fixture(t);
  const dir = path.join(root, ".worktrees", "feature");
  await fs.mkdir(dir, { recursive: true });
  const j = await queue(h, ["-e", "console.log(process.cwd())"], { cwd: ".worktrees/feature" });
  assert.equal((await execute(h, j)).commandResult.stdout.trim(), dir);
  for (const cwd of [".worktrees/../outside", ".worktrees/feature/.git", ".worktrees/feature/.env"])
    await assert.rejects(queue(h, ["--version"], { cwd }));
  await fs.symlink(tmp, path.join(root, ".worktrees", "outside"));
  const k = await queue(h, ["--version"], { cwd: ".worktrees/outside" });
  await assert.rejects(h.previewCommand(k.id));
});
