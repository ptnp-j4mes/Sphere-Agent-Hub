import { NodeHttpServer } from "@effect/platform-node";
import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer } from "effect/http";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

const LEGACY = "2025-06-18";
const CURRENT = "2025-11-25";
const token = "p1.fixture";
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-protocol-p1"),
  requestNamespace: "client:p1",
  thread: undefined,
  client: { sessionId: "p1", label: "P1 fixture", access: "read-only" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  let calls = 0;
  let revoked = false;
  const otherScope: McpInvocationContext.McpInvocationScope = {
    ...scope,
    requestNamespace: "client:other",
    client: { sessionId: "other", label: "Other", access: "read-only" },
  };
  const Probe = Toolkit.make(
    Tool.make("protocol_probe", {
      description: "Echo a validated string.",
      parameters: Schema.Struct({ value: Schema.String }),
      success: Schema.Struct({ value: Schema.String }),
      failure: OrchestratorMcpFailure,
      failureMode: "return",
      dependencies: [],
    }).annotate(Tool.Readonly, true),
  );
  const layer = McpHttpServer.toolkitRegistration(
    Probe,
    McpToolAccess.toLayer(Probe, {
      protocol_probe: McpToolAccess.reads(({ value }) =>
        Effect.sync(() => {
          calls++;
          return { value };
        }),
      ),
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerMcpTransport),
    Layer.provide(
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        resolve: () => Effect.succeed(undefined),
      }),
    ),
    Layer.provide(
      Layer.succeed(McpHttpServer.McpClientAuthenticator, {
        authenticate: (request) =>
          Effect.succeed(
            request.headers.authorization === "Bearer " + token && !revoked
              ? scope
              : request.headers.authorization === "Bearer p2.other"
                ? otherScope
                : undefined,
          ),
      }),
    ),
  );
  yield* HttpRouter.serve(layer, { disableListenLog: true, disableLogger: true }).pipe(Layer.build);
  const address = (yield* HttpServer.HttpServer).address;
  if (!("port" in address)) throw Error("Expected TCP test server");
  const url = "http://127.0.0.1:" + address.port + "/mcp";
  const send = async (
    payload: unknown,
    headers: Record<string, string> = {},
    method = "POST",
    raw = false,
  ) => {
    // Raw HTTP wire fixture deliberately bypasses MCP client normalization.
    // @effect-diagnostics-next-line globalFetch:off -- Assert exact status, headers, and malformed bodies.
    const response = await fetch(url, {
      method,
      headers: {
        authorization: "Bearer " + token,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...headers,
      },
      ...(method === "POST" ? { body: raw ? String(payload) : JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(5000),
    });
    const text = await response.text();
    // This fixture exercises the immediate JSON response path.
    const body =
      text && response.headers.get("content-type")?.includes("application/json")
        ? JSON.parse(text)
        : undefined;
    return {
      status: response.status,
      body,
      text,
      session: response.headers.get("mcp-session-id"),
      allow: response.headers.get("allow"),
    };
  };
  const rpc = (id: number, method: string, params: unknown = {}) => ({
    jsonrpc: "2.0",
    id,
    method,
    params,
  });
  const initialize = (version: string, headers: Record<string, string> = {}) =>
    send(
      rpc(1, "initialize", {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "protocol-fixture", version: "1.0.0" },
      }),
      headers,
    );
  const sessionHeaders = (session: string, version: string) => ({
    "mcp-session-id": session,
    "mcp-protocol-version": version,
  });
  const ready = async (version: string) => {
    const init = await initialize(version);
    expect(init.status).toBe(200);
    expect(init.body.result.protocolVersion).toBe(version);
    expect(init.session).toBeTruthy();
    const headers = sessionHeaders(init.session!, version);
    const ack = await send({ jsonrpc: "2.0", method: "notifications/initialized" }, headers);
    expect(ack.status).toBe(202);
    expect(ack.text).toBe("");
    return headers;
  };
  return {
    send,
    rpc,
    initialize,
    ready,
    sessionHeaders,
    calls: () => calls,
    revoke: () => {
      revoked = true;
    },
  };
});

it.effect.each([LEGACY, CURRENT])(
  "P1 negotiates %s and validates the wire tool contract",
  (version) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.promise(async () => {
        const headers = await f.ready(version);
        const ping = await f.send(f.rpc(2, "ping"), headers);
        expect(ping.body).toMatchObject({ jsonrpc: "2.0", id: 2, result: {} });
        const list = await f.send(f.rpc(3, "tools/list"), headers);
        expect(list.body.result.tools).toEqual([
          expect.objectContaining({
            name: "protocol_probe",
            inputSchema: expect.objectContaining({ type: "object", required: ["value"] }),
            outputSchema: expect.objectContaining({ type: "object", required: ["value"] }),
            annotations: expect.objectContaining({ readOnlyHint: true }),
          }),
        ]);
        const valid = await f.send(
          f.rpc(4, "tools/call", {
            name: "protocol_probe",
            arguments: { value: "p1" },
          }),
          headers,
        );
        expect(valid.body.result).toMatchObject({ structuredContent: { value: "p1" } });
        expect(f.calls()).toBe(1);
        const closed = await f.send(null, headers, "DELETE");
        expect(closed.status).toBe(204);
        expect((await f.send(f.rpc(5, "ping"), headers)).status).toBe(404);
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("P1 counters an unknown handshake version with the preferred supported revision", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.promise(async () => {
      const init = await f.initialize("2099-01-01");
      expect(init.status).toBe(200);
      expect(init.body.result.protocolVersion).toBe(CURRENT);
      expect(init.session).toBeTruthy();
      await f.send(null, f.sessionHeaders(init.session!, CURRENT), "DELETE");
    });
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("P1 rejects malformed HTTP and RPC requests without dispatching a tool", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.promise(async () => {
      const headers = await f.ready(LEGACY);
      const call = f.rpc(10, "tools/call", {
        name: "protocol_probe",
        arguments: { value: "valid" },
      });
      expect((await f.send(call, { ...headers, origin: "https://untrusted.example" })).status).toBe(
        403,
      );
      expect((await f.send(call, { ...headers, "content-type": "text/plain" })).status).toBe(415);
      expect((await f.send(call, { ...headers, accept: "application/json" })).status).toBe(406);
      expect((await f.send(call)).status).toBe(400);
      expect((await f.send(call, { ...headers, "mcp-session-id": "missing" })).status).toBe(404);
      expect(
        (await f.send(call, { ...headers, "mcp-protocol-version": "2099-01-01" })).status,
      ).toBe(400);
      const get = await f.send(null, headers, "GET");
      expect(get.status).toBe(405);
      expect(get.allow).toContain("POST");
      const malformed = await f.send("{", headers, "POST", true);
      expect(malformed.body.error.code).toBe(-32700);
      const invalid = await f.send({ jsonrpc: "1.0", id: 10, method: "ping" }, headers);
      expect(invalid.body.error.code).toBe(-32600);
      expect((await f.send([call, call], headers)).status).toBe(400);
      const unknown = await f.send(f.rpc(11, "unknown/method"), headers);
      expect(unknown.body.error.code).toBe(-32601);
      const missing = await f.send(
        f.rpc(12, "tools/call", {
          name: "protocol_probe",
          arguments: {},
        }),
        headers,
      );
      expect(missing.body.error.code).toBe(-32602);
      const wrongType = await f.send(
        f.rpc(13, "tools/call", {
          name: "protocol_probe",
          arguments: { value: 42 },
        }),
        headers,
      );
      expect(wrongType.body.error.code).toBe(-32602);
      expect(f.calls()).toBe(0);
      const valid = await f.send(call, headers);
      expect(valid.body.result.structuredContent).toEqual({ value: "valid" });
      expect(f.calls()).toBe(1);
      await f.send(null, headers, "DELETE");
    });
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "P2 binds each transport session to its authenticated owner and rechecks revocation",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.promise(async () => {
        const headers = await f.ready(LEGACY);
        const foreign = { ...headers, authorization: "Bearer p2.other" };
        const call = f.rpc(20, "tools/call", {
          name: "protocol_probe",
          arguments: { value: "p2" },
        });
        expect((await f.send(call, foreign)).status).toBe(404);
        expect(f.calls()).toBe(0);
        expect((await f.send(null, foreign, "DELETE")).status).toBe(404);
        expect((await f.send(call, headers)).body.result.structuredContent).toEqual({
          value: "p2",
        });
        expect(f.calls()).toBe(1);
        f.revoke();
        expect((await f.send(call, headers)).status).toBe(401);
        expect(f.calls()).toBe(1);
        expect((await f.send(null, headers, "DELETE")).status).toBe(401);
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("P2 caps new sessions per owner without evicting another client's connection", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.promise(async () => {
      const other = { authorization: "Bearer p2.other" };
      const first = await f.initialize(LEGACY, other);
      expect(first.status).toBe(200);
      const otherSession = { ...other, ...f.sessionHeaders(first.session!, LEGACY) };
      const results = await Promise.all(Array.from({ length: 65 }, () => f.initialize(LEGACY)));
      expect(results.filter((r) => r.status === 200)).toHaveLength(64);
      expect(results.filter((r) => r.status === 429)).toHaveLength(1);
      expect(results.find((r) => r.status === 429)?.session).toBeNull();
      expect((await f.send(f.rpc(2, "ping"), otherSession)).status).toBe(200);
      const own = results.find((r) => r.status === 200);
      const release = f.sessionHeaders(own!.session!, LEGACY);
      expect((await f.send(null, release, "DELETE")).status).toBe(204);
      expect((await f.initialize(LEGACY)).status).toBe(200);
      await f.send(null, otherSession, "DELETE");
    });
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
