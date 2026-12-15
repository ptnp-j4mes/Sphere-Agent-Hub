import { randomBytes } from "node:crypto";
import { hasPortalPermission } from "./portal-store.mjs";
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const roleLabel = (role) =>
  ({ admin: "Admin", member: "User", viewer: "Viewer" })[role] ?? "Unknown";
const date = (value) =>
  value && Number.isFinite(new Date(value).getTime())
    ? new Date(value).toISOString().replace("T", " ").slice(0, 19) + " UTC"
    : "—";
const css = `
:root{color-scheme:dark;--bg:#0c111a;--panel:#151d29;--surface:#0f1622;--line:#293547;--line-strong:#3c4d66;--ink:#edf2f8;--muted:#9eabc0;--accent:#8bb7ff;--btn:#2c5489;--btn-hover:#365e9b;--btn-border:#5075aa;--good:#68d6b0;--warn:#f3c382;--danger:#f08da0;--danger-border:#8f4657;font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 12% 6%,#192b46 0,transparent 46%),radial-gradient(ellipse at 88% 92%,#162238 0,transparent 42%),var(--bg);color:var(--ink)}
main{max-width:1080px;margin:auto;padding:28px 24px 64px}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid var(--line);padding-bottom:18px;margin-bottom:26px}
.brand{display:flex;align-items:center;gap:12px;font-weight:750;letter-spacing:.01em}
.mark{display:grid;place-items:center;flex:none;border:1px solid #6885b3;background:rgba(139,183,255,.08);border-radius:50%;width:40px;height:40px;color:var(--accent);font-size:22px;line-height:1}
.sub,small{color:var(--muted);font-size:12.5px;font-weight:500}
.pill{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;border:1px solid var(--line-strong);background:#1b283b;color:var(--accent);font-size:12px;font-weight:600;white-space:nowrap}
.pill.good{border-color:rgba(104,214,176,.35);background:rgba(104,214,176,.1);color:var(--good)}
.pill.warn{border-color:rgba(243,195,130,.35);background:rgba(243,195,130,.1);color:var(--warn)}
.pill.danger{border-color:rgba(240,141,160,.35);background:rgba(240,141,160,.1);color:var(--danger)}
.pill.muted{border-color:var(--line);background:var(--surface);color:var(--muted)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--muted);flex:none}
.dot.good{background:var(--good)}.dot.warn{background:var(--warn)}.dot.danger{background:var(--danger)}
.login-shell{min-height:calc(100vh - 150px);display:grid;place-items:center;padding:12px 0}
.login{width:min(100%,430px);padding:32px 30px 26px;border:1px solid var(--line);border-radius:20px;background:var(--panel);box-shadow:0 22px 58px rgba(0,0,0,.44)}
.login-top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
.login h1{margin:0 0 6px;font-size:28px;font-weight:750;letter-spacing:-.035em}
.login .sub-copy{margin:0 0 22px;color:var(--muted);font-size:14px}
.profile-hero{display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap;padding:22px 24px;border:1px solid var(--line);border-radius:18px;background:linear-gradient(135deg,rgba(44,84,137,.22),rgba(21,29,41,.94) 52%),var(--panel);box-shadow:0 14px 36px rgba(0,0,0,.28);margin-bottom:18px}
.profile-id{display:flex;align-items:center;gap:16px;min-width:0}
.avatar{display:grid;place-items:center;flex:none;width:54px;height:54px;border-radius:16px;border:1px solid #5075aa;background:rgba(139,183,255,.12);color:var(--accent);font-size:22px;font-weight:750;letter-spacing:-.02em}
.profile-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px}
h1{font-size:26px;font-weight:750;letter-spacing:-.03em;margin:0;line-height:1.2}
h2{font-size:16.5px;font-weight:700;letter-spacing:-.01em;margin:0}
h3{font-size:14.5px;font-weight:700;margin:20px 0 10px}
p{margin:0 0 14px}
.muted{color:var(--muted)}
label{display:block;margin:14px 0 6px;color:var(--muted);font-size:13px;font-weight:600}
input,select{font:inherit;width:100%;min-height:44px;padding:10px 13px;background:var(--bg);border:1px solid var(--line);color:var(--ink);border-radius:10px;transition:border-color .15s,box-shadow .15s}
input:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(139,183,255,.18);outline:none}
button,.button{font:inherit;font-size:14px;font-weight:650;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:40px;background:var(--btn);color:#fff;border:1px solid var(--btn-border);border-radius:10px;padding:8px 15px;text-decoration:none;cursor:pointer;transition:background .15s,border-color .15s,transform .12s}
button:hover,.button:hover{background:var(--btn-hover);border-color:var(--accent)}
button:active,.button:active{transform:scale(.99)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.secondary{background:var(--surface);color:var(--ink);border-color:var(--line-strong)}
.secondary:hover{background:#192334;border-color:#6885b3}
.danger{background:rgba(143,70,87,.24);color:#ffd6de;border-color:var(--danger-border)}
.danger:hover{background:rgba(143,70,87,.38);border-color:var(--danger)}
.login button{width:100%;min-height:44px;margin-top:20px}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:0 0 18px}
.metric{border:1px solid var(--line);border-radius:14px;background:var(--panel);padding:16px 18px}
.metric small{display:block;font-size:12px;letter-spacing:.02em;color:var(--muted)}
.metric strong{display:block;font-size:25px;font-weight:750;letter-spacing:-.025em;margin-top:6px;font-variant-numeric:tabular-nums}
.panel{border:1px solid var(--line);border-radius:16px;background:var(--panel);padding:20px 22px;margin-bottom:14px;box-shadow:0 8px 24px rgba(0,0,0,.18)}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.table{overflow:auto;border:1px solid var(--line);border-radius:12px;background:var(--surface)}
table{border-collapse:collapse;width:100%;text-align:left;white-space:nowrap;font-size:13.5px}
th,td{padding:11px 13px;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-size:11.5px;font-weight:650;letter-spacing:.03em;text-transform:uppercase;background:rgba(12,17,26,.45)}
tbody tr:hover{background:rgba(139,183,255,.04)}
tr:last-child td{border:0}
form{margin:0}
.actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
code{display:block;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;padding:12px 14px;background:var(--surface);border:1px solid var(--line);border-radius:10px;color:#c7d5e8;margin:8px 0 14px}
a{color:var(--accent)}
.notice{padding:12px 14px;background:rgba(243,195,130,.08);border:1px solid rgba(243,195,130,.28);border-left:3px solid var(--warn);border-radius:10px;color:#f6d4a1;font-size:13.5px;margin:0 0 16px}
details{margin:16px 0 6px;border:1px solid var(--line);border-radius:12px;background:var(--surface);padding:12px 14px}
summary{cursor:pointer;font-weight:650;font-size:14px;color:var(--ink)}
details form{margin-top:10px;max-width:420px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden}
footer{margin-top:24px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:12.5px}
.login footer{margin-top:20px;padding-top:14px}
.directory-filters{display:grid;grid-template-columns:minmax(150px,2fr) minmax(120px,1fr) minmax(150px,1fr) auto;gap:10px;align-items:end;margin:16px 0}.directory-filters label{margin:0}.directory-filters .actions{padding-bottom:2px}.directory-filters input,.directory-filters select{display:block;margin-top:5px}
@media(max-width:900px){.directory-filters{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:480px){.directory-filters{grid-template-columns:minmax(0,1fr)}}
@media(max-width:700px){main{padding:18px 14px 44px}.grid{grid-template-columns:repeat(2,1fr)}.panel,.profile-hero{padding:16px}.login{padding:24px 20px}h1{font-size:22px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;transform:none!important}}
`;
export function portalPage(res, status, title, body) {
  const nonce = randomBytes(18).toString("base64");
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escape(title) +
    ' | SAH</title><style nonce="' +
    nonce +
    '">' +
    css +
    "</style></head><body><main>" +
    body +
    "</main></body></html>";
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'none'; style-src 'nonce-" +
      nonce +
      "'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(html);
}
const brand =
  '<div class="brand"><span class="mark" aria-hidden="true">◎</span><div>SAH<div class="sub">Access Portal</div></div></div>';
const form = (path, csrf, label, style = "secondary") =>
  '<form method="post" action="/portal/' +
  path +
  '"><input type="hidden" name="csrf" value="' +
  escape(csrf) +
  '"><button class="' +
  style +
  '" type="submit">' +
  escape(label) +
  "</button></form>";
export function loginPage(res, status = 200, message = "", ticket = "", adminView = false) {
  portalPage(
    res,
    status,
    "Sign in",
    "<header>" +
      brand +
      '<span class="pill">Access portal</span></header><div class="login-shell"><section class="login"><div class="login-top"><div><h1>Sign in</h1><p class="sub-copy">Manage your enrolled device and monitor MCP access.</p></div></div>' +
      (message ? '<p class="notice" role="alert">' + escape(message) + "</p>" : "") +
      '<form method="post" action="/portal/login">' +
      (ticket ? '<input type="hidden" name="ticket" value="' + escape(ticket) + '">' : "") +
      (adminView ? '<input type="hidden" name="view" value="admin">' : "") +
      '<label for="user">Username</label><input id="user" name="user" autocomplete="username" maxlength="32" required><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" maxlength="256" required><button type="submit">Sign in</button></form><footer>Account provisioning is handled by your administrator. Portal sign-in does not grant MCP access.</footer></section></div>',
  );
}
const metric = (label, val) =>
  '<div class="metric"><small>' +
  escape(label) +
  "</small><strong>" +
  escape(val) +
  "</strong></div>";
const badge = (value, tone = "muted") =>
  '<span class="pill ' + tone + '">' + escape(value) + "</span>";
const accessBadge = (value) =>
  value === "full-access"
    ? badge(value, "warn")
    : value === "approval-required"
      ? badge(value, "good")
      : badge(value, "muted");
function table(headers, rows, empty, rawCells = new Set()) {
  return rows.length
    ? '<div class="table"><table><thead><tr>' +
        headers.map((h) => '<th scope="col">' + escape(h) + "</th>").join("") +
        "</tr></thead><tbody>" +
        rows
          .map(
            (r) =>
              "<tr>" +
              r
                .map((c, index) => "<td>" + (rawCells.has(index) ? c : escape(c)) + "</td>")
                .join("") +
              "</tr>",
          )
          .join("") +
        "</tbody></table></div>"
    : '<p class="muted">' + escape(empty) + "</p>";
}
export function dashboard(res, info, csrf, notice = "", code = "") {
  const d = info.device,
    m = info.monitor,
    canManage = hasPortalPermission(info, "device:self"),
    sessions = m?.sessions ?? [],
    jobs = m?.jobs ?? [];
  const grantCount = sessions.filter((s) =>
    ["full-access", "approval-required"].includes(s.workspaceGrant),
  ).length;
  const initial = (
    String(info.user ?? "U")
      .trim()
      .slice(0, 1) || "U"
  ).toUpperCase();
  const deviceTone = d ? (d.online ? "good" : "warn") : "muted";
  const deviceLabel = d ? (d.online ? "Online" : "Offline") : "Not paired";
  const content =
    "<header>" +
    brand +
    '<div class="actions"><a class="button secondary" href="/portal">Refresh</a>' +
    (hasPortalPermission(info, "users:manage")
      ? '<a class="button secondary" href="/portal/admin">User Management</a>'
      : "") +
    form("logout", csrf, "Sign out") +
    "</div></header>" +
    '<section class="profile-hero"><div class="profile-id"><div class="avatar" aria-hidden="true">' +
    escape(initial) +
    '</div><div><h1>My Access</h1><div class="profile-meta"><span class="muted">Signed in as <strong>' +
    escape(info.user) +
    "</strong></span>" +
    badge(roleLabel(info.role), "accent") +
    '<span class="pill ' +
    deviceTone +
    '"><span class="dot ' +
    deviceTone +
    '" aria-hidden="true"></span>' +
    escape(deviceLabel) +
    "</span></div></div></div>" +
    '<div class="muted">' +
    escape(info.webSessions) +
    " active browser session(s)</div></section>" +
    (notice ? '<div class="notice" role="status">' + escape(notice) + "</div>" : "") +
    '<div class="grid">' +
    metric("My device", deviceLabel) +
    metric("MCP sessions", m ? sessions.length : "—") +
    metric(
      "Workspace grants",
      m && sessions.every((s) => s.workspaceGrant !== "unknown") ? grantCount : "—",
    ) +
    metric(
      "Reported active jobs",
      m
        ? jobs.filter(
            (j) => !["completed", "failed", "blocked", "rejected", "cancelled"].includes(j.phase),
          ).length
        : "—",
    ) +
    "</div>" +
    '<section class="panel"><div class="panel-head"><h2>My device</h2>' +
    '<span class="pill ' +
    deviceTone +
    '"><span class="dot ' +
    deviceTone +
    '" aria-hidden="true"></span>' +
    escape(d ? (d.online ? "Connected" : "Disconnected") : "Not paired") +
    "</span></div>" +
    (d
      ? '<p class="muted">Enrolled ' +
        escape(date(d.createdAt)) +
        "</p><small>MCP endpoint</small><code>" +
        escape(d.mcpUrl) +
        "</code>"
      : '<p class="muted">No device is enrolled for this account.</p>') +
    (code
      ? '<div class="notice">One-time enrollment code — expires in five minutes. Enter it only in your own SAH desktop app.<code>' +
        escape(code) +
        "</code></div>"
      : "") +
    (canManage
      ? '<div class="actions">' +
        (d
          ? form("devices/revoke", csrf, "Revoke own device", "danger")
          : form("devices/pair", csrf, "Create enrollment code", "")) +
        "</div>"
      : '<p class="muted">Viewer access: device changes are disabled.</p>') +
    "</section>" +
    '<section class="panel"><div class="panel-head"><h2>MCP sessions &amp; workspace permissions</h2><span class="pill muted">' +
    escape(m ? sessions.length + " session(s)" : "Unavailable") +
    '</span></div><p class="muted">' +
    (m
      ? "Live device-reported OAuth sessions. Configured grant status is independent of your portal role. The desktop enforces every operation."
      : "Live access information is unavailable. Connect an updated, enrolled SAH desktop device.") +
    "</p>" +
    table(
      ["Client", "OAuth ceiling", "Workspace grant", "Expires"],
      sessions.map((s) => [
        s.label,
        accessBadge(s.access),
        accessBadge(s.workspaceGrant),
        date(s.expiresAt),
      ]),
      "No scoped OAuth sessions reported. Existing clients appear after token exchange, refresh or their next admitted request.",
      new Set([1, 2]),
    ) +
    "</section>" +
    '<section class="panel"><div class="panel-head"><h2>My jobs</h2><span class="pill muted">' +
    escape(m ? jobs.length + " reported" : "Unavailable") +
    "</span></div>" +
    (m?.truncated ? '<p class="muted">Showing a bounded subset of current job records.</p>' : "") +
    table(
      ["Job", "Kind", "Phase", "Updated"],
      jobs.map((j) => [j.id, j.kind, j.phase, date(j.updatedAt)]),
      "No job metadata reported for your active MCP sessions.",
    ) +
    "</section>" +
    '<section class="panel"><div class="panel-head"><h2>Recent relay traffic</h2></div><p class="muted">Transport outcomes for your enrolled route, not proof of a successful tool action. Reset when the relay restarts.</p>' +
    table(
      ["Time", "HTTP status", "Outcome"],
      (info.traffic ?? []).map((r) => [date(r.at), r.status, r.outcome]),
      "No recent traffic.",
    ) +
    "</section>" +
    '<section class="panel"><div class="panel-head"><h2>Account security</h2></div><p class="muted">' +
    escape(info.webSessions) +
    ' active portal browser session(s). Browser sign-out does not revoke MCP OAuth.</p><div class="actions">' +
    form("sessions/revoke-others", csrf, "Sign out other browsers") +
    '</div><details><summary>Change password</summary><form method="post" action="/portal/password"><input type="hidden" name="csrf" value="' +
    escape(csrf) +
    '"><label for="currentPassword">Current password</label><input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" required><label for="newPassword">New password (at least 14 characters)</label><input id="newPassword" name="newPassword" type="password" autocomplete="new-password" minlength="14" maxlength="256" required><p class="muted">Changing your password signs out all portal browsers.</p><button type="submit">Change password</button></form></details><h3>Account activity</h3>' +
    table(
      ["Time", "Event"],
      info.activity.map((a) => [date(a.at), a.event.replaceAll("_", " ")]),
      "No activity.",
    ) +
    "</section>" +
    (info.accounts
      ? '<section class="panel"><div class="panel-head"><h2>Account directory</h2><span class="pill">Admin</span></div><p class="muted">Administrator view. Open User Management to provision and update User/Viewer accounts. Private session and job content is not shown.</p>' +
        table(
          ["User", "Role", "Status"],
          info.accounts.map((a) => [
            a.user,
            roleLabel(a.role),
            badge(a.enabled ? "Enabled" : "Disabled", a.enabled ? "good" : "danger"),
          ]),
          "No accounts.",
          new Set([2]),
        ) +
        "</section>"
      : "") +
    "<footer>Workspace execution and OAuth approval remain enforced by the enrolled desktop. Separate OS accounts or machines are required for untrusted tenants.</footer>";
  portalPage(res, 200, "My Access", content);
}

export function passwordRequiredPage(res, csrf) {
  portalPage(
    res,
    200,
    "Change temporary password",
    "<header>" +
      brand +
      form("logout", csrf, "Sign out") +
      "</header>" +
      '<section class="panel"><h1>Change temporary password</h1><p>Before using your account or MCP, choose a new password. Restart the client sign-in after changing it.</p>' +
      '<form method="post" action="/portal/password"><input type="hidden" name="csrf" value="' +
      escape(csrf) +
      '"><label for="currentPassword">Temporary password</label><input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" required>' +
      '<label for="newPassword">New password (at least 14 characters)</label><input id="newPassword" name="newPassword" type="password" autocomplete="new-password" minlength="14" maxlength="256" required><button type="submit">Change password</button></form></section>',
  );
}
function adminForm(csrf, action, target, label, role = false, selectedRole = "member") {
  return (
    '<form method="post" action="/portal/admin/accounts">' +
    '<input type="hidden" name="csrf" value="' +
    escape(csrf) +
    '">' +
    '<input type="hidden" name="action" value="' +
    escape(action) +
    '">' +
    (target
      ? '<input type="hidden" name="target" value="' + escape(target) + '">'
      : '<label>Username<input name="target" autocomplete="off" maxlength="32" pattern="[a-z][a-z0-9_-]{0,31}" required></label>') +
    (role
      ? '<label>Role<select name="role">' +
        option("member", "User", selectedRole) +
        option("viewer", "Viewer", selectedRole) +
        "</select></label>"
      : "") +
    '<label>Confirm your Admin password<input type="password" name="adminPassword" autocomplete="current-password" maxlength="256" required></label>' +
    '<button type="submit">' +
    escape(label) +
    "</button></form>"
  );
}
const option = (value, label, selected) =>
  '<option value="' +
  escape(value) +
  '"' +
  (selected === value ? " selected" : "") +
  ">" +
  escape(label) +
  "</option>";
export function adminPage(res, info, csrf, filters = { q: "", role: "", status: "" }) {
  if (!hasPortalPermission(info, "users:manage")) throw Error("Administrator permission required");
  const accounts = info.accounts ?? [];
  const filtered = accounts.filter(
    (a) =>
      (!filters.q || a.user.includes(filters.q)) &&
      (!filters.role || a.role === filters.role) &&
      (!filters.status ||
        (filters.status === "enabled" && a.enabled) ||
        (filters.status === "disabled" && !a.enabled) ||
        (filters.status === "pending" && a.passwordRequired)),
  );
  const rows = filtered.map((a) => [
    a.user,
    roleLabel(a.role),
    badge(a.enabled ? "Enabled" : "Disabled", a.enabled ? "good" : "danger") +
      (a.passwordRequired ? " " + badge("Password change required", "warn") : ""),
    badge(a.deviceStatus ?? "Not enrolled", a.deviceStatus === "Online" ? "good" : "muted"),
    date(a.updatedAt),
    a.role === "admin"
      ? '<span class="muted">Operator-managed Admin</span>'
      : "<details><summary>Manage account</summary>" +
        adminForm(csrf, "role", a.user, "Change role", true, a.role) +
        adminForm(
          csrf,
          a.enabled ? "disable" : "enable",
          a.user,
          a.enabled ? "Disable account" : "Enable account",
        ) +
        adminForm(csrf, "reset-password", a.user, "Reset password") +
        adminForm(csrf, "revoke-sessions", a.user, "Revoke browser and Central MCP sessions") +
        "</details>",
  ]);
  portalPage(
    res,
    200,
    "User Management",
    "<header>" +
      brand +
      '<div class="actions"><a class="button secondary" href="/portal">My Access</a>' +
      form("logout", csrf, "Sign out") +
      "</div></header>" +
      '<section class="profile-hero"><div><h1>User Management</h1><p class="muted">Signed in as ' +
      escape(info.user) +
      " · Admin</p></div>" +
      badge("Admin", "good") +
      "</section>" +
      '<div class="grid">' +
      metric("Total accounts", accounts.length) +
      metric("Enabled", accounts.filter((a) => a.enabled).length) +
      metric("Disabled", accounts.filter((a) => !a.enabled).length) +
      metric("Devices online", accounts.filter((a) => a.deviceStatus === "Online").length) +
      "</div>" +
      '<section class="panel"><div class="panel-head"><h2>Accounts &amp; roles</h2>' +
      '<span class="pill">' +
      escape(filtered.length + " of " + accounts.length + " accounts") +
      "</span></div>" +
      '<details id="create-account"><summary>Create user</summary><p class="muted">Create User or Viewer accounts. Admin identities are operator-managed. Temporary passwords are shown once.</p>' +
      adminForm(csrf, "create", "", "Create account", true) +
      "</details>" +
      '<form class="directory-filters" method="get" action="/portal/admin">' +
      '<label>Search username<input type="search" name="q" maxlength="32" pattern="[A-Za-z0-9_-]{0,32}" value="' +
      escape(filters.q) +
      '" placeholder="Search users"></label>' +
      '<label>Role<select name="role">' +
      option("", "All roles", filters.role) +
      option("admin", "Admin", filters.role) +
      option("member", "User", filters.role) +
      option("viewer", "Viewer", filters.role) +
      "</select></label>" +
      '<label>Status<select name="status">' +
      option("", "All statuses", filters.status) +
      option("enabled", "Enabled", filters.status) +
      option("disabled", "Disabled", filters.status) +
      option("pending", "Password change required", filters.status) +
      "</select></label>" +
      '<div class="actions"><button type="submit">Filter</button><a class="button secondary" href="/portal/admin">Clear</a></div></form>' +
      '<p class="muted">Changing a role, password or account status invalidates existing browser and Central MCP credentials. Device state is metadata only. Account management never grants access to another workspace.</p>' +
      table(
        ["User", "Role", "Status", "Device", "Updated", "Actions"],
        rows,
        "No matching accounts.",
        new Set([2, 3, 5]),
      ) +
      "</section>" +
      '<section class="panel"><h2>Permission matrix</h2>' +
      table(
        ["Permission", "Admin", "User", "Viewer"],
        [
          ["Manage own account", "Yes", "Yes", "Yes"],
          ["Pair / revoke own device", "Yes", "Yes", "No"],
          ["Authorize own MCP", "Yes", "Yes", "No"],
          ["Manage User / Viewer accounts", "Yes", "No", "No"],
          ["View account administration audit", "Yes", "No", "No"],
          ["Access another workspace", "No", "No", "No"],
        ],
        "No permissions.",
      ) +
      "</section>" +
      '<section class="panel"><h2>Administration audit</h2><p class="muted">Account metadata only. Passwords, route secrets, job contents and access tokens are not recorded here.</p>' +
      table(
        ["Time", "Actor", "Target", "Action"],
        (info.adminActivity ?? []).map((a) => [
          date(a.at),
          a.actor,
          a.target,
          a.event.replaceAll("_", " "),
        ]),
        "No administration actions.",
      ) +
      "</section><footer>Device-local approval and workspace grants remain separate. Revoking Central MCP sessions does not revoke device-local scoped OAuth grants.</footer>",
  );
}
