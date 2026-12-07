import http from "node:http";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  MAX_BODY,
  MAX_FRAME,
  MAX_CHUNK,
  MAX_PENDING,
  TIMEOUT,
  domain,
  route,
  scopedRoute,
  filterHeaders,
  decodeBody,
} from "./protocol.mjs";
import { privateState, enroll, authenticate } from "./registry.mjs";
import { initRegistry, enrollUser, authenticateUser, userScopeExists } from "./registry-sqlite.mjs";

const log = (event, extra = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...extra }));
const send = (ws, message) => {
  if (ws.readyState !== WebSocket.OPEN) throw new Error("Device disconnected");
  ws.send(JSON.stringify(message));
};
function reply(res, status, body, headers = {}) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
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
  requestTimeout = TIMEOUT,
  heartbeatMs = 10000,
}) {
  host = domain(host);
  await privateState(state);
  if (multiUser) await initRegistry(state);
  const auth = (key) =>
    multiUser ? authenticateUser(state, host, key) : authenticate(state, host, key);
  const active = new Map();
  let pairing = false;
  const scopeOf = (d) => (multiUser ? d.scope : "");
  const pendingFor = (ws) => [...pending.values()].filter((p) => p.ws === ws).length;
  const maxPending = multiUser ? 96 : MAX_PENDING;
  const pending = new Map();
  const rates = new Map();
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
    clearTimeout(p.timer);
    if (notify)
      try {
        send(p.ws, { type: "cancel", id });
      } catch {}
    if (!p.res.writableEnded && !p.res.destroyed) {
      if (p.res.headersSent) p.res.destroy();
      else
        reply(p.res, why === "timeout" ? 504 : 503, "Device request interrupted", {
          "retry-after": "3",
        });
    }
    logger("request_end", { id, route: p.path.split("?")[0], outcome: why });
  }
  function disconnect(ws) {
    for (const [scope, a] of active)
      if (a.ws === ws) {
        active.delete(scope);
        logger("device_offline", { id: a.id });
      }
    for (const [id, p] of pending) if (p.ws === ws) finish(id, "disconnected", false);
  }
  async function stillAuthorized(a) {
    if (!a) return false;
    const d = await auth(a.key);
    if (!d || d.id !== a.id || scopeOf(d) !== a.scope || a.ws.readyState !== WebSocket.OPEN) {
      a.ws.terminate();
      return false;
    }
    return active.get(a.scope) === a;
  }
  wss.on("connection", (ws, req, d) => {
    const key = bearer(req),
      scope = scopeOf(d);
    if (active.has(scope)) {
      ws.close(1008, "device already connected");
      return;
    }
    const a = { ws, id: d.id, key, scope, alive: true };
    active.set(scope, a);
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
        const p = pending.get(m.id);
        if (!p || p.ws !== ws) return;
        if (m.type === "head") {
          if (p.head || !Number.isInteger(m.status) || m.status < 200 || m.status > 599)
            throw new Error("Invalid response");
          p.head = true;
          const headers = filterHeaders(m.headers, "response");
          // Authentication responses and streamed messages are never cached.
          headers["cache-control"] = "no-store";
          p.res.writeHead(m.status, headers);
          p.res.flushHeaders();
        } else if (m.type === "data") {
          if (!p.head || p.waiting || m.seq !== p.seq) throw new Error("Invalid stream sequence");
          const chunk = decodeBody(m.body, MAX_CHUNK);
          p.waiting = true;
          p.res.write(chunk, () => {
            if (pending.get(m.id) !== p) return;
            p.waiting = false;
            p.seq++;
            try {
              send(ws, { type: "ack", id: m.id, seq: m.seq });
            } catch {
              finish(m.id, "disconnected", false);
            }
          });
        } else if (m.type === "end") {
          if (!p.head || p.waiting) throw new Error("Invalid stream end");
          pending.delete(m.id);
          clearTimeout(p.timer);
          p.res.end();
          logger("request_end", { id: m.id, route: p.path.split("?")[0], outcome: "completed" });
        } else if (m.type === "error") finish(m.id, "device_error", false);
        else throw new Error("Invalid frame");
      } catch {
        ws.close(1008, "invalid protocol frame");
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
            a.ws.terminate();
            continue;
          }
          if (active.get(a.scope) !== a) continue;
          a.alive = false;
          a.ws.ping();
        } catch {
          a.ws.terminate();
        }
      }
    } finally {
      heartbeating = false;
    }
  }, heartbeatMs);
  heartbeat.unref();
  const server = http.createServer(
    { maxHeaderSize: 32 * 1024, requestTimeout: 20_000, headersTimeout: 10_000 },
    async (req, res) => {
      try {
        const target = req.url ?? "",
          method = req.method ?? "";
        if (target === "/healthz" && method === "GET") return reply(res, 200, "ok");
        if (req.headers.host !== host) return reply(res, 421, "Host not allowed");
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
            const input = JSON.parse((await body(req, 4096)).toString());
            const credential = await (multiUser
              ? enrollUser(state, host, input.code)
              : enroll(state, host, input.code));
            if (!credential) return reply(res, 403, "Pairing refused");
            logger("device_enrolled", { id: credential.id });
            return reply(res, 200, JSON.stringify(credential), {
              "content-type": "application/json",
            });
          } finally {
            pairing = false;
          }
        }
        const routed = multiUser
          ? scopedRoute(method, target)
          : route(method, target)
            ? { scope: "", path: target }
            : null;
        if (!routed) return reply(res, 404, "Not exposed");
        if (multiUser && !(await userScopeExists(state, host, routed.scope)))
          return reply(res, 404, "Not exposed");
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
        if (
          !a ||
          pending.size >= maxPending ||
          pendingFor(a.ws) >= MAX_PENDING ||
          !(await stillAuthorized(a))
        )
          return reply(res, 503, "Device unavailable", { "retry-after": "3" });
        if (!rate(a.id + ":" + key, key === "/mcp" ? 600 : 60))
          return reply(res, 429, "Try again later", { "retry-after": "60" });
        const headers = filterHeaders(req.headers, "request");
        const payload = method === "POST" ? await body(req) : Buffer.alloc(0);
        if (!(await stillAuthorized(a)))
          return reply(res, 503, "Device unavailable", { "retry-after": "3" });
        // Admission must be atomic after the asynchronous registry check.
        // Otherwise simultaneous requests can all observe the old capacity,
        // or a closed HTTP client can still dispatch a new operation.
        if (
          res.destroyed ||
          active.get(routed.scope) !== a ||
          pending.size >= maxPending ||
          pendingFor(a.ws) >= MAX_PENDING
        )
          return reply(res, 503, "Device unavailable", { "retry-after": "3" });
        const id = randomUUID();
        const timer = setTimeout(() => finish(id, "timeout"), requestTimeout);
        timer.unref();
        pending.set(id, {
          res,
          ws: a.ws,
          path: routed.path,
          timer,
          head: false,
          seq: 0,
          waiting: false,
        });
        res.on("close", () => finish(id, "client_closed"));
        logger("request_start", { id, route: key, method });
        try {
          send(a.ws, {
            type: "request",
            id,
            method,
            path: routed.path,
            headers,
            body: payload.toString("base64"),
          });
        } catch {
          finish(id, "disconnected", false);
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
        req.url !== "/device/connect" ||
        req.headers.host !== host ||
        req.headers.origin ||
        !rate("upgrade", 30)
      )
        return refuse();
      const device = await auth(bearer(req));
      if (!device) return refuse();
      if (active.has(scopeOf(device))) return refuse("409 Conflict");
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, device));
    } catch {
      refuse();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, listen, resolve);
  });
  return {
    port: server.address().port,
    close: async () => {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      for (const id of pending.keys()) finish(id, "shutdown", false);
      await new Promise((resolve) => server.close(resolve));
      wss.close();
    },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const relay = await createRelay({
    host: process.env.RELAY_PUBLIC_HOST,
    state: process.env.RELAY_STATE ?? "/app/state",
    listen: process.env.RELAY_LISTEN ?? "0.0.0.0",
    port: Number(process.env.RELAY_PORT ?? 44080),
    multiUser: process.env.RELAY_MULTI_USER === "1",
  });
  log("relay_started", { port: relay.port });
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, async () => {
      await relay.close();
      process.exit(0);
    });
}
