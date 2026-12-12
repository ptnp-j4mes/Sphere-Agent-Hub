/* Local sandboxed renderer. All data from skills, tools and repositories is
 * rendered as text, never HTML. The main process owns configuration writes. */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const tabs = {
    overview: ["Overview", "Local agent capabilities and current workspace."],
    runtime: ["Runtime & Access", "Select a workspace, grant a client, and review queued jobs."],
    autonomy: ["Agent & Plugins", "Configure optional local model and declarative workflows."],
    skills: [
      "Skills",
      "Discover installed skills, preview instructions, enable or disable them, and add trusted collections.",
    ],
    hooks: ["Hooks", "Configure local pre/post execution rules and inspect lifecycle behavior."],
    mcp: [
      "MCP Servers",
      "Manage native HTTP and STDIO connections, allowlists and enabled status.",
    ],
    context: [
      "Context & Code Intelligence",
      "Inspect workspace instructions, search code, and resolve TypeScript/JavaScript symbols.",
    ],
    tasks: ["Tasks", "Review persistent task plans, progress, and handoff records."],
    checkpoints: ["Checkpoints", "Inspect, create, and restore bounded source snapshots."],
    worktrees: ["Worktrees", "Inspect isolated Git worktrees registered by the runtime."],
    audit: ["Audit Log", "Review local hook decisions and session lifecycle events."],
    observability: [
      "Observability",
      "Inspect native MCP readiness, runtime, relay and journal metrics.",
    ],
  };
  let section = "runtime",
    overview = null,
    owner = null,
    generation = 0,
    writing = false;
  function E(tag, text, cls) {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = String(text);
    if (cls) e.className = cls;
    return e;
  }
  function append(parent, ...children) {
    for (const c of children) if (c) parent.append(c);
    return parent;
  }
  const card = (title, ...children) => append(E("section"), E("h2", title), ...children);
  const hint = (text) => E("p", text, "hint");
  const pre = (value) =>
    E("pre", typeof value === "string" ? value : JSON.stringify(value, null, 2), "manager-pre");
  const tag = (text, enabled = false) =>
    E("span", text, "manager-tag" + (enabled ? " enabled" : ""));
  const empty = (text) => E("div", text, "manager-empty");
  const actions = (...nodes) => append(E("div", undefined, "actions"), ...nodes);
  function button(label, fn, { primary = false, write = false } = {}) {
    const b = E("button", label, primary ? "" : "secondary");
    b.type = "button";
    if (write && (overview?.grantActive || overview?.active)) b.disabled = true;
    b.onclick = () => {
      Promise.resolve().then(fn).catch(showError);
    };
    return b;
  }
  function field(label, control) {
    return append(E("label", label), control);
  }
  function input(value = "", placeholder = "", type = "text") {
    const e = E("input");
    e.type = type;
    e.value = value;
    e.placeholder = placeholder;
    e.spellcheck = false;
    return e;
  }
  function area(value = "", placeholder = "", rows = 4) {
    const e = E("textarea");
    e.rows = rows;
    e.value = value;
    e.placeholder = placeholder;
    e.spellcheck = false;
    return e;
  }
  function select(values, value) {
    const s = E("select");
    for (const v of values) {
      const [id, name] = Array.isArray(v) ? v : [v, v];
      s.append(new Option(name, id));
    }
    if (value !== undefined) s.value = value;
    return s;
  }
  function check(label, value) {
    const control = E("input");
    control.type = "checkbox";
    control.checked = !!value;
    const node = append(E("label", undefined, "manager-check"), control, E("span", label));
    return { node, control };
  }
  function row(title, description, meta, buttons) {
    const info = append(
      E("div", undefined, "manager-info"),
      E("h3", title),
      description ? E("p", description, "hint") : null,
      ...(meta ?? []),
    );
    return append(E("div", undefined, "manager-row"), info, buttons);
  }
  const lines = (s) =>
    s
      .split(/[\r\n,]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  function jsonArray(value) {
    const v = JSON.parse(value || "[]");
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
      throw Error("Arguments must be a JSON array of strings.");
    return v;
  }
  function showError(e) {
    $("manager-message").textContent = e?.message ?? "Operation failed.";
  }
  async function api(operation, params = {}) {
    const r = await window.harness.call("manager", { operation, params });
    if (!r.ok) throw Error(r.message || "Operation refused.");
    return r.cancelled ? null : r.data;
  }
  async function mutate(operation, params) {
    if (writing) return;
    writing = true;
    $("manager-message").textContent = "";
    try {
      const result = await api(operation, params);
      if (result) {
        await load();
        $("manager-message").textContent =
          result.ok === false
            ? "Operation did not complete cleanly. Review the outcome before retrying: " +
              JSON.stringify(result)
            : "Saved locally.";
      }
    } finally {
      writing = false;
    }
  }
  function displayPolicy() {
    const notice = $("manager-policy");
    notice.replaceChildren();
    notice.hidden = !(overview?.grantActive || overview?.active);
    if (!notice.hidden)
      append(
        notice,
        E(
          "span",
          overview.active
            ? "A stage is running. Finish it before changing settings."
            : "Remote access is active. Revoke it in Runtime & Access before changing settings or restoring files.",
        ),
        button("Runtime & Access", () => navigate("runtime")),
      );
  }
  async function load() {
    if (section === "runtime") return;
    const g = ++generation,
      current = section;
    $("manager-message").textContent = "";
    $("manager-content").replaceChildren(empty("Loading local data..."));
    try {
      const snapshot = await api("overview");
      if (g !== generation) return;
      overview = snapshot;
      if (!overview.owners.includes(owner)) owner = overview.currentOwner;
      displayPolicy();
      let content;
      if (current === "overview") content = renderOverview();
      else if (current === "autonomy") {
        const [policy, registry] = await Promise.all([api("autonomy"), api("plugins")]);
        if (g !== generation) return;
        content = renderAutonomy(policy, registry);
      } else if (current === "observability") {
        const data = await api("observability");
        if (g !== generation) return;
        content = renderObservability(data);
      } else if (current === "skills") {
        const data = await api("skills");
        if (g !== generation) return;
        content = renderSkills(data);
      } else if (current === "hooks") {
        const data = await api("hooks");
        if (g !== generation) return;
        content = renderHooks(data);
      } else if (current === "mcp") {
        const data = await api("mcp");
        if (g !== generation) return;
        const bridge = await api("dc-bridge-status");
        if (g !== generation) return;
        content = append(E("div"), renderBridge(bridge), renderMcp(data));
      } else if (current === "context") content = renderContext();
      else content = await renderRecords(current, g);
      if (g === generation && content) $("manager-content").replaceChildren(content);
    } catch (e) {
      if (g === generation) {
        $("manager-content").replaceChildren(empty("Unable to load this section."));
        showError(e);
      }
    }
  }
  function navigate(next) {
    if (!Object.hasOwn(tabs, next)) return;
    section = next;
    generation++;
    for (const b of $("manager-nav").querySelectorAll("button")) {
      if (b.dataset.section === next) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    $("runtime-panel").hidden = next !== "runtime";
    $("manager-panel").hidden = next === "runtime";
    $("manager-title").textContent = tabs[next][0];
    $("manager-description").textContent = tabs[next][1];
    if (next !== "runtime") void load();
  }
  function renderObservability(data) {
    const fmt = (v) =>
      v == null ? "Not measured" : v < 1000 ? v + " ms" : (v / 1000).toFixed(1) + " s";
    const date = (v) => (v ? new Date(v).toLocaleString() : "Not observed");
    const rate = (v) => (v == null ? "No samples" : (100 * v).toFixed(1) + "%");
    const label = (v) => String(v).replaceAll("_", " ").replaceAll("-", " ");
    const c = data.journal.counts,
      calls = data.mcpCalls,
      metrics = data.journal.latency;
    const health = card(
      "Native MCP readiness",
      hint(
        "Snapshot " + date(data.at) + " · Refresh for current evidence. Not a live connector test.",
      ),
      row("Local execution", label(data.readiness.local), [
        tag(label(data.readiness.local), data.readiness.local === "ready"),
      ]),
      row("Remote execution", label(data.readiness.remote), [
        tag(label(data.readiness.remote), data.readiness.remote === "ready"),
      ]),
      data.readiness.blockers.length
        ? hint("Check: " + data.readiness.blockers.map(label).join(" · "))
        : null,
    );
    for (const check of data.backend.checks)
      append(
        health,
        row(
          check.label,
          "HTTP " +
            (check.status ?? "—") +
            " · expected " +
            check.expected +
            " · " +
            fmt(check.durationMs),
          [tag(check.passed ? "Passed" : "Check required", check.passed)],
        ),
      );
    const runtime = card(
      "Runtime and connection",
      row(
        "Scheduler",
        "Heartbeat " +
          fmt(data.runtime.heartbeatAgeMs) +
          " ago · last dispatch " +
          date(data.runtime.lastDispatchAt),
        [tag(label(data.runtime.state), data.runtime.healthy)],
      ),
      row(
        "OAuth grant",
        (data.oauth.accessMode ?? "No active grant") + " · expiry " + date(data.oauth.expiresAt),
        [tag(label(data.oauth.state), data.oauth.state === "granted")],
      ),
      row(
        "Native relay",
        "Pending " +
          (data.relay.pending ?? "—") +
          " · connected since " +
          date(data.relay.connectedSince),
        [tag(label(data.relay.state), data.relay.state === "connected")],
      ),
      row(
        "Attempts / successful / disconnects",
        [data.relay.connectionAttempts, data.relay.successfulConnections, data.relay.disconnects]
          .map((n) => n ?? "—")
          .join(" / ") + " since controller start",
      ),
      row(
        "Backend probe",
        (data.relay.lastProbePassed == null
          ? "Not observed"
          : data.relay.lastProbePassed
            ? "Passed"
            : "Failed") +
          " · " +
          date(data.relay.lastProbeAt),
      ),
    );
    const jobs = card(
      "Job journal",
      hint(
        "Scope: " + data.journal.scope + " · active journal only. Archives excluded from timing.",
      ),
    );
    if (c) {
      const grid = E("div", undefined, "manager-metrics");
      for (const [name, n] of [
        ["running", c.running],
        ["auto queue", c.queuedAutomatic],
        ["awaiting approval", c.awaitingApproval],
        ["stale grant", c.staleGrant],
        ["waiting remote", c.waitingRemote],
        ["post-hook pending", c.postPending],
        ["completed", c.completed],
        ["failed / blocked", c.failed + c.blocked],
        ["cancelled / rejected", c.cancelled + c.rejected],
        ["recovery required", c.recoveryRequired],
      ])
        append(
          grid,
          append(
            E("div", undefined, "manager-metric"),
            E("small", name),
            E("strong", n + " " + name),
          ),
        );
      append(
        jobs,
        grid,
        row(
          "Terminal completion rate",
          rate(data.journal.completionRate) + " · " + data.journal.terminal + " settled jobs",
        ),
        row("Queue / elapsed p95", fmt(metrics?.queue.p95Ms) + " / " + fmt(metrics?.elapsed.p95Ms)),
        row("Oldest auto queue", fmt(data.journal.oldestAutomaticQueueMs)),
      );
      if (data.journal.capacity)
        append(
          jobs,
          row(
            "Host journal capacity",
            data.journal.capacity.active +
              "/" +
              data.journal.capacity.activeLimit +
              " active · " +
              data.journal.capacity.archived +
              "/" +
              data.journal.capacity.archiveLimit +
              " archived",
          ),
        );
      for (const [reason, n] of Object.entries(data.journal.reasons ?? {}))
        append(jobs, row(label(reason), String(n)));
    } else append(jobs, empty("Journal unavailable."));
    const mcp = card(
      "MCP call metrics",
      hint(
        "Host aggregate · last 24 hours, up to " +
          (calls.limit ?? 2000) +
          " recorded tool calls. Response success is not job completion; unrecorded transport failures excluded.",
      ),
    );
    if (calls.available && calls.counts)
      append(
        mcp,
        row(
          "Response success",
          rate(calls.responseSuccessRate) +
            " · " +
            calls.counts.completed +
            " completed · " +
            calls.counts.failed +
            " failed · " +
            calls.counts.interrupted +
            " interrupted · " +
            calls.counts.running +
            " running",
        ),
        row("Call p50 / p95", fmt(calls.latency?.p50Ms) + " / " + fmt(calls.latency?.p95Ms)),
        calls.capped ? hint("Sample cap reached.") : null,
      );
    else append(mcp, empty("History metrics unavailable."));
    const recent = card(
      "Recent jobs",
      button("Review jobs", () => navigate("runtime")),
    );
    for (const job of data.journal.recent) {
      const item = row(
        label(job.operation ?? job.kind),
        job.id + " · " + date(job.updatedAt) + " · elapsed " + fmt(job.elapsedMs),
        [tag(label(job.phase), !job.reason), job.reason ? hint(label(job.reason)) : null],
      );
      if (job.progress.length) {
        const details = append(
          E("details"),
          E("summary", "Agent progress (" + job.progress.length + ")"),
        );
        for (const step of job.progress)
          append(
            details,
            hint(
              "Round " +
                step.round +
                (step.worker ? " · worker" : "") +
                " · " +
                label(step.operation) +
                " · " +
                (step.ok ? "Passed" : "Failed") +
                " · " +
                date(step.at),
            ),
          );
        append(item.firstChild, details);
      }
      append(recent, item);
    }
    if (!data.journal.recent.length) append(recent, empty("No jobs in this scope."));
    return append(E("div"), health, runtime, jobs, mcp, recent);
  }
  function renderOverview() {
    const wrapper = E("div");
    const metrics = E("div", undefined, "manager-metrics");
    for (const [label, value] of [
      ["Discovered skills", overview.counts.skills],
      ["MCP configurations", overview.counts.servers],
      ["Journal jobs", overview.counts.jobs],
    ]) {
      append(
        metrics,
        append(E("div", undefined, "manager-metric"), E("small", label), E("strong", value)),
      );
    }
    const workspace = card(
      "Current workspace",
      E("p", overview.root ?? "No workspace selected", "manager-wide"),
      tag(overview.provider ?? "Runtime not configured"),
      tag(
        overview.grantActive ? "Remote access active" : "Remote access not granted",
        overview.grantActive,
      ),
      button("Configure runtime", () => navigate("runtime"), { primary: true }),
    );
    const features = card("Agent capabilities");
    for (const key of [
      "autonomy",
      "skills",
      "hooks",
      "mcp",
      "context",
      "tasks",
      "checkpoints",
      "worktrees",
      "audit",
      "observability",
    ]) {
      append(
        features,
        row(
          tabs[key][0],
          tabs[key][1],
          [],
          button("Open", () => navigate(key)),
        ),
      );
    }
    append(
      wrapper,
      metrics,
      append(
        E("div", undefined, "manager-grid"),
        append(E("div"), workspace),
        append(E("div"), features),
      ),
    );
    return wrapper;
  }
  function renderSkills(data) {
    const left = card("Skill library"),
      right = card(
        "Skill preview",
        hint(
          "Select a skill to read its instructions. Scripts are never executed by this preview.",
        ),
      );
    const search = input("", "Search skills, description or source"),
      list = E("div");
    const count = E("p", "", "hint");
    function filter() {
      list.replaceChildren();
      const q = search.value.trim().toLowerCase();
      const rows = data.skills.filter((s) =>
        (s.name + " " + s.description + " " + s.source).toLowerCase().includes(q),
      );
      count.textContent = rows.length + " of " + data.skills.length + " discovered skills";
      if (!rows.length) append(list, empty("No matching skills."));
      for (const s of rows) {
        append(
          list,
          row(
            s.name,
            s.description || "No description",
            [tag(s.source), tag(s.scope), tag(s.enabled ? "Enabled" : "Disabled", s.enabled)],
            actions(
              button("Preview", async () => {
                const r = await api("skill-preview", { id: s.id, sha256: s.sha256 });
                if (!r) return;
                right.replaceChildren(
                  E("h2", s.name),
                  hint(s.source + " · " + s.scope),
                  pre(r.text),
                  hint("SHA256: " + r.sha256),
                );
              }),
              button(
                s.enabled ? "Disable" : "Enable",
                () =>
                  mutate("skill-toggle", {
                    revision: data.revision,
                    id: s.id,
                    preferenceKey: s.preferenceKey,
                    enabled: !s.enabled,
                  }),
                { write: true },
              ),
            ),
          ),
        );
      }
    }
    search.oninput = filter;
    append(left, search, count, list);
    filter();
    const roots = card(
      "Trusted skill collections",
      hint(
        "Default sources: .t3/skills, .agents/skills, .claude/skills and .codex/skills in the user home and selected workspace. External symbolic links require an explicitly approved collection.",
      ),
    );
    for (const r of data.roots)
      append(
        roots,
        row(
          r.id,
          r.path,
          [],
          button(
            "Remove",
            () => mutate("skill-root-remove", { revision: data.revision, id: r.id }),
            { write: true },
          ),
        ),
      );
    if (!data.roots.length) append(roots, empty("No additional collections."));
    append(
      roots,
      button("Add trusted folder", () => mutate("skill-root-add", { revision: data.revision }), {
        primary: true,
        write: true,
      }),
    );
    return append(
      E("div", undefined, "manager-grid"),
      append(E("div"), left),
      append(E("div"), roots, right),
    );
  }
  function renderAutonomy(policy, registry) {
    const enabled = check("Enable optional local read-only agent", policy.config.enabled);
    const provider = select(
      [
        ["ollama", "Ollama (loopback :11434)"],
        ["mlx", "MLX (loopback :8080)"],
      ],
      policy.config.provider,
    );
    const model = input(policy.config.model, "Installed model");
    const plugins = area(JSON.stringify(registry.plugins, null, 2), "JSON workflow plugins", 12);
    plugins.setAttribute("aria-label", "Local workflow plugins JSON");
    const save = button(
      "Save agent policy",
      () =>
        mutate("autonomy-save", {
          revision: policy.revision,
          config: {
            version: 1,
            enabled: enabled.control.checked,
            provider: provider.value,
            model: model.value.trim(),
          },
        }),
      { primary: true, write: true },
    );
    const savePlugins = button(
      "Save workflow plugins",
      () =>
        mutate("plugins-save", { revision: registry.revision, plugins: JSON.parse(plugins.value) }),
      { primary: true, write: true },
    );
    return append(
      E("div"),
      card(
        "Native agent loop",
        hint(
          "Optional trusted local model receives bounded workspace context on loopback. Explicit MCP workflows and workers require no model. Model actions are read-only; host-configured command hooks can still run locally.",
        ),
        enabled.node,
        field("Provider", provider),
        field("Model", model),
        save,
      ),
      card("Built-in modules", pre(registry.builtins)),
      card(
        "Declarative workflow plugins",
        hint("JSON manifests only; no executable code. Host-configured hooks still apply."),
        plugins,
        savePlugins,
      ),
    );
  }
  function renderHooks(data) {
    const config = structuredClone(data.config),
      draft = config.hooks;
    const list = card("Hook rules"),
      editor = card("Hook editor");
    const allow = check("Allow locally configured command hooks", config.enableCommands);
    append(
      list,
      hint(config.workspace ?? "Choose and save a workspace in Runtime & Access."),
      allow.node,
    );
    if (!data.matchesWorkspace)
      append(list, hint("Select the matching workspace before saving these hooks."));
    const rows = E("div"),
      toolbar = E("div", undefined, "manager-toolbar");
    append(list, rows, toolbar);
    let editing = null;
    function refreshRules() {
      rows.replaceChildren();
      if (!draft.length) append(rows, empty("No custom hooks. Add a rule to begin."));
      for (const [i, h] of draft.entries()) {
        append(
          rows,
          row(
            h.id,
            Object.entries(h.match ?? {})
              .map(([k, v]) => k + " = " + v)
              .join(" · ") || "All matching stages",
            [tag(h.event), tag(h.effect)],
            actions(
              button("Edit", () => form(i)),
              button("Remove", () => {
                draft.splice(i, 1);
                form(null);
                refreshRules();
              }),
            ),
          ),
        );
      }
    }
    function form(index) {
      editing = index;
      const h = index === null ? {} : draft[index];
      const id = input(h.id ?? "", "e.g. lint-after-edit"),
        event = select(
          ["PreToolUse", "PostToolUse", "SessionStart", "SessionEnd"],
          h.event ?? "PreToolUse",
        ),
        effect = select(["audit", "deny", "command"], h.effect ?? "audit");
      const kind = input(h.match?.kind ?? "", "Optional"),
        action = input(h.match?.action ?? "", "e.g. apply"),
        tool = input(h.match?.tool ?? "", "Optional tool name");
      const program = input(h.command?.program ?? "npm", "Executable"),
        args = area(JSON.stringify(h.command?.args ?? ["run", "lint"]), "JSON string array", 3),
        cwd = input(h.command?.cwd ?? ".", "Relative directory"),
        timeout = input(h.command?.timeoutMs ?? 30000, "Milliseconds", "number");
      const command = append(
        E("div", undefined, "manager-form"),
        field("Program", program),
        field("Arguments (JSON array)", args),
        append(
          E("div", undefined, "inline"),
          field("Working directory", cwd),
          field("Timeout (ms)", timeout),
        ),
      );
      const update = () => {
        command.hidden = effect.value !== "command";
      };
      effect.onchange = update;
      update();
      editor.replaceChildren(
        E("h2", index === null ? "Add hook" : "Edit hook"),
        field("Rule ID", id),
        append(
          E("div", undefined, "manager-form inline"),
          field("Event", event),
          field("Effect", effect),
        ),
        hint("Optional exact-match conditions; blank means any."),
        field("Job kind", kind),
        field("Stage / action", action),
        field("Tool", tool),
        command,
        actions(
          button(
            index === null ? "Add to draft" : "Update draft",
            () => {
              const match = Object.fromEntries(
                [
                  ["kind", kind.value.trim()],
                  ["action", action.value.trim()],
                  ["tool", tool.value.trim()],
                ].filter(([, v]) => v),
              );
              const next = { id: id.value.trim(), event: event.value, effect: effect.value, match };
              if (next.effect === "command")
                next.command = {
                  program: program.value.trim(),
                  args: jsonArray(args.value),
                  cwd: cwd.value.trim() || ".",
                  timeoutMs: Number(timeout.value),
                };
              if (!next.id) throw Error("Enter a rule ID.");
              if (editing === null) draft.push(next);
              else draft[editing] = next;
              form(null);
              refreshRules();
              $("manager-message").textContent = "Draft changed. Save changes to apply.";
            },
            { primary: true },
          ),
          button("Clear", () => form(null)),
        ),
      );
    }
    append(
      toolbar,
      button("Add hook", () => form(null)),
      button(
        "Save changes",
        () =>
          mutate("hooks-save", {
            revision: data.revision,
            hooks: draft,
            enableCommands: allow.control.checked,
          }),
        { primary: true, write: true },
      ),
    );
    toolbar.lastChild.disabled = toolbar.lastChild.disabled || !data.matchesWorkspace;
    form(null);
    refreshRules();
    return append(
      E("div", undefined, "manager-grid"),
      append(E("div"), list),
      append(
        E("div"),
        editor,
        card(
          "Policy",
          hint(
            "SessionStart and SessionEnd are audit-only. PreToolUse may deny or run an approved command. PostToolUse may validate after execution. A failed post-hook does not undo completed changes. Hooks are local configuration, not imported automatically from Claude or Codex.",
          ),
          button("View audit log", () => navigate("audit")),
        ),
      ),
    );
  }
  function renderBridge(data) {
    const section = card(
      "Access Gateway",
      row("SAH Native MCP", data.endpoint ?? "Local endpoint unavailable", [tag("Native")]),
      row(
        "Desktop Commander Bridge",
        "Use DC to call the existing SAH MCP server.",
        [
          tag(
            !data.enabled
              ? "Disabled"
              : !data.endpointMatches
                ? "Endpoint changed"
                : data.signedIn
                  ? "Credential saved"
                  : "Sign-in required",
            data.enabled && data.endpointMatches,
          ),
        ],
        actions(
          button(data.enabled ? "Reconfigure bridge" : "Enable bridge", () =>
            mutate("dc-bridge-enable", {}),
          ),
          button("Disable bridge", () => mutate("dc-bridge-disable", {})),
        ),
      ),
      hint(
        "One active Harness grant per workspace. Grant the separately approved bridge client in Runtime & Access. Revoke its OAuth session in Connections when disabling.",
      ),
    );
    if (data.enabled && data.endpointMatches)
      append(
        section,
        hint("Run locally to sign in, then use DC to run tool calls."),
        pre(data.command + " login"),
        pre(data.command + " tools list"),
        pre(data.command + " call t3_harness_list '{}'"),
      );
    return section;
  }
  function renderMcp(data) {
    const list = card("Native MCP servers"),
      editor = card("Server configuration");
    const rows = E("div");
    append(
      list,
      hint(
        "Configured does not mean connected. Discovery and tool calls are reviewed through the runtime journal.",
      ),
      rows,
    );
    for (const s of data.servers) {
      const { name, ...server } = s;
      append(
        rows,
        row(
          name,
          s.transport === "http" ? s.url : s.builtin ? "Bundled local server" : s.command,
          [
            tag(s.transport.toUpperCase()),
            tag(s.enabled ? "Enabled" : "Disabled", s.enabled),
            tag(s.allowTools.length + " allowed tools"),
          ],
          actions(
            button("Edit", () => form(s)),
            button(
              s.enabled ? "Disable" : "Enable",
              () =>
                mutate("mcp-save", {
                  revision: data.revision,
                  name,
                  previousName: name,
                  server: { ...server, enabled: !server.enabled },
                }),
              { write: true },
            ),
            button("Remove", () => mutate("mcp-remove", { revision: data.revision, name }), {
              write: true,
            }),
          ),
        ),
      );
    }
    if (!data.servers.length) append(rows, empty("No external MCP servers enabled or configured."));
    append(
      list,
      actions(
        button("Add server", () => form()),
        button("Restore default servers", () => mutate("mcp-reset", { revision: data.revision }), {
          write: true,
        }),
      ),
    );
    function form(s) {
      const name = input(s?.name ?? "", "e.g. my-mcp");
      name.disabled = !!s;
      const type = select(
        [
          ["http", "Streamable HTTP"],
          ["stdio", "STDIO executable"],
          ["builtin", "Bundled MCP"],
        ],
        s?.builtin ? "builtin" : (s?.transport ?? "http"),
      );
      const enabled = check("Enabled", s?.enabled ?? true),
        url = input(s?.url ?? "", "https://example.com/mcp"),
        bearer = input(s?.bearerEnv ?? "", "Environment variable name only");
      const program = input(s?.command ?? "", "Absolute executable path"),
        args = area(JSON.stringify(s?.args ?? []), "JSON string array", 3),
        env = area((s?.env ?? []).join("\n"), "One environment variable name per line", 2),
        session = select(["one-shot", "persistent"], s?.sessionMode ?? "one-shot");
      const builtin = select(
        ["sequential-thinking", "memory"],
        s?.builtin ?? "sequential-thinking",
      );
      const tools = area((s?.allowTools ?? []).join("\n"), "One exact tool name per line", 5);
      const http = append(
        E("div"),
        field("Endpoint URL", url),
        field("Bearer credential environment variable (optional)", bearer),
      );
      const stdio = append(
        E("div"),
        field("Executable", program),
        field("Arguments (JSON array)", args),
        field("Allowed environment variable names", env),
        field("Connection lifetime", session),
      );
      const bundled = field("Bundled server", builtin);
      function update() {
        http.hidden = type.value !== "http";
        stdio.hidden = type.value !== "stdio";
        bundled.hidden = type.value !== "builtin";
      }
      type.onchange = update;
      update();
      editor.replaceChildren(
        E("h2", s ? "Edit " + s.name : "Add MCP server"),
        field("Server name", name),
        field("Transport", type),
        enabled.node,
        http,
        stdio,
        bundled,
        field("Allowed tools", tools),
        hint(
          "Never enter API tokens or passwords in URL or arguments. Bearer credentials use an environment variable name. STDIO runs as the local OS user.",
        ),
        actions(
          button(
            "Save server",
            () => {
              const server = {
                transport: type.value === "builtin" ? "stdio" : type.value,
                enabled: enabled.control.checked,
                allowTools: lines(tools.value),
              };
              if (type.value === "http") {
                server.url = url.value.trim();
                if (bearer.value.trim()) server.bearerEnv = bearer.value.trim();
              } else if (type.value === "builtin") server.builtin = builtin.value;
              else
                Object.assign(server, {
                  command: program.value.trim(),
                  args: jsonArray(args.value),
                  env: lines(env.value),
                  sessionMode: session.value,
                });
              return mutate("mcp-save", {
                revision: data.revision,
                name: name.value.trim(),
                ...(s ? { previousName: s.name } : {}),
                server,
              });
            },
            { primary: true, write: true },
          ),
          button("Clear", () => form()),
        ),
      );
    }
    form();
    return append(
      E("div", undefined, "manager-grid"),
      append(E("div"), list),
      append(E("div"), editor),
    );
  }
  function renderContext() {
    if (!overview.root)
      return card(
        "No workspace",
        hint("Save a dedicated workspace in Runtime & Access first."),
        button("Configure runtime", () => navigate("runtime")),
      );
    const location = input(".", "Relative workspace path"),
      query = input("", "Literal text to search"),
      file = input("", "src/example.ts"),
      kind = select(["definition", "references", "diagnostics"], "definition"),
      line = input(1, "Line", "number"),
      column = input(1, "Column", "number");
    const result = card(
      "Result",
      hint("Read-only operations. Results are displayed locally and not shared with the model."),
    );
    const run = async (params) => {
      result.replaceChildren(E("h2", "Result"), empty("Collecting..."));
      try {
        result.replaceChildren(E("h2", "Result"), pre(await api("context", params)));
      } catch (e) {
        result.replaceChildren(E("h2", "Result"), hint(e.message));
      }
    };
    return append(
      E("div", undefined, "manager-grid"),
      append(
        E("div"),
        card(
          "Project context",
          field("Relative file or directory", location),
          button(
            "Collect instructions & index",
            () => run({ mode: "collect", path: location.value.trim() || "." }),
            { primary: true },
          ),
          field("Search text", query),
          button("Search workspace", () =>
            run({ mode: "search", path: location.value.trim() || ".", query: query.value.trim() }),
          ),
        ),
        card(
          "Code intelligence",
          field("TypeScript / JavaScript file", file),
          field("Operation", kind),
          append(
            E("div", undefined, "manager-form inline"),
            field("Line (1-based)", line),
            field("Column (1-based)", column),
          ),
          button("Inspect symbol", () =>
            run({
              mode: "code",
              file: file.value.trim(),
              kind: kind.value,
              line: Number(line.value),
              column: Number(column.value),
            }),
          ),
          hint("Bounded in-memory language service; syntax diagnostics only."),
        ),
      ),
      append(E("div"), result),
    );
  }
  async function renderRecords(current, g) {
    const wrapper = E("div");
    if (!overview.root || !owner)
      return card(
        "No scoped records",
        hint(
          "Select a workspace and grant an OAuth session. Records remain scoped to that workspace and owner.",
        ),
        button("Runtime & Access", () => navigate("runtime")),
      );
    const picker = select(
      overview.owners.map((o) => [
        o,
        o === overview.currentOwner
          ? "Current / recent session · " + o.slice(0, 8)
          : "Previous session · " + o.slice(0, 8),
      ]),
      owner,
    );
    picker.onchange = () => {
      owner = picker.value;
      void load();
    };
    append(wrapper, card("Record scope", hint(overview.root), field("OAuth session", picker)));
    const selectedOwner = owner,
      data = await api(current, { owner: selectedOwner });
    if (g !== generation) return null;
    const left = card(tabs[current][0]),
      right = card("Details", hint("Choose a record to inspect its details."));
    const scoped = { owner: selectedOwner };
    if (current === "tasks") {
      for (const t of data.tasks)
        append(
          left,
          row(
            t.title,
            t.done + " / " + t.total + " steps completed",
            [tag(t.status), tag("Revision " + t.revision)],
            button("Open", async () => {
              const r = await api("task-detail", { ...scoped, id: t.id });
              right.replaceChildren(E("h2", t.title), pre(r));
              if (!["completed", "cancelled"].includes(r.task.status))
                append(
                  right,
                  actions(
                    button(
                      "Pause task record",
                      () =>
                        mutate("task-update", {
                          ...scoped,
                          id: t.id,
                          expectedRevision: r.task.revision,
                          status: "paused",
                        }),
                      { write: true },
                    ),
                    button(
                      "Cancel task record",
                      () =>
                        mutate("task-update", {
                          ...scoped,
                          id: t.id,
                          expectedRevision: r.task.revision,
                          status: "cancelled",
                        }),
                      { write: true },
                    ),
                  ),
                  hint("Changes the task ledger only; does not stop external processes."),
                );
            }),
          ),
        );
      if (!data.tasks.length) append(left, empty("No tasks in this scope."));
    } else if (current === "checkpoints") {
      for (const c of data.checkpoints)
        append(
          left,
          row(
            c.label,
            c.createdAt,
            [tag(c.files.length + " files")],
            button("Review", async () => {
              const r = await api("checkpoint-preview", { ...scoped, id: c.id });
              right.replaceChildren(
                E("h2", c.label),
                hint(
                  "Compare saved and current hashes before restoring. A mode or hash mismatch blocks restore.",
                ),
                pre(r),
                button(
                  "Restore reviewed files",
                  () =>
                    mutate("checkpoint-restore", {
                      ...scoped,
                      id: c.id,
                      expectedHashes: Object.fromEntries(
                        r.files.map((f) => [f.file, f.currentSha256]),
                      ),
                    }),
                  { primary: true, write: true },
                ),
              );
            }),
          ),
        );
      if (!data.checkpoints.length) append(left, empty("No checkpoints in this scope."));
      const files = area("", "One relative file path per line (1–8)", 3),
        label = input("", "Checkpoint label");
      append(
        left,
        append(
          E("div", undefined, "manager-form"),
          E("h3", "Create checkpoint"),
          field("Source files", files),
          field("Label", label),
          button(
            "Create checkpoint",
            () =>
              mutate("checkpoint-create", {
                ...scoped,
                files: lines(files.value),
                label: label.value.trim() || "Manual checkpoint",
              }),
            { write: true },
          ),
        ),
      );
    } else if (current === "worktrees") {
      for (const w of data.worktrees)
        append(
          left,
          row(
            w.name,
            w.path,
            [tag("Detached HEAD")],
            button("Details", () => {
              right.replaceChildren(E("h2", w.name), pre(w));
            }),
          ),
        );
      if (!data.worktrees.length) append(left, empty("No registered worktrees."));
      append(
        right,
        hint(
          "Create isolated worktrees through the MCP tool or existing Git workflow; selecting a different workspace remains a local operation.",
        ),
      );
    } else {
      for (const e of data.events)
        append(
          left,
          row(
            e.hookId,
            e.at + " · " + e.tool,
            [tag(e.event), tag(e.passed ? "Passed" : "Blocked / failed", e.passed)],
            button("Details", () => {
              right.replaceChildren(E("h2", e.hookId), pre(e));
            }),
          ),
        );
      if (!data.events.length) append(left, empty("No hook audit events."));
    }
    append(
      wrapper,
      append(E("div", undefined, "manager-grid"), append(E("div"), left), append(E("div"), right)),
    );
    return wrapper;
  }
  for (const b of $("manager-nav").querySelectorAll("button"))
    b.onclick = () => navigate(b.dataset.section);
  $("manager-refresh").onclick = () => void load();
  window.harness.onSection?.(navigate);
  navigate("runtime");
})();
