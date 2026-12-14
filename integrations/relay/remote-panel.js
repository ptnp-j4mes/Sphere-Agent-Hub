const by = (id) => document.getElementById(id);
const labels = {
  stopped: "Stopped",
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  "waiting-for-backend": "Waiting for SAH backend…",
};
let operating = false,
  state = null,
  hostInitialized = false;
function render(s) {
  state = s;
  if (!hostInitialized && s.profile === "hosted") {
    by("host").value = s.host || "dev-mcp.biccorp.com";
    hostInitialized = true;
  }
  by("phase").textContent = labels[s.phase] ?? "Unavailable";
  by("dot").className = s.phase;
  by("enroll").hidden = s.paired;
  by("paired").hidden = !s.paired;
  by("oauth").hidden = !s.paired || s.phase === "stopped";
  by("mcp-url").value = s.mcpUrl;
  by("pending").textContent =
    s.pending > 1
      ? s.pending +
        " pending OAuth approval requests. Clear stale requests so Full Access can bind to one sign-in."
      : s.pending
        ? "1 pending OAuth approval request."
        : "No pending approvals. Start sign-in from ChatGPT, Claude, or Gemini.";
  const busy = operating || s.busy;
  by("pair").disabled = busy;
  by("start").disabled = busy || s.managed || s.phase !== "stopped";
  by("stop").disabled = busy || s.managed || s.phase === "stopped";
  by("forget").disabled = busy || s.managed;
  by("auto-start").checked = !!s.autoStart;
  by("auto-start").disabled = busy || s.managed || !s.paired;
  by("startup-error").hidden = !s.startupError;
  by("startup-error").textContent = s.startupError ?? "";
  const fullEligible = s.fullAccessPairing === true;
  by("access-full").disabled = !fullEligible;
  if (!fullEligible && by("access").value === "full-access") by("access").value = "read-only";
  by("create").disabled =
    busy || !s.pending || (by("access").value === "full-access" && !fullEligible);
  by("clear-pending").hidden = !s.pending;
  by("clear-pending").disabled = busy;
  by("copy").disabled = !s.mcpUrl;
  if (s.phase === "stopped") {
    by("code").value = "";
    by("approval").hidden = true;
  }
}
async function action(name, input) {
  if (operating) return;
  operating = true;
  by("message").textContent = "";
  if (state) render(state);
  try {
    const r = await window.relay.call(name, input);
    if (r.state) render(r.state);
    if (!r.ok) by("message").textContent = r.message ?? "Operation failed.";
    else if (r.approval) {
      by("approval").hidden = false;
      by("code").value = r.approval.code;
      by("expiry").textContent =
        "Expires: " + String(r.approval.expiresAt ?? "See SAH Connections");
    } else if (name === "copy-url") by("message").textContent = "MCP URL copied.";
  } catch {
    by("message").textContent = "Remote panel unavailable. Reopen from SAH.";
  } finally {
    operating = false;
    if (state) render(state);
  }
}
by("pair").onclick = () => {
  const code = by("enrollment").value.trim();
  by("enrollment").value = "";
  void action("pair", { host: by("host").value.trim(), code });
};
for (const [id, name] of [
  ["start", "start"],
  ["stop", "stop"],
  ["copy", "copy-url"],
  ["forget", "forget"],
])
  by(id).onclick = () => void action(name);
by("auto-start").onchange = () => void action("auto-start", { enabled: by("auto-start").checked });
by("access").onchange = () => {
  if (state) render(state);
};
by("create").onclick = () => void action("create-code", { access: by("access").value });
by("clear-pending").onclick = () => void action("clear-pending");
by("hide-code").onclick = () => {
  by("code").value = "";
  by("approval").hidden = true;
};
async function refresh() {
  if (!operating)
    try {
      const r = await window.relay.call("status");
      if (r.ok) render(r.state);
    } catch {}
}
void refresh();
setInterval(refresh, 1200);
