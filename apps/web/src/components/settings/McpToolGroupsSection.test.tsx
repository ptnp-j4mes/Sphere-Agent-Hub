import { act } from "react";
import type { ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { McpToolGroupsSection } from "./McpToolGroupsSection";
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
vi.mock("../ui/button", () => ({
  Button: ({
    children,
    ...props
  }: {
    children: ReactNode;
    disabled?: boolean;
    onClick: () => void;
  }) => <button {...props}>{children}</button>,
}));
vi.mock("../ui/badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
let renderer: ReactTestRenderer;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});
const groups = [
  {
    id: "workspace",
    label: "Workspace",
    description: "Browse",
    operations: [{ name: "t3_harness_browse", gemini: true }],
  },
  {
    id: "terminal",
    label: "Terminal",
    description: "Run",
    operations: [{ name: "t3_commander_start_process", gemini: false }],
  },
];
const fixture = (editable: boolean, selected = ["workspace", "terminal"]) => ({
  version: 1,
  total: 2,
  geminiCount: 1,
  groups,
  selected,
  editable,
});
const check = (name: string) =>
  renderer.root.findAllByType("input").find((x) => x.props["aria-label"] === name)!;
const button = (name: string) =>
  renderer.root.findAllByType("button").find((x) => x.props.children === name)!;
it("saves an explicit selection only after local confirmation, retaining a static Gemini catalog", async () => {
  let selected = ["workspace", "terminal"];
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-tool-groups-save")
      selected = (input.params as { selected: string[] }).selected;
    return { ok: true, data: fixture(true, selected) };
  });
  await act(async () => {
    renderer = create(<McpToolGroupsSection run={run} report={vi.fn()} />);
  });
  expect(check("Enable Terminal").props.checked).toBe(true);
  await act(() => check("Enable Terminal").props.onChange({ target: { checked: false } }));
  expect(button("Save groups").props.disabled).toBe(false);
  await act(async () => {
    await button("Save groups").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-tool-groups-save",
    params: { selected: ["workspace"] },
  });
  expect(check("Enable Terminal").props.checked).toBe(false);
  expect(button("Save groups").props.disabled).toBe(true);
});
it("does not allow changes while a relay is running", async () => {
  const run = vi.fn(async () => ({ ok: true, data: fixture(false) }));
  await act(async () => {
    renderer = create(<McpToolGroupsSection run={run} report={vi.fn()} />);
  });
  expect(check("Enable Terminal").props.disabled).toBe(true);
  expect(button("Save groups").props.disabled).toBe(true);
});
