import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
const version = "0.0.45-agenthub.20261207.1",
  repo = "ptnp-j4mes/Sphere-Agent-Hub";
const zip = "Sphere-Agent-Hub-" + version + "-arm64.zip",
  dmg = zip.replace(/zip$/, "dmg");
const sha512 = (bytes) => NodeCrypto.createHash("sha512").update(bytes).digest("base64");
const verifier = NodeURL.fileURLToPath(new URL("./verify-agent-hub-release.mjs", import.meta.url));
async function fixture(t) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p8-release-"));
  t.after(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  const files = [];
  for (const name of [zip, dmg]) {
    const bytes = Buffer.from("fixture " + name);
    await NodeFSP.writeFile(NodePath.join(dir, name), bytes);
    files.push({ url: name, size: bytes.length, sha512: sha512(bytes) });
  }
  const manifest = { version, files, path: zip, sha512: files[0].sha512 };
  const write = () =>
    NodeFSP.writeFile(NodePath.join(dir, "latest-mac.yml"), JSON.stringify(manifest));
  await write();
  const run = () =>
    NodeChildProcess.spawnSync(process.execPath, [verifier, dir, version, repo], {
      encoding: "utf8",
    });
  return { dir, manifest, write, run };
}
NodeTest.test("P8 valid manifest verifies exact installer and updater bytes", async (t) => {
  const f = await fixture(t);
  NodeAssert.equal(f.run().status, 0);
});
NodeTest.test(
  "P8 missing DMG is refused even when metadata mentions only a valid ZIP",
  async (t) => {
    const f = await fixture(t);
    f.manifest.files.pop();
    await f.write();
    await NodeFSP.unlink(NodePath.join(f.dir, dmg));
    NodeAssert.notEqual(f.run().status, 0);
  },
);
NodeTest.test("P8 duplicate manifest URL cannot pass as a distinct verified asset", async (t) => {
  const f = await fixture(t);
  f.manifest.files.push(f.manifest.files[0]);
  await f.write();
  NodeAssert.notEqual(f.run().status, 0);
});
NodeTest.test("P8 legacy updater path/hash cannot contradict the verified ZIP", async (t) => {
  const f = await fixture(t);
  f.manifest.path = "../outside.zip";
  f.manifest.sha512 = "bad";
  await f.write();
  NodeAssert.notEqual(f.run().status, 0);
});
NodeTest.test("P8 tampered ZIP or symlink installer fails verification", async (t) => {
  const f = await fixture(t);
  const file = NodePath.join(f.dir, zip);
  await NodeFSP.appendFile(file, "tampered");
  NodeAssert.notEqual(f.run().status, 0);
  await NodeFSP.unlink(file);
  const target = NodePath.join(f.dir, "real.zip");
  await NodeFSP.writeFile(target, "fixture " + zip);
  await NodeFSP.symlink(target, file);
  NodeAssert.notEqual(f.run().status, 0);
});
