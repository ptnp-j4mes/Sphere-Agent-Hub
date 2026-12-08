// Versioned, server-selected public contracts. The relay administrator reserves
// the gemini-v1 tenant namespace for a dedicated compatibility deployment.
// The profile never comes from User-Agent, clientInfo, or request parameters.
export const profileForScope = (scope) =>
  scope.startsWith("/gemini-v1/") || scope.startsWith("/gemini-root-v1/")
    ? "gemini-v1"
    : scope.startsWith("/native-grouped-v1/")
      ? "native-grouped-v1"
      : "native";
const text = (description) => ({ type: "string", description });
const tool = (name, description, properties, required, readOnlyHint) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
});
const catalog = [
  tool(
    "t3_harness_browse",
    "List eligible files and directories in the workspace that the local owner has explicitly granted. Use a relative directory path.",
    { path: text("Relative directory. Omit for workspace root.") },
    [],
    true,
  ),
  tool(
    "t3_harness_list",
    "List your current workspace jobs. Use job IDs to check the status of previously requested work.",
    {},
    [],
    true,
  ),
  tool(
    "t3_agent_get_result",
    "Check a job owned by your current session. Returns approved results only; a queued job is not complete.",
    { id: text("Job ID returned by T3.") },
    ["id"],
    true,
  ),
  tool(
    "t3_context_read",
    "Request to read one eligible UTF-8 source file. The local owner must grant access and approve supervised work. Returns a job receipt; check t3_agent_get_result for the approved result.",
    {
      file: text("Relative file path within the granted workspace."),
      clientRequestId: text(
        "Optional unique request ID. Reuse the same ID and arguments after a lost response.",
      ),
    },
    ["file"],
    false,
  ),
];
const methods = new Set([
  "initialize",
  "ping",
  "notifications/initialized",
  "notifications/cancelled",
  "tools/list",
  "tools/call",
]);
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const idOK = (id) => (typeof id === "string" && id.length <= 256) || Number.isSafeInteger(id);
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
export function admitGeminiRequest(data) {
  let req;
  try {
    req = JSON.parse(data);
  } catch {
    return { status: 400, error: rpcError(null, -32700, "Invalid JSON") };
  }
  if (
    !object(req) ||
    req.jsonrpc !== "2.0" ||
    typeof req.method !== "string" ||
    (Object.hasOwn(req, "id") && !idOK(req.id))
  )
    return { status: 400, error: rpcError(null, -32600, "Invalid request") };
  const notification = req.method.startsWith("notifications/");
  if (notification === Object.hasOwn(req, "id"))
    return { status: 400, error: rpcError(null, -32600, "Invalid request ID") };
  const error = (code, message) => ({
    status: notification ? 400 : 200,
    error: rpcError(req.id ?? null, code, message),
  });
  if (!methods.has(req.method)) return error(-32601, "Method not available in Gemini profile");
  if (req.params !== undefined && !object(req.params)) return error(-32602, "Invalid parameters");
  if (req.method === "tools/list" && Object.keys(req.params ?? {}).some((k) => k !== "_meta"))
    return error(-32602, "Gemini profile has a single static catalog");
  if (req.method === "tools/call") {
    const params = req.params;
    const def = catalog.find((t) => t.name === params?.name);
    if (!def || Object.keys(params).some((k) => !["name", "arguments", "_meta"].includes(k)))
      return error(-32602, "Tool not available in Gemini profile");
    const args = params.arguments === undefined ? {} : params.arguments;
    if (
      !object(args) ||
      Object.keys(args).some((k) => !Object.hasOwn(def.inputSchema.properties, k)) ||
      def.inputSchema.required.some((k) => !Object.hasOwn(args, k))
    )
      return error(-32602, "Invalid tool arguments");
    for (const [key, value] of Object.entries(args)) {
      if (
        typeof value !== "string" ||
        value.length > (key === "file" || key === "path" ? 2048 : 128) ||
        (key !== "path" && !value.length) ||
        value.includes("\u0000")
      )
        return error(-32602, "Invalid tool argument");
    }
    // Queue and return a durable receipt. The backend still enforces the
    // authenticated OAuth scope, workspace grant, policy and approval.
    if (req.params.name === "t3_context_read")
      req.params = { ...params, arguments: { ...args, waitMs: 0 } };
  }
  return { request: req, data: Buffer.from(JSON.stringify(req)) };
}
export const adaptsGeminiResponse = (method) =>
  ["initialize", "tools/list", "tools/call"].includes(method);
export function adaptGeminiResponse(req, raw) {
  const response = JSON.parse(raw);
  if (
    !object(response) ||
    response.jsonrpc !== "2.0" ||
    response.id !== req.id ||
    Object.hasOwn(response, "result") === Object.hasOwn(response, "error")
  )
    throw Error("Invalid backend response");
  if (Object.hasOwn(response, "error")) return response;
  const result = response.result;
  if (!object(result)) throw Error("Invalid backend result");
  if (req.method === "initialize") {
    if (
      !["2025-11-25", "2025-06-18"].includes(result.protocolVersion) ||
      !object(result.serverInfo) ||
      !result.capabilities?.tools
    )
      throw Error("Unsupported backend MCP handshake");
    return {
      ...response,
      result: {
        protocolVersion: result.protocolVersion,
        serverInfo: result.serverInfo,
        capabilities: { tools: { listChanged: false } },
        instructions:
          "Use T3 to inspect only the locally granted workspace and check your own jobs. Reading source may require local approval. Do not assume queued jobs are complete.",
      },
    };
  }
  if (req.method === "tools/list") {
    if (!Array.isArray(result.tools) || result.nextCursor !== undefined)
      throw Error("Unsupported backend catalog");
    // Never invent a tool that the underlying runtime has not registered.
    for (const def of catalog) {
      if (
        result.tools.filter((t) => t.name === def.name && t.inputSchema?.type === "object")
          .length !== 1
      )
        throw Error("Required Gemini tool unavailable");
    }
    return { ...response, result: { tools: catalog } };
  }
  if (req.method === "tools/call") {
    if (
      !Array.isArray(result.content) ||
      result.content.some((c) => !object(c) || c.type !== "text" || typeof c.text !== "string")
    )
      throw Error("Unsupported tool content");
    const content =
      Object.hasOwn(result, "structuredContent") && result.isError !== true
        ? [{ type: "text", text: JSON.stringify(result.structuredContent) }]
        : result.content.map((c) => ({ type: "text", text: c.text }));
    return {
      ...response,
      result: {
        content,
        ...(typeof result.isError === "boolean" ? { isError: result.isError } : {}),
      },
    };
  }
  throw Error("Unexpected profile response");
}
