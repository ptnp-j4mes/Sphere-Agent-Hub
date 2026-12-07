export const AGENT_TABS = [
  "overview",
  "runtime",
  "autonomy",
  "skills",
  "hooks",
  "mcp",
  "conversations",
  "context",
  "tasks",
  "checkpoints",
  "worktrees",
  "audit",
  "diagnostics",
  "observability",
] as const;
export type AgentTab = (typeof AGENT_TABS)[number];
export function parseAgentTab(value: unknown): AgentTab {
  return AGENT_TABS.find((tab) => tab === value) ?? "overview";
}
