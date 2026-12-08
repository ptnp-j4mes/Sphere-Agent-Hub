// Native-only composite contract. All dispatch targets are declared in the
// versioned registry and still go through the original MCP tool handler.
import registry from "./tool-groups.v1.json" with { type: "json" };

import { geminiCatalog } from "./mcp-client-profiles.mjs";

const GEMINI_NAMES = new Set(geminiCatalog("gemini-v1").map((t) => t.name));
const GEMINI_V2_NAMES = new Set(geminiCatalog("gemini-v2").map((t) => t.name));
const groups = registry.groups;
const ids = groups.map((g) => g.id);
const names = groups.flatMap((g) => g.operations);
const nameSet = new Set(names);
const byTool = new Map(groups.map((g) => ["t3_group_" + g.id, g]));
if (
  registry.version !== 1 ||
  ids.length !== new Set(ids).size ||
  names.length !== nameSet.size ||
  [...GEMINI_NAMES, ...GEMINI_V2_NAMES].some((n) => !nameSet.has(n))
)
  throw Error("Invalid grouped MCP registry");

export function groupRegistryView() {
  return {
    version: registry.version,
    total: names.length,
    geminiCount: GEMINI_NAMES.size,
    geminiV2Count: GEMINI_V2_NAMES.size,
    groups: groups.map((g) => ({
      id: g.id,
      label: g.label,
      description: g.description,
      operations: g.operations.map((name) => ({
        name,
        gemini: GEMINI_NAMES.has(name),
        geminiV2: GEMINI_V2_NAMES.has(name),
      })),
    })),
  };
}
export function normalizeGroupIds(selected = ids) {
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    selected.length > ids.length ||
    new Set(selected).size !== selected.length ||
    selected.some((id) => !ids.includes(id))
  )
    throw Error("Select one or more known tool groups without duplicates");
  return ids.filter((id) => selected.includes(id));
}
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validId = (id) => (typeof id === "string" && id.length <= 256) || Number.isSafeInteger(id);
const allowed = new Set([
  "initialize",
  "ping",
  "notifications/initialized",
  "notifications/cancelled",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
]);
export function admitGroupedRequest(data, selected) {
  const selection = normalizeGroupIds(selected);
  let request;
  const reject = (id, status, code, message) => ({
    status,
    error: { jsonrpc: "2.0", id, error: { code, message } },
  });
  try {
    request = JSON.parse(data);
  } catch {
    return reject(null, 400, -32700, "Invalid JSON");
  }
  if (
    !object(request) ||
    request.jsonrpc !== "2.0" ||
    typeof request.method !== "string" ||
    (Object.hasOwn(request, "id") && !validId(request.id))
  )
    return reject(null, 400, -32600, "Invalid request");
  const notification = request.method.startsWith("notifications/");
  if (notification === Object.hasOwn(request, "id"))
    return reject(null, 400, -32600, "Invalid request ID");
  const error = (code, msg) => reject(request.id ?? null, notification ? 400 : 200, code, msg);
  if (!allowed.has(request.method)) return error(-32601, "Method not available");
  if (request.params !== undefined && !object(request.params))
    return error(-32602, "Invalid parameters");
  if (request.method === "tools/list") {
    if (Object.keys(request.params ?? {}).some((k) => k !== "_meta"))
      return error(-32602, "Grouped catalog has one static page");
    return { request, data, selected: selection, kind: "list" };
  }
  if (request.method === "tools/call") {
    const p = request.params;
    if (!object(p) || Object.keys(p).some((k) => !["name", "arguments", "_meta"].includes(k)))
      return error(-32602, "Invalid group parameters");
    const group = byTool.get(p.name),
      args = p.arguments;
    if (
      !group ||
      !selection.includes(group.id) ||
      !object(args) ||
      Object.keys(args).some((k) => !["action", "mode", "arguments"].includes(k)) ||
      !group.operations.includes(args.action) ||
      !["describe", "call"].includes(args.mode) ||
      (args.arguments !== undefined && !object(args.arguments)) ||
      (args.mode === "describe" && args.arguments !== undefined)
    )
      return error(-32602, "Operation not available in selected tool group");
    const meta = Object.hasOwn(p, "_meta") ? { _meta: p._meta } : {};
    if (args.mode === "describe") {
      return {
        request,
        selected: selection,
        kind: "describe",
        action: args.action,
        data: Buffer.from(JSON.stringify({ ...request, method: "tools/list", params: meta })),
      };
    }
    return {
      request,
      selected: selection,
      kind: "call",
      action: args.action,
      data: Buffer.from(
        JSON.stringify({
          ...request,
          params: { name: args.action, arguments: args.arguments ?? {}, ...meta },
        }),
      ),
    };
  }
  return { request, data, selected: selection, kind: "pass" };
}
export function adaptGroupedResponse(admission, raw) {
  const response = JSON.parse(raw);
  if (
    !object(response) ||
    response.jsonrpc !== "2.0" ||
    response.id !== admission.request.id ||
    Object.hasOwn(response, "result") === Object.hasOwn(response, "error")
  )
    throw Error("Invalid backend response");
  if (Object.hasOwn(response, "error") || admission.kind === "call" || admission.kind === "pass")
    return response;
  const result = response.result;
  if (
    !object(result) ||
    !Array.isArray(result.tools) ||
    result.nextCursor !== undefined ||
    result.tools.length !== names.length
  )
    throw Error("Backend catalog does not match grouped registry");
  const actual = new Map();
  for (const t of result.tools) {
    if (
      !object(t) ||
      !nameSet.has(t.name) ||
      actual.has(t.name) ||
      t.inputSchema?.type !== "object"
    )
      throw Error("Backend catalog does not match grouped registry");
    actual.set(t.name, t);
  }
  if (admission.kind === "describe") {
    const t = actual.get(admission.action);
    if (!t) throw Error("Operation missing from catalog");
    return {
      jsonrpc: "2.0",
      id: response.id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              ...(t.annotations ? { annotations: t.annotations } : {}),
            }),
          },
        ],
      },
    };
  }
  const tools = groups
    .filter((g) => admission.selected.includes(g.id))
    .map((g) => {
      const members = g.operations.map((name) => actual.get(name));
      const readOnly = members.every((t) => t.annotations?.readOnlyHint === true);
      return {
        name: "t3_group_" + g.id,
        title: g.label,
        description:
          g.description +
          ". Use mode=describe for the exact native argument schema, then mode=call with the matching operation and arguments. Original permissions and local approvals still apply.",
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: g.operations },
            mode: { type: "string", enum: ["describe", "call"] },
            arguments: {
              type: "object",
              description: "Arguments matching the selected native operation schema.",
              additionalProperties: true,
            },
          },
          required: ["action", "mode"],
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: !readOnly,
          openWorldHint: members.some((t) => t.annotations?.openWorldHint !== false),
        },
      };
    });
  return { ...response, result: { tools } };
}
