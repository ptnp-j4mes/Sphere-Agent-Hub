// @effect-diagnostics nodeBuiltinImport:off - This is electron-builder's Node signing hook.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { sign as signApplication, type SignOptions } from "@electron/osx-sign";
import { macRuntimeCodesignArguments, signMacRuntimeArchive } from "./sign-macos-runtime.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function signAgentHubRuntime(options: SignOptions): Promise<void> {
  const archivePath = NodePath.join(
    options.app,
    "Contents",
    "Resources",
    "agent-hub",
    "runtime.tar.gz",
  );
  try {
    await NodeFSP.access(archivePath);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
    throw cause;
  }

  const identity = options.identity;
  if (!identity) {
    throw new Error("Cannot sign the Agent Hub runtime without a Developer ID identity.");
  }

  await signMacRuntimeArchive(archivePath, async (filePath) => {
    await execFileAsync(
      "/usr/bin/codesign",
      macRuntimeCodesignArguments(identity, filePath, options.keychain),
      { maxBuffer: 1024 * 1024 },
    );
  });
}

/** Sign files with matching options together instead of spawning codesign for each file. */
export default async function sign(options: SignOptions): Promise<void> {
  await signAgentHubRuntime(options);
  await signApplication({ ...options, batchCodesignCalls: true });
}
