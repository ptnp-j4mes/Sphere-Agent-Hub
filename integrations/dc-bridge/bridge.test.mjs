import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configure, config, credential, endpoint, saveCredential, status } from "./state.mjs";
import { BridgeClient } from "./client.mjs";
import { login } from "./oauth.mjs";

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-dc-bridge-")));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  return path.join(tmp, "private");
}
const runCli = (dir, ...args) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "--state-dir", dir, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (x) => (stdout += x));
    child.stderr.on("data", (x) => (stderr += x));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
async function mock(t, { badMetadata = false } = {}) {
  const calls = [],
    tokens = new Set(["native-fixture-token"]),
    sessions = new Map();
  let origin,
    auth,
    issued = 0,
    sideEffects = 0;
  const server = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const text = Buffer.concat(body).toString();
    const route = new URL(req.url, origin).pathname;
    const json = (status, data, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };
    if (route === "/.well-known/oauth-protected-resource/mcp")
      return json(200, { resource: origin + "/mcp", authorization_servers: [origin] });
    if (route === "/.well-known/oauth-authorization-server")
      return json(200, {
        issuer: origin,
        authorization_endpoint: origin + "/oauth/mcp/authorize",
        token_endpoint: badMetadata ? "https://example.invalid/token" : origin + "/oauth/mcp/token",
        registration_endpoint: origin + "/oauth/mcp/register",
      });
    if (route === "/oauth/mcp/register") {
      const registration = JSON.parse(text);
      assert.equal(registration.client_name, "T3 Desktop Commander Bridge");
      return json(201, { client_id: "fixture-registered-client" });
    }
    if (route === "/oauth/mcp/token") {
      const form = new URLSearchParams(text);
      if (
        !auth ||
        form.get("code") !== "fixture-code" ||
        form.get("client_id") !== auth.searchParams.get("client_id") ||
        form.get("redirect_uri") !== auth.searchParams.get("redirect_uri") ||
        form.get("resource") !== origin + "/mcp" ||
        createHash("sha256").update(form.get("code_verifier")).digest("base64url") !==
          auth.searchParams.get("code_challenge")
      )
        return json(400, { error: "invalid_grant" });
      auth = null;
      const token = "bridge-fixture-token-" + ++issued;
      tokens.add(token);
      return json(200, { token_type: "Bearer", access_token: token, expires_in: 3600 });
    }
    if (route !== "/mcp") return json(404, {});
    const token = req.headers.authorization?.slice(7);
    if (!tokens.has(token)) return json(401, {});
    const id = req.headers["mcp-session-id"];
    if (req.method === "DELETE") {
      if (sessions.get(id) !== token) return json(403, {});
      sessions.delete(id);
      res.writeHead(204);
      return res.end();
    }
    const m = JSON.parse(text);
    calls.push({ method: m.method, token, session: id, params: m.params });
    const reply = (result, headers = {}) =>
      json(200, { jsonrpc: "2.0", id: m.id, result }, headers);
    if (m.method === "initialize") {
      const session = "fixture-session-" + calls.length;
      sessions.set(session, token);
      return reply(
        { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
        { "mcp-session-id": session },
      );
    }
    if (sessions.get(id) !== token) return json(403, {});
    if (m.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    if (m.method === "tools/list") {
      if (!m.params.cursor)
        return reply({
          tools: [{ name: "t3_harness_list", inputSchema: { type: "object" } }],
          nextCursor: "next",
        });
      return reply({ tools: [{ name: "t3_task_create", inputSchema: { type: "object" } }] });
    }
    if (m.method === "tools/call") {
      if (m.params.name === "t3_task_create") sideEffects++;
      const result = {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              name: m.params.name,
              owner: token === "native-fixture-token" ? "native" : "bridge",
            }),
          },
        ],
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(
        "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n\n",
      );
    }
    return json(400, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    url: origin + "/mcp",
    calls,
    tokens,
    sessions,
    get sideEffects() {
      return sideEffects;
    },
    async approve(url, { badState = false } = {}) {
      auth = new URL(url);
      assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
      const cb = new URL(auth.searchParams.get("redirect_uri"));
      cb.search = new URLSearchParams({
        code: "fixture-code",
        iss: origin,
        state: badState ? "wrong" : auth.searchParams.get("state"),
      });
      const r = await fetch(cb);
      assert.equal(r.status, badState ? 400 : 200);
      await r.body.cancel();
    },
  };
}
test("bridge disabled by default; only a canonical loopback MCP endpoint may be enrolled", async (t) => {
  const dir = await fixture(t);
  assert.equal((await status(dir)).enabled, false);
  for (const bad of [
    "https://127.0.0.1:1234/mcp",
    "http://localhost:1234/mcp",
    "http://127.0.0.1:1234/mcp?token=x",
    "http://127.0.0.1:1234/mcp/other",
    "http://user@127.0.0.1:1234/mcp",
    "http://example.com:1234/mcp",
  ])
    assert.throws(() => endpoint(bad));
  const r = await runCli(dir, "tools", "list");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /disabled or not signed in/);
});
test("OAuth state and issuer, PKCE, and private credentials; CLI returns catalog and tool results", async (t) => {
  const dir = await fixture(t),
    m = await mock(t);
  await configure(dir, true, m.url);
  await login(dir, {
    onAuthorize: async (url) => {
      await m.approve(url, { badState: true });
      await m.approve(url);
    },
  });
  const publicStatus = await status(dir);
  assert.equal(publicStatus.signedIn, true);
  assert.equal(Object.hasOwn(publicStatus, "token"), false);
  assert.equal((await fs.stat(path.join(dir, "credential.json"))).mode & 0o077, 0);
  assert.equal((await fs.stat(dir)).mode & 0o077, 0);
  const list = await runCli(dir, "tools", "list");
  assert.equal(list.code, 0, list.stderr);
  assert.deepEqual(
    JSON.parse(list.stdout).tools.map((t) => t.name),
    ["t3_harness_list", "t3_task_create"],
  );
  const result = await runCli(dir, "call", "t3_harness_list", "{}");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(JSON.parse(result.stdout).content[0].text).owner, "bridge");
  assert.equal(result.stdout.includes("bridge-fixture-token"), false);
  const grouped = await runCli(dir, "--conversation", "chat-123", "call", "t3_harness_list", "{}");
  assert.equal(grouped.code, 0, grouped.stderr);
  assert.deepEqual(m.calls.filter((c) => c.method === "tools/call").at(-1).params._meta, {
    "t3/conversation": "chat-123",
  });
  const invalid = await runCli(dir, "--conversation", "bad key", "call", "t3_harness_list", "{}");
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /Invalid conversation key/);
  assert.equal(m.sessions.size, 0);
});
test("native and bridge use separate sessions; revoked credentials fail without retry", async (t) => {
  const dir = await fixture(t),
    m = await mock(t);
  await configure(dir, true, m.url);
  await login(dir, { onAuthorize: (url) => m.approve(url) });
  const saved = await credential(dir);
  const native = new BridgeClient(m.url, "native-fixture-token");
  const bridge = new BridgeClient(m.url, saved.token);
  await Promise.all([native.connect(), bridge.connect()]);
  assert.notEqual(native.session, bridge.session);
  await Promise.all([native.call("t3_harness_list", {}), bridge.call("t3_harness_list", {})]);
  m.tokens.delete(saved.token);
  await assert.rejects(bridge.call("t3_task_create", {}), /expired or revoked/);
  assert.equal(m.sideEffects, 0);
  await native.call("t3_task_create", {});
  assert.equal(m.sideEffects, 1);
  await Promise.all([native.close(), bridge.close()]);
});
test("disable invalidates old credentials and blocks in-flight enrollment", async (t) => {
  const dir = await fixture(t),
    m = await mock(t);
  await configure(dir, true, m.url);
  const old = await config(dir);
  await assert.rejects(
    login(dir, {
      onAuthorize: async (url) => {
        await configure(dir, false);
        await m.approve(url);
      },
    }),
    /enrollment changed/,
  );
  assert.equal((await status(dir)).enabled, false);
  await configure(dir, true, m.url);
  await assert.rejects(saveCredential(dir, old, "obsolete", 3600), /enrollment changed/);
  assert.equal(await credential(dir), null);
  await login(dir, { onAuthorize: (url) => m.approve(url) });
  await configure(dir, false);
  assert.equal(await credential(dir), null);
  await assert.rejects(fs.stat(path.join(dir, "credential.json")), { code: "ENOENT" });
});
test("untrusted metadata, unsafe record modes and symlink directories fail closed", async (t) => {
  const dir = await fixture(t),
    m = await mock(t, { badMetadata: true });
  await configure(dir, true, m.url);
  await assert.rejects(
    login(dir, { onAuthorize: () => assert.fail("Untrusted metadata") }),
    /metadata mismatch/,
  );
  await fs.chmod(path.join(dir, "config.json"), 0o644);
  await assert.rejects(status(dir), /Unsafe bridge record/);
  const link = dir + "-link";
  await fs.symlink(dir, link);
  await assert.rejects(status(link), /Unsafe bridge state directory/);
});
