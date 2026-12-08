import { describe, expect, it } from "vite-plus/test";
import { AGENT_TABS, parseAgentTab, isConnectionTab } from "./agentManagerSettings.logic";
import {
  SETTINGS_SECTION_LABELS,
  getSettingsSearchTargetScope,
  SETTINGS_SEARCH_ITEMS,
} from "./settingsSearch";
import { SETTINGS_DEVICE_ONLY_PATHS } from "./SettingsScopeSentence";
describe("Agent Manager integrated route", () => {
  it("supports every native management section and rejects invalid route inputs", () => {
    for (const tab of AGENT_TABS) expect(parseAgentTab(tab)).toBe(tab);
    for (const bad of [null, undefined, "other", ["skills"], {}, "../runtime"])
      expect(parseAgentTab(bad)).toBe("overview");
  });
  it("uses the device-local Settings navigation and search scope", () => {
    expect(SETTINGS_SECTION_LABELS["/settings/agent-manager"]).toBe("Agent Manager");
    expect(SETTINGS_DEVICE_ONLY_PATHS.has("/settings/agent-manager")).toBe(true);
    expect(getSettingsSearchTargetScope("agent-manager")?.scope).toBeNull();
  });
});

describe("Connection settings navigation", () => {
  it("preserves old MCP and diagnostic deep links while moving them out of runtime settings", () => {
    expect(isConnectionTab(parseAgentTab("mcp"))).toBe(true);
    expect(isConnectionTab(parseAgentTab("diagnostics"))).toBe(true);
    for (const tab of [
      "runtime",
      "observability",
      "conversations",
      "skills",
      "tasks",
      "overview",
    ]) {
      expect(isConnectionTab(parseAgentTab(tab))).toBe(false);
    }
  });
  it("routes MCP pairing, gateway, remote grants, server management and health search results to Connections", () => {
    for (const id of [
      "mcp-pairing",
      "mcp-tool-groups",
      "mcp-access-gateway",
      "mcp-remote-access",
      "agent-mcp-servers",
      "agent-mcp-health",
    ]) {
      const item = SETTINGS_SEARCH_ITEMS.find((item) => item.id === id);
      expect(item).toMatchObject({
        id,
        to: "/settings/connections",
        desktopOnly: true,
        agentHubOnly: true,
      });
    }
  });
});
