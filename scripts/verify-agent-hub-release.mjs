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
const manifest = load(await NodeFSP.readFile(NodePath.join(directory, "latest-mac.yml"), "utf8"));
NodeAssert.equal(manifest.version, version);
NodeAssert.ok(Array.isArray(manifest.files));
const expected = new Set(["zip", "dmg"].map((ext) => "T3-Agent-Hub-" + version + "-arm64." + ext));
let sawZip = false;
for (const file of manifest.files) {
  NodeAssert.ok(expected.has(file.url), "Unexpected asset in update manifest");
  const path = NodePath.join(directory, file.url);
  NodeAssert.equal((await NodeFSP.stat(path)).size, file.size);
  const hash = NodeCrypto.createHash("sha512");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  NodeAssert.equal(hash.digest("base64"), file.sha512);
  if (file.url.endsWith(".zip")) sawZip = true;
}
NodeAssert.ok(sawZip, "macOS updater requires a ZIP");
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
