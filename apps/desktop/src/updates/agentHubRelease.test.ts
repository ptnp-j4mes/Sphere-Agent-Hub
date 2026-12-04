// @effect-diagnostics nodeBuiltinImport:off -- Real disposable job-journal fixtures.
import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentHubPrivateFeed,
  checkAgentHubJobsBeforeInstall,
  matchesAgentHubBrand,
} from "./agentHubRelease.ts";

describe("Agent Hub private updater", () => {
  const feed = {
    provider: "github",
    owner: "owner",
    repo: "private-repo",
    private: "true",
    channel: "latest",
  };
  it("accepts only explicit private GitHub configuration without embedded credentials", () => {
    expect(agentHubPrivateFeed(feed)).toEqual({ ...feed, private: true });
    for (const extra of [
      { private: "false" },
      { provider: "generic" },
      { channel: "nightly" },
      { token: "fixture" },
      { host: "evil.example" },
      { owner: "../owner" },
    ])
      expect(agentHubPrivateFeed({ ...feed, ...extra })).toBeNull();
  });
  it("isolates upstream and Agent Hub update versions in both directions", () => {
    const current = "0.0.45-agenthub.20261204.4";
    expect(matchesAgentHubBrand(current, "0.0.45-agenthub.20261204.5")).toBe(true);
    expect(matchesAgentHubBrand(current, "0.0.46")).toBe(false);
    expect(matchesAgentHubBrand(current, "0.0.46-nightly.20261204.1")).toBe(false);
    expect(matchesAgentHubBrand(current, "0.0.46-agenthub.bad")).toBe(false);
    expect(matchesAgentHubBrand("0.0.46", current)).toBe(false);
    expect(matchesAgentHubBrand("0.0.46", "0.0.47")).toBe(true);
  });
  it("blocks pending, post-processing, malformed and unsafe journals before restart", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-hub-release-"));
    const directory = join(base, "agent-hub", "harness", "jobs");
    const job = join(directory, "11111111-2222-4333-8444-555555555555.json");
    try {
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(true);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      for (const phase of [
        "queued",
        "running",
        "awaiting_remote_plan",
        "awaiting_approval",
        "unknown",
      ]) {
        writeFileSync(job, JSON.stringify({ phase }), { mode: 0o600 });
        expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
      }
      writeFileSync(job, JSON.stringify({ phase: "completed", postPending: true }));
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
      for (const phase of ["completed", "failed", "blocked", "rejected", "cancelled"]) {
        writeFileSync(job, JSON.stringify({ phase }));
        expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(true);
      }
      writeFileSync(job, "not-json");
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
      rmSync(job);
      symlinkSync("/dev/null", job);
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
