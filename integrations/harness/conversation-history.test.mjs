import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, chmodSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, realpathSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  historyOwner,
  historyConversation,
  historyExisting,
  historyStart,
  historyFinish,
  historyList,
  historyGet,
  historyNote,
  historySearch,
  historyArchive,
  historyResolve,
  historyBind,
  historyHandoffPreview,
  historyHandoff,
  historyDelete,
  historyRecover,
  captureHistoryStage,
  finishHistoryStage,
  historyRecordJob,
} from "./conversation-history.mjs";

function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "t3-history-")));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  return join(tmp, "state");
}
const owner = historyOwner("environment", "oauth-a");
const other = historyOwner("environment", "oauth-b");
const a = historyConversation(owner, { "openai/session": "chat-a" }, 1);
const b = historyConversation(other, { "openai/session": "chat-a" }, 1);

test("stable conversation mapping across reconnects and separation by OAuth owner and source", () => {
  assert.equal(historyConversation(owner, { "openai/session": "chat-a" }, 9).id, a.id);
  assert.notEqual(historyConversation(owner, { "openai/session": "chat-b" }, 1).id, a.id);
  assert.notEqual(b.id, a.id);
  assert.notEqual(historyOwner("different-env", "oauth-a"), owner);
  const bridge = historyConversation(owner, { "t3/conversation": "chat-a" }, 1);
  assert.equal(bridge.source, "dc-bridge");
  assert.equal(historyConversation(owner, { "t3/conversation": "chat-a" }, 2).id, bridge.id);
  assert.notEqual(bridge.id, a.id);
  assert.notEqual(historyConversation(owner, {}, 1).id, historyConversation(owner, {}, 2).id);
  assert.equal(historyConversation(owner, { "openai/session": { fake: 1 } }, 1).source, "mcp");
});
test("persistent activity, ordered notes, search, owner checks and archive", (t) => {
  const folder = fixture(t);
  assert.deepEqual(historyList(folder, owner), []);
  const seq = historyStart(folder, a, "t3_tool");
  assert.equal(historyGet(folder, owner, a.id).events[0].status, "running");
  historyFinish(folder, a, seq, "completed");
  historyNote(folder, a, "Review database indexes", "user");
  historyNote(folder, a, "Indexes reviewed; verify migration", "assistant");
  historyNote(folder, b, "Other user private note");
  const page = historyGet(folder, owner, a.id);
  assert.equal(page.conversation.title, "Review database indexes");
  assert.deepEqual(
    page.events.map((x) => [x.kind, x.status]),
    [
      ["tool", "completed"],
      ["user", "completed"],
      ["assistant", "completed"],
    ],
  );
  assert.equal(historyList(folder, owner).length, 1);
  assert.equal(historyList(folder, undefined).length, 2);
  assert.equal(historyGet(folder, owner, b.id), null);
  assert.throws(() => historyExisting(folder, owner, b.id), /not found/);
  assert.throws(() => historyNote(folder, { ...b, owner }, "forged"), /owner/);
  assert.equal(historyArchive(folder, owner, b.id, true), false);
  assert.deepEqual(historySearch(folder, owner, "other user"), []);
  assert.equal(historySearch(folder, owner, "INDEXES")[0].id, a.id);
  assert.equal(historyArchive(folder, owner, a.id, true), true);
  assert.deepEqual(historyList(folder, owner), []);
  assert.equal(historyList(folder, owner, true)[0].archived, 1);
  assert.equal(historyArchive(folder, owner, a.id, false), true);
  assert.equal(historyList(folder, owner).length, 1);
  historyFinish(folder, { ...a, owner: other }, seq, "failed");
  assert.equal(historyGet(folder, owner, a.id).events[0].status, "completed");
});
test("pagination, retention, and literal search", (t) => {
  const folder = fixture(t);
  for (let i = 0; i < 35; i++) historyNote(folder, a, "note " + i);
  const first = historyGet(folder, owner, a.id);
  const second = historyGet(folder, owner, a.id, first.nextBefore);
  assert.equal(first.events.length, 30);
  assert.equal(second.events.length, 5);
  assert.ok(second.events.at(-1).seq < first.events[0].seq);
  assert.equal(second.nextBefore, null);
  assert.throws(() => historyGet(folder, owner, a.id, 0));
  assert.deepEqual(historySearch(folder, owner, "%' OR 1=1 --"), []);
  const db = new DatabaseSync(join(folder, "conversation-history", "history.sqlite"));
  db.prepare("UPDATE conversations SET updated=? WHERE id=?").run(Date.now() - 31 * 86400000, a.id);
  db.close();
  assert.equal(historyGet(folder, owner, a.id), null);
  historyNote(folder, b, "prune old data");
  assert.deepEqual(historyList(folder, owner, true), []);
});
test("private storage, no raw session IDs or credentials, and fail closed for unsafe paths", (t) => {
  const folder = fixture(t);
  const invalid = [
    "Bearer abc123",
    "api_key=abc123",
    "password: hello",
    '{"api_key":"abc123"}',
    "sk-1234567890123456",
    "-----BEGIN PRIVATE KEY-----",
    "x".repeat(4097),
  ];
  for (const note of invalid) assert.throws(() => historyNote(folder, a, note), /non-sensitive/);
  assert.deepEqual(historyList(folder, owner), []);
  historyNote(folder, a, "safe note");
  const file = join(folder, "conversation-history", "history.sqlite");
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.equal(statSync(folder).mode & 0o077, 0);
  assert.equal(readFileSync(file).includes("chat-a"), false);
  assert.equal(readFileSync(file).includes("oauth-a"), false);
  chmodSync(file, 0o644);
  assert.throws(() => historyGet(folder, owner, a.id), /Unsafe/);
  chmodSync(file, 0o600);
  const link = folder + "-link";
  symlinkSync(folder, link);
  assert.throws(() => historyList(link, owner), /Unsafe/);
});
test("recover interrupted work after server restart without replaying tools", (t) => {
  const folder = fixture(t);
  const code = `import * as h from ${JSON.stringify(new URL("./conversation-history.mjs", import.meta.url).href)};
    h.historyStart(${JSON.stringify(folder)},${JSON.stringify(a)},"t3_interrupted");`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  historyRecover(folder);
  assert.equal(historyGet(folder, owner, a.id).events[0].status, "interrupted");
});

test("same-owner explicit binding, detaching, and local-only approved note handoff", (t) => {
  const folder = fixture(t);
  const next = historyConversation(owner, { "openai/session": "another-chat" }, 2);
  historyNote(folder, a, "reviewed context", "assistant");
  historyNote(folder, b, "destination goal", "user");
  assert.equal(historyResolve(folder, next).id, next.id);
  assert.throws(() => historyBind(folder, next, b.id), /not found/);
  assert.equal(historyBind(folder, next, a.id).id, a.id);
  assert.equal(historyResolve(folder, next).id, a.id);
  const seq = historyStart(folder, historyResolve(folder, next), "t3_follow_up");
  assert.equal(historyResolve(folder, next).id, a.id);
  assert.equal(historyGet(folder, owner, a.id).events.length, 2);
  assert.equal(historyBind(folder, next).id, next.id);
  assert.equal(historyResolve(folder, next).id, next.id);
  const note = historyGet(folder, owner, a.id).events[0];
  assert.throws(() => historyHandoffPreview(folder, a.id, b.id, seq), /not found/);
  assert.equal(historyHandoffPreview(folder, a.id, b.id, note.seq).text, "reviewed context");
  historyHandoff(folder, a.id, b.id, note.seq);
  assert.equal(historyGet(folder, other, b.id).events.at(-1).text, "reviewed context");
  assert.equal(historyGet(folder, owner, b.id), null);
  assert.equal(historyGet(folder, owner, a.id).events.at(-1).status, "running");
  historyBind(folder, next, a.id);
  assert.equal(historyDelete(folder, a.id), true);
  assert.equal(historyResolve(folder, next).id, next.id);
  assert.equal(historyGet(folder, owner, a.id), null);
  assert.equal(historyGet(folder, other, b.id).events.length, 2);
});

test("local detailed activity: command previews, file changes, sensitive fields, owner isolation and cascade", (t) => {
  const folder = fixture(t);
  const seq = historyStart(folder, a, "t3_commander_start_process", {
    goal: "Verify build",
    program: "git",
    args: ["status", "--short"],
    cwd: ".",
    password: "fixture-hidden",
    content: "private source fixture",
  });
  historyFinish(folder, a, seq, "completed", {
    structuredContent: {
      id: "job-1",
      phase: "completed",
      commandResult: { exitCode: 0, stdout: "M src/index.ts", stderr: "", durationMs: 12 },
    },
  });
  const edit = historyStart(folder, a, "t3_commander_edit_files", {
    changes: [
      { file: "src/index.ts", edits: [{ oldText: "private-old", newText: "private-new" }] },
    ],
  });
  historyFinish(folder, a, edit, "completed", {
    structuredContent: {
      id: "job-2",
      phase: "completed",
      batchOutcome: { ok: true, applied: ["src/index.ts"], rolledBack: [], conflicts: [] },
    },
  });
  const secret = historyStart(folder, a, "t3_commander_start_process", {
    program: "curl",
    args: ["--password", "fixture-secret-value"],
    command: "echo API_KEY=hidden-value",
  });
  historyFinish(folder, a, secret, "completed", {
    structuredContent: {
      commandResult: { stdout: "token=hidden-output", stderr: "normal" },
    },
  });
  const events = historyGet(folder, undefined, a.id).events;
  assert.deepEqual(events[0].request.args, ["status", "--short"]);
  assert.equal(events[0].response.commandResult.stdoutPreview, "M src/index.ts");
  assert.equal(events[1].request.changes[0].editCount, 1);
  assert.deepEqual(events[1].response.batchOutcome.applied, ["src/index.ts"]);
  assert.deepEqual(events[2].request.args, ["[redacted: sensitive arguments]"]);
  assert.equal(events[2].response.commandResult.stdoutPreview, "[redacted: sensitive value]");
  for (const forbidden of [
    "fixture-hidden",
    "private source fixture",
    "private-old",
    "private-new",
    "fixture-secret-value",
    "hidden-value",
    "hidden-output",
  ]) {
    assert.equal(JSON.stringify(events).includes(forbidden), false);
  }
  assert.equal(historyGet(folder, owner, a.id).events[0].request, undefined);
  assert.equal(historyGet(folder, other, a.id), null);
  const db = new DatabaseSync(join(folder, "conversation-history", "history.sqlite"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM event_details").get().n, 3);
  db.close();
  historyDelete(folder, a.id);
  const after = new DatabaseSync(join(folder, "conversation-history", "history.sqlite"));
  assert.equal(after.prepare("SELECT count(*) AS n FROM event_details").get().n, 0);
  after.close();
});

test("actual execution records file diffs without polling, local search and private MCP scope", async (t) => {
  const folder = fixture(t);
  const root = realpathSync(join(folder, ".."));
  const file = "example.ts";
  writeFileSync(join(root, file), "const x = 1;\n");
  const id = randomUUID();
  const job = {
    id,
    owner: "test-oauth",
    root,
    kind: "edit",
    file,
    phase: "completed",
    updatedAt: new Date().toISOString(),
    checkpointId: randomUUID(),
  };
  const seq = historyStart(folder, a, "t3_harness_submit_result", { id, summary: "example" });
  historyFinish(folder, a, seq, "completed", {
    structuredContent: { id, kind: "edit", phase: "awaiting_apply" },
  });
  const before = await captureHistoryStage(job, "apply");
  writeFileSync(join(root, file), "const x = 2;\n");
  const result = await finishHistoryStage(before);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].status, "modified");
  assert.match(result.changes[0].diff, /-const x = 1;/);
  assert.match(result.changes[0].diff, /\+const x = 2;/);
  historyRecordJob(folder, job, result);
  const event = historyGet(folder, undefined, a.id).events[0];
  assert.equal(event.response.phase, "awaiting_apply");
  assert.equal(event.execution.phase, "completed");
  assert.equal(event.execution.checkpointId, job.checkpointId);
  assert.equal(event.execution.fileActivity.changes[0].file, file);
  assert.equal(historyGet(folder, owner, a.id).events[0].execution, undefined);
  assert.equal(historySearch(folder, undefined, "example.ts")[0].id, a.id);
  assert.deepEqual(historySearch(folder, owner, "example.ts"), []);
});
test("Git captures newly dirty, already dirty, created and deleted files without claiming excluded paths", async (t) => {
  const folder = fixture(t);
  const root = realpathSync(join(folder, ".."));
  const run = (...args) => {
    const r = spawnSync("/usr/bin/git", args, { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  run("init", "-q");
  for (const name of ["clean.ts", "dirty.ts", "gone.ts", "private-token.txt"])
    writeFileSync(join(root, name), "original\n");
  run("add", ".");
  run(
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=Fixture",
    "commit",
    "-qm",
    "initial",
  );
  writeFileSync(join(root, "dirty.ts"), "already edited\n");
  const job = { id: randomUUID(), owner: "fixture", root, kind: "command", command: { cwd: "." } };
  const snapshot = await captureHistoryStage(job, "run");
  writeFileSync(join(root, "clean.ts"), "new clean\n");
  writeFileSync(join(root, "dirty.ts"), "second edit\n");
  unlinkSync(join(root, "gone.ts"));
  writeFileSync(join(root, "new.ts"), "new file\n");
  writeFileSync(join(root, "private-token.txt"), "must not be captured\n");
  const result = await finishHistoryStage(snapshot);
  const byFile = Object.fromEntries(result.changes.map((change) => [change.file, change]));
  assert.equal(byFile["new.ts"].status, "created");
  assert.equal(byFile["gone.ts"].status, "deleted");
  assert.match(byFile["dirty.ts"].diff, /-already edited/);
  assert.match(byFile["clean.ts"].diff, /-original/);
  assert.equal(byFile["private-token.txt"], undefined);
  assert.equal(result.limited, true);
});
test("explicit DC target captures creation, and secret-like text omits diffs", async (t) => {
  const folder = fixture(t);
  const root = realpathSync(join(folder, ".."));
  const job = {
    id: randomUUID(),
    owner: "fixture",
    root,
    kind: "dc",
    dcRequest: { tool: "write_file", args: { path: "demo.ts" } },
  };
  const snap = await captureHistoryStage(job, "run_dc");
  writeFileSync(join(root, "demo.ts"), "const password = 'fixture-hidden';\n");
  const result = await finishHistoryStage(snap);
  assert.equal(result.changes[0].status, "created");
  assert.equal(result.changes[0].diffOmitted, true);
  assert.equal(JSON.stringify(result).includes("fixture-hidden"), false);
});

test("actual controller persists command outcome without any client result polling", async (t) => {
  const { createHarness } = await import("./controller.mjs");
  const folder = fixture(t);
  const root = realpathSync(join(folder, ".."));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const h = await createHarness({
    folder,
    runtimeDir: join(root, "sdk"),
    authorizeFullAccess: async () => true,
  });
  try {
    await h.configure({ root: workspace, provider: "mcp-driven" });
    await h.setRemote("client-a", "full-access");
    const job = await h.store.remote(
      "client-a",
      "request-command",
      {
        goal: "History controller test",
        program: "node",
        args: ["-e", "console.log('hello-history')"],
        cwd: ".",
      },
      "full-access",
    );
    const seq = historyStart(folder, a, "t3_commander_start_process", {
      program: "node",
      cwd: ".",
    });
    historyFinish(folder, a, seq, "completed", {
      structuredContent: { id: job.id, kind: "command", phase: "queued" },
    });
    let actual;
    for (let attempt = 0; attempt < 100; attempt++) {
      actual = historyGet(folder, undefined, a.id).events[0].execution;
      if (actual?.phase === "completed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(actual?.phase, "completed");
    assert.match(actual.commandResult.stdoutPreview, /hello-history/);
    assert.equal(actual.commandResult.exitCode, 0);
  } finally {
    await h.close();
  }
});

test("bounded non-Git command snapshot detects file modifications and creations", async (t) => {
  const folder = fixture(t);
  const root = realpathSync(join(folder, ".."));
  writeFileSync(join(root, "old.ts"), "old\n");
  const job = { id: randomUUID(), owner: "fixture", root, kind: "command", command: { cwd: "." } };
  const before = await captureHistoryStage(job, "run");
  assert.equal(before.scope, "workspace-snapshot");
  writeFileSync(join(root, "old.ts"), "updated\n");
  writeFileSync(join(root, "new.ts"), "created\n");
  const changes = await finishHistoryStage(before);
  assert.deepEqual(changes.changes.map((c) => [c.file, c.status]).sort(), [
    ["new.ts", "created"],
    ["old.ts", "modified"],
  ]);
});
