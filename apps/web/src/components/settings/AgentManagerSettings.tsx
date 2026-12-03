import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  BookOpenIcon,
  WorkflowIcon,
  BlocksIcon,
  CodeXmlIcon,
  ListTodoIcon,
  HistoryIcon,
  GitBranchIcon,
  ShieldCheckIcon,
  LayoutDashboardIcon,
  RefreshCwIcon,
  CpuIcon,
  PlusIcon,
  SearchIcon,
  ActivityIcon,
  MessageSquareIcon,
} from "lucide-react";
import type { DesktopAgentManagerResponse } from "@t3tools/contracts";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Switch } from "../ui/switch";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { SettingsPageContainer, SettingsSection, SettingsRow } from "./settingsLayout";
import { APP_BASE_NAME } from "~/branding";

const TABS = [
  { id: "overview", label: "Overview", icon: LayoutDashboardIcon },
  { id: "runtime", label: "Runtime & Access", icon: CpuIcon },
  { id: "skills", label: "Skills", icon: BookOpenIcon },
  { id: "hooks", label: "Hooks", icon: WorkflowIcon },
  { id: "mcp", label: "MCP Servers", icon: BlocksIcon },
  { id: "conversations", label: "MCP History", icon: MessageSquareIcon },
  { id: "context", label: "Context", icon: CodeXmlIcon },
  { id: "tasks", label: "Tasks", icon: ListTodoIcon },
  { id: "checkpoints", label: "Checkpoints", icon: HistoryIcon },
  { id: "worktrees", label: "Worktrees", icon: GitBranchIcon },
  { id: "audit", label: "Audit Log", icon: ShieldCheckIcon },
  { id: "diagnostics", label: "Diagnostics", icon: ActivityIcon },
] as const;
import { type AgentTab } from "./agentManagerSettings.logic";
type Overview = {
  root: string | null;
  provider: string | null;
  grantActive: boolean;
  active: boolean;
  owners: string[];
  currentOwner: string | null;
  counts: { jobs: number; skills: number; servers: number };
};
type Skill = {
  id: string;
  name: string;
  description: string;
  source: string;
  scope: string;
  enabled: boolean;
  preferenceKey: string;
  sha256: string;
};
type Skills = { skills: Skill[]; roots: { id: string; path: string }[]; revision: string };
type Hook = {
  id: string;
  event: string;
  effect: string;
  match: Record<string, string>;
  command?: { program: string; args: string[]; cwd: string; timeoutMs: number };
};
type Hooks = {
  config: { workspace: string | null; enableCommands: boolean; hooks: Hook[] };
  revision: string;
  matchesWorkspace: boolean;
};
type Server = {
  name: string;
  transport: "http" | "stdio";
  enabled: boolean;
  url?: string;
  bearerEnv?: string;
  command?: string;
  args?: string[];
  env?: string[];
  builtin?: string;
  sessionMode?: string;
  allowTools: string[];
};
type Servers = { servers: Server[]; revision: string };
type Task = {
  id: string;
  title: string;
  status: string;
  revision: number;
  done: number;
  total: number;
};
type Checkpoint = {
  id: string;
  label: string;
  createdAt: string;
  files: { file: string; sha256: string; currentSha256?: string }[];
};
type RuntimeConfig = {
  root: string;
  provider: string;
  model: string;
  hasKey: boolean;
  remoteSession: string | null;
  accessMode: string;
};
type Job = {
  id: string;
  goal: string;
  file: string;
  kind: string;
  phase: string;
  owner?: string;
  mode?: string;
  automationId?: string;
  agentRequestHash?: string;
  externalRequestHash?: string;
  dcRequestHash?: string;
  originalHash?: string;
  planHash?: string;
  proposedHash?: string;
  agentResult?: unknown;
  agentResultShared?: boolean;
  externalResult?: unknown;
  externalResultShared?: boolean;
  dcResult?: unknown;
  dcResultShared?: boolean;
  commandResult?: unknown;
  sharedCommandResult?: boolean;
  summary?: string;
  sharedSummary?: boolean;
  postPending?: boolean;
  [key: string]: unknown;
};
type Runtime = {
  config: RuntimeConfig | null;
  active: string | null;
  jobs: Job[];
  scheduler?: {
    state: string;
    lastTickAt: string | null;
    lastSuccessAt: string | null;
    error: string | null;
    pendingCount: number;
    oldestQueuedAt: string | null;
    staleQueuedCount: number;
  };
};
type Client = { id: string; label: string; fullAccess: boolean; expiresAt: string };
type ContextProps = {
  overview: Overview;
  locked: boolean;
  busy: boolean;
  read: <T>(operation: string, params?: Record<string, unknown>) => Promise<T>;
  change: (operation: string, params: Record<string, unknown>) => Promise<boolean>;
  run: (action: string, input?: Record<string, unknown>) => Promise<DesktopAgentManagerResponse>;
  refresh: () => void;
  report: (error: unknown) => void;
  go: (tab: AgentTab) => void;
};
const lines = (v: string) =>
  v
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
const jsonStrings = (v: string): string[] => {
  const a: unknown = JSON.parse(v || "[]");
  if (!Array.isArray(a) || a.some((x) => typeof x !== "string"))
    throw Error("Enter a JSON array of strings.");
  return a;
};
const fmt = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
function Text({ children }: { children: ReactNode }) {
  return <p className="text-xs leading-relaxed text-muted-foreground">{children}</p>;
}
function Box({ children }: { children: ReactNode }) {
  return <div className="space-y-3 px-3 py-3 sm:px-4">{children}</div>;
}
function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-8 text-center text-sm text-muted-foreground">{children}</div>;
}
function Details({ value }: { value: unknown }) {
  return (
    <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/50 p-3 font-mono text-xs leading-relaxed">
      {fmt(value)}
    </pre>
  );
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1.5 text-sm font-medium">
      <span>{label}</span>
      {children}
    </label>
  );
}
function Choice({
  label,
  value,
  onChange,
  options,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly (string | readonly [string, string])[];
  disabled?: boolean;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      className="min-h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50 dark:bg-input/32"
    >
      {options.map((o) => {
        const [key, name] = typeof o === "string" ? [o, o] : o;
        return (
          <option key={key} value={key}>
            {name}
          </option>
        );
      })}
    </select>
  );
}
function Buttons({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}
function useData<T>(p: ContextProps, operation: string, params?: Record<string, unknown>) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const key = JSON.stringify(params ?? {});
  useEffect(() => {
    let live = true;
    setFailed(false);
    setData(null);
    if (params && "owner" in params && !params.owner) return;
    p.read<T>(operation, JSON.parse(key))
      .then((v) => {
        if (live) setData(v);
      })
      .catch((e) => {
        if (live) {
          setFailed(true);
          p.report(e);
        }
      });
    return () => {
      live = false;
    };
  }, [p.read, operation, key, p.report]);
  return { data, failed };
}
function OverviewPanel(p: ContextProps) {
  return (
    <>
      <SettingsSection title="Local agent runtime">
        <SettingsRow
          title="Workspace"
          description={
            <span className="break-all">{p.overview.root ?? "No workspace selected"}</span>
          }
          control={
            <Button size="sm" variant="outline" onClick={() => p.go("runtime")}>
              Configure
            </Button>
          }
        />
        <SettingsRow
          title="Access"
          description={p.overview.provider ?? "Runtime not configured"}
          control={
            <Badge variant={p.overview.grantActive ? "success" : "secondary"}>
              {p.overview.grantActive ? "Granted" : "Not granted"}
            </Badge>
          }
        />
        <Box>
          <div className="grid grid-cols-3 gap-3">
            {[
              ["Skills", p.overview.counts.skills],
              ["MCP servers", p.overview.counts.servers],
              ["Jobs", p.overview.counts.jobs],
            ].map(([label, n]) => (
              <div key={label} className="rounded-lg border border-border/60 p-3">
                <Text>{label}</Text>
                <div className="mt-1 text-2xl font-semibold tabular-nums">{n}</div>
              </div>
            ))}
          </div>
        </Box>
      </SettingsSection>
      <SettingsSection title="Agent capabilities">
        {TABS.slice(2).map((t) => (
          <SettingsRow
            key={t.id}
            title={
              <span className="flex items-center gap-2">
                <t.icon className="size-4 text-muted-foreground" />
                {t.label}
              </span>
            }
            control={
              <Button size="sm" variant="ghost" onClick={() => p.go(t.id)}>
                Open
              </Button>
            }
          />
        ))}
      </SettingsSection>
    </>
  );
}
type Diagnostics = {
  at: string;
  backend: {
    available: boolean;
    checks: { label: string; status: number | null; expected: number; passed: boolean }[];
  };
  relay: { paired: boolean; phase: string; autoStart?: boolean; pending?: number };
  oauth: {
    available: boolean;
    count: number | null;
    grantActive: boolean;
    grantLive: boolean | null;
  };
  workspaceConfigured: boolean;
  provider: string | null;
  counts: { queued: number; running: number; terminal: number; waiting: number };
  revision: string;
  servers: {
    name: string;
    transport: string;
    enabled: boolean;
    credentialMissing: boolean;
    allowedTools: number;
    probe: { state: string; tools: number; durationMs: number; at: string } | null;
  }[];
};
function DiagnosticsPanel(p: ContextProps) {
  const { data } = useData<Diagnostics>(p, "diagnostics");
  if (!data) return <Empty>Checking local MCP readiness…</Empty>;
  const probeName = (s: Diagnostics["servers"][number]) =>
    !s.enabled
      ? "Disabled"
      : s.credentialMissing
        ? "Credential missing"
        : s.probe?.state === "reachable"
          ? "Reachable"
          : s.probe?.state === "no-allowed-tools"
            ? "No allowed tools"
            : s.probe?.state === "unavailable"
              ? "Unavailable"
              : s.probe?.state === "credential-missing"
                ? "Credential missing"
                : "Not tested";
  return (
    <>
      <SettingsSection
        title="Local MCP endpoint"
        headerAction={
          <Badge variant={data.backend.available ? "success" : "warning"}>
            {data.backend.available ? "Online" : "Unavailable"}
          </Badge>
        }
      >
        {data.backend.checks.map((c) => (
          <SettingsRow
            key={c.label}
            title={c.label}
            description={
              c.status === null ? "No response" : "HTTP " + c.status + " · Expected " + c.expected
            }
            control={
              <Badge variant={c.passed ? "success" : "warning"}>
                {c.passed ? "Passed" : "Check required"}
              </Badge>
            }
          />
        ))}
        <Box>
          <Text>
            Checked {new Date(data.at).toLocaleString()}. An unauthenticated MCP request must return
            HTTP 401.
          </Text>
        </Box>
      </SettingsSection>
      <SettingsSection title="Relay and access">
        <SettingsRow
          title="Dev Relay"
          description={
            data.relay.paired ? "Device enrolled · " + data.relay.phase : "No device enrolled"
          }
          control={
            <Badge variant={data.relay.phase === "connected" ? "success" : "secondary"}>
              {data.relay.phase === "connected" ? "Connected" : "Not connected"}
            </Badge>
          }
        />
        <SettingsRow
          title="OAuth clients"
          description={
            data.oauth.available
              ? (data.oauth.count ?? 0) + " active MCP sessions"
              : "Session list unavailable"
          }
          control={
            <Badge variant={data.oauth.grantLive ? "success" : "secondary"}>
              {data.oauth.grantLive
                ? "Granted"
                : data.oauth.grantActive
                  ? "Grant not verified"
                  : "Not granted"}
            </Badge>
          }
        />
        <SettingsRow
          title="Workspace"
          description={data.provider ?? "Runtime not configured"}
          control={
            <Button variant="outline" size="sm" onClick={() => p.go("runtime")}>
              {data.workspaceConfigured ? "Manage" : "Configure"}
            </Button>
          }
        />
        <Box>
          <Text>
            Journal: {data.counts.queued} queued · {data.counts.running} running ·{" "}
            {data.counts.waiting} waiting · {data.counts.terminal} terminal
          </Text>
        </Box>
      </SettingsSection>
      <SettingsSection title="External MCP health">
        <Box>
          <Text>
            Connection tests are local, explicit tools/list probes. They do not call external tools
            or automatically send project data. Results describe the last probe, not a continuously
            monitored connection.
          </Text>
        </Box>
        {data.servers.map((s) => (
          <SettingsRow
            key={s.name}
            title={
              <span className="flex flex-wrap gap-2">
                {s.name}
                <Badge variant="outline">{s.transport.toUpperCase()}</Badge>
              </span>
            }
            description={
              s.probe
                ? s.probe.tools +
                  " discovered tools · " +
                  s.probe.durationMs +
                  " ms · " +
                  new Date(s.probe.at).toLocaleString()
                : s.allowedTools + " allowlisted tools"
            }
            status={
              <Badge
                variant={
                  s.enabled && s.probe?.state === "reachable" && !s.credentialMissing
                    ? "success"
                    : "secondary"
                }
              >
                {probeName(s)}
              </Badge>
            }
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={p.locked || !s.enabled || s.credentialMissing}
                onClick={() =>
                  void p.change("mcp-probe", { name: s.name, revision: data.revision })
                }
              >
                Test connection
              </Button>
            }
          />
        ))}
        {!data.servers.length && <Empty>No configured servers.</Empty>}
      </SettingsSection>
    </>
  );
}
function SkillsPanel(p: ContextProps) {
  const { data } = useData<Skills>(p, "skills");
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<{ name: string; text: string } | null>(null);
  if (!data) return <Empty>Loading skill library…</Empty>;
  const rows = data.skills.filter((s) =>
    (s.name + " " + s.description + " " + s.source).toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <SettingsSection
        title="Skill library"
        headerAction={
          <Badge variant="secondary">
            {rows.length} / {data.skills.length}
          </Badge>
        }
      >
        <Box>
          <Input
            nativeInput
            aria-label="Search skills"
            type="search"
            placeholder="Search skills, descriptions, or sources"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Text>
            Skills are loaded on demand. Disabling a skill excludes it from MCP discovery and
            loading.
          </Text>
        </Box>
        {rows.map((s) => (
          <SettingsRow
            key={s.id}
            title={
              <span className="flex flex-wrap items-center gap-2">
                {s.name}
                <Badge variant="secondary">{s.source}</Badge>
                <Badge variant="outline">{s.scope}</Badge>
              </span>
            }
            description={s.description}
            control={
              <Buttons>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void p
                      .read<{ text: string }>("skill-preview", { id: s.id, sha256: s.sha256 })
                      .then((v) => setPreview({ name: s.name, text: v.text }))
                      .catch(p.report)
                  }
                >
                  Preview
                </Button>
                <Switch
                  aria-label={"Enable " + s.name}
                  checked={s.enabled}
                  disabled={p.locked}
                  onCheckedChange={(enabled) =>
                    void p.change("skill-toggle", {
                      revision: data.revision,
                      id: s.id,
                      preferenceKey: s.preferenceKey,
                      enabled,
                    })
                  }
                />
              </Buttons>
            }
          />
        ))}
        {!rows.length && <Empty>No matching skills.</Empty>}
      </SettingsSection>
      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        {preview && (
          <DialogPopup className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>{preview.name}</DialogTitle>
              <DialogDescription>SKILL.md · Local preview</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <Details value={preview.text} />
            </DialogPanel>
          </DialogPopup>
        )}
      </Dialog>
      <SettingsSection
        title="Trusted collections"
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={p.locked}
            onClick={() => void p.change("skill-root-add", { revision: data.revision })}
          >
            <PlusIcon />
            Add folder
          </Button>
        }
      >
        <Box>
          <Text>
            Built-in locations: .t3/skills, .agents/skills, .claude/skills and .codex/skills.
            Additional folders require local approval.
          </Text>
        </Box>
        {data.roots.map((r) => (
          <SettingsRow
            key={r.id}
            title={r.id}
            description={<span className="break-all">{r.path}</span>}
            control={
              <Button
                variant="ghost-destructive"
                size="sm"
                disabled={p.locked}
                onClick={() =>
                  void p.change("skill-root-remove", { revision: data.revision, id: r.id })
                }
              >
                Remove
              </Button>
            }
          />
        ))}
      </SettingsSection>
    </>
  );
}
const newHook = (): Hook => ({ id: "", event: "PreToolUse", effect: "audit", match: {} });
function HooksPanel(p: ContextProps) {
  const { data } = useData<Hooks>(p, "hooks");
  const [draft, setDraft] = useState<Hook[] | null>(null);
  const [allow, setAllow] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [form, setForm] = useState<Hook>(newHook);
  const [args, setArgs] = useState("[]");
  useEffect(() => {
    if (data) {
      setDraft(structuredClone(data.config.hooks));
      setAllow(data.config.enableCommands);
      setEditing(null);
      setForm(newHook());
    }
  }, [data]);
  if (!data || !draft) return <Empty>Loading hooks…</Empty>;
  const edit = (i: number | null, scroll = true) => {
    if (scroll)
      requestAnimationFrame(() =>
        document
          .getElementById("agent-hook-editor")
          ?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
      );
    const h = i === null ? newHook() : structuredClone(draft[i]!);
    setEditing(i);
    setForm(h);
    setArgs(JSON.stringify(h.command?.args ?? ["run", "lint"]));
  };
  const update = (patch: Partial<Hook>) => setForm((h) => ({ ...h, ...patch }));
  const command = form.command ?? { program: "npm", args: [], cwd: ".", timeoutMs: 30000 };
  const saveDraft = () => {
    try {
      if (!form.id.trim()) throw Error("Enter a rule ID.");
      const h = {
        ...form,
        id: form.id.trim(),
        match: Object.fromEntries(Object.entries(form.match).filter(([, v]) => v.trim())),
      };
      if (h.effect === "command") h.command = { ...command, args: jsonStrings(args) };
      else delete h.command;
      setDraft((d) =>
        editing === null ? [...(d ?? []), h] : (d ?? []).map((x, i) => (i === editing ? h : x)),
      );
      edit(null);
    } catch (e) {
      p.report(e);
    }
  };
  return (
    <>
      <SettingsSection title="Hook policy">
        <SettingsRow
          title="Workspace"
          description={
            <span className="break-all">
              {data.config.workspace ?? "Choose a workspace in Runtime & Access"}
            </span>
          }
        />
        <SettingsRow
          title="Allow command hooks"
          description="Fixed local commands run with your OS permissions. Session hooks are audit-only."
          control={
            <Switch
              checked={allow}
              aria-label="Allow command hooks"
              disabled={p.locked || !data.matchesWorkspace}
              onCheckedChange={setAllow}
            />
          }
        />
        {!data.matchesWorkspace && (
          <Box>
            <Text>Select the matching workspace before saving hooks.</Text>
          </Box>
        )}
      </SettingsSection>
      <SettingsSection
        title="Rules"
        headerAction={
          <Button size="sm" variant="outline" onClick={() => edit(null)}>
            <PlusIcon />
            Add rule
          </Button>
        }
      >
        {draft.map((h, i) => (
          <SettingsRow
            key={i}
            title={
              <span className="flex flex-wrap gap-2">
                {h.id}
                <Badge variant="outline">{h.event}</Badge>
                <Badge variant={h.effect === "deny" ? "warning" : "secondary"}>{h.effect}</Badge>
              </span>
            }
            description={
              Object.entries(h.match)
                .map(([k, v]) => k + " = " + v)
                .join(" · ") || "All matching stages"
            }
            control={
              <Buttons>
                <Button size="sm" variant="outline" onClick={() => edit(i)}>
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  onClick={() => {
                    setDraft((d) => d!.filter((_, n) => i !== n));
                    edit(null);
                  }}
                >
                  Remove
                </Button>
              </Buttons>
            }
          />
        ))}
        {!draft.length && <Empty>No custom rules.</Empty>}
        <Box>
          <Buttons>
            <Button
              size="sm"
              disabled={p.locked || !data.matchesWorkspace}
              onClick={() =>
                void p.change("hooks-save", {
                  revision: data.revision,
                  hooks: draft,
                  enableCommands: allow,
                })
              }
            >
              Save rules
            </Button>
            <Text>Changes take effect after local confirmation.</Text>
          </Buttons>
        </Box>
      </SettingsSection>
      <SettingsSection id="agent-hook-editor" title={editing === null ? "Add hook" : "Edit hook"}>
        <Box>
          <Field label="Rule ID">
            <Input
              nativeInput
              value={form.id}
              onChange={(e) => update({ id: e.target.value })}
              placeholder="post-edit-lint"
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Event">
              <Choice
                label="Event"
                value={form.event}
                onChange={(event) => update({ event })}
                options={["PreToolUse", "PostToolUse", "SessionStart", "SessionEnd"]}
              />
            </Field>
            <Field label="Effect">
              <Choice
                label="Effect"
                value={form.effect}
                onChange={(effect) => update({ effect })}
                options={["audit", "deny", "command"]}
              />
            </Field>
          </div>
          <Text>Optional exact-match conditions. Leave blank to match every stage.</Text>
          <div className="grid gap-3 sm:grid-cols-3">
            {["kind", "action", "tool"].map((k) => (
              <Field key={k} label={k}>
                <Input
                  nativeInput
                  value={form.match[k] ?? ""}
                  onChange={(e) => update({ match: { ...form.match, [k]: e.target.value } })}
                />
              </Field>
            ))}
          </div>
          {form.effect === "command" && (
            <>
              <Field label="Program">
                <Input
                  nativeInput
                  value={command.program}
                  onChange={(e) => update({ command: { ...command, program: e.target.value } })}
                />
              </Field>
              <Field label="Arguments (JSON array)">
                <Textarea value={args} onChange={(e) => setArgs(e.target.value)} />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Working directory">
                  <Input
                    nativeInput
                    value={command.cwd}
                    onChange={(e) => update({ command: { ...command, cwd: e.target.value } })}
                  />
                </Field>
                <Field label="Timeout (ms)">
                  <Input
                    nativeInput
                    type="number"
                    value={command.timeoutMs}
                    onChange={(e) =>
                      update({ command: { ...command, timeoutMs: Number(e.target.value) } })
                    }
                  />
                </Field>
              </div>
            </>
          )}
          <Buttons>
            <Button size="sm" onClick={saveDraft}>
              {editing === null ? "Add to draft" : "Update draft"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => edit(null)}>
              Clear
            </Button>
          </Buttons>
        </Box>
      </SettingsSection>
    </>
  );
}
const newServer = (): Server => ({
  name: "",
  transport: "http",
  enabled: true,
  url: "",
  allowTools: [],
});
function McpPanel(p: ContextProps) {
  const { data } = useData<Servers>(p, "mcp");
  const [form, setForm] = useState<Server>(newServer);
  const [editName, setEditName] = useState<string | null>(null);
  const [args, setArgs] = useState("[]");
  const [tools, setTools] = useState("");
  const [env, setEnv] = useState("");
  const [kind, setKind] = useState("http");
  if (!data) return <Empty>Loading MCP servers…</Empty>;
  const edit = (s?: Server) => {
    requestAnimationFrame(() =>
      document
        .getElementById("agent-mcp-editor")
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    );
    setForm(s ? { ...s } : newServer());
    setEditName(s?.name ?? null);
    setArgs(JSON.stringify(s?.args ?? []));
    setTools((s?.allowTools ?? []).join("\n"));
    setEnv((s?.env ?? []).join("\n"));
    setKind(s?.builtin ? "builtin" : (s?.transport ?? "http"));
  };
  const update = (v: Partial<Server>) => setForm((s) => ({ ...s, ...v }));
  const save = async () => {
    try {
      const server: Record<string, unknown> = {
        transport: kind === "builtin" ? "stdio" : kind,
        enabled: form.enabled,
        allowTools: lines(tools),
      };
      if (kind === "http") {
        server.url = form.url?.trim();
        if (form.bearerEnv?.trim()) server.bearerEnv = form.bearerEnv.trim();
      } else if (kind === "builtin") server.builtin = form.builtin ?? "memory";
      else
        Object.assign(server, {
          command: form.command?.trim(),
          args: jsonStrings(args),
          env: lines(env),
          sessionMode: form.sessionMode ?? "one-shot",
        });
      if (
        await p.change("mcp-save", {
          revision: data.revision,
          name: form.name.trim(),
          ...(editName ? { previousName: editName } : {}),
          server,
        })
      )
        edit();
    } catch (e) {
      p.report(e);
    }
  };
  return (
    <>
      <SettingsSection
        title="Native MCP servers"
        headerAction={
          <Button size="sm" variant="outline" onClick={() => edit()}>
            <PlusIcon />
            Add server
          </Button>
        }
      >
        <Box>
          <Text>
            Configured servers are not necessarily connected. Tools run through the Harness
            permission and approval policy.
          </Text>
        </Box>
        {data.servers.map((s) => (
          <SettingsRow
            key={s.name}
            title={
              <span className="flex flex-wrap items-center gap-2">
                {s.name}
                <Badge variant="outline">{s.transport.toUpperCase()}</Badge>
                <Badge variant={s.enabled ? "success" : "secondary"}>
                  {s.enabled ? "Enabled" : "Disabled"}
                </Badge>
              </span>
            }
            description={
              <span className="break-all">
                {s.url ?? s.command ?? "Bundled local server"} · {s.allowTools.length} tools
              </span>
            }
            control={
              <Buttons>
                <Button size="sm" variant="outline" onClick={() => edit(s)}>
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={p.locked}
                  onClick={() =>
                    void p.change("mcp-remove", { revision: data.revision, name: s.name })
                  }
                >
                  Remove
                </Button>
                <Switch
                  aria-label={"Enable " + s.name}
                  checked={s.enabled}
                  disabled={p.locked}
                  onCheckedChange={(enabled) => {
                    const { name, ...server } = s;
                    void p.change("mcp-save", {
                      revision: data.revision,
                      name,
                      previousName: name,
                      server: { ...server, enabled },
                    });
                  }}
                />
              </Buttons>
            }
          />
        ))}
        {!data.servers.length && <Empty>No configured servers.</Empty>}
        <Box>
          <Button
            size="sm"
            variant="outline"
            disabled={p.locked}
            onClick={() => void p.change("mcp-reset", { revision: data.revision })}
          >
            Restore bundled defaults
          </Button>
        </Box>
      </SettingsSection>
      <SettingsSection
        id="agent-mcp-editor"
        title={editName ? "Edit " + editName : "Add MCP server"}
      >
        <Box>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Server name">
              <Input
                nativeInput
                value={form.name}
                disabled={editName !== null}
                onChange={(e) => update({ name: e.target.value })}
              />
            </Field>
            <Field label="Transport">
              <Choice
                label="Transport"
                value={kind}
                onChange={setKind}
                options={[
                  ["http", "Streamable HTTP"],
                  ["stdio", "STDIO executable"],
                  ["builtin", "Bundled MCP"],
                ]}
              />
            </Field>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm">Enabled</span>
            <Switch
              aria-label="Server enabled"
              checked={form.enabled}
              onCheckedChange={(enabled) => update({ enabled })}
            />
          </div>
          {kind === "http" ? (
            <>
              <Field label="Endpoint URL">
                <Input
                  nativeInput
                  value={form.url ?? ""}
                  onChange={(e) => update({ url: e.target.value })}
                  placeholder="https://example.com/mcp"
                />
              </Field>
              <Field label="Bearer environment variable">
                <Input
                  nativeInput
                  value={form.bearerEnv ?? ""}
                  onChange={(e) => update({ bearerEnv: e.target.value })}
                  placeholder="Optional variable name only"
                />
              </Field>
            </>
          ) : kind === "builtin" ? (
            <Field label="Bundled server">
              <Choice
                label="Bundled server"
                value={form.builtin ?? "memory"}
                onChange={(builtin) => update({ builtin })}
                options={["memory", "sequential-thinking"]}
              />
            </Field>
          ) : (
            <>
              <Field label="Absolute executable">
                <Input
                  nativeInput
                  value={form.command ?? ""}
                  onChange={(e) => update({ command: e.target.value })}
                />
              </Field>
              <Field label="Arguments (JSON array)">
                <Textarea value={args} onChange={(e) => setArgs(e.target.value)} />
              </Field>
              <Field label="Allowed environment variables">
                <Textarea value={env} onChange={(e) => setEnv(e.target.value)} />
              </Field>
              <Field label="Connection lifetime">
                <Choice
                  label="Connection lifetime"
                  value={form.sessionMode ?? "one-shot"}
                  onChange={(sessionMode) => update({ sessionMode })}
                  options={["one-shot", "persistent"]}
                />
              </Field>
            </>
          )}
          <Field label="Tool allowlist">
            <Textarea
              value={tools}
              onChange={(e) => setTools(e.target.value)}
              placeholder="One exact tool name per line"
            />
          </Field>
          <Text>
            Do not enter secrets in URLs or arguments. STDIO executes with local OS permissions.
          </Text>
          <Buttons>
            <Button size="sm" disabled={p.locked} onClick={() => void save()}>
              Save server
            </Button>
            <Button size="sm" variant="ghost" onClick={() => edit()}>
              Clear
            </Button>
          </Buttons>
        </Box>
      </SettingsSection>
    </>
  );
}
type HistoryRow = {
  id: string;
  source: "chatgpt" | "dc-bridge" | "mcp";
  created: number;
  updated: number;
  archived: number;
  title: string | null;
  eventCount: number;
};
type HistoryEvent = {
  seq: number;
  kind: "tool" | "note" | "user" | "assistant";
  tool: string | null;
  status: "running" | "completed" | "failed" | "interrupted";
  text: string | null;
  created: number;
  finished: number | null;
};
type HistoryPage = {
  conversation: Omit<HistoryRow, "eventCount">;
  events: HistoryEvent[];
  nextBefore: number | null;
};
function useHistoryData<T>(
  p: ContextProps,
  operation: string,
  params: Record<string, unknown>,
  enabled: boolean,
  liveRefresh: boolean,
) {
  const [result, setResult] = useState<{ key: string; data?: T; failed: boolean }>();
  const key = JSON.stringify(params);
  const { read, report } = p;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await read<T>(operation, JSON.parse(key));
        if (active) {
          setResult({ key, data: value, failed: false });
        }
      } catch (error) {
        if (active) {
          setResult({ key, failed: true });
          report(error);
        }
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = liveRefresh ? window.setInterval(() => void load(), 5000) : undefined;
    return () => {
      active = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [read, report, operation, key, enabled, liveRefresh]);
  return enabled && result?.key === key ? result : { data: undefined, failed: false };
}
const historySourceLabel = (source: HistoryRow["source"]) =>
  source === "chatgpt" ? "ChatGPT" : source === "dc-bridge" ? "DC Bridge" : "MCP client";
function ConversationPanel(p: ContextProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [before, setBefore] = useState<number | undefined>();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [destination, setDestination] = useState("");
  const [noteSeq, setNoteSeq] = useState("");
  const [mutating, setMutating] = useState(false);
  const list = useHistoryData<HistoryRow[]>(
    p,
    "conversation-list",
    { query: filter, includeArchived },
    true,
    autoRefresh,
  );
  const page = useHistoryData<HistoryPage | null>(
    p,
    "conversation-get",
    { id: selected, before },
    selected !== null,
    autoRefresh && before === undefined,
  );
  const destinations = useHistoryData<HistoryRow[]>(
    p,
    "conversation-list",
    { includeArchived: true },
    selected !== null,
    false,
  );
  const selectedPage = page.data?.conversation.id === selected ? page.data : undefined;
  const localAction = async (operation: string, params: Record<string, unknown>, clear = false) => {
    if (mutating) return;
    setMutating(true);
    try {
      const response = await p.run("manager", { operation, params });
      if (!response.cancelled) {
        if (clear) {
          setSelected(null);
          setBefore(undefined);
        }
        setNoteSeq("");
        setDestination("");
        p.refresh();
      }
    } catch (error) {
      p.report(error);
    } finally {
      setMutating(false);
    }
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      p.report(error);
    }
  };
  return (
    <SettingsSection title="MCP conversations">
      <Text>
        Local activity from external MCP clients. Tool names, outcomes and explicitly saved notes
        are recorded. Raw tool arguments and results are not saved. OAuth histories stay isolated
        unless a local note handoff is approved.
      </Text>
      <div className="flex flex-wrap items-center gap-2 py-2">
        <Input
          aria-label="Search conversations"
          placeholder="Search notes or tool names"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") setFilter(query.trim());
          }}
        />
        <Button size="sm" variant="outline" onClick={() => setFilter(query.trim())}>
          Search
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setFilter("");
            setQuery("");
          }}
        >
          Clear
        </Button>
        <label className="flex items-center gap-2 text-xs">
          <Switch checked={includeArchived} onCheckedChange={setIncludeArchived} />
          Archived
        </label>
        <label className="flex items-center gap-2 text-xs">
          <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} />
          Live refresh (5s)
        </label>
      </div>
      {list.data === undefined ? (
        <Empty>{list.failed ? "History unavailable. Refresh to retry." : "Loading history…"}</Empty>
      ) : (
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <div className="flex max-h-[32rem] flex-col gap-1 overflow-auto">
            {list.data.length === 0 && <Empty>No conversations yet.</Empty>}
            {list.data.map((row) => (
              <button
                type="button"
                key={row.id}
                aria-pressed={selected === row.id}
                className="rounded-lg border border-border/60 p-3 text-left text-xs hover:bg-muted aria-pressed:bg-muted"
                onClick={() => {
                  setSelected(row.id);
                  setBefore(undefined);
                  setDestination("");
                  setNoteSeq("");
                }}
              >
                <div className="truncate font-medium">{row.title ?? "MCP conversation"}</div>
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                  <span>{historySourceLabel(row.source)}</span>
                  <Badge variant="secondary">{row.eventCount} events</Badge>
                </div>
                <div className="mt-1 font-mono text-muted-foreground">
                  {row.id.slice(0, 12)}
                  {row.archived ? " · Archived" : ""}
                </div>
                <div className="text-muted-foreground">
                  {new Date(row.updated).toLocaleString()}
                </div>
              </button>
            ))}
          </div>
          <div className="min-w-0 space-y-3 rounded-lg border border-border/60 p-3">
            {!selected ? (
              <Empty>Select a conversation to view its timeline.</Empty>
            ) : !selectedPage ? (
              <Empty>
                {page.failed
                  ? "Unable to read conversation."
                  : page.data === null
                    ? "Conversation not found."
                    : "Loading conversation…"}
              </Empty>
            ) : (
              <>
                <div className="flex flex-col gap-1">
                  <span className="break-words font-medium">
                    {selectedPage.conversation.title ?? "MCP conversation"}
                  </span>
                  <span className="break-all font-mono text-xs text-muted-foreground">
                    {selectedPage.conversation.id}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copy(selectedPage.conversation.id)}
                  >
                    Copy ID
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={mutating}
                    onClick={() =>
                      void localAction(
                        "conversation-archive",
                        { id: selected, archived: !selectedPage.conversation.archived },
                        true,
                      )
                    }
                  >
                    {selectedPage.conversation.archived ? "Unarchive" : "Archive"}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void copy(JSON.stringify(selectedPage, null, 2))}
                  >
                    Copy page JSON
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={mutating}
                    onClick={() => void localAction("conversation-delete", { id: selected }, true)}
                  >
                    Delete history
                  </Button>
                </div>
                <div className="max-h-[28rem] space-y-2 overflow-auto">
                  {selectedPage.events.map((event) => (
                    <div key={event.seq} className="rounded-md bg-muted/40 p-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">
                          {event.tool ??
                            (event.kind === "note" ? "Note" : event.kind + " (supplied)")}
                        </span>
                        <Badge variant="secondary">{event.status}</Badge>
                        <span className="text-muted-foreground">
                          {new Date(event.created).toLocaleString()}
                        </span>
                      </div>
                      {event.text !== null && (
                        <p className="mt-2 whitespace-pre-wrap break-words">{event.text}</p>
                      )}
                    </div>
                  ))}
                </div>
                <Buttons>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={selectedPage.nextBefore === null}
                    onClick={() => {
                      setBefore(selectedPage.nextBefore ?? undefined);
                      setNoteSeq("");
                    }}
                  >
                    Older events
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={before === undefined}
                    onClick={() => {
                      setBefore(undefined);
                      setNoteSeq("");
                    }}
                  >
                    Latest events
                  </Button>
                </Buttons>
                <div className="space-y-2 border-t border-border/60 pt-3">
                  <Text>
                    Handoff one saved note to another conversation (local approval required).
                  </Text>
                  <Choice
                    label="Source note"
                    value={noteSeq}
                    onChange={setNoteSeq}
                    options={[
                      ["", "Select a note"],
                      ...selectedPage.events.flatMap((event) =>
                        event.text === null
                          ? []
                          : [[String(event.seq), event.text.slice(0, 80)] as const],
                      ),
                    ]}
                  />
                  <Choice
                    label="Destination conversation"
                    value={destination}
                    onChange={setDestination}
                    options={[
                      ["", "Select destination"],
                      ...(destinations.data ?? [])
                        .filter((row) => row.id !== selected)
                        .map(
                          (row) =>
                            [
                              row.id,
                              historySourceLabel(row.source) +
                                " · " +
                                row.id.slice(0, 12) +
                                " · " +
                                (row.title ?? "Conversation"),
                            ] as const,
                        ),
                    ]}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!noteSeq || !destination || mutating}
                    onClick={() =>
                      void localAction("conversation-handoff", {
                        sourceId: selected,
                        destinationId: destination,
                        seq: Number(noteSeq),
                      })
                    }
                  >
                    Approve note handoff
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </SettingsSection>
  );
}

function ContextPanel(p: ContextProps) {
  const [path, setPath] = useState(".");
  const [query, setQuery] = useState("");
  const [file, setFile] = useState("");
  const [kind, setKind] = useState("definition");
  const [line, setLine] = useState("1");
  const [column, setColumn] = useState("1");
  const [result, setResult] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const run = async (params: Record<string, unknown>) => {
    setLoading(true);
    try {
      setResult(await p.read("context", params));
    } catch (e) {
      p.report(e);
    } finally {
      setLoading(false);
    }
  };
  if (!p.overview.root)
    return (
      <SettingsSection title="Workspace required">
        <Box>
          <Text>Choose a local workspace before collecting context.</Text>
          <Button size="sm" onClick={() => p.go("runtime")}>
            Configure runtime
          </Button>
        </Box>
      </SettingsSection>
    );
  return (
    <>
      <SettingsSection title="Project context">
        <Box>
          <Field label="Relative path">
            <Input nativeInput value={path} onChange={(e) => setPath(e.target.value)} />
          </Field>
          <Field label="Search text">
            <Input nativeInput value={query} onChange={(e) => setQuery(e.target.value)} />
          </Field>
          <Buttons>
            <Button
              size="sm"
              disabled={loading}
              onClick={() => void run({ mode: "collect", path })}
            >
              Collect instructions & index
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={loading || !query.trim()}
              onClick={() => void run({ mode: "search", path, query })}
            >
              <SearchIcon />
              Search
            </Button>
          </Buttons>
        </Box>
      </SettingsSection>
      <SettingsSection title="Code intelligence">
        <Box>
          <Field label="TypeScript / JavaScript file">
            <Input
              nativeInput
              value={file}
              onChange={(e) => setFile(e.target.value)}
              placeholder="src/example.ts"
            />
          </Field>
          <Field label="Operation">
            <Choice
              label="Operation"
              value={kind}
              onChange={setKind}
              options={["definition", "references", "diagnostics"]}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Line">
              <Input
                nativeInput
                type="number"
                value={line}
                onChange={(e) => setLine(e.target.value)}
              />
            </Field>
            <Field label="Column">
              <Input
                nativeInput
                type="number"
                value={column}
                onChange={(e) => setColumn(e.target.value)}
              />
            </Field>
          </div>
          <Button
            size="sm"
            disabled={loading || !file.trim()}
            onClick={() =>
              void run({ mode: "code", file, kind, line: Number(line), column: Number(column) })
            }
          >
            Inspect symbol
          </Button>
          <Text>Bounded in-memory TS/JS language service. Results stay local.</Text>
        </Box>
      </SettingsSection>
      <SettingsSection title="Result">
        <Box>
          {loading ? (
            <Text>Collecting…</Text>
          ) : result === undefined ? (
            <Text>No query yet.</Text>
          ) : (
            <Details value={result} />
          )}
        </Box>
      </SettingsSection>
    </>
  );
}
function RecordsPanel(p: ContextProps & { tab: "tasks" | "checkpoints" | "worktrees" | "audit" }) {
  const [owner, setOwner] = useState(p.overview.currentOwner ?? "");
  const [detail, setDetail] = useState<unknown>();
  const [task, setTask] = useState<Task | null>(null);
  const [cp, setCp] = useState<Checkpoint | null>(null);
  const [files, setFiles] = useState("");
  const [label, setLabel] = useState("");
  const scope = { owner };
  const { data } = useData<{
    tasks?: Task[];
    checkpoints?: Checkpoint[];
    worktrees?: { id: string; name: string; path: string }[];
    events?: { hookId: string; at: string; tool: string; passed: boolean; event: string }[];
  }>(p, p.tab, scope);
  useEffect(() => {
    setDetail(undefined);
    setTask(null);
    setCp(null);
  }, [owner, p.tab]);
  if (!p.overview.root || !p.overview.owners.length)
    return (
      <SettingsSection title="No scoped records">
        <Box>
          <Text>Choose a workspace and grant an OAuth session first.</Text>
          <Button size="sm" onClick={() => p.go("runtime")}>
            Runtime & Access
          </Button>
        </Box>
      </SettingsSection>
    );
  const open = async (op: string, id: string) => {
    try {
      const r = await p.read(op, { ...scope, id });
      setDetail(r);
      if (op === "checkpoint-preview") setCp(r as Checkpoint);
    } catch (e) {
      p.report(e);
    }
  };
  return (
    <>
      <SettingsSection title="Record scope">
        <Box>
          <Text>{p.overview.root}</Text>
          <Field label="OAuth session">
            <Choice
              label="OAuth session"
              value={owner}
              onChange={setOwner}
              options={p.overview.owners.map(
                (id) =>
                  [
                    id,
                    id === p.overview.currentOwner
                      ? "Current / recent · " + id.slice(0, 8)
                      : "Previous · " + id.slice(0, 8),
                  ] as const,
              )}
            />
          </Field>
        </Box>
      </SettingsSection>
      <SettingsSection title={TABS.find((t) => t.id === p.tab)!.label}>
        {data?.tasks?.map((t) => (
          <SettingsRow
            key={t.id}
            title={t.title}
            description={t.done + " / " + t.total + " steps · Revision " + t.revision}
            status={<Badge variant="secondary">{t.status}</Badge>}
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setTask(t);
                  void open("task-detail", t.id);
                }}
              >
                Open
              </Button>
            }
          />
        ))}
        {data?.checkpoints?.map((c) => (
          <SettingsRow
            key={c.id}
            title={c.label}
            description={c.createdAt + " · " + c.files.length + " files"}
            control={
              <Button
                size="sm"
                variant="outline"
                onClick={() => void open("checkpoint-preview", c.id)}
              >
                Review
              </Button>
            }
          />
        ))}
        {data?.worktrees?.map((w) => (
          <SettingsRow
            key={w.id}
            title={w.name}
            description={<span className="break-all">{w.path}</span>}
            control={
              <Button size="sm" variant="outline" onClick={() => setDetail(w)}>
                Details
              </Button>
            }
          />
        ))}
        {data?.events?.map((e, i) => (
          <SettingsRow
            key={i}
            title={e.hookId}
            description={e.at + " · " + e.tool}
            status={
              <Badge variant={e.passed ? "success" : "warning"}>
                {e.passed ? "Passed" : "Failed / blocked"}
              </Badge>
            }
            control={
              <Button size="sm" variant="outline" onClick={() => setDetail(e)}>
                Details
              </Button>
            }
          />
        ))}
        {data &&
          !(
            data.tasks?.length ||
            data.checkpoints?.length ||
            data.worktrees?.length ||
            data.events?.length
          ) && <Empty>No records in this scope.</Empty>}
        {!data && <Empty>Loading records…</Empty>}
      </SettingsSection>
      {p.tab === "checkpoints" && (
        <SettingsSection title="Create checkpoint">
          <Box>
            <Field label="Relative files (1–8)">
              <Textarea
                value={files}
                onChange={(e) => setFiles(e.target.value)}
                placeholder="One path per line"
              />
            </Field>
            <Field label="Label">
              <Input nativeInput value={label} onChange={(e) => setLabel(e.target.value)} />
            </Field>
            <Button
              size="sm"
              disabled={p.locked || !files.trim()}
              onClick={() =>
                void p.change("checkpoint-create", {
                  ...scope,
                  files: lines(files),
                  label: label || "Manual checkpoint",
                })
              }
            >
              Create checkpoint
            </Button>
          </Box>
        </SettingsSection>
      )}
      {detail !== undefined && (
        <SettingsSection title="Details">
          <Box>
            <Details value={detail} />
            {task && p.tab === "tasks" && !["completed", "cancelled"].includes(task.status) && (
              <Buttons>
                {["paused", "cancelled"].map((status) => (
                  <Button
                    key={status}
                    size="sm"
                    variant="outline"
                    disabled={p.locked}
                    onClick={() =>
                      void p
                        .change("task-update", {
                          ...scope,
                          id: task.id,
                          expectedRevision: task.revision,
                          status,
                        })
                        .then((ok) => {
                          if (ok) {
                            setTask(null);
                            setDetail(undefined);
                          }
                        })
                    }
                  >
                    {status === "paused" ? "Pause task record" : "Cancel task record"}
                  </Button>
                ))}
              </Buttons>
            )}
            {cp && p.tab === "checkpoints" && (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={p.locked || cp.files.some((f) => !f.currentSha256)}
                onClick={() =>
                  void p
                    .change("checkpoint-restore", {
                      ...scope,
                      id: cp.id,
                      expectedHashes: Object.fromEntries(
                        cp.files.map((f) => [f.file, f.currentSha256]),
                      ),
                    })
                    .then((ok) => {
                      if (ok) {
                        setCp(null);
                        setDetail(undefined);
                      }
                    })
                }
              >
                Restore reviewed files
              </Button>
            )}
          </Box>
        </SettingsSection>
      )}
    </>
  );
}
const terminal = ["completed", "failed", "rejected", "blocked", "cancelled"];
const running = [
  "planning",
  "generating",
  "validating",
  "applying",
  "running_command",
  "running_dc",
  "running_external",
  "running_agent",
];
function nextJobAction(j: Job): [string, string] | undefined {
  if (j.automationId) return;
  const special: Record<string, [string, string]> = {
    agent: ["run_agent", "Review and run agent tool"],
    external: ["run_external", "Review and run MCP"],
    dc: ["run_dc", "Review and run DC tool"],
    command: ["run", "Review and run command"],
  };
  if (special[j.kind]) return j.phase === "queued" ? special[j.kind] : undefined;
  const stages: Record<string, [string, string]> = {
    queued: ["plan", j.mode === "mcp-driven" ? "Inspect locally" : "Run planning"],
    awaiting_snapshot_approval: ["release", "Approve snapshot sharing"],
    awaiting_plan: ["generate", "Approve plan"],
    awaiting_review: ["validate", "Validate proposal"],
    awaiting_apply: ["apply", "Apply reviewed change"],
  };
  return stages[j.phase];
}
type BridgeInfo = {
  enabled: boolean;
  signedIn: boolean;
  expiresAt: number | null;
  endpoint: string | null;
  endpointMatches: boolean;
  command: string;
};
function AccessGatewayPanel(p: ContextProps) {
  const { data } = useData<BridgeInfo>(p, "dc-bridge-status");
  return (
    <SettingsSection title="Access Gateway">
      <SettingsRow
        title="T3 Native MCP"
        description={
          data?.endpoint ?? "Direct OAuth connection through the existing T3 MCP server."
        }
        control={<Badge variant="secondary">Native</Badge>}
      />
      <SettingsRow
        title="Desktop Commander Bridge"
        description="Use the existing DC connection to invoke the same local T3 MCP tools."
        control={
          <Badge variant={data?.enabled && data.endpointMatches ? "success" : "secondary"}>
            {!data?.enabled
              ? "Disabled"
              : !data.endpointMatches
                ? "Endpoint changed"
                : data.signedIn
                  ? "Credential saved"
                  : "Sign-in required"}
          </Badge>
        }
      />
      <Box>
        <Buttons>
          <Button
            size="sm"
            variant="outline"
            disabled={!data || p.busy || !data.endpoint || (data.enabled && data.endpointMatches)}
            onClick={() => void p.change("dc-bridge-enable", {})}
          >
            {data?.enabled ? "Reconfigure bridge" : "Enable bridge"}
          </Button>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!data?.enabled || p.busy}
            onClick={() => void p.change("dc-bridge-disable", {})}
          >
            Disable bridge
          </Button>
        </Buttons>
        {data?.enabled && data.endpointMatches && (
          <>
            <Text>
              Run this command in a local terminal, then approve the separate OAuth client in your
              browser.
            </Text>
            <Details value={data.command + " login"} />
            <Text>
              After signing in, select the T3 Desktop Commander Bridge session under Remote access
              and grant the desired Harness access. DC can then run:
            </Text>
            <Details value={data.command + " tools list"} />
            <Details value={data.command + " call t3_harness_list '{}'"} />
          </>
        )}
        <Text>
          Both routes use the same T3 runtime. The current workspace allows one active Harness grant
          at a time. Switch the grant when changing clients. A saved credential is not proof of a
          live OAuth session. Disabling the bridge removes its local credential; revoke its OAuth
          session in Connections separately.
        </Text>
      </Box>
    </SettingsSection>
  );
}
function RuntimePanel(p: ContextProps) {
  const [state, setState] = useState<Runtime | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [jobId, setJobId] = useState("");
  const [root, setRoot] = useState("");
  const [provider, setProvider] = useState("mcp-driven");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [clients, setClients] = useState<Client[]>([]);
  const [client, setClient] = useState("");
  const [file, setFile] = useState("");
  const [goal, setGoal] = useState("");
  const [kind, setKind] = useState("analyze");
  const init = useRef(false);
  const actionLock = useRef(false);
  const [actionBusy, setActionBusy] = useState(false);
  const accept = useCallback((r: DesktopAgentManagerResponse) => {
    if (r.state) {
      const s = r.state as Runtime;
      setState(s);
      if (!init.current && s.config) {
        init.current = true;
        setRoot(s.config.root);
        setProvider(s.config.provider);
        setModel(s.config.model);
      }
    }
    if (r.job) {
      const j = r.job as Job;
      setJob(j);
      setJobId(j.id);
    }
  }, []);
  useEffect(() => {
    let live = true;
    const refresh = async () => {
      try {
        const r = await p.run("status");
        if (live) accept(r);
        if (jobId) {
          const r = await p.run("get", { id: jobId });
          if (live) accept(r);
        }
      } catch (e) {
        if (live) p.report(e);
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1800);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [p.run, p.report, accept, jobId]);
  const action = async (a: string, input: Record<string, unknown> = {}) => {
    const interrupt = a === "revoke" || a === "cancel";
    if (actionLock.current && !interrupt) return;
    if (!interrupt) {
      actionLock.current = true;
      setActionBusy(true);
    }
    try {
      const r = await p.run(a, input);
      accept(r);
      if (a === "pick" && r.root) setRoot(r.root);
      if (a === "clients") setClients((r.clients ?? []) as Client[]);
      if (a === "configure") setKey("");
      if (a === "grant" || a === "grant-full-access" || a === "revoke" || a === "configure")
        p.refresh();
    } catch (e) {
      p.report(e);
    } finally {
      if (!interrupt) {
        actionLock.current = false;
        setActionBusy(false);
      }
    }
  };
  const step = job ? nextJobAction(job) : undefined;
  const expected =
    job && step
      ? (
          {
            run_agent: job.agentRequestHash,
            run_external: job.externalRequestHash,
            run_dc: job.dcRequestHash,
            release: job.originalHash,
            generate: job.planHash,
            apply: job.proposedHash,
          } as Record<string, unknown>
        )[step[0]]
      : undefined;
  const canShare =
    job?.owner &&
    (job.kind === "agent"
      ? job.agentResult && !job.agentResultShared && !job.postPending
      : job.kind === "external"
        ? job.externalResult && !job.externalResultShared
        : job.kind === "dc"
          ? job.dcResult && !job.dcResultShared
          : job.kind === "command"
            ? job.commandResult && !job.sharedCommandResult
            : job.phase === "completed" && job.summary && !job.sharedSummary);
  return (
    <>
      <SettingsSection title="Runtime & workspace">
        <Box>
          <Field label="Workspace">
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 break-all text-xs font-normal text-muted-foreground">
                {root || "No workspace selected"}
              </span>
              <Button size="sm" variant="outline" onClick={() => void action("pick")}>
                Choose folder
              </Button>
            </span>
          </Field>
          <Field label="Runtime">
            <Choice
              label="Runtime"
              value={provider}
              onChange={(v) => {
                setProvider(v);
                setKey("");
              }}
              options={[
                ["mcp-driven", "MCP Driven · no model API"],
                ["claude-sdk", "Claude Agent SDK"],
                ["openrouter", "OpenRouter"],
                ["ollama", "Ollama"],
                ["mlx", "MLX"],
              ]}
            />
          </Field>
          {provider !== "mcp-driven" && (
            <Field label="Model">
              <Input nativeInput value={model} onChange={(e) => setModel(e.target.value)} />
            </Field>
          )}
          {["claude-sdk", "openrouter"].includes(provider) && (
            <Field label="API key (optional if saved)">
              <Input
                nativeInput
                type="password"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder={state?.config?.hasKey ? "Saved securely" : ""}
              />
            </Field>
          )}
          <Button
            size="sm"
            disabled={actionBusy || !!state?.active || !root}
            onClick={() => void action("configure", { provider, model, key })}
          >
            Save profile
          </Button>
        </Box>
      </SettingsSection>
      <AccessGatewayPanel {...p} />
      <SettingsSection title="Remote access">
        <SettingsRow
          title="Current grant"
          description={state?.config?.accessMode ?? "Not configured"}
          control={
            <Badge variant={state?.config?.remoteSession ? "success" : "secondary"}>
              {state?.config?.remoteSession ? "Active" : "Not granted"}
            </Badge>
          }
        />
        <Box>
          <Buttons>
            <Button size="sm" variant="outline" onClick={() => void action("clients")}>
              <RefreshCwIcon />
              Load OAuth sessions
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={!state?.config?.remoteSession}
              onClick={() => void action("revoke")}
            >
              Revoke access
            </Button>
          </Buttons>
          <Field label="OAuth client">
            <Choice
              label="OAuth client"
              value={client}
              onChange={setClient}
              options={[
                ["", "Select a session"],
                ...clients.map((c) => [c.id, c.label + " · " + c.id.slice(0, 8)] as const),
              ]}
            />
          </Field>
          <Buttons>
            <Button
              size="sm"
              disabled={actionBusy || !client || !!state?.active}
              onClick={() => void action("grant", { id: client })}
            >
              Grant supervised
            </Button>
            <Button
              size="sm"
              variant="warning-outline"
              disabled={
                actionBusy ||
                !clients.find((c) => c.id === client)?.fullAccess ||
                state?.config?.provider !== "mcp-driven" ||
                !!state.active
              }
              onClick={() => void action("grant-full-access", { id: client })}
            >
              Grant Full Access
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={actionBusy || !!state?.active}
              onClick={() => void action("close-dc")}
            >
              Close DC worker
            </Button>
          </Buttons>
          <Text>
            Full Access can run commands and modify files with OS permissions. Every grant requires
            native confirmation.
          </Text>
        </Box>
      </SettingsSection>
      {state?.scheduler && (
        <SettingsSection title="Automatic execution">
          <SettingsRow
            title="Scheduler"
            description={state.scheduler.error ?? (state.scheduler.state === "stalled"
              ? "No recent scheduler heartbeat. Check the local runtime before resubmitting."
              : state.scheduler.lastTickAt
                ? "Last heartbeat: " + new Date(state.scheduler.lastTickAt).toLocaleTimeString()
                : "Waiting for the first heartbeat.")}
            control={<Badge variant={["authorization-unavailable", "dispatch-error", "stalled"].includes(state.scheduler.state)
              ? "secondary" : state.scheduler.state === "idle" || state.scheduler.state === "running" ? "success" : "secondary"}>
              {state.scheduler.state.replaceAll("-", " ")}
            </Badge>}
          />
          <SettingsRow
            title="Pending automatic stages"
            description={state.scheduler.oldestQueuedAt
              ? "Oldest queued: " + new Date(state.scheduler.oldestQueuedAt).toLocaleString()
              : "No queued automatic request."}
            control={<Badge variant="secondary">{state.scheduler.pendingCount}</Badge>}
          />
          {state.scheduler.staleQueuedCount > 0 && (
            <Box><Text>{state.scheduler.staleQueuedCount} queued request(s) belong to an old grant and cannot be replayed.</Text></Box>
          )}
        </SettingsSection>
      )}
      <SettingsSection title="Queue task">
        <Box>
          <Field label="Task type">
            <Choice
              label="Task type"
              value={kind}
              onChange={setKind}
              options={[
                ["analyze", "Read-only analysis"],
                ["edit", "Propose file edit"],
              ]}
            />
          </Field>
          <Field label="Relative file">
            <Input nativeInput value={file} onChange={(e) => setFile(e.target.value)} />
          </Field>
          <Field label="Goal">
            <Textarea value={goal} onChange={(e) => setGoal(e.target.value)} />
          </Field>
          <Button
            size="sm"
            disabled={actionBusy || !file || !goal || !!state?.active}
            onClick={() => void action("create", { kind, file, goal })}
          >
            Queue task
          </Button>
        </Box>
      </SettingsSection>
      <SettingsSection
        title="Job journal"
        headerAction={<Badge variant="secondary">{state?.jobs.length ?? 0}</Badge>}
      >
        <Box>
          <Field label="Job">
            <Choice
              label="Job"
              value={jobId}
              onChange={(id) => {
                setJobId(id);
                setJob(null);
              }}
              options={[
                ["", "Choose a job"],
                ...(state?.jobs ?? []).map(
                  (j) => [j.id, j.phase + " · " + j.kind + " · " + j.goal.slice(0, 90)] as const,
                ),
              ]}
            />
          </Field>
        </Box>
        {job && (
          <Box>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">{job.phase}</Badge>
              <span className="text-sm font-medium">{job.goal}</span>
            </div>
            <Text>
              Review exact request, source, plan and proposed changes below before approving.
            </Text>
            <Details value={job} />
            <Buttons>
              {step && (
                <Button
                  size="sm"
                  disabled={actionBusy || !!state?.active}
                  onClick={() =>
                    void action("step", { id: job.id, action: step[0], expectedHash: expected })
                  }
                >
                  {step[1]}
                </Button>
              )}
              {!terminal.includes(job.phase) &&
                !running.includes(job.phase) &&
                !job.automationId && (
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    disabled={actionBusy || !!state?.active}
                    onClick={() => void action("step", { id: job.id, action: "reject" })}
                  >
                    Reject
                  </Button>
                )}
              {state?.active === job.id && (
                <Button size="sm" variant="outline" onClick={() => void action("cancel")}>
                  Cancel running job
                </Button>
              )}
              {!!canShare && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void action("share", { id: job.id })}
                >
                  Share reviewed result
                </Button>
              )}
            </Buttons>
          </Box>
        )}
      </SettingsSection>
    </>
  );
}
export function AgentManagerSettings({ tab }: { tab: AgentTab }) {
  const navigate = useNavigate();
  const supported = APP_BASE_NAME === "T3 Agent Hub" && !!window.desktopBridge?.agentManager;
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [revision, setRevision] = useState(0);
  const changing = useRef(false);
  const report = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : "Agent Manager operation failed."),
    [],
  );
  const run = useCallback(async (action: string, input: Record<string, unknown> = {}) => {
    const bridge = window.desktopBridge?.agentManager;
    if (!bridge) throw Error("Agent Manager is available in the T3 Agent Hub desktop app.");
    const r = await bridge({ action, input });
    if (!r.ok) throw Error(r.message ?? "Local operation refused.");
    return r;
  }, []);
  const read = useCallback(
    async <T,>(operation: string, params: Record<string, unknown> = {}): Promise<T> => {
      void revision;
      return (await run("manager", { operation, params })).data as T;
    },
    [run, revision],
  );
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  useEffect(() => {
    if (!supported) return;
    let live = true;
    read<Overview>("overview")
      .then((v) => {
        if (live) setOverview(v);
      })
      .catch((e) => {
        if (live) report(e);
      });
    return () => {
      live = false;
    };
  }, [read, report, supported]);
  const change = async (operation: string, params: Record<string, unknown>) => {
    if (changing.current) return false;
    changing.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const r = await run("manager", { operation, params });
      if (r.cancelled) return false;
      const d = r.data as { ok?: boolean } | undefined;
      if (d?.ok === false)
        throw Error("Operation did not complete cleanly. Review local state before retrying.");
      setMessage(operation === "mcp-probe" ? "Connection test recorded." : "Saved locally.");
      refresh();
      return true;
    } catch (e) {
      report(e);
      return false;
    } finally {
      setBusy(false);
      changing.current = false;
    }
  };
  const go = (next: AgentTab) => {
    setError("");
    setMessage("");
    void navigate({ to: "/settings/agent-manager", search: { tab: next } });
  };
  return (
    <SettingsPageContainer width="readable">
      <div id="agent-manager" className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Agent Manager</h1>
            <Text>Manage the standalone Harness on this device.</Text>
          </div>
          <Button size="sm" variant="outline" onClick={refresh}>
            <RefreshCwIcon />
            Refresh
          </Button>
        </div>
        {!supported ? (
          <SettingsSection title="Desktop only">
            <Empty>Available in the T3 Agent Hub desktop build.</Empty>
          </SettingsSection>
        ) : (
          <>
            <div
              className="flex flex-wrap gap-1 rounded-xl border border-border/60 bg-card/40 p-1.5"
              aria-label="Agent Manager sections"
            >
              {TABS.map((t) => (
                <Button
                  key={t.id}
                  size="sm"
                  variant={t.id === tab ? "secondary" : "ghost-muted"}
                  aria-pressed={t.id === tab}
                  onClick={() => go(t.id)}
                >
                  <t.icon className="size-3.5" />
                  {t.label}
                </Button>
              ))}
            </div>
            {error && (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive-foreground"
              >
                {error}
              </div>
            )}
            {message && (
              <p role="status" className="text-xs text-muted-foreground">
                {message}
              </p>
            )}
            {!overview ? (
              <Empty>{error ? "Refresh to retry." : "Loading local Agent Manager…"}</Empty>
            ) : (
              <>
                {tab !== "runtime" && (overview.grantActive || overview.active) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/5 p-3 text-xs">
                    <span>
                      {overview.active
                        ? "Finish the running stage before changing settings."
                        : "Revoke remote access before changing policies or restoring files."}
                    </span>
                    <Button size="sm" variant="outline" onClick={() => go("runtime")}>
                      Runtime & Access
                    </Button>
                  </div>
                )}
                <AgentTabContent
                  key={tab}
                  tab={tab}
                  overview={overview}
                  busy={busy}
                  locked={busy || overview.grantActive || overview.active}
                  read={read}
                  change={change}
                  run={run}
                  refresh={refresh}
                  report={report}
                  go={go}
                />
              </>
            )}
          </>
        )}
      </div>
    </SettingsPageContainer>
  );
}
function AgentTabContent(p: ContextProps & { tab: AgentTab }) {
  switch (p.tab) {
    case "overview":
      return <OverviewPanel {...p} />;
    case "diagnostics":
      return <DiagnosticsPanel {...p} />;
    case "runtime":
      return <RuntimePanel {...p} />;
    case "skills":
      return <SkillsPanel {...p} />;
    case "hooks":
      return <HooksPanel {...p} />;
    case "mcp":
      return <McpPanel {...p} />;
    case "conversations":
      return <ConversationPanel {...p} />;
    case "context":
      return <ContextPanel {...p} />;
    case "tasks":
    case "checkpoints":
    case "worktrees":
    case "audit":
      return <RecordsPanel {...p} tab={p.tab} />;
  }
}
