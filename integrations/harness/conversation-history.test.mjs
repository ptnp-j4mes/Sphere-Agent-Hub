import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, chmodSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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
} from "./conversation-history.mjs";

function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "t3-history-"));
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
