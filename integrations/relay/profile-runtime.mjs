// One desktop backend with separate OAuth and tool exposure profiles. The
// managed ingress is owned by this app; starting it never grants a workspace.
import { createNativeController } from "./native-controller.mjs";
import { createManagedRelay, profileFolder } from "./managed-relay.mjs";
import { probePublicMcp, probeCentralMcp } from "./ops-public-probe.mjs";
import { domain, publicUrls, shortNativeProfiles, canonicalTenantScope } from "./protocol.mjs";
import * as NodePath from "node:path";
import { privateFolder, privateJSON, atomicJSON } from "./native-gateway.mjs";
import { groupRegistryView, normalizeGroupIds } from "./tool-groups.mjs";

const profiles = ["native", "gemini", "grouped", "gemini-v2", "native-short", "grouped-short"];
const checked = (value = "native") => {
  if (value !== "hosted" && !profiles.includes(value)) throw Error("Unsupported MCP profile");
  return value;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function centralEndpoint(state) {
  if (!state?.paired || !state.deviceId || !state.host || !state.mcpUrl) return "";
  try {
    const scope = new URL(state.mcpUrl).pathname;
    if (!canonicalTenantScope(scope) || publicUrls(state.host, scope).resource !== state.mcpUrl)
      return "";
    return publicUrls(state.host).resource;
  } catch {
    return "";
  }
}
export function createProfileRuntime(
  options,
  {
    createController = createNativeController,
    createIngress = createManagedRelay,
    probe = probePublicMcp,
    centralProbe = probeCentralMcp,
  } = {},
) {
  const controllers = new Map();
  const groupFolder = profileFolder(options.baseDir, "grouped");
  const groupFile = NodePath.join(groupFolder, "groups.v1.json");
  async function readGroups() {
    let pref;
    try {
      pref = await privateJSON(groupFile, 4096);
    } catch (error) {
      if (error.code === "ENOENT") return normalizeGroupIds();
      throw error;
    }
    if (pref?.version !== 1 || !Array.isArray(pref.selected))
      throw Error("Unsupported tool group preference");
    return normalizeGroupIds(pref.selected);
  }
  let ingress = null,
    transition = null,
    closing = false,
    startingHost = "";
  function get(profile = "native") {
    checked(profile);
    if (!controllers.has(profile)) {
      const promise = (async () =>
        createController({
          ...options,
          rootPublic: profile === "gemini",
          credentialFolder:
            profile === "hosted"
              ? NodePath.join(options.baseDir, "agent-hub", "relay-hosted")
              : profileFolder(options.baseDir, profile),
          dedicatedOnly: profile === "hosted",
          ...(["grouped", "grouped-short"].includes(profile)
            ? { groupIds: await readGroups() }
            : {}),
        }))();
      controllers.set(profile, promise);
      void promise.catch(() => {
        if (controllers.get(profile) === promise) controllers.delete(profile);
      });
    }
    return controllers.get(profile);
  }
  function available() {
    if (closing || transition) throw Error("Relay operation in progress or app is closing");
  }
  async function clearControllers(stop = false, includeHosted = true) {
    const all = [];
    for (const [profile, controller] of controllers) {
      if (profile === "hosted" && !includeHosted) continue;
      all.push(controller);
      controllers.delete(profile);
    }
    const results = await Promise.allSettled(
      all.map(async (promise) => {
        const c = await promise;
        try {
          if (stop) await c.stop();
        } finally {
          await c.close();
        }
      }),
    );
    if (results.some((r) => r.status === "rejected"))
      throw Error("Could not close the previous profile runtime");
  }
  async function clearIngress() {
    const current = ingress;
    ingress = null;
    if (current) await current.close();
  }
  const exclusive = async (fn) => {
    available();
    const task = Promise.resolve().then(fn);
    transition = task;
    try {
      return await task;
    } finally {
      if (transition === task) transition = null;
      startingHost = "";
    }
  };
  return {
    controller: async (profile = "native") => {
      available();
      return get(profile);
    },
    initialize: async () => {
      available();
      await Promise.all([
        (await get("native")).startOnLaunch(),
        (await get("hosted")).startOnLaunch(),
      ]);
    },
    diagnostics: async (profile = "native") => {
      checked(profile);
      if (closing)
        return { paired: false, phase: "unavailable", pending: 0, managedPhase: "stopped" };
      if (transition)
        return {
          paired: false,
          phase: "connecting",
          pending: 0,
          managedPhase: "changing",
          managedHost: startingHost || ingress?.host || "",
        };
      const c = await get(profile);
      const s = c.state();
      if (profile === "hosted") return { ...s, centralMcpUrl: centralEndpoint(s) };
      const host = ingress?.host || s.host || (await get("native")).state().host || "";
      return {
        ...s,
        ...(host && Object.hasOwn(shortNativeProfiles, profile) && !s.mcpUrl
          ? { mcpUrl: publicUrls(host, shortNativeProfiles[profile].path).resource }
          : {}),
        managedHost: host,
        managedPhase: ingress ? (ingress.alive() ? "connected" : "failed") : "stopped",
      };
    },
    checkCentralMcp: async () => {
      available();
      const c = await get("hosted");
      const before = c.state(),
        url = centralEndpoint(before);
      if (!url) throw Error("Central MCP requires a canonical Hosted Relay enrollment");
      // No caller-provided URL, redirects, credentials, or MCP tool execution.
      const result = await centralProbe(before.host);
      const after = c.state();
      if (
        closing ||
        transition ||
        after.deviceId !== before.deviceId ||
        after.mcpUrl !== before.mcpUrl ||
        centralEndpoint(after) !== url
      )
        throw Error("Hosted enrollment changed during discovery");
      return {
        url,
        scopedUrl: before.mcpUrl,
        available: result.status === "ok",
        checkedAt: result.observedAt,
      };
    },
    toolGroups: async () => ({
      ...groupRegistryView(),
      selected: await readGroups(),
      editable: !ingress && !transition && !closing,
    }),
    configureGroups: (selected) =>
      exclusive(async () => {
        if (ingress) throw Error("Stop the managed relay before changing groups");
        if (!Array.isArray(selected)) throw Error("Invalid group selection");
        const ids = normalizeGroupIds(selected);
        for (const profile of ["grouped", "grouped-short"]) {
          const cached = controllers.get(profile);
          if (!cached) continue;
          const controller = await cached;
          if (controller.state().phase !== "stopped")
            throw Error("Stop the grouped relay before changing groups");
          await controller.close();
          controllers.delete(profile);
        }
        await privateFolder(groupFolder);
        await atomicJSON(groupFile, { version: 1, selected: ids });
      }),
    createOAuthCode: async (access, profile = "native") => {
      available();
      return (await get(checked(profile))).createOAuthCode(access);
    },
    clearPending: async (profile = "native") => {
      available();
      return (await get(checked(profile))).clearPending();
    },
    startManaged: (host) =>
      exclusive(async () => {
        host = domain(host);
        startingHost = host;
        if (ingress?.alive()) throw Error("Managed relay is already running");
        try {
          await clearIngress();
          // An explicit switch to app-managed mode disconnects the old
          // external device link but preserves its credential and ledger.
          await clearControllers(true, false);
          if (closing) throw Error("App closing");
          ingress = await createIngress({ baseDir: options.baseDir, host });
          const pair = await Promise.all(profiles.map(get));
          await Promise.all(pair.map((c) => c.start()));
          const deadline = Date.now() + 40000;
          // eslint-disable-next-line no-unmodified-loop-condition -- App shutdown can change closing during await.
          while (!closing && ingress.alive() && Date.now() < deadline) {
            if (pair.every((c) => c.state().phase === "connected")) {
              const results = await Promise.all(
                pair.map((c, i) =>
                  probe(host, profiles[i] === "gemini" ? "" : new URL(c.state().mcpUrl).pathname),
                ),
              );
              if (results.every((r) => r.status === "ok") && !closing && ingress.alive()) return;
            }
            await sleep(500);
          }
          throw Error(
            "Managed relay did not establish all public MCP routes. Check ngrok and domain availability.",
          );
        } catch (error) {
          await clearIngress().catch(() => {});
          await clearControllers(false, false).catch(() => {});
          throw error;
        }
      }),
    stopManaged: () =>
      exclusive(async () => {
        if (!ingress) return;
        await clearIngress();
        await clearControllers(true, false);
      }),
    isManaged: () => Boolean(ingress) || Boolean(transition),
    close: async () => {
      closing = true;
      await transition?.catch(() => {});
      try {
        await clearIngress();
      } finally {
        await clearControllers();
      }
    },
  };
}
