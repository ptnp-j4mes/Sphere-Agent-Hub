/** Explicit multi-user relay mode. Each user has one enrolled device and a
 * unique public route; real MCP OAuth remains enforced by that device. */
import { DatabaseSync } from "node:sqlite";
import { open, lstat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { privateState } from "./registry.mjs";
import {
  domain,
  digest,
  secret,
  validSecret,
  tenantScope,
  tenantRoute,
  dedicatedTenantUser,
} from "./protocol.mjs";
const USER = /^[a-z][a-z0-9_-]{0,31}$/;
function userName(value) {
  if (typeof value !== "string" || !USER.test(value))
    throw Error("Use a lowercase user ID, 1-32 characters");
  return value;
}
async function use(folder, fn) {
  await privateState(folder);
  const file = path.join(folder, "relay-users.sqlite");
  try {
    const handle = await open(file, "wx", 0o600);
    await handle.close();
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const st = await lstat(file);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    st.nlink !== 1 ||
    st.mode & 0o077 ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw Error("Unsafe relay SQLite registry");
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,created_at TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS enrollment(user_id TEXT PRIMARY KEY REFERENCES users(id),host TEXT NOT NULL,code_hash TEXT NOT NULL UNIQUE,expires INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS devices(user_id TEXT PRIMARY KEY REFERENCES users(id),id TEXT NOT NULL UNIQUE,host TEXT NOT NULL,scope TEXT NOT NULL UNIQUE,key_hash TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL) STRICT;`);
    return fn(db);
  } finally {
    db.close();
  }
}
function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export const initRegistry = (folder) => use(folder, () => true);
// Create an identity without minting an enrollment code.
export async function ensureRelayUser(folder, user) {
  user = userName(user);
  return use(folder, (db) =>
    transaction(db, () => {
      if (db.prepare("SELECT id FROM users WHERE id=?").get(user)) return;
      if (db.prepare("SELECT count(*) AS n FROM users").get().n >= 64)
        throw Error("Relay user limit reached");
      db.prepare("INSERT INTO users VALUES(?,?)").run(user, new Date().toISOString());
    }),
  );
}
export async function ownRelayDevice(folder, host, user) {
  return use(
    folder,
    (db) =>
      db
        .prepare(
          "SELECT id AS deviceId,scope,created_at AS createdAt FROM devices WHERE user_id=? AND host=?",
        )
        .get(userName(user), domain(host)) ?? null,
  );
}
export async function issueUser(folder, host, user) {
  host = domain(host);
  user = userName(user);
  return use(folder, (db) =>
    transaction(db, () => {
      if (!db.prepare("SELECT id FROM users WHERE id=?").get(user)) {
        if (db.prepare("SELECT count(*) AS n FROM users").get().n >= 64)
          throw Error("Relay user limit reached");
        db.prepare("INSERT INTO users VALUES(?,?)").run(user, new Date().toISOString());
      }
      if (db.prepare("SELECT id FROM devices WHERE user_id=?").get(user))
        throw Error("User already has an enrolled device; revoke first");
      const code = secret();
      db.prepare(
        "INSERT INTO enrollment VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET host=excluded.host,code_hash=excluded.code_hash,expires=excluded.expires",
      ).run(user, host, digest(code), Date.now() + 300000);
      return code;
    }),
  );
}
// A Central-mode relay checks the account policy before consuming a code.
export async function pendingEnrollmentOwner(folder, host, code) {
  if (!validSecret(code)) return null;
  return use(
    folder,
    (db) =>
      db
        .prepare("SELECT user_id FROM enrollment WHERE host=? AND code_hash=? AND expires>?")
        .get(domain(host), digest(code), Date.now())?.user_id ?? null,
  );
}
// Only discard the exact newly created device if its policy changed during
// enrollment. Never revoke an unrelated replacement or its pending code.
export async function discardEnrolledDevice(folder, host, id) {
  return use(folder, (db) =>
    transaction(db, () =>
      db.prepare("DELETE FROM devices WHERE host=? AND id=?").run(domain(host), id),
    ),
  );
}
export async function enrollUser(folder, host, code, routeVersion = 1) {
  host = domain(host);
  if (!validSecret(code) || ![1, 2].includes(routeVersion)) return null;
  return use(folder, (db) =>
    transaction(db, () => {
      const row = db
        .prepare("SELECT user_id FROM enrollment WHERE host=? AND code_hash=? AND expires>?")
        .get(host, digest(code), Date.now());
      if (
        !row ||
        (routeVersion === 2 && !dedicatedTenantUser(row.user_id)) ||
        db.prepare("SELECT id FROM devices WHERE user_id=?").get(row.user_id)
      )
        return null;
      const id = randomUUID(),
        key = secret(),
        scope = tenantRoute(row.user_id, secret(), routeVersion);
      db.prepare("INSERT INTO devices VALUES(?,?,?,?,?,?)").run(
        row.user_id,
        id,
        host,
        scope,
        digest(key),
        new Date().toISOString(),
      );
      db.prepare("DELETE FROM enrollment WHERE user_id=?").run(row.user_id);
      return { id, key, host, scope };
    }),
  );
}
export async function authenticateUser(folder, host, key) {
  if (!validSecret(key)) return null;
  host = domain(host);
  return use(
    folder,
    (db) =>
      db
        .prepare("SELECT id,user_id AS user,host,scope FROM devices WHERE host=? AND key_hash=?")
        .get(host, digest(key)) ?? null,
  );
}
export async function userScopeExists(folder, host, scope) {
  tenantScope(scope);
  return use(
    folder,
    (db) =>
      !!db.prepare("SELECT id FROM devices WHERE host=? AND scope=?").get(domain(host), scope),
  );
}
export async function revokeUser(folder, user) {
  user = userName(user);
  return use(folder, (db) =>
    transaction(db, () => {
      db.prepare("DELETE FROM enrollment WHERE user_id=?").run(user);
      db.prepare("DELETE FROM devices WHERE user_id=?").run(user);
    }),
  );
}
export async function listUsers(folder) {
  return use(folder, (db) =>
    db
      .prepare(
        "SELECT u.id AS user,u.created_at AS createdAt,d.id AS deviceId,d.host,d.scope FROM users u LEFT JOIN devices d ON d.user_id=u.id ORDER BY u.id",
      )
      .all(),
  );
}

// Local desktop-owned registry only. Adoption preserves the exact native URL
// and key without copying a previous relay database or its test enrollments.
export async function adoptLocalDevice(folder, host, credential) {
  host = domain(host);
  const scope = tenantScope(credential?.scope);
  const user = userName(scope.split("/").at(-2));
  if (
    credential.host !== host ||
    !validSecret(credential.key) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(credential.id)
  )
    throw Error("Invalid local enrollment");
  return use(folder, (db) =>
    transaction(db, () => {
      const current = db
        .prepare("SELECT id,host,scope,key_hash FROM devices WHERE user_id=?")
        .get(user);
      const hash = digest(credential.key);
      if (current) {
        if (
          current.id !== credential.id ||
          current.host !== host ||
          current.scope !== scope ||
          current.key_hash !== hash
        )
          throw Error("Managed enrollment conflict; revoke the old device first");
        return;
      }
      if (!db.prepare("SELECT id FROM users WHERE id=?").get(user)) {
        if (db.prepare("SELECT count(*) AS n FROM users").get().n >= 64)
          throw Error("Relay user limit reached");
        db.prepare("INSERT INTO users VALUES(?,?)").run(user, new Date().toISOString());
      }
      db.prepare("INSERT INTO devices VALUES(?,?,?,?,?,?)").run(
        user,
        credential.id,
        host,
        scope,
        hash,
        new Date().toISOString(),
      );
      db.prepare("DELETE FROM enrollment WHERE user_id=?").run(user);
    }),
  );
}
