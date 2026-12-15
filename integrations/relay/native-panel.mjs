import { BrowserWindow, ipcMain, dialog, clipboard } from "electron";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createProfileRuntime } from "./profile-runtime.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const channel = "t3-native-remote:action";
export function createNativePanel(options) {
  const runtime = createProfileRuntime(options);
  let window = null,
    disposed = false,
    registered = false,
    windowProfile = "hosted";
  const url = pathToFileURL(path.join(here, "remote-panel.html")).href;
  async function initialize() {
    if (disposed) return;
    await runtime.initialize();
  }
  async function open(profile = "hosted") {
    if (disposed) throw new Error("Remote panel is shutting down");
    if (!["native", "hosted"].includes(profile)) throw Error("Unsupported relay panel profile");
    await runtime.controller(profile);
    if (window && !window.isDestroyed()) {
      if (windowProfile === profile) {
        window.show();
        window.focus();
        return;
      }
      window.destroy();
    }
    windowProfile = profile;
    window = new BrowserWindow({
      title: "SAH - Dev Relay",
      width: 640,
      height: 720,
      minWidth: 500,
      minHeight: 540,
      show: false,
      webPreferences: {
        preload: path.join(here, "remote-preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
        partition: "t3-native-remote",
      },
    });
    const w = window;
    w.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) =>
      callback(false),
    );
    w.webContents.session.setPermissionCheckHandler(() => false);
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (event) => event.preventDefault());
    w.webContents.on("will-redirect", (event) => event.preventDefault());
    if (!registered) {
      ipcMain.handle(channel, async (event, action, input) => {
        const owner = window;
        if (
          !owner ||
          owner.isDestroyed() ||
          event.sender !== owner.webContents ||
          event.senderFrame !== owner.webContents.mainFrame ||
          event.senderFrame.url !== url ||
          disposed
        )
          throw new Error("Unauthorized remote panel");
        const profile = windowProfile;
        const managed = profile === "native" && runtime.isManaged();
        if (managed && !["status", "copy-url", "create-code", "clear-pending"].includes(action))
          return { ok: false, message: "Manage the app-owned relay in Settings → Connections." };
        const c = await runtime.controller(profile);
        try {
          if (action === "status") return { ok: true, state: { ...c.state(), managed, profile } };
          if (action === "pair") await c.pair({ host: input?.host, code: input?.code });
          else if (action === "start") await c.start();
          else if (action === "stop") await c.stop();
          else if (action === "auto-start") {
            if (typeof input?.enabled !== "boolean") throw Error("Invalid startup preference");
            if (input.enabled) {
              const current = c.state();
              const answer = await dialog.showMessageBox(owner, {
                type: "warning",
                buttons: ["Cancel", "Enable auto-start"],
                defaultId: 0,
                cancelId: 0,
                message: "Connect to this Dev relay whenever SAH opens?",
                detail:
                  "Only the enrolled host " +
                  current.host +
                  " and existing OAuth permissions are used. Local task approval is still required.",
              });
              if (answer.response === 1) await c.setAutoStart(true);
            } else await c.setAutoStart(false);
          } else if (action === "forget") {
            const answer = await dialog.showMessageBox(owner, {
              type: "warning",
              buttons: ["Cancel", "Forget local device"],
              defaultId: 0,
              cancelId: 0,
              message: "Revoke this device on the Dev server first.",
              detail:
                "This removes the local enrollment only. It does not revoke the remote registry or any external MCP OAuth session.",
            });
            if (answer.response === 1) await c.forget();
          } else if (action === "copy-url") {
            const value = c.state().mcpUrl;
            if (value) clipboard.writeText(value);
          } else if (action === "create-code") {
            const access = input?.access;
            if (access === "full-access") {
              if (c.state().fullAccessPairing !== true)
                throw Error("Full Access pairing requires one pending OAuth sign-in");
              const answer = await dialog.showMessageBox(owner, {
                type: "warning",
                buttons: ["Cancel", "Create Full Access code"],
                defaultId: 0,
                cancelId: 0,
                message: "Create Full Access OAuth pairing code?",
                detail:
                  "Only continue if you initiated the pending " +
                  profile +
                  " sign-in. Scope: Full Access OAuth. This client can operate SAH, modify environment settings and source control. A separate workspace grant can enable automatic commands with your OS permissions. The code is bound to this pending OAuth sign-in and does not itself grant a workspace.",
              });
              if (answer.response !== 1)
                return { ok: true, state: { ...c.state(), managed, profile } };
            }
            const result = await c.createOAuthCode(access);
            return { ok: true, state: { ...c.state(), managed, profile }, approval: result };
          } else if (action === "clear-pending") {
            await c.clearPending();
            return { ok: true, state: { ...c.state(), managed, profile } };
          } else throw new Error("Unsupported operation");
          return { ok: true, state: { ...c.state(), managed, profile } };
        } catch {
          // No transport errors or credential values are reflected to the renderer.
          return {
            ok: false,
            state: { ...c.state(), managed, profile },
            message:
              "Operation refused or unavailable. Check the Dev hostname, enrollment and local SAH backend.",
          };
        }
      });
      registered = true;
    }
    w.on("closed", () => {
      if (window === w) window = null;
    });
    w.once("ready-to-show", () => {
      if (!w.isDestroyed()) w.show();
    });
    await w.loadFile(path.join(here, "remote-panel.html"));
  }
  return {
    open,
    initialize,
    createOAuthCode: async (access, profile = "native") => {
      if (disposed) throw Error("Remote panel is shutting down");
      return runtime.createOAuthCode(access, profile);
    },
    clearPending: async (profile = "native") => {
      if (disposed) throw Error("Remote panel is shutting down");
      return runtime.clearPending(profile);
    },
    checkCentralMcp: async () => {
      if (disposed) throw Error("Remote panel is shutting down");
      return runtime.checkCentralMcp();
    },
    diagnostics: async (profile = "native") => {
      if (disposed)
        return { paired: false, phase: "unavailable", pending: 0, managedPhase: "stopped" };
      return runtime.diagnostics(profile);
    },
    startManaged: async (host) => runtime.startManaged(host),
    stopManaged: async () => runtime.stopManaged(),
    toolGroups: async () => runtime.toolGroups(),
    configureToolGroups: async (selected) => runtime.configureGroups(selected),
    close: async () => {
      disposed = true;
      if (registered) {
        ipcMain.removeHandler(channel);
        registered = false;
      }
      if (window && !window.isDestroyed()) window.destroy();
      await runtime.close();
    },
  };
}
