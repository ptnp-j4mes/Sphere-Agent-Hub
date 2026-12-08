import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import {
  groupRegistryView,
  normalizeGroupIds,
  admitGroupedRequest,
  adaptGroupedResponse,
} from "./tool-groups.mjs";

const rpc = (method, params = {}) =>
  Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }));
NodeTest.test(
  "all native tools are assigned once; Gemini remains a four-operation static contract",
  () => {
    const { groups, total, geminiCount, geminiV2Count } = groupRegistryView();
    NodeAssert.equal(geminiV2Count, 15);
    NodeAssert.equal(groups.flatMap((g) => g.operations).filter((o) => o.geminiV2).length, 15);
    NodeAssert.ok(
      groups
        .find((g) => g.id === "search")
        .operations.some((o) => o.name === "t3_context_search" && o.geminiV2),
    );
    NodeAssert.equal(
      groups.find((g) => g.id === "terminal").operations.filter((o) => o.geminiV2).length,
      0,
    );
    NodeAssert.equal(groups.length, 15);
    NodeAssert.equal(total, 178);
    NodeAssert.equal(geminiCount, 4);
    const names = groups.flatMap((g) => g.operations.map((o) => o.name));
    NodeAssert.equal(new Set(names).size, names.length);
    NodeAssert.ok(
      groups
        .find((g) => g.id === "terminal")
        .operations.some((o) => o.name === "t3_commander_start_process"),
    );
    NodeAssert.ok(
      groups
        .find((g) => g.id === "workspace")
        .operations.some((o) => o.name === "t3_harness_browse" && o.gemini),
    );
    NodeAssert.equal(groups.flatMap((g) => g.operations).filter((o) => o.gemini).length, 4);
  },
);
NodeTest.test(
  "selected groups restrict both discovery and dispatch; unknown operations fail closed",
  () => {
    const selected = normalizeGroupIds(["workspace", "file_read"]);
    NodeAssert.throws(() => normalizeGroupIds(["workspace", "workspace"]), /group/i);
    NodeAssert.throws(() => normalizeGroupIds(["unknown"]), /group/i);
    NodeAssert.throws(() => normalizeGroupIds([]), /group/i);
    const valid = admitGroupedRequest(
      rpc("tools/call", {
        name: "t3_group_workspace",
        arguments: { action: "t3_harness_browse", mode: "call", arguments: { path: "src" } },
      }),
      selected,
    );
    NodeAssert.deepEqual(JSON.parse(valid.data), {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "t3_harness_browse", arguments: { path: "src" } },
    });
    for (const params of [
      {
        name: "t3_group_terminal",
        arguments: {
          action: "t3_commander_start_process",
          mode: "call",
          arguments: { command: "pwd" },
        },
      },
      {
        name: "t3_group_workspace",
        arguments: {
          action: "t3_commander_start_process",
          mode: "call",
          arguments: { command: "pwd" },
        },
      },
      { name: "t3_harness_browse", arguments: {} },
      { name: "t3_group_workspace", arguments: { action: "__proto__", mode: "call" } },
      {
        name: "t3_group_workspace",
        arguments: { action: "t3_harness_browse", mode: "call", arguments: "{}" },
      },
      {
        name: "t3_group_workspace",
        arguments: { action: "t3_harness_browse", mode: "describe", arguments: { path: "src" } },
      },
    ])
      NodeAssert.equal(
        admitGroupedRequest(rpc("tools/call", params), selected).error?.error.code,
        -32602,
      );
    const describe = admitGroupedRequest(
      rpc("tools/call", {
        name: "t3_group_workspace",
        arguments: { action: "t3_harness_browse", mode: "describe" },
      }),
      selected,
    );
    NodeAssert.equal(JSON.parse(describe.data).method, "tools/list");
  },
);
NodeTest.test(
  "grouped discovery is complete, omits large per-tool schemas and returns exact schema on demand",
  () => {
    const { groups } = groupRegistryView();
    const tools = groups.flatMap((g) =>
      g.operations.map((o) => ({
        name: o.name,
        description: "fixture",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: [] },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      })),
    );
    const result = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools } }));
    const list = admitGroupedRequest(
      rpc("tools/list"),
      normalizeGroupIds(["workspace", "file_read"]),
    );
    const adapted = adaptGroupedResponse(list, result);
    NodeAssert.deepEqual(
      adapted.result.tools.map((t) => t.name),
      ["t3_group_workspace", "t3_group_file_read"],
    );
    NodeAssert.ok(
      adapted.result.tools.every(
        (t) => !t.outputSchema && t.inputSchema.properties.action.enum.length > 0,
      ),
    );
    const missing = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: tools.slice(1) } }),
    );
    NodeAssert.throws(() => adaptGroupedResponse(list, missing), /catalog|registry/i);
    const describe = admitGroupedRequest(
      rpc("tools/call", {
        name: "t3_group_workspace",
        arguments: { mode: "describe", action: "t3_harness_browse" },
      }),
      normalizeGroupIds(["workspace"]),
    );
    NodeAssert.deepEqual(
      JSON.parse(adaptGroupedResponse(describe, result).result.content[0].text).inputSchema,
      { type: "object", properties: { path: { type: "string" } }, required: [] },
    );
    const call = admitGroupedRequest(
      rpc("tools/call", {
        name: "t3_group_workspace",
        arguments: { mode: "call", action: "t3_harness_browse", arguments: {} },
      }),
      normalizeGroupIds(["workspace"]),
    );
    const error = {
      jsonrpc: "2.0",
      id: 7,
      result: { isError: true, content: [{ type: "text", text: '{"code":"capability_denied"}' }] },
    };
    NodeAssert.deepEqual(adaptGroupedResponse(call, Buffer.from(JSON.stringify(error))), error);
  },
);

NodeTest.test(
  "all 178 declared operations route to the original exact name without translating argument payloads",
  () => {
    const { groups } = groupRegistryView();
    for (const group of groups)
      for (const operation of group.operations) {
        const args = { fixture: "unchanged", nested: [1, { safe: true }] };
        const call = admitGroupedRequest(
          rpc("tools/call", {
            name: "t3_group_" + group.id,
            arguments: { mode: "call", action: operation.name, arguments: args },
          }),
          normalizeGroupIds(),
        );
        NodeAssert.equal(call.kind, "call");
        NodeAssert.deepEqual(JSON.parse(call.data).params, {
          name: operation.name,
          arguments: args,
        });
      }
  },
);
