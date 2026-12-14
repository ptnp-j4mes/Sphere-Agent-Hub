import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness } from "./controller.mjs";
import { createStore } from "./store.mjs";
const runtimeDir = await fs.realpath(
  fileURLToPath(new URL("../desktop-commander", import.meta.url)),
);
const access = "full-access";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plan = {
  summary: "Update values",
  steps: ["Inspect source", "Replace exact values"],
  risks: [],
};
async function fixture(t, { authorizationTimeoutMs = 10000, supervisedAuth = false } = {}) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-full-access-")));
  const root = path.join(tmp, "workspace"),
    folder = path.join(tmp, "journal");
  await fs.mkdir(root);
  for (const file of ["a.json", "b.json"])
    await fs.writeFile(path.join(root, file), '{"value":1}\n');
  let authorize = async (id) => id === "client-a";
  const h = await createHarness({
    folder,
    runtimeDir: path.join(tmp, "sdk"),
    dcRuntimeDir: runtimeDir,
    authorizationTimeoutMs,
    authorizeFullAccess: (id) => authorize(id),
    ...(supervisedAuth ? { authorizeRemoteSession: (id) => authorize(id) } : {}),
    model: () => assert.fail("MCP Driven must not call a model"),
  });
  t.after(async () => {
    await h.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  await h.configure({ root, provider: "mcp-driven" });
  return {
    h,
    root,
    folder,
    disableOAuth: () => {
      authorize = async () => false;
    },
    setAuthorization: (fn) => {
      authorize = fn;
    },
  };
}
function remote(h, action, input = {}, owner = "client-a", mode = access) {
  return h.store.remote(owner, action, input, mode);
}
async function queueDc(h, tool, args = {}) {
  return remote(h, "request-dc", { tool, args, goal: "Exercise " + tool });
}
async function wait(h, j) {
  return h.store.waitForAutomatic("client-a", j, access, undefined, 8000);
}
async function until(fn) {
  for (let i = 0; i < 150; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(20);
  }
  assert.fail("Expected state not reached");
}
test("one local Full Access grant runs real DC operations and shares results automatically", async (t) => {
  const { h, root } = await fixture(t);
  await assert.rejects(h.setRemote("client-b", access));
  await h.setRemote("client-a", access);
  const cfg = await remote(h, "dc-config");
  assert.equal(cfg.accessMode, access);
  assert.equal(cfg.localApproval, false);
  assert.equal(cfg.outputReview, false);
  await assert.rejects(
    remote(
      h,
      "request-dc",
      { tool: "write_file", args: { path: "denied.txt", content: "no" }, goal: "Denied" },
      "client-a",
      "approval-required",
    ),
  );
  await assert.rejects(remote(h, "dc-config", {}, "client-b"));
  const j = await wait(
    h,
    await queueDc(h, "write_file", { path: "new.txt", content: "automatic\n" }),
  );
  assert.equal(j.phase, "completed", j.error);
  assert.equal(j.accessMode, access);
  assert.equal(j.dcResult.isError, false);
  assert.equal(await fs.readFile(path.join(root, "new.txt"), "utf8"), "automatic\n");
  const read = await wait(h, await queueDc(h, "read_file", { path: "new.txt" }));
  assert.match(read.dcResult.text, /automatic/);
  const invalid = await queueDc(h, "read_file", { path: "missing.txt" });
  assert.equal((await wait(h, invalid)).phase, "blocked");
  assert.equal(
    (await remote(h, "list-dc")).every((x) => !x.dcResult),
    true,
  );
  await assert.rejects(queueDc(h, "read_file", { path: "../outside.txt" }));
});
test("Full Access preserves persistent interactive sessions and runs finite project commands", async (t) => {
  const { h } = await fixture(t);
  await h.setRemote("client-a", access);
  const j = await wait(
    h,
    await queueDc(h, "start_process", {
      command: "printf 'ready\\n'; read line; printf 'received:%s\\n' \"$line\"; exec sleep 60",
      timeout_ms: 200,
    }),
  );
  const { pid } = JSON.parse(j.dcResult.structuredJson);
  assert.ok(pid > 0);
  const response = await wait(
    h,
    await queueDc(h, "interact_with_process", { pid, input: "hello", timeout_ms: 500 }),
  );
  assert.match(response.dcResult.text, /received:hello/);
  const ended = await wait(h, await queueDc(h, "force_terminate", { pid }));
  assert.equal(ended.phase, "completed", ended.error);
  const command = await wait(
    h,
    await remote(h, "request-command", {
      goal: "Project test",
      program: "node",
      args: ["-e", "console.log('test passed')"],
    }),
  );
  assert.equal(command.phase, "completed");
  assert.match(command.commandResult.stdout, /test passed/);
});
test("Full Access advances plan, validation and exact apply without local approval clicks", async (t) => {
  const { h, root } = await fixture(t);
  await h.setRemote("client-a", access);
  let j = await wait(
    h,
    await remote(h, "request", { kind: "edit", file: "a.json", goal: "Update one record" }),
  );
  assert.equal(j.phase, "awaiting_remote_plan");
  let snap = await remote(h, "snapshot", { id: j.id });
  j = await wait(
    h,
    await remote(h, "submit-plan", { id: j.id, sourceHash: snap.sourceHash, plan }),
  );
  assert.equal(j.phase, "awaiting_remote_artifact");
  snap = await remote(h, "snapshot", { id: j.id });
  j = await wait(
    h,
    await remote(h, "submit-result", {
      id: j.id,
      sourceHash: snap.sourceHash,
      planHash: snap.planHash,
      summary: "Updated",
      content: '{"value":2}\n',
    }),
  );
  assert.equal(j.phase, "completed", j.error);
  assert.equal(j.gate.passed, true);
  assert.equal(j.summary, "Updated");
  assert.equal(await fs.readFile(path.join(root, "a.json"), "utf8"), '{"value":2}\n');
  j = await wait(
    h,
    await remote(h, "request-batch", {
      files: ["a.json", "b.json"],
      goal: "Update related records",
    }),
  );
  assert.equal(j.phase, "awaiting_remote_plan");
  let batch = await remote(h, "batch-snapshot", { id: j.id });
  j = await wait(
    h,
    await remote(h, "batch-submit-plan", { id: j.id, sourceHash: batch.sourceHash, plan }),
  );
  batch = await remote(h, "batch-snapshot", { id: j.id });
  j = await wait(
    h,
    await remote(h, "batch-submit-result", {
      id: j.id,
      sourceHash: batch.sourceHash,
      planHash: batch.planHash,
      summary: "Updated both",
      changes: batch.files.map((f) => ({
        file: f.file,
        sourceHash: f.sourceHash,
        content: '{"value":3}\n',
      })),
    }),
  );
  assert.equal(j.phase, "completed", j.error);
  assert.equal(j.batchOutcome.ok, true);
  for (const file of ["a.json", "b.json"])
    assert.equal(await fs.readFile(path.join(root, file), "utf8"), '{"value":3}\n');
});
test("invalid syntax remains blocked under Full Access", async (t) => {
  const { h, root } = await fixture(t);
  await h.setRemote("client-a", access);
  let j = await wait(
    h,
    await remote(h, "request", { kind: "edit", file: "a.json", goal: "Invalid content" }),
  );
  let snap = await remote(h, "snapshot", { id: j.id });
  j = await wait(
    h,
    await remote(h, "submit-plan", { id: j.id, sourceHash: snap.sourceHash, plan }),
  );
  snap = await remote(h, "snapshot", { id: j.id });
  j = await wait(
    h,
    await remote(h, "submit-result", {
      id: j.id,
      sourceHash: snap.sourceHash,
      planHash: snap.planHash,
      summary: "Invalid",
      content: "{bad",
    }),
  );
  assert.equal(j.phase, "blocked");
  assert.equal(j.gate.passed, false);
  assert.equal(await fs.readFile(path.join(root, "a.json"), "utf8"), '{"value":1}\n');
});
test("Full Access grant does not replay supervised requests; revoke cancels running work", async (t) => {
  const { h, root } = await fixture(t);
  await h.setRemote("client-a");
  const old = await remote(
    h,
    "request-dc",
    { tool: "write_file", args: { path: "old.txt", content: "no" }, goal: "Old supervised" },
    "client-a",
    "approval-required",
  );
  await h.setRemote("client-a", access);
  const cmd = await remote(h, "request-command", {
    goal: "Long command",
    program: "node",
    args: ["-e", "setInterval(()=>{},1000)"],
    timeoutMs: 10000,
  });
  await until(async () => (await h.store.get(cmd.id)).phase === "running_command");
  await h.setRemote(null);
  await until(async () => ["cancelled", "failed"].includes((await h.store.get(cmd.id)).phase));
  await assert.rejects(remote(h, "dc-config"));
  await assert.rejects(fs.stat(path.join(root, "old.txt")));
  assert.equal((await h.store.get(old.id)).phase, "queued");
  await h.setRemote("client-a", access);
  await assert.rejects(remote(h, "get", { id: old.id }));
});
test("revoked OAuth stops interactive DC and clears grant without local dialog", async (t) => {
  const { h, disableOAuth } = await fixture(t);
  await h.setRemote("client-a", access);
  const started = await wait(
    h,
    await queueDc(h, "start_process", { command: "sleep 30", timeout_ms: 100 }),
  );
  assert.equal(started.phase, "completed", started.error);
  const { pid } = JSON.parse(started.dcResult.structuredJson);
  assert.ok(pid > 0);
  disableOAuth();
  await until(async () => !(await h.store.config()).remoteSession);
  await assert.rejects(remote(h, "dc-config"));
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      if (e.code === "ESRCH") return true;
      throw e;
    }
  });
});
test("startup discards stale Full Access grant and never replays pending work", async (t) => {
  const { h, root, folder } = await fixture(t);
  await h.setRemote("client-a", access);
  const config = await h.store.config();
  await h.close();
  // Simulate an interrupted prior launch without keeping a live controller.
  const store = await createStore(folder);
  await store.saveConfig(config);
  const old = await store.remote(
    "client-a",
    "request-dc",
    { tool: "write_file", args: { path: "replay.txt", content: "no" }, goal: "Stale request" },
    access,
  );
  const restarted = await createHarness({
    folder,
    runtimeDir: path.join(root, "sdk"),
    dcRuntimeDir: runtimeDir,
    authorizeFullAccess: async () => true,
  });
  t.after(() => restarted.close());
  assert.equal((await restarted.store.config()).remoteSession, null);
  await restarted.setRemote("client-a", access);
  await sleep(350);
  await assert.rejects(fs.stat(path.join(root, "replay.txt")));
  assert.equal((await restarted.store.get(old.id)).phase, "blocked");
  assert.match((await restarted.store.get(old.id)).error, /will not be replayed/);
  await restarted.close();
});

test("hung OAuth check pauses queued work, times out and resumes once without re-grant or replay", async (t) => {
  const { h, root, setAuthorization } = await fixture(t, { authorizationTimeoutMs: 120 });
  await h.setRemote("client-a", access);
  setAuthorization(() => new Promise(() => {}));
  const j = await queueDc(h, "write_file", { path: "once.txt", content: "one\n", mode: "append" });
  const evidence = await until(async () => {
    const state = await h.status();
    return state.scheduler.state === "authorization-unavailable" && state;
  });
  assert.equal(evidence.scheduler.pendingCount, 1);
  assert.ok(evidence.scheduler.lastTickAt);
  assert.equal((await h.store.get(j.id)).phase, "queued");
  assert.equal((await h.store.config()).remoteSession, "client-a");
  await assert.rejects(fs.stat(path.join(root, "once.txt")));
  setAuthorization(async (id) => id === "client-a");
  const finished = await wait(h, j);
  assert.equal(finished.phase, "completed", finished.error);
  await sleep(450);
  assert.equal(await fs.readFile(path.join(root, "once.txt"), "utf8"), "one\n");
  assert.equal((await h.store.get(j.id)).events.filter((e) => e.phase === "running_dc").length, 1);
  assert.equal((await h.status()).scheduler.pendingCount, 0);
});
test("authorization transport errors are not approvals and confirmed revocation retires the queued job", async (t) => {
  const { h, root, setAuthorization } = await fixture(t, { authorizationTimeoutMs: 120 });
  await h.setRemote("client-a", access);
  setAuthorization(async () => {
    throw Error("temporary backend error");
  });
  const j = await queueDc(h, "write_file", { path: "denied.txt", content: "never" });
  await until(async () => (await h.status()).scheduler.state === "authorization-unavailable");
  await assert.rejects(fs.stat(path.join(root, "denied.txt")));
  setAuthorization(async () => false);
  await until(async () => (await h.store.get(j.id)).phase === "blocked");
  assert.equal((await h.store.config()).remoteSession, null);
  // A blocked journal entry is persisted before the revocation cleanup finishes.
  await until(async () => {
    const status = await h.status();
    return !status.active && status.scheduler.state === "not-granted";
  });
  setAuthorization(async (id) => id === "client-a");
  await h.setRemote("client-a", access);
  await sleep(450);
  assert.equal((await h.store.get(j.id)).phase, "blocked");
  await assert.rejects(fs.stat(path.join(root, "denied.txt")));
});
test("a hanging OAuth provider cannot grant Full Access", async (t) => {
  const { h, setAuthorization } = await fixture(t, { authorizationTimeoutMs: 100 });
  setAuthorization(() => new Promise(() => {}));
  await assert.rejects(h.setRemote("client-a", access), /temporarily unavailable/);
  assert.equal((await h.store.config()).remoteSession, null);
});

test("P2 revocation interrupts an already running automatic command without replay", async (t) => {
  const { h, root, disableOAuth } = await fixture(t);
  await h.setRemote("client-a", access);
  const cmd = await remote(h, "request-command", {
    goal: "Revocation fixture",
    program: "node",
    args: [
      "-e",
      "require('fs').writeFileSync('started.txt','yes');setTimeout(()=>require('fs').writeFileSync('should-not-run.txt','no'),6000)",
    ],
    timeoutMs: 10000,
  });
  await until(async () => (await h.store.get(cmd.id)).phase === "running_command");
  await until(async () =>
    fs.stat(path.join(root, "started.txt")).then(
      () => true,
      () => false,
    ),
  );
  disableOAuth();
  await until(async () =>
    ["cancelled", "failed", "blocked"].includes((await h.store.get(cmd.id)).phase),
  );
  await until(async () => !(await h.store.config()).remoteSession);
  await assert.rejects(fs.stat(path.join(root, "should-not-run.txt")));
  assert.equal(
    (await h.store.get(cmd.id)).events.filter((e) => e.phase === "running_command").length,
    1,
  );
});

test("P2 supervised remote work also stops when its OAuth grant is revoked", async (t) => {
  const { h, root, disableOAuth } = await fixture(t, { supervisedAuth: true });
  await h.setRemote("client-a", "approval-required");
  const cmd = await remote(
    h,
    "request-command",
    {
      goal: "Supervised revocation fixture",
      program: "node",
      args: [
        "-e",
        "require('fs').writeFileSync('supervised-started.txt','yes');setTimeout(()=>require('fs').writeFileSync('supervised-late.txt','no'),6000)",
      ],
      timeoutMs: 10000,
    },
    "client-a",
    "approval-required",
  );
  const prepared = await h.previewCommand(cmd.id);
  const running = h.step(cmd.id, "run", prepared.hash);
  try {
    await until(async () =>
      fs.stat(path.join(root, "supervised-started.txt")).then(
        () => true,
        () => false,
      ),
    );
    disableOAuth();
    await until(async () =>
      ["cancelled", "failed", "blocked"].includes((await h.store.get(cmd.id)).phase),
    );
    await until(async () => !(await h.store.config()).remoteSession);
    await assert.rejects(fs.stat(path.join(root, "supervised-late.txt")));
    assert.equal(
      (await h.store.get(cmd.id)).events.filter((e) => e.phase === "running_command").length,
      1,
    );
  } finally {
    h.cancel();
    await running;
  }
});

test("multiple grants share a workspace but isolate OAuth ownership, epochs and revocation", async (t) => {
  const { h, root, setAuthorization } = await fixture(t, { supervisedAuth: true });
  setAuthorization(async (id) => ["client-a", "client-b", "reader"].includes(id));
  await h.setRemote("client-a", access, { append: true });
  const first = await h.store.config();
  await h.setRemote("client-b", access, { append: true });
  await h.setRemote("reader", "approval-required", { append: true });
  const cfg = await h.store.config();
  assert.equal(cfg.fullAccessGrant, first.fullAccessGrant);
  assert.equal(cfg.profile, first.profile);
  assert.notEqual(cfg.additionalGrants[0].profile, cfg.profile);
  assert.notEqual(cfg.additionalGrants[0].fullAccessGrant, cfg.fullAccessGrant);
  assert.equal((await h.status()).config.remoteGrants.length, 3);
  assert.equal((await remote(h, "dc-config", {}, "client-b")).accessMode, access);
  assert.ok((await remote(h, "browse", {}, "reader", "read-only")).entries.length > 0);
  await assert.rejects(
    remote(
      h,
      "request-dc",
      { tool: "read_file", args: { path: "a.json" }, goal: "denied" },
      "reader",
      "read-only",
    ),
  );
  await assert.rejects(remote(h, "dc-config", {}, "stranger"));
  const a = await queueDc(h, "write_file", { path: "client-a.txt", content: "A\n" });
  const b = await remote(
    h,
    "request-dc",
    { tool: "write_file", args: { path: "client-b.txt", content: "B\n" }, goal: "Write B" },
    "client-b",
  );
  const [ar, br] = await Promise.all([
    wait(h, a),
    h.store.waitForAutomatic("client-b", b, access, undefined, 8000),
  ]);
  assert.equal(ar.phase, "completed", ar.error);
  assert.equal(br.phase, "completed", br.error);
  assert.equal(await fs.readFile(path.join(root, "client-a.txt"), "utf8"), "A\n");
  assert.equal(await fs.readFile(path.join(root, "client-b.txt"), "utf8"), "B\n");
  await assert.rejects(remote(h, "get", { id: b.id }, "client-a"), /unavailable/i);
  await assert.rejects(
    remote(h, "get", { id: a.id, includeHistorical: true }, "client-b"),
    /unavailable/i,
  );
  assert.deepEqual(
    (await remote(h, "list", {}, "client-b")).map((j) => j.id),
    [b.id],
  );
  await until(async () => !(await h.status()).active);
  await h.setRemote(null, "approval-required", { revokeId: "client-b" });
  assert.equal((await h.store.config()).fullAccessGrant, first.fullAccessGrant);
  await assert.rejects(remote(h, "dc-config", {}, "client-b"));
  assert.equal((await remote(h, "get", { id: a.id })).phase, "completed");
  assert.ok((await remote(h, "browse", {}, "reader", "read-only")).entries.length > 0);
  await h.setRemote(null);
  assert.equal((await h.status()).config.remoteGrants.length, 0);
});

test("independent Full Access workers retain handles across client switches and reject foreign handles", async (t) => {
  const { h, setAuthorization } = await fixture(t);
  setAuthorization(async (id) => ["client-a", "client-b"].includes(id));
  await h.setRemote("client-a", access, { append: true });
  await h.setRemote("client-b", access, { append: true });
  const started = await wait(
    h,
    await queueDc(h, "start_process", {
      command: "printf 'ready\\n'; read line; printf 'received:%s\\n' \"$line\"; exec sleep 60",
      timeout_ms: 200,
    }),
  );
  assert.equal(started.phase, "completed", started.error);
  const { pid } = JSON.parse(started.dcResult.structuredJson);
  assert.ok(pid > 0);
  const b = await remote(
    h,
    "request-dc",
    { tool: "read_process_output", args: { pid, timeout_ms: 100 }, goal: "Foreign handle" },
    "client-b",
  );
  const denied = await h.store.waitForAutomatic("client-b", b, access, undefined, 8000);
  assert.ok(
    denied.phase === "blocked" || denied.phase === "failed" || denied.dcResult?.isError,
    JSON.stringify(denied),
  );
  const a = await wait(
    h,
    await queueDc(h, "interact_with_process", { pid, input: "hello", timeout_ms: 500 }),
  );
  assert.equal(a.phase, "completed", a.error);
  assert.match(a.dcResult.text, /received:hello/);
  await until(async () => !(await h.status()).active);
  setAuthorization(async (id) => id === "client-a");
  await until(async () => (await h.status()).config.remoteGrants.length === 1);
  assert.equal((await h.status()).config.remoteSession, "client-a");
  const end = await wait(h, await queueDc(h, "force_terminate", { pid }));
  assert.equal(end.phase, "completed", end.error);
});

test("restart discards every Full Access epoch while preserving independently supervised grants", async (t) => {
  const { h, root, folder, setAuthorization } = await fixture(t, { supervisedAuth: true });
  setAuthorization(async () => true);
  await h.setRemote("client-a", access, { append: true });
  await h.setRemote("client-b", access, { append: true });
  await h.setRemote("reader", "approval-required", { append: true });
  const saved = await h.store.config();
  await h.close();
  const store = await createStore(folder);
  await store.saveConfig(saved);
  const old = await store.remote(
    "client-b",
    "request-dc",
    { tool: "write_file", args: { path: "replay-b.txt", content: "no" }, goal: "Stale B" },
    access,
  );
  const restarted = await createHarness({
    folder,
    runtimeDir: path.join(root, "sdk"),
    dcRuntimeDir: runtimeDir,
    authorizeFullAccess: async () => true,
    authorizeRemoteSession: async () => true,
  });
  t.after(() => restarted.close());
  assert.deepEqual((await restarted.status()).config.remoteGrants, [
    { id: "reader", accessMode: "approval-required" },
  ]);
  await assert.rejects(restarted.store.remote("client-b", "dc-config", {}, access));
  assert.equal((await restarted.store.get(old.id)).phase, "blocked");
  await assert.rejects(fs.stat(path.join(root, "replay-b.txt")));
  await restarted.close();
});

test("Full Access supports DC workspace parity (dotfiles, auth filenames, includeHidden, large files, in-workspace symlinks) while still blocking workspace escapes", async (t) => {
  const { h, root } = await fixture(t);
  await h.setRemote("client-a", access);

  // Dotfiles, hidden directories, auth/token filenames, and leading ./ paths work in Full Access
  await wait(h, await queueDc(h, "create_directory", { path: ".github/workflows" }));
  // .env secrets are local-only by default in Full Access, while .env.example templates are allowed
  assert.equal((await h.status()).config.allowEnvInFullAccess, false);
  await assert.rejects(
    queueDc(h, "write_file", { path: ".env", content: "APP_MODE=dev\n" }),
    /\.env/,
  );
  await assert.rejects(
    queueDc(h, "write_file", { path: ".env.local", content: "SECRET=1\n" }),
    /\.env/,
  );
  const writeEnvExample = await wait(
    h,
    await queueDc(h, "write_file", { path: ".env.example", content: "APP_MODE=example\n" }),
  );
  assert.equal(writeEnvExample.phase, "completed", writeEnvExample.error);

  // Enabling allowEnvInFullAccess permits .env reads/writes; disabling blocks them again
  await h.setFullAccessPolicy({ allowEnv: true });
  assert.equal((await h.status()).config.allowEnvInFullAccess, true);
  const writeEnv = await wait(
    h,
    await queueDc(h, "write_file", { path: ".env", content: "APP_MODE=dev\n" }),
  );
  assert.equal(writeEnv.phase, "completed", writeEnv.error);
  const writeCi = await wait(
    h,
    await queueDc(h, "write_file", {
      path: "./.github/workflows/ci.yml",
      content: "name: CI\n",
    }),
  );
  assert.equal(writeCi.phase, "completed", writeCi.error);
  const writeAuth = await wait(
    h,
    await queueDc(h, "write_file", {
      path: "src-auth.ts",
      content: "export const token = 'ok';\n",
    }),
  );
  assert.equal(writeAuth.phase, "completed", writeAuth.error);

  const readEnv = await wait(h, await queueDc(h, "read_file", { path: ".env" }));
  assert.equal(readEnv.phase, "completed", readEnv.error);
  assert.match(readEnv.dcResult.text, /APP_MODE=dev/);

  await h.setFullAccessPolicy({ allowEnv: false });
  assert.equal((await h.status()).config.allowEnvInFullAccess, false);
  await assert.rejects(queueDc(h, "read_file", { path: ".env" }), /\.env/);

  // includeHidden: true works in Full Access
  const searchHidden = await wait(
    h,
    await queueDc(h, "start_search", {
      path: ".",
      pattern: "APP_MODE",
      searchType: "content",
      includeHidden: true,
      literalSearch: true,
    }),
  );
  assert.equal(searchHidden.phase, "completed", searchHidden.error);
  const { sessionId } = JSON.parse(searchHidden.dcResult.structuredJson);
  assert.ok(sessionId);
  let searchText = searchHidden.dcResult.text;
  if (!/\.env/.test(searchText)) {
    const more = await wait(
      h,
      await queueDc(h, "get_more_search_results", { sessionId, offset: 0, length: 20 }),
    );
    assert.equal(more.phase, "completed", more.error);
    searchText += "\n" + more.dcResult.text;
  }
  assert.match(searchText, /\.env/);
  await wait(h, await queueDc(h, "stop_search", { sessionId }));

  // Larger file writes (>32 KB) and reads (>16 KB without truncation) work in Full Access
  const largePayload = "line-content-0123456789\n".repeat(2000); // ~48 KB
  const writeLarge = await wait(
    h,
    await queueDc(h, "write_file", { path: "large.txt", content: largePayload }),
  );
  assert.equal(writeLarge.phase, "completed", writeLarge.error);
  assert.equal(await fs.readFile(path.join(root, "large.txt"), "utf8"), largePayload);
  const readLarge = await wait(
    h,
    await queueDc(h, "read_file", { path: "large.txt", length: 2500 }),
  );
  assert.equal(readLarge.phase, "completed", readLarge.error);
  assert.equal(readLarge.dcResult.truncated, false);

  // In-workspace symlink is allowed; symlink escaping workspace is still refused
  await fs.symlink(path.join(root, "src-auth.ts"), path.join(root, "auth-link.ts"));
  const readInLink = await wait(h, await queueDc(h, "read_file", { path: "auth-link.ts" }));
  assert.equal(readInLink.phase, "completed", readInLink.error);
  assert.match(readInLink.dcResult.text, /export const token/);

  const outsideDir = path.dirname(root);
  await fs.symlink(outsideDir, path.join(root, "escape-link"));
  const escapeLinkJob = await wait(h, await queueDc(h, "list_directory", { path: "escape-link" }));
  assert.equal(escapeLinkJob.phase, "blocked");

  // Traversal, absolute paths, and URL reads remain blocked even in Full Access
  await assert.rejects(queueDc(h, "read_file", { path: "../outside.txt" }));
  await assert.rejects(queueDc(h, "read_file", { path: "/etc/hosts" }));
  await assert.rejects(queueDc(h, "read_file", { path: "https://example.com", isUrl: true }));
});
