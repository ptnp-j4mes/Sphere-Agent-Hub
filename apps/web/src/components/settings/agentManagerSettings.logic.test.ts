import { describe, expect, it } from "vite-plus/test";
import { AGENT_TABS, parseAgentTab } from "./agentManagerSettings.logic";
import { SETTINGS_SECTION_LABELS, getSettingsSearchTargetScope } from "./settingsSearch";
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
