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
export const ROLES = ["admin", "member", "viewer"];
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
      CREATE INDEX IF NOT EXISTS activity_owner ON activity(user_id,id);`);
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
      ).run(user, role, salt, digest, Date.now());
      db.prepare("DELETE FROM web_sessions WHERE user_id=?").run(user);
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
        .run(Date.now(), user).changes;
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
        current.role !== row.role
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
  return use(folder, (db) => db.prepare(
    "SELECT updated_at FROM accounts WHERE user_id=? AND enabled=1 AND role IN ('admin','member')"
  ).get(user)?.updated_at ?? null);
}
export async function authenticatePortal(folder, token) {
  if (!TOKEN.test(token)) return null;
  return use(
    folder,
    (db) =>
      db
        .prepare(
          "SELECT s.user_id AS user,a.role,s.csrf,s.token_hash AS tokenHash,s.expires_at AS expiresAt FROM web_sessions s JOIN accounts a ON a.user_id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND a.enabled=1",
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
        .run(salt, digest, Date.now(), session.user, row.password_hash).changes;
      if (!changed) return false;
      db.prepare("DELETE FROM web_sessions WHERE user_id=?").run(session.user);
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
    webSessions: db
      .prepare("SELECT count(*) AS n FROM web_sessions WHERE user_id=? AND expires_at>?")
      .get(session.user, Date.now()).n,
    activity: db
      .prepare("SELECT at,event FROM activity WHERE user_id=? ORDER BY id DESC LIMIT 30")
      .all(session.user),
    accounts:
      session.role === "admin"
        ? db
            .prepare(
              "SELECT user_id AS user,role,enabled,updated_at AS updatedAt FROM accounts ORDER BY user_id",
            )
            .all()
        : undefined,
  }));
}
