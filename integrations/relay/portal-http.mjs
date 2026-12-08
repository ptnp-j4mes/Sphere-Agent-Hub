import {
  initPortalStore,
  authenticatePortal,
  loginPortal,
  logoutPortal,
  ownPortalInfo,
  recordPortalActivity,
  cookieToken,
  sessionCookie,
  portalUser,
  changePortalPassword,
} from "./portal-store.mjs";
import { ownRelayDevice, issueUser, revokeUser } from "./registry-sqlite.mjs";
import { publicUrls } from "./protocol.mjs";
import { dashboard, loginPage, portalPage } from "./portal-ui.mjs";
const baseHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};
const respond = (res, status, body, headers = {}) => {
  res.writeHead(status, {
    ...baseHeaders,
    "content-type": "text/plain; charset=utf-8",
    ...headers,
  });
  res.end(body);
};
const redirect = (res, path) => respond(res, 303, "", { location: path });
async function form(req) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers["content-type"] ?? ""))
    throw Error("Invalid form");
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 4096) throw Error("Form too large");
    chunks.push(chunk);
  }
  const p = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  const values = Object.create(null);
  for (const [k, v] of p) {
    if (Object.hasOwn(values, k)) throw Error("Duplicate field");
    values[k] = v;
  }
  return values;
}
export async function createPortal({
  state,
  host,
  portalHost,
  deviceView,
  monitorView,
  trafficView,
}) {
  await initPortalStore(state);
  const attempts = new Map();
  let inFlight = 0;
  const throttle = (user) => {
    const now = Date.now();
    for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
    // A global KDF budget also protects deployments behind a shared reverse proxy.
    const key = portalUser(user) ? "user:" + user : "invalid";
    if (attempts.size >= 512 && !attempts.has(key)) return false;
    const bump = (k, limit) => {
      const v = attempts.get(k) ?? { count: 0, until: now + 60000 };
      attempts.set(k, v);
      return ++v.count <= limit;
    };
    return bump("global", 40) && bump(key, 6) && inFlight < 2;
  };
  async function info(session) {
    const account = await ownPortalInfo(state, session);
    const d = await ownRelayDevice(state, host, session.user);
    const status = d ? deviceView(d) : null;
    const monitor = d && status?.online ? await monitorView(d) : null;
    // Re-read the enrollment after asynchronous device I/O. Never show a revoked/replaced device.
    const latest = await ownRelayDevice(state, host, session.user);
    const same = d && latest?.deviceId === d.deviceId && latest.scope === d.scope;
    return {
      ...account,
      device: same
        ? {
            id: d.deviceId,
            createdAt: d.createdAt,
            online: !!deviceView(d)?.online,
            mcpUrl: publicUrls(host, d.scope).resource,
          }
        : null,
      monitor: same && deviceView(d)?.online ? monitor : null,
      traffic: same ? trafficView(d) : [],
    };
  }
  return async function portal(req, res) {
    const target = req.url,
      method = req.method;
    if (target !== "/portal" && !target?.startsWith("/portal/")) return false;
    if (method !== "GET" && method !== "POST") {
      respond(res, 405, "Method not allowed", { allow: "GET, POST" });
      return true;
    }
    if (method === "POST" && req.headers.origin !== "https://" + portalHost) {
      respond(res, 403, "Origin not allowed");
      return true;
    }
    const token = cookieToken(req.headers.cookie);
    const session = await authenticatePortal(state, token);
    if (target === "/portal/login" && method === "GET") {
      if (session) redirect(res, "/portal");
      else loginPage(res);
      return true;
    }
    if (target === "/portal/login" && method === "POST") {
      const input = await form(req);
      if (!throttle(input.user)) {
        respond(res, 429, "Try again later", { "retry-after": "60" });
        return true;
      }
      inFlight++;
      let credential;
      try {
        credential = await loginPortal(state, input.user, input.password);
      } finally {
        inFlight--;
      }
      if (!credential) {
        loginPage(res, 401, "Invalid username or password.");
        return true;
      }
      res.setHeader("set-cookie", sessionCookie(credential));
      redirect(res, "/portal");
      return true;
    }
    if (!session) {
      if (target === "/portal" && method === "GET") redirect(res, "/portal/login");
      else respond(res, 401, "Sign in required");
      return true;
    }
    if (method === "GET" && (target === "/portal" || target === "/portal/api/me")) {
      const data = await info(session);
      const current = await authenticatePortal(state, token);
      if (!current || current.user !== session.user || current.role !== session.role) {
        respond(res, 401, "Sign in required");
        return true;
      }
      if (target === "/portal/api/me")
        respond(res, 200, JSON.stringify(data), {
          "content-type": "application/json; charset=utf-8",
        });
      else dashboard(res, data, session.csrf);
      return true;
    }
    const actions = [
      "/portal/logout",
      "/portal/sessions/revoke-others",
      "/portal/devices/pair",
      "/portal/devices/revoke",
      "/portal/password",
    ];
    if (method !== "POST" || !actions.includes(target)) {
      respond(res, 404, "Not exposed");
      return true;
    }
    const input = await form(req);
    if (input.csrf !== session.csrf) {
      respond(res, 403, "Request refused");
      return true;
    }
    // Authenticated subject is the only source of user identity; reject extra targets.
    if (
      Object.keys(input).some(
        (k) =>
          k !== "csrf" &&
          !(target === "/portal/password" && ["currentPassword", "newPassword"].includes(k)),
      )
    ) {
      respond(res, 400, "Unexpected fields");
      return true;
    }
    const current = await authenticatePortal(state, token);
    if (!current || current.user !== session.user || current.role !== session.role) {
      respond(res, 401, "Sign in required");
      return true;
    }
    if (target === "/portal/password") {
      if (!throttle(session.user)) {
        respond(res, 429, "Try again later", { "retry-after": "60" });
        return true;
      }
      inFlight++;
      let changed;
      try {
        changed = await changePortalPassword(
          state,
          session,
          input.currentPassword,
          input.newPassword,
        );
      } finally {
        inFlight--;
      }
      if (!changed) {
        portalPage(
          res,
          400,
          "Password unchanged",
          '<h1>Password unchanged</h1><p>Check your current password and choose a new password of at least 14 characters.</p><a href="/portal">Back to My Access</a>',
        );
        return true;
      }
      res.setHeader("set-cookie", sessionCookie(""));
      redirect(res, "/portal/login");
      return true;
    }
    if (target === "/portal/logout") {
      await logoutPortal(state, session);
      res.setHeader("set-cookie", sessionCookie(""));
      redirect(res, "/portal/login");
      return true;
    }
    if (target === "/portal/sessions/revoke-others") {
      await logoutPortal(state, session, true);
      redirect(res, "/portal");
      return true;
    }
    if (session.role === "viewer") {
      respond(res, 403, "Viewer access cannot change devices");
      return true;
    }
    let code = "",
      notice = "";
    if (target === "/portal/devices/pair") {
      try {
        code = await issueUser(state, host, session.user);
      } catch {
        portalPage(
          res,
          409,
          "Enrollment refused",
          '<h1>Enrollment refused</h1><p>Check whether you already have an enrolled device.</p><a href="/portal">Back to My Access</a>',
        );
        return true;
      }
      await recordPortalActivity(state, session.user, "device_pair_requested");
      notice = "Enrollment code created.";
    } else {
      await revokeUser(state, session.user);
      await recordPortalActivity(state, session.user, "device_revoked");
      notice = "Device enrollment revoked. Revoke local OAuth grants separately if needed.";
    }
    const data = await info(session);
    if (!(await authenticatePortal(state, token))) {
      respond(res, 401, "Sign in required");
      return true;
    }
    dashboard(res, data, session.csrf, notice, code);
    return true;
  };
}
