import { createFileRoute, Navigate } from "@tanstack/react-router";
import { AgentManagerSettings } from "../components/settings/AgentManagerSettings";
import { parseAgentTab, isConnectionTab } from "../components/settings/agentManagerSettings.logic";

export const Route = createFileRoute("/settings/agent-manager")({
  validateSearch: (raw: Record<string, unknown>) => ({ tab: parseAgentTab(raw.tab) }),
  component: AgentManagerRoute,
});
function AgentManagerRoute() {
  const { tab } = Route.useSearch();
  if (isConnectionTab(tab)) return <Navigate to="/settings/connections" replace />;
  return <AgentManagerSettings tab={tab} />;
}
