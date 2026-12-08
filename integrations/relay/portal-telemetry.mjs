// Monitoring is metadata-only, never an authorization source.
import { createHash } from "node:crypto";
import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";

const USER = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED = new Set([
  "desktop01",
  "gemini-root-v1",
  "gemini-v1",
  "gemini-static-v2",
  "native-grouped-v1",
  "native-root-v1",
  "native-grouped-root-v1",
]);
export const portalUser = (value) =>
  typeof value === "string" && USER.test(value) && !RESERVED.has(value);
export const dedicatedPortalScope = (scope) =>
  typeof scope === "string" &&
  /^\/[a-z][a-z0-9_-]{0,31}\/[A-Za-z0-9_-]{43}$/.test(scope) &&
  portalUser(scope.split("/")[1]);
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ACCESS = ["read-only", "approval-required", "full-access"];
const GRANT = ["none", "unknown", "approval-required", "full-access"];
const iso = (value) =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
const label = (value) =>
  typeof value === "string"
    ? Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim())
        .slice(0, 100)
        .join("") || "MCP client"
    : "MCP client";
const name = (value) =>
  typeof value === "string" && /^[a-z][a-z0-9_-]{0,49}$/.test(value) ? value : "unknown";
const ref = (scope, id) =>
  createHash("sha256")
    .update(scope + "\0" + id)
    .digest("hex")
    .slice(0, 20);

// Only call on a token issued by the trusted local backend, or already
// admitted by this gateway's private token ledger. Never trust arbitrary claims.
export function portalSessionId(token, resource) {
  try {
    if (typeof token !== "string" || token.length > 16384) return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return claims.kind === "session" &&
      claims.sub === "mcp-client" &&
      claims.mcpResource === resource &&
      ID.test(claims.sid)
      ? claims.sid
      : null;
  } catch {
    return null;
  }
}
export function sanitizePortalSnapshot(input) {
  if (
    !input ||
    !Array.isArray(input.sessions) ||
    !Array.isArray(input.jobs) ||
    input.sessions.length > 256 ||
    input.jobs.length > 100
  )
    return null;
  const sessions = input.sessions
    .map((s) => ({
      id: typeof s?.id === "string" && /^[a-f0-9]{20}$/.test(s.id) ? s.id : null,
      label: label(s?.label),
      access: ACCESS.includes(s?.access) ? s.access : "unknown",
      workspaceGrant: GRANT.includes(s?.workspaceGrant) ? s.workspaceGrant : "unknown",
      expiresAt: iso(s?.expiresAt),
    }))
    .filter((s) => s.id && s.expiresAt);
  const ids = new Set(sessions.map((s) => s.id));
  const jobs = input.jobs
    .map((j) => ({
      id: typeof j?.id === "string" && ID.test(j.id) ? j.id : null,
      sessionId: typeof j?.sessionId === "string" ? j.sessionId : "",
      kind: name(j?.kind),
      phase: name(j?.phase),
      updatedAt: iso(j?.updatedAt),
    }))
    .filter((j) => j.id && j.updatedAt && ids.has(j.sessionId));
  return { sessions, jobs, truncated: input.truncated === true };
}
async function privateDirectory(folder) {
  const st = await lstat(folder);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    st.mode & 0o077 ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw Error("Unsafe monitoring directory");
}
export async function readPortalSnapshot({
  scope,
  sessionIds,
  baseDir,
  backend,
  bearer,
  loopbackPort,
  readPrivate,
}) {
  if (
    !dedicatedPortalScope(scope) ||
    typeof bearer !== "function" ||
    !baseDir ||
    typeof sessionIds !== "function"
  )
    return null;
  const ids = new Set(sessionIds());
  const port = loopbackPort(await backend());
  const token = await bearer();
  const response = await fetch("http://127.0.0.1:" + port + "/api/auth/clients", {
    headers: { authorization: "Bearer " + token },
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) return null;
  if (!response.body) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) return null;
    chunks.push(chunk);
  }
  const rows = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(rows)) return null;
  const folder = join(baseDir, "agent-hub", "harness");
  let grants = null,
    jobDir = null;
  try {
    await privateDirectory(folder);
    let c;
    try {
      c = await readPrivate(join(folder, "config.json"), 16384);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (!c) grants = [];
    else if (c.provider === "mcp-driven") {
      const all = [c, ...(Array.isArray(c.additionalGrants) ? c.additionalGrants : [])];
      grants = all
        .filter((g) => typeof g.remoteSession === "string")
        .map((g) => ({
          owner: g.remoteSession,
          mode:
            g.accessMode === "full-access" && ID.test(g.fullAccessGrant)
              ? "full-access"
              : "approval-required",
        }));
    } else grants = [];
    const candidate = join(folder, "jobs");
    await privateDirectory(candidate);
    jobDir = candidate;
  } catch {}
  const now = Date.now();
  const sessions = rows
    .filter(
      (s) => s?.subject === "mcp-client" && ids.has(s.sessionId) && Date.parse(s.expiresAt) > now,
    )
    .slice(0, 256)
    .map((s) => {
      const scopes = Array.isArray(s.permissions)
        ? s.permissions
        : Array.isArray(s.scopes)
          ? s.scopes
          : [];
      const access = ["orchestration:operate", "settings:write", "source-control:write"].every(
        (x) => scopes.includes(x),
      )
        ? "full-access"
        : scopes.includes("orchestration:operate")
          ? "approval-required"
          : "read-only";
      const g = grants?.find((x) => x.owner === s.sessionId);
      const workspaceGrant =
        grants === null
          ? "unknown"
          : !g || access === "read-only"
            ? "none"
            : g.mode === "full-access" && access !== "full-access"
              ? "unknown"
              : g.mode;
      return {
        id: ref(scope, s.sessionId),
        label: label(s.client?.label),
        access,
        workspaceGrant,
        expiresAt: s.expiresAt,
        owner: s.sessionId,
      };
    });
  const owned = new Map(sessions.map((s) => [s.owner, s.id]));
  const jobs = [];
  let truncated = false;
  if (jobDir && owned.size) {
    const files = (await readdir(jobDir)).filter(
      (f) => f.endsWith(".json") && ID.test(f.slice(0, -5)),
    );
    if (files.length > 256) truncated = true;
    for (const file of files.slice(0, 256)) {
      try {
        const job = await readPrivate(join(jobDir, file), 256 * 1024);
        if (job.id === file.slice(0, -5) && owned.has(job.owner))
          jobs.push({
            id: job.id,
            sessionId: owned.get(job.owner),
            kind: name(job.kind),
            phase: name(job.phase),
            updatedAt: iso(job.updatedAt),
          });
      } catch {}
    }
    jobs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  if (jobs.length > 100) truncated = true;
  return sanitizePortalSnapshot({
    sessions: sessions.map(({ owner, ...s }) => s),
    jobs: jobs.slice(0, 100),
    truncated,
  });
}
