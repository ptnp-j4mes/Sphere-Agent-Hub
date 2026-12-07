// Use the upstream server without its desktop installer, cloud relay, or
// index.ts Chrome pre-download / onboarding hooks.
import { server } from "@wonderwhy-er/desktop-commander/dist/server.js";
import { toolArgSchemas } from "@wonderwhy-er/desktop-commander/dist/tools/schemas.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// The pinned DC 0.3.5 server uses a Zod 3 schema converter, but our security
// override installs Zod 4. Preserve upstream discovery visibility, annotations
// and descriptions while repairing only malformed input schemas at the wire
// boundary. Never alter tools/call, grant checks, or the pinned dependencies.
class DcCatalogTransport extends StdioServerTransport {
  send(message) {
    if (!Array.isArray(message?.result?.tools)) return super.send(message);
    try {
      const tools = message.result.tools.map((tool) => {
        if (tool.inputSchema?.type === "object") return tool;
        if (!Object.hasOwn(toolArgSchemas, tool.name)) throw Error("Unknown DC tool schema");
        const inputSchema = toolArgSchemas[tool.name].toJSONSchema({
          io: "input",
          target: "draft-7",
        });
        if (inputSchema.type !== "object") throw Error("Invalid DC tool schema");
        return { ...tool, inputSchema };
      });
      return super.send({ ...message, result: { ...message.result, tools } });
    } catch {
      return super.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32603, message: "Desktop Commander tool catalog unavailable" },
      });
    }
  }
}

await server.connect(new DcCatalogTransport());
