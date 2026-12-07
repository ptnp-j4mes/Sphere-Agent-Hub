import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { EXPECTED_HARNESS_TOOLS } from "./contract-fixture.ts";
import { captureNativeParityManifest } from "./native-parity.fixture.ts";

describe("Native MCP P0 reviewed contract", () => {
  const manifest = captureNativeParityManifest();

  it("preserves the versioned input, output and annotation contract", () => {
    const expected = JSON.parse(
      readFileSync(new URL("./native-parity.v1.json", import.meta.url), "utf8"),
    );
    expect(manifest).toEqual(expected);
    expect(manifest.tools.map((tool) => tool.name).sort()).toEqual([...EXPECTED_HARNESS_TOOLS]);
  });

  it("does not advertise autonomous loop or plugin operations absent from this baseline", () => {
    const names = new Set(manifest.tools.map((tool) => tool.name));
    expect(names.has("t3_agent_loop")).toBe(false);
    expect(names.has("t3_plugins_list")).toBe(false);
    expect(names.has("t3_plugins_load")).toBe(false);
  });
});
