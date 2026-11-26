import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAction, actionStatus, inspectAction, reviewAction, listActions, recipes, sha256 } from "./actions.mjs";

async function fixture(t) {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "t3-actions-test-")));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "export"), state = path.join(tmp, "state");
  await mkdir(root, { mode: 0o700 });
  await mkdir(state, { mode: 0o700 });
  await writeFile(path.join(root, ".t3-agent-hub-export"), "t3-agent-hub-export-v1");
  await writeFile(path.join(root, "note.txt"), "original\n");
  await writeFile(path.join(state, "recipes.json"), JSON.stringify({
    probe: { label: "Probe", command: process.execPath, args: ["--version"] },
  }), { mode: 0o600 });
  return { root, state, session: "approved-session" };
}
const change = { kind: "write_text", path: "note.txt", expectedSha256: sha256("original\n"), content: "approved update\n" };
test("a remote write request changes no file; exact local approval writes once", async t => {
  const { root, state, session } = await fixture(t);
  const request = await createAction(root, state, session, change);
  assert.equal(request.status, "pending");
  assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "original\n");
  await assert.rejects(actionStatus(root, state, "other-client", request.id));
  await assert.rejects(reviewAction(root, state, "other-client", request.id, "approve", {}));
  const reviewed = await inspectAction(root, state, session, request.id);
  await assert.rejects(reviewAction(root, state, session, request.id, "approve", { ...reviewed, newContent: "altered" }));
  const result = await reviewAction(root, state, session, request.id, "approve", reviewed);
  assert.equal(result.status, "succeeded");
  assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), change.content);
  await assert.rejects(reviewAction(root, state, session, request.id, "approve", reviewed));
  assert.equal((await listActions(root, state, session)).length, 1);
});
test("stale file and rejected write cannot overwrite local changes", async t => {
  const { root, state, session } = await fixture(t);
  const stale = await createAction(root, state, session, change);
  const reject = await createAction(root, state, session, change);
  const reviewed = await inspectAction(root, state, session, stale.id);
  const rejectView = await inspectAction(root, state, session, reject.id);
  assert.equal((await reviewAction(root, state, session, reject.id, "reject", rejectView)).status, "rejected");
  await writeFile(path.join(root, "note.txt"), "changed locally");
  assert.equal((await reviewAction(root, state, session, stale.id, "approve", reviewed)).status, "failed");
  assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "changed locally");
});
test("only fixed host-defined recipe runs after local review", async t => {
  const { root, state, session } = await fixture(t);
  assert.deepEqual(await recipes(root, state), [{ id: "probe", label: "Probe" }]);
  await assert.rejects(createAction(root, state, session, { kind: "run_recipe", recipe: "unlisted" }));
  const request = await createAction(root, state, session, { kind: "run_recipe", recipe: "probe", command: "/bin/sh", args: ["-c", "exit 1"] });
  assert.equal(request.status, "pending");
  const review = await inspectAction(root, state, session, request.id);
  assert.equal(review.command, process.execPath);
  assert.deepEqual(review.args, ["--version"]);
  const result = await reviewAction(root, state, session, request.id, "approve", review);
  assert.equal(result.status, "succeeded");
  assert.match(result.result.stdout, /^v\d+\./);
});
test("changed recipe, invalid export path, non-private state are refused", async t => {
  const { root, state, session } = await fixture(t);
  const request = await createAction(root, state, session, { kind: "run_recipe", recipe: "probe" });
  const review = await inspectAction(root, state, session, request.id);
  await writeFile(path.join(state, "recipes.json"), JSON.stringify({ probe: { label: "Changed", command: process.execPath, args: ["--help"] } }));
  await assert.rejects(reviewAction(root, state, session, request.id, "approve", review));
  await assert.rejects(createAction(root, state, session, { ...change, path: "../other.txt" }));
  await assert.rejects(createAction(root, root, session, change));
});
