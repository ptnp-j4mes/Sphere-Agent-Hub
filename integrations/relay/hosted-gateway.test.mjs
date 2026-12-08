import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { createRelay } from "./relay.mjs";
import { createNativeController } from "./native-controller.mjs";
import { privateFolder, atomicJSON } from "./native-gateway.mjs";
import { connectDevice } from "./device.mjs";
import { issueUser, enrollUser, revokeUser } from "./registry-sqlite.mjs";
import { scopedRoute } from "./protocol.mjs";

const host = "hosted-fixture.example.com";
const origin = "https://" + host;
const callback = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture";
const names = ["t3_harness_browse", "t3_harness_list", "t3_agent_get_result", "t3_context_read"];
const rpc = (method, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const call = (port, path, method = "GET", body, token, contentType = "application/json") =>
  new Promise((resolve, reject) => {
    const data =
      body === undefined
        ? undefined
        : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = NodeHttp.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          host,
          accept: "application/json, text/event-stream",
          ...(data ? { "content-type": contentType, "content-length": data.length } : {}),
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString();
          let result;
          try {
            result = JSON.parse(raw);
          } catch {
            result = raw;
          }
          resolve({ status: res.statusCode, headers: res.headers, result });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("Test deadline")));
    req.end(data);
  });

NodeTest.test(
  "Google path-appended discovery is an exact GET-only alias, never an admin route",
  () => {
    const scope = "/user01/" + "a".repeat(43);
    NodeAssert.deepEqual(scopedRoute("GET", scope + "/.well-known/oauth-authorization-server"), {
      scope,
      path: "/.well-known/oauth-authorization-server",
    });
    for (const path of [
      scope + "/.well-known/oauth-authorization-server?x=1",
      scope + "/.well-known/oauth-authorization-server/extra",
      scope + "/.well-known/../api/auth/pairing-token",
      scope + "/oauth/mcp/decision",
    ])
      NodeAssert.equal(scopedRoute("GET", path), null);
    NodeAssert.equal(scopedRoute("POST", scope + "/.well-known/oauth-authorization-server"), null);
  },
);

NodeTest.test(
  "explicit hosted root routes select exactly one reserved device, keep native routes isolated and preserve OAuth",
  async (t) => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-hosted-"));
    const state = NodePath.join(folder, "registry");
    await privateFolder(state);
    const enroll = async (user) => enrollUser(state, host, await issueUser(state, host, user));
    const root = await enroll("gemini-root-v1"),
      native = await enroll("desktop01");
    await NodeAssert.rejects(
      createRelay({ host, state, port: 0, multiUser: true, rootScope: native.scope }),
      /dedicated hosted/,
    );
    await NodeAssert.rejects(
      createRelay({
        host,
        state,
        port: 0,
        multiUser: true,
        rootScope: "/gemini-root-v1/" + "z".repeat(43),
      }),
      /not enrolled/,
    );
    const disabled = await createRelay({ host, state, port: 0, multiUser: true, logger: () => {} });
    try {
      NodeAssert.equal((await call(disabled.port, "/mcp")).status, 404);
      NodeAssert.equal((await call(disabled.port, root.scope)).status, 404);
    } finally {
      await disabled.close();
    }
    const relay = await createRelay({
      host,
      state,
      port: 0,
      multiUser: true,
      rootScope: root.scope,
      logger: () => {},
    });
    const controllers = [],
      backends = [];
    t.after(async () => {
      for (const c of controllers) await c.close();
      await relay.close();
      for (const b of backends) {
        b.closeAllConnections();
        await new Promise((r) => b.close(r));
      }
      await NodeFSP.rm(folder, { recursive: true, force: true });
    });
    let nativeCalls = 0,
      rootCalls = 0;
    async function device(credential, rootPublic) {
      const token = rootPublic ? "fixture-root-token" : "fixture-native-token";
      const backend = NodeHttp.createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const path = new URL(req.url, origin).pathname;
        const audienceOrigin = "https://" + req.headers.host;
        if (rootPublic) NodeAssert.match(audienceOrigin, /\.t3-mcp\.invalid$/);
        else NodeAssert.equal(audienceOrigin, origin);
        let result,
          status = 200;
        if (path === "/.well-known/oauth-authorization-server") {
          result = {
            issuer: audienceOrigin,
            authorization_endpoint: audienceOrigin + "/oauth/mcp/authorize",
            token_endpoint: audienceOrigin + "/oauth/mcp/token",
            registration_endpoint: audienceOrigin + "/oauth/mcp/register",
          };
        } else if (path.startsWith("/.well-known/oauth-protected-resource")) {
          result = { resource: audienceOrigin + "/mcp", authorization_servers: [audienceOrigin] };
        } else if (path === "/oauth/mcp/token") {
          NodeAssert.equal(new URLSearchParams(raw).get("resource"), audienceOrigin + "/mcp");
          result = { access_token: token, token_type: "Bearer", expires_in: 3600 };
        } else if (path === "/mcp") {
          if (rootPublic) rootCalls++;
          else nativeCalls++;
          NodeAssert.equal(req.headers.authorization, "Bearer " + token);
          const msg = JSON.parse(raw);
          result = {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [...names, "t3_commander_start_process"].map((name) => ({
                name,
                inputSchema: { type: "object" },
                outputSchema: { type: "object" },
              })),
            },
          };
        } else {
          status = 404;
          result = { error: "not_found" };
        }
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      });
      await new Promise((r) => backend.listen(0, "127.0.0.1", r));
      backends.push(backend);
      const baseDir = NodePath.join(folder, rootPublic ? "root" : "native");
      const dir = NodePath.join(baseDir, "agent-hub", "relay");
      await privateFolder(dir);
      await atomicJSON(NodePath.join(dir, "credential.json"), credential);
      const c = await createNativeController({
        baseDir,
        rootPublic,
        backend: async () => "http://127.0.0.1:" + backend.address().port + "/",
        bearer: async () => {
          throw Error("not an admin flow");
        },
        connect: (opts) =>
          connectDevice({
            ...opts,
            relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
            allowTestLoopback: true,
          }),
      });
      controllers.push(c);
      await c.start();
      const deadline = Date.now() + 5000;
      while (c.state().phase !== "connected" && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
      NodeAssert.equal(c.state().phase, "connected");
      return c;
    }
    const r = await device(root, true),
      n = await device(native, false);
    NodeAssert.equal(r.state().mcpUrl, origin + "/mcp");
    NodeAssert.equal(n.state().mcpUrl, origin + native.scope);
    const metadata = await call(relay.port, "/.well-known/oauth-authorization-server");
    NodeAssert.equal(metadata.status, 200);
    NodeAssert.equal(metadata.result.issuer, origin);
    NodeAssert.equal(metadata.result.token_endpoint, origin + "/oauth/mcp/token");
    const resource = await call(relay.port, "/.well-known/oauth-protected-resource/mcp");
    NodeAssert.deepEqual(resource.result, {
      resource: origin + "/mcp",
      authorization_servers: [origin],
    });
    const scoped = await call(relay.port, native.scope + "/.well-known/oauth-authorization-server");
    NodeAssert.equal(scoped.status, 200);
    NodeAssert.equal(scoped.result.issuer, origin + native.scope);
    const anon = await call(relay.port, "/mcp", "POST", rpc("initialize"));
    NodeAssert.equal(anon.status, 401);
    NodeAssert.match(anon.headers["content-type"], /^application\/json/);
    NodeAssert.equal(anon.result.error, "invalid_token");
    NodeAssert.equal(
      anon.headers["www-authenticate"],
      'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"',
    );
    for (const path of [
      root.scope,
      "/.well-known/oauth-authorization-server" + root.scope,
      root.scope + "/oauth/mcp/token",
      "/api/settings",
      "/oauth/mcp/decision",
    ])
      NodeAssert.equal((await call(relay.port, path)).status, 404, path);
    const mint = (path, resource) =>
      call(
        relay.port,
        path,
        "POST",
        new URLSearchParams({
          grant_type: "authorization_code",
          redirect_uri: callback,
          code: "fixture",
          resource,
        }).toString(),
        undefined,
        "application/x-www-form-urlencoded",
      );
    NodeAssert.equal((await mint("/oauth/mcp/token", origin + native.scope)).status, 400);
    NodeAssert.equal((await mint("/oauth/mcp/token", origin + "/mcp")).status, 200);
    NodeAssert.equal(
      (await mint(native.scope + "/oauth/mcp/token", origin + native.scope)).status,
      200,
    );
    NodeAssert.equal(
      (await call(relay.port, "/mcp", "POST", rpc("tools/list"), "fixture-native-token")).status,
      401,
    );
    NodeAssert.equal(
      (await call(relay.port, native.scope, "POST", rpc("tools/list"), "fixture-root-token"))
        .status,
      401,
    );
    NodeAssert.equal(rootCalls, 0);
    NodeAssert.equal(nativeCalls, 0);
    const rootList = await call(
      relay.port,
      "/mcp",
      "POST",
      rpc("tools/list"),
      "fixture-root-token",
    );
    NodeAssert.equal(rootList.status, 200);
    NodeAssert.deepEqual(
      rootList.result.result.tools.map((x) => x.name),
      names,
    );
    NodeAssert.ok(rootList.result.result.tools.every((x) => !("outputSchema" in x)));
    const nativeList = await call(
      relay.port,
      native.scope,
      "POST",
      rpc("tools/list"),
      "fixture-native-token",
    );
    NodeAssert.equal(nativeList.result.result.tools.length, 5);
    const denied = await call(
      relay.port,
      "/mcp",
      "POST",
      rpc("tools/call", { name: "t3_commander_start_process", arguments: {} }),
      "fixture-root-token",
    );
    NodeAssert.equal(denied.result.error.code, -32602);
    NodeAssert.equal(rootCalls, 1);
    await revokeUser(state, "gemini-root-v1");
    NodeAssert.equal((await call(relay.port, "/mcp")).status, 404);
    NodeAssert.equal(
      (await call(relay.port, native.scope, "POST", rpc("tools/list"), "fixture-native-token"))
        .status,
      200,
    );
    NodeAssert.equal(nativeCalls, 2);
  },
);

NodeTest.test(
  "versioned public Gemini route reaches its enrolled gateway and publishes exact metadata",
  async (t) => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gemini-v2-route-"));
    const state = NodePath.join(folder, "registry");
    await privateFolder(state);
    const v2 = await enrollUser(state, host, await issueUser(state, host, "gemini-static-v2"));
    const relay = await createRelay({
      host,
      state,
      port: 0,
      multiUser: true,
      geminiV2Scope: v2.scope,
      logger: () => {},
    });
    const backend = NodeHttp.createServer((req, res) => {
      const issuer = "https://" + req.headers.host;
      const data =
        req.url === "/.well-known/oauth-authorization-server"
          ? {
              issuer,
              authorization_endpoint: issuer + "/oauth/mcp/authorize",
              registration_endpoint: issuer + "/oauth/mcp/register",
              token_endpoint: issuer + "/oauth/mcp/token",
            }
          : { resource: issuer + "/mcp", authorization_servers: [issuer] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    });
    let controller;
    t.after(async () => {
      await controller?.close();
      await relay.close();
      backend.closeAllConnections();
      if (backend.listening) await new Promise((r) => backend.close(r));
      await NodeFSP.rm(folder, { recursive: true, force: true });
    });
    await new Promise((r) => backend.listen(0, "127.0.0.1", r));
    const dir = NodePath.join(folder, "agent-hub", "relay-gemini-v2");
    await privateFolder(dir);
    await atomicJSON(NodePath.join(dir, "credential.json"), v2);
    controller = await createNativeController({
      baseDir: folder,
      credentialFolder: dir,
      backend: async () => "http://127.0.0.1:" + backend.address().port + "/",
      bearer: async () => {
        throw Error("Fixture must never request a local admin credential");
      },
      connect: (opts) =>
        connectDevice({
          ...opts,
          relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
          allowTestLoopback: true,
        }),
    });
    await controller.start();
    const deadline = Date.now() + 5000;
    while (controller.state().phase !== "connected" && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 25));
    NodeAssert.equal(controller.state().phase, "connected");
    NodeAssert.equal(controller.state().mcpUrl, origin + "/mcp/v2");
    const canonical = await call(relay.port, "/.well-known/oauth-authorization-server/mcp/v2");
    const alias = await call(relay.port, "/mcp/v2/.well-known/oauth-authorization-server");
    NodeAssert.equal(canonical.status, 200);
    NodeAssert.equal(alias.status, 200);
    NodeAssert.deepEqual(alias.result, canonical.result);
    NodeAssert.equal(canonical.result.issuer, origin + "/mcp/v2");
    NodeAssert.equal(canonical.result.token_endpoint, origin + "/mcp/v2/oauth/mcp/token");
    const resource = await call(relay.port, "/.well-known/oauth-protected-resource/mcp/v2");
    NodeAssert.equal(resource.status, 200);
    NodeAssert.deepEqual(resource.result, {
      resource: origin + "/mcp/v2",
      authorization_servers: [origin + "/mcp/v2"],
    });
    const anon = await call(relay.port, "/mcp/v2", "POST", rpc("initialize"));
    NodeAssert.equal(anon.status, 401);
    NodeAssert.equal(anon.result.error, "invalid_token");
    NodeAssert.equal(
      anon.headers["www-authenticate"],
      'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp/v2"',
    );
    for (const path of [v2.scope, "/mcp", "/mcp/v2/oauth/mcp/decision", "/mcp/v2/api/settings"])
      NodeAssert.equal((await call(relay.port, path)).status, 404, path);
    await revokeUser(state, "gemini-static-v2");
    NodeAssert.equal((await call(relay.port, "/mcp/v2")).status, 404);
  },
);

for (const [tenant, resourcePath, scopeOption, otherPath] of [
  ["native-root-v1", "/mcp/native", "nativeShortScope", "/mcp/grouped"],
  ["native-grouped-root-v1", "/mcp/grouped", "groupedShortScope", "/mcp/native"],
]) {
  NodeTest.test(
    `short ${resourcePath} reaches its dedicated gateway, preserves exact OAuth metadata and refuses other routes`,
    async (t) => {
      const folder = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "t3-native-short-route-"),
      );
      const state = NodePath.join(folder, "registry");
      await privateFolder(state);
      const v2 = await enrollUser(state, host, await issueUser(state, host, tenant));
      const old = await enrollUser(state, host, await issueUser(state, host, "desktop01"));
      await NodeAssert.rejects(
        createRelay({ host, state, port: 0, multiUser: true, [scopeOption]: old.scope }),
        /dedicated enrollment/,
      );
      const relay = await createRelay({
        host,
        state,
        port: 0,
        multiUser: true,
        [scopeOption]: v2.scope,
        logger: () => {},
      });
      const backend = NodeHttp.createServer((req, res) => {
        const issuer = "https://" + req.headers.host;
        const data =
          req.url === "/.well-known/oauth-authorization-server"
            ? {
                issuer,
                authorization_endpoint: issuer + "/oauth/mcp/authorize",
                registration_endpoint: issuer + "/oauth/mcp/register",
                token_endpoint: issuer + "/oauth/mcp/token",
              }
            : { resource: issuer + "/mcp", authorization_servers: [issuer] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      });
      let controller;
      t.after(async () => {
        await controller?.close();
        await relay.close();
        backend.closeAllConnections();
        if (backend.listening) await new Promise((r) => backend.close(r));
        await NodeFSP.rm(folder, { recursive: true, force: true });
      });
      await new Promise((r) => backend.listen(0, "127.0.0.1", r));
      const dir = NodePath.join(folder, "agent-hub", "relay-short");
      await privateFolder(dir);
      await atomicJSON(NodePath.join(dir, "credential.json"), v2);
      controller = await createNativeController({
        baseDir: folder,
        credentialFolder: dir,
        backend: async () => "http://127.0.0.1:" + backend.address().port + "/",
        bearer: async () => {
          throw Error("Fixture must never request a local admin credential");
        },
        connect: (opts) =>
          connectDevice({
            ...opts,
            relayURL: "ws://127.0.0.1:" + relay.port + "/device/connect",
            allowTestLoopback: true,
          }),
      });
      await controller.start();
      const deadline = Date.now() + 5000;
      while (controller.state().phase !== "connected" && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
      NodeAssert.equal(controller.state().phase, "connected");
      NodeAssert.equal(controller.state().mcpUrl, origin + resourcePath);
      const canonical = await call(
        relay.port,
        "/.well-known/oauth-authorization-server" + resourcePath,
      );
      const alias = await call(
        relay.port,
        resourcePath + "/.well-known/oauth-authorization-server",
      );
      NodeAssert.equal(canonical.status, 200);
      NodeAssert.equal(alias.status, 200);
      NodeAssert.deepEqual(alias.result, canonical.result);
      NodeAssert.equal(canonical.result.issuer, origin + resourcePath);
      NodeAssert.equal(canonical.result.token_endpoint, origin + resourcePath + "/oauth/mcp/token");
      const resource = await call(
        relay.port,
        "/.well-known/oauth-protected-resource" + resourcePath,
      );
      NodeAssert.equal(resource.status, 200);
      NodeAssert.deepEqual(resource.result, {
        resource: origin + resourcePath,
        authorization_servers: [origin + resourcePath],
      });
      const anon = await call(relay.port, resourcePath, "POST", rpc("initialize"));
      NodeAssert.equal(anon.status, 401);
      NodeAssert.equal(
        anon.headers["www-authenticate"],
        'Bearer resource_metadata="' +
          origin +
          "/.well-known/oauth-protected-resource" +
          resourcePath +
          '"',
      );
      for (const path of [
        v2.scope,
        "/mcp",
        resourcePath + "/oauth/mcp/decision",
        resourcePath + "/api/settings",
        otherPath,
      ])
        NodeAssert.equal((await call(relay.port, path)).status, 404, path);
      NodeAssert.equal((await call(relay.port, old.scope)).status, 503);
      await revokeUser(state, tenant);
      NodeAssert.equal((await call(relay.port, resourcePath)).status, 404);
    },
  );
}
