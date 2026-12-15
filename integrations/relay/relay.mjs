import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  MAX_BODY,
  MAX_FRAME,
  MAX_CHUNK,
  MAX_PENDING,
  TIMEOUT,
  HEARTBEAT_MS,
  STREAM_MAX_MS,
  UPLOAD_TIMEOUT_MS,
  MAX_BUFFERED_BODY,
  MAX_DEVICE_BODY,
  MAX_LINK_BUFFER,
  MAX_RELAY_BUFFER,
  validSecret,
  dedicatedTenantUser,
  requestDeadline,
  domain,
  route,
  scopedRoute,
  hostedRootScope,
  hostedGeminiV2Scope,
  versionedGeminiRoute,
  publishedMcpRoute,
  hostedNativeScope,
  shortNativeProfiles,
  filterHeaders,
  decodeBody,
} from "./protocol.mjs";
import { privateState, enroll, authenticate } from "./registry.mjs";
import {
  initRegistry,
  enrollUser,
  authenticateUser,
  userScopeExists,
  pendingEnrollmentOwner,
  discardEnrolledDevice,
} from "./registry-sqlite.mjs";
import { createPortal } from "./portal-http.mjs";
import { centralAccountVersion } from "./portal-store.mjs";
import { createCentralMcp, CENTRAL_CALLBACK } from "./central-mcp.mjs";
import { dedicatedPortalScope, sanitizePortalSnapshot } from "./portal-telemetry.mjs";

const ICONS_DIR = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "icons");
const readIcon = (file) => {
  try {
    return NodeFS.readFileSync(NodePath.join(ICONS_DIR, file));
  } catch {
    return null;
  }
};
const BRAND_ICONS = new Map([
  ["/favicon.ico", { body: readIcon("favicon.ico"), type: "image/x-icon" }],
  ["/favicon-32x32.png", { body: readIcon("favicon-32x32.png"), type: "image/png" }],
  ["/apple-touch-icon.png", { body: readIcon("apple-touch-icon.png"), type: "image/png" }],
  ["/icon.png", { body: readIcon("apple-touch-icon.png"), type: "image/png" }],
]);
function serveBrandIcon(res, target, method) {
  if (method !== "GET" && method !== "HEAD") return false;
  const pathOnly = target.split("?")[0];
  const asset = BRAND_ICONS.get(pathOnly);
  if (!asset?.body) return false;
  res.writeHead(200, {
    "content-type": asset.type,
    "content-length": String(asset.body.length),
    "cache-control": "public, max-age=86400",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  res.end(method === "HEAD" ? undefined : asset.body);
  return true;
}

const log = (event, extra = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...extra }));
const send = (ws, message) => {
  if (ws.readyState !== WebSocket.OPEN) throw new Error("Device disconnected");
  const frame = JSON.stringify(message);
  if (ws.bufferedAmount + Buffer.byteLength(frame) > MAX_LINK_BUFFER)
    throw new Error("Device send buffer full");
  ws.send(frame);
};
function reply(res, status, body, headers = {}) {
  if (res.destroyed) return;
  for (const [key, value] of Object.entries({
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  }))
    res.setHeader(key, value);
  res.writeHead(status);
  res.end(body);
}
async function body(req, limit = MAX_BODY) {
  const chunks = [];
  let bytes = 0;
  const size = req.headers["content-length"];
  if (size !== undefined && (!/^\d+$/.test(size) || Number(size) > limit))
    throw new Error("Body too large");
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function bearer(req) {
  const h = req.headers.authorization;
  return typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7) : "";
}
export async function createRelay({
  host,
  state,
  listen = "127.0.0.1",
  port = 44080,
  logger = log,
  multiUser = false,
  userPortal = false,
  centralMcp = false,
  portalHost = null,
  rootScope = null,
  geminiV2Scope = null,
  nativeShortScope = null,
  groupedShortScope = null,
  requestTimeout = TIMEOUT,
  heartbeatMs = HEARTBEAT_MS,
  streamMaxMs = STREAM_MAX_MS,
  uploadTimeoutMs = UPLOAD_TIMEOUT_MS,
  maxBufferedBody = MAX_BUFFERED_BODY,
  maxBufferedBodyPerDevice = MAX_DEVICE_BODY,
  monitorPort = null,
}) {
  if (
    monitorPort !== null &&
    (!Number.isInteger(monitorPort) || monitorPort < 0 || monitorPort > 65535)
  )
    throw Error("Invalid local monitoring port");
  host = domain(host);
  await privateState(state);
  if (userPortal) {
    if (!multiUser) throw Error("User portal requires SQLite multi-user mode");
    portalHost = domain(portalHost);
    if (portalHost === host) throw Error("User portal requires a separate HTTPS hostname");
  }
  if (centralMcp && (!multiUser || !userPortal || rootScope !== null))
    throw Error("Central MCP requires multi-user portal mode and an unassigned root endpoint");
  if (multiUser) await initRegistry(state);
  if (rootScope !== null) {
    if (!multiUser) throw Error("Hosted root requires multi-user mode");
    rootScope = hostedRootScope(rootScope);
    if (!(await userScopeExists(state, host, rootScope)))
      throw Error("Hosted root device is not enrolled");
  }
  if (geminiV2Scope !== null) {
    if (!multiUser) throw Error("Gemini v2 requires multi-user mode");
    geminiV2Scope = hostedGeminiV2Scope(geminiV2Scope);
    if (!(await userScopeExists(state, host, geminiV2Scope)))
      throw Error("Gemini v2 device is not enrolled");
  }
  const shortRoutes = [];
  for (const [profile, scope] of [
    ["native-short", nativeShortScope],
    ["grouped-short", groupedShortScope],
  ]) {
    if (scope === null) continue;
    if (!multiUser) throw Error("Short native routes require multi-user mode");
    hostedNativeScope(profile, scope);
    if (!(await userScopeExists(state, host, scope)))
      throw Error("Short native device is not enrolled");
    shortRoutes.push({ scope, resource: shortNativeProfiles[profile].path });
  }
  const auth = async (key) => {
    const device = await (multiUser
      ? authenticateUser(state, host, key)
      : authenticate(state, host, key));
    // In shared Central mode the hosted account policy covers both shared and
    // dedicated compatibility routes. Reserved service profiles are unchanged.
    if (
      device &&
      centralMcp &&
      dedicatedPortalScope(device.scope) &&
      (await centralAccountVersion(state, device.user)) === null
    )
      return null;
    return device;
  };
  const active = new Map();
  const traffic = new Map();
  const deviceView = (d) => {
    const a = active.get(d.scope);
    return { online: !!a && a.id === d.deviceId && a.ws.readyState === WebSocket.OPEN };
  };
  const trafficView = (d) =>
    traffic
      .get(d.scope)
      ?.filter((row) => row.deviceId === d.deviceId)
      .map(({ deviceId, ...row }) => row) ?? [];
  function noteTraffic(scope, deviceId, status, outcome) {
    if (!userPortal || !dedicatedPortalScope(scope)) return;
    const rows = traffic.get(scope) ?? [];
    traffic.delete(scope);
    rows.unshift({ deviceId, at: Date.now(), status, outcome });
    traffic.set(scope, rows.slice(0, 40));
    while (traffic.size > 64) traffic.delete(traffic.keys().next().value);
  }
  async function monitorView(d) {
    const a = active.get(d.scope);
    if (
      !a ||
      !a.portal ||
      a.id !== d.deviceId ||
      a.ws.readyState !== WebSocket.OPEN ||
      !dedicatedPortalScope(d.scope)
    )
      return null;
    if (a.portalCache && Date.now() - a.portalCache.at < 5000) return a.portalCache.data;
    if (a.portalWait) return a.portalWait.promise;
    const id = NodeCrypto.randomUUID();
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    const settle = (data) => {
      if (a.portalWait?.id !== id) return;
      clearTimeout(a.portalWait.timer);
      a.portalWait = null;
      a.portalCache = { at: Date.now(), data };
      resolve(data);
    };
    const timer = setTimeout(() => settle(null), 4000);
    timer.unref();
    a.portalWait = { id, promise, settle, timer };
    try {
      send(a.ws, { type: "portal_snapshot", id });
    } catch {
      settle(null);
    }
    return promise;
  }
  const central = centralMcp
    ? await createCentralMcp({
        state,
        host,
        portalHost,
        port: () => server.address().port,
        online: (d) => deviceView(d).online,
      })
    : null;
  const portal = userPortal
    ? await createPortal({ state, host, portalHost, deviceView, monitorView, trafficView, central })
    : null;

  let pairing = false,
    closing = false,
    bufferedBody = 0,
    upgrading = 0,
    closePromise;
  const scopeOf = (d) => (multiUser ? d.scope : "");
  const pendingFor = (ws) => [...pending.values()].filter((p) => p.ws === ws).length;
  const bodyFor = (ws) =>
    [...pending.values()].reduce((sum, p) => sum + (p.ws === ws ? p.reservedBytes : 0), 0);
  const maxPending = multiUser ? 96 : MAX_PENDING;
  const pending = new Map();
  const rates = new Map();
  const startedAt = new Date().toISOString(),
    startedMono = performance.now(),
    instanceId = NodeCrypto.randomUUID();
  const devices = { connected: 0, disconnected: 0, enrolled: 0 };
  const ingress = {
    routed: 0,
    completed: 0,
    aborted: 0,
    notDispatched: 0,
    status: { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 },
  };
  const transport = {
    dispatched: 0,
    completed: 0,
    unknown: 0,
    timeout: 0,
    disconnected: 0,
    deviceError: 0,
    clientClosed: 0,
    uploadTimeout: 0,
    overloaded: 0,
    shutdown: 0,
    other: 0,
  };
  const admission = { capacityRefused: 0, unavailable: 0, rateLimited: 0, oversize: 0 };
  const latencyMs = {
    count: 0,
    sum: 0,
    buckets: { 50: 0, 100: 0, 250: 0, 500: 0, 1000: 0, 2000: 0, 5000: 0, 30000: 0, ">30000": 0 },
  };
  let heartbeatAt = null;
  const observe = (res) => {
    ingress.routed++;
    const start = performance.now();
    let recorded = false;
    const done = (completed) => {
      if (recorded) return;
      recorded = true;
      if (!completed) {
        ingress.aborted++;
        return;
      }
      ingress.completed++;
      const status = Math.floor(res.statusCode / 100) + "xx";
      if (Object.hasOwn(ingress.status, status)) ingress.status[status]++;
      if (res.getHeader("x-t3-request-outcome") === "not-dispatched") ingress.notDispatched++;
      const elapsed = performance.now() - start;
      latencyMs.count++;
      latencyMs.sum += elapsed;
      const bucket =
        Object.keys(latencyMs.buckets).find((bound) => elapsed <= Number(bound)) ?? ">30000";
      latencyMs.buckets[bucket]++;
    };
    res.once("finish", () => done(true));
    res.once("close", () => done(res.writableFinished));
  };
  const snapshot = () =>
    structuredClone({
      version: 1,
      instanceId,
      startedAt,
      observedAt: new Date().toISOString(),
      heartbeatAt,
      uptimeSeconds: Math.max(0, (performance.now() - startedMono) / 1000),
      devices: { active: active.size, ...devices },
      pending: {
        count: pending.size,
        limit: maxPending,
        bufferedBytes: bufferedBody,
        bufferLimit: maxBufferedBody,
      },
      http: ingress,
      transport,
      admission,
      latencyMs,
      memory: { rssBytes: process.memoryUsage().rss },
      closing,
    });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME,
    perMessageDeflate: false,
  });
  function rate(key, max) {
    const now = Date.now();
    let item = rates.get(key);
    if (!item || now >= item.until) {
      item = { until: now + 60_000, count: 0 };
      rates.set(key, item);
    }
    return ++item.count <= max;
  }
  function finish(id, why, notify = true) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    const outcomeKey =
      {
        timeout: "timeout",
        disconnected: "disconnected",
        device_error: "deviceError",
        client_closed: "clientClosed",
        upload_timeout: "uploadTimeout",
        overloaded: "overloaded",
        shutdown: "shutdown",
      }[why] ?? "other";
    transport[outcomeKey]++;
    if (p.dispatched) transport.unknown++;
    clearTimeout(p.uploadTimer);
    p.deadline?.close();
    releaseBody(p);
    if (notify && p.dispatched)
      try {
        send(p.ws, { type: "cancel", id });
      } catch {
        disconnect(p.ws);
        p.ws.terminate();
      }
    // An incomplete upload must not keep a socket or memory reservation alive.
    if (!p.dispatched && !p.req.complete && !p.req.destroyed) p.req.destroy();
    if (!p.res.writableEnded && !p.res.destroyed) {
      if (p.res.headersSent) p.res.destroy();
      else if (p.dispatched)
        reply(
          p.res,
          why === "timeout" ? 504 : 503,
          "Device request outcome uncertain; poll the existing Job ID or retry with the original clientRequestId only when supported",
          {
            "x-t3-request-outcome": "unknown",
          },
        );
      else unavailable(p.res);
    }
    logger("request_end", { id, route: p.path.split("?")[0], outcome: why });
  }
  function unavailable(res) {
    return reply(res, 503, "Device unavailable; request not forwarded", {
      "retry-after": "3",
      connection: "close",
      "x-t3-request-outcome": "not-dispatched",
    });
  }
  function releaseBody(p) {
    bufferedBody -= p.reservedBytes;
    p.reservedBytes = 0;
  }
  function disconnect(ws) {
    for (const [scope, a] of active)
      if (a.ws === ws) {
        active.delete(scope);
        a.portalWait?.settle(null);
        devices.disconnected++;
        logger("device_offline", { id: a.id });
      }
    for (const [id, p] of pending) if (p.ws === ws) finish(id, "disconnected", false);
  }
  async function stillAuthorized(a) {
    if (!a) return false;
    const d = await auth(a.key);
    if (!d || d.id !== a.id || scopeOf(d) !== a.scope || a.ws.readyState !== WebSocket.OPEN) {
      disconnect(a.ws);
      a.ws.terminate();
      return false;
    }
    return active.get(a.scope) === a;
  }
  wss.on("connection", (ws, req, d) => {
    const key = bearer(req),
      scope = scopeOf(d);
    if (closing || active.has(scope)) {
      ws.close(1008, "device already connected");
      return;
    }
    const a = {
      ws,
      id: d.id,
      key,
      scope,
      alive: true,
      portal:
        userPortal && dedicatedPortalScope(scope) && req.headers["x-sah-portal-version"] === "1",
    };
    active.set(scope, a);
    devices.connected++;
    logger("device_online", { id: d.id });
    ws.on("pong", () => {
      if (active.get(scope) === a) a.alive = true;
    });
    ws.on("error", () => disconnect(ws));
    ws.on("close", () => disconnect(ws));
    ws.on("message", (raw) => {
      let m;
      try {
        m = JSON.parse(raw.toString());
        if (m?.type === "portal_snapshot_result") {
          if (a.portal && a.portalWait?.id === m.id && active.get(scope) === a)
            a.portalWait.settle(raw.length <= 128 * 1024 ? sanitizePortalSnapshot(m.data) : null);
          return;
        }
        const p = pending.get(m.id);
        if (!p || p.ws !== ws || !p.dispatched) return;
        if (m.type === "head") {
          if (p.head || !Number.isInteger(m.status) || m.status < 200 || m.status > 599)
            throw new Error("Invalid response");
          p.head = true;
          const headers = filterHeaders(m.headers, "response");
          // Authentication responses and streamed messages are never cached.
          headers["cache-control"] = "no-store";
          if (p.central) {
            if (m.status === 401 || headers["www-authenticate"])
              headers["www-authenticate"] = central.challenge;
            delete headers.location;
          }
          if (
            headers["x-t3-request-outcome"] !== undefined &&
            !["unknown", "not-dispatched"].includes(headers["x-t3-request-outcome"])
          )
            delete headers["x-t3-request-outcome"];
          p.upstreamUnknown = headers["x-t3-request-outcome"] === "unknown";
          for (const [key, value] of Object.entries(headers)) p.res.setHeader(key, value);
          p.res.writeHead(m.status);
          p.res.flushHeaders();
          p.deadline.headers(headers);
        } else if (m.type === "data") {
          if (!p.head || p.waiting || m.seq !== p.seq) throw new Error("Invalid stream sequence");
          const chunk = decodeBody(m.body, MAX_CHUNK);
          p.waiting = true;
          p.res.write(chunk, () => {
            if (pending.get(m.id) !== p) return;
            p.waiting = false;
            p.seq++;
            p.deadline.progress();
            try {
              send(ws, { type: "ack", id: m.id, seq: m.seq });
            } catch {
              finish(m.id, "disconnected", false);
            }
          });
        } else if (m.type === "end") {
          if (!p.head || p.waiting) throw new Error("Invalid stream end");
          pending.delete(m.id);
          transport.completed++;
          if (p.upstreamUnknown) transport.unknown++;
          p.deadline.close();
          p.res.end();
          logger("request_end", { id: m.id, route: p.path.split("?")[0], outcome: "completed" });
        } else if (m.type === "error") finish(m.id, "device_error", false);
        else throw new Error("Invalid frame");
      } catch {
        disconnect(ws);
        ws.terminate();
      }
    });
  });
  let heartbeating = false;
  const heartbeat = setInterval(async () => {
    if (heartbeating) return;
    heartbeating = true;
    try {
      for (const [key, value] of rates) if (Date.now() >= value.until) rates.delete(key);
      for (const a of active.values()) {
        try {
          if (!a.alive || !(await stillAuthorized(a))) {
            disconnect(a.ws);
            a.ws.terminate();
            continue;
          }
          if (active.get(a.scope) !== a) continue;
          a.alive = false;
          a.ws.ping();
        } catch {
          disconnect(a.ws);
          a.ws.terminate();
        }
      }
    } finally {
      heartbeatAt = new Date().toISOString();
      heartbeating = false;
    }
  }, heartbeatMs);
  heartbeat.unref();
  const server = NodeHttp.createServer(
    { maxHeaderSize: 32 * 1024, requestTimeout: 20_000, headersTimeout: 10_000 },
    async (req, res) => {
      try {
        const target = req.url ?? "",
          method = req.method ?? "";
        if (closing) return unavailable(res);
        if (target === "/healthz" && method === "GET") return reply(res, 200, "ok");
        if (portal && req.headers.host === portalHost) {
          if (serveBrandIcon(res, target, method)) return;
          if (target === "/" && method === "GET")
            return reply(res, 303, "", { location: "/portal" });
          if (await portal(req, res)) return;
          return reply(res, 404, "Not exposed");
        }
        if (req.headers.host !== host) return reply(res, 421, "Host not allowed");
        if (serveBrandIcon(res, target, method)) return;
        // A browser visiting the MCP origin can reach the isolated account portal,
        // without exposing portal sessions or HTML on the tenant MCP origin.
        // Never derive the destination from request headers or query parameters.
        if (portal && target.split("?")[0] === "/" && (method === "GET" || method === "HEAD"))
          return reply(res, 303, "", {
            location: `https://${portalHost}/portal/login`,
            "referrer-policy": "no-referrer",
          });
        // Fixed navigation only. Never serve admin data on the MCP origin.
        if (portal && target === "/admin" && (method === "GET" || method === "HEAD"))
          return reply(res, 303, "", {
            location: `https://${portalHost}/portal/login?view=admin`,
            "referrer-policy": "no-referrer",
          });
        if (target === "/readyz" && method === "GET") {
          let ready = false;
          for (const a of active.values()) if (await stillAuthorized(a)) ready = true;
          return reply(res, ready ? 200 : 503, ready ? "device online" : "device offline");
        }
        if (target === "/device/pair" && method === "POST") {
          if (!rate("pair", 12) || pairing)
            return reply(res, 429, "Try again later", { "retry-after": "60" });
          pairing = true;
          try {
            const timer = setTimeout(() => req.destroy(), uploadTimeoutMs);
            timer.unref();
            let input;
            try {
              input = JSON.parse((await body(req, 4096)).toString());
            } finally {
              clearTimeout(timer);
            }
            if (!input || typeof input !== "object" || Array.isArray(input))
              return reply(res, 400, "Invalid enrollment request");
            const routeVersion = input.routeVersion === undefined ? 1 : input.routeVersion;
            if (![1, 2].includes(routeVersion) || (!multiUser && routeVersion !== 1))
              return reply(res, 400, "Unsupported enrollment route version");
            if (centralMcp) {
              const owner = await pendingEnrollmentOwner(state, host, input.code);
              if (
                !owner ||
                (dedicatedTenantUser(owner) && (await centralAccountVersion(state, owner)) === null)
              )
                return reply(res, 403, "Pairing refused");
            }
            const credential = await (multiUser
              ? enrollUser(state, host, input.code, routeVersion)
              : enroll(state, host, input.code));
            if (!credential) return reply(res, 403, "Pairing refused");
            if (centralMcp && !(await auth(credential.key))) {
              await discardEnrolledDevice(state, host, credential.id);
              return reply(res, 403, "Pairing refused");
            }
            devices.enrolled++;
            logger("device_enrolled", { id: credential.id });
            return reply(res, 200, JSON.stringify(credential), {
              "content-type": "application/json",
            });
          } finally {
            pairing = false;
          }
        }
        const centralTarget = central && route(method, target) && target === "/mcp";
        if (
          central &&
          !centralTarget &&
          (route(method, target) ||
            (method === "GET" &&
              target.startsWith(CENTRAL_CALLBACK + "?") &&
              target.length <= 8192))
        ) {
          if (!rate("central:" + target.split("?")[0], 180))
            return reply(res, 429, "Try again later", { "retry-after": "60" });
          return await central.handle(req, res);
        }
        const centralRoute = centralTarget ? await central.resolve(req) : null;
        if (centralTarget && !centralRoute) return central.unauthorized(res);
        // A root resource maps to precisely one administrator-selected,
        // separately enrolled device. Its old scoped route is not an alias.
        const v2Path = geminiV2Scope !== null ? versionedGeminiRoute(method, target) : null;
        const rootRequest = rootScope !== null && route(method, target);
        const shortRequest = shortRoutes
          .map(({ scope, resource }) => ({
            scope,
            path: publishedMcpRoute(method, target, resource),
          }))
          .find((r) => r.path);
        const routed =
          centralRoute ??
          shortRequest ??
          (v2Path
            ? { scope: geminiV2Scope, path: v2Path }
            : rootRequest
              ? { scope: rootScope, path: target }
              : multiUser
                ? scopedRoute(method, target)
                : route(method, target)
                  ? { scope: "", path: target }
                  : null);
        if (
          routed &&
          !shortRequest &&
          !rootRequest &&
          !v2Path &&
          (routed.scope.startsWith("/gemini-root-v1/") ||
            routed.scope.startsWith("/gemini-static-v2/") ||
            Object.values(shortNativeProfiles).some((p) => routed.scope.startsWith(p.prefix)))
        )
          return reply(res, 404, "Not exposed");
        if (!routed) return reply(res, 404, "Not exposed");
        if (multiUser && !(await userScopeExists(state, host, routed.scope)))
          return reply(res, 404, "Not exposed");
        observe(res);
        const key = routed.path.split("?")[0];
        // Public scoped routes translate the target URI. Until end-to-end proof
        // binding is implemented, refuse DPoP instead of stripping its header
        // and accidentally issuing an unbound bearer token.
        if (
          req.headers.dpop !== undefined ||
          /^DPoP(?:\s|$)/i.test(req.headers.authorization ?? "")
        )
          return reply(res, 400, "Device proof is not supported by this relay");
        const a = active.get(routed.scope);
        if (centralRoute && a && a.id !== centralRoute.deviceId) return central.unauthorized(res);
        if (userPortal && key === "/mcp" && dedicatedPortalScope(routed.scope) && a) {
          let recorded = false;
          const record = () => {
            if (recorded) return;
            recorded = true;
            const outcome = res.writableFinished
              ? (res.getHeader("x-t3-request-outcome") ?? "http_response")
              : "connection_closed";
            noteTraffic(
              routed.scope,
              a.id,
              res.writableFinished ? res.statusCode : 0,
              ["unknown", "not-dispatched", "http_response", "connection_closed"].includes(outcome)
                ? outcome
                : "http_response",
            );
          };
          res.once("finish", record);
          res.once("close", record);
        }

        if (
          !a ||
          pending.size >= maxPending ||
          pendingFor(a.ws) >= MAX_PENDING ||
          !(await stillAuthorized(a))
        ) {
          if (a && (pending.size >= maxPending || pendingFor(a.ws) >= MAX_PENDING))
            admission.capacityRefused++;
          else admission.unavailable++;
          return unavailable(res);
        }
        if (!rate(a.id + ":" + key, key === "/mcp" ? 600 : 60)) {
          admission.rateLimited++;
          return reply(res, 429, "Try again later", { "retry-after": "60" });
        }
        const headers = filterHeaders(req.headers, "request");
        if (centralRoute) headers.authorization = centralRoute.authorization;
        // Reserve before the first body read. Both pending slots and total
        // buffered uploads are bounded; unknown lengths reserve the maximum.
        const rawLength = req.headers["content-length"];
        if (rawLength !== undefined && (!/^\d+$/.test(rawLength) || Number(rawLength) > MAX_BODY)) {
          admission.oversize++;
          return reply(res, 413, "Body too large", { connection: "close" });
        }
        const reservedBytes =
          method === "POST" ? (rawLength === undefined ? MAX_BODY : Number(rawLength)) : 0;
        if (
          res.destroyed ||
          closing ||
          active.get(routed.scope) !== a ||
          pending.size >= maxPending ||
          pendingFor(a.ws) >= MAX_PENDING ||
          bufferedBody + reservedBytes > maxBufferedBody ||
          bodyFor(a.ws) + reservedBytes > maxBufferedBodyPerDevice
        ) {
          if (res.destroyed || closing || active.get(routed.scope) !== a) admission.unavailable++;
          else admission.capacityRefused++;
          return unavailable(res);
        }
        const id = NodeCrypto.randomUUID();
        const p = {
          req,
          res,
          ws: a.ws,
          path: routed.path,
          central: !!centralRoute,
          head: false,
          seq: 0,
          waiting: false,
          dispatched: false,
          reservedBytes,
          deadline: null,
          uploadTimer: null,
        };
        pending.set(id, p);
        bufferedBody += reservedBytes;
        res.once("close", () => finish(id, "client_closed"));
        p.uploadTimer = setTimeout(() => finish(id, "upload_timeout", false), uploadTimeoutMs);
        p.uploadTimer.unref();
        try {
          const payload = method === "POST" ? await body(req) : Buffer.alloc(0);
          if (pending.get(id) !== p) return;
          if (
            !(await stillAuthorized(a)) ||
            (centralRoute && !(await central.validRoute(centralRoute))) ||
            res.destroyed ||
            closing ||
            pending.get(id) !== p
          ) {
            finish(id, "disconnected", false);
            return;
          }
          const frame = {
            type: "request",
            id,
            method,
            path: routed.path,
            headers,
            body: payload.toString("base64"),
          };
          const frameBytes = Buffer.byteLength(JSON.stringify(frame));
          const queued = [...active.values()].reduce(
            (sum, entry) => sum + entry.ws.bufferedAmount,
            0,
          );
          if (
            queued + frameBytes > MAX_RELAY_BUFFER ||
            a.ws.bufferedAmount + frameBytes > MAX_LINK_BUFFER
          ) {
            finish(id, "overloaded", false);
            return;
          }
          clearTimeout(p.uploadTimer);
          p.dispatched = true;
          transport.dispatched++;
          p.deadline = requestDeadline(() => finish(id, "timeout"), requestTimeout, streamMaxMs);
          releaseBody(p);
          logger("request_start", { id, route: key, method });
          try {
            send(a.ws, frame);
          } catch {
            finish(id, "disconnected", false);
          }
        } catch {
          if (pending.get(id) !== p) return;
          // Malformed body is not an admitted operation; release its slot.
          pending.delete(id);
          clearTimeout(p.uploadTimer);
          p.deadline?.close();
          releaseBody(p);
          if (!res.destroyed && !res.headersSent)
            reply(res, 400, "Request refused", { connection: "close" });
          else if (!res.destroyed) res.destroy();
        }
      } catch {
        if (!res.headersSent) reply(res, 400, "Request refused");
        else res.destroy();
      }
    },
  );
  server.on("upgrade", async (req, socket, head) => {
    socket.on("error", () => {});
    const refuse = (status = "401 Unauthorized") => {
      socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    try {
      if (
        closing ||
        req.url !== "/device/connect" ||
        req.headers.host !== host ||
        req.headers.origin ||
        !validSecret(bearer(req))
      )
        return refuse();
      // Authenticated devices have independent retry budgets. A fleet restart
      // must not exhaust a single global 30/minute counter.
      if (upgrading >= 32) return refuse("503 Service Unavailable");
      upgrading++;
      let device;
      try {
        device = await auth(bearer(req));
      } finally {
        upgrading--;
      }
      if (!device || closing || socket.destroyed) return refuse();
      if (!rate("upgrade:" + device.id, 30)) return refuse("429 Too Many Requests");
      if (active.has(scopeOf(device))) return refuse("409 Conflict");
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, device));
    } catch {
      refuse();
    }
  });
  const monitor =
    monitorPort === null
      ? null
      : NodeHttp.createServer(
          { maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
          (req, res) => {
            if (req.headers.host !== "127.0.0.1:" + monitor.address().port)
              return reply(res, 421, "Host not allowed");
            if (req.headers.origin !== undefined) return reply(res, 403, "Origin not allowed");
            if (req.method !== "GET" || req.url !== "/metrics")
              return reply(res, 404, "Not exposed");
            return reply(res, 200, JSON.stringify(snapshot()), {
              "content-type": "application/json",
            });
          },
        );
  const open = (s, p, h) =>
    new Promise((resolve, reject) => {
      s.once("error", reject);
      s.listen(p, h, () => {
        s.removeListener("error", reject);
        resolve();
      });
    });
  const stop = async (s) => {
    if (!s?.listening) return;
    const stopped = new Promise((resolve) => s.close(resolve));
    s.closeAllConnections();
    await stopped;
  };
  try {
    if (monitor) await open(monitor, monitorPort, "127.0.0.1");
    await open(server, port, listen);
  } catch (error) {
    clearInterval(heartbeat);
    await stop(server);
    await stop(monitor);
    await new Promise((resolve) => wss.close(resolve));
    central?.close();
    throw error;
  }
  return {
    port: server.address().port,
    monitorPort: monitor?.address().port ?? null,
    snapshot,
    close: () =>
      (closePromise ??= (async () => {
        closing = true;
        clearInterval(heartbeat);
        for (const ws of wss.clients) {
          disconnect(ws);
          ws.terminate();
        }
        for (const id of pending.keys()) finish(id, "shutdown", false);
        await stop(server);
        await stop(monitor);
        await new Promise((resolve) => wss.close(resolve));
        central?.close();
      })()),
  };
}
if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const relay = await createRelay({
    host: process.env.RELAY_PUBLIC_HOST,
    state: process.env.RELAY_STATE ?? "/app/state",
    listen: process.env.RELAY_LISTEN ?? "0.0.0.0",
    port: Number(process.env.RELAY_PORT ?? 44080),
    multiUser: process.env.RELAY_MULTI_USER === "1",
    userPortal: process.env.RELAY_USER_PORTAL === "1",
    centralMcp: process.env.RELAY_CENTRAL_MCP === "1",
    portalHost: process.env.RELAY_USER_PORTAL_HOST || null,
    rootScope: process.env.RELAY_ROOT_SCOPE || null,
    geminiV2Scope: process.env.RELAY_GEMINI_V2_SCOPE || null,
    monitorPort:
      process.env.RELAY_MONITOR_PORT === undefined ? null : Number(process.env.RELAY_MONITOR_PORT),
  });
  log("relay_started", { port: relay.port });
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, async () => {
      await relay.close();
      process.exit(0);
    });
}
