/** MCP Streamable HTTP client limited to the approved local T3 resource. */
import { endpoint } from "./state.mjs";
const VERSION = "2025-06-18";
const MAX_RESPONSE = 8 * 1024 * 1024;
const TOOL_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;
const SESSION_ID = /^[\x21-\x7e]{1,256}$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isObjectSchema = (value) => isObject(value) && value.type === "object";
export async function jsonResponse(response, limit = MAX_RESPONSE) {
  let total = 0,
    chunks = [];
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) throw Error("SAH response exceeds bridge limit");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export class BridgeClient {
  constructor(url, token, { guard = async () => {}, timeoutMs = 30000 } = {}) {
    this.url = endpoint(url).href;
    this.token = token;
    this.guard = guard;
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
    this.session = null;
  }
  headers() {
    return {
      authorization: "Bearer " + this.token,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": VERSION,
      ...(this.session ? { "mcp-session-id": this.session } : {}),
    };
  }
  async exchange(method, params, notification = false) {
    await this.guard();
    const id = notification ? undefined : ++this.nextId;
    const response = await fetch(this.url, {
      method: "POST",
      redirect: "error",
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(id === undefined ? {} : { id }),
        method,
        ...(params ? { params } : {}),
      }),
    });
    if (response.status === 401) {
      await response.body?.cancel();
      throw Error("SAH OAuth session expired or revoked; sign in again");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("SAH MCP HTTP " + response.status);
    }
    const session = response.headers.get("mcp-session-id");
    if (method === "initialize") {
      if (!session || !SESSION_ID.test(session)) {
        await response.body?.cancel();
        throw Error("Missing or invalid MCP session");
      }
    } else if (session !== null && session !== this.session) {
      await response.body?.cancel();
      throw Error("Unexpected MCP session in response");
    }
    if (notification) {
      if (response.status !== 202) {
        await response.body?.cancel();
        throw Error("Invalid MCP notification acknowledgement");
      }
      // A valid HTTP 202 may be chunked with no Content-Length header.
      // Read only until the first nonempty chunk; never buffer an ack body.
      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.byteLength > 0) throw Error("Invalid MCP notification acknowledgement");
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
      return;
    }
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (
      response.status !== 200 ||
      (mediaType !== "application/json" && mediaType !== "text/event-stream")
    ) {
      await response.body?.cancel();
      throw Error("Invalid MCP response media type or status");
    }
    let data;
    if (mediaType === "text/event-stream") {
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      let pending = "",
        total = 0;
      try {
        while (!data) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_RESPONSE) throw Error("SAH response exceeds bridge limit");
          pending += decoder.decode(value, { stream: true });
          const events = pending.split(/\r?\n\r?\n/);
          pending = events.pop();
          for (const event of events) {
            const payload = event
              .split(/\r?\n/)
              .filter((s) => s.startsWith("data:"))
              .map((s) => s.slice(5).trimStart())
              .join("\n");
            if (!payload) continue;
            const message = JSON.parse(payload);
            if (message.id === id) {
              data = message;
              break;
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } else data = await jsonResponse(response);
    if (
      !isObject(data) ||
      data.jsonrpc !== "2.0" ||
      data.id !== id ||
      Object.hasOwn(data, "method") ||
      Object.hasOwn(data, "result") === Object.hasOwn(data, "error")
    )
      throw Error("Invalid SAH MCP response");
    if (Object.hasOwn(data, "error"))
      throw Error("SAH MCP error " + String(data.error?.code ?? "unknown"));
    if (!isObject(data.result)) throw Error("Invalid SAH MCP result");
    if (method === "initialize") this.session = session;
    return data.result;
  }
  async connect() {
    if (this.session) throw Error("MCP session is already connected");
    try {
      const r = await this.exchange("initialize", {
        protocolVersion: VERSION,
        capabilities: {},
        clientInfo: { name: "SAH Desktop Commander Bridge", version: "1.0.0" },
      });
      if (r.protocolVersion !== VERSION || !isObject(r.capabilities?.tools))
        throw Error("Unsupported SAH MCP protocol");
      await this.exchange("notifications/initialized", undefined, true);
      return r;
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async list() {
    const tools = [],
      names = new Set(),
      cursors = new Set();
    let cursor;
    for (let i = 0; i < 50; i++) {
      const result = await this.exchange("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw Error("Invalid MCP tool catalog");
      for (const tool of result.tools) {
        if (
          !isObject(tool) ||
          typeof tool.name !== "string" ||
          !TOOL_NAME.test(tool.name) ||
          !isObjectSchema(tool.inputSchema) ||
          (tool.outputSchema !== undefined && !isObjectSchema(tool.outputSchema)) ||
          names.has(tool.name)
        )
          throw Error("Invalid MCP tool catalog");
        names.add(tool.name);
        tools.push(tool);
      }
      if (result.nextCursor === undefined) return tools;
      if (
        typeof result.nextCursor !== "string" ||
        !result.nextCursor ||
        cursors.has(result.nextCursor)
      )
        throw Error("Invalid MCP cursor");
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    throw Error("MCP tool catalog too large");
  }
  async call(name, args, conversation) {
    if (
      typeof name !== "string" ||
      !TOOL_NAME.test(name) ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      Buffer.byteLength(JSON.stringify(args)) > 256 * 1024
    )
      throw Error("Invalid MCP tool call");
    // Never retry a mutating tool automatically. T3 owns task and result state.
    if (
      conversation !== undefined &&
      (typeof conversation !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(conversation))
    )
      throw Error("Invalid conversation key");
    return this.exchange("tools/call", {
      name,
      arguments: args,
      ...(conversation === undefined ? {} : { _meta: { "t3/conversation": conversation } }),
    });
  }
  async close() {
    if (!this.session) return;
    try {
      await this.guard();
      const response = await fetch(this.url, {
        method: "DELETE",
        headers: this.headers(),
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
    } catch {
    } finally {
      this.session = null;
    }
  }
}
