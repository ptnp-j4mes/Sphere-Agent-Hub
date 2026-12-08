import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeHttp from "node:http";
import { readCredential } from "./device.mjs";
import { privateFolder, atomicJSON, createNativeGateway } from "./native-gateway.mjs";
import { authenticateUser } from "./registry-sqlite.mjs";
import { secret, publicUrls } from "./protocol.mjs";
import * as protocol from "./protocol.mjs";
import { createManagedRelay, profileFolder } from "./managed-relay.mjs";
const host = "managed-fixture.example.com";
NodeTest.test(
  "managed relay preserves native enrollment, creates dedicated root enrollment and closes its owned ingress",
  async (t) => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-managed-relay-"));
    t.after(() => NodeFSP.rm(home, { recursive: true, force: true }));
    const nativeDir = profileFolder(home, "native");
    await privateFolder(nativeDir);
    const native = {
      host,
      id: "31313131-3131-4131-8131-313131313131",
      scope: "/desktop01/" + secret(),
      key: secret(),
    };
    await atomicJSON(NodePath.join(nativeDir, "credential.json"), native);
    let stopped = 0;
    const launchTunnel = async ({ port, host: chosen }) => {
      NodeAssert.equal(chosen, host);
      NodeAssert.ok(port > 0);
      return {
        close: async () => {
          stopped++;
        },
        alive: () => true,
      };
    };
    const start = () => createManagedRelay({ baseDir: home, host, launchTunnel });
    const first = await start();
    t.after(() => first.close());
    const root = await readCredential(
      NodePath.join(profileFolder(home, "gemini"), "credential.json"),
    );
    NodeAssert.deepEqual(await readCredential(NodePath.join(nativeDir, "credential.json")), native);
    NodeAssert.match(root.scope, /^\/gemini-root-v1\//);
    NodeAssert.notEqual(root.key, native.key);
    const registry = NodePath.join(home, "agent-hub", "managed-relay");
    NodeAssert.equal((await authenticateUser(registry, host, native.key)).scope, native.scope);
    NodeAssert.equal((await authenticateUser(registry, host, root.key)).scope, root.scope);
    const get = (path) =>
      new Promise((resolve, reject) => {
        const r = NodeHttp.get(
          { host: "127.0.0.1", port: first.port, path, headers: { host } },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        r.on("error", reject);
      });
    const v2 = await readCredential(
      NodePath.join(profileFolder(home, "gemini-v2"), "credential.json"),
    );
    NodeAssert.match(v2.scope, /^\/gemini-static-v2\//);
    NodeAssert.notEqual(v2.key, root.key);
    NodeAssert.equal((await authenticateUser(registry, host, v2.key)).scope, v2.scope);
    for (const [profile, path, prefix] of [
      ["native-short", "/mcp/native", "/native-root-v1/"],
      ["grouped-short", "/mcp/grouped", "/native-grouped-root-v1/"],
    ]) {
      const credential = await readCredential(
        NodePath.join(profileFolder(home, profile), "credential.json"),
      );
      NodeAssert.ok(credential.scope.startsWith(prefix));
      NodeAssert.notEqual(credential.key, native.key);
      NodeAssert.equal(
        (await authenticateUser(registry, host, credential.key)).scope,
        credential.scope,
      );
      NodeAssert.equal(await get(path), 503);
      NodeAssert.equal(await get("/.well-known/oauth-authorization-server" + path), 503);
      NodeAssert.equal(await get(credential.scope), 404);
      NodeAssert.equal(await get(path + "/api/settings"), 404);
    }
    NodeAssert.equal(await get(native.scope), 503);
    NodeAssert.equal(await get("/mcp/v2"), 503);
    NodeAssert.equal(await get("/.well-known/oauth-authorization-server/mcp/v2"), 503);
    NodeAssert.equal(await get("/mcp/v2/.well-known/oauth-authorization-server"), 503);
    NodeAssert.equal(await get(v2.scope), 404);
    NodeAssert.equal(await get("/mcp/v2/api/settings"), 404);
    NodeAssert.equal(await get("/mcp"), 503);
    NodeAssert.equal(await get(root.scope), 404);
    NodeAssert.equal(await get("/oauth/mcp/decision"), 404);
    await first.close();
    await first.close();
    NodeAssert.equal(stopped, 1);
    await NodeAssert.rejects(get("/mcp"));
    const second = await start();
    await second.close();
    NodeAssert.deepEqual(
      await readCredential(NodePath.join(profileFolder(home, "gemini"), "credential.json")),
      root,
    );
    NodeAssert.equal(stopped, 2);
    await NodeAssert.rejects(
      createManagedRelay({ baseDir: home, host: "different.example.com", launchTunnel }),
      /hostname|host/i,
    );
  },
);
NodeTest.test(
  "root gateway uses a distinct private OAuth audience but publishes only public metadata",
  async (t) => {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-root-audience-"));
    let seen = [];
    const server = NodeHttp.createServer(async (req, res) => {
      const origin = "https://" + req.headers.host;
      seen.push({ origin, path: req.url });
      const info =
        req.url === "/.well-known/oauth-authorization-server"
          ? {
              issuer: origin,
              authorization_endpoint: origin + "/oauth/mcp/authorize",
              token_endpoint: origin + "/oauth/mcp/token",
              registration_endpoint: origin + "/oauth/mcp/register",
            }
          : { resource: origin + "/mcp", authorization_servers: [origin] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(info));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const g = await createNativeGateway({
      host,
      scope: "/gemini-root-v1/" + secret(),
      rootPublic: true,
      folder,
      backend: async () => "http://127.0.0.1:" + server.address().port,
    });
    t.after(async () => {
      await g.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await NodeFSP.rm(folder, { recursive: true, force: true });
    });
    const read = (path) =>
      new Promise((resolve, reject) => {
        const r = NodeHttp.get(
          { host: "127.0.0.1", port: g.publicPort, path, headers: { host } },
          (res) => {
            let d = "";
            res.on("data", (c) => (d += c));
            res.on("end", () => resolve({ status: res.statusCode, data: JSON.parse(d) }));
          },
        );
        r.on("error", reject);
      });
    const meta = await read("/.well-known/oauth-authorization-server");
    NodeAssert.equal(meta.status, 200);
    NodeAssert.equal(meta.data.issuer, "https://" + host);
    NodeAssert.equal(meta.data.token_endpoint, "https://" + host + "/oauth/mcp/token");
    NodeAssert.notEqual(seen[0].origin, "https://" + host);
    NodeAssert.match(seen[0].origin, /\.t3-mcp\.invalid$/);
    const resource = await read("/.well-known/oauth-protected-resource/mcp");
    NodeAssert.equal(resource.data.resource, "https://" + host + "/mcp");
    NodeAssert.deepEqual(resource.data.authorization_servers, ["https://" + host]);
  },
);

NodeTest.test("Gemini v2 exact published paths never alias an admin API", () => {
  const urls = publicUrls(host, "/mcp/v2");
  NodeAssert.equal(urls.resource, "https://" + host + "/mcp/v2");
  NodeAssert.equal(urls.issuer, urls.resource);
  NodeAssert.equal(
    urls.authorizationMetadata,
    "https://" + host + "/.well-known/oauth-authorization-server/mcp/v2",
  );
  for (const [method, path, want] of [
    ["GET", "/mcp/v2", "/mcp"],
    ["POST", "/mcp/v2", "/mcp"],
    ["DELETE", "/mcp/v2", "/mcp"],
    [
      "GET",
      "/.well-known/oauth-protected-resource/mcp/v2",
      "/.well-known/oauth-protected-resource/mcp",
    ],
    [
      "GET",
      "/.well-known/oauth-authorization-server/mcp/v2",
      "/.well-known/oauth-authorization-server",
    ],
    [
      "GET",
      "/mcp/v2/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server",
    ],
    ["GET", "/mcp/v2/oauth/mcp/authorize?state=abc", "/oauth/mcp/authorize?state=abc"],
    ["POST", "/mcp/v2/oauth/mcp/token", "/oauth/mcp/token"],
    ["POST", "/mcp/v2/oauth/mcp/register", "/oauth/mcp/register"],
    ["GET", "/mcp/v2/", "not exposed"],
    ["GET", "/mcp/v2?x=1", "not exposed"],
    ["GET", "/mcp/v2/oauth/mcp/decision", "not exposed"],
    ["POST", "/mcp/v2/.well-known/oauth-authorization-server", "not exposed"],
    ["GET", "/mcp/v2/../api/settings", "not exposed"],
  ])
    NodeAssert.equal(protocol.versionedGeminiRoute(method, path) ?? "not exposed", want, path);
});
