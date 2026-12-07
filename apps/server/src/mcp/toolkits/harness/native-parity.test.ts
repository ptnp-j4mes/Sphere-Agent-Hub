import baseline from "./native-parity.v1.json" with { type: "json" };
import { describe, expect, it } from "vite-plus/test";
import { EXPECTED_HARNESS_TOOLS } from "./contract-fixture.ts";
import { captureNativeParityManifest } from "./native-parity.fixture.ts";

describe("Native MCP P0 reviewed contract", () => {
  const manifest = captureNativeParityManifest();

  it("preserves the versioned input, output and annotation contract", () => {
    expect(manifest).toEqual(baseline);
    expect(manifest.tools.map((tool) => tool.name).sort()).toEqual([...EXPECTED_HARNESS_TOOLS]);
  });

  it("does not advertise autonomous loop or plugin operations absent from this baseline", () => {
    const names = new Set<string>(manifest.tools.map((tool) => tool.name));
    expect(names.has("t3_agent_loop")).toBe(false);
    expect(names.has("t3_plugins_list")).toBe(false);
    expect(names.has("t3_plugins_load")).toBe(false);
  });
});
