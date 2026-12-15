// Account credentials are separate from MCP OAuth and device enrollment.
import { DatabaseSync } from "node:sqlite";
import { open, lstat } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, createHash, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { privateState } from "./registry.mjs";
import { ensureRelayUser } from "./registry-sqlite.mjs";
import { portalUser } from "./portal-telemetry.mjs";
export { portalUser };

const derive = promisify(scrypt);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const ROLES = Object.freeze(["admin", "member", "viewer"]);
const permissionMatrix = Object.freeze({
  admin: Object.freeze([
    "account:self",
    "device:self",
    "mcp:self",
    "users:list",
    "users:manage",
    "audit:list",
  ]),
  member: Object.freeze(["account:self", "device:self", "mcp:self"]),
  viewer: Object.freeze(["account:self"]),
});
export function portalPermissions(session) {
  if (!session || session.passwordRequired) return [];
  return Object.hasOwn(permissionMatrix, session.role) ? [...permissionMatrix[session.role]] : [];
}
export const hasPortalPermission = (session, permission) =>
  portalPermissions(session).includes(permission);
const manageableRole = (role) => role === "member" || role === "viewer";

export const portalToken = () => randomBytes(32).toString("base64url");
const hash = (v) => createHash("sha256").update(v).digest("hex");
const TTL = 8 * 60 * 60 * 1000;
const passwordValid = (p) =>
  typeof p === "string" && Buffer.byteLength(p) >= 14 && Buffer.byteLength(p) <= 256;
const kdf = (p, salt) => derive(p, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

async function use(folder, fn) {
  await privateState(folder);
  const file = join(folder, "relay-portal.sqlite");
  try {
    const fd = await open(file, "wx", 0o600);
    await fd.close();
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
    throw Error("Unsafe portal database");
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS accounts(user_id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN ('admin','member','viewer')),salt TEXT NOT NULL,password_hash TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),updated_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS web_sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES accounts(user_id) ON DELETE CASCADE,csrf TEXT NOT NULL,issued_at INTEGER NOT NULL,expires_at INTEGER NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS web_sessions_owner ON web_sessions(user_id,expires_at);
      CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL REFERENCES accounts(user_id) ON DELETE CASCADE,at INTEGER NOT NULL,event TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS activity_owner ON activity(user_id,id);
      CREATE TABLE IF NOT EXISTS password_rotation(user_id TEXT PRIMARY KEY REFERENCES accounts(user_id) ON DELETE CASCADE) STRICT;
      CREATE TABLE IF NOT EXISTS admin_activity(id INTEGER PRIMARY KEY,actor TEXT NOT NULL,target TEXT NOT NULL,at INTEGER NOT NULL,event TEXT NOT NULL) STRICT;`);
    return fn(db);
  } finally {
    db.close();
  }
}
function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function audit(db, user, event) {
  db.prepare("INSERT INTO activity(user_id,at,event) VALUES(?,?,?)").run(user, Date.now(), event);
  db.prepare(
    "DELETE FROM activity WHERE user_id=? AND id NOT IN (SELECT id FROM activity WHERE user_id=? ORDER BY id DESC LIMIT 100)",
  ).run(user, user);
}
// Account versions must change even for consecutive writes in the same ms.
const nextVersion = (row) => Math.max(Date.now(), (row?.updated_at ?? 0) + 1);
const revokeBrowserSessions = (db, user) =>
  db.prepare("DELETE FROM web_sessions WHERE user_id=?").run(user);
function currentSession(db, session) {
  return (
    db
      .prepare(`SELECT a.*, EXISTS(SELECT 1 FROM password_rotation p WHERE p.user_id=a.user_id) AS passwordRequired
    FROM web_sessions s JOIN accounts a ON a.user_id=s.user_id
    WHERE s.token_hash=? AND s.user_id=? AND s.expires_at>? AND a.enabled=1`)
      .get(session.tokenHash, session.user, Date.now()) ?? null
  );
}
export const initPortalStore = (folder) => use(folder, () => true);
export async function setPortalAccount(folder, user, role, password) {
  if (!portalUser(user) || !ROLES.includes(role) || !passwordValid(password))
    throw Error("Invalid account, role or password");
  await ensureRelayUser(folder, user);
  const salt = randomBytes(16).toString("hex");
  const digest = (await kdf(password, Buffer.from(salt, "hex"))).toString("hex");
  return use(folder, (db) =>
    transaction(db, () => {
      db.prepare(
        "INSERT INTO accounts VALUES(?,?,?,?,1,?) ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,salt=excluded.salt,password_hash=excluded.password_hash,enabled=1,updated_at=excluded.updated_at",
      ).run(
        user,
        role,
        salt,
        digest,
        nextVersion(db.prepare("SELECT updated_at FROM accounts WHERE user_id=?").get(user)),
      );
      db.prepare("DELETE FROM password_rotation WHERE user_id=?").run(user);
      revokeBrowserSessions(db, user);
      audit(db, user, "account_provisioned");
    }),
  );
}
export async function disablePortalAccount(folder, user) {
  if (!portalUser(user)) throw Error("Invalid account");
  return use(folder, (db) =>
    transaction(db, () => {
      const changed = db
        .prepare("UPDATE accounts SET enabled=0,updated_at=? WHERE user_id=?")
        .run(
          nextVersion(db.prepare("SELECT updated_at FROM accounts WHERE user_id=?").get(user)),
          user,
        ).changes;
      db.prepare("DELETE FROM web_sessions WHERE user_id=?").run(user);
      if (changed) audit(db, user, "account_disabled");
      return !!changed;
    }),
  );
}
export async function loginPortal(folder, user, password) {
  if (!portalUser(user) || !passwordValid(password)) return null;
  const row = await use(folder, (db) =>
    db.prepare("SELECT * FROM accounts WHERE user_id=?").get(user),
  );
  // Equal KDF cost for absent, disabled and valid users.
  const candidate = await kdf(
    password,
    Buffer.from(row?.salt ?? "00000000000000000000000000000000", "hex"),
  );
  const expected = Buffer.from(row?.password_hash ?? "0".repeat(64), "hex");
  if (!timingSafeEqual(candidate, expected) || !row?.enabled) return null;
  return use(folder, (db) =>
    transaction(db, () => {
      const current = db.prepare("SELECT * FROM accounts WHERE user_id=?").get(user);
      if (
        !current?.enabled ||
        current.password_hash !== row.password_hash ||
        current.role !== row.role ||
        current.updated_at !== row.updated_at
      )
        return null;
      const token = portalToken(),
        now = Date.now();
      db.prepare("DELETE FROM web_sessions WHERE expires_at<=?").run(now);
      // Bound each account to ten browser sessions.
      db.prepare(
        "DELETE FROM web_sessions WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM web_sessions WHERE user_id=? ORDER BY issued_at DESC LIMIT 9)",
      ).run(user, user);
      db.prepare("INSERT INTO web_sessions VALUES(?,?,?,?,?)").run(
        hash(token),
        user,
        portalToken(),
        now,
        now + TTL,
      );
      audit(db, user, "login");
      return token;
    }),
  );
}
export const sessionCookie = (token) =>
  "__Host-sah_portal=" +
  token +
  "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" +
  (token ? TTL / 1000 : 0);
export function cookieToken(header) {
  if (typeof header !== "string") return "";
  const values = header
    .split(";")
    .map((v) => v.trim())
    .filter((v) => v.startsWith("__Host-sah_portal="));
  return values.length === 1 && TOKEN.test(values[0].slice("__Host-sah_portal=".length))
    ? values[0].slice("__Host-sah_portal=".length)
    : "";
}
// Central OAuth grants are independent from browser sessions. Disabled accounts
// and read-only portal viewers cannot dispatch or refresh a central grant.
export async function centralAccountVersion(folder, user) {
  if (!portalUser(user)) return null;
  return use(
    folder,
    (db) =>
      db
        .prepare(
          "SELECT updated_at FROM accounts WHERE user_id=? AND enabled=1 AND role IN ('admin','member') AND NOT EXISTS(SELECT 1 FROM password_rotation p WHERE p.user_id=accounts.user_id)",
        )
        .get(user)?.updated_at ?? null,
  );
}
export async function authenticatePortal(folder, token) {
  if (!TOKEN.test(token)) return null;
  return use(
    folder,
    (db) =>
      db
        .prepare(
          "SELECT s.user_id AS user,a.role,s.csrf,s.token_hash AS tokenHash,s.expires_at AS expiresAt,a.updated_at AS accountVersion,EXISTS(SELECT 1 FROM password_rotation p WHERE p.user_id=a.user_id) AS passwordRequired FROM web_sessions s JOIN accounts a ON a.user_id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND a.enabled=1",
        )
        .get(hash(token), Date.now()) ?? null,
  );
}
export async function logoutPortal(folder, session, others = false) {
  return use(folder, (db) =>
    transaction(db, () => {
      if (others)
        db.prepare("DELETE FROM web_sessions WHERE user_id=? AND token_hash<>?").run(
          session.user,
          session.tokenHash,
        );
      else
        db.prepare("DELETE FROM web_sessions WHERE user_id=? AND token_hash=?").run(
          session.user,
          session.tokenHash,
        );
      audit(db, session.user, others ? "other_web_sessions_revoked" : "logout");
    }),
  );
}
export async function changePortalPassword(folder, session, oldPassword, newPassword) {
  if (!passwordValid(oldPassword) || !passwordValid(newPassword) || oldPassword === newPassword)
    return false;
  const row = await use(folder, (db) =>
    db.prepare("SELECT * FROM accounts WHERE user_id=? AND enabled=1").get(session.user),
  );
  if (!row) return false;
  const candidate = await kdf(oldPassword, Buffer.from(row.salt, "hex"));
  if (!timingSafeEqual(candidate, Buffer.from(row.password_hash, "hex"))) return false;
  const salt = randomBytes(16).toString("hex");
  const digest = (await kdf(newPassword, Buffer.from(salt, "hex"))).toString("hex");
  return use(folder, (db) =>
    transaction(db, () => {
      const valid = db
        .prepare("SELECT 1 FROM web_sessions WHERE token_hash=? AND user_id=? AND expires_at>?")
        .get(session.tokenHash, session.user, Date.now());
      if (!valid) return false;
      const changed = db
        .prepare(
          "UPDATE accounts SET salt=?,password_hash=?,updated_at=? WHERE user_id=? AND enabled=1 AND password_hash=?",
        )
        .run(salt, digest, nextVersion(row), session.user, row.password_hash).changes;
      if (!changed) return false;
      db.prepare("DELETE FROM web_sessions WHERE user_id=?").run(session.user);
      db.prepare("DELETE FROM password_rotation WHERE user_id=?").run(session.user);
      audit(db, session.user, "password_changed");
      return true;
    }),
  );
}
export async function recordPortalActivity(folder, user, event) {
  if (!["device_pair_requested", "device_revoked"].includes(event)) throw Error("Unknown activity");
  return use(folder, (db) => transaction(db, () => audit(db, user, event)));
}
export async function ownPortalInfo(folder, session) {
  return use(folder, (db) => ({
    user: session.user,
    role: session.role,
    permissions: portalPermissions(session),
    webSessions: db
      .prepare("SELECT count(*) AS n FROM web_sessions WHERE user_id=? AND expires_at>?")
      .get(session.user, Date.now()).n,
    activity: db
      .prepare("SELECT at,event FROM activity WHERE user_id=? ORDER BY id DESC LIMIT 30")
      .all(session.user),
    accounts: hasPortalPermission(session, "users:list")
      ? db
          .prepare(
            "SELECT user_id AS user,role,enabled,updated_at AS updatedAt,EXISTS(SELECT 1 FROM password_rotation p WHERE p.user_id=accounts.user_id) AS passwordRequired FROM accounts ORDER BY user_id",
          )
          .all()
      : undefined,
    adminActivity: hasPortalPermission(session, "audit:list")
      ? db
          .prepare("SELECT actor,target,at,event FROM admin_activity ORDER BY id DESC LIMIT 50")
          .all()
      : undefined,
  }));
}

// Browser administration is deliberately limited to non-admin accounts. The
// operator CLI remains the trust root for provisioning or changing Admins.
// A valid password and a fresh, still-authorized session are checked again
// within the same transaction as the account mutation.
export async function managePortalAccount(folder, session, action, target, role, adminPassword) {
  if (
    !hasPortalPermission(session, "users:manage") ||
    !portalUser(target) ||
    target === session.user ||
    !passwordValid(adminPassword) ||
    !["create", "role", "enable", "disable", "reset-password", "revoke-sessions"].includes(
      action,
    ) ||
    (["create", "role"].includes(action) ? !manageableRole(role) : role !== undefined)
  )
    throw Error("Account change refused");
  const actor = await use(folder, (db) => currentSession(db, session));
  if (!actor || actor.role !== "admin" || actor.passwordRequired)
    throw Error("Account change refused");
  const verified = await kdf(adminPassword, Buffer.from(actor.salt, "hex"));
  if (!timingSafeEqual(verified, Buffer.from(actor.password_hash, "hex")))
    throw Error("Account change refused");
  const temporary = ["create", "reset-password"].includes(action) ? portalToken() : null;
  const salt = temporary ? randomBytes(16).toString("hex") : null;
  const passwordHash = temporary
    ? (await kdf(temporary, Buffer.from(salt, "hex"))).toString("hex")
    : null;
  return use(folder, (db) =>
    transaction(db, () => {
      const current = currentSession(db, session);
      if (
        !current ||
        current.role !== "admin" ||
        current.passwordRequired ||
        current.password_hash !== actor.password_hash ||
        current.updated_at !== actor.updated_at
      )
        throw Error("Account change refused");
      const row = db.prepare("SELECT * FROM accounts WHERE user_id=?").get(target);
      if (action === "create") {
        if (row || db.prepare("SELECT count(*) AS n FROM accounts").get().n >= 64)
          throw Error("Account change refused");
        // Enrollment creates the corresponding registry identity when requested.
        db.prepare(
          "INSERT INTO accounts(user_id,role,salt,password_hash,enabled,updated_at) VALUES(?,?,?,?,1,?)",
        ).run(target, role, salt, passwordHash, nextVersion(row));
      } else {
        if (!row || !manageableRole(row.role)) throw Error("Account change refused");
        const version = nextVersion(row);
        if (action === "role") {
          if (row.role === role) throw Error("Account change refused");
          db.prepare("UPDATE accounts SET role=?,updated_at=? WHERE user_id=?").run(
            role,
            version,
            target,
          );
        } else if (action === "enable" || action === "disable") {
          const enabled = action === "enable" ? 1 : 0;
          if (row.enabled === enabled) throw Error("Account change refused");
          db.prepare("UPDATE accounts SET enabled=?,updated_at=? WHERE user_id=?").run(
            enabled,
            version,
            target,
          );
        } else if (action === "reset-password") {
          db.prepare("UPDATE accounts SET salt=?,password_hash=?,updated_at=? WHERE user_id=?").run(
            salt,
            passwordHash,
            version,
            target,
          );
        } else {
          db.prepare("UPDATE accounts SET updated_at=? WHERE user_id=?").run(version, target);
        }
      }
      if (temporary)
        db.prepare("INSERT OR IGNORE INTO password_rotation(user_id) VALUES(?)").run(target);
      revokeBrowserSessions(db, target);
      const event = "admin_" + action.replaceAll("-", "_");
      audit(db, target, event);
      db.prepare("INSERT INTO admin_activity(actor,target,at,event) VALUES(?,?,?,?)").run(
        session.user,
        target,
        Date.now(),
        event,
      );
      db.exec(
        "DELETE FROM admin_activity WHERE id NOT IN (SELECT id FROM admin_activity ORDER BY id DESC LIMIT 1000)",
      );
      return { temporary };
    }),
  );
}
