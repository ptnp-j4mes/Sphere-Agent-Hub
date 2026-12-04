import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import * as NodeAssert from "node:assert/strict";
const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "commander-verify-"));
const out = NodePath.join(temp, "commander");
const existing = NodePath.join(root, "integrations/harness/commander");
try {
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      NodePath.join(root, "third_party/desktop-commander/t3-commander/build.mjs"),
      NodePath.join(root, "integrations/harness/node_modules/typescript/lib/typescript.js"),
      NodePath.join(root, "integrations/desktop-commander/node_modules/fastest-levenshtein"),
      out,
    ],
    { cwd: root, stdio: "inherit" },
  );
  const names = (await NodeFSP.readdir(out)).sort();
  NodeAssert.deepEqual(names, (await NodeFSP.readdir(existing)).sort());
  for (const name of names)
    NodeAssert.deepEqual(
      await NodeFSP.readFile(NodePath.join(out, name)),
      await NodeFSP.readFile(NodePath.join(existing, name)),
      name,
    );
  console.log("COMMANDER_SOURCE_REPRODUCIBLE");
} finally {
  await NodeFSP.rm(temp, { recursive: true, force: true });
}
