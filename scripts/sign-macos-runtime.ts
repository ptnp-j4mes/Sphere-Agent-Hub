// @effect-diagnostics nodeBuiltinImport:off - Runs inside electron-builder's external signing hook.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const THIN_MACH_O_MAGICS = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe"]);
const FAT_MACH_O_FORMATS = new Map([
  ["cafebabe", { byteOrder: "BE", is64Bit: false }],
  ["bebafeca", { byteOrder: "LE", is64Bit: false }],
  ["cafebabf", { byteOrder: "BE", is64Bit: true }],
  ["bfbafeca", { byteOrder: "LE", is64Bit: true }],
]);
const MACH_O_CPU_TYPES = new Set([7, 12, 18, 0x01000007, 0x0100000c, 0x01000012]);

async function run(command: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync(command, args, { encoding: "utf8", maxBuffer: 1024 * 1024 });
    return result.stdout;
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${command} failed: ${detail}`, { cause });
  }
}

async function isMachO(filePath: string): Promise<boolean> {
  const file = await NodeFSP.open(filePath, "r");
  try {
    const header = Buffer.alloc(8 + 64 * 32);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead < 4) return false;

    const magic = header.subarray(0, 4).toString("hex");
    if (THIN_MACH_O_MAGICS.has(magic)) return true;

    const format = FAT_MACH_O_FORMATS.get(magic);
    if (!format || bytesRead < 8) return false;
    const count = format.byteOrder === "BE" ? header.readUInt32BE(4) : header.readUInt32LE(4);
    const entrySize = format.is64Bit ? 32 : 20;
    if (count < 1 || count > 64 || bytesRead < 8 + count * entrySize) return false;

    for (let index = 0; index < count; index += 1) {
      const offset = 8 + index * entrySize;
      const cpuType =
        format.byteOrder === "BE" ? header.readUInt32BE(offset) : header.readUInt32LE(offset);
      if (MACH_O_CPU_TYPES.has(cpuType)) return true;
    }
    return false;
  } finally {
    await file.close();
  }
}

async function findMachOFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
    const entryPath = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await findMachOFiles(entryPath)));
    } else if (entry.isFile() && (await isMachO(entryPath))) {
      files.push(entryPath);
    }
  }
  return files;
}

/** Sign native executables inside the Agent Hub runtime before the archive is notarized. */
export async function signMacRuntimeArchive(
  archivePath: string,
  signBinary: (filePath: string) => Promise<void>,
): Promise<number> {
  const temporaryRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodePath.dirname(archivePath), ".runtime-sign-"),
  );
  try {
    const contentsPath = NodePath.join(temporaryRoot, "contents");
    await NodeFSP.mkdir(contentsPath);
    await run("/usr/bin/tar", ["-xzf", archivePath, "-C", contentsPath]);

    const binaries = await findMachOFiles(contentsPath);
    if (binaries.length === 0) {
      throw new Error(`No Mach-O binaries found in ${archivePath}`);
    }
    for (const binary of binaries) {
      await signBinary(binary);
    }

    const replacementPath = NodePath.join(temporaryRoot, "runtime.tar.gz");
    await run("/usr/bin/tar", ["-czf", replacementPath, "-C", contentsPath, "."]);
    await NodeFSP.rename(replacementPath, archivePath);
    return binaries.length;
  } finally {
    await NodeFSP.rm(temporaryRoot, { force: true, recursive: true });
  }
}

export function macRuntimeCodesignArguments(
  identity: string,
  filePath: string,
  keychain?: string,
): string[] {
  return [
    "--force",
    "--sign",
    identity,
    "--options",
    "runtime",
    "--timestamp",
    ...(keychain ? ["--keychain", keychain] : []),
    filePath,
  ];
}
