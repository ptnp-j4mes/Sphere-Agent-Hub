import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it } from "vite-plus/test";
import { isTrustedManagerRenderer, registerNativeManagerRenderer } from "./DesktopNativeRemote.ts";
describe("Agent Manager desktop sender policy", () => {
  it("allows only the registered main-frame Agent Hub settings hash route", () => {
    const frame = { url: "t3code://app/#/settings/agent-manager?tab=skills" };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    expect(isTrustedManagerRenderer(event)).toBe(false);
    registerNativeManagerRenderer(sender as unknown as WebContents);
    expect(isTrustedManagerRenderer(event)).toBe(true);
    for (const url of [
      "https://app/#/settings/agent-manager",
      "t3code://evil/#/settings/agent-manager",
      "t3code://app/#/settings/general",
      "t3code://app/#/settings/agent-manager-evil",
      "t3code://app/other#/settings/agent-manager",
      "t3code-dev://app/#/settings/agent-manager",
    ]) {
      frame.url = url;
      expect(isTrustedManagerRenderer(event), url).toBe(false);
    }
    const history = (operation: string) => ({ action: "manager", input: { operation } });
    frame.url = "t3code://app/";
    expect(isTrustedManagerRenderer(event, history("conversation-list"))).toBe(true);
    expect(isTrustedManagerRenderer(event, { action: "grant-full-access" })).toBe(false);
    frame.url = "t3code://app/#/";
    expect(isTrustedManagerRenderer(event, history("conversation-list"))).toBe(true);
    expect(isTrustedManagerRenderer(event, history("conversation-get"))).toBe(true);
    expect(isTrustedManagerRenderer(event, history("conversation-delete"))).toBe(true);
    expect(isTrustedManagerRenderer(event, history("conversation-unknown"))).toBe(false);
    expect(isTrustedManagerRenderer(event, history("checkpoint-restore"))).toBe(false);
    for (const op of [
      "native-pairing-status",
      "native-central-mcp-check",
      "native-pairing-open",
      "native-pairing-code",
      "native-managed-start",
      "native-managed-stop",
      "native-tool-groups",
      "native-tool-groups-save",
    ]) {
      expect(isTrustedManagerRenderer(event, history(op))).toBe(false);
    }
    expect(isTrustedManagerRenderer(event, { action: "grant-full-access" })).toBe(false);
    expect(
      isTrustedManagerRenderer(
        { ...event, senderFrame: { url: frame.url } } as IpcMainInvokeEvent,
        history("conversation-list"),
      ),
    ).toBe(false);
    frame.url = "https://app/#/";
    expect(isTrustedManagerRenderer(event, history("conversation-list"))).toBe(false);
    frame.url = "t3code://app/#/settings/general";
    expect(isTrustedManagerRenderer(event, history("conversation-list"))).toBe(false);
    frame.url = "t3code://app/#/settings/agent-manager?tab=mcp";
    expect(
      isTrustedManagerRenderer({ ...event, senderFrame: { url: frame.url } } as IpcMainInvokeEvent),
    ).toBe(false);
    expect(isTrustedManagerRenderer(event)).toBe(true);
  });
});

describe("Connections route capability boundary", () => {
  it("allows connection operations only on the trusted main frame", () => {
    const frame = { url: "t3code://app/#/settings/connections" };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    const request = (operation: string) => ({
      action: "manager",
      input: { operation, params: {} },
    });
    expect(isTrustedManagerRenderer(event, request("native-pairing-code"))).toBe(false);
    registerNativeManagerRenderer(sender as unknown as WebContents);
    for (const op of [
      "overview",
      "native-pairing-status",
      "native-central-mcp-check",
      "native-pairing-open",
      "native-pairing-code",
      "native-managed-start",
      "native-managed-stop",
      "native-tool-groups",
      "native-tool-groups-save",
      "dc-bridge-status",
      "dc-bridge-enable",
      "dc-bridge-disable",
      "dc-bridge-start-sign-in",
      "dc-bridge-cancel-sign-in",
      "dc-bridge-test",
      "mcp",
      "mcp-save",
      "mcp-remove",
      "mcp-reset",
      "diagnostics",
      "mcp-probe",
    ]) {
      expect(isTrustedManagerRenderer(event, request(op)), op).toBe(true);
    }
    for (const action of [
      "status",
      "clients",
      "grant",
      "grant-full-access",
      "revoke",
      "close-dc",
    ]) {
      expect(isTrustedManagerRenderer(event, { action }), action).toBe(true);
    }
    for (const op of [
      "conversation-list",
      "checkpoint-restore",
      "hooks-save",
      "autonomy-save",
      "unknown",
    ]) {
      expect(isTrustedManagerRenderer(event, request(op)), op).toBe(false);
    }
    for (const action of ["pick", "configure", "create", "step", "share", "cancel", "get"]) {
      expect(isTrustedManagerRenderer(event, { action }), action).toBe(false);
    }
    expect(isTrustedManagerRenderer(event)).toBe(false);
    expect(
      isTrustedManagerRenderer(
        { ...event, senderFrame: { url: frame.url } } as IpcMainInvokeEvent,
        request("native-pairing-code"),
      ),
    ).toBe(false);
    for (const url of [
      "t3code://app/#/settings/connections-evil",
      "t3code://app/#/settings/connections/other",
      "https://app/#/settings/connections",
      "t3code://evil/#/settings/connections",
      "t3code://app/#/settings/general",
    ]) {
      frame.url = url;
      expect(isTrustedManagerRenderer(event, request("native-pairing-code")), url).toBe(false);
    }
  });
});
