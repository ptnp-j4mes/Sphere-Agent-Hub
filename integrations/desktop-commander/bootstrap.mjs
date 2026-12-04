// Packaged entry point: run only the locally initialized runtime.
import { readFile, realpath, lstat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
const parent = path.join(os.homedir(), ".t3-agent-hub", "agent-hub");
const runtime = path.join(parent, "runtime-export-v3");
try {
  const info = await lstat(runtime);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.mode & 0o077 ||
    (await realpath(runtime)) !== runtime
  )
    throw new Error("Unsafe runtime");
  const entry = path.join(runtime, "bridge.mjs");
  if ((await realpath(entry)) !== entry || !(await lstat(entry)).isFile())
    throw new Error("Missing runtime");
  if (
    (await readFile(path.join(runtime, ".initialized"), "utf8")).trim() !== "agent-hub-runtime-v1"
  )
    throw new Error("Runtime not initialized");
  process.argv[1] = entry;
  await import(pathToFileURL(entry).href);
} catch {
  process.stderr.write("Initialize the Agent Hub runtime locally first.\n");
  process.exitCode = 1;
}
