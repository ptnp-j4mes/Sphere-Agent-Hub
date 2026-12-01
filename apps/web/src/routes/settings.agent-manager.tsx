import { createFileRoute } from "@tanstack/react-router";
import { AgentManagerSettings } from "../components/settings/AgentManagerSettings";
import { parseAgentTab } from "../components/settings/agentManagerSettings.logic";

export const Route = createFileRoute("/settings/agent-manager")({
  validateSearch: (raw: Record<string, unknown>) => ({ tab: parseAgentTab(raw.tab) }),
  component: AgentManagerRoute,
});
function AgentManagerRoute() {
  const { tab } = Route.useSearch();
  return <AgentManagerSettings tab={tab} />;
}
