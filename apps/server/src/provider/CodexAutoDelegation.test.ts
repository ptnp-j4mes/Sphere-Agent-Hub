import { describe, expect, it } from "vite-plus/test";
import { nativeTeamInstructions } from "./CodexNativeTeam.ts";

const team = {
  nativeTeamEnabled: true,
  nativeTeamAutoDelegate: true,
  nativeTeamWorkerModel: "gpt-6-luna",
  nativeTeamWorkerEffort: "medium" as const,
};

describe("Codex Auto Delegation policy", () => {
  it("is absent when native teams or auto delegation are disabled", () => {
    expect(
      nativeTeamInstructions({ ...team, nativeTeamEnabled: false }, "default"),
    ).toBeUndefined();
    const manual =
      nativeTeamInstructions({ ...team, nativeTeamAutoDelegate: false }, "default") ?? "";
    expect(manual).not.toContain("Auto Delegation Mode");
  });

  it("starts with one Luna worker for nontrivial repo tasks, not repeat Sol exploration", () => {
    const instructions = nativeTeamInstructions(team, "default") ?? "";
    expect(instructions).toContain("Auto Delegation Mode");
    expect(instructions).toContain("gpt-6-luna");
    expect(instructions).toContain("one Luna");
    expect(instructions).toContain("before broad source exploration");
    expect(instructions).toContain("two readers");
    expect(instructions).toContain("small tasks");
  });

  it("requires compact task contracts, actual child evidence, and controlled repair", () => {
    const instructions = nativeTeamInstructions(team, "default") ?? "";
    expect(instructions).toContain("Task Contract");
    expect(instructions).toContain("allowed paths");
    expect(instructions).toContain("file:line");
    expect(instructions).toContain("verification results");
    expect(instructions).toContain("no native child");
    expect(instructions).toContain("Do not invent");
    expect(instructions).toContain("focused repair");
    expect(instructions).toContain("explicit human approval");
  });

  it("selects pstack skills without a second orchestrator and reports observable use", () => {
    const instructions = nativeTeamInstructions(team, "default") ?? "";
    expect(instructions).toContain("pstack:how");
    expect(instructions).toContain("pstack:why");
    expect(instructions).toContain("pstack:blast-radius");
    expect(instructions).toContain("pstack:interrogate");
    expect(instructions).toContain("pstack:typescript-best-practices");
    expect(instructions).toContain("skill actually loaded");
    expect(instructions).toContain("not an independent pstack agent");
    expect(instructions).toContain("No pstack skill used");
  });

  it("uses adaptive Superpowers planning after evidence, not a mandatory full plan for every task", () => {
    const instructions = nativeTeamInstructions(team, "default") ?? "";
    expect(instructions).toContain("Adaptive Superpowers Planning");
    expect(instructions).toContain("small, bounded tasks");
    expect(instructions).toContain("after Luna evidence");
    expect(instructions).toContain("repository rules");
    expect(instructions).not.toContain("Use installed Superpowers planning skills in the root.");
  });

  it("uses compact handoffs and reuses completed research and plans rather than consuming Sol context again", () => {
    const instructions = nativeTeamInstructions(team, "default") ?? "";
    expect(instructions).toContain("do not replay the full transcript");
    expect(instructions).toContain("reuse prior accepted plans");
    expect(instructions).toContain("verify critical evidence");
    expect(instructions).toContain("measured usage");
  });

  it("keeps planning conditional for native teams that disable auto delegation", () => {
    const instructions =
      nativeTeamInstructions({ ...team, nativeTeamAutoDelegate: false }, "default") ?? "";
    expect(instructions).toContain("Adaptive Superpowers Planning");
    expect(instructions).not.toContain("Use installed Superpowers planning skills in the root.");
  });

  it("never authorizes implementation in Plan mode", () => {
    const instructions = nativeTeamInstructions(team, "plan") ?? "";
    expect(instructions).toContain("Auto Delegation Mode");
    expect(instructions).toContain("neither root nor children may implement");
    expect(instructions).toContain("wait for explicit human approval");
  });
});
