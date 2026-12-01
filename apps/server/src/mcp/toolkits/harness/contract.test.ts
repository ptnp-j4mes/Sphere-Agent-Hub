import { describe, expect, it } from "vite-plus/test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import { EXPECTED_HARNESS_TOOLS, harnessInputs } from "./contract-fixture.ts";
describe("Standalone Harness MCP public contracts", () => {
  const inputs = harnessInputs();
  it("keeps the complete reviewed catalog with no duplicate names", () => {
    expect(inputs.map((x) => x.name).sort()).toEqual([...EXPECTED_HARNESS_TOOLS]);
  });
  for (const { name, schema, input } of inputs) {
    it(name + " accepts a schema-valid input and rejects wrong root/required types", () => {
      const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
      expect(validate(input).valid).toBe(true);
      expect(validate(null).valid).toBe(false);
      for (const key of Object.keys(input)) {
        const missing = { ...input };
        delete missing[key];
        expect(validate(missing).valid, key + " required").toBe(false);
      }
    });
  }
});
