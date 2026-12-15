import { BrowserWindow, ipcMain, dialog, safeStorage, shell } from "electron";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { createHarness, withDeadline } from "./controller.mjs";
import {
  historyList,
  historyGet,
  historySearch,
  historyArchive,
  historyHandoffPreview,
  historyHandoff,
  historyDelete,
} from "./conversation-history.mjs";
import { managerAction, isManagerWrite } from "./agent-manager.mjs";
import { claudeRuntime } from "./models.mjs";
import { readLines, replaceExact } from "./commander/engine.mjs";
import { loopbackPort } from "../remote/native-gateway.mjs";
import { domain } from "../remote/protocol.mjs";
import { normalizeGroupIds } from "../remote/tool-groups.mjs";
import {
  configure as configureBridge,
  status as bridgeStatus,
  config as bridgeConfig,
  credential as bridgeCredential,
} from "../dc-bridge/state.mjs";
import { createBridgePairing } from "../dc-bridge/pairing.mjs";
import { refreshCredential } from "../dc-bridge/oauth.mjs";
import { BridgeClient } from "../dc-bridge/client.mjs";
const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const url = NodeURL.pathToFileURL(NodePath.join(here, "harness.html")).href;
const channel = "t3-standalone-harness:action";
const integratedChannel = "desktop:agent-manager";
export function createHarnessPanel(options) {
  let controller = null,
    loading = null,
    window = null,
    disposed = false,
    registered = false,
    integratedRegistered = false;
  const selectedRoots = new WeakMap();
  const runtimeDir = NodePath.join(options.baseDir, "agent-hub", "claude-runtime");
  const get = () =>
    controller
      ? Promise.resolve(controller)
      : (loading ??
        (loading = createHarness({
          folder: NodePath.join(options.baseDir, "agent-hub", "harness"),
          runtimeDir,
          dcRuntimeDir: NodePath.join(options.baseDir, "agent-hub", "runtime-v3"),
          dcArchive: NodePath.join(here, "..", "runtime.tar.gz"),
          authorizeFullAccess: hasLiveFullAccess,
          authorizeRemoteSession: (id) => hasLiveClient(id, false),
          seal: (key) => {
            if (
              typeof key !== "string" ||
              key.length > 4096 ||
              !safeStorage.isEncryptionAvailable()
            )
              throw Error("Secure storage unavailable");
            return safeStorage.encryptString(key).toString("base64");
          },
          unseal: (value) => safeStorage.decryptString(Buffer.from(value, "base64")),
        })
          .then((c) => (controller = c))
          .finally(() => {
            loading = null;
          })));
  const bridgeFolder = NodePath.join(options.baseDir, "agent-hub", "dc-bridge");
  const bridgeCli = NodePath.join(here, "..", "dc-bridge", "cli.mjs");
  const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
  const bridgeCommand = () =>
    "ELECTRON_RUN_AS_NODE=1 " +
    shellQuote(process.execPath) +
    " " +
    shellQuote(bridgeCli) +
    " --state-dir " +
    shellQuote(bridgeFolder);
  const bridgeEndpoint = async () =>
    "http://127.0.0.1:" + loopbackPort(await options.backend()) + "/mcp";
  const bridgePairing = createBridgePairing({
    dir: bridgeFolder,
    backendEndpoint: bridgeEndpoint,
    bearer: () => options.bearer(),
    openAuthorization: (url) => shell.openExternal(url),
  });
  async function bridgeInfo() {
    const state = await bridgeStatus(bridgeFolder);
    let endpoint = null;
    try {
      endpoint = await bridgeEndpoint();
    } catch {}
    return {
      ...state,
      endpoint,
      endpointMatches: state.url === endpoint && !!endpoint,
      command: bridgeCommand(),
      pairing: bridgePairing.status(),
    };
  }
  let bridgeChanging = false;
  let cachedClients = null,
    clientCheck = null;
  async function clients() {
    return withDeadline(async (signal) => {
      const port = loopbackPort(await options.backend());
      signal.throwIfAborted();
      const bearer = await options.bearer();
      signal.throwIfAborted();
      const res = await fetch("http://127.0.0.1:" + port + "/api/auth/clients", {
        headers: { authorization: "Bearer " + bearer },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      });
      if (!res.ok) throw Error("Cannot load MCP sessions");
      const rows = await res.json();
      if (!Array.isArray(rows)) throw Error("Unexpected session response");
      return rows
        .filter((s) => s.subject === "mcp-client" && Date.parse(s.expiresAt) > Date.now())
        .map((s) => {
          const scopes = s.permissions ?? s.scopes ?? [];
          return {
            id: s.sessionId,
            label: s.client?.label ?? "MCP client",
            expiresAt: s.expiresAt,
            supervised: scopes.includes("orchestration:operate"),
            fullAccess: ["orchestration:operate", "settings:write", "source-control:write"].every(
              (scope) => scopes.includes(scope),
            ),
          };
        });
    }, 8000);
  }
  async function localHealth(signal) {
    const port = loopbackPort(await options.backend());
    signal?.throwIfAborted();
    const base = "http://127.0.0.1:" + port;
    const spec = [
      ["Health", "/healthz", 200],
      ["OAuth resource", "/.well-known/oauth-protected-resource", 200],
      ["OAuth issuer", "/.well-known/oauth-authorization-server", 200],
      ["Unauthenticated MCP", "/mcp", 401],
    ];
    const checks = await Promise.all(
      spec.map(async ([label, route, expected]) => {
        let status = null;
        const started = performance.now();
        try {
          const res = await fetch(base + route, {
            redirect: "error",
            signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(3000)]),
            ...(route === "/mcp"
              ? {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                  },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo: { name: "SAH local diagnostics", version: "1" },
                    },
                  }),
                }
              : {}),
          });
          status = res.status;
          await res.body?.cancel();
        } catch {}
        return {
          label,
          status,
          expected,
          passed: status === expected,
          durationMs: Math.round(performance.now() - started),
        };
      }),
    );
    return { available: checks[0].passed, checks };
  }
  async function hasLiveFullAccess(id) {
    return hasLiveClient(id, true);
  }
  async function hasLiveClient(id, requireFullAccess) {
    if (!cachedClients || Date.now() - cachedClients.at >= 1000) {
      if (!clientCheck)
        clientCheck = clients()
          .then((rows) => (cachedClients = { at: Date.now(), rows }))
          .catch((error) => {
            // Do not treat an unavailable backend as a confirmed revoked session.
            cachedClients = null;
            throw error;
          })
          .finally(() => {
            clientCheck = null;
          });
      const snapshot = await clientCheck;
      return snapshot.rows.some(
        (s) =>
          s.id === id &&
          (!requireFullAccess || s.fullAccess) &&
          Date.parse(s.expiresAt) > Date.now(),
      );
    }
    return cachedClients.rows.some(
      (s) =>
        s.id === id && (!requireFullAccess || s.fullAccess) && Date.parse(s.expiresAt) > Date.now(),
    );
  }
  // The same controller and approvals serve the integrated React settings
  // and the legacy recovery window. The desktop main process supplies a
  // renderer identity check; arbitrary webviews/remote HTTP callers cannot use IPC.
  async function callLocal(parent, action, input = {}, authorized = () => false) {
    if (disposed || !parent || parent.isDestroyed() || !authorized())
      throw Error("Unauthorized agent manager");
    const confirm = async (message, detail, button = "Approve") => {
      if (!authorized() || parent.isDestroyed()) throw Error("Agent Manager is no longer active");
      const result = await dialog.showMessageBox(parent, {
        type: "warning",
        message,
        detail,
        buttons: ["Cancel", button],
        defaultId: 0,
        cancelId: 0,
      });
      return result.response === 1 && authorized() && !parent.isDestroyed() && !disposed;
    };
    const c = await get();
    try {
      if (action === "manager") {
        const { operation, params = {} } = input ?? {};
        if (typeof operation !== "string") throw Error("Invalid management operation");
        // Bridge enrollment is local IPC only. It issues no credential and
        // does not change the existing Native MCP or Harness grant.
        // Trusted desktop UI can inspect the local device's history across enrolled clients.
        // No equivalent cross-owner MCP operation is exposed.
        const historyFolder = NodePath.join(options.baseDir, "agent-hub", "harness");
        if (operation === "conversation-list")
          return {
            ok: true,
            data: params.query
              ? historySearch(
                  historyFolder,
                  undefined,
                  params.query,
                  params.includeArchived === true,
                )
              : historyList(historyFolder, undefined, params.includeArchived === true),
          };
        if (operation === "conversation-get")
          return { ok: true, data: historyGet(historyFolder, undefined, params.id, params.before) };
        if (operation === "conversation-handoff") {
          const preview = historyHandoffPreview(
            historyFolder,
            params.sourceId,
            params.destinationId,
            params.seq,
          );
          if (!preview) throw Error("Note or destination unavailable");
          if (
            !(await confirm(
              "Copy this note to another MCP conversation?",
              "Destination: " +
                preview.destination.source +
                " / " +
                preview.destination.id +
                "\n\n" +
                preview.text +
                "\n\nThe destination OAuth client can read this note. No tool results, credentials or permissions are transferred.",
              "Copy note",
            ))
          )
            return { ok: true, cancelled: true };
          return {
            ok: true,
            data: historyHandoff(historyFolder, params.sourceId, params.destinationId, params.seq),
          };
        }
        if (operation === "conversation-delete") {
          if (typeof params.id !== "string" || !/^[a-f0-9]{64}$/.test(params.id))
            throw Error("Invalid conversation");
          if (
            !(await confirm(
              "Delete this local conversation?",
              "This removes its saved history and bindings. Ongoing or future MCP calls may create it again. It does not delete the ChatGPT chat or runtime tasks.",
              "Delete history",
            ))
          )
            return { ok: true, cancelled: true };
          return { ok: true, data: historyDelete(historyFolder, params.id) };
        }
        if (operation === "conversation-archive") {
          if (typeof params.archived !== "boolean") throw Error("Invalid archive request");
          if (
            !(await confirm(
              params.archived ? "Archive this conversation?" : "Restore this conversation?",
              "This only changes the local history list. It never replays commands.",
              "Confirm",
            ))
          )
            return { ok: true, cancelled: true };
          return {
            ok: true,
            data: historyArchive(historyFolder, undefined, params.id, params.archived),
          };
        }
        // Native MCP pairing is only available through the trusted local manager IPC.
        // Reuse the native controller: no renderer-supplied endpoint, bearer or scopes.
        const pairingProfile = () => {
          const profile = params.profile ?? "native";
          if (
            ![
              "hosted",
              "native",
              "gemini",
              "grouped",
              "gemini-v2",
              "native-short",
              "grouped-short",
            ].includes(profile)
          )
            throw Error("Unsupported MCP profile");
          return profile;
        };
        if (operation === "native-tool-groups") {
          if (!options.toolGroups) throw Error("Tool groups unavailable");
          return { ok: true, data: await options.toolGroups() };
        }
        if (operation === "native-tool-groups-save") {
          if (
            !options.toolGroups ||
            !options.configureToolGroups ||
            !Array.isArray(params.selected)
          )
            throw Error("Invalid group selection");
          const selected = normalizeGroupIds(params.selected);
          const state = await options.toolGroups();
          if (!state.editable || (await c.status()).active)
            return {
              ok: false,
              message: "Stop the managed relay and finish active work before changing tool groups.",
            };
          if (
            !(await confirm(
              "Save Native Grouped tool selection?",
              selected.length +
                " of " +
                state.groups.length +
                " groups will be exposed on the next managed relay start. Existing grouped OAuth sessions will be subject to the new tool selection; workspace grants and permissions still apply. Native Full and Gemini are unchanged.",
              "Save groups",
            ))
          )
            return { ok: true, cancelled: true };
          await options.configureToolGroups(selected);
          return { ok: true, data: await options.toolGroups() };
        }
        if (operation === "native-managed-start") {
          if (!options.startManagedRelay) throw Error("Managed relay unavailable");
          const host = domain(params.host);
          if ((await c.status()).active)
            throw Error("Wait for active work before changing the relay");
          if (
            !(await confirm(
              "Start public MCP relay?",
              "Expose Native Full, Native Grouped and Gemini v1/v2 MCP endpoints through your existing ngrok account at https://" +
                host +
                ". This does not grant access to any workspace. Existing OAuth sessions remain subject to local permissions.",
              "Start relay",
            ))
          )
            return { ok: true, cancelled: true };
          await options.startManagedRelay(host);
          return { ok: true };
        }
        if (operation === "native-managed-stop") {
          if (!options.stopManagedRelay) throw Error("Managed relay unavailable");
          if ((await c.status()).active)
            throw Error("Wait for active work before stopping the relay");
          if (
            !(await confirm(
              "Stop public MCP relay?",
              "Disconnect all public MCP profiles. Existing workspace grants are unchanged.",
              "Stop relay",
            ))
          )
            return { ok: true, cancelled: true };
          await options.stopManagedRelay();
          return { ok: true };
        }
        if (operation === "native-pairing-status") {
          const [state, harnessStatus] = await Promise.all([
            options.relayStatus?.(pairingProfile()),
            c.status().catch(() => null),
          ]);
          return {
            ok: true,
            data: {
              paired: state?.paired === true,
              phase: typeof state?.phase === "string" ? state.phase : "unavailable",
              pending:
                Number.isSafeInteger(state?.pending) && state.pending > 0 ? state.pending : 0,
              fullAccessPairing: state?.fullAccessPairing === true,
              autoStart: state?.autoStart === true,
              allowEnvInFullAccess: harnessStatus?.config?.allowEnvInFullAccess === true,
              workspaceConfigured: Boolean(harnessStatus?.config?.root),
              ...(typeof state?.host === "string" ? { host: state.host } : {}),
              ...(typeof state?.mcpUrl === "string" ? { mcpUrl: state.mcpUrl } : {}),
              ...(typeof state?.centralMcpUrl === "string"
                ? { centralMcpUrl: state.centralMcpUrl }
                : {}),
              ...(typeof state?.managedHost === "string" ? { managedHost: state.managedHost } : {}),
              ...(typeof state?.managedPhase === "string"
                ? { managedPhase: state.managedPhase }
                : {}),
            },
          };
        }
        if (operation === "native-central-mcp-check") {
          if (!authorized() || !options.checkCentralMcp || Object.keys(params).length !== 0)
            throw Error("Central MCP discovery unavailable");
          const result = await options.checkCentralMcp();
          if (!authorized() || disposed) throw Error("Agent Manager is no longer active");
          return { ok: true, data: result };
        }
        if (operation === "native-pairing-open") {
          if (!options.openNativeRelay || !authorized()) throw Error("Native relay unavailable");
          const profile = pairingProfile();
          if (profile !== "hosted" && profile !== "native")
            throw Error("Unsupported relay panel profile");
          await options.openNativeRelay(profile);
          return { ok: true };
        }
        if (operation === "native-pairing-code") {
          const access = params.access;
          if (
            !["read-only", "approval-required", "full-access"].includes(access) ||
            !options.createNativeOAuthCode
          )
            throw Error("Unsupported native pairing access");
          const profile = pairingProfile();
          const current = await options.relayStatus?.(profile);
          if (current?.phase !== "connected" || !current.pending)
            return { ok: false, message: "Start an MCP sign-in first. No pending OAuth approval." };
          if (
            access === "full-access" &&
            (!["hosted", "native-short", "grouped-short", "native", "grouped"].includes(profile) ||
              current.fullAccessPairing !== true)
          )
            throw Error(
              "Full Access pairing requires one pending OAuth sign-in on an eligible Hosted or Native endpoint",
            );
          if (
            !(await confirm(
              access === "full-access"
                ? "Create Full Access OAuth pairing code?"
                : "Create a one-time MCP pairing code?",
              "Only continue if you initiated the pending " +
                profile +
                " sign-in. Scope: " +
                (access === "full-access"
                  ? "Full Access OAuth. This client can operate SAH, modify environment settings and source control. A separate workspace grant can enable automatic commands with your OS permissions. The code is bound to this pending OAuth sign-in and does not itself grant a workspace."
                  : (access === "read-only" ? "Read only" : "Supervised (requires approval)") +
                    ". The code does not grant a workspace or Full Access."),
              access === "full-access" ? "Create Full Access code" : "Create code",
            ))
          )
            return { ok: true, cancelled: true };
          const approval = await options.createNativeOAuthCode(access, profile);
          // The controller rechecks pending approvals before issuing the code.
          if (!authorized() || parent.isDestroyed() || disposed)
            throw Error("Agent Manager is no longer active");
          return { ok: true, data: approval };
        }
        if (operation === "native-pairing-clear") {
          if (!options.clearNativePending) throw Error("Native pairing unavailable");
          const profile = pairingProfile();
          await options.clearNativePending(profile);
          const state = await options.relayStatus?.(profile);
          return {
            ok: true,
            data: {
              paired: state?.paired === true,
              phase: typeof state?.phase === "string" ? state.phase : "unavailable",
              pending:
                Number.isSafeInteger(state?.pending) && state.pending > 0 ? state.pending : 0,
              fullAccessPairing: state?.fullAccessPairing === true,
              autoStart: state?.autoStart === true,
              ...(typeof state?.host === "string" ? { host: state.host } : {}),
              ...(typeof state?.mcpUrl === "string" ? { mcpUrl: state.mcpUrl } : {}),
              ...(typeof state?.centralMcpUrl === "string"
                ? { centralMcpUrl: state.centralMcpUrl }
                : {}),
              ...(typeof state?.managedHost === "string" ? { managedHost: state.managedHost } : {}),
              ...(typeof state?.managedPhase === "string"
                ? { managedPhase: state.managedPhase }
                : {}),
            },
          };
        }
        if (operation === "dc-bridge-status") return { ok: true, data: await bridgeInfo() };
        if (operation === "dc-bridge-start-sign-in") {
          const access = params.access;
          if (!["read-only", "approval-required"].includes(access))
            throw Error("Choose Read only or Supervised access");
          if (bridgeChanging || bridgePairing.active()) throw Error("DC enrollment is busy");
          if (
            !(await confirm(
              "Pair Desktop Commander on this Mac?",
              "Open the local SAH OAuth approval page and create a one-time " +
                (access === "read-only" ? "Read only" : "Supervised") +
                " code. Select the same scope in the browser. This does not grant workspace access.",
              "Start DC pairing",
            ))
          )
            return { ok: true, cancelled: true };
          if (bridgeChanging) throw Error("DC enrollment is busy");
          const approval = await bridgePairing.start(access);
          if (!authorized() || parent.isDestroyed() || disposed) {
            await bridgePairing.cancel();
            throw Error("Agent Manager is no longer active");
          }
          return { ok: true, data: { ...approval, bridge: await bridgeInfo() } };
        }
        if (operation === "dc-bridge-cancel-sign-in") {
          await bridgePairing.cancel();
          return { ok: true, data: await bridgeInfo() };
        }
        if (operation === "dc-bridge-test") {
          if (bridgeChanging || bridgePairing.active()) throw Error("Finish DC sign-in first");
          const cfg = await bridgeConfig(bridgeFolder);
          if (!cfg.enabled || cfg.url !== (await bridgeEndpoint()))
            throw Error("Enable the current local DC Bridge first");
          const saved = await refreshCredential(bridgeFolder, cfg);
          if (!saved) throw Error("DC Bridge sign-in required");
          const client = new BridgeClient(cfg.url, saved.token, {
            timeoutMs: 5000,
            guard: async () => {
              const live = await bridgeCredential(bridgeFolder, cfg);
              if (!live || live.token !== saved.token)
                throw Error("Bridge access changed; sign in again");
            },
          });
          try {
            await client.connect();
            const tools = await client.list();
            return { ok: true, data: { toolCount: tools.length } };
          } finally {
            await client.close();
          }
        }
        if (operation === "dc-bridge-enable" || operation === "dc-bridge-disable") {
          if (bridgePairing.active()) throw Error("Cancel the pending DC sign-in first");
          if (bridgeChanging) throw Error("Bridge access change in progress");
          bridgeChanging = true;
          try {
            const enable = operation === "dc-bridge-enable";
            const current = await bridgeInfo();
            if (enable && !current.endpoint) throw Error("Local SAH endpoint unavailable");
            if (
              !(await confirm(
                enable ? "Enable Desktop Commander Bridge?" : "Disable Desktop Commander Bridge?",
                enable
                  ? "Allow this OS user to enroll a separate SAH OAuth client through the packaged local bridge. Login and Harness grant still require approval. The existing Native MCP stays enabled."
                  : "Remove the local bridge credential and block new bridge requests. Revoke the OAuth client in Connections and its Harness grant in Connections to stop other copies or previously admitted work.",
                enable ? "Enable bridge" : "Disable bridge",
              ))
            )
              return { ok: true, cancelled: true };
            const target = enable ? await bridgeEndpoint() : null;
            if (enable && current.endpoint !== target)
              throw Error("Local MCP endpoint changed; retry");
            await configureBridge(bridgeFolder, enable, target);
            return { ok: true, data: await bridgeInfo() };
          } finally {
            bridgeChanging = false;
          }
        }
        let pickedRoot;
        if (isManagerWrite(operation)) {
          const state = await c.status();
          if (state.active || state.config?.remoteSession)
            return {
              ok: false,
              message:
                "Finish running work and revoke remote access before changing settings or restoring files.",
            };
          if (operation === "skill-root-add") {
            const r = await dialog.showOpenDialog(parent, {
              title: "Choose trusted skill collection",
              properties: ["openDirectory"],
            });
            if (r.canceled || r.filePaths.length !== 1) return { ok: true, cancelled: true };
            if (!authorized()) throw Error("Agent Manager is no longer active");
            pickedRoot = r.filePaths[0];
          }
          const detail =
            (pickedRoot ? "Trusted local folder: " + pickedRoot + "\n\n" : "") +
            (operation === "checkpoint-restore"
              ? "Restore the reviewed files only if their current SHA256 and modes still match. A new backup is made first.\n\n"
              : operation === "hooks-save"
                ? "Configured command hooks run local project code as your OS user. Only enable commands you trust.\n\n"
                : operation === "mcp-save"
                  ? "External tools can send data to third parties or execute a locally configured process. Confirm the endpoint, executable and allowlist.\n\n"
                  : operation === "autonomy-save"
                    ? "The trusted local model receives bounded workspace context on loopback. Host-configured command hooks may still run locally.\n\n"
                    : operation === "plugins-save"
                      ? "Declarative workflows execute allowlisted read-only operations. Host-configured hooks still apply.\n\n"
                      : operation === "mcp-reset"
                        ? "This replaces all custom MCP entries with the four bundled defaults.\n\n"
                        : "") +
            "Local policy changes invalidate previously queued approvals. Re-grant the MCP session when ready.";
          if (operation === "mcp-probe") {
            if (
              !(await confirm(
                "Test this MCP server?",
                "Server: " +
                  String(params.name ?? "").slice(0, 48) +
                  "\n\nConnect and list allowed tools only. HTTP contacts the configured endpoint; STDIO starts the locally configured executable as your OS user. No tool calls or workspace data are sent by the diagnostic itself.",
                "Test connection",
              ))
            )
              return { ok: true, cancelled: true };
          } else if (!(await confirm("Save local agent change?", detail, "Confirm change")))
            return { ok: true, cancelled: true };
        }
        try {
          return {
            ok: true,
            data: await managerAction(c, operation, params, {
              pickedRoot,
              localHealth,
              clients,
              relayStatus: options.relayStatus,
            }),
          };
        } catch (err) {
          return {
            ok: false,
            message:
              err instanceof Error
                ? String(err.message).slice(0, 300)
                : "Local management operation refused",
          };
        }
      }
      if (action === "status") return { ok: true, state: await c.status() };
      if (action === "pick") {
        const r = await dialog.showOpenDialog(parent, { properties: ["openDirectory"] });
        if (!r.canceled && r.filePaths.length === 1 && authorized())
          selectedRoots.set(parent, r.filePaths[0]);
        return { ok: true, root: selectedRoots.get(parent) ?? null };
      }
      if (action === "configure") {
        const previous = (await c.status()).config;
        const root = selectedRoots.get(parent) ?? previous?.root;
        if (!root) throw Error("Choose a dedicated workspace");
        if (
          !(await confirm(
            "Save runtime and workspace?",
            root +
              "\n" +
              input.provider +
              (input.provider === "mcp-driven"
                ? "\nNo model API or login. A separately granted MCP client can browse eligible filenames."
                : " / " +
                  input.model +
                  "\nOnly explicitly approved files will be sent to the selected model endpoint."),
            "Save profile",
          ))
        )
          return { ok: true, state: await c.status() };
        await c.configure({ root, provider: input.provider, model: input.model, key: input.key });
        selectedRoots.delete(parent);
      } else if (action === "sdk-status") {
        try {
          await claudeRuntime(runtimeDir);
          return { ok: true, ready: true };
        } catch {
          return { ok: true, ready: false };
        }
      } else if (action === "clients") return { ok: true, clients: await clients() };
      else if (action === "grant") {
        const chosen = (await clients()).find((s) => s.id === input.id);
        if (!chosen) throw Error("Session unavailable");
        const cfg = (await c.status()).config;
        const scope =
          cfg?.provider === "mcp-driven"
            ? "\nMay browse eligible filenames within the selected workspace, queue tasks, command requests or native DC operations, read snapshots/output you approve, and submit plans/proposals. Can cancel only its own running command. Cannot approve disclosures, commands or edits."
            : "\nMay queue one-file tasks and see their status. Cannot approve model calls or file writes.";
        if (
          await confirm(
            "Grant remote harness access?",
            chosen.label + "\nWorkspace: " + (cfg?.root ?? "Not configured") + scope,
            "Grant access",
          )
        )
          await c.setRemote(chosen.id, "approval-required", {
            append: cfg?.provider === "mcp-driven",
          });
      } else if (action === "grant-full-access") {
        const chosen = (await clients()).find((s) => s.id === input.id);
        const cfg = (await c.status()).config;
        if (!chosen?.fullAccess || cfg?.provider !== "mcp-driven")
          throw Error("Choose an active Full Access OAuth client and MCP Driven workspace");
        if (
          await confirm(
            "Enable Full Access for this MCP client?",
            chosen.label +
              "\nWorkspace: " +
              cfg.root +
              "\n\nThis client can execute DC shell commands, create and modify files, search, run project commands and automatically share results without per-operation prompts. Allowlisted external MCP tools may send arguments to third-party services; local memory is scoped to this workspace and OAuth session. Shell commands run as your OS user and can access files and networks beyond the workspace. Only grant this to a trusted client. Revoke stops new work and closes the managed DC worker; escaped processes and completed changes cannot be undone automatically. This grant lasts until revoked, changed or SAH exits.",
            "Enable Full Access",
          )
        )
          await c.setRemote(chosen.id, "full-access", { append: true });
      } else if (action === "revoke") {
        if (input.id !== undefined && typeof input.id !== "string")
          throw Error("Invalid OAuth session");
        await c.setRemote(
          null,
          "approval-required",
          input.id === undefined ? {} : { revokeId: input.id },
        );
      } else if (action === "set-full-access-policy") {
        await c.setFullAccessPolicy({ allowEnv: input?.allowEnv === true });
      } else if (action === "close-dc") {
        if (
          await confirm(
            "Close the native DC session?",
            "This terminates the local worker and its managed process group. Existing handles become invalid.",
            "Close worker",
          )
        )
          await c.closeDc();
      } else if (action === "create") {
        const cfg = (await c.status()).config;
        if (
          cfg?.provider === "mcp-driven" &&
          !(await confirm(
            "Queue task for the granted MCP client?",
            "The client will see the filename and task goal. File contents require separate approval.\n" +
              input.file +
              "\n" +
              input.goal,
            "Queue task",
          ))
        )
          return { ok: true, state: await c.status() };
        const j = await c.create(input);
        return { ok: true, job: j, state: await c.status() };
      } else if (action === "get") return { ok: true, job: await c.store.get(input.id) };
      else if (action === "resume-unstarted" || action === "acknowledge-recovery") {
        const j = await c.store.get(input.id);
        if (j.revision !== input.expectedRevision) throw Error("Review changed; refresh the job");
        const resume = action === "resume-unstarted";
        if (
          resume
            ? j.recoveryState !== "needs_reapproval"
            : !["needs_reapproval", "needs_reconciliation"].includes(j.recoveryState)
        )
          throw Error("Job is not eligible for this recovery action");
        const detail = JSON.stringify(
          {
            id: j.id,
            workspace: j.root,
            goal: j.goal,
            kind: j.kind,
            file: j.file,
            command: j.command,
            agent: j.agentRequest,
            external: j.externalRequest,
            dc: j.dcRequest,
            directChanges: j.directChanges,
            files: j.files,
          },
          null,
          2,
        );
        if (
          await confirm(
            resume
              ? "Reapprove and resume this never-started job?"
              : "Close recovery review without replay?",
            (resume
              ? "The same Job ID will be queued under the current local Full Access grant."
              : "Review workspace effects first. This records your decision not to replay; it does not claim that the original operation succeeded.") +
              "\n\n" +
              detail,
            resume ? "Resume job" : "Close review",
          )
        ) {
          if (resume) await c.resumeUnstarted(j.id, j.revision);
          else await c.acknowledgeRecovery(j.id, j.revision);
        }
        return { ok: true, job: await c.store.get(j.id), state: await c.status() };
      } else if (action === "cancel") {
        c.cancel();
      } else if (action === "share") {
        const j = await c.store.get(input.id);
        const detail =
          j.kind === "agent"
            ? JSON.stringify(j.agentResult ?? {}, null, 2)
            : j.kind === "external"
              ? JSON.stringify(j.externalResult ?? {}, null, 2)
              : j.kind === "dc"
                ? JSON.stringify(j.dcResult ?? {}, null, 2)
                : j.kind === "command"
                  ? JSON.stringify(j.commandResult ?? {}, null, 2)
                  : String(j.summary ?? "");
        if (
          await confirm(
            "Share this reviewed result with the requesting MCP client?",
            detail,
            "Share result",
          )
        )
          await c.share(input.id);
      } else if (action === "step") {
        const j = await c.store.get(input.id),
          cfg = (await c.status()).config;
        const detail =
          "Workspace: " +
          j.root +
          "\n" +
          (j.kind === "batch" ? "Files: " + j.files.join("\n") : "File: " + j.file) +
          "\nTask: " +
          j.goal;
        if (j.kind === "agent" && input.action === "run_agent") {
          const reviewed = await c.previewAgent(j.id);
          if (input.expectedHash !== j.agentRequestHash)
            throw Error("Agent request changed; reopen review");
          const agentDetail =
            "Workspace: " +
            j.root +
            "\nOperation: " +
            reviewed.request.operation +
            "\nArguments: " +
            reviewed.request.argumentsJson +
            "\n\nAgent tools may read workspace instructions or local skill resources, update private task state, create a Git worktree, or restore reviewed source files. Configured local hooks may execute. Output requires separate review.";
          if (!(await confirm("Run this reviewed agent operation?", agentDetail, "Run agent tool")))
            return { ok: true, job: j, state: await c.status() };
          const result = await c.step(j.id, "run_agent", reviewed.hash);
          return { ok: true, job: result, state: await c.status() };
        } else if (j.kind === "external" && input.action === "run_external") {
          const reviewed = await c.previewExternal(j.id);
          if (input.expectedHash !== j.externalRequestHash)
            throw Error("External MCP request changed; reopen review");
          const { server, request } = reviewed;
          const target =
            server.transport === "http"
              ? server.url
              : server.builtin
                ? "Bundled " + server.builtin
                : server.command + " " + JSON.stringify(server.args);
          const externalDetail =
            "Server: " +
            server.name +
            "\nTransport: " +
            server.transport +
            "\nTarget: " +
            target +
            "\nRequest: " +
            JSON.stringify(request, null, 2) +
            "\n\nThis sends the reviewed arguments to an external service or runs a locally configured executable. Results require separate sharing approval. Do not send confidential data without authorization.";
          if (
            !(await confirm(
              "Run this reviewed external MCP operation?",
              externalDetail,
              "Run external tool",
            ))
          )
            return { ok: true, job: j, state: await c.status() };
          const result = await c.step(j.id, "run_external", reviewed.hash);
          return { ok: true, job: result, state: await c.status() };
        } else if (j.kind === "dc" && input.action === "run_dc") {
          const reviewed = await c.previewDc(j.id);
          const dcDetail =
            "Workspace: " +
            j.root +
            "\nDC tool: " +
            reviewed.effectiveTool +
            "\nArguments: " +
            JSON.stringify(reviewed.args, null, 2) +
            "\n\nThis runs the local Desktop Commander worker with your OS permissions. Shell commands and document rendering may access files or the network. It is not an OS sandbox. Results require separate sharing approval.";
          // A native dialog can clip large arguments; the renderer below
          // displays the complete JSON and binds the selected request.
          if (input.expectedHash !== j.dcRequestHash)
            throw Error("DC request changed; reopen review");
          if (
            !(await confirm(
              "Run this reviewed Desktop Commander operation?",
              dcDetail,
              "Run DC tool",
            ))
          )
            return { ok: true, job: j, state: await c.status() };
          const result = await c.step(j.id, "run_dc", reviewed.hash);
          return { ok: true, job: result, state: await c.status() };
        } else if (j.kind === "command" && input.action === "run") {
          const reviewed = await c.previewCommand(j.id);
          const commandDetail =
            "Workspace: " +
            j.root +
            "\nWorking directory: " +
            reviewed.cwd +
            "\nExecutable: " +
            reviewed.executable +
            "\nArguments: " +
            JSON.stringify(reviewed.command.args) +
            "\nTimeout: " +
            reviewed.command.timeoutMs +
            " ms\n\nThis runs local code with your OS permissions. It may modify files, access credentials, or use the network. There is no OS sandbox. Output stays private until separately shared.";
          if (!(await confirm("Run this exact project command?", commandDetail, "Run command")))
            return { ok: true, job: j, state: await c.status() };
          const result = await c.step(j.id, "run", reviewed.hash);
          return { ok: true, job: result, state: await c.status() };
        } else if (j.mode === "mcp-driven" && input.action === "release") {
          if (input.expectedHash !== j.originalHash) throw Error("Snapshot changed; reopen review");
          if (
            !(await confirm(
              "Share this reviewed source snapshot with ChatGPT?",
              detail +
                "\nSHA256: " +
                j.originalHash +
                "\nThe approved MCP client will receive the exact source text. Confirm that it contains no restricted information.",
              "Share snapshot",
            ))
          )
            return { ok: true, job: j, state: await c.status() };
        } else if (j.mode === "mcp-driven" && input.action === "generate") {
          if (input.expectedHash !== j.planHash) throw Error("Plan changed; reopen review");
          if (
            !(await confirm(
              "Approve the reviewed plan?",
              detail +
                "\nPlan SHA256: " +
                j.planHash +
                "\nThe MCP client may submit its proposal. No file is modified.",
              "Approve plan",
            ))
          )
            return { ok: true, job: j, state: await c.status() };
        } else if (
          (input.action === "plan" || input.action === "generate") &&
          j.mode !== "mcp-driven"
        ) {
          if (
            !(await confirm(
              input.action === "plan"
                ? "Send selected file to the model?"
                : "Approve plan and run model?",
              detail + "\nEndpoint: " + cfg?.provider + " / " + cfg?.model,
              "Run stage",
            ))
          )
            return { ok: true, job: j, state: await c.status() };
        } else if (input.action === "apply") {
          if (j.mode === "mcp-driven" && input.expectedHash !== j.proposedHash)
            throw Error("Proposal changed; reopen review");
          if (
            !(await confirm(
              j.kind === "batch"
                ? "Apply all reviewed replacements?"
                : "Apply the reviewed replacement?",
              detail +
                "\nSHA256: " +
                j.proposedHash +
                "\nPassed gate: " +
                j.gate?.name +
                "\nNo project-wide tests are implied. Batch writes are individually atomic with guarded best-effort rollback, not a filesystem transaction.",
              "Apply exact change",
            ))
          )
            return { ok: true, job: j, state: await c.status() };
        } else if (input.action === "reject") {
          if (!(await confirm("Reject this task?", detail, "Reject")))
            return { ok: true, job: j, state: await c.status() };
        }
        const result = await c.step(input.id, input.action);
        return { ok: true, job: result, state: await c.status() };
      } else throw Error("Unsupported operation");
      return { ok: true, state: await c.status() };
    } catch {
      return {
        ok: false,
        message:
          "Operation refused or failed. Check the workspace, model profile, session grant and current job stage.",
      };
    }
  }
  async function initialize() {
    if (disposed) throw Error("Harness is closing");
    const line = readLines("runtime\nready", { offset: 1, length: 1 });
    if (line.text !== "ready" || replaceExact("ready", "ready", "ok") !== "ok")
      throw Error("Commander core failed self-check");
    // Loads the native engine and creates the private journal while the app
    // starts, even if no Harness or Remote window is ever opened.
    await get();
    if (!integratedRegistered && typeof options.isTrustedManagerRenderer === "function") {
      ipcMain.handle(integratedChannel, async (e, request) => {
        const authorized = () => !disposed && options.isTrustedManagerRenderer(e, request);
        if (!authorized()) throw Error("Unauthorized Agent Manager renderer");
        if (
          !request ||
          typeof request !== "object" ||
          typeof request.action !== "string" ||
          ![
            "manager",
            "status",
            "pick",
            "configure",
            "sdk-status",
            "clients",
            "grant",
            "grant-full-access",
            "revoke",
            "close-dc",
            "create",
            "get",
            "cancel",
            "share",
            "step",
          ].includes(request.action) ||
          Buffer.byteLength(JSON.stringify(request)) > 96 * 1024
        )
          throw Error("Invalid Agent Manager request");
        const parent = BrowserWindow.fromWebContents(e.sender);
        return callLocal(parent, request.action, request.input ?? {}, authorized);
      });
      integratedRegistered = true;
    }
  }
  const sections = new Set([
    "runtime",
    "overview",
    "skills",
    "hooks",
    "mcp",
    "context",
    "tasks",
    "checkpoints",
    "worktrees",
    "audit",
    "autonomy",
    "observability",
  ]);
  async function open(section = "runtime") {
    if (!sections.has(section)) section = "runtime";
    if (disposed) throw Error("Harness is closing");
    await initialize();
    if (window && !window.isDestroyed()) {
      window.show();
      window.focus();
      window.webContents.send("t3-standalone-harness:section", section);
      return;
    }
    window = new BrowserWindow({
      title: "SAH - Agent Manager",
      width: 1180,
      height: 850,
      minWidth: 820,
      minHeight: 620,
      show: false,
      webPreferences: {
        preload: NodePath.join(here, "harness-preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
        partition: "t3-standalone-harness",
      },
    });
    const w = window;
    w.webContents.session.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    w.webContents.session.setPermissionCheckHandler(() => false);
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    w.webContents.on("will-redirect", (e) => e.preventDefault());
    if (!registered) {
      ipcMain.handle(channel, async (e, action, input) => {
        const parent = window;
        const authorized = () =>
          !disposed &&
          !!parent &&
          !parent.isDestroyed() &&
          window === parent &&
          e.sender === parent.webContents &&
          e.senderFrame === parent.webContents.mainFrame &&
          e.senderFrame?.url === url;
        if (!authorized()) throw Error("Unauthorized harness panel");
        return callLocal(parent, action, input, authorized);
      });
      registered = true;
    }
    w.on("closed", () => {
      if (window === w) window = null;
    });
    w.once("ready-to-show", () => {
      if (!w.isDestroyed()) w.show();
    });
    await w.loadFile(NodePath.join(here, "harness.html"));
    if (!w.isDestroyed()) w.webContents.send("t3-standalone-harness:section", section);
  }
  return {
    open,
    initialize,
    close: async () => {
      disposed = true;
      await bridgePairing.cancel();
      if (integratedRegistered) {
        ipcMain.removeHandler(integratedChannel);
        integratedRegistered = false;
      }
      if (registered) {
        ipcMain.removeHandler(channel);
        registered = false;
      }
      if (window && !window.isDestroyed()) window.destroy();
      if (loading) await loading.catch(() => {});
      if (controller) await controller.close();
    },
  };
}
