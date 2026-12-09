/** Verify native updater metadata against exact artifact bytes before publishing. */
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const require = NodeModule.createRequire(
  NodeURL.fileURLToPath(new URL("../apps/desktop/package.json", import.meta.url)),
);
const { load } = NodeModule.createRequire(require.resolve("electron-updater"))("js-yaml");
const [directory, version, repository, feedPath] = process.argv.slice(2);
NodeAssert.ok(directory && /^\d+\.\d+\.\d+-agenthub\.\d{8}\.\d+$/.test(version ?? ""));
NodeAssert.match(repository ?? "", /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/);
async function regularFile(file) {
  const stat = await NodeFSP.lstat(file);
  NodeAssert.ok(
    stat.isFile() && stat.nlink === 1 && stat.size > 0,
    "Expected nonempty regular release asset",
  );
  return stat;
}
const manifestPath = NodePath.join(directory, "latest-mac.yml");
await regularFile(manifestPath);
const manifest = load(await NodeFSP.readFile(manifestPath, "utf8"));
NodeAssert.equal(manifest.version, version);
NodeAssert.ok(Array.isArray(manifest.files));
const zip = "Sphere-Agent-Hub-" + version + "-arm64.zip";
const dmg = "Sphere-Agent-Hub-" + version + "-arm64.dmg";
const expected = new Set([zip, dmg]);
const seen = new Map();
for (const file of manifest.files) {
  NodeAssert.ok(expected.has(file.url), "Unexpected asset in update manifest");
  NodeAssert.ok(!seen.has(file.url), "Duplicate asset in update manifest");
  const path = NodePath.join(directory, file.url);
  NodeAssert.equal((await regularFile(path)).size, file.size);
  const hash = NodeCrypto.createHash("sha512");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  NodeAssert.equal(hash.digest("base64"), file.sha512);
  seen.set(file.url, file.sha512);
}
NodeAssert.ok(seen.has(zip), "macOS updater requires a ZIP");
// A DMG may be distributed separately from the ZIP-only update metadata;
// the release still requires its exact regular file and separate signature verification.
await regularFile(NodePath.join(directory, dmg));
if (manifest.path !== undefined || manifest.sha512 !== undefined) {
  NodeAssert.ok(seen.has(manifest.path), "Unverified legacy updater path");
  NodeAssert.equal(manifest.sha512, seen.get(manifest.path), "Conflicting legacy updater hash");
}
if (feedPath) {
  const config = load(await NodeFSP.readFile(feedPath, "utf8"));
  NodeAssert.equal(config.provider, "github");
  NodeAssert.equal(config.owner + "/" + config.repo, repository);
  NodeAssert.ok(config.private === undefined || config.private === false);
  NodeAssert.equal(config.channel, "latest");
  NodeAssert.equal(config.token, undefined);
  NodeAssert.equal(config.host, undefined);
  NodeAssert.equal(config.protocol, undefined);
}
console.log("Agent Hub update metadata verified for " + version);
