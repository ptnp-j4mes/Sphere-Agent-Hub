// @effect-diagnostics nodeBuiltinImport:off - These tests exercise the archive with local fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";

import { macRuntimeCodesignArguments, signMacRuntimeArchive } from "./sign-macos-runtime.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

it("signs Mach-O files inside the runtime archive and keeps non-native files", async () => {
  const temporaryRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "agent-hub-runtime-test-"),
  );
  try {
    const source = NodePath.join(temporaryRoot, "source");
    const packagePath = NodePath.join(source, "node_modules", "sample");
    await NodeFSP.mkdir(packagePath, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(packagePath, "tool"), Buffer.from("feedfacf", "hex"));
    const universalBinary = Buffer.alloc(28);
    Buffer.from("cafebabe", "hex").copy(universalBinary, 0);
    universalBinary.writeUInt32BE(1, 4);
    universalBinary.writeUInt32BE(0x01000007, 8);
    await NodeFSP.writeFile(NodePath.join(packagePath, "library.dylib"), universalBinary);
    await NodeFSP.writeFile(NodePath.join(packagePath, "README.md"), "plain text");

    const archivePath = NodePath.join(temporaryRoot, "runtime.tar.gz");
    await execFileAsync("/usr/bin/tar", ["-czf", archivePath, "-C", source, "."]);

    const signedFiles: string[] = [];
    const signedCount = await signMacRuntimeArchive(archivePath, async (filePath) => {
      signedFiles.push(filePath.split(`${NodePath.sep}contents${NodePath.sep}`)[1]!);
      await NodeFSP.appendFile(filePath, "signed");
    });

    assert.equal(signedCount, 2);
    assert.deepEqual(signedFiles.sort(), [
      "node_modules/sample/library.dylib",
      "node_modules/sample/tool",
    ]);

    const extracted = NodePath.join(temporaryRoot, "extracted");
    await NodeFSP.mkdir(extracted);
    await execFileAsync("/usr/bin/tar", ["-xzf", archivePath, "-C", extracted]);
    assert.equal(
      await NodeFSP.readFile(NodePath.join(extracted, "node_modules/sample/tool"), "hex"),
      "feedfacf7369676e6564",
    );
    assert.equal(
      await NodeFSP.readFile(NodePath.join(extracted, "node_modules/sample/README.md"), "utf8"),
      "plain text",
    );
  } finally {
    await NodeFSP.rm(temporaryRoot, { force: true, recursive: true });
  }
});

it("uses hardened runtime and a secure timestamp for native runtime signatures", () => {
  assert.deepEqual(
    macRuntimeCodesignArguments(
      "Developer ID Application: Example (TEAM123)",
      "/tmp/native.node",
      "/tmp/login.keychain-db",
    ),
    [
      "--force",
      "--sign",
      "Developer ID Application: Example (TEAM123)",
      "--options",
      "runtime",
      "--timestamp",
      "--keychain",
      "/tmp/login.keychain-db",
      "/tmp/native.node",
    ],
  );
});
