// Multi-user registry backup and isolated, fail-closed recovery.
// Operator must quiesce ingress and administration before backup/cutover.
// Restoration never overwrites a state folder and never restores device grants.
import * as NodeSqlite from "node:sqlite";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";
const DB = "relay-users.sqlite",
  MANIFEST = "registry-backup.json",
  MAX = 16 * 1024 * 1024;
const owned = (stat) => !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());
async function directory(folder) {
  if (typeof folder !== "string" || !NodePath.isAbsolute(folder))
    throw Error("Use an absolute directory");
  const stat = await NodeFSP.lstat(folder);
  if (!stat.isDirectory() || !owned(stat))
    throw Error("Registry directory must be private and owned");
}
async function readPrivate(file, max = MAX) {
  const fd = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const before = await fd.stat();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      !owned(before) ||
      before.size < 1 ||
      before.size > max
    )
      throw Error("Unsafe private registry file");
    const data = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await fd.stat();
    if (
      offset !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.nlink !== 1
    )
      throw Error("Registry file changed during verification");
    return data.subarray(0, offset);
  } finally {
    await fd.close();
  }
}
const hash = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");
function inspect(db) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
  if (
    db
      .prepare("PRAGMA integrity_check")
      .all()
      .some((row) => row.integrity_check !== "ok") ||
    db.prepare("PRAGMA foreign_key_check").all().length
  )
    throw Error("Registry integrity check failed");
  const tables = db
    .prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  if (
    JSON.stringify(tables.map((r) => [r.type, r.name])) !==
    JSON.stringify([
      ["table", "devices"],
      ["table", "enrollment"],
      ["table", "users"],
    ])
  )
    throw Error("Unexpected registry schema");
  const counts = {
    users: db.prepare("SELECT count(*) AS n FROM users").get().n,
    devices: db.prepare("SELECT count(*) AS n FROM devices").get().n,
    enrollments: db.prepare("SELECT count(*) AS n FROM enrollment").get().n,
  };
  if (counts.users > 64 || counts.devices > counts.users || counts.enrollments > counts.users)
    throw Error("Registry limits exceeded");
  return counts;
}
function inspectFile(file) {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}
async function syncFile(file) {
  const fd = await NodeFSP.open(file, "r+");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
async function fresh(folder, fn) {
  if (typeof folder !== "string" || !NodePath.isAbsolute(folder))
    throw Error("Use an absolute destination");
  await NodeFSP.mkdir(folder, { mode: 0o700 });
  try {
    return await fn();
  } catch (error) {
    await NodeFSP.rm(folder, { recursive: true, force: true });
    throw error;
  }
}
async function syncDirectory(folder) {
  const fd = await NodeFSP.open(folder, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
export async function backupRegistry(source, destination) {
  await directory(source);
  const sourceFile = NodePath.join(source, DB);
  await readPrivate(sourceFile);
  return fresh(destination, async () => {
    const destFile = NodePath.join(destination, DB);
    const db = new NodeSqlite.DatabaseSync(sourceFile, { readOnly: true });
    try {
      inspect(db);
      db.prepare("VACUUM INTO ?").run(destFile);
    } finally {
      db.close();
    }
    await NodeFSP.chmod(destFile, 0o600);
    const counts = inspectFile(destFile),
      bytes = await readPrivate(destFile);
    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      bytes: bytes.length,
      sha256: hash(bytes),
      ...counts,
    };
    const manifestFile = NodePath.join(destination, MANIFEST);
    await NodeFSP.writeFile(manifestFile, JSON.stringify(manifest) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    await syncFile(destFile);
    await syncFile(manifestFile);
    await syncDirectory(destination);
    return manifest;
  });
}
async function checkedBackup(folder) {
  await directory(folder);
  const manifest = JSON.parse(
    (await readPrivate(NodePath.join(folder, MANIFEST), 8192)).toString("utf8"),
  );
  const file = NodePath.join(folder, DB),
    data = await readPrivate(file);
  if (
    manifest.version !== 1 ||
    typeof manifest.createdAt !== "string" ||
    !Number.isFinite(Date.parse(manifest.createdAt)) ||
    manifest.bytes !== data.length ||
    manifest.sha256 !== hash(data)
  )
    throw Error("Registry backup checksum or size mismatch");
  const counts = inspectFile(file);
  for (const [key, value] of Object.entries(counts))
    if (manifest[key] !== value) throw Error("Registry backup count mismatch");
  return {
    data,
    counts,
    manifest: {
      version: 1,
      createdAt: manifest.createdAt,
      bytes: data.length,
      sha256: hash(data),
      ...counts,
    },
  };
}
export async function verifyRegistryBackup(folder) {
  const { manifest } = await checkedBackup(folder);
  return manifest;
}
export async function restoreRegistryForReenrollment(backup, destination) {
  const { data } = await checkedBackup(backup);
  return fresh(destination, async () => {
    const destFile = NodePath.join(destination, DB);
    await NodeFSP.writeFile(destFile, data, { mode: 0o600, flag: "wx" });
    const db = new NodeSqlite.DatabaseSync(destFile);
    let counts;
    try {
      inspect(db);
      db.exec(
        "PRAGMA secure_delete=ON; BEGIN IMMEDIATE; DELETE FROM enrollment; DELETE FROM devices; COMMIT; VACUUM;",
      );
      counts = inspect(db);
      if (counts.devices !== 0 || counts.enrollments !== 0)
        throw Error("Recovery did not remove prior grants");
    } finally {
      db.close();
    }
    await syncFile(destFile);
    await syncDirectory(destination);
    return { ...counts, requiresReenrollment: true };
  });
}
if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const [action, source, dest, ...rest] = process.argv.slice(2);
  try {
    if (rest.length || !source) throw Error("Invalid command");
    const result =
      action === "backup" && dest
        ? await backupRegistry(source, dest)
        : action === "verify" && !dest
          ? await verifyRegistryBackup(source)
          : action === "restore-reenroll" && dest
            ? await restoreRegistryForReenrollment(source, dest)
            : null;
    if (!result) throw Error("Invalid command");
    console.log(JSON.stringify(result));
  } catch {
    console.error(
      "Registry operation refused. Check private paths, permissions, integrity and fresh destination. Usage: backup SOURCE DEST | verify BACKUP | restore-reenroll BACKUP NEW_STATE",
    );
    process.exitCode = 1;
  }
}
