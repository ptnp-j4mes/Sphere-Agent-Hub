/** Private, host-owned DC bridge enrollment. Not an alternate T3 credential issuer. */
import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";

export function endpoint(value) {
  if (typeof value !== "string") throw Error("Local MCP URL required");
  const u = new URL(value);
  if (
    u.protocol !== "http:" ||
    u.hostname !== "127.0.0.1" ||
    !u.port ||
    u.pathname !== "/mcp" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.href !== value
  )
    throw Error("Only the SAH loopback MCP endpoint is supported");
  return u;
}
async function folder(dir) {
  if (!path.isAbsolute(dir)) throw Error("Absolute bridge state path required");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (await fs.realpath(dir)) !== dir ||
    st.mode & 0o077 ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw Error("Unsafe bridge state directory");
}
async function read(dir, name) {
  await folder(dir);
  let fd;
  try {
    fd = await fs.open(
      path.join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = await fd.stat();
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.mode & 0o077 ||
      st.size > 65536 ||
      (process.getuid && st.uid !== process.getuid())
    )
      throw Error("Unsafe bridge record");
    return JSON.parse(await fd.readFile("utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  } finally {
    await fd?.close();
  }
}
async function write(dir, name, data) {
  await folder(dir);
  const target = path.join(dir, name),
    tmp = target + "." + randomUUID();
  try {
    await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, target);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}
export async function config(dir) {
  const c = await read(dir, "config.json");
  if (!c) return { enabled: false, generation: null, url: null };
  if (
    typeof c.enabled !== "boolean" ||
    typeof c.generation !== "string" ||
    (c.enabled && !endpoint(c.url))
  )
    throw Error("Invalid bridge configuration");
  return c;
}
export async function configure(dir, enabled, url) {
  if (typeof enabled !== "boolean") throw Error("Invalid bridge access setting");
  if (enabled) endpoint(url);
  const c = { enabled, generation: randomUUID(), url: enabled ? url : null };
  // Rotate the generation before deleting a saved token. In-flight login and
  // request admission cannot reuse a credential from the previous enrollment.
  await write(dir, "config.json", c);
  await fs.unlink(path.join(dir, "credential.json")).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  return status(dir);
}
export async function credential(dir, c = null, { allowExpired = false } = {}) {
  const active = await config(dir);
  if (!active.enabled || (c && c.generation !== active.generation)) return null;
  const saved = await read(dir, "credential.json");
  if (
    !saved ||
    saved.generation !== active.generation ||
    saved.url !== active.url ||
    typeof saved.token !== "string" ||
    !saved.token ||
    saved.token.length > 16384 ||
    !Number.isFinite(saved.expiresAt) ||
    (!allowExpired && saved.expiresAt <= Date.now())
  )
    return null;
  if ((await config(dir)).generation !== active.generation) return null;
  return saved;
}
export async function saveCredential(dir, c, token, expiresIn, renewal) {
  const active = await config(dir);
  if (!active.enabled || active.generation !== c.generation || active.url !== c.url)
    throw Error("Bridge enrollment changed; sign in again");
  if (
    typeof token !== "string" ||
    !token ||
    token.length > 16384 ||
    /[\r\n]/.test(token) ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  )
    throw Error("Invalid OAuth token response");
  if (
    renewal &&
    (typeof renewal.clientId !== "string" ||
      !renewal.clientId ||
      renewal.clientId.length > 8192 ||
      typeof renewal.refreshToken !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(renewal.refreshToken) ||
      !Number.isFinite(renewal.refreshExpiresIn) ||
      renewal.refreshExpiresIn <= 0)
  )
    throw Error("Invalid OAuth refresh credential");
  await write(dir, "credential.json", {
    generation: c.generation,
    url: c.url,
    token,
    expiresAt: Date.now() + expiresIn * 1000,
    ...(renewal
      ? {
          clientId: renewal.clientId,
          refreshToken: renewal.refreshToken,
          refreshExpiresAt: Date.now() + renewal.refreshExpiresIn * 1000,
        }
      : {}),
  });
  if ((await config(dir)).generation !== c.generation) throw Error("Bridge enrollment changed");
}
// Cross-process reservation: never send the same refresh credential twice.
// An uncertain network outcome leaves the marker; a new login replaces the
// credential and therefore uses a different marker. A confirmed new token
// is persisted before removing the old marker.
export async function withRefreshReservation(dir, saved, operation) {
  await folder(dir);
  const digest = createHash("sha256").update(saved.refreshToken).digest("hex");
  const lock = path.join(dir, "refresh-" + digest + ".lock");
  let fd;
  try {
    fd = await fs.open(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST")
      throw Error("Refresh already attempted or in progress; retry admission or sign in again", {
        cause: error,
      });
    throw error;
  }
  await fd.close();
  const result = await operation();
  await fs.unlink(lock);
  return result;
}
export async function status(dir) {
  const c = await config(dir),
    saved = await credential(dir, c);
  return { enabled: c.enabled, url: c.url, signedIn: !!saved, expiresAt: saved?.expiresAt ?? null };
}
