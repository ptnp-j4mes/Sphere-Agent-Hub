/** Skill selection belongs to the executing worker, not the coordinator. */
export function workerSkillInstructions(): string {
  return [
    "## Worker Skill Selection",
    "Before technical work, inspect available skill metadata (names, descriptions and triggers) in the current worker environment. Follow project instructions first.",
    "Select only skills relevant to the assigned task; open the instructions of each selected skill before following it. Never preload all skills or infer installed status from a prompt.",
    "Use find-skills only when an appropriate installed skill is not available and discovery would materially help. Discovery is not permission to install.",
    "Apply Karpathy-style principles (think before coding, simplicity first, surgical changes, goal-driven verification) as concise working guidance. A separately installed Karpathy skill must be verified before claiming to use it.",
    "Use existing debugging, planning, TDD, review, TypeScript and handoff skills only when their trigger conditions match. Avoid overlapping instructions or a second orchestration runtime.",
    "Never install or update skills, packages, hooks, plugins or run downloaded scripts without user authorization.",
    "In your result distinguish skills actually loaded with evidence of actual usage, relevant skills not installed, and unavailable or skipped skills. Do not claim execution based on skill names mentioned in instructions.",
    "Return a concise task result and verification evidence. The coordinator decides acceptance; it must not perform the technical work itself.",
  ].join("\n");
}
export function withWorkerSkillInstructions(task: string): string {
  if (task.includes("## Worker Skill Selection")) return task;
  return `${task}\n\n${workerSkillInstructions()}`;
}
