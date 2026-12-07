import previous from "./native-parity.v1.json" with { type: "json" };
import baseline from "./native-parity.v2.json" with { type: "json" };
import { describe, expect, it } from "vite-plus/test";
import { EXPECTED_HARNESS_TOOLS } from "./contract-fixture.ts";
import { captureNativeParityManifest } from "./native-parity.fixture.ts";

describe("Native MCP versioned contract", () => {
  const manifest = captureNativeParityManifest();

  it("preserves the versioned input, output and annotation contract", () => {
    expect(manifest).toEqual(baseline);
    expect(manifest.tools.map((tool) => tool.name).sort()).toEqual([...EXPECTED_HARNESS_TOOLS]);
  });

  it("P3 retains all V1 required inputs, outputs and tool annotations", () => {
    const removeAdditions = (schema: unknown, additions: Set<string>): unknown => {
      if (Array.isArray(schema)) return schema.map((item) => removeAdditions(item, additions));
      if (typeof schema !== "object" || schema === null) return schema;
      const value = schema as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(value)) {
        if (key === "properties" && typeof field === "object" && field !== null) {
          const props = Object.entries(field).filter(([name]) => !additions.has(name));
          if (props.length)
            result[key] = Object.fromEntries(
              props.map(([name, spec]) => [name, removeAdditions(spec, additions)]),
            );
        } else result[key] = removeAdditions(field, additions);
      }
      // Former no-argument tools now accept the two optional admission fields.
      if (value.type === "object" && !result.properties && !result.required)
        delete result.additionalProperties;
      return result;
    };
    const inputFields = new Set(["clientRequestId", "waitMs", "includeHistorical"]);
    const outputFields = new Set(["revision", "recoveryState", "historical"]);
    const priorOutputs: Record<string, unknown> = previous.outputSchemas;
    expect(manifest.tools).toHaveLength(previous.tools.length);
    for (const old of previous.tools) {
      const current = manifest.tools.find((tool) => tool.name === old.name);
      expect(current, old.name).toBeDefined();
      if (!current) throw Error("Missing V1 tool: " + old.name);
      expect(current.annotations, old.name).toEqual(old.annotations);
      expect(removeAdditions(current.inputSchema, inputFields), old.name).toEqual(
        removeAdditions(old.inputSchema, inputFields),
      );
      expect(
        removeAdditions(manifest.outputSchemas[current.outputSchemaId], outputFields),
        old.name,
      ).toEqual(removeAdditions(priorOutputs[old.outputSchemaId], outputFields));
    }
  });

  it("does not advertise autonomous loop or plugin operations absent from this baseline", () => {
    const names = new Set<string>(manifest.tools.map((tool) => tool.name));
    expect(names.has("t3_agent_loop")).toBe(false);
    expect(names.has("t3_plugins_list")).toBe(false);
    expect(names.has("t3_plugins_load")).toBe(false);
  });
});
