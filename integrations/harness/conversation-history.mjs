/** Local MCP activity and explicit conversation notes. Never stores raw tool arguments/results. */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, lstatSync, openSync, closeSync, constants } from "node:fs";
import { join, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";

const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const validId = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const bounded = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 512 &&
  !/[\x00-\x1f\x7f]/.test(value);
const boot = randomUUID();
const MAX_EVENTS = 20000;
const MAX_AGE = 30 * 86400000;
const TITLE = `COALESCE(
  (SELECT substr(e.text,1,100) FROM events e WHERE e.conversation_id=c.id AND e.kind='user' AND e.text IS NOT NULL ORDER BY e.seq LIMIT 1),
  (SELECT substr(e.text,1,100) FROM events e WHERE e.conversation_id=c.id AND e.text IS NOT NULL ORDER BY e.seq LIMIT 1),
  (SELECT e.tool FROM events e WHERE e.conversation_id=c.id AND e.tool IS NOT NULL ORDER BY e.seq LIMIT 1)
) AS title`;
export function historyOwner(environment, session) {
  if (!bounded(environment) || !bounded(session)) throw Error("Invalid history owner");
  return hash(environment, session);
}
export function historyConversation(owner, meta, clientId) {
  if (!validId(owner)) throw Error("Invalid history owner");
  const openai = meta?.["openai/session"],
    bridge = meta?.["t3/conversation"];
  const source = bounded(openai) ? "chatgpt" : bounded(bridge) ? "dc-bridge" : "mcp";
  const key =
    source === "chatgpt" ? openai : source === "dc-bridge" ? bridge : boot + ":" + String(clientId);
  return { id: hash(owner, source, key), owner, source };
}
function safe(stat, dir) {
  if (
    (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    stat.isSymbolicLink() ||
    stat.mode & 0o077 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw Error("Unsafe MCP history storage");
}
function useDb(folder, fn, readOnly = false) {
  if (!isAbsolute(folder)) throw Error("History needs a private absolute state path");
  const dir = join(folder, "conversation-history");
  const file = join(dir, "history.sqlite");
  if (readOnly) {
    try {
      safe(lstatSync(folder), true);
      safe(lstatSync(dir), true);
      safe(lstatSync(file), false);
    } catch (e) {
      if (e.code === "ENOENT") return undefined;
      throw e;
    }
  } else {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    safe(lstatSync(folder), true);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    safe(lstatSync(dir), true);
    try {
      closeSync(
        openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    safe(lstatSync(file), false);
  }
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;");
    if (!readOnly)
      db.exec(`
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE, kind TEXT NOT NULL, tool TEXT, status TEXT NOT NULL,
        text TEXT, created INTEGER NOT NULL, finished INTEGER, run_id TEXT);
      CREATE TABLE IF NOT EXISTS conversation_aliases (
        source_id TEXT PRIMARY KEY, owner TEXT NOT NULL, target_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS conversation_owner_updated ON conversations(owner, updated DESC);
      CREATE INDEX IF NOT EXISTS event_conversation_seq ON events(conversation_id, seq DESC);
    `);
    if (
      !readOnly &&
      !db
        .prepare("PRAGMA table_info(events)")
        .all()
        .some((column) => column.name === "run_id")
    )
      db.exec("ALTER TABLE events ADD COLUMN run_id TEXT");
    return fn(db);
  } finally {
    db.close();
  }
}
function touch(db, conversation, now) {
  if (
    !validId(conversation.id) ||
    !validId(conversation.owner) ||
    !["chatgpt", "dc-bridge", "mcp"].includes(conversation.source)
  )
    throw Error("Invalid conversation");
  const existing = db.prepare("SELECT owner FROM conversations WHERE id=?").get(conversation.id);
  if (existing && existing.owner !== conversation.owner) throw Error("Invalid conversation owner");
  db.prepare(
    "INSERT INTO conversations(id,owner,source,created,updated) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, archived=0 WHERE owner=excluded.owner",
  ).run(conversation.id, conversation.owner, conversation.source, now, now);
}
function recover(db, now) {
  db.prepare(
    "UPDATE events SET status='interrupted', finished=? WHERE status='running' AND (run_id IS NULL OR run_id<>?)",
  ).run(now, boot);
}
// The server is the sole recorder. Desktop handoffs never recover its live calls.
export function historyRecover(folder) {
  if (!isAbsolute(folder)) throw Error("History needs a private absolute state path");
  const file = join(folder, "conversation-history", "history.sqlite");
  try {
    safe(lstatSync(file), false);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  return useDb(folder, (db) => recover(db, Date.now()));
}
export function historyResolve(folder, identity) {
  if (!validId(identity.id) || !validId(identity.owner))
    throw Error("Invalid conversation identity");
  return (
    useDb(
      folder,
      (db) => {
        if (
          !db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_aliases'",
            )
            .get()
        )
          return identity;
        const row = db
          .prepare(`SELECT c.id,c.source FROM conversation_aliases a JOIN conversations c ON c.id=a.target_id
      WHERE a.source_id=? AND a.owner=? AND c.owner=? AND c.updated>=?`)
          .get(identity.id, identity.owner, identity.owner, Date.now() - MAX_AGE);
        return row ? { id: row.id, source: row.source, owner: identity.owner } : identity;
      },
      true,
    ) ?? identity
  );
}
export function historyBind(folder, identity, targetId) {
  if (
    !validId(identity.id) ||
    !validId(identity.owner) ||
    (targetId !== undefined && !validId(targetId))
  )
    throw Error("Invalid conversation binding");
  return useDb(folder, (db) => {
    if (targetId === undefined || targetId === identity.id) {
      db.prepare("DELETE FROM conversation_aliases WHERE source_id=? AND owner=?").run(
        identity.id,
        identity.owner,
      );
      return { id: identity.id, source: identity.source };
    }
    const target = db
      .prepare("SELECT id,source FROM conversations WHERE id=? AND owner=? AND updated>=?")
      .get(targetId, identity.owner, Date.now() - MAX_AGE);
    if (!target) throw Error("Conversation not found");
    const result = db
      .prepare(`INSERT INTO conversation_aliases(source_id,owner,target_id) VALUES(?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET target_id=excluded.target_id WHERE owner=excluded.owner`)
      .run(identity.id, identity.owner, targetId);
    if (!result.changes) throw Error("Invalid binding owner");
    db.prepare(
      "DELETE FROM conversation_aliases WHERE owner=? AND rowid NOT IN (SELECT rowid FROM conversation_aliases WHERE owner=? ORDER BY rowid DESC LIMIT 2000)",
    ).run(identity.owner, identity.owner);
    return target;
  });
}
function prune(db, now, owner) {
  db.prepare("DELETE FROM conversations WHERE updated < ?").run(now - MAX_AGE);
  db.prepare("DELETE FROM events WHERE created < ?").run(now - MAX_AGE);
  db.prepare(`DELETE FROM events WHERE conversation_id IN (SELECT id FROM conversations WHERE owner=?)
    AND seq <= COALESCE((SELECT e.seq FROM events e JOIN conversations c ON c.id=e.conversation_id
      WHERE c.owner=? ORDER BY e.seq DESC LIMIT 1 OFFSET ?),-1)`).run(owner, owner, MAX_EVENTS);
  db.exec(
    "DELETE FROM conversations WHERE NOT EXISTS (SELECT 1 FROM events WHERE conversation_id=conversations.id)",
  );
  // Aliases have no raw host metadata. Bound their count per owner as well.
  db.prepare(
    "DELETE FROM conversation_aliases WHERE owner=? AND rowid NOT IN (SELECT rowid FROM conversation_aliases WHERE owner=? ORDER BY rowid DESC LIMIT 2000)",
  ).run(owner, owner);
}
export function historyStart(folder, conversation, tool) {
  if (typeof tool !== "string" || !/^[\w.-]{1,128}$/.test(tool)) throw Error("Invalid tool name");
  return useDb(folder, (db) => {
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      recover(db, now);
      touch(db, conversation, now);
      const row = db
        .prepare(
          "INSERT INTO events(conversation_id,kind,tool,status,created,run_id) VALUES(?, 'tool', ?, 'running', ?, ?)",
        )
        .run(conversation.id, tool, now, boot);
      prune(db, now, conversation.owner);
      db.exec("COMMIT");
      return Number(row.lastInsertRowid);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
export function historyFinish(folder, conversation, seq, status) {
  if (!["completed", "failed", "interrupted"].includes(status) || !Number.isSafeInteger(seq))
    throw Error("Invalid outcome");
  return useDb(folder, (db) => {
    const now = Date.now();
    db.prepare(
      "UPDATE events SET status=?, finished=? WHERE seq=? AND conversation_id=? AND status='running' AND EXISTS (SELECT 1 FROM conversations WHERE id=? AND owner=?)",
    ).run(status, now, seq, conversation.id, conversation.id, conversation.owner);
    db.prepare("UPDATE conversations SET updated=? WHERE id=? AND owner=?").run(
      now,
      conversation.id,
      conversation.owner,
    );
  });
}
// Explicit notes are supplied for storage; refuse common credential patterns rather than persist them.
export function historyNote(folder, conversation, text, role = "note", recoverInterrupted = true) {
  if (!["note", "user", "assistant"].includes(role)) throw Error("Invalid note role");
  if (
    typeof text !== "string" ||
    !text.trim() ||
    Buffer.byteLength(text) > 4096 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ||
    /(?:(?:bearer|basic)\s+\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AKIA[A-Z0-9]{16})|(?:api[_ -]?key|password|passwd|token|secret)["\']?\s*[:=]\s*\S+)/i.test(
      text,
    )
  )
    throw Error("Use a short non-sensitive conversation note");
  return useDb(folder, (db) => {
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (recoverInterrupted) recover(db, now);
      touch(db, conversation, now);
      db.prepare(
        "INSERT INTO events(conversation_id,kind,status,text,created,finished) VALUES(?, ?, 'completed', ?, ?, ?)",
      ).run(conversation.id, role, text.trim(), now, now);
      prune(db, now, conversation.owner);
      db.exec("COMMIT");
      return { id: conversation.id };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
export function historyList(folder, owner, includeArchived = false) {
  if (owner !== undefined && !validId(owner)) throw Error("Invalid owner");
  return (
    useDb(
      folder,
      (db) =>
        db
          .prepare(`SELECT id,source,created,updated,archived,${TITLE},
      (SELECT count(*) FROM events WHERE conversation_id=c.id) AS eventCount
      FROM conversations c WHERE (? IS NULL OR owner=?) AND (? OR archived=0) AND updated>=?
      ORDER BY updated DESC LIMIT 100`)
          .all(owner ?? null, owner ?? null, Number(includeArchived), Date.now() - MAX_AGE),
      true,
    ) ?? []
  );
}
export function historyGet(folder, owner, id, before = Number.MAX_SAFE_INTEGER) {
  if (
    (owner !== undefined && !validId(owner)) ||
    !validId(id) ||
    !Number.isSafeInteger(before) ||
    before < 1
  )
    throw Error("Invalid history query");
  return (
    useDb(
      folder,
      (db) => {
        const conversation = db
          .prepare(
            `SELECT id,source,created,updated,archived,${TITLE} FROM conversations c WHERE id=? AND (? IS NULL OR owner=?) AND updated>=?`,
          )
          .get(id, owner ?? null, owner ?? null, Date.now() - MAX_AGE);
        if (!conversation) return null;
        const events = db
          .prepare(
            "SELECT seq,kind,tool,status,text,created,finished FROM events WHERE conversation_id=? AND seq<? AND created>=? ORDER BY seq DESC LIMIT 31",
          )
          .all(id, before, Date.now() - MAX_AGE);
        const more = events.length > 30;
        if (more) events.pop();
        return { conversation, events: events.reverse(), nextBefore: more ? events[0].seq : null };
      },
      true,
    ) ?? null
  );
}
export function historyArchive(folder, owner, id, archived) {
  if ((owner !== undefined && !validId(owner)) || !validId(id) || typeof archived !== "boolean")
    throw Error("Invalid archive request");
  return useDb(
    folder,
    (db) =>
      Number(
        db
          .prepare("UPDATE conversations SET archived=? WHERE id=? AND (? IS NULL OR owner=?)")
          .run(Number(archived), id, owner ?? null, owner ?? null).changes,
      ) > 0,
  );
}

export function historyExisting(folder, owner, id) {
  if (!validId(owner) || !validId(id)) throw Error("Invalid history identity");
  const source = useDb(
    folder,
    (db) =>
      db
        .prepare("SELECT source FROM conversations WHERE id=? AND owner=? AND updated>=?")
        .get(id, owner, Date.now() - MAX_AGE)?.source,
    true,
  );
  if (!source) throw Error("Conversation not found");
  return { id, owner, source };
}
export function historySearch(folder, owner, query, includeArchived = false) {
  if (
    (owner !== undefined && !validId(owner)) ||
    typeof query !== "string" ||
    !query.trim() ||
    query.length > 200
  )
    throw Error("Invalid search");
  return (
    useDb(
      folder,
      (db) =>
        db
          .prepare(`SELECT c.id,c.source,c.created,c.updated,c.archived,${TITLE},
    (SELECT count(*) FROM events WHERE conversation_id=c.id) AS eventCount
    FROM conversations c WHERE (? IS NULL OR c.owner=?) AND (? OR c.archived=0) AND c.updated>=?
    AND EXISTS (SELECT 1 FROM events e WHERE e.conversation_id=c.id AND e.created>=?
      AND instr(lower(COALESCE(e.tool,'') || ' ' || COALESCE(e.text,'')),lower(?))>0)
    ORDER BY c.updated DESC LIMIT 100`)
          .all(
            owner ?? null,
            owner ?? null,
            Number(includeArchived),
            Date.now() - MAX_AGE,
            Date.now() - MAX_AGE,
            query.trim(),
          ),
      true,
    ) ?? []
  );
}

// Local desktop only: transfer one explicitly chosen note, never tool output or credentials.
export function historyHandoffPreview(folder, sourceId, destinationId, seq) {
  if (
    !validId(sourceId) ||
    !validId(destinationId) ||
    sourceId === destinationId ||
    !Number.isSafeInteger(seq)
  )
    throw Error("Invalid handoff request");
  return (
    useDb(
      folder,
      (db) => {
        const now = Date.now() - MAX_AGE;
        const note = db
          .prepare(`SELECT e.text FROM events e JOIN conversations c ON c.id=e.conversation_id
      WHERE c.id=? AND e.seq=? AND e.kind IN ('note','user','assistant') AND e.text IS NOT NULL AND e.created>=? AND c.updated>=?`)
          .get(sourceId, seq, now, now);
        const dest = db
          .prepare(
            `SELECT c.id,c.source,${TITLE} FROM conversations c WHERE c.id=? AND c.updated>=?`,
          )
          .get(destinationId, now);
        if (!note || !dest) throw Error("Note or destination not found");
        return { text: note.text, destination: dest };
      },
      true,
    ) ?? null
  );
}
export function historyHandoff(folder, sourceId, destinationId, seq) {
  const preview = historyHandoffPreview(folder, sourceId, destinationId, seq);
  if (!preview) throw Error("History unavailable");
  // Only local IPC can call this operation. The destination owner's future
  // MCP reads still pass normal owner checks.
  const target = useDb(
    folder,
    (db) =>
      db
        .prepare("SELECT id,owner,source FROM conversations WHERE id=? AND updated>=?")
        .get(destinationId, Date.now() - MAX_AGE),
    true,
  );
  if (!target) throw Error("Destination not found");
  return historyNote(folder, target, preview.text, "note", false);
}
export function historyDelete(folder, id) {
  if (!validId(id)) throw Error("Invalid conversation id");
  return useDb(
    folder,
    (db) => Number(db.prepare("DELETE FROM conversations WHERE id=?").run(id).changes) > 0,
  );
}
