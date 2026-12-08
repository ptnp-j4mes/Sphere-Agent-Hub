import { randomBytes } from "node:crypto";
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const date = (value) =>
  value && Number.isFinite(new Date(value).getTime())
    ? new Date(value).toISOString().replace("T", " ").slice(0, 19) + " UTC"
    : "—";
const css = `
:root{color-scheme:dark;--bg:#0c111a;--panel:#151d29;--line:#293547;--ink:#edf2f8;--muted:#9eabc0;--accent:#8bb7ff;--good:#68d6b0;--warn:#f3c382;font:15px/1.55 system-ui,sans-serif}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top left,#192b46 0,transparent 45%),var(--bg);color:var(--ink);min-height:100vh}main{max-width:1100px;margin:auto;padding:28px 24px 60px}header{display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:30px}.brand{display:flex;align-items:center;gap:12px;font-weight:750;letter-spacing:.02em}.mark{display:grid;place-items:center;border:1px solid #6885b3;border-radius:50%;width:38px;height:38px;color:var(--accent);font-size:24px}.sub,small{color:var(--muted);font-size:13px}.login{width:min(100%,420px);margin:8vh auto;padding:30px;border:1px solid var(--line);border-radius:18px;background:var(--panel)}h1{font-size:29px;letter-spacing:-.035em;margin:0 0 4px}h2{font-size:18px;margin:0 0 12px}p{margin:0 0 16px}.muted{color:var(--muted)}label{display:block;margin:15px 0 6px;color:var(--muted)}input{font:inherit;width:100%;padding:11px 12px;background:var(--bg);border:1px solid var(--line);color:var(--ink);border-radius:8px}button,.button{font:inherit;display:inline-block;background:#2c5489;color:white;border:1px solid #5075aa;border-radius:8px;padding:8px 14px;text-decoration:none;cursor:pointer}button:hover,.button:hover{background:#365e9b}.secondary{background:transparent;color:var(--ink);border-color:var(--line)}.danger{background:#40272e;border-color:#82505a}.login button{width:100%;margin-top:20px}.row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:24px 0}.panel,.metric{border:1px solid var(--line);border-radius:13px;background:var(--panel);padding:20px;margin-bottom:14px}.metric strong{display:block;font-size:27px;margin-top:5px}.metric{margin:0}.tag{color:var(--accent);background:#1c304d;padding:3px 8px;border-radius:5px;font-size:12px}.ok{color:var(--good)}.warn{color:var(--warn)}.table{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left;white-space:nowrap}th,td{padding:10px 8px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-size:12px;font-weight:600}tr:last-child td{border:0}form{margin:0}.actions{display:flex;gap:8px;flex-wrap:wrap}code{display:block;overflow-wrap:anywhere;padding:12px;background:var(--bg);border:1px solid var(--line);border-radius:8px;margin:10px 0}a{color:var(--accent)}.notice{color:var(--warn);border-left:2px solid var(--warn);padding:8px 12px;margin:14px 0}.sr{position:absolute;width:1px;height:1px;overflow:hidden}footer{margin-top:26px;color:var(--muted);font-size:12px}@media(max-width:650px){main{padding:18px 14px 40px}.grid{grid-template-columns:repeat(2,1fr)}.panel,.metric{padding:14px}h1{font-size:23px}}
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
  '<div class="brand"><span class="mark" aria-hidden="true">◎</span><div>SAH<div class="sub">Sphere Agent Hub</div></div></div>';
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
export function loginPage(res, status = 200, message = "") {
  portalPage(
    res,
    status,
    "Sign in",
    "<header>" +
      brand +
      '<small>Access portal</small></header><section class="login"><h1>Sign in</h1><p class="muted">Manage your own device and monitor MCP access.</p>' +
      (message ? '<p class="notice" role="alert">' + escape(message) + "</p>" : "") +
      '<form method="post" action="/portal/login"><label for="user">Username</label><input id="user" name="user" autocomplete="username" maxlength="32" required><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" maxlength="256" required><button type="submit">Sign in</button></form><footer>Account provisioning is handled by your administrator. Portal sign-in does not grant MCP access.</footer></section>',
  );
}
const metric = (label, val) =>
  '<div class="metric"><small>' +
  escape(label) +
  "</small><strong>" +
  escape(val) +
  "</strong></div>";
function table(headers, rows, empty) {
  return rows.length
    ? '<div class="table"><table><thead><tr>' +
        headers.map((h) => '<th scope="col">' + escape(h) + "</th>").join("") +
        "</tr></thead><tbody>" +
        rows
          .map((r) => "<tr>" + r.map((c) => "<td>" + escape(c) + "</td>").join("") + "</tr>")
          .join("") +
        "</tbody></table></div>"
    : '<p class="muted">' + escape(empty) + "</p>";
}
export function dashboard(res, info, csrf, notice = "", code = "") {
  const d = info.device,
    m = info.monitor,
    canManage = info.role !== "viewer",
    sessions = m?.sessions ?? [],
    jobs = m?.jobs ?? [];
  const grantCount = sessions.filter((s) =>
    ["full-access", "approval-required"].includes(s.workspaceGrant),
  ).length;
  const content =
    "<header>" +
    brand +
    '<div class="actions"><a class="button secondary" href="/portal">Refresh</a>' +
    form("logout", csrf, "Sign out") +
    "</div></header>" +
    '<div class="row"><div><h1>My Access</h1><p class="muted">Signed in as ' +
    escape(info.user) +
    '</p></div><span class="tag">' +
    escape(info.role) +
    "</span></div>" +
    (notice ? '<div class="notice" role="status">' + escape(notice) + "</div>" : "") +
    '<div class="grid">' +
    metric("My device", d ? (d.online ? "Online" : "Offline") : "Not paired") +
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
    '<section class="panel"><h2>My device</h2>' +
    (d
      ? '<p class="muted">Enrolled ' +
        escape(date(d.createdAt)) +
        " · " +
        escape(d.online ? "Connected" : "Disconnected") +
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
          : form("devices/pair", csrf, "Create enrollment code")) +
        "</div>"
      : '<p class="muted">Viewer access: device changes are disabled.</p>') +
    "</section>" +
    '<section class="panel"><h2>MCP sessions & workspace permissions</h2><p class="muted">' +
    (m
      ? "Live device-reported OAuth sessions. Configured grant status is independent of your portal role. The desktop enforces every operation."
      : "Live access information is unavailable. Connect an updated, enrolled SAH desktop device.") +
    "</p>" +
    table(
      ["Client", "OAuth ceiling", "Workspace grant", "Expires"],
      sessions.map((s) => [s.label, s.access, s.workspaceGrant, date(s.expiresAt)]),
      "No scoped OAuth sessions reported. Existing clients appear after token exchange, refresh or their next admitted request.",
    ) +
    "</section>" +
    '<section class="panel"><h2>My jobs</h2>' +
    (m?.truncated ? '<p class="muted">Showing a bounded subset of current job records.</p>' : "") +
    table(
      ["Job", "Kind", "Phase", "Updated"],
      jobs.map((j) => [j.id, j.kind, j.phase, date(j.updatedAt)]),
      "No job metadata reported for your active MCP sessions.",
    ) +
    "</section>" +
    '<section class="panel"><h2>Recent relay traffic</h2><p class="muted">Transport outcomes for your enrolled route, not proof of a successful tool action. Reset when the relay restarts.</p>' +
    table(
      ["Time", "HTTP status", "Outcome"],
      (info.traffic ?? []).map((r) => [date(r.at), r.status, r.outcome]),
      "No recent traffic.",
    ) +
    "</section>" +
    '<section class="panel"><h2>Account security</h2><p class="muted">' +
    escape(info.webSessions) +
    ' active portal browser session(s). Browser sign-out does not revoke MCP OAuth.</p><div class="actions">' +
    form("sessions/revoke-others", csrf, "Sign out other browsers") +
    '</div><details><summary>Change password</summary><form method="post" action="/portal/password"><input type="hidden" name="csrf" value="' +
    escape(csrf) +
    '"><label for="currentPassword">Current password</label><input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" required><label for="newPassword">New password (at least 14 characters)</label><input id="newPassword" name="newPassword" type="password" autocomplete="new-password" minlength="14" maxlength="256" required><p class="muted">Changing your password signs out all portal browsers.</p><button type="submit">Change password</button></form></details><h2>Account activity</h2>' +
    table(
      ["Time", "Event"],
      info.activity.map((a) => [date(a.at), a.event.replaceAll("_", " ")]),
      "No activity.",
    ) +
    "</section>" +
    (info.accounts
      ? '<section class="panel"><h2>Account directory</h2><p class="muted">Administrator view. Provision or disable users using the operator CLI. Private session and job content is not shown.</p>' +
        table(
          ["User", "Role", "Status"],
          info.accounts.map((a) => [a.user, a.role, a.enabled ? "Enabled" : "Disabled"]),
          "No accounts.",
        ) +
        "</section>"
      : "") +
    "<footer>Workspace execution and OAuth approval remain enforced by the enrolled desktop. Separate OS accounts or machines are required for untrusted tenants.</footer>";
  portalPage(res, 200, "My Access", content);
}
