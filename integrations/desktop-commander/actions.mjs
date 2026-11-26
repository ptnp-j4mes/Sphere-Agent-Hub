// Local approval queue for curated files and administrator-defined commands.
// Remote callers can request and inspect, but cannot approve execution.
import { randomUUID, createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, lstat, realpath, rename, unlink, readdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { resolveExport, snapshotText, MAX_BYTES } from "./guard.mjs";

const exec = promisify(execFile);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const RECIPE = /^[a-z][a-z0-9-]{0,47}$/;
const HASH = /^[a-f0-9]{64}$/;
const LIMIT = 50;
const TTL = 15 * 60_000;
const digest = value => createHash("sha256").update(value).digest("hex");
const validText = value => typeof value === "string" && !value.includes("\0") && Buffer.byteLength(value) <= MAX_BYTES;
const within = (parent, child) => parent === child || child.startsWith(parent + path.sep);

export async function checkedState(root, state) {
  const exportRoot = await resolveExport(root);
  if (!path.isAbsolute(state) || await realpath(state) !== path.resolve(state)) throw new Error("Invalid state folder");
  if (within(exportRoot, state) || within(state, exportRoot)) throw new Error("State and export must be separate");
  const info = await lstat(state);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) throw new Error("State folder must be private");
  return state;
}

async function readJson(file, max = 512 * 1024) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max || (stat.mode & 0o077)) throw new Error("Invalid private record");
    const bytes = Buffer.alloc(max + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count > max) throw new Error("Record too large");
    return JSON.parse(bytes.subarray(0, count).toString("utf8"));
  } finally { await handle.close(); }
}
async function atomicJson(file, data) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally { await unlink(tmp).catch(() => {}); }
}
function requestFile(state, id) {
  if (!UUID.test(id)) throw new Error("Invalid action ID");
  return path.join(state, id + ".json");
}
async function getRecipes(state) {
  let recipes;
  try { recipes = await readJson(path.join(state, "recipes.json"), 64 * 1024); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  if (!recipes || typeof recipes !== "object" || Array.isArray(recipes)) throw new Error("Invalid recipes");
  for (const [id, recipe] of Object.entries(recipes)) {
    if (!RECIPE.test(id) || !recipe || typeof recipe.label !== "string" ||
        recipe.label.length > 120 || typeof recipe.command !== "string" ||
        !path.isAbsolute(recipe.command) || !Array.isArray(recipe.args) ||
        recipe.args.length > 20 || !recipe.args.every(arg => typeof arg === "string" && arg.length <= 512 && !arg.includes("\0"))) throw new Error("Invalid recipe");
  }
  return recipes;
}
export async function recipes(root, state) {
  return Object.entries(await getRecipes(await checkedState(root, state))).map(([id, recipe]) => ({ id, label: recipe.label }));
}
export async function createAction(root, state, session, input) {
  state = await checkedState(root, state);
  if (!session || session.length > 256 || !input || typeof input !== "object") throw new Error("Invalid request");
  const records = (await readdir(state)).filter(name => UUID.test(name.slice(0, -5)) && name.endsWith(".json"));
  if (records.length >= LIMIT) throw new Error("Local admin must archive old actions");
  let action;
  if (input.kind === "write_text") {
    if (!validText(input.content) || typeof input.path !== "string" || !HASH.test(input.expectedSha256)) throw new Error("Invalid write request");
    const current = await snapshotText(root, input.path);
    if (digest(current) !== input.expectedSha256) throw new Error("File changed");
    action = { kind: "write_text", path: input.path, expectedSha256: input.expectedSha256, content: input.content, contentSha256: digest(input.content) };
  } else if (input.kind === "run_recipe") {
    if (!RECIPE.test(input.recipe)) throw new Error("Unknown recipe");
    const recipe = (await getRecipes(state))[input.recipe];
    if (!recipe) throw new Error("Unknown recipe");
    action = { kind: "run_recipe", recipe: input.recipe, recipeSha256: digest(JSON.stringify(recipe)) };
  } else throw new Error("Unknown action");
  const id = randomUUID();
  const record = { id, session, status: "pending", createdAt: Date.now(), action };
  await writeFile(requestFile(state, id), JSON.stringify(record), { flag: "wx", mode: 0o600 });
  return publicRecord(record);
}
function publicRecord(record) {
  return { id: record.id, status: record.status === "pending" && Date.now() - record.createdAt > TTL ? "expired" : record.status,
    kind: record.action.kind, ...(record.result ? { result: record.result } : {}) };
}
export async function actionStatus(root, state, session, id) {
  const record = await readJson(requestFile(await checkedState(root, state), id));
  if (record.session !== session) throw new Error("Not your action");
  return publicRecord(record);
}
export async function inspectAction(root, state, session, id) {
  const record = await readJson(requestFile(await checkedState(root, state), id));
  if (record.session !== session || publicRecord(record).status !== "pending") throw new Error("Action not pending");
  const action = record.action;
  if (action.kind === "write_text") {
    return { ...publicRecord(record), path: action.path, expectedSha256: action.expectedSha256, newContent: action.content };
  }
  const recipe = (await getRecipes(state))[action.recipe];
  if (!recipe || digest(JSON.stringify(recipe)) !== action.recipeSha256) throw new Error("Recipe changed");
  return { ...publicRecord(record), recipe: action.recipe, command: recipe.command, args: recipe.args, cwd: root };
}
export async function listActions(root, state, session) {
  state = await checkedState(root, state);
  const results = [];
  for (const file of (await readdir(state)).filter(f => f.endsWith(".json") && UUID.test(f.slice(0,-5))).slice(0,LIMIT)) {
    const record = await readJson(path.join(state, file));
    if (record.session === session) results.push(publicRecord(record));
  }
  return results;
}
export async function reviewAction(root, state, session, id, decision, reviewed) {
  state = await checkedState(root, state);
  const file = requestFile(state, id);
  const lock = await open(file + ".lock", "wx", 0o600);
  try {
    const record = await readJson(file);
    if (record.session !== session || publicRecord(record).status !== "pending") throw new Error("Action not pending");
    const currentReview = await inspectAction(root, state, session, id);
    if (JSON.stringify(currentReview) !== JSON.stringify(reviewed)) throw new Error("Review changed");
    if (decision === "reject") {
      await atomicJson(file, { ...record, status: "rejected" });
      return publicRecord({ ...record, status: "rejected" });
    }
    if (decision !== "approve") throw new Error("Invalid decision");
    await atomicJson(file, { ...record, status: "running" });
    let result;
    let status = "succeeded";
    try {
      const action = record.action;
      if (action.kind === "write_text") {
        if (!validText(action.content) || digest(action.content) !== action.contentSha256) throw new Error("Invalid content");
        if (digest(await snapshotText(root, action.path)) !== action.expectedSha256) throw new Error("File changed after review");
        const target = await resolveExport(root, action.path);
        const mode = (await lstat(target)).mode & 0o777;
        const temp = path.join(path.dirname(target), ".t3-write-" + randomUUID());
        try {
          await writeFile(temp, action.content, { flag: "wx", mode });
          if (digest(await snapshotText(root, action.path)) !== action.expectedSha256) throw new Error("File changed after review");
          await rename(temp, target);
        } finally { await unlink(temp).catch(() => {}); }
        result = { sha256: action.contentSha256 };
      } else {
        const recipe = (await getRecipes(state))[action.recipe];
        if (!recipe || digest(JSON.stringify(recipe)) !== action.recipeSha256) throw new Error("Recipe changed after review");
        const { stdout, stderr } = await exec(recipe.command, recipe.args, {
          cwd: await resolveExport(root), shell: false, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024,
          env: { PATH: "/usr/bin:/bin", HOME: state, LANG: "C.UTF-8" },
        });
        result = { exitCode: 0, stdout, stderr };
      }
    } catch {
      status = "failed";
      result = { error: "Approved action failed or was refused. Inspect locally." };
    }
    const finished = { ...record, status, result };
    await atomicJson(file, finished);
    return publicRecord(finished);
  } finally {
    await lock.close();
    await unlink(file + ".lock");
  }
}
export const sha256 = digest;
