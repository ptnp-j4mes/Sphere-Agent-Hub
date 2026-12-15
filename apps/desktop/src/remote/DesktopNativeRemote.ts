import type { IpcMainInvokeEvent, WebContents } from "electron";
import * as NodeURL from "node:url";

type McpClientProfile =
  | "hosted"
  | "native"
  | "gemini"
  | "grouped"
  | "gemini-v2"
  | "native-short"
  | "grouped-short";
interface NativeRemoteOptions {
  readonly modulePath: string;
  readonly harnessModulePath: string;
  readonly baseDir: string;
  readonly backend: () => Promise<string>;
  readonly bearer: () => Promise<string>;
  readonly relayStatus?: (profile?: McpClientProfile) => Promise<unknown>;
  readonly toolGroups?: () => Promise<unknown>;
  readonly configureToolGroups?: (selected: string[]) => Promise<void>;
  readonly startManagedRelay?: (host: string) => Promise<void>;
  readonly stopManagedRelay?: () => Promise<void>;
  readonly openNativeRelay?: (profile?: "hosted" | "native") => Promise<void>;
  readonly createNativeOAuthCode?: (
    access: "read-only" | "approval-required" | "full-access",
    profile?: McpClientProfile,
  ) => Promise<{ readonly code: string; readonly expiresAt: string }>;
  readonly clearNativePending?: (profile?: McpClientProfile) => Promise<unknown>;
  readonly checkCentralMcp?: () => Promise<unknown>;
  readonly isTrustedManagerRenderer?: (event: IpcMainInvokeEvent, request?: unknown) => boolean;
}
interface NativeRemotePanel {
  readonly open: (section?: string) => Promise<void>;
  readonly initialize: () => Promise<unknown>;
  readonly close: () => Promise<void>;
  readonly diagnostics?: (profile?: McpClientProfile) => Promise<unknown>;
  readonly toolGroups?: () => Promise<unknown>;
  readonly configureToolGroups?: (selected: string[]) => Promise<void>;
  readonly startManaged?: (host: string) => Promise<void>;
  readonly stopManaged?: () => Promise<void>;
  readonly createOAuthCode?: (
    access: "read-only" | "approval-required" | "full-access",
    profile?: McpClientProfile,
  ) => Promise<{ readonly code: string; readonly expiresAt: string }>;
  readonly clearPending?: (profile?: McpClientProfile) => Promise<unknown>;
  readonly checkCentralMcp?: () => Promise<unknown>;
}

const trustedManagerRenderers = new WeakSet<WebContents>();
/** Only the packaged app's actual main window is registered, never webviews. */
export function registerNativeManagerRenderer(contents: WebContents) {
  trustedManagerRenderers.add(contents);
}
const historyOperations = new Set([
  "conversation-list",
  "conversation-get",
  "conversation-archive",
  "conversation-delete",
  "conversation-handoff",
]);
function isHistoryRequest(request: unknown): boolean {
  if (!request || typeof request !== "object") return false;
  const r = request as { action?: unknown; input?: { operation?: unknown } };
  return (
    r.action === "manager" &&
    typeof r.input?.operation === "string" &&
    historyOperations.has(r.input.operation)
  );
}
// Connections is a new UI entrypoint, not a second unrestricted manager.
const connectionActions = new Set([
  "status",
  "clients",
  "grant",
  "grant-full-access",
  "set-full-access-policy",
  "revoke",
  "close-dc",
]);
const connectionOperations = new Set([
  "overview",
  "native-pairing-status",
  "native-central-mcp-check",
  "native-pairing-open",
  "native-pairing-code",
  "native-pairing-clear",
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
]);
function isConnectionRequest(request: unknown): boolean {
  if (!request || typeof request !== "object") return false;
  const r = request as { action?: unknown; input?: { operation?: unknown } };
  return (
    typeof r.action === "string" &&
    (connectionActions.has(r.action) ||
      (r.action === "manager" &&
        typeof r.input?.operation === "string" &&
        connectionOperations.has(r.input.operation)))
  );
}
export function isTrustedManagerRenderer(event: IpcMainInvokeEvent, request?: unknown): boolean {
  try {
    if (
      !trustedManagerRenderers.has(event.sender) ||
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    )
      return false;
    const u = new URL(event.senderFrame.url);
    return (
      u.protocol === "t3code:" &&
      u.host === "app" &&
      u.pathname === "/" &&
      (/^#\/settings\/agent-manager\/?(?:[?#]|$)/.test(u.hash) ||
        (/^#\/settings\/connections\/?(?:[?#]|$)/.test(u.hash) && isConnectionRequest(request)) ||
        (!/^#\/(?:settings|usage|pull-requests)(?:[/?#]|$)/.test(u.hash) &&
          (u.hash === "" || u.hash.startsWith("#/")) &&
          isHistoryRequest(request))) &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

let configured: NativeRemoteOptions | undefined;
let panel: Promise<NativeRemotePanel> | undefined;
let harnessPanel: Promise<NativeRemotePanel> | undefined;

/** The main process supplies the existing primary backend and local auth.
 * No shell, external DC CLI, or renderer-supplied endpoint is needed. */
export function configureNativeRemote(options: NativeRemoteOptions) {
  configured = options;
}

function remote(): Promise<NativeRemotePanel> {
  const options = configured;
  if (!options) return Promise.reject(new Error("The local T3 environment is not ready."));
  if (!panel) {
    panel = (async () => {
      const module: {
        createNativePanel: (options: NativeRemoteOptions) => NativeRemotePanel;
      } = await import(/* @vite-ignore */ NodeURL.pathToFileURL(options.modulePath).href);
      return module.createNativePanel(options);
    })().catch((error) => {
      panel = undefined;
      throw error;
    });
  }
  return panel;
}

function harness(): Promise<NativeRemotePanel> {
  const options = configured;
  if (!options) return Promise.reject(new Error("The local T3 environment is not ready."));
  if (!harnessPanel) {
    harnessPanel = (async () => {
      const module: {
        createHarnessPanel: (options: NativeRemoteOptions) => NativeRemotePanel;
      } = await import(/* @vite-ignore */ NodeURL.pathToFileURL(options.harnessModulePath).href);
      return module.createHarnessPanel({
        ...options,
        isTrustedManagerRenderer,
        relayStatus: async (profile) => (await remote()).diagnostics?.(profile),
        toolGroups: async () => {
          const read = (await remote()).toolGroups;
          if (!read) throw Error("Tool groups unavailable");
          return read();
        },
        configureToolGroups: async (selected) => {
          const save = (await remote()).configureToolGroups;
          if (!save) throw Error("Tool groups unavailable");
          await save(selected);
        },
        startManagedRelay: async (host) => {
          const start = (await remote()).startManaged;
          if (!start) throw Error("Managed relay unavailable");
          await start(host);
        },
        stopManagedRelay: async () => {
          const stop = (await remote()).stopManaged;
          if (!stop) throw Error("Managed relay unavailable");
          await stop();
        },
        openNativeRelay: async (profile) => (await remote()).open(profile),
        createNativeOAuthCode: async (access, profile) => {
          const issue = (await remote()).createOAuthCode;
          if (!issue) throw Error("Native MCP pairing unavailable.");
          return issue(access, profile);
        },
        checkCentralMcp: async () => {
          const check = (await remote()).checkCentralMcp;
          if (!check) throw Error("Central MCP discovery unavailable");
          return check();
        },
        clearNativePending: async (profile) => {
          const clear = (await remote()).clearPending;
          if (!clear) throw Error("Native MCP pairing unavailable.");
          return clear(profile);
        },
      });
    })().catch((error) => {
      harnessPanel = undefined;
      throw error;
    });
  }
  return harnessPanel;
}

/** Start the native Commander runtime unconditionally; start the public relay
 * only after a locally enrolled device has explicitly enabled auto-start. */
export async function initializeNativeRuntime(): Promise<void> {
  const results = await Promise.allSettled([
    harness().then((value) => value.initialize()),
    remote().then((value) => value.initialize()),
  ]);
  if (results.some((value) => value.status === "rejected")) {
    throw new Error("One or more native runtimes could not initialize.");
  }
}

export async function openNativeRemotePanel(): Promise<void> {
  await (await remote()).open();
}
export async function openNativeHarnessPanel(section = "runtime"): Promise<void> {
  await (await harness()).open(section);
}
export async function closeNativeRemotePanel(): Promise<void> {
  const previous = panel;
  const previousHarness = harnessPanel;
  configured = undefined;
  panel = undefined;
  harnessPanel = undefined;
  await Promise.allSettled(
    [previous, previousHarness]
      .filter((value) => value !== undefined)
      .map(async (value) => (await value).close()),
  );
}
