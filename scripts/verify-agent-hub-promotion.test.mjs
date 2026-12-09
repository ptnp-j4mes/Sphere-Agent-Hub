import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
const tag = "v0.0.45-agenthub.20261207.10",
  sha = "a".repeat(40),
  name = "Sphere-Agent-Hub-" + tag.slice(1) + "-arm64";
const script = NodeURL.fileURLToPath(new URL("./verify-agent-hub-promotion.mjs", import.meta.url));
async function fixture(t) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p8-promote-"));
  t.after(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  const verified = NodePath.join(dir, "verified"),
    draft = NodePath.join(dir, "draft"),
    meta = NodePath.join(dir, "meta.json");
  await NodeFSP.mkdir(verified);
  for (const [key, value] of Object.entries({
    [name + ".zip"]: "zip fixture",
    [name + ".dmg"]: "dmg fixture",
    [name + ".zip.blockmap"]: "zip blockmap",
    [name + ".dmg.blockmap"]: "dmg blockmap",
    "latest-mac.yml": "manifest fixture",
    "RELEASE-COMMIT": sha + "\n",
    "RELEASE-RUN": "12345:2\n",
  }))
    await NodeFSP.writeFile(NodePath.join(verified, key), value);
  const sums = [];
  for (const file of (await NodeFSP.readdir(verified)).sort()) {
    const hash = NodeCrypto.createHash("sha256")
      .update(await NodeFSP.readFile(NodePath.join(verified, file)))
      .digest("hex");
    sums.push(hash + "  " + file);
  }
  await NodeFSP.writeFile(NodePath.join(verified, "SHA256SUMS"), sums.join("\n") + "\n");
  await NodeFSP.cp(verified, draft, { recursive: true });
  const data = {
    tag,
    runId: 12345,
    workflowId: 42,
    tagSha: sha,
    mainRelation: "ahead",
    approved: true,
    evidenceRef: "review #12",
    latestTag: "v0.0.45-agenthub.20261207.9",
    run: {
      id: 12345,
      workflow_id: 42,
      head_branch: tag,
      head_sha: sha,
      event: "push",
      status: "completed",
      conclusion: "success",
      run_attempt: 2,
    },
    release: { tagName: tag, isDraft: true, isPrerelease: false },
  };
  const run = async () => {
    await NodeFSP.writeFile(meta, JSON.stringify(data));
    return NodeChildProcess.spawnSync(process.execPath, [script, meta, verified, draft], {
      encoding: "utf8",
    });
  };
  return { dir, verified, draft, data, run };
}
NodeTest.test(
  "P8 promotion permits a verified draft tied to the exact successful build",
  async (t) => {
    const f = await fixture(t);
    const result = await f.run();
    NodeAssert.equal(result.status, 0, result.stderr);
  },
);
NodeTest.test(
  "P8 promotion refuses unapproved gates, missing evidence, stale tag, untrusted run or non-main source",
  async (t) => {
    const f = await fixture(t);
    const original = structuredClone(f.data);
    for (const mutate of [
      (x) => (x.approved = false),
      (x) => (x.evidenceRef = "  "),
      (x) => (x.latestTag = tag),
      (x) => (x.latestTag = "v0.0.45-agenthub.20261207.11"),
      (x) => (x.run.conclusion = "failure"),
      (x) => (x.run.workflow_id = 43),
      (x) => (x.run.head_sha = "b".repeat(40)),
      (x) => (x.mainRelation = "diverged"),
      (x) => (x.release.isDraft = false),
      (x) => (x.release.tagName = "v0.0.45-agenthub.20261207.8"),
      (x) => (x.run.event = "workflow_dispatch"),
      (x) => (x.run.run_attempt = 1),
      (x) => (x.tagSha = "b".repeat(40)),
    ]) {
      Object.assign(f.data, structuredClone(original));
      mutate(f.data);
      NodeAssert.notEqual((await f.run()).status, 0, JSON.stringify(f.data));
    }
  },
);
NodeTest.test("P8 promotion refuses modified draft bytes and unexpected assets", async (t) => {
  const f = await fixture(t);
  await NodeFSP.appendFile(NodePath.join(f.draft, name + ".zip"), "changed");
  NodeAssert.notEqual((await f.run()).status, 0);
  await NodeFSP.copyFile(
    NodePath.join(f.verified, name + ".zip"),
    NodePath.join(f.draft, name + ".zip"),
  );
  await NodeFSP.writeFile(NodePath.join(f.draft, "unexpected.txt"), "extra");
  NodeAssert.notEqual((await f.run()).status, 0);
});

NodeTest.test(
  "P8 promotion refuses an incomplete or forged checksum list even when both copies match",
  async (t) => {
    const f = await fixture(t);
    for (const dir of [f.verified, f.draft])
      await NodeFSP.writeFile(
        NodePath.join(dir, "SHA256SUMS"),
        "0".repeat(64) + "  " + name + ".zip\n",
      );
    NodeAssert.notEqual((await f.run()).status, 0);
  },
);
