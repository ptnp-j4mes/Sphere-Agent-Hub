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
  hasPortalPermission,
  managePortalAccount,
} from "./portal-store.mjs";
import { ownRelayDevice, issueUser, revokeUser, listUsers } from "./registry-sqlite.mjs";
import { publicUrls, canonicalTenantScope } from "./protocol.mjs";
import { dashboard, loginPage, portalPage, passwordRequiredPage, adminPage } from "./portal-ui.mjs";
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
  central = null,
}) {
  await initPortalStore(state);
  const attempts = new Map();
  let inFlight = 0;
  const adminAttempts = new Map();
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
            mcpUrl:
              central && canonicalTenantScope(d.scope)
                ? "https://" + host + "/mcp"
                : publicUrls(host, d.scope).resource,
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
    const escapeHtml = (v) =>
      String(v).replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
      );
    const centralMatch = target?.match(/^\/portal\/central\?ticket=([A-Za-z0-9_-]{43})$/);
    if (central && centralMatch && method === "GET") {
      const id = centralMatch[1],
        request = central.ticket(id);
      if (!request) {
        respond(res, 400, "Authorization expired");
        return true;
      }
      if (!session) {
        loginPage(res, 200, "Sign in to select your SAH device.", id);
        return true;
      }
      if (!hasPortalPermission(session, "mcp:self")) {
        respond(res, 403, "MCP access not permitted");
        return true;
      }
      portalPage(
        res,
        200,
        "Connect SAH Central MCP",
        "<h1>Connect SAH Central MCP</h1><p>Application (unverified): <strong>" +
          escapeHtml(request.name) +
          "</strong></p><p>Account: <strong>" +
          escapeHtml(session.user) +
          "</strong></p><p>Continue to the device-local approval. No workspace access is granted by this portal.</p>" +
          '<form method="post" action="/portal/central"><input type="hidden" name="csrf" value="' +
          escapeHtml(session.csrf) +
          '"><input type="hidden" name="ticket" value="' +
          id +
          '"><button type="submit">Continue to my device</button></form>',
      );
      return true;
    }
    if (central && target === "/portal/central" && method === "POST") {
      const input = await form(req);
      if (
        !hasPortalPermission(session, "mcp:self") ||
        input.csrf !== session.csrf ||
        Object.keys(input).some((k) => !["csrf", "ticket"].includes(k))
      ) {
        respond(res, 403, "Request refused");
        return true;
      }
      const fresh = await authenticatePortal(state, token);
      if (
        !hasPortalPermission(fresh, "mcp:self") ||
        fresh.accountVersion !== session.accountVersion ||
        fresh.csrf !== session.csrf
      ) {
        respond(res, 401, "Sign in required");
        return true;
      }
      try {
        const location = await central.begin(input.ticket, fresh);
        // User-initiated navigation keeps the portal CSP and Strict cookie intact.
        portalPage(
          res,
          200,
          "Continue on your device",
          "<h1>Continue on your device</h1><p>Approve in the browser on the enrolled SAH machine.</p>" +
            '<a rel="noreferrer" href="' +
            escapeHtml(location) +
            '">Open local approval handoff</a>',
        );
      } catch {
        respond(res, 400, "Device unavailable or authorization expired. Start again.");
      }
      return true;
    }
    if (["/portal/login", "/portal/login?view=admin"].includes(target) && method === "GET") {
      const adminView = target === "/portal/login?view=admin";
      if (session)
        redirect(res, adminView && !session.passwordRequired ? "/portal/admin" : "/portal");
      else loginPage(res, 200, adminView ? "Sign in to User Management." : "", "", adminView);
      return true;
    }
    if (target === "/portal/login" && method === "POST") {
      const input = await form(req);
      const ticket = input.ticket ?? "";
      if (
        Object.keys(input).some((k) => !["user", "password", "ticket", "view"].includes(k)) ||
        (input.view !== undefined && (input.view !== "admin" || !!ticket)) ||
        (ticket && !central?.ticket(ticket))
      ) {
        respond(res, 400, "Invalid login request");
        return true;
      }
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
        loginPage(res, 401, "Invalid username or password.", ticket, input.view === "admin");
        return true;
      }
      res.setHeader("set-cookie", sessionCookie(credential));
      const signedIn = await authenticatePortal(state, credential);
      redirect(
        res,
        signedIn?.passwordRequired
          ? "/portal"
          : ticket
            ? "/portal/central?ticket=" + ticket
            : input.view === "admin"
              ? "/portal/admin"
              : "/portal",
      );
      return true;
    }
    if (!session) {
      if (target === "/portal" && method === "GET") redirect(res, "/portal/login");
      else respond(res, 401, "Sign in required");
      return true;
    }
    if (session.passwordRequired && !["/portal/password", "/portal/logout"].includes(target)) {
      if (target === "/portal" && method === "GET") passwordRequiredPage(res, session.csrf);
      else respond(res, 403, "Change temporary password first");
      return true;
    }
    const adminDirectory = target === "/portal/admin" || target.startsWith("/portal/admin?");
    if (adminDirectory || target === "/portal/admin/accounts") {
      if (!hasPortalPermission(session, "users:manage")) {
        respond(res, 403, "Administrator permission required");
        return true;
      }
      if (adminDirectory && method === "GET") {
        if (target.length > 512) {
          respond(res, 400, "Invalid filters");
          return true;
        }
        const query = new URLSearchParams(target.slice("/portal/admin".length));
        const seen = new Set();
        for (const [key] of query) {
          if (!["q", "role", "status"].includes(key) || seen.has(key)) {
            respond(res, 400, "Invalid filters");
            return true;
          }
          seen.add(key);
        }
        const filters = {
          q: (query.get("q") ?? "").toLowerCase(),
          role: query.get("role") ?? "",
          status: query.get("status") ?? "",
        };
        if (
          !/^[a-z0-9_-]{0,32}$/.test(filters.q) ||
          !["", "admin", "member", "viewer"].includes(filters.role) ||
          !["", "enabled", "disabled", "pending"].includes(filters.status)
        ) {
          respond(res, 400, "Invalid filters");
          return true;
        }
        const data = await ownPortalInfo(state, session);
        // Device status metadata only; never disclose device identifiers,
        // scopes, tokens or private session/workspace content.
        const devices = new Map(
          (await listUsers(state))
            .filter((d) => d.host === host && d.deviceId)
            .map((d) => [
              d.user,
              deviceView({ scope: d.scope, deviceId: d.deviceId })?.online ? "Online" : "Offline",
            ]),
        );
        data.accounts = (data.accounts ?? []).map((a) => ({
          ...a,
          deviceStatus: devices.get(a.user) ?? "Not enrolled",
        }));
        const current = await authenticatePortal(state, token);
        if (
          !hasPortalPermission(current, "users:manage") ||
          current.accountVersion !== session.accountVersion
        ) {
          respond(res, 401, "Sign in required");
          return true;
        }
        adminPage(res, data, session.csrf, filters);
        return true;
      }
      if (target !== "/portal/admin/accounts" || method !== "POST") {
        respond(res, 405, "Method not allowed");
        return true;
      }
      const input = await form(req);
      if (
        input.csrf !== session.csrf ||
        Object.keys(input).some(
          (k) => !["csrf", "action", "target", "role", "adminPassword"].includes(k),
        )
      ) {
        respond(res, 403, "Request refused");
        return true;
      }
      const now = Date.now();
      for (const [key, value] of adminAttempts) if (value.until <= now) adminAttempts.delete(key);
      const budget = adminAttempts.get(session.user) ?? { until: now + 60000, count: 0 };
      adminAttempts.set(session.user, budget);
      if (++budget.count > 12 || inFlight >= 2) {
        respond(res, 429, "Try again later", { "retry-after": "60" });
        return true;
      }
      let result;
      inFlight++;
      try {
        result = await managePortalAccount(
          state,
          session,
          input.action,
          input.target,
          input.role,
          input.adminPassword,
        );
      } catch {
        respond(res, 403, "Account change refused");
        return true;
      } finally {
        inFlight--;
      }
      const current = await authenticatePortal(state, token);
      if (
        !hasPortalPermission(current, "users:manage") ||
        current.accountVersion !== session.accountVersion
      ) {
        respond(res, 401, "Sign in required");
        return true;
      }
      if (result.temporary) {
        portalPage(
          res,
          200,
          "Temporary password",
          "<h1>Temporary password</h1><p>Account: " +
            escapeHtml(input.target) +
            "</p><p>Share this password privately with its owner. It is shown once and must be changed before MCP access.</p>" +
            '<code id="temporary-password">' +
            escapeHtml(result.temporary) +
            '</code><a href="/portal/admin">Back to User Management</a>',
        );
      } else redirect(res, "/portal/admin");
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
    if (!hasPortalPermission(current, "device:self")) {
      respond(res, 403, "Device changes not permitted");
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
