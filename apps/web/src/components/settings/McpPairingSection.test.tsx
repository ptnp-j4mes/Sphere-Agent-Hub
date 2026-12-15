import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ReactNode } from "react";
import { McpPairingSection } from "./McpPairingSection";
import { ensureLocalApi } from "../../localApi";

vi.mock("../../localApi", () => ({ ensureLocalApi: vi.fn() }));

vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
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
vi.mock("../ui/input", () => ({
  Input: (props: Record<string, unknown>) => <input {...props} />,
}));
let renderer: ReactTestRenderer;
async function useNgrok() {
  await act(async () =>
    renderer.root
      .findByProps({ "aria-label": "MCP connection mode" })
      .props.onChange({ target: { value: "ngrok" } }),
  );
}
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function button(name: string) {
  return renderer.root
    .findAllByType("button")
    .find(
      (b) =>
        b.props.children === name ||
        (Array.isArray(b.props.children) && b.props.children.includes(name)),
    )!;
}
it("does not mint a code until the relay has a pending approval; opens the real relay action instead", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return { ok: true, data: { phase: "stopped", pending: 0, paired: false } };
    return { ok: true };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await useNgrok();
  expect(button("Create pairing code").props.disabled).toBe(true);
  await act(async () => {
    await button("Open Dev Relay").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", { operation: "native-pairing-open", params: {} });
  expect(run.mock.calls.some(([, i]) => i?.operation === "native-pairing-code")).toBe(false);
});
it("requests only the selected supervised scope, reveals an expiring code, copies and hides it", async () => {
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return { ok: true, data: { phase: "connected", pending: 1, paired: true } };
    if (input?.operation === "native-pairing-code")
      return { ok: true, data: { code: "fixture-local-code", expiresAt } };
    return { ok: true };
  });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await useNgrok();
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "One-time pairing code" })
      .filter((x) => x.type === "input"),
  ).toHaveLength(0);
  expect(renderer.root.findByProps({ "aria-label": "Pairing approval scope" }).props.value).toBe(
    "read-only",
  );
  await act(() =>
    renderer.root
      .findByProps({ "aria-label": "Pairing approval scope" })
      .props.onChange({ target: { value: "approval-required" } }),
  );
  await act(async () => {
    await button("Create pairing code").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { access: "approval-required", profile: "native-short" },
  });
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "One-time pairing code" })
      .find((x) => x.type === "input")?.props.value,
  ).toBe("fixture-local-code");
  await act(async () => {
    await button("Copy code").props.onClick();
  });
  expect(writeText).toHaveBeenCalledWith("fixture-local-code");
  await act(() => button("Hide code").props.onClick());
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "One-time pairing code" })
      .filter((x) => x.type === "input"),
  ).toHaveLength(0);
});
it("does not expose a code when native confirmation is cancelled", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) =>
    input?.operation === "native-pairing-status"
      ? { ok: true, data: { phase: "connected", pending: 1, paired: true } }
      : { ok: true, cancelled: true },
  );
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await useNgrok();
  await act(async () => {
    await button("Create pairing code").props.onClick();
  });
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "One-time pairing code" })
      .filter((x) => x.type === "input"),
  ).toHaveLength(0);
});
it("selects the Gemini profile and requests managed relay start from Connections", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 1,
          host: "managed.example.com",
          mcpUrl: "https://managed.example.com/mcp",
          managedPhase: "stopped",
        },
      };
    if (input?.operation === "native-pairing-code")
      return {
        ok: true,
        data: { code: "gemini-fixture", expiresAt: new Date(Date.now() + 300000).toISOString() },
      };
    return { ok: true };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await useNgrok();
  const profile = renderer.root.findByProps({ "aria-label": "MCP client profile" });
  await act(() => profile.props.onChange({ target: { value: "gemini" } }));
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-status",
    params: { profile: "gemini" },
  });
  await act(async () => {
    await button("Start managed relay").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-managed-start",
    params: { host: "managed.example.com" },
  });
  await act(async () => {
    await button("Create pairing code").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { profile: "gemini", access: "read-only" },
  });
});

it("pairs the separate grouped profile without switching the existing Native endpoint", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 1,
          mcpUrl:
            input.params && (input.params as { profile?: string }).profile === "grouped"
              ? "https://fixture.example.com/native-grouped-v1/fixture"
              : "https://fixture.example.com/desktop01/fixture",
        },
      };
    return {
      ok: true,
      data: { code: "grouped-code", expiresAt: new Date(Date.now() + 300000).toISOString() },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await useNgrok();
  await act(() =>
    renderer.root
      .findByProps({ "aria-label": "MCP client profile" })
      .props.onChange({ target: { value: "grouped" } }),
  );
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-status",
    params: { profile: "grouped" },
  });
  await act(async () => {
    await button("Create pairing code").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { profile: "grouped", access: "read-only" },
  });
});

it("keeps the v1 profile and pairs the versioned static Gemini v2 endpoint separately", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 1,
          mcpUrl: "https://fixture.example.com/mcp/v2",
        },
      };
    return {
      ok: true,
      data: { code: "v2-fixture-code", expiresAt: new Date(Date.now() + 300000).toISOString() },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await useNgrok();
  const profile = renderer.root.findByProps({ "aria-label": "MCP client profile" });
  expect(renderer.root.findAllByType("option").some((o) => o.props.value === "gemini")).toBe(true);
  expect(renderer.root.findAllByType("option").some((o) => o.props.value === "gemini-v2")).toBe(
    true,
  );
  await act(async () => profile.props.onChange({ target: { value: "gemini-v2" } }));
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-status",
    params: { profile: "gemini-v2" },
  });
  await act(async () => {
    await button("Create pairing code").props.onClick();
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { profile: "gemini-v2", access: "read-only" },
  });
});

it("saves a validated custom copy URL per profile, persists it on remount, and restores the real default", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    const profile = (input?.params as { profile?: string })?.profile;
    return {
      ok: true,
      data: {
        paired: true,
        pending: 0,
        phase: "stopped",
        host: "fixture.example.com",
        mcpUrl:
          "https://fixture.example.com/mcp/" + (profile === "grouped-short" ? "grouped" : "native"),
      },
    };
  });
  const report = vi.fn();
  const field = () =>
    renderer.root
      .findAllByProps({ "aria-label": "Profile MCP URL" })
      .find((x) => x.type === "input")!;
  const select = async (value: string) =>
    act(async () =>
      renderer.root
        .findByProps({ "aria-label": "MCP client profile" })
        .props.onChange({ target: { value } }),
    );
  const type = async (value: string) =>
    act(async () => field().props.onChange({ target: { value } }));
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={report} />);
  });
  await useNgrok();
  expect(field().props.value).toBe("https://fixture.example.com/mcp/native");
  expect(button("Save URL").props.disabled).toBe(true);
  for (const bad of [
    "http://fixture.example.com/mcp",
    "https://user:pass@fixture.example.com/mcp",
    "https://fixture.example.com/mcp?token=x",
    "https://fixture.example.com/mcp#fragment",
  ]) {
    await type(bad);
    expect(button("Save URL").props.disabled).toBe(true);
    expect(button("Copy MCP URL").props.disabled).toBe(true);
  }
  await type("https://custom.example.com/mcp/native");
  await act(async () => button("Save URL").props.onClick());
  await act(async () => button("Copy MCP URL").props.onClick());
  expect(writeText).toHaveBeenCalledWith("https://custom.example.com/mcp/native");
  await select("grouped-short");
  expect(field().props.value).toBe("https://fixture.example.com/mcp/grouped");
  await select("native-short");
  expect(field().props.value).toBe("https://custom.example.com/mcp/native");
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={report} />);
  });
  await useNgrok();
  expect(field().props.value).toBe("https://custom.example.com/mcp/native");
  await act(async () => button("Reset default").props.onClick());
  expect(field().props.value).toBe("https://fixture.example.com/mcp/native");
  expect(values.size).toBe(0);
  expect(run.mock.calls.every(([, input]) => input?.operation === "native-pairing-status")).toBe(
    true,
  );
});

it("defaults to Hosted Relay and never fabricates an unpaired MCP URL or starts ngrok", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) =>
    input?.operation === "native-pairing-status"
      ? { ok: true, data: { paired: false, phase: "stopped", pending: 0 } }
      : { ok: true },
  );
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  expect(renderer.root.findByProps({ "aria-label": "MCP connection mode" }).props.value).toBe(
    "hosted",
  );
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "Hosted relay hostname" })
      .find((x) => x.type === "input")?.props.value,
  ).toBe("dev-mcp.biccorp.com");
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "Profile MCP URL" })
      .find((x) => x.type === "input")?.props.value,
  ).toBe("");
  expect(button("Start managed relay")).toBeUndefined();
  expect(button("Save URL")).toBeUndefined();
  expect(button("Copy MCP URL").props.disabled).toBe(true);
  expect(button("Create pairing code").props.disabled).toBe(true);
  await act(async () => button("Pair hosted device").props.onClick());
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-open",
    params: { profile: "hosted" },
  });
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-status",
    params: { profile: "hosted" },
  });
});

it("uses only the enrolled scoped Hosted URL and does not reuse a saved ngrok URL", async () => {
  const hostedUrl = "https://dev-mcp.biccorp.com/mcp/user01/" + "a".repeat(43);
  vi.stubGlobal("localStorage", { getItem: () => "https://old.ngrok-free.dev/mcp/native" });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 1,
          host: "dev-mcp.biccorp.com",
          mcpUrl: hostedUrl,
          autoStart: true,
        },
      };
    return {
      ok: true,
      data: { code: "hosted-fixture", expiresAt: new Date(Date.now() + 300000).toISOString() },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  const field = renderer.root
    .findAllByProps({ "aria-label": "Profile MCP URL" })
    .find((x) => x.type === "input");
  expect(field?.props.value).toBe(hostedUrl);
  expect(field?.props.readOnly).toBe(true);
  const fullAccessOption = renderer.root
    .findAllByType("option")
    .find((x) => x.props.value === "full-access");
  expect(fullAccessOption).toBeDefined();
  expect(fullAccessOption?.props.disabled).toBe(true);
  await act(async () => button("Copy MCP URL").props.onClick());
  expect(writeText).toHaveBeenCalledWith(hostedUrl);
  await act(async () => button("Create pairing code").props.onClick());
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { profile: "hosted", access: "read-only" },
  });
  await useNgrok();
  await act(async () =>
    renderer.root
      .findByProps({ "aria-label": "MCP connection mode" })
      .props.onChange({ target: { value: "hosted" } }),
  );
  expect(
    renderer.root
      .findAllByProps({ "aria-label": "One-time pairing code" })
      .filter((x) => x.type === "input"),
  ).toHaveLength(0);
});

it("allows selecting and creating a Full Access pairing code for Hosted Relay when eligible", async () => {
  const hostedUrl = "https://dev-mcp.biccorp.com/mcp/user01/" + "a".repeat(43);
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 1,
          fullAccessPairing: true,
          host: "dev-mcp.biccorp.com",
          mcpUrl: hostedUrl,
          autoStart: true,
        },
      };
    return {
      ok: true,
      data: {
        code: "hosted-full-access-code",
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  const fullAccessOption = renderer.root
    .findAllByType("option")
    .find((x) => x.props.value === "full-access");
  expect(fullAccessOption).toBeDefined();
  expect(fullAccessOption?.props.disabled).toBe(false);
  await act(async () =>
    renderer.root
      .findByProps({ "aria-label": "Pairing approval scope" })
      .props.onChange({ target: { value: "full-access" } }),
  );
  await act(async () => button("Create pairing code").props.onClick());
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { profile: "hosted", access: "full-access" },
  });
});

it("allows Full Access pairing for legacy Native profile when eligible", async () => {
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-status")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 1,
          fullAccessPairing: true,
          host: "native.example.com",
          mcpUrl: "https://native.example.com/desktop01/" + "b".repeat(43),
        },
      };
    return {
      ok: true,
      data: {
        code: "legacy-native-full-code",
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await act(async () =>
    renderer.root
      .findByProps({ "aria-label": "MCP connection mode" })
      .props.onChange({ target: { value: "ngrok" } }),
  );
  await act(async () =>
    renderer.root
      .findByProps({ "aria-label": "MCP client profile" })
      .props.onChange({ target: { value: "native" } }),
  );
  const fullAccessOption = renderer.root
    .findAllByType("option")
    .find((x) => x.props.value === "full-access");
  expect(fullAccessOption).toBeDefined();
  expect(fullAccessOption?.props.disabled).toBe(false);
  await act(async () =>
    renderer.root
      .findByProps({ "aria-label": "Pairing approval scope" })
      .props.onChange({ target: { value: "full-access" } }),
  );
  await act(async () => button("Create pairing code").props.onClick());
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-code",
    params: { access: "full-access" },
  });
});

it("offers Clear pending when multiple OAuth approvals block Full Access", async () => {
  const hostedUrl = "https://dev-mcp.biccorp.com/mcp/user01/" + "a".repeat(43);
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-pairing-clear")
      return {
        ok: true,
        data: {
          phase: "connected",
          paired: true,
          pending: 0,
          fullAccessPairing: false,
          host: "dev-mcp.biccorp.com",
          mcpUrl: hostedUrl,
        },
      };
    return {
      ok: true,
      data: {
        phase: "connected",
        paired: true,
        pending: 2,
        fullAccessPairing: false,
        host: "dev-mcp.biccorp.com",
        mcpUrl: hostedUrl,
      },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await act(async () => button("Clear pending").props.onClick());
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-pairing-clear",
    params: { profile: "hosted" },
  });
});

it("verifies the shared Central MCP URL separately without replacing the scoped fallback", async () => {
  const scopedUrl = "https://dev-mcp.biccorp.com/mcp/user01/" + "a".repeat(43);
  const url = "https://dev-mcp.biccorp.com/mcp";
  let available = false;
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const run = vi.fn(async (_action: string, input?: Record<string, unknown>) => {
    if (input?.operation === "native-central-mcp-check")
      return { ok: true, data: { url, scopedUrl, available, checkedAt: new Date().toISOString() } };
    return {
      ok: true,
      data: {
        paired: true,
        phase: "connected",
        pending: 0,
        host: "dev-mcp.biccorp.com",
        mcpUrl: scopedUrl,
        centralMcpUrl: url,
      },
    };
  });
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  expect(button("Copy Central MCP URL").props.disabled).toBe(true);
  await act(async () => button("Check Central MCP").props.onClick());
  expect(button("Copy Central MCP URL").props.disabled).toBe(true);
  available = true;
  await act(async () => button("Check Central MCP").props.onClick());
  expect(run).toHaveBeenCalledWith("manager", {
    operation: "native-central-mcp-check",
    params: {},
  });
  expect(button("Copy Central MCP URL").props.disabled).toBe(false);
  await act(async () => button("Copy Central MCP URL").props.onClick());
  expect(writeText).toHaveBeenCalledWith(url);
  await act(async () => button("Copy MCP URL").props.onClick());
  expect(writeText).toHaveBeenCalledWith(scopedUrl);
});

it("opens the fixed Hosted User Management shortcut without accepting another URL or starting a relay", async () => {
  const openExternal = vi.fn(async (_url: string) => {});
  vi.mocked(ensureLocalApi).mockReturnValue({ shell: { openExternal } } as unknown as ReturnType<
    typeof ensureLocalApi
  >);
  let relayHost = "dev-mcp.biccorp.com";
  const run = vi.fn(async () => ({
    ok: true,
    data: { paired: true, phase: "connected", pending: 0, host: relayHost },
  }));
  await act(async () => {
    renderer = create(<McpPairingSection run={run} report={vi.fn()} />);
  });
  await act(async () => button("User Management (Admin)").props.onClick());
  expect(openExternal).toHaveBeenCalledWith("https://dev-mcp.biccorp.com/admin");
  await act(async () => button("Open Access Portal").props.onClick());
  expect(openExternal).toHaveBeenCalledWith("https://dev-mcp.biccorp.com/");
  await useNgrok();
  expect(button("User Management (Admin)")).toBeUndefined();
  expect(run.mock.calls.length).toBeGreaterThan(0);
});
