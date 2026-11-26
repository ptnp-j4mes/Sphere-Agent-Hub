import { constants } from "node:fs";
import { lstat, realpath, open, readdir } from "node:fs/promises";
import path from "node:path";

export const MAX_BYTES = 32 * 1024;
const MARKER = ".t3-agent-hub-export";
const MARKER_TEXT = "t3-agent-hub-export-v1";
const extensions = new Set([".txt", ".md", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".html", ".sql", ".py", ".rs", ".go"]);
const blocked = /^(?:node_modules|credentials?|secrets?|tokens?|passwords?|id_rsa|id_ed25519)(?:[._-]|$)/i;
const permitted = (part) => /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,127}$/.test(part) && !blocked.test(part);
export async function resolveExport(root, relative = ".") {
  if (!path.isAbsolute(root)) throw new Error("Export root must be absolute");
  const canonical = await realpath(root);
  if (canonical !== path.resolve(root) || !(await lstat(canonical)).isDirectory()) throw new Error("Export root must be a real directory");
  const marker = path.join(canonical, MARKER);
  const markerFile = await open(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await markerFile.stat();
    if (!info.isFile() || info.size > 64 || (await markerFile.readFile("utf8")).trim() !== MARKER_TEXT) throw new Error("Missing export authorization marker");
  } finally { await markerFile.close(); }
  if (relative === ".") return canonical;
  if (typeof relative !== "string" || relative.length > 512 || relative.includes("\\") || path.isAbsolute(relative)) throw new Error("Invalid relative path");
  let current = canonical;
  for (const part of relative.split("/")) {
    if (!permitted(part)) throw new Error("Path is not allowed");
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error("Symbolic links are not allowed");
  }
  if (await realpath(current) !== current) throw new Error("Path is not canonical");
  return current;
}
export async function listExport(root, relative = ".") {
  const target = await resolveExport(root, relative);
  if (!(await lstat(target)).isDirectory()) throw new Error("Not a directory");
  const entries = (await readdir(target, { withFileTypes: true }))
    .filter((entry) => permitted(entry.name) && (entry.isDirectory() || (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase()))))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { entries: entries.slice(0, 100).map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? "directory" : "file" })), truncated: entries.length > 100 };
}
export async function snapshotText(root, relative) {
  const target = await resolveExport(root, relative);
  if (!extensions.has(path.extname(target).toLowerCase())) throw new Error("Only supported text files may be read");
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES) throw new Error("File must be regular, unlinked, and at most 32 KiB");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await file.read(buffer, count, buffer.length - count, null);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    if (count > MAX_BYTES) throw new Error("File exceeds limit");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, count));
    if (text.includes("\0")) throw new Error("Binary files are not supported");
    return text;
  } finally { await file.close(); }
}
