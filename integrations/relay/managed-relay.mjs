// App-owned relay ingress. No auxiliary T3 backend, no imported OAuth keys.
// Only the enrolled native and Gemini controllers can receive MCP requests.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import {
  domain,
  secret,
  tenantScope,
  shortNativeProfiles,
  hostedNativeScope,
} from "./protocol.mjs";
import { readCredential } from "./device.mjs";
import { privateFolder, atomicJSON } from "./native-gateway.mjs";
import { adoptLocalDevice } from "./registry-sqlite.mjs";
import { createRelay } from "./relay.mjs";

export function profileFolder(baseDir, profile) {
  if (
    !["native", "gemini", "grouped", "gemini-v2", "native-short", "grouped-short"].includes(profile)
  )
    throw Error("Unsupported MCP profile");
  return NodePath.join(
    baseDir,
    "agent-hub",
    Object.hasOwn(shortNativeProfiles, profile)
      ? "relay-" + profile
      : profile === "native"
        ? "relay"
        : profile === "grouped"
          ? "relay-grouped"
          : profile === "gemini-v2"
            ? "relay-gemini-v2"
            : "relay-gemini",
  );
}
async function ensureDevice(baseDir, host, profile) {
  const folder = profileFolder(baseDir, profile);
  await privateFolder(folder);
  const file = NodePath.join(folder, "credential.json");
  let d;
  try {
    d = await readCredential(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    d = {
      host,
      id: NodeCrypto.randomUUID(),
      key: secret(),
      scope: tenantScope(
        Object.hasOwn(shortNativeProfiles, profile)
          ? shortNativeProfiles[profile].prefix + secret()
          : "/" +
              (profile === "native"
                ? "desktop01"
                : profile === "grouped"
                  ? "native-grouped-v1"
                  : profile === "gemini-v2"
                    ? "gemini-static-v2"
                    : "gemini-root-v1") +
              "/" +
              secret(),
      ),
    };
    await atomicJSON(file, d);
  }
  if (d.host !== host) throw Error("Existing device hostname differs. Use its enrolled host.");
  if (Object.hasOwn(shortNativeProfiles, profile)) {
    hostedNativeScope(profile, d.scope);
    return d;
  }
  if (
    !d.scope ||
    (profile === "gemini"
      ? !d.scope.startsWith("/gemini-root-v1/")
      : profile === "grouped"
        ? !d.scope.startsWith("/native-grouped-v1/")
        : profile === "gemini-v2"
          ? !d.scope.startsWith("/gemini-static-v2/")
          : /^\/(?:gemini(?:-root)?-v1|gemini-static-v2|native-grouped-v1|native-root-v1|native-grouped-root-v1)\//.test(
              d.scope,
            ))
  )
    throw Error("Existing device is not compatible with the managed relay profile");
  return d;
}

async function launchNgrok({ host, port, folder }) {
  let executable;
  for (const path of ["/opt/homebrew/bin/ngrok", "/usr/local/bin/ngrok"]) {
    try {
      await NodeFSP.access(path, 1);
      executable = path;
      break;
    } catch {}
  }
  if (!executable) throw Error("Install ngrok on this Mac and configure its account first.");
  const config = NodePath.join(
    NodeOS.homedir(),
    "Library",
    "Application Support",
    "ngrok",
    "ngrok.yml",
  );
  await NodeFSP.access(config);
  const overlay = NodePath.join(folder, "ngrok-settings.json");
  // Disable the local inspection API and request capture. Never log tokens.
  await atomicJSON(overlay, { version: "3", agent: { web_addr: false, inspect_db_size: 0 } });
  const child = NodeChildProcess.spawn(
    executable,
    [
      "http",
      "http://127.0.0.1:" + port,
      "--url",
      "https://" + host,
      "--inspect=false",
      "--log=false",
      "--config",
      config,
      "--config",
      overlay,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  let exited = false;
  const done = new Promise((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return {
    alive: () => !exited,
    done,
    close: async () => {
      if (exited) return;
      child.kill("SIGTERM");
      let timer;
      try {
        await Promise.race([
          done,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2500);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (!exited) {
        child.kill("SIGKILL");
        await done;
      }
    },
  };
}
export async function createManagedRelay({ baseDir, host, launchTunnel = launchNgrok }) {
  host = domain(host);
  const folder = NodePath.join(baseDir, "agent-hub", "managed-relay");
  await privateFolder(folder);
  const native = await ensureDevice(baseDir, host, "native");
  const gemini = await ensureDevice(baseDir, host, "gemini");
  const geminiV2 = await ensureDevice(baseDir, host, "gemini-v2");
  const nativeShort = await ensureDevice(baseDir, host, "native-short");
  const groupedShort = await ensureDevice(baseDir, host, "grouped-short");
  await adoptLocalDevice(folder, host, nativeShort);
  await adoptLocalDevice(folder, host, groupedShort);
  await adoptLocalDevice(folder, host, native);
  await adoptLocalDevice(folder, host, gemini);
  await adoptLocalDevice(folder, host, geminiV2);
  await adoptLocalDevice(folder, host, await ensureDevice(baseDir, host, "grouped"));
  const relay = await createRelay({
    host,
    state: folder,
    listen: "127.0.0.1",
    port: 0,
    multiUser: true,
    rootScope: gemini.scope,
    geminiV2Scope: geminiV2.scope,
    nativeShortScope: nativeShort.scope,
    groupedShortScope: groupedShort.scope,
    logger: () => {},
  });
  let tunnel;
  try {
    tunnel = await launchTunnel({ host, port: relay.port, folder });
  } catch (error) {
    await relay.close();
    throw error;
  }
  let closing;
  const close = () =>
    (closing ??= (async () => {
      try {
        await tunnel.close();
      } finally {
        await relay.close();
      }
    })());
  if (tunnel.done) void tunnel.done.then(close).catch(() => {});
  return { host, port: relay.port, alive: () => !closing && tunnel.alive(), close };
}
