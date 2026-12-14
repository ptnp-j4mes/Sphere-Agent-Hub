// Main-process-only native relay controller. No external CLI or interpreter.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import {
  createNativeGateway,
  privateFolder,
  privateJSON,
  atomicJSON,
  loopbackPort,
} from "./native-gateway.mjs";
import {
  domain,
  validSecret,
  tenantScope,
  publicUrls,
  publishedScope as publicScopeForDevice,
  hostedRootScope,
  STABLE_CONNECTION_MS,
  BACKEND_PROBE_MS,
  reconnectDelay,
  abortableDelay,
} from "./protocol.mjs";
import { connectDevice, readCredential } from "./device.mjs";
import { dedicatedPortalScope, readPortalSnapshot } from "./portal-telemetry.mjs";

const wait = abortableDelay;
function smallRequest(transport, options, payload) {
  return new Promise((resolve, reject) => {
    const request = transport.request(options, (response) => {
      let size = 0;
      const chunks = [];
      response.on("error", reject);
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 256 * 1024) {
          response.destroy(new Error("Response too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks)) });
        } catch {
          reject(new Error("Invalid server response"));
        }
      });
    });
    request.on("error", reject);
    const timeout = setTimeout(() => request.destroy(new Error("Request timeout")), 10000);
    request.once("close", () => clearTimeout(timeout));
    request.end(payload);
  });
}
const jsonHeaders = (body) => ({
  accept: "application/json",
  "content-type": "application/json",
  "content-length": String(body.length),
});
const localMeta = async (host, port, scope = "", signal, direct = false) => {
  const r = await smallRequest(NodeHttp, {
    hostname: "127.0.0.1",
    port,
    path: "/.well-known/oauth-authorization-server",
    method: "GET",
    headers: {
      host,
      accept: "application/json",
      ...(direct ? { "x-forwarded-host": host, "x-forwarded-proto": "https" } : {}),
    },
    agent: false,
    signal,
  });
  if (r.status !== 200 || r.data.issuer !== publicUrls(host, scope).issuer)
    throw new Error("Local OAuth gateway not ready");
};
export async function createNativeController({
  baseDir,
  backend,
  bearer,
  connect = connectDevice,
  makeGateway = createNativeGateway,
  rootPublic = false,
  dedicatedOnly = false,
  credentialFolder,
  groupIds,
  onChange = () => {},
  backendProbeMs = BACKEND_PROBE_MS,
}) {
  if (rootPublic !== false && rootPublic !== true) throw Error("Invalid hosted root option");
  const publishedScope = (c) => {
    if (rootPublic) {
      hostedRootScope(c.scope);
      return "";
    }
    return publicScopeForDevice(c.scope ?? "");
  };
  const folder = credentialFolder ?? NodePath.join(baseDir, "agent-hub", "relay");
  await privateFolder(folder);
  const file = NodePath.join(folder, "credential.json");
  let credential = null;
  try {
    credential = await readCredential(file);
    if (rootPublic) hostedRootScope(credential.scope);
    if (dedicatedOnly && !dedicatedPortalScope(credential.scope))
      throw Error("Hosted relay requires a dedicated user enrollment");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const autoFile = NodePath.join(folder, "auto-start.json");
  let autoStart = false,
    startupError = "",
    launch = null,
    launchAbort = null,
    closing = false;
  try {
    const pref = await privateJSON(autoFile);
    autoStart =
      !!credential &&
      pref?.version === 1 &&
      pref.enabled === true &&
      pref.host === credential.host &&
      pref.id === credential.id &&
      (pref.scope ?? "") === (credential.scope ?? "");
  } catch (e) {
    if (e.code !== "ENOENT")
      startupError = "Auto-start preference unavailable; remote remains off.";
  }
  let gateway = null,
    link = null,
    abort = null,
    loop = null,
    phase = "stopped",
    busy = false;
  const issuedPairingIds = new Set();
  async function revokeIssuedPairingCodes() {
    if (issuedPairingIds.size === 0) return;
    const ids = [...issuedPairingIds];
    issuedPairingIds.clear();
    try {
      const p = loopbackPort(await backend());
      const token = await bearer();
      if (typeof token !== "string" || !token || /[\r\n]/.test(token)) return;
      await Promise.allSettled(
        ids.map((id) => {
          const payload = Buffer.from(JSON.stringify({ id }));
          return smallRequest(
            NodeHttp,
            {
              hostname: "127.0.0.1",
              port: p,
              path: "/api/auth/pairing-links/revoke",
              method: "POST",
              headers: { ...jsonHeaders(payload), authorization: "Bearer " + token },
              agent: false,
            },
            payload,
          );
        }),
      );
    } catch {}
  }
  // Process-local counters; no credentials, endpoints, or request payloads.
  let connectionAttempts = 0,
    successfulConnections = 0,
    disconnects = 0,
    connectedSince = null,
    lastDisconnectedAt = null,
    lastProbeAt = null,
    lastProbePassed = null;

  const state = () => ({
    paired: !!credential,
    host: credential?.host ?? "",
    deviceId: credential?.id ?? "",
    phase,
    busy,
    autoStart,
    startupError,
    pending: gateway?.pending() ?? 0,
    fullAccessPairing: !!gateway?.fullAccessTicket?.(),
    connectionAttempts,
    successfulConnections,
    disconnects,
    connectedSince,
    lastDisconnectedAt,
    lastProbeAt,
    lastProbePassed,
    mcpUrl: credential ? publicUrls(credential.host, publishedScope(credential)).resource : "",
  });
  const changed = () => {
    try {
      onChange(state());
    } catch {}
  };
  const exclusive = async (f) => {
    if (busy || closing) throw new Error("A relay operation is already running or shutting down");
    busy = true;
    changed();
    try {
      return await f();
    } finally {
      busy = false;
      changed();
    }
  };
  async function stopInner() {
    abort?.abort();
    link?.close();
    if (loop) await loop.catch(() => {});
    link = null;
    loop = null;
    abort = null;
    const g = gateway;
    gateway = null;
    if (g) await g.close();
    await revokeIssuedPairingCodes();
    connectedSince = null;
    phase = "stopped";
    changed();
  }
  async function runLoop(c, g, signal) {
    let attempt = 0;
    while (!signal.aborted) {
      phase = "connecting";
      connectionAttempts++;
      changed();
      let connectedAt = 0;
      try {
        try {
          await localMeta(c.host, g.publicPort, publishedScope(c), signal);
        } catch (error) {
          if (!signal.aborted) {
            lastProbeAt = new Date().toISOString();
            lastProbePassed = false;
          }
          throw error;
        }
        if (signal.aborted) break;
        lastProbeAt = new Date().toISOString();
        lastProbePassed = true;
        const current = connect({
          credential: c,
          localPort: g.publicPort,
          ...(dedicatedPortalScope(c.scope) &&
          typeof g.portalSessionIds === "function" &&
          typeof bearer === "function"
            ? {
                portalSnapshot: () =>
                  readPortalSnapshot({
                    scope: c.scope,
                    sessionIds: g.portalSessionIds,
                    baseDir,
                    backend,
                    bearer,
                    loopbackPort,
                    readPrivate: privateJSON,
                  }),
              }
            : {}),
          onEvent: (event) => {
            if (event === "disconnected" && connectedSince) {
              if (!signal.aborted) {
                disconnects++;
                lastDisconnectedAt = new Date().toISOString();
              }
              connectedSince = null;
              if (!signal.aborted) {
                phase = "reconnecting";
                changed();
              }
            }
          },
        });
        link = current;
        await current.ready;
        if (signal.aborted) {
          current.close();
          await current.done;
          break;
        }
        phase = "connected";
        connectedAt = Date.now();
        connectedSince = new Date(connectedAt).toISOString();
        successfulConnections++;
        changed();
        const probeAbort = new AbortController();
        const cancelProbe = () => probeAbort.abort();
        signal.addEventListener("abort", cancelProbe, { once: true });
        const watch = async () => {
          let failures = 0;
          while (!probeAbort.signal.aborted) {
            await wait(backendProbeMs, probeAbort.signal);
            if (probeAbort.signal.aborted) break;
            try {
              // Probe the primary backend directly on loopback, not through the
              // public gateway's bounded request slots. Saturation is not failure.
              const backendPort = loopbackPort(await backend());
              if (probeAbort.signal.aborted) break;
              await localMeta(c.host, backendPort, "", probeAbort.signal, true);
              if (!probeAbort.signal.aborted) {
                lastProbeAt = new Date().toISOString();
                lastProbePassed = true;
              }
              failures = 0;
            } catch {
              if (!probeAbort.signal.aborted) {
                lastProbeAt = new Date().toISOString();
                lastProbePassed = false;
              }
              if (!probeAbort.signal.aborted && ++failures >= 2) {
                current.close();
                break;
              }
            }
          }
        };
        try {
          await Promise.all([current.done.finally(cancelProbe), watch()]);
        } finally {
          cancelProbe();
          signal.removeEventListener("abort", cancelProbe);
        }
      } catch {
        if (link) {
          link.close();
          await link.done.catch(() => {});
        }
      }
      link = null;
      if (connectedSince) {
        connectedSince = null;
        if (!signal.aborted) {
          disconnects++;
          lastDisconnectedAt = new Date().toISOString();
        }
      }
      if (signal.aborted) break;
      phase = "reconnecting";
      changed();
      if (connectedAt && Date.now() - connectedAt >= STABLE_CONNECTION_MS) attempt = 0;
      await wait(reconnectDelay(attempt++), signal);
    }
  }
  async function saveAutoStart(enabled) {
    if (enabled) {
      if (!credential) throw Error("Device is not paired");
      await atomicJSON(autoFile, {
        version: 1,
        enabled: true,
        host: credential.host,
        id: credential.id,
        ...(credential.scope ? { scope: credential.scope } : {}),
      });
    } else {
      await NodeFSP.unlink(autoFile).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
    autoStart = enabled;
    startupError = "";
    changed();
  }
  function cancelLaunch() {
    launchAbort?.abort();
    if (phase === "waiting-for-backend") {
      phase = "stopped";
      changed();
    }
  }
  async function startInner() {
    if (gateway) return state();
    if (!credential) throw new Error("Pair with the Dev relay first");
    loopbackPort(await backend());
    if (closing) throw Error("Relay is closing");
    try {
      gateway = await makeGateway({
        host: credential.host,
        scope: credential.scope ?? "",
        rootPublic,
        ...(groupIds === undefined ? {} : { groupIds }),
        folder,
        backend,
        onApproval: changed,
      });
      if (closing) throw Error("Relay is closing");
      await localMeta(credential.host, gateway.publicPort, publishedScope(credential));
      if (closing) throw Error("Relay is closing");
      startupError = "";
      abort = new AbortController();
      loop = runLoop(credential, gateway, abort.signal);
      return state();
    } catch (e) {
      await stopInner();
      throw e;
    }
  }
  function startOnLaunch() {
    if (launch) return launch;
    if (closing || !autoStart || !credential || gateway || busy) return Promise.resolve(state());
    const signal = (launchAbort = new AbortController()).signal;
    phase = "waiting-for-backend";
    changed();
    launch = (async () => {
      try {
        // Bounded startup wait. The gateway's own reconnect loop handles
        // transport failures after it has started.
        const deadline = Date.now() + 60000;
        // eslint-disable-next-line no-unmodified-loop-condition -- Other IPC operations update these flags during await.
        while (!signal.aborted && !closing && autoStart && Date.now() < deadline) {
          try {
            loopbackPort(await backend());
          } catch {
            await wait(500, signal);
            continue;
          }
          if (signal.aborted || closing || !autoStart) return state();
          if (busy) {
            await wait(250, signal);
            continue;
          }
          try {
            return await exclusive(startInner);
          } catch {
            if (signal.aborted || closing) return state();
            phase = "waiting-for-backend";
            changed();
            await wait(1000, signal);
          }
        }
        if (!signal.aborted && !closing && autoStart) {
          phase = "stopped";
          startupError = "Local backend not ready. Start remote from the panel.";
          changed();
        }
        return state();
      } finally {
        launch = null;
        launchAbort = null;
      }
    })();
    return launch;
  }
  return {
    state,
    pair: ({ host, code }) =>
      exclusive(async () => {
        if (credential || gateway)
          throw new Error("Revoke the existing device on Dev before pairing again");
        host = domain(
          String(host ?? "")
            .trim()
            .toLowerCase(),
        );
        if (!validSecret(code)) throw new Error("Enter the one-time Dev enrollment code");
        // Older clients omit routeVersion and keep legacy URLs. New Hosted
        // clients request v2; a legacy server may return its existing format.
        const data = Buffer.from(
          JSON.stringify({ code, ...(dedicatedOnly ? { routeVersion: 2 } : {}) }),
        );
        const result = await smallRequest(
          NodeHttps,
          {
            hostname: host,
            port: 443,
            path: "/device/pair",
            method: "POST",
            headers: jsonHeaders(data),
            rejectUnauthorized: true,
            servername: host,
            agent: false,
          },
          data,
        );
        const d = result.data;
        if (
          result.status !== 200 ||
          d.host !== host ||
          !validSecret(d.key) ||
          !/^[-a-f0-9]{36}$/.test(d.id ?? "")
        )
          throw new Error("Device enrollment refused");
        if (d.scope !== undefined) tenantScope(d.scope);
        if (rootPublic) hostedRootScope(d.scope);
        if (dedicatedOnly && !dedicatedPortalScope(d.scope))
          throw Error("Hosted relay requires a dedicated user enrollment");
        await saveAutoStart(false);
        credential = { host: d.host, id: d.id, key: d.key, ...(d.scope ? { scope: d.scope } : {}) };
        try {
          await atomicJSON(file, credential);
        } catch (e) {
          credential = null;
          throw e;
        }
        return state();
      }),
    setAutoStart: (enabled) =>
      exclusive(async () => {
        if (typeof enabled !== "boolean" || !credential)
          throw Error("Pair the device before changing auto-start");
        await saveAutoStart(enabled);
        if (!enabled) cancelLaunch();
        return state();
      }),
    startOnLaunch,
    start: () =>
      exclusive(async () => {
        cancelLaunch();
        return startInner();
      }),
    stop: () =>
      exclusive(async () => {
        // An explicit Stop also clears the next-launch preference. Quitting the
        // app uses close() instead, so the user's opt-in survives a normal quit.
        cancelLaunch();
        try {
          await saveAutoStart(false);
        } finally {
          await stopInner();
        }
        return state();
      }),
    forget: () =>
      exclusive(async () => {
        cancelLaunch();
        try {
          await saveAutoStart(false);
        } finally {
          await stopInner();
        }
        await NodeFSP.unlink(file).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        credential = null;
        return state();
      }),
    // The desktop bearer stays in the main process and is NEVER passed to Dev.
    // The pairing code is restricted to the explicitly selected scope.
    createOAuthCode: (access) =>
      exclusive(async () => {
        if (!gateway || gateway.pending() < 1)
          throw new Error("Start an OAuth sign-in from the MCP client first");
        const fullTicket = access === "full-access" ? gateway.fullAccessTicket?.() : null;
        if (!["read-only", "approval-required"].includes(access) && !fullTicket)
          throw new Error("Unsupported access for this OAuth sign-in");
        const p = loopbackPort(await backend());
        const token = await bearer();
        if (typeof token !== "string" || !token || /[\r\n]/.test(token))
          throw new Error("Local administrator session unavailable");
        const data = Buffer.from(
          JSON.stringify({
            label: "SAH native remote approval",
            scopes:
              access === "read-only"
                ? ["orchestration:read"]
                : access === "full-access"
                  ? [
                      "orchestration:read",
                      "orchestration:operate",
                      "settings:write",
                      "source-control:write",
                    ]
                  : ["orchestration:read", "orchestration:operate"],
          }),
        );
        const result = await smallRequest(
          NodeHttp,
          {
            hostname: "127.0.0.1",
            port: p,
            path: "/api/auth/pairing-token",
            method: "POST",
            headers: { ...jsonHeaders(data), authorization: "Bearer " + token },
            agent: false,
          },
          data,
        );
        if (
          result.status < 200 ||
          result.status >= 300 ||
          typeof result.data.credential !== "string" ||
          !result.data.credential ||
          result.data.credential.length > 512
        )
          throw new Error("SAH refused to issue a pairing code");
        if (typeof result.data.id === "string" && result.data.id)
          issuedPairingIds.add(result.data.id);
        if (fullTicket) gateway.bindFullAccessCode(fullTicket, result.data.credential);
        return { code: result.data.credential, expiresAt: result.data.expiresAt };
      }),
    clearPending: () =>
      exclusive(async () => {
        gateway?.clearPending?.();
        await revokeIssuedPairingCodes();
        return state();
      }),
    // Called on application shutdown; no user-level CLI involved.
    close: async () => {
      closing = true;
      cancelLaunch();
      await launch?.catch(() => {});
      // eslint-disable-next-line no-unmodified-loop-condition -- An in-flight IPC operation clears busy in finally.
      while (busy) await new Promise((r) => setTimeout(r, 25));
      await stopInner();
    },
  };
}
