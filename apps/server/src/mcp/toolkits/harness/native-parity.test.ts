import previous from "./native-parity.v1.json" with { type: "json" };
import previousV2 from "./native-parity.v2.json" with { type: "json" };
import baseline from "./native-parity.v3.json" with { type: "json" };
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
    const normalizeBackwardCompatibleInput = (schema: unknown): unknown => {
      if (Array.isArray(schema)) return schema.map(normalizeBackwardCompatibleInput);
      if (typeof schema !== "object" || schema === null) return schema;
      const value = schema as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => {
          if (key === "includeHidden" && typeof field === "object" && field !== null) {
            return [
              key,
              {
                anyOf: [{ type: "boolean" }, { type: "null" }],
              },
            ];
          }
          return [key, normalizeBackwardCompatibleInput(field)];
        }),
      );
    };
    const inputFields = new Set(["clientRequestId", "waitMs", "includeHistorical"]);
    const outputFields = new Set(["revision", "recoveryState", "historical", "agentProgress"]);
    const priorOutputs: Record<string, unknown> = previous.outputSchemas;
    expect(manifest.tools.length).toBeGreaterThanOrEqual(previous.tools.length);
    for (const old of previous.tools) {
      const current = manifest.tools.find((tool) => tool.name === old.name);
      expect(current, old.name).toBeDefined();
      if (!current) throw Error("Missing V1 tool: " + old.name);
      expect(current.annotations, old.name).toEqual(old.annotations);
      expect(
        normalizeBackwardCompatibleInput(removeAdditions(current.inputSchema, inputFields)),
        old.name,
      ).toEqual(normalizeBackwardCompatibleInput(removeAdditions(old.inputSchema, inputFields)));
      expect(
        removeAdditions(manifest.outputSchemas[current.outputSchemaId], outputFields),
        old.name,
      ).toEqual(removeAdditions(priorOutputs[old.outputSchemaId], outputFields));
    }
  });

  it("P5 preserves all V2 tool inputs and annotations; output changes are optional progress metadata", () => {
    const priorOutputs: Record<string, unknown> = previousV2.outputSchemas;
    const stripProgress = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stripProgress);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          k,
          k === "properties" && v && typeof v === "object"
            ? Object.fromEntries(
                Object.entries(v)
                  .filter(([name]) => name !== "agentProgress")
                  .map(([name, spec]) => [name, stripProgress(spec)]),
              )
            : stripProgress(v),
        ]),
      );
    };
    const normalizeV2Input = (schema: unknown): unknown => {
      if (Array.isArray(schema)) return schema.map(normalizeV2Input);
      if (typeof schema !== "object" || schema === null) return schema;
      const value = schema as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => {
          if (key === "includeHidden" && typeof field === "object" && field !== null) {
            return [key, { anyOf: [{ type: "boolean" }, { type: "null" }] }];
          }
          return [key, normalizeV2Input(field)];
        }),
      );
    };
    for (const old of previousV2.tools) {
      const current = manifest.tools.find((tool) => tool.name === old.name);
      expect(current, old.name).toBeDefined();
      if (!current) throw Error("Missing V2 tool " + old.name);
      expect(normalizeV2Input(current.inputSchema), old.name).toEqual(
        normalizeV2Input(old.inputSchema),
      );
      expect(current.annotations, old.name).toEqual(old.annotations);
      expect(stripProgress(manifest.outputSchemas[current.outputSchemaId]), old.name).toEqual(
        priorOutputs[old.outputSchemaId],
      );
    }
    expect(manifest.tools.length - previousV2.tools.length).toBe(7);
  });
  it("advertises the bounded P5 operations, not arbitrary executable plugin loading", () => {
    const names = new Set<string>(manifest.tools.map((tool) => tool.name));
    for (const name of [
      "t3_agent_loop",
      "t3_subagents_run",
      "t3_context_compact",
      "t3_context_read",
      "t3_plugins_list",
      "t3_plugin_run",
      "t3_workflow_run",
    ])
      expect(names.has(name), name).toBe(true);
    expect(names.has("t3_plugins_load")).toBe(false);
  });
});
