import { pathToFileURL } from "node:url";

interface NativeRemoteOptions {
  readonly modulePath: string;
  readonly harnessModulePath: string;
  readonly baseDir: string;
  readonly backend: () => Promise<string>;
  readonly bearer: () => Promise<string>;
}
interface NativeRemotePanel {
  readonly open: () => Promise<void>;
  readonly initialize: () => Promise<unknown>;
  readonly close: () => Promise<void>;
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
      } = await import(/* @vite-ignore */ pathToFileURL(options.modulePath).href);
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
      } = await import(/* @vite-ignore */ pathToFileURL(options.harnessModulePath).href);
      return module.createHarnessPanel(options);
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
export async function openNativeHarnessPanel(): Promise<void> {
  await (await harness()).open();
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
