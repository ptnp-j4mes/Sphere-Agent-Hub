import { BrowserWindow, ipcMain, dialog, clipboard } from "electron";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createNativeController } from "./native-controller.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const channel = "t3-native-remote:action";
export function createNativePanel(options) {
  let window = null,
    controller = null,
    loading = null,
    disposed = false,
    registered = false;
  const getController = () =>
    controller
      ? Promise.resolve(controller)
      : (loading ??
        (loading = createNativeController(options)
          .then((c) => (controller = c))
          .finally(() => {
            loading = null;
          })));
  const url = pathToFileURL(path.join(here, "remote-panel.html")).href;
  async function initialize() {
    if (disposed) return;
    const c = await getController();
    if (!disposed) await c.startOnLaunch();
  }
  async function open() {
    if (disposed) throw new Error("Remote panel is shutting down");
    await getController();
    if (window && !window.isDestroyed()) {
      window.show();
      window.focus();
      return;
    }
    window = new BrowserWindow({
      title: "T3 Agent Hub - Dev Relay",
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
        const c = await getController();
        try {
          if (action === "status") return { ok: true, state: c.state() };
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
                message: "Connect to this Dev relay whenever T3 opens?",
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
            const result = await c.createOAuthCode(input?.access);
            return { ok: true, state: c.state(), approval: result };
          } else throw new Error("Unsupported operation");
          return { ok: true, state: c.state() };
        } catch {
          // No transport errors or credential values are reflected to the renderer.
          return {
            ok: false,
            state: c.state(),
            message:
              "Operation refused or unavailable. Check the Dev hostname, enrollment and local T3 backend.",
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
    createOAuthCode: async (access) => {
      if (disposed) throw Error("Remote panel is shutting down");
      return (await getController()).createOAuthCode(access);
    },
    diagnostics: async () => {
      if (disposed) return { paired: false, phase: "unavailable", autoStart: false, pending: 0 };
      const s = (await getController()).state();
      return {
        paired: s.paired,
        phase: s.phase,
        autoStart: s.autoStart,
        pending: s.pending,
        connectionAttempts: s.connectionAttempts,
        successfulConnections: s.successfulConnections,
        disconnects: s.disconnects,
        connectedSince: s.connectedSince,
        lastDisconnectedAt: s.lastDisconnectedAt,
        lastProbeAt: s.lastProbeAt,
        lastProbePassed: s.lastProbePassed,
      };
    },
    close: async () => {
      disposed = true;
      if (registered) {
        ipcMain.removeHandler(channel);
        registered = false;
      }
      if (window && !window.isDestroyed()) window.destroy();
      if (loading) await loading.catch(() => {});
      if (controller) await controller.close();
      controller = null;
    },
  };
}
