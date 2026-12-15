import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { configure, config, credential, endpoint, saveCredential, status } from "./state.mjs";
import { BridgeClient } from "./client.mjs";
import { login } from "./oauth.mjs";
import { createBridgePairing } from "./pairing.mjs";

const cli = NodeURL.fileURLToPath(new URL("./cli.mjs", import.meta.url));
async function fixture(t) {
  const tmp = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-dc-bridge-")),
  );
  t.after(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
  return NodePath.join(tmp, "private");
}
const runCli = (dir, ...args) =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [cli, "--state-dir", dir, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (x) => (stdout += x));
    child.stderr.on("data", (x) => (stderr += x));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
async function mock(
  t,
  { badMetadata = false, fault, refreshable = false, expiredPairing = false } = {},
) {
  const calls = [],
    pairings = [],
    revoked = [],
    tokens = new Set(["native-fixture-token"]),
    sessions = new Map();
  let origin,
    auth,
    issued = 0,
    sideEffects = 0,
    refreshToken;
  const server = NodeHttp.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const text = Buffer.concat(body).toString();
    const route = new URL(req.url, origin).pathname;
    const json = (status, data, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };
    if (route === "/api/auth/pairing-token") {
      NodeAssert.equal(req.headers.authorization, "Bearer fixture-admin");
      pairings.push(JSON.parse(text));
      return json(200, {
        id: "fixture-pairing-id",
        credential: "fixture-pairing-code",
        expiresAt: new Date(Date.now() + (expiredPairing ? -1000 : 300000)).toISOString(),
      });
    }
    if (route === "/api/auth/pairing-links/revoke") {
      NodeAssert.equal(req.headers.authorization, "Bearer fixture-admin");
      revoked.push(JSON.parse(text).id);
      return json(200, { revoked: true });
    }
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
      NodeAssert.equal(registration.client_name, "SAH Desktop Commander Bridge");
      return json(201, { client_id: "fixture-registered-client" });
    }
    if (route === "/oauth/mcp/token") {
      const form = new URLSearchParams(text);
      if (form.get("grant_type") === "refresh_token") {
        if (
          !refreshable ||
          form.get("refresh_token") !== refreshToken ||
          form.get("client_id") !== "fixture-registered-client" ||
          form.get("resource") !== origin + "/mcp"
        )
          return json(400, { error: "invalid_grant" });
        const token = "bridge-fixture-token-" + ++issued;
        tokens.add(token);
        refreshToken = NodeCrypto.randomBytes(32).toString("base64url");
        return json(200, {
          token_type: "Bearer",
          access_token: token,
          expires_in: 3600,
          refresh_token: refreshToken,
          refresh_expires_in: 86400,
        });
      }
      if (
        !auth ||
        form.get("code") !== "fixture-code" ||
        form.get("client_id") !== auth.searchParams.get("client_id") ||
        form.get("redirect_uri") !== auth.searchParams.get("redirect_uri") ||
        form.get("resource") !== origin + "/mcp" ||
        NodeCrypto.createHash("sha256").update(form.get("code_verifier")).digest("base64url") !==
          auth.searchParams.get("code_challenge")
      )
        return json(400, { error: "invalid_grant" });
      auth = null;
      const token = "bridge-fixture-token-" + ++issued;
      tokens.add(token);
      if (refreshable) refreshToken = NodeCrypto.randomBytes(32).toString("base64url");
      return json(200, {
        token_type: "Bearer",
        access_token: token,
        expires_in: 3600,
        ...(refreshable ? { refresh_token: refreshToken, refresh_expires_in: 86400 } : {}),
      });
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
        fault === "missing-session" ? {} : { "mcp-session-id": session },
      );
    }
    if (sessions.get(id) !== token) return json(403, {});
    if (m.method === "notifications/initialized") {
      if (fault === "bad-ack") return json(200, { unexpected: true });
      res.writeHead(202);
      return res.end();
    }
    if (m.method === "tools/list") {
      if (fault === "rotated-session") {
        return reply({ tools: [] }, { "mcp-session-id": "unexpected-session" });
      }
      if (fault === "wrong-media") {
        return json(
          200,
          { jsonrpc: "2.0", id: m.id, result: { tools: [] } },
          { "content-type": "text/plain" },
        );
      }
      if (fault === "bad-schema") return reply({ tools: [{ name: "broken", inputSchema: {} }] });
      if (fault === "duplicate-tools" && m.params.cursor) {
        return reply({ tools: [{ name: "t3_harness_list", inputSchema: { type: "object" } }] });
      }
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
    pairings,
    revoked,
    tokens,
    sessions,
    get sideEffects() {
      return sideEffects;
    },
    async approve(url, { badState = false } = {}) {
      auth = new URL(url);
      NodeAssert.equal(auth.searchParams.get("code_challenge_method"), "S256");
      const cb = new URL(auth.searchParams.get("redirect_uri"));
      cb.search = new URLSearchParams({
        code: "fixture-code",
        iss: origin,
        state: badState ? "wrong" : auth.searchParams.get("state"),
      });
      const r = await fetch(cb);
      NodeAssert.equal(r.status, badState ? 400 : 200);
      await r.body.cancel();
    },
  };
}
NodeTest.test(
  "bridge disabled by default; only a canonical loopback MCP endpoint may be enrolled",
  async (t) => {
    const dir = await fixture(t);
    NodeAssert.equal((await status(dir)).enabled, false);
    for (const bad of [
      "https://127.0.0.1:1234/mcp",
      "http://localhost:1234/mcp",
      "http://127.0.0.1:1234/mcp?token=x",
      "http://127.0.0.1:1234/mcp/other",
      "http://user@127.0.0.1:1234/mcp",
      "http://example.com:1234/mcp",
    ])
      NodeAssert.throws(() => endpoint(bad));
    const r = await runCli(dir, "tools", "list");
    NodeAssert.equal(r.code, 1);
    NodeAssert.match(r.stderr, /disabled or not signed in/);
  },
);
NodeTest.test(
  "OAuth state and issuer, PKCE, and private credentials; CLI returns catalog and tool results",
  async (t) => {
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
    NodeAssert.equal(publicStatus.signedIn, true);
    NodeAssert.equal(Object.hasOwn(publicStatus, "token"), false);
    NodeAssert.equal((await NodeFSP.stat(NodePath.join(dir, "credential.json"))).mode & 0o077, 0);
    NodeAssert.equal((await NodeFSP.stat(dir)).mode & 0o077, 0);
    const list = await runCli(dir, "tools", "list");
    NodeAssert.equal(list.code, 0, list.stderr);
    NodeAssert.deepEqual(
      JSON.parse(list.stdout).tools.map((t) => t.name),
      ["t3_harness_list", "t3_task_create"],
    );
    const result = await runCli(dir, "call", "t3_harness_list", "{}");
    NodeAssert.equal(result.code, 0, result.stderr);
    NodeAssert.equal(JSON.parse(JSON.parse(result.stdout).content[0].text).owner, "bridge");
    NodeAssert.equal(result.stdout.includes("bridge-fixture-token"), false);
    const grouped = await runCli(
      dir,
      "--conversation",
      "chat-123",
      "call",
      "t3_harness_list",
      "{}",
    );
    NodeAssert.equal(grouped.code, 0, grouped.stderr);
    NodeAssert.deepEqual(m.calls.findLast((c) => c.method === "tools/call").params._meta, {
      "t3/conversation": "chat-123",
    });
    const invalid = await runCli(dir, "--conversation", "bad key", "call", "t3_harness_list", "{}");
    NodeAssert.equal(invalid.code, 1);
    NodeAssert.match(invalid.stderr, /Invalid conversation key/);
    NodeAssert.equal(m.sessions.size, 0);
  },
);
NodeTest.test(
  "native and bridge use separate sessions; revoked credentials fail without retry",
  async (t) => {
    const dir = await fixture(t),
      m = await mock(t);
    await configure(dir, true, m.url);
    await login(dir, { onAuthorize: (url) => m.approve(url) });
    const saved = await credential(dir);
    const native = new BridgeClient(m.url, "native-fixture-token");
    const bridge = new BridgeClient(m.url, saved.token);
    await Promise.all([native.connect(), bridge.connect()]);
    NodeAssert.notEqual(native.session, bridge.session);
    await Promise.all([native.call("t3_harness_list", {}), bridge.call("t3_harness_list", {})]);
    m.tokens.delete(saved.token);
    await NodeAssert.rejects(bridge.call("t3_task_create", {}), /expired or revoked/);
    NodeAssert.equal(m.sideEffects, 0);
    await native.call("t3_task_create", {});
    NodeAssert.equal(m.sideEffects, 1);
    await Promise.all([native.close(), bridge.close()]);
  },
);
NodeTest.test("disable invalidates old credentials and blocks in-flight enrollment", async (t) => {
  const dir = await fixture(t),
    m = await mock(t);
  await configure(dir, true, m.url);
  const old = await config(dir);
  await NodeAssert.rejects(
    login(dir, {
      onAuthorize: async (url) => {
        await configure(dir, false);
        await m.approve(url);
      },
    }),
    /enrollment changed/,
  );
  NodeAssert.equal((await status(dir)).enabled, false);
  await configure(dir, true, m.url);
  await NodeAssert.rejects(saveCredential(dir, old, "obsolete", 3600), /enrollment changed/);
  NodeAssert.equal(await credential(dir), null);
  await login(dir, { onAuthorize: (url) => m.approve(url) });
  await configure(dir, false);
  NodeAssert.equal(await credential(dir), null);
  await NodeAssert.rejects(NodeFSP.stat(NodePath.join(dir, "credential.json")), { code: "ENOENT" });
});
NodeTest.test(
  "untrusted metadata, unsafe record modes and symlink directories fail closed",
  async (t) => {
    const dir = await fixture(t),
      m = await mock(t, { badMetadata: true });
    await configure(dir, true, m.url);
    await NodeAssert.rejects(
      login(dir, { onAuthorize: () => NodeAssert.fail("Untrusted metadata") }),
      /metadata mismatch/,
    );
    await NodeFSP.chmod(NodePath.join(dir, "config.json"), 0o644);
    await NodeAssert.rejects(status(dir), /Unsafe bridge record/);
    const link = dir + "-link";
    await NodeFSP.symlink(dir, link);
    await NodeAssert.rejects(status(link), /Unsafe bridge state directory/);
  },
);

NodeTest.test(
  "P1 bridge rejects malformed tool input schemas and duplicate names across pages",
  async (t) => {
    for (const fault of ["bad-schema", "duplicate-tools"]) {
      const m = await mock(t, { fault });
      const bridge = new BridgeClient(m.url, "native-fixture-token");
      try {
        await bridge.connect();
        await NodeAssert.rejects(bridge.list(), /Invalid MCP tool catalog/);
      } finally {
        await bridge.close();
      }
    }
  },
);

NodeTest.test(
  "P1 bridge never adopts an unsolicited session ID from a tool response",
  async (t) => {
    const m = await mock(t, { fault: "rotated-session" });
    const bridge = new BridgeClient(m.url, "native-fixture-token");
    try {
      await bridge.connect();
      const original = bridge.session;
      await NodeAssert.rejects(bridge.list(), /Unexpected MCP session/);
      NodeAssert.equal(bridge.session, original);
    } finally {
      await bridge.close();
    }
    NodeAssert.equal(m.sessions.size, 0);
  },
);

NodeTest.test("P1 bridge refuses an invalid response media type", async (t) => {
  const m = await mock(t, { fault: "wrong-media" });
  const bridge = new BridgeClient(m.url, "native-fixture-token");
  try {
    await bridge.connect();
    await NodeAssert.rejects(bridge.list(), /Invalid MCP response media type/);
  } finally {
    await bridge.close();
  }
});

NodeTest.test(
  "P1 bridge requires a stateful session and a valid initialization acknowledgement",
  async (t) => {
    for (const fault of ["missing-session", "bad-ack"]) {
      const m = await mock(t, { fault });
      const bridge = new BridgeClient(m.url, "native-fixture-token");
      try {
        await NodeAssert.rejects(
          bridge.connect(),
          fault === "missing-session"
            ? /Missing or invalid MCP session/
            : /Invalid MCP notification acknowledgement/,
        );
        NodeAssert.equal(bridge.session, null);
        if (fault === "bad-ack") NodeAssert.equal(m.sessions.size, 0);
      } finally {
        await bridge.close();
      }
    }
  },
);

NodeTest.test(
  "P2 bridge refreshes a local expired access token before dispatch, never after a refused tool",
  async (t) => {
    const dir = await fixture(t),
      m = await mock(t, { refreshable: true });
    await configure(dir, true, m.url);
    await login(dir, { onAuthorize: (url) => m.approve(url) });
    const record = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dir, "credential.json"), "utf8"),
    );
    NodeAssert.ok(record.refreshToken);
    record.expiresAt = Date.now() - 100;
    await NodeFSP.writeFile(NodePath.join(dir, "credential.json"), JSON.stringify(record), {
      mode: 0o600,
    });
    const result = await runCli(dir, "tools", "list");
    NodeAssert.equal(result.code, 0, result.stderr);
    const renewed = await credential(dir);
    NodeAssert.notEqual(renewed.token, record.token);
    NodeAssert.notEqual(renewed.refreshToken, record.refreshToken);
    m.tokens.delete(renewed.token);
    const denied = await runCli(dir, "call", "t3_task_create", "{}");
    NodeAssert.equal(denied.code, 1);
    NodeAssert.equal(m.sideEffects, 0);
    NodeAssert.equal((await credential(dir)).token, renewed.token);
  },
);

NodeTest.test(
  "desktop pairing opens only the local bridge, issues supervised code, then revokes it after real OAuth",
  async (t) => {
    const dir = await fixture(t),
      m = await mock(t);
    await configure(dir, true, m.url);
    let authorization;
    const pairing = createBridgePairing({
      dir,
      backendEndpoint: async () => m.url,
      bearer: async () => "fixture-admin",
      openAuthorization: async (url) => {
        authorization = url;
      },
    });
    await NodeAssert.rejects(pairing.start("full-access"), /Read only or Supervised/);
    NodeAssert.equal(m.pairings.length, 0);
    const approval = await pairing.start("approval-required");
    NodeAssert.equal(pairing.status().phase, "awaiting-approval");
    NodeAssert.equal(approval.code, "fixture-pairing-code");
    NodeAssert.equal(new URL(authorization).origin + "/mcp", m.url);
    NodeAssert.deepEqual(m.pairings[0].scopes, ["orchestration:read", "orchestration:operate"]);
    await NodeAssert.rejects(pairing.start("read-only"), /already pending/);
    await m.approve(authorization);
    await pairing.waitForCompletion();
    NodeAssert.equal(pairing.status().phase, "signed-in");
    NodeAssert.equal((await status(dir)).signedIn, true);
    NodeAssert.deepEqual(m.revoked, ["fixture-pairing-id"]);
    NodeAssert.equal(JSON.stringify(pairing.status()).includes(approval.code), false);
    const list = await runCli(dir, "tools", "list");
    NodeAssert.equal(list.code, 0, list.stderr);
    NodeAssert.equal(JSON.parse(list.stdout).tools.length, 2);
  },
);

NodeTest.test(
  "desktop pairing cancellation closes callback, revokes code and leaves no saved credential",
  async (t) => {
    const dir = await fixture(t),
      m = await mock(t);
    await configure(dir, true, m.url);
    let authorization;
    const pairing = createBridgePairing({
      dir,
      backendEndpoint: async () => m.url,
      bearer: async () => "fixture-admin",
      openAuthorization: async (url) => {
        authorization = url;
      },
    });
    await pairing.start("read-only");
    NodeAssert.deepEqual(m.pairings[0].scopes, ["orchestration:read"]);
    await pairing.cancel();
    NodeAssert.equal(pairing.status().phase, "cancelled");
    NodeAssert.deepEqual(m.revoked, ["fixture-pairing-id"]);
    NodeAssert.equal((await status(dir)).signedIn, false);
    await NodeAssert.rejects(fetch(new URL(authorization).searchParams.get("redirect_uri")));
  },
);

NodeTest.test(
  "desktop pairing refuses nonlocal authorization and never mints a code",
  async (t) => {
    const dir = await fixture(t),
      m = await mock(t);
    await configure(dir, true, m.url);
    let opened = false;
    const pairing = createBridgePairing({
      dir,
      backendEndpoint: async () => m.url,
      bearer: async () => "fixture-admin",
      openAuthorization: async () => {
        opened = true;
      },
      signIn: async (_dir, { onAuthorize }) =>
        onAuthorize("https://example.invalid/oauth/mcp/authorize"),
    });
    await NodeAssert.rejects(pairing.start("approval-required"), /DC sign-in failed/);
    await pairing.waitForCompletion();
    NodeAssert.equal(opened, false);
    NodeAssert.equal(m.pairings.length, 0);
    NodeAssert.equal(pairing.status().phase, "failed");
  },
);

NodeTest.test("desktop pairing revokes an expired code before returning it", async (t) => {
  const dir = await fixture(t),
    m = await mock(t, { expiredPairing: true });
  await configure(dir, true, m.url);
  const pairing = createBridgePairing({
    dir,
    backendEndpoint: async () => m.url,
    bearer: async () => "fixture-admin",
    openAuthorization: async () => {},
  });
  await NodeAssert.rejects(pairing.start("approval-required"), /DC sign-in failed/);
  await pairing.waitForCompletion();
  NodeAssert.equal(pairing.status().phase, "failed");
  NodeAssert.equal((await status(dir)).signedIn, false);
  NodeAssert.deepEqual(m.revoked, ["fixture-pairing-id"]);
});
