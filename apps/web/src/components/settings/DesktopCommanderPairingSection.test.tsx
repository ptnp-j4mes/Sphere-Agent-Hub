import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ReactNode } from "react";
import { DesktopCommanderPairingSection } from "./DesktopCommanderPairingSection";

vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      {title}
      {children}
    </section>
  ),
  SettingsRow: ({
    title,
    description,
    control,
  }: {
    title: string;
    description: ReactNode;
    control: ReactNode;
  }) => (
    <div>
      {title}
      {description}
      {control}
    </div>
  ),
}));
vi.mock("../ui/button", () => ({
  Button: ({
    children,
    disabled,
    onClick,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onClick: () => void;
  }) => (
    <button disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}));
vi.mock("../ui/badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/input", () => ({ Input: (props: Record<string, unknown>) => <input {...props} /> }));

let renderer: ReactTestRenderer;
const initial = {
  enabled: true,
  endpointMatches: true,
  signedIn: false,
  endpoint: "http://127.0.0.1:3773/mcp",
  command: "bridge",
  pairing: { phase: "idle", cleanupFailed: false },
};
const button = (name: string) =>
  renderer.root.findAllByType("button").find((node) => node.props.children === name)!;
const codeInput = () =>
  renderer.root
    .findAllByType("input")
    .find((node) => node.props["aria-label"] === "DC one-time pairing code");
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("pairs the local DC bridge without touching the hosted pairing operation, then verifies MCP", async () => {
  let state = initial;
  const run = vi.fn(async (_: string, input?: Record<string, unknown>) => {
    if (input?.operation === "dc-bridge-start-sign-in") {
      state = { ...initial, pairing: { phase: "awaiting-approval", cleanupFailed: false } };
      return {
        ok: true,
        data: {
          code: "fixture-code",
          expiresAt: new Date(Date.now() + 300000).toISOString(),
          bridge: state,
        },
      };
    }
    if (input?.operation === "dc-bridge-test") return { ok: true, data: { toolCount: 12 } };
    return { ok: true, data: state };
  });
  const report = vi.fn();
  await act(async () => {
    renderer = create(<DesktopCommanderPairingSection run={run} report={report} />);
  });
  expect(button("Test DC connection").props.disabled).toBe(true);
  await act(async () => {
    await button("Pair Desktop Commander").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "dc-bridge-start-sign-in",
    params: { access: "approval-required" },
  });
  expect(codeInput()?.props.value).toBe("fixture-code");
  expect(button("Pair Desktop Commander").props.disabled).toBe(true);
  state = { ...initial, signedIn: true, pairing: { phase: "signed-in", cleanupFailed: false } };
  vi.useFakeTimers();
  // Remount to emulate revisiting Connections after the browser callback.
  await act(async () => {
    renderer.unmount();
    renderer = create(<DesktopCommanderPairingSection run={run} report={report} />);
  });
  expect(codeInput()).toBeUndefined();
  await act(async () => {
    await button("Test DC connection").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", { operation: "dc-bridge-test", params: {} });
  expect(JSON.stringify(renderer.toJSON())).toContain("12");
  expect(
    run.mock.calls.every(([, input]) => String(input?.operation).startsWith("dc-bridge-")),
  ).toBe(true);
  expect(report).not.toHaveBeenCalled();
});

it("does not reveal a pairing code when native confirmation is cancelled", async () => {
  const run = vi.fn(async (_: string, input?: Record<string, unknown>) =>
    input?.operation === "dc-bridge-status"
      ? { ok: true, data: initial }
      : { ok: true, cancelled: true },
  );
  await act(async () => {
    renderer = create(<DesktopCommanderPairingSection run={run} report={vi.fn()} />);
  });
  await act(async () => {
    await button("Pair Desktop Commander").props.onClick();
  });
  expect(codeInput()).toBeUndefined();
});
