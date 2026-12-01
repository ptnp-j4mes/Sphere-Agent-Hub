import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHarness } from "./controller.mjs";
import { hash } from "./agent-context.mjs";
const exec = promisify(execFile);
const runtime = await fs.realpath(fileURLToPath(new URL("../desktop-commander", import.meta.url)));
async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-agent-runtime-test-")));
  const root = path.join(tmp, "workspace"),
    folder = path.join(tmp, "journal"),
    home = path.join(tmp, "home");
  await fs.mkdir(root);
  await fs.mkdir(home);
  const options = {
    folder,
    runtimeDir: path.join(tmp, "model"),
    dcRuntimeDir: runtime,
    skillHome: home,
    authorizeFullAccess: async (id) => id === "a",
    model: () => assert.fail("Standalone must not call model"),
  };
  let h = await createHarness(options);
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("a");
  t.after(async () => {
    await h.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  return {
    get h() {
      return h;
    },
    tmp,
    root,
    folder,
    home,
    restart: async () => {
      await h.close();
      h = await createHarness(options);
      return h;
    },
  };
}
const remote = (h, action, input = {}, owner = "a", access = "approval-required") =>
  h.store.remote(owner, action, input, access);
const queue = (h, op, args = {}, owner = "a", access = "approval-required") =>
  remote(
    h,
    "request-agent",
    { operation: op, argumentsJson: JSON.stringify(args), goal: "Test " + op },
    owner,
    access,
  );
async function approve(h, j) {
  const p = await h.previewAgent(j.id);
  return h.step(j.id, "run_agent", p.hash);
}
async function call(h, op, args = {}, owner = "a") {
  const j = await queue(h, op, args, owner);
  const done = await approve(h, j);
  assert.equal(done.phase, "completed", done.error ?? op);
  await h.share(j.id);
  return JSON.parse((await remote(h, "agent-get", { id: j.id }, owner)).agentResult.json);
}
async function createSkill(base, source, name, description) {
  const dir = path.join(base, source, "skills", name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    "---\nname: " +
      name +
      "\ndescription: " +
      description +
      "\n---\n# Instructions\nUse the approved workflow.\n",
  );
  await fs.mkdir(path.join(dir, "references"));
  await fs.writeFile(path.join(dir, "references", "guide.md"), "Approved example");
  return dir;
}
test("context hierarchy, search, skill discovery/lazy load and resource approval", async (t) => {
  const { h, root, home, tmp } = await fixture(t);
  await fs.mkdir(path.join(root, "src"));
  await fs.writeFile(path.join(root, "AGENTS.md"), "Root instruction");
  await fs.writeFile(path.join(root, "src", "CLAUDE.md"), "Child instruction");
  await fs.writeFile(path.join(root, "src", "main.ts"), "export const marker = 1;");
  await fs.writeFile(path.join(root, ".env"), "PRIVATE_TOKEN=never-send");
  await fs.writeFile(path.join(tmp, "outside.md"), "outside secret");
  await fs.symlink(path.join(tmp, "outside.md"), path.join(root, "src", "linked.md"));
  const project = await createSkill(root, ".agents", "test-project", "Project validation skill");
  await createSkill(home, ".claude", "test-claude", "Claude validation skill");
  await createSkill(home, ".codex", "test-codex", "Codex migration skill");
  await fs.symlink(path.join(tmp, "outside.md"), path.join(project, "references", "escape.md"));
  await assert.rejects(
    queue(h, "context_parallel", {
      requests: [{ operation: "checkpoint_restore", arguments: {} }, { operation: "skills_list" }],
    }),
  );
  await assert.rejects(queue(h, "skills_list", {}, "b"));
  await assert.rejects(queue(h, "skills_list", {}, "a", "read-only"));
  const context = await call(h, "context_collect", { path: "src/main.ts" });
  assert.deepEqual(
    context.instructions.map((x) => x.path),
    ["AGENTS.md", "src/CLAUDE.md"],
  );
  assert.ok(!context.files.includes(".env"));
  const found = await call(h, "context_search", { query: "marker" });
  assert.equal(found.matches[0].file, "src/main.ts");
  assert.equal((await call(h, "context_search", { query: "PRIVATE_TOKEN" })).matches.length, 0);
  const parallel = await call(h, "context_parallel", {
    requests: [
      { operation: "context_search", arguments: { query: "marker" } },
      { operation: "skills_search", arguments: { query: "validation" } },
    ],
  });
  assert.ok(parallel.results.every((x) => x.ok));
  const list = await call(h, "skills_list");
  assert.equal(list.total, 3);
  const s = list.skills.find((x) => x.name === "test-project");
  const j = await queue(h, "skills_load", { id: s.id, sha256: s.sha256 });
  assert.equal((await remote(h, "agent-get", { id: j.id })).agentResult, undefined);
  await assert.rejects(h.step(j.id, "run_agent", "invalid-hash"));
  const done = await approve(h, j);
  assert.equal(done.phase, "completed", done.error);
  assert.equal((await remote(h, "agent-get", { id: j.id })).agentResult, undefined);
  await assert.rejects(remote(h, "agent-get", { id: j.id }, "b"));
  await h.share(j.id);
  assert.match(
    JSON.parse((await remote(h, "agent-get", { id: j.id })).agentResult.json).text,
    /approved workflow/,
  );
  assert.equal(
    (await call(h, "skills_read_resource", { id: s.id, path: "references/guide.md" })).resource
      .text,
    "Approved example",
  );
  const denied = await approve(
    h,
    await queue(h, "skills_read_resource", { id: s.id, path: "references/escape.md" }),
  );
  assert.equal(denied.phase, "failed");
  await fs.appendFile(path.join(project, "SKILL.md"), "Changed");
  const stale = await approve(h, await queue(h, "skills_load", { id: s.id, sha256: s.sha256 }));
  assert.equal(stale.phase, "failed");
});
test("TypeScript language service resolves definitions/references and reports syntax errors", async (t) => {
  const { h, root } = await fixture(t);
  await fs.writeFile(path.join(root, "a.ts"), "export function foo() { return 42; }\n");
  await fs.writeFile(path.join(root, "b.ts"), "import { foo } from './a';\nconst n = foo();\n");
  await fs.writeFile(path.join(root, "bad.ts"), "const broken = ;\n");
  const def = await call(h, "code_intelligence", {
    file: "b.ts",
    kind: "definition",
    line: 2,
    column: 11,
  });
  assert.ok(
    def.items.some((x) => x.file === "a.ts"),
    JSON.stringify(def),
  );
  const refs = await call(h, "code_intelligence", {
    file: "a.ts",
    kind: "references",
    line: 1,
    column: 17,
  });
  assert.ok(
    refs.items.some((x) => x.file === "b.ts"),
    JSON.stringify(refs),
  );
  const diag = await call(h, "code_intelligence", { file: "bad.ts", kind: "diagnostics" });
  assert.ok(diag.items.length > 0);
});
test("host-local hooks deny before execution, run fixed post command, and audit session lifecycle", async (t) => {
  const { h, root, folder } = await fixture(t);
  const hooks = {
    workspace: root,
    enableCommands: true,
    hooks: [
      { id: "deny-search", event: "PreToolUse", effect: "deny", match: { tool: "context_search" } },
      { id: "pre-audit", event: "PreToolUse", effect: "audit", match: { tool: "context_collect" } },
      {
        id: "post-command",
        event: "PostToolUse",
        effect: "command",
        match: { tool: "context_collect" },
        command: {
          program: "node",
          args: ["-e", "require('fs').writeFileSync('hook-marker.txt','ran')"],
          cwd: ".",
          timeoutMs: 5000,
        },
      },
      { id: "session-start", event: "SessionStart", effect: "audit" },
      { id: "session-end", event: "SessionEnd", effect: "audit" },
    ],
  };
  await fs.writeFile(path.join(folder, "agent-hooks.json"), JSON.stringify(hooks), { mode: 0o600 });
  await fs.writeFile(path.join(root, "AGENTS.md"), "read me");
  await h.setRemote(null);
  await h.setRemote("a");
  const denied = await approve(h, await queue(h, "context_search", { query: "read" }));
  assert.equal(denied.phase, "blocked");
  assert.equal(denied.hookEvidence.prePassed, false);
  const j = await queue(h, "context_collect");
  const done = await approve(h, j);
  assert.equal(done.phase, "completed", done.error);
  assert.deepEqual(done.hookEvidence, { prePassed: true, postPassed: true, events: 2 });
  assert.equal(done.postPending, false);
  assert.equal(await fs.readFile(path.join(root, "hook-marker.txt"), "utf8"), "ran");
  const list = await call(h, "hooks_list");
  assert.equal(list.hooks.length, 5);
  assert.ok(
    !Object.hasOwn(
      list.hooks.find((x) => x.id === "post-command"),
      "command",
    ),
  );
  const events = (await call(h, "hooks_status")).events;
  assert.ok(events.some((x) => x.hookId === "session-start"));
  assert.ok(events.some((x) => x.hookId === "session-end"));
  assert.ok(events.some((x) => x.hookId === "deny-search" && !x.passed));
});
test("full-access hooks defer result disclosure until post-hook finishes", async (t) => {
  const { h, root, folder } = await fixture(t);
  await fs.writeFile(
    path.join(folder, "agent-hooks.json"),
    JSON.stringify({
      workspace: root,
      enableCommands: true,
      hooks: [
        {
          id: "post",
          event: "PostToolUse",
          effect: "command",
          match: { tool: "context_collect" },
          command: {
            program: "node",
            args: ["-e", "setTimeout(()=>{},700)"],
            cwd: ".",
            timeoutMs: 5000,
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  await h.setRemote("a", "full-access");
  const j = await queue(h, "context_collect", {}, "a", "full-access");
  let pending = false;
  for (let i = 0; i < 150; i++) {
    const row = await remote(h, "agent-get", { id: j.id }, "a", "full-access");
    if (row.postPending && row.phase === "completed") {
      pending = true;
      assert.equal(row.agentResult, undefined);
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(pending, "Expected pending post hook");
  const final = await h.store.waitForAutomatic("a", j, "full-access", undefined, 5000);
  assert.equal(final.phase, "completed");
  assert.ok(final.agentResult);
  assert.equal(final.hookEvidence.postPassed, true);
});
test("durable task revision, child task, handoff, restart and OAuth/workspace isolation", async (t) => {
  const f = await fixture(t);
  let h = f.h;
  const task = await call(h, "task_create", {
    title: "Refactor",
    goal: "Maintain behavior",
    steps: ["Inspect", "Test"],
  });
  const child = await call(h, "task_create", {
    title: "Review",
    goal: "Independent review",
    steps: ["Check results"],
    parentTaskId: task.id,
    worker: "reviewer",
  });
  assert.equal(child.parentTaskId, task.id);
  const updated = await call(h, "task_update", {
    id: task.id,
    expectedRevision: 1,
    status: "running",
    step: { index: 0, status: "done" },
    summary: "Inspection complete",
    nextAction: "Run tests",
  });
  assert.equal(updated.revision, 2);
  const stale = await approve(
    h,
    await queue(h, "task_update", { id: task.id, expectedRevision: 1, status: "completed" }),
  );
  assert.equal(stale.phase, "failed");
  const incomplete = await approve(
    h,
    await queue(h, "task_update", { id: task.id, expectedRevision: 2, status: "completed" }),
  );
  assert.equal(incomplete.phase, "failed");
  h = await f.restart();
  await h.setRemote("a");
  const handoff = await call(h, "task_handoff", { id: task.id });
  assert.equal(handoff.task.nextAction, "Run tests");
  assert.equal(handoff.remaining.length, 1);
  await h.setRemote("b");
  assert.equal((await call(h, "task_list", {}, "b")).tasks.length, 0);
  const denied = await approve(h, await queue(h, "task_get", { id: task.id }, "b"));
  assert.equal(denied.phase, "failed");
  await h.setRemote("a");
  const other = path.join(f.tmp, "other");
  await fs.mkdir(other);
  await h.configure({ root: other, provider: "mcp-driven" });
  await h.setRemote("a");
  assert.equal((await call(h, "task_list")).tasks.length, 0);
});
test("checkpoint restore is stale-hash guarded and makes a pre-restore backup", async (t) => {
  const { h, root } = await fixture(t);
  const a = path.join(root, "a.json"),
    b = path.join(root, "b.json");
  await fs.writeFile(a, '{"v":1}\n');
  await fs.writeFile(b, '{"v":2}\n');
  const c = await call(h, "checkpoint_create", {
    files: ["a.json", "b.json"],
    label: "Before changes",
  });
  await fs.writeFile(a, '{"v":3}\n');
  await fs.writeFile(b, '{"v":4}\n');
  const stale = await approve(
    h,
    await queue(h, "checkpoint_restore", {
      id: c.id,
      expectedHashes: { "a.json": c.files[0].sha256, "b.json": c.files[1].sha256 },
    }),
  );
  assert.equal(stale.phase, "failed");
  assert.equal(await fs.readFile(a, "utf8"), '{"v":3}\n');
  const result = await call(h, "checkpoint_restore", {
    id: c.id,
    expectedHashes: { "a.json": hash('{"v":3}\n'), "b.json": hash('{"v":4}\n') },
  });
  assert.equal(result.ok, true);
  assert.ok(result.preRestoreCheckpointId);
  assert.equal(await fs.readFile(a, "utf8"), '{"v":1}\n');
  assert.equal(await fs.readFile(b, "utf8"), '{"v":2}\n');
  assert.equal((await call(h, "checkpoint_list")).checkpoints.length, 2);
});
test("single-file reviewed apply automatically creates a restorable checkpoint", async (t) => {
  const { h, root } = await fixture(t);
  await fs.writeFile(path.join(root, "a.json"), '{"v":1}\n');
  await h.setRemote("a", "full-access");
  const invoke = (op, input) => remote(h, op, input, "a", "full-access");
  const wait = (j) => h.store.waitForAutomatic("a", j, "full-access", undefined, 5000);
  let job = await wait(
    await invoke("request", { kind: "edit", file: "a.json", goal: "Change a value" }),
  );
  let snap = await invoke("snapshot", { id: job.id });
  job = await wait(
    await invoke("submit-plan", {
      id: job.id,
      sourceHash: snap.sourceHash,
      plan: { summary: "Change value", steps: ["Replace"], risks: [] },
    }),
  );
  snap = await invoke("snapshot", { id: job.id });
  job = await wait(
    await invoke("submit-result", {
      id: job.id,
      sourceHash: snap.sourceHash,
      planHash: snap.planHash,
      summary: "Changed",
      content: '{"v":2}\n',
    }),
  );
  assert.equal(job.phase, "completed", job.error);
  assert.ok(job.checkpointId);
  assert.equal(await fs.readFile(path.join(root, "a.json"), "utf8"), '{"v":2}\n');
});
test("worktree creation uses detached HEAD in isolated registered location", async (t) => {
  const { h, root } = await fixture(t);
  const git = (...args) =>
    exec("git", args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "T3 Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "T3 Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
  await git("init", "-q");
  await fs.writeFile(path.join(root, "note.txt"), "original");
  await git("add", "note.txt");
  await git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
  const invalid = await approve(h, await queue(h, "worktree_create", { name: "../escape" }));
  assert.equal(invalid.phase, "failed");
  const w = await call(h, "worktree_create", { name: "review" });
  assert.equal(await fs.readFile(path.join(w.path, "note.txt"), "utf8"), "original");
  await fs.writeFile(path.join(w.path, "note.txt"), "isolated");
  assert.equal(await fs.readFile(path.join(root, "note.txt"), "utf8"), "original");
  assert.equal((await call(h, "worktree_list")).worktrees[0].id, w.id);
  await fs.writeFile(path.join(w.path, "note.txt"), "original");
  await git("worktree", "remove", w.path);
});
test("startup marks unlocked interrupted jobs blocked without replay", async (t) => {
  const f = await fixture(t);
  const j = await queue(f.h, "context_collect");
  await f.h.store.update(await f.h.store.get(j.id), "running_agent");
  const h = await f.restart();
  assert.equal((await h.store.get(j.id)).phase, "blocked");
});
test("skill symlinks are denied outside registered roots and enabled only by local explicit root approval", async (t) => {
  const { h, home, tmp, folder } = await fixture(t);
  const dir = await createSkill(tmp, "shared", "shared-skill", "Shared workflow");
  const links = path.join(home, ".agents", "skills");
  await fs.mkdir(links, { recursive: true });
  await fs.symlink(dir, path.join(links, "shared"));
  assert.equal((await call(h, "skills_list")).total, 0);
  await fs.writeFile(
    path.join(folder, "agent-skills.json"),
    JSON.stringify({ extraRoots: [{ id: "approved", path: path.dirname(dir) }] }),
    { mode: 0o600 },
  );
  const skills = await call(h, "skills_list");
  assert.equal(skills.total, 2);
  assert.ok(skills.skills.some((s) => s.source === "agents"));
  assert.ok(skills.skills.some((s) => s.source === "custom:approved"));
});
test("startup reclaims a new-format lock from a dead process but never a live or legacy lock", async (t) => {
  const f = await fixture(t);
  const j = await queue(f.h, "context_collect");
  const live = await queue(f.h, "context_search", { query: "test" });
  const legacy = await queue(f.h, "skills_list");
  await f.h.store.update(await f.h.store.get(j.id), "running_agent");
  const deadLock = path.join(f.folder, "." + j.id + ".lock");
  const liveLock = path.join(f.folder, "." + live.id + ".lock");
  const legacyLock = path.join(f.folder, "." + legacy.id + ".lock");
  const nonce = "11111111-1111-1111-1111-111111111111";
  await fs.writeFile(deadLock, JSON.stringify({ pid: 1073741824, nonce }), { mode: 0o600 });
  await fs.writeFile(liveLock, JSON.stringify({ pid: process.pid, nonce }), { mode: 0o600 });
  await fs.writeFile(legacyLock, "", { mode: 0o600 });
  const h = await f.restart();
  assert.equal((await h.store.get(j.id)).phase, "blocked");
  await assert.rejects(fs.stat(deadLock), { code: "ENOENT" });
  await fs.stat(liveLock);
  await fs.stat(legacyLock);
  await fs.unlink(liveLock);
  await fs.unlink(legacyLock);
});
