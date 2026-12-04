// @effect-diagnostics nodeBuiltinImport:off -- Real disposable job-journal fixtures.
import { describe, expect, it } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  agentHubPublicFeed,
  checkAgentHubJobsBeforeInstall,
  matchesAgentHubBrand,
} from "./agentHubRelease.ts";

describe("Agent Hub public updater", () => {
  const feed = {
    provider: "github",
    owner: "ptnp-j4mes",
    repo: "T3-Agent-Hub",
    channel: "latest",
  };
  it("accepts only public GitHub configuration without embedded credentials", () => {
    expect(agentHubPublicFeed(feed)).toEqual({ ...feed, private: false });
    expect(agentHubPublicFeed({ ...feed, private: "false" })).toEqual({ ...feed, private: false });
    for (const extra of [
      { private: "true" },
      { private: "invalid" },
      { provider: "generic" },
      { channel: "nightly" },
      { token: "fixture" },
      { host: "evil.example" },
      { protocol: "http" },
      { owner: "../owner" },
    ])
      expect(agentHubPublicFeed({ ...feed, ...extra })).toBeNull();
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
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-hub-release-"));
    const directory = NodePath.join(base, "agent-hub", "harness", "jobs");
    const job = NodePath.join(directory, "11111111-2222-4333-8444-555555555555.json");
    try {
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(true);
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      for (const phase of [
        "queued",
        "running",
        "awaiting_remote_plan",
        "awaiting_approval",
        "unknown",
      ]) {
        NodeFS.writeFileSync(job, JSON.stringify({ phase }), { mode: 0o600 });
        expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
      }
      NodeFS.writeFileSync(job, JSON.stringify({ phase: "completed", postPending: true }));
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
      for (const phase of ["completed", "failed", "blocked", "rejected", "cancelled"]) {
        NodeFS.writeFileSync(job, JSON.stringify({ phase }));
        expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(true);
      }
      NodeFS.writeFileSync(job, "not-json");
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
      NodeFS.rmSync(job);
      NodeFS.symlinkSync("/dev/null", job);
      expect(checkAgentHubJobsBeforeInstall(base).allowed).toBe(false);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
    }
  });
});
