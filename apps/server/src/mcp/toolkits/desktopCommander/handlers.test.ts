import { describe, expect, it } from "@effect/vitest";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { desktopCommanderConfig } from "./handlers.ts";

const scope = {
  client: { sessionId: "approved-client", label: "test-client", access: "read-only" },
  thread: undefined,
  capabilities: new Set(["orchestration"]),
} as unknown as McpInvocationScope;
const env = {
  T3_AGENT_HUB_DC_ENABLED: "1",
  T3_AGENT_HUB_DC_NODE: "/usr/bin/node",
  T3_AGENT_HUB_DC_BRIDGE: "/trusted/bridge.mjs",
  T3_AGENT_HUB_DC_ROOT: "/trusted/export",
  T3_AGENT_HUB_DC_CLIENT_SESSION: "approved-client",
};
const absolute = (value: string) => value.startsWith("/");
describe("Desktop Commander authorization", () => {
  it("allows only the explicit client grant with absolute host paths", () => {
    expect(desktopCommanderConfig(scope, env, absolute)).toEqual({
      node: "/usr/bin/node",
      bridge: "/trusted/bridge.mjs",
      root: "/trusted/export",
    });
  });
  it("fails closed on disabled, missing, relative, or mismatched settings", () => {
    for (const patch of [
      { T3_AGENT_HUB_DC_ENABLED: "0" },
      { T3_AGENT_HUB_DC_CLIENT_SESSION: "another-client" },
      { T3_AGENT_HUB_DC_CLIENT_SESSION: "" },
      { T3_AGENT_HUB_DC_NODE: "node" },
      { T3_AGENT_HUB_DC_BRIDGE: "bridge.mjs" },
      { T3_AGENT_HUB_DC_ROOT: "" },
    ]) {
      expect(desktopCommanderConfig(scope, { ...env, ...patch }, absolute)).toBeUndefined();
    }
    expect(desktopCommanderConfig({ ...scope, client: undefined }, env, absolute)).toBeUndefined();
    expect(
      desktopCommanderConfig({ ...scope, capabilities: new Set() }, env, absolute),
    ).toBeUndefined();
  });
});
