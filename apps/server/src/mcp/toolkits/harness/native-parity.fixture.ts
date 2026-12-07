// Versioned baseline of the public Standalone Harness MCP contract.
import { createHash } from "node:crypto";
import * as Context from "effect/Context";
import { Tool } from "effect/ai";
import { HarnessToolkit } from "./tools.ts";

export function captureNativeParityManifest() {
  const outputSchemas: Record<string, unknown> = {};
  const tools = Object.values(HarnessToolkit.tools)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((tool) => {
      const output = Tool.getJsonSchemaFromSchema(tool.successSchema);
      const outputSchemaId = createHash("sha256").update(JSON.stringify(output)).digest("hex");
      outputSchemas[outputSchemaId] = output;
      return {
        name: tool.name,
        inputSchema: Tool.getJsonSchema(tool),
        outputSchemaId,
        annotations: {
          readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
          destructiveHint: Context.get(tool.annotations, Tool.Destructive),
          idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
          openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
        },
      };
    });
  return { manifestVersion: 1, protocolVersion: "2025-06-18", tools, outputSchemas };
}
