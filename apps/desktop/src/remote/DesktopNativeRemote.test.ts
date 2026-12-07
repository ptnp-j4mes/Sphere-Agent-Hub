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
    for (const op of ["native-pairing-status", "native-pairing-open", "native-pairing-code"]) {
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
