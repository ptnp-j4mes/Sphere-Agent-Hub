import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { CodexSettings } from "./settings.ts";

const decode = Schema.decodeUnknownSync(CodexSettings);
const encode = Schema.encodeSync(CodexSettings);

describe("Codex native team settings", () => {
  it("keeps native teams opt-in for existing provider instances", () => {
    expect(decode({}).nativeTeamEnabled).not.toBe(true);
    expect(decode({}).nativeTeamWorkerModel).toBeUndefined();
  });

  it("keeps auto delegation off until explicitly enabled", () => {
    expect(decode({}).nativeTeamAutoDelegate).not.toBe(true);
  });

  it("persists auto delegation for enabled teams", () => {
    const result = decode({
      nativeTeamEnabled: true,
      nativeTeamAutoDelegate: true,
      nativeTeamWorkerModel: "gpt-6-luna",
    });
    expect(result.nativeTeamAutoDelegate).toBe(true);
    expect(encode(result).nativeTeamAutoDelegate).toBe(true);
  });

  it("retains the configured worker model without changing the parent model", () => {
    const result = decode({
      nativeTeamEnabled: true,
      nativeTeamWorkerModel: "worker-model-from-catalog",
      nativeTeamWorkerEffort: "high",
      launchArgs: "--verbose",
    });
    expect(result).toMatchObject({
      nativeTeamEnabled: true,
      nativeTeamWorkerModel: "worker-model-from-catalog",
      nativeTeamWorkerEffort: "high",
      launchArgs: "--verbose",
    });
  });

  it.each(["max", "invalid"])("rejects unsupported worker effort %s", (effort) => {
    expect(() => decode({ nativeTeamWorkerEffort: effort })).toThrow();
  });

  it("round-trips disabling without losing the chosen model", () => {
    const result = decode({ nativeTeamEnabled: false, nativeTeamWorkerModel: "worker" });
    expect(encode(result)).toMatchObject({
      nativeTeamEnabled: false,
      nativeTeamWorkerModel: "worker",
    });
  });
});
