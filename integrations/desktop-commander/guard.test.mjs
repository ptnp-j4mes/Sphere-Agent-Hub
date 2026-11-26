import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, link, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { snapshotText, listExport, resolveExport, MAX_BYTES } from "./guard.mjs";
import { readThroughSidecar } from "./bridge.mjs";
import { sha256 } from "./actions.mjs";
async function fixture(t) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "t3-dc-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = path.join(await import("node:fs/promises").then(fs => fs.realpath(tmp)), "export");
  await mkdir(root);
  await writeFile(path.join(root, ".t3-agent-hub-export"), "t3-agent-hub-export-v1\n");
  await writeFile(path.join(root, "hello.txt"), "T3-DC-SMOKE-OK\n");
  return root;
}
test("lists visible text files and reads bounded UTF-8", async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, ".env"), "dummy-secret");
  await writeFile(path.join(root, "credentials.json"), "{}");
  await writeFile(path.join(root, "large.txt"), "x".repeat(MAX_BYTES + 1));
  await writeFile(path.join(root, "binary.txt"), Buffer.from([0, 1]));
  assert.equal(await snapshotText(root, "hello.txt"), "T3-DC-SMOKE-OK\n");
  assert.deepEqual((await listExport(root)).entries.map(e => e.name), ["binary.txt", "hello.txt", "large.txt"]);
  for (const name of [".env", "credentials.json", "large.txt", "binary.txt", "../hello.txt", "/etc/passwd", "https://example.org", "hello.txt/.."]) {
    await assert.rejects(snapshotText(root, name));
  }
});
test("denies symlinks, hardlinks and unmarked roots", async t => {
  const root = await fixture(t);
  await symlink(path.join(root, "hello.txt"), path.join(root, "symlink.txt"));
  await link(path.join(root, "hello.txt"), path.join(root, "hardlink.txt"));
  await mkdir(path.join(root, "other"));
  await assert.rejects(snapshotText(root, "symlink.txt"));
  await assert.rejects(snapshotText(root, "hardlink.txt"));
  await assert.rejects(resolveExport(path.join(root, "other")));
});
test("real Desktop Commander MCP read, isolated home", { timeout: 20000 }, async t => {
  const root = await fixture(t);
  assert.deepEqual(await readThroughSidecar(root, "hello.txt"), { content: "T3-DC-SMOKE-OK\n", bytes: 15, sha256: sha256("T3-DC-SMOKE-OK\n") });
});
