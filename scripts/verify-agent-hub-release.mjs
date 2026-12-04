/** Verify native updater metadata against exact artifact bytes before publishing. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(
  fileURLToPath(new URL("../apps/desktop/package.json", import.meta.url)),
);
const { load } = createRequire(require.resolve("electron-updater"))("js-yaml");
const [directory, version, repository, feedPath] = process.argv.slice(2);
assert.ok(directory && /^\d+\.\d+\.\d+-agenthub\.\d{8}\.\d+$/.test(version ?? ""));
assert.match(repository ?? "", /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/);
const manifest = load(await readFile(join(directory, "latest-mac.yml"), "utf8"));
assert.equal(manifest.version, version);
assert.ok(Array.isArray(manifest.files));
const expected = new Set(["zip", "dmg"].map((ext) => "T3-Agent-Hub-" + version + "-arm64." + ext));
let sawZip = false;
for (const file of manifest.files) {
  assert.ok(expected.has(file.url), "Unexpected asset in update manifest");
  const path = join(directory, file.url);
  assert.equal((await stat(path)).size, file.size);
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  assert.equal(hash.digest("base64"), file.sha512);
  if (file.url.endsWith(".zip")) sawZip = true;
}
assert.ok(sawZip, "macOS updater requires a ZIP");
if (feedPath) {
  const config = load(await readFile(feedPath, "utf8"));
  assert.equal(config.provider, "github");
  assert.equal(config.owner + "/" + config.repo, repository);
  assert.equal(config.private, true);
  assert.equal(config.channel, "latest");
  assert.equal(config.token, undefined);
  assert.equal(config.host, undefined);
  assert.equal(config.protocol, undefined);
}
console.log("Agent Hub update metadata verified for " + version);
