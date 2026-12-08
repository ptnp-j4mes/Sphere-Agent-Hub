import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createNativeGateway } from "./native-gateway.mjs";
import registry from "./tool-groups.v1.json" with { type: "json" };

const host = "profiles.example.com";
const callback = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fixture";
const names = ["t3_harness_browse", "t3_harness_list", "t3_agent_get_result", "t3_context_read"];
const original = [
  ...names.map((name) => ({
    name,
    description: "Original tool",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: { data: { anyOf: [{ type: "string" }, { type: "null" }] } },
    },
    annotations: { readOnlyHint: name !== "t3_context_read", destructiveHint: false },
  })),
  {
    name: "t3_commander_start_process",
    description: "Native terminal",
    inputSchema: { type: "object" },
  },
];
async function fixture(t, user, groupIds) {
  const grouped = user === "native-grouped-v1" || user === "gemini-static-v2";
  const catalog = grouped
    ? registry.groups.flatMap((g) =>
        g.operations.map((name) => ({
          name,
          description: "Fixture operation",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          annotations: { readOnlyHint: name === "t3_harness_browse" },
        })),
      )
    : original;
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-client-profile-"));
  const token = "fixture-token-" + user;
  const forwarded = [];
  const server = NodeHttp.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    let result,
      status = 200;
    const pathname = new URL(req.url, "https://" + host).pathname;
    if (pathname === "/oauth/mcp/token") {
      result = { access_token: token, token_type: "Bearer", expires_in: 60 };
    } else if (pathname === "/mcp" && req.method === "POST") {
      const rpc = JSON.parse(raw);
      forwarded.push(rpc);
      if (rpc.method === "initialize") {
        res.setHeader("mcp-session-id", "session-" + user);
        result = {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2025-11-25",
            serverInfo: { name: "T3", version: "1" },
            capabilities: { tools: { listChanged: true }, completions: {} },
          },
        };
      } else if (rpc.method === "tools/list") {
        result = { jsonrpc: "2.0", id: rpc.id, result: { tools: catalog } };
      } else if (rpc.method === "tools/call") {
        result = {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: "Original text" }],
            structuredContent: { phase: "queued", id: "owned-job" },
            isError: false,
          },
        };
      } else if (rpc.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      } else {
        result = { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } };
      }
    } else {
      status = 405;
      result = { error: "Unsupported method" };
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const gateway = await createNativeGateway({
    host,
    scope: "/" + user + "/" + "x".repeat(43),
    folder,
    groupIds,
    backend: async () => "http://127.0.0.1:" + server.address().port + "/",
  });
  t.after(async () => {
    await gateway.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await NodeFSP.rm(folder, { recursive: true, force: true });
  });
  const send = (path, body, auth = token, extra = {}) =>
    new Promise((resolve, reject) => {
      const data = typeof body === "string" ? body : JSON.stringify(body);
      const req = NodeHttp.request(
        {
          hostname: "127.0.0.1",
          port: gateway.publicPort,
          path,
          method: "POST",
          headers: {
            host,
            accept: "application/json, text/event-stream",
            "content-type":
              typeof body === "string" ? "application/x-www-form-urlencoded" : "application/json",
            "content-length": Buffer.byteLength(data),
            ...(auth ? { authorization: "Bearer " + auth } : {}),
            ...extra,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              data: (() => {
                try {
                  return text ? JSON.parse(text) : null;
                } catch {
                  return text;
                }
              })(),
              bytes: Buffer.byteLength(text),
            }),
          );
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(Error("deadline")));
      req.end(data);
    });
  const mint = () =>
    send(
      "/oauth/mcp/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: callback,
        code: "fixture",
        client_id: "fixture",
        code_verifier: "x".repeat(43),
      }).toString(),
      null,
    );
  const rpc = (method, params = {}, auth = token) =>
    send("/mcp", { jsonrpc: "2.0", id: 7, method, params }, auth);
  return { mint, rpc, forwarded, token, send };
}
NodeTest.test(
  "versioned Gemini route emits a static compact catalog while native retains its original schemas",
  async (t) => {
    const gemini = await fixture(t, "gemini-v1");
    const native = await fixture(t, "desktop01");
    NodeAssert.equal((await gemini.mint()).status, 200);
    NodeAssert.equal((await native.mint()).status, 200);
    const list = await gemini.rpc("tools/list");
    NodeAssert.equal(list.status, 200);
    NodeAssert.deepEqual(
      list.data.result.tools.map((x) => x.name),
      names,
    );
    for (const tool of list.data.result.tools) {
      NodeAssert.equal(tool.inputSchema.type, "object");
      NodeAssert.equal(tool.inputSchema.additionalProperties, false);
      NodeAssert.equal("outputSchema" in tool, false);
      NodeAssert.equal(tool.annotations.destructiveHint, false);
      NodeAssert.equal(tool.annotations.readOnlyHint, tool.name !== "t3_context_read");
      NodeAssert.doesNotMatch(JSON.stringify(tool), /"(?:anyOf|allOf|oneOf|\$ref)"/);
    }
    NodeAssert.ok(list.bytes < 4096);
    NodeAssert.deepEqual((await native.rpc("tools/list")).data.result.tools, original);
    NodeAssert.equal((await gemini.rpc("tools/list", {}, native.token)).status, 401);
  },
);
NodeTest.test(
  "Gemini profile rejects hidden tools and unexpected arguments before backend execution",
  async (t) => {
    const f = await fixture(t, "gemini-v1");
    await f.mint();
    const before = f.forwarded.length;
    for (const params of [
      { name: "t3_commander_start_process", arguments: { command: "pwd" } },
      { name: "t3_harness_browse", arguments: { path: 42 } },
      { name: "t3_harness_list", arguments: { unexpected: true } },
      { name: "t3_context_read", arguments: { file: "sample.txt", waitMs: 12000 } },
      { name: "t3_agent_get_result", arguments: {} },
    ]) {
      const reply = await f.rpc("tools/call", params);
      NodeAssert.ok(reply.data?.error?.code === -32602 || reply.data?.result?.isError === true);
    }
    NodeAssert.equal((await f.rpc("resources/list")).data.error.code, -32601);
    NodeAssert.equal(f.forwarded.length, before);
    const call = await f.rpc("tools/call", {
      name: "t3_context_read",
      arguments: { file: "sample.txt", clientRequestId: "fixture-1" },
    });
    NodeAssert.equal(call.status, 200);
    NodeAssert.deepEqual(f.forwarded.at(-1).params.arguments, {
      file: "sample.txt",
      clientRequestId: "fixture-1",
      waitMs: 0,
    });
    NodeAssert.equal("structuredContent" in call.data.result, false);
    NodeAssert.deepEqual(JSON.parse(call.data.result.content[0].text), {
      phase: "queued",
      id: "owned-job",
    });
    NodeAssert.equal(call.data.result.isError, false);
  },
);

NodeTest.test(
  "grouped endpoint advertises only selected groups and dispatches original operations without weakening the backend result",
  async (t) => {
    const f = await fixture(t, "native-grouped-v1", ["workspace", "task"]);
    const native = await fixture(t, "desktop01");
    const gemini = await fixture(t, "gemini-v1");
    for (const x of [f, native, gemini]) NodeAssert.equal((await x.mint()).status, 200);
    const list = await f.rpc("tools/list");
    NodeAssert.equal(list.status, 200);
    NodeAssert.deepEqual(
      list.data.result.tools.map((t) => t.name),
      ["t3_group_workspace", "t3_group_task"],
    );
    NodeAssert.ok(list.bytes < 10000);
    NodeAssert.equal(list.data.result.tools[0].annotations.readOnlyHint, false);
    NodeAssert.equal(list.data.result.tools[0].annotations.destructiveHint, true);
    const schema = await f.rpc("tools/call", {
      name: "t3_group_workspace",
      arguments: { mode: "describe", action: "t3_harness_browse" },
    });
    NodeAssert.equal(JSON.parse(schema.data.result.content[0].text).name, "t3_harness_browse");
    const count = f.forwarded.length;
    for (const params of [
      {
        name: "t3_group_terminal",
        arguments: {
          mode: "call",
          action: "t3_commander_start_process",
          arguments: { command: "pwd" },
        },
      },
      { name: "t3_harness_browse", arguments: {} },
      {
        name: "t3_group_workspace",
        arguments: { mode: "call", action: "t3_agent_loop", arguments: {} },
      },
    ])
      NodeAssert.equal((await f.rpc("tools/call", params)).data.error.code, -32602);
    NodeAssert.equal(f.forwarded.length, count);
    const call = await f.rpc("tools/call", {
      name: "t3_group_workspace",
      arguments: { mode: "call", action: "t3_harness_browse", arguments: { path: "src" } },
    });
    NodeAssert.equal(call.data.result.structuredContent.phase, "queued");
    NodeAssert.deepEqual(f.forwarded.at(-1).params, {
      name: "t3_harness_browse",
      arguments: { path: "src" },
    });
    NodeAssert.equal((await f.rpc("tools/list", {}, native.token)).status, 401);
    NodeAssert.equal((await native.rpc("tools/list", {}, f.token)).status, 401);
    NodeAssert.equal(
      (
        await gemini.rpc("tools/call", {
          name: "t3_group_workspace",
          arguments: { mode: "call", action: "t3_harness_browse" },
        })
      ).data.error.code,
      -32602,
    );
    NodeAssert.deepEqual((await native.rpc("tools/list")).data.result.tools, original);
  },
);

NodeTest.test(
  "Gemini v2 exposes only fifteen fixed atomic operations and v1 stays unchanged",
  async (t) => {
    const v2 = await fixture(t, "gemini-static-v2"),
      v1 = await fixture(t, "gemini-v1");
    await v2.mint();
    await v1.mint();
    const list = await v2.rpc("tools/list");
    NodeAssert.equal(list.status, 200);
    const expected = [
      "t3_harness_browse",
      "t3_harness_list",
      "t3_agent_get_result",
      "t3_context_read",
      "t3_context_search",
      "t3_context_collect",
      "t3_context_code_intelligence",
      "t3_commander_read_lines",
      "t3_commander_search",
      "t3_harness_get",
      "t3_harness_snapshot",
      "t3_checkpoint_list",
      "t3_agent_worktree_list",
      "t3_task_list",
      "t3_task_get",
    ];
    NodeAssert.deepEqual(
      list.data.result.tools.map((t) => t.name),
      expected,
    );
    NodeAssert.ok(list.bytes < 20000);
    for (const tool of list.data.result.tools) {
      NodeAssert.equal(tool.inputSchema.type, "object");
      NodeAssert.equal(tool.inputSchema.additionalProperties, false);
      NodeAssert.equal("outputSchema" in tool, false);
      NodeAssert.doesNotMatch(JSON.stringify(tool), /"(?:anyOf|oneOf|allOf|\$ref|action|mode)"/);
      if (!tool.annotations.readOnlyHint) NodeAssert.equal(tool.annotations.destructiveHint, true);
    }
    NodeAssert.deepEqual(
      (await v1.rpc("tools/list")).data.result.tools.map((t) => t.name),
      names,
    );
    NodeAssert.equal(
      (await v1.rpc("tools/call", { name: "t3_context_search", arguments: { query: "fixture" } }))
        .data.error.code,
      -32602,
    );
    NodeAssert.equal((await v2.rpc("tools/list", {}, v1.token)).status, 401);
    NodeAssert.equal((await v1.rpc("tools/list", {}, v2.token)).status, 401);
  },
);
NodeTest.test(
  "Gemini v2 admits bounded typed operations and never forwards hidden tools or extra arguments",
  async (t) => {
    const f = await fixture(t, "gemini-static-v2");
    await f.mint();
    const before = f.forwarded.length;
    for (const params of [
      { name: "t3_group_workspace", arguments: { mode: "call", action: "t3_harness_browse" } },
      { name: "t3_commander_start_process", arguments: { command: "pwd" } },
      { name: "t3_agent_loop", arguments: {} },
      { name: "t3_mcp_call", arguments: {} },
      { name: "t3_context_search", arguments: { query: "fixture", waitMs: 12000 } },
      { name: "t3_context_search", arguments: { query: "" } },
      { name: "t3_context_code_intelligence", arguments: { file: "sample.ts", kind: "execute" } },
      {
        name: "t3_commander_read_lines",
        arguments: { id: "job", sourceHash: "hash", length: 201 },
      },
      { name: "t3_commander_search", arguments: { ids: ["a", "a"], query: "x" } },
      { name: "t3_commander_search", arguments: { ids: [], query: "x" } },
      { name: "t3_commander_search", arguments: { ids: [1], query: "x" } },
      { name: "t3_task_get", arguments: { id: "x", includeHistorical: true } },
    ])
      NodeAssert.equal((await f.rpc("tools/call", params)).data.error.code, -32602, params.name);
    NodeAssert.equal(f.forwarded.length, before);
    const search = await f.rpc("tools/call", {
      name: "t3_context_search",
      arguments: { query: "fixture", path: "src", clientRequestId: "fixed" },
    });
    NodeAssert.equal(search.status, 200);
    NodeAssert.deepEqual(f.forwarded.at(-1).params.arguments, {
      query: "fixture",
      path: "src",
      clientRequestId: "fixed",
      waitMs: 0,
    });
    NodeAssert.deepEqual(JSON.parse(search.data.result.content[0].text), {
      phase: "queued",
      id: "owned-job",
    });
    await f.rpc("tools/call", {
      name: "t3_commander_search",
      arguments: { ids: ["one", "two"], query: "hello", maxResults: 10 },
    });
    NodeAssert.deepEqual(f.forwarded.at(-1).params.arguments, {
      ids: ["one", "two"],
      query: "hello",
      maxResults: 10,
    });
  },
);
