// Shared MCP resource. The relay authenticates its own opaque credentials and
// exchanges them for device-local OAuth credentials. Device consent remains local.
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateState } from "./registry.mjs";
import { ownRelayDevice } from "./registry-sqlite.mjs";
import { centralAccountVersion, hasPortalPermission } from "./portal-store.mjs";
import { callbackOK } from "./oauth-callbacks.mjs";
import {
  canonicalTenantScope,
  dedicatedTenantScope,
  digest,
  publicUrls,
  secret,
  validSecret,
} from "./protocol.mjs";

const AUTH = "/oauth/mcp/authorize",
  REG = "/oauth/mcp/register",
  TOKEN = "/oauth/mcp/token";
export const CENTRAL_CALLBACK = "/oauth/mcp/central-callback";
const SCOPES = ["orchestration:read", "orchestration:operate"];
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const MAX_PENDING = 128,
  MAX_CREDENTIALS = 8192;
const now = () => Date.now();
const pkce = (v) => crypto.createHash("sha256").update(v).digest("base64url");
const form = (v) => new URLSearchParams(v).toString();
const json = (res, status, data, extra = {}) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extra,
  });
  res.end(JSON.stringify(data));
};
const error = (res, status, code) => json(res, status, { error: code });
const redirect = (res, location) => {
  res.writeHead(303, { location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end();
};
function fields(raw) {
  const result = Object.create(null);
  const p = new URLSearchParams(raw);
  for (const [k, v] of p) {
    if (Object.hasOwn(result, k) || Object.keys(result).length >= 20)
      throw Error("Invalid parameters");
    result[k] = v;
  }
  return result;
}
async function read(req, type) {
  const contentType = req.headers["content-type"] ?? "";
  if (contentType.split(";")[0].trim().toLowerCase() !== type) throw Error("Invalid content type");
  let n = 0;
  const parts = [];
  for await (const c of req) {
    n += c.length;
    if (n > 32768) throw Error("Request too large");
    parts.push(c);
  }
  return Buffer.concat(parts).toString("utf8");
}
async function privateFile(file, data) {
  try {
    await fs.writeFile(file, data, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const st = await fs.lstat(file);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    st.nlink !== 1 ||
    st.mode & 0o077 ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw Error("Unsafe central MCP state");
}
function loopback(port, host, target, data, type) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: target,
        method: "POST",
        headers: { host, "content-type": type, "content-length": Buffer.byteLength(data) },
      },
      (res) => {
        let size = 0;
        const parts = [];
        res.on("data", (c) => {
          size += c.length;
          if (size > 262144) res.destroy(Error("Response too large"));
          else parts.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            if (res.statusCode !== 200 && res.statusCode !== 201)
              throw Error("Device OAuth refused");
            resolve(JSON.parse(Buffer.concat(parts).toString()));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(Error("Device OAuth timeout")));
    req.end(data);
  });
}

export async function createCentralMcp({ state, host, portalHost, port, online }) {
  await privateState(state);
  const origin = "https://" + host,
    resource = origin + "/mcp";
  const callback = origin + CENTRAL_CALLBACK;
  const challenge =
    'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"';
  const keyFile = path.join(state, "central-mcp.key");
  await privateFile(keyFile, crypto.randomBytes(32));
  const key = await fs.readFile(keyFile);
  if (key.length !== 32) throw Error("Invalid central MCP key");
  const signing = crypto.createHmac("sha256", key).update("sah-central-client-v1").digest();
  const sealing = crypto.createHmac("sha256", key).update("sah-central-credential-v1").digest();
  const file = path.join(state, "central-mcp.sqlite");
  await privateFile(file, Buffer.alloc(0));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, user TEXT NOT NULL, device TEXT NOT NULL,
      scope TEXT NOT NULL, client TEXT NOT NULL, local_client TEXT NOT NULL, account_version INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS credentials(hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('access','refresh')),
      grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE, expires INTEGER NOT NULL,
      encrypted TEXT NOT NULL, spent INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE INDEX IF NOT EXISTS central_grant_credentials ON credentials(grant_id);
    CREATE INDEX IF NOT EXISTS central_credential_expiry ON credentials(expires);`);
  const tickets = new Map(),
    pending = new Map(),
    codes = new Map();
  function clean(map) {
    for (const [id, row] of map) if (row.expires <= now()) map.delete(id);
  }
  function put(map, id, row) {
    clean(map);
    if (map.size >= MAX_PENDING) throw Error("Authorization capacity reached");
    map.set(id, row);
  }
  function take(map, id) {
    clean(map);
    const row = map.get(id);
    map.delete(id);
    return row;
  }
  const sign = (body) =>
    crypto
      .createHmac("sha256", signing)
      .update(host + "\0" + body)
      .digest("base64url");
  function clientId(name, redirects) {
    const body = Buffer.from(JSON.stringify({ name, redirects })).toString("base64url");
    return "sah1." + body + "." + sign(body);
  }
  function client(id) {
    if (typeof id !== "string" || id.length > 8192) return null;
    const [version, body, sig, extra] = id.split(".");
    if (version !== "sah1" || !body || !validSecret(sig) || extra !== undefined) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(body)))) return null;
    try {
      const c = JSON.parse(Buffer.from(body, "base64url"));
      if (!Array.isArray(c.redirects) || !c.redirects.every((r) => callbackOK(r))) return null;
      return c;
    } catch {
      return null;
    }
  }
  const seal = (value, hash, kind, grant) => {
    const iv = crypto.randomBytes(12),
      cipher = crypto.createCipheriv("aes-256-gcm", sealing, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([host, hash, kind, grant])));
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
  };
  const unseal = (row) => {
    const data = Buffer.from(row.encrypted, "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", sealing, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify([host, row.hash, row.kind, row.grant_id])));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  };
  function tx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function prune() {
    db.prepare("DELETE FROM credentials WHERE expires<=?").run(now());
    db.exec(
      "DELETE FROM grants WHERE NOT EXISTS (SELECT 1 FROM credentials c WHERE c.grant_id=grants.id)",
    );
  }
  function lookup(token, kind) {
    if (!validSecret(token)) return null;
    return (
      db
        .prepare(`SELECT c.*,g.user,g.device,g.scope,g.client,g.local_client,g.account_version,g.revoked
      FROM credentials c JOIN grants g ON g.id=c.grant_id WHERE c.hash=? AND c.kind=? AND c.expires>?`)
        .get(digest(token), kind, now()) ?? null
    );
  }
  async function current(row) {
    if (!row || (await centralAccountVersion(state, row.user)) !== row.account_version)
      return false;
    const d = await ownRelayDevice(state, host, row.user);
    return (
      !!d && d.deviceId === row.device && d.scope === row.scope && canonicalTenantScope(d.scope)
    );
  }
  function live(row) {
    return (
      !!row &&
      !row.revoked &&
      !db.prepare("SELECT revoked FROM grants WHERE id=?").get(row.grant_id)?.revoked &&
      !!db.prepare("SELECT 1 FROM grants WHERE id=?").get(row.grant_id) &&
      row.expires > now()
    );
  }
  function mint(grant, response, existing = false) {
    const { access_token, refresh_token, expires_in, refresh_expires_in } = response;
    if (
      response.token_type !== "Bearer" ||
      typeof access_token !== "string" ||
      !access_token.length ||
      access_token.length > 16384 ||
      !Number.isFinite(expires_in) ||
      expires_in < 1 ||
      (refresh_token !== undefined &&
        (!validSecret(refresh_token) ||
          !Number.isFinite(refresh_expires_in) ||
          refresh_expires_in < 1)) ||
      (existing && refresh_token === undefined)
    )
      throw Error("Invalid upstream credential");
    if (
      typeof response.scope !== "string" ||
      !response.scope.split(" ").every((s) => SCOPES.includes(s))
    )
      throw Error("Invalid upstream scope");
    return tx(() => {
      prune();
      if (existing) {
        const row = db.prepare("SELECT revoked FROM grants WHERE id=?").get(grant.id);
        if (!row || row.revoked) throw Error("Grant revoked");
      } else
        db.prepare(
          "INSERT INTO grants(id,user,device,scope,client,local_client,account_version) VALUES(?,?,?,?,?,?,?)",
        ).run(
          grant.id,
          grant.user,
          grant.device,
          grant.scope,
          grant.client,
          grant.local_client,
          grant.account_version,
        );
      if (db.prepare("SELECT count(*) AS n FROM credentials").get().n > MAX_CREDENTIALS - 2)
        throw Error("Credential capacity reached");
      const issue = (kind, value, ttl) => {
        const token = secret(),
          hash = digest(token);
        const seconds = Math.min(Math.floor(ttl), 30 * 86400);
        db.prepare(
          "INSERT INTO credentials(hash,kind,grant_id,expires,encrypted) VALUES(?,?,?,?,?)",
        ).run(hash, kind, grant.id, now() + seconds * 1000, seal(value, hash, kind, grant.id));
        return [token, seconds];
      };
      const [access, ttl] = issue("access", access_token, expires_in);
      const result = {
        access_token: access,
        token_type: "Bearer",
        expires_in: ttl,
        scope: response.scope,
      };
      if (refresh_token !== undefined) {
        const [refresh, refreshTtl] = issue("refresh", refresh_token, refresh_expires_in);
        Object.assign(result, { refresh_token: refresh, refresh_expires_in: refreshTtl });
      }
      return result;
    });
  }
  function returnToClient(res, auth, params) {
    const url = new URL(auth.redirect_uri);
    for (const [k, v] of Object.entries({ ...params, state: auth.state, iss: origin }))
      url.searchParams.set(k, v);
    redirect(res, url.href);
  }
  const deviceRequest = (scope, suffix, data, type) =>
    loopback(port(), host, scope + suffix, data, type);
  function ticket(id) {
    clean(tickets);
    return validSecret(id) ? tickets.get(id) : undefined;
  }
  async function begin(id, session) {
    const auth = take(tickets, id);
    if (!auth || !hasPortalPermission(session, "mcp:self"))
      throw Error("Authorization expired or refused");
    const account_version = await centralAccountVersion(state, session.user);
    if (account_version === null || account_version !== session.accountVersion)
      throw Error("Authorization expired or refused");
    const d = await ownRelayDevice(state, host, session.user);
    if (!d || !dedicatedTenantScope(d.scope) || !canonicalTenantScope(d.scope) || !online(d))
      throw Error("Enroll a v2 SAH device and bring it online first");
    const row = {
      ...auth,
      user: session.user,
      device: d.deviceId,
      scope: d.scope,
      account_version,
    };
    const registration = await deviceRequest(
      d.scope,
      REG,
      JSON.stringify({
        client_name: auth.name,
        redirect_uris: [callback],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
      "application/json",
    );
    if (
      !(await current(row)) ||
      typeof registration.client_id !== "string" ||
      !registration.client_id ||
      registration.client_id.length > 8192
    )
      throw Error("Device registration refused");
    const nonce = secret(),
      verifier = secret();
    put(pending, nonce, {
      ...row,
      local_client: registration.client_id,
      verifier,
      expires: now() + 300000,
    });
    const urls = publicUrls(host, d.scope);
    return (
      urls.issuer +
      AUTH +
      "?" +
      form({
        client_id: registration.client_id,
        redirect_uri: callback,
        response_type: "code",
        state: nonce,
        code_challenge: pkce(verifier),
        code_challenge_method: "S256",
        resource: urls.resource,
      })
    );
  }
  async function handle(req, res) {
    const [target, query = ""] = req.url.split(/\?(.*)/s, 2);
    const method = req.method;
    if (req.headers.dpop !== undefined || /^DPoP(?:\s|$)/i.test(req.headers.authorization ?? ""))
      return error(res, 400, "invalid_request");
    if (
      method === "GET" &&
      !query &&
      [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
      ].includes(target)
    )
      return json(res, 200, {
        resource,
        authorization_servers: [origin],
        scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "Sphere Agent Hub",
        sah_central_gateway_version: 1,
      });
    if (method === "GET" && !query && target === "/.well-known/oauth-authorization-server")
      return json(res, 200, {
        issuer: origin,
        authorization_endpoint: origin + AUTH,
        token_endpoint: origin + TOKEN,
        registration_endpoint: origin + REG,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: SCOPES,
        authorization_response_iss_parameter_supported: true,
      });
    if (method === "POST" && !query && target === REG) {
      const r = JSON.parse(await read(req, "application/json"));
      const redirects = r?.redirect_uris;
      if (
        !Array.isArray(redirects) ||
        !redirects.length ||
        redirects.length > 6 ||
        !redirects.every((v) => typeof v === "string" && v.length <= 512 && callbackOK(v))
      )
        return error(res, 400, "invalid_redirect_uri");
      if (r.token_endpoint_auth_method !== undefined && r.token_endpoint_auth_method !== "none")
        return error(res, 400, "invalid_client_metadata");
      const name =
        typeof r.client_name === "string"
          ? r.client_name
              .replace(/[\p{Cc}\p{Cf}]/gu, "")
              .trim()
              .slice(0, 100) || "MCP client"
          : "MCP client";
      return json(res, 201, {
        client_id: clientId(name, redirects),
        client_name: name,
        redirect_uris: redirects,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
    if (method === "GET" && target === AUTH) {
      const f = fields(query),
        c = client(f.client_id);
      if (
        !c ||
        !c.redirects.includes(f.redirect_uri) ||
        f.response_type !== "code" ||
        !validSecret(f.code_challenge) ||
        f.code_challenge_method !== "S256" ||
        !f.state ||
        f.state.length > 1024 ||
        f.dpop_jkt !== undefined ||
        (f.resource !== undefined && f.resource !== resource)
      )
        return error(res, 400, "invalid_request");
      const id = secret();
      put(tickets, id, {
        client: f.client_id,
        redirect_uri: f.redirect_uri,
        state: f.state,
        challenge: f.code_challenge,
        name: c.name,
        expires: now() + 300000,
      });
      return redirect(res, "https://" + portalHost + "/portal/central?ticket=" + id);
    }
    if (method === "GET" && target === CENTRAL_CALLBACK) {
      const f = fields(query);
      // State is single use and issuer must match the exact enrolled device.
      const auth = validSecret(f.state) ? take(pending, f.state) : null;
      if (!auth || f.iss !== publicUrls(host, auth.scope).issuer || !(await current(auth)))
        return error(res, 400, "invalid_request");
      if (f.error === "access_denied") return returnToClient(res, auth, { error: "access_denied" });
      if (!validSecret(f.code) || f.error !== undefined) return error(res, 400, "invalid_request");
      const code = secret();
      put(codes, code, { ...auth, upstreamCode: f.code, expires: now() + 45000 });
      return returnToClient(res, auth, { code });
    }
    if (method === "POST" && !query && target === TOKEN) {
      const f = fields(await read(req, "application/x-www-form-urlencoded"));
      if (
        !client(f.client_id) ||
        f.client_secret !== undefined ||
        f.dpop_jkt !== undefined ||
        (f.resource !== undefined && f.resource !== resource)
      )
        return error(res, 400, "invalid_grant");
      try {
        if (f.grant_type === "authorization_code") {
          const auth = validSecret(f.code) ? take(codes, f.code) : null;
          if (
            !auth ||
            auth.client !== f.client_id ||
            auth.redirect_uri !== f.redirect_uri ||
            !VERIFIER.test(f.code_verifier ?? "") ||
            pkce(f.code_verifier) !== auth.challenge ||
            !(await current(auth))
          )
            return error(res, 400, "invalid_grant");
          const upstream = await deviceRequest(
            auth.scope,
            TOKEN,
            form({
              grant_type: "authorization_code",
              code: auth.upstreamCode,
              client_id: auth.local_client,
              redirect_uri: callback,
              code_verifier: auth.verifier,
              resource: publicUrls(host, auth.scope).resource,
            }),
            "application/x-www-form-urlencoded",
          );
          if (!(await current(auth))) return error(res, 400, "invalid_grant");
          return json(res, 200, mint({ ...auth, id: secret() }, upstream));
        }
        if (f.grant_type === "refresh_token") {
          const row = lookup(f.refresh_token, "refresh");
          if (!row || row.client !== f.client_id || !live(row) || !(await current(row)))
            return error(res, 400, "invalid_grant");
          const reserved = tx(() => {
            if (!live(row)) return false;
            if (
              !db.prepare("UPDATE credentials SET spent=1 WHERE hash=? AND spent=0").run(row.hash)
                .changes
            ) {
              db.prepare("UPDATE grants SET revoked=1 WHERE id=?").run(row.grant_id);
              return false;
            }
            return true;
          });
          if (!reserved) return error(res, 400, "invalid_grant");
          const upstream = await deviceRequest(
            row.scope,
            TOKEN,
            form({
              grant_type: "refresh_token",
              refresh_token: unseal(row),
              client_id: row.local_client,
              resource: publicUrls(host, row.scope).resource,
            }),
            "application/x-www-form-urlencoded",
          );
          if (!(await current(row)) || !live(row)) return error(res, 400, "invalid_grant");
          return json(res, 200, mint({ ...row, id: row.grant_id }, upstream, true));
        }
        return error(res, 400, "unsupported_grant_type");
      } catch {
        return error(res, 400, "invalid_grant");
      }
    }
    return error(res, 404, "not_found");
  }
  async function resolve(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
    const row = lookup(header.slice(7), "access");
    if (!live(row) || row.spent || !(await current(row))) return null;
    return {
      scope: row.scope,
      path: "/mcp",
      authorization: "Bearer " + unseal(row),
      deviceId: row.device,
      grant: row,
    };
  }
  async function validRoute(routed) {
    return live(routed.grant) && (await current(routed.grant)) && live(routed.grant);
  }
  return {
    handle,
    resolve,
    validRoute,
    ticket,
    begin,
    challenge,
    unauthorized: (res) =>
      json(res, 401, { error: "invalid_token" }, { "www-authenticate": challenge }),
    close: () => db.close(),
  };
}
