/** Fail closed before a previously verified draft becomes the public update feed.
 * GitHub metadata is obtained by the main-branch promotion workflow, never
 * supplied as free-form candidate metadata by a release author. */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
const [metaPath, verified, draft] = process.argv.slice(2);
const meta = JSON.parse(await NodeFSP.readFile(metaPath, "utf8"));
const versionPattern =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-agenthub\.(\d{8})\.(0|[1-9]\d*)$/;
const version = (tag) => {
  const match = versionPattern.exec(tag);
  NodeAssert.ok(match, "Invalid Agent Hub tag");
  return match.slice(1).map(BigInt);
};
const candidate = version(meta.tag);
NodeAssert.equal(meta.approved, true, "Production gates must be explicitly reviewed");
NodeAssert.ok(
  typeof meta.evidenceRef === "string" &&
    meta.evidenceRef.trim().length > 0 &&
    meta.evidenceRef.length <= 1024,
  "Missing release review reference",
);
NodeAssert.match(meta.tagSha, /^[a-f0-9]{40}$/);
NodeAssert.ok(
  ["ahead", "identical"].includes(meta.mainRelation),
  "Candidate must be an ancestor of main",
);
NodeAssert.ok(Number.isSafeInteger(meta.runId) && meta.runId > 0);
NodeAssert.ok(Number.isSafeInteger(meta.workflowId) && meta.workflowId > 0);
const { run, release } = meta;
NodeAssert.equal(run.id, meta.runId);
NodeAssert.equal(run.workflow_id, meta.workflowId);
NodeAssert.equal(run.head_branch, meta.tag);
NodeAssert.equal(run.head_sha, meta.tagSha);
NodeAssert.equal(run.event, "push");
NodeAssert.equal(run.status, "completed");
NodeAssert.equal(run.conclusion, "success");
NodeAssert.ok(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0);
NodeAssert.equal(release.tagName, meta.tag);
NodeAssert.equal(release.isDraft, true);
NodeAssert.equal(release.isPrerelease, false);
if (meta.latestTag !== null) {
  const latest = version(meta.latestTag);
  const different = candidate.findIndex((part, i) => part !== latest[i]);
  NodeAssert.ok(
    different >= 0 && candidate[different] > latest[different],
    "Candidate must be newer than the current update feed",
  );
}
const stem = "Sphere-Agent-Hub-" + meta.tag.slice(1) + "-arm64";
const required = [
  stem + ".zip",
  stem + ".dmg",
  stem + ".zip.blockmap",
  stem + ".dmg.blockmap",
  "latest-mac.yml",
  "RELEASE-COMMIT",
  "RELEASE-RUN",
  "SHA256SUMS",
];
const allowed = new Set(required);
const names = await NodeFSP.readdir(verified);
NodeAssert.ok(
  required.every((name) => names.includes(name)),
  "Missing required release asset",
);
NodeAssert.ok(
  names.every((name) => allowed.has(name)),
  "Unexpected verified asset",
);
NodeAssert.deepEqual(
  (await NodeFSP.readdir(draft)).sort(),
  names.toSorted(),
  "Draft asset set differs from the verified build",
);
const hash = async (file) => {
  const stat = await NodeFSP.lstat(file);
  NodeAssert.ok(
    stat.isFile() && stat.nlink === 1 && stat.size > 0,
    "Expected a nonempty regular asset",
  );
  const digest = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
};
const hashes = new Map();
for (const name of names) {
  const digest = await hash(NodePath.join(verified, name));
  NodeAssert.equal(
    digest,
    await hash(NodePath.join(draft, name)),
    "Draft asset bytes differ: " + name,
  );
  hashes.set(name, digest);
}
const listed = new Set();
for (const line of (await NodeFSP.readFile(NodePath.join(verified, "SHA256SUMS"), "utf8"))
  .trimEnd()
  .split("\n")) {
  const match = /^([a-f0-9]{64}) [ *]([^/\\]+)$/.exec(line);
  NodeAssert.ok(
    match && match[2] !== "SHA256SUMS" && hashes.has(match[2]) && !listed.has(match[2]),
    "Invalid or duplicate checksum entry",
  );
  NodeAssert.equal(match[1], hashes.get(match[2]), "Incorrect checksum");
  listed.add(match[2]);
}
NodeAssert.equal(listed.size, required.length - 1, "Incomplete checksum list");
NodeAssert.equal(
  (await NodeFSP.readFile(NodePath.join(verified, "RELEASE-COMMIT"), "utf8")).trim(),
  meta.tagSha,
);
NodeAssert.equal(
  (await NodeFSP.readFile(NodePath.join(verified, "RELEASE-RUN"), "utf8")).trim(),
  meta.runId + ":" + run.run_attempt,
);
console.info("Verified exact candidate draft, successful signing run and monotonic version");
