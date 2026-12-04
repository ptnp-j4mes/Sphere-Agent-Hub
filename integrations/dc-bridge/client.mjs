/** MCP Streamable HTTP client limited to the approved local T3 resource. */
import { endpoint } from "./state.mjs";
const VERSION = "2025-06-18";
const MAX_RESPONSE = 8 * 1024 * 1024;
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
        if (total > limit) throw Error("T3 response exceeds bridge limit");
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
      throw Error("T3 OAuth session expired or revoked; sign in again");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("T3 MCP HTTP " + response.status);
    }
    const session = response.headers.get("mcp-session-id");
    if (session) this.session = session;
    if (notification) {
      await response.body?.cancel();
      return;
    }
    let data;
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      let pending = "",
        total = 0;
      try {
        while (!data) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_RESPONSE) throw Error("T3 response exceeds bridge limit");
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
    if (!data || data.jsonrpc !== "2.0" || data.id !== id) throw Error("Invalid T3 MCP response");
    if (data.error) throw Error("T3 MCP error " + String(data.error.code ?? "unknown"));
    if (!Object.hasOwn(data, "result")) throw Error("Missing T3 MCP result");
    return data.result;
  }
  async connect() {
    const r = await this.exchange("initialize", {
      protocolVersion: VERSION,
      capabilities: {},
      clientInfo: { name: "T3 Desktop Commander Bridge", version: "1.0.0" },
    });
    if (r.protocolVersion !== VERSION || !r.capabilities?.tools)
      throw Error("Unsupported T3 MCP protocol");
    await this.exchange("notifications/initialized", undefined, true);
    return r;
  }
  async list() {
    const tools = [],
      cursors = new Set();
    let cursor;
    for (let i = 0; i < 50; i++) {
      const result = await this.exchange("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw Error("Invalid MCP tool catalog");
      tools.push(...result.tools);
      if (!result.nextCursor) return tools;
      if (typeof result.nextCursor !== "string" || cursors.has(result.nextCursor))
        throw Error("Invalid MCP cursor");
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    throw Error("MCP tool catalog too large");
  }
  async call(name, args, conversation) {
    if (
      typeof name !== "string" ||
      !/^[a-zA-Z0-9_.-]{1,128}$/.test(name) ||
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
