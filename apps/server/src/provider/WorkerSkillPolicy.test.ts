import { describe, expect, it } from "vite-plus/test";
import { workerSkillInstructions, withWorkerSkillInstructions } from "./WorkerSkillPolicy.ts";

describe("skill-aware Luna task guidance", () => {
  it("directs a Luna worker to discover and select skills before execution", () => {
    const policy = workerSkillInstructions();
    expect(policy).toContain("available skill metadata");
    expect(policy).toContain("Before technical work");
    expect(policy).toContain("find-skills");
    expect(policy).toContain("Karpathy");
    expect(policy).toContain("Never install");
  });
  it("does not mistake installed skills for actual tool usage", () => {
    const policy = workerSkillInstructions();
    expect(policy).toContain("evidence of actual usage");
    expect(policy).toContain("not installed");
    expect(policy).toContain("not available");
  });
  it("keeps task payload intact and attaches compact guidance exactly once", () => {
    const result = withWorkerSkillInstructions("Inspect the feed API.");
    expect(result).toContain("Inspect the feed API.");
    expect(result.match(/## Worker Skill Selection/g)).toHaveLength(1);
    expect(withWorkerSkillInstructions(result)).toBe(result);
  });
});
