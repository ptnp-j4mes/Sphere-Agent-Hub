import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { parse } from "acorn";

const expectedDesktopBridgeApis = [
  "getClientPlatform",
  "getLocalEnvironmentBootstraps",
  "getPathForFile",
  "pickFolder",
];
const clerkPasskeysGlobal = "__clerk_internal_electron_passkeys";
const preloadExecutionTimeoutMs = 1_000;
const desktopPackage = JSON.parse(
  NodeFS.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const electronVersion = desktopPackage.dependencies.electron;

const isSyntaxNode = (value) =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const inspectBundle = (source) => {
  const runtimeImports = [];
  const visit = (node) => {
    if (node.type === "ImportExpression") {
      throw new Error("Desktop preload bundle contains a dynamic import() call");
    }

    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      if (node.callee.name === "require") {
        const [argument] = node.arguments;
        if (node.arguments.length !== 1 || argument?.type !== "Literal") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        if (typeof argument.value !== "string") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        runtimeImports.push(argument.value);
      }
    }

    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isSyntaxNode(item)) visit(item);
        }
      } else if (isSyntaxNode(child)) {
        visit(child);
      }
    }
  };

  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  return runtimeImports;
};

const createSandboxModules = (exposedGlobals) => {
  const ipcRenderer = {
    invoke: () => Promise.resolve(undefined),
    on: () => undefined,
    removeListener: () => undefined,
    sendSync: () => undefined,
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => exposedGlobals.set(name, api),
    },
    ipcRenderer,
    webUtils: {
      getPathForFile: () => "",
    },
    webFrame: {
      getZoomFactor: () => 1.25,
    },
  };

  return new Map([
    ["electron", electron],
    ["electron/common", electron],
    ["electron/renderer", electron],
    ["events", NodeEvents.default],
    ["node:events", NodeEvents.default],
    ["timers", NodeTimers.default],
    ["node:timers", NodeTimers.default],
    ["url", NodeURL.default],
    ["node:url", NodeURL.default],
  ]);
};

const executeBundle = (source, sandboxModules, platform) => {
  const sandboxProcess = {
    contextIsolated: true,
    platform,
    versions: { electron: electronVersion },
  };
  const requireSandboxModule = (moduleName) => {
    if (!sandboxModules.has(moduleName)) {
      throw new Error(
        `Unsupported sandbox module requested during preload execution: ${moduleName}`,
      );
    }
    return sandboxModules.get(moduleName);
  };

  // Only the browser APIs exercised by the desktop preload are modeled here.
  // Keep the restricted require allowlist and run lifecycle callbacks inside
  // the same timeout-bounded VM, rather than skipping macOS initialization.
  const context = NodeVM.createContext({
    process: sandboxProcess,
    require: requireSandboxModule,
  });
  const options = {
    filename: "desktop-preload.cjs",
    timeout: preloadExecutionTimeoutMs,
  };
  NodeVM.runInContext(
    "(() => {" +
      "const listeners = new Map();" +
      "const properties = new Map();" +
      "globalThis.document = { documentElement: { style: {" +
      "setProperty: (name, value) => properties.set(name, String(value))," +
      "getPropertyValue: (name) => properties.get(name) ?? ''" +
      "} } };" +
      "globalThis.window = {" +
      "addEventListener(type, callback, options) {" +
      "const entries = listeners.get(type) ?? [];" +
      "entries.push({ callback, once: options?.once === true });" +
      "listeners.set(type, entries);" +
      "}," +
      "dispatchEvent(event) {" +
      "const entries = [...(listeners.get(event.type) ?? [])];" +
      "for (const entry of entries) {" +
      "if (entry.once) listeners.set(event.type, (listeners.get(event.type) ?? []).filter(item => item !== entry));" +
      "entry.callback(event);" +
      "}" +
      "return true;" +
      "}" +
      "};" +
      "})();",
    context,
    options,
  );
  NodeVM.runInContext(source, context, options);
  NodeVM.runInContext(
    "window.dispatchEvent({ type: 'DOMContentLoaded' }); window.dispatchEvent({ type: 'resize' });",
    context,
    options,
  );
};

export const verifyPreloadBundle = (source) => {
  const runtimeImports = inspectBundle(source);
  for (const platform of ["darwin", "linux", "win32"]) {
    const exposedGlobals = new Map();
    const sandboxModules = createSandboxModules(exposedGlobals);
    const unsupportedImports = [...new Set(runtimeImports)]
      .filter((moduleName) => !sandboxModules.has(moduleName))
      .toSorted();

    if (unsupportedImports.length > 0) {
      throw new Error(
        `Desktop preload bundle contains unsupported sandbox imports: ${unsupportedImports.join(", ")}`,
      );
    }

    executeBundle(source, sandboxModules, platform);

    const desktopBridge = exposedGlobals.get("desktopBridge");
    const missingApis = expectedDesktopBridgeApis.filter(
      (api) => typeof desktopBridge?.[api] !== "function",
    );
    if (!exposedGlobals.has("desktopBridge")) missingApis.unshift("desktopBridge exposure");
    if (!exposedGlobals.has(clerkPasskeysGlobal))
      missingApis.push(`${clerkPasskeysGlobal} exposure`);

    if (missingApis.length > 0) {
      throw new Error(
        `Desktop preload bundle is missing executable APIs: ${missingApis.join(", ")}`,
      );
    }
  }
};

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const preloadUrl = new URL("../dist-electron/preload.cjs", import.meta.url);
  const source = await NodeFSP.readFile(preloadUrl, "utf8");
  verifyPreloadBundle(source);
}
