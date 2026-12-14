import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  BookOpenIcon,
  WorkflowIcon,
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
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  Clock3Icon,
  CopyIcon,
  EllipsisIcon,
  FileJsonIcon,
  FilePenLineIcon,
  FileSearchIcon,
  InfoIcon,
  LoaderCircleIcon,
  MessagesSquareIcon,
  PanelLeftIcon,
  PlugIcon,
  StickyNoteIcon,
  TerminalIcon,
  Trash2Icon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import type { DesktopAgentManagerResponse } from "@t3tools/contracts";
import { Badge } from "../ui/badge";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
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
import { McpPairingSection } from "./McpPairingSection";
import { McpToolGroupsSection } from "./McpToolGroupsSection";

const TABS = [
  { id: "overview", label: "Overview", icon: LayoutDashboardIcon },
  { id: "runtime", label: "Runtime & Workspace", icon: CpuIcon },
  { id: "autonomy", label: "Agent & Plugins", icon: BotIcon },
  { id: "skills", label: "Skills", icon: BookOpenIcon },
  { id: "hooks", label: "Hooks", icon: WorkflowIcon },
  { id: "conversations", label: "MCP History", icon: MessageSquareIcon },
  { id: "context", label: "Context", icon: CodeXmlIcon },
  { id: "tasks", label: "Tasks", icon: ListTodoIcon },
  { id: "checkpoints", label: "Checkpoints", icon: HistoryIcon },
  { id: "worktrees", label: "Worktrees", icon: GitBranchIcon },
  { id: "audit", label: "Audit Log", icon: ShieldCheckIcon },
  { id: "observability", label: "Observability", icon: ActivityIcon },
] as const;
import { isConnectionTab, type AgentTab } from "./agentManagerSettings.logic";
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
  remoteGrants?: { id: string; accessMode: string }[];
};
type Job = {
  id: string;
  goal: string;
  file: string;
  kind: string;
  phase: string;
  revision?: number;
  recoveryState?: string;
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
type Client = {
  id: string;
  label: string;
  fullAccess: boolean;
  expiresAt: string;
  supervised?: boolean;
};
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
      <SettingsSection title="Connections">
        <SettingsRow
          title="MCP connections"
          description="Pair clients, manage access, configure servers and test connections."
          control={
            <Button size="sm" variant="outline" onClick={() => p.go("mcp")}>
              Open Connections
            </Button>
          }
        />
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
type ObservationMetric = {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
};
type ObservationProgress = {
  round: number;
  operation: string;
  ok: boolean;
  at: string;
  worker: boolean;
};
type Observation = {
  version: 1;
  at: string;
  readiness: { local: string; remote: string; blockers: string[] };
  backend: {
    state: string;
    checks: {
      label: string;
      expected: number;
      status: number | null;
      passed: boolean;
      durationMs: number | null;
    }[];
  };
  relay: {
    state: string;
    pending: number | null;
    paired: boolean;
    connectionAttempts?: number | null;
    successfulConnections?: number | null;
    disconnects?: number | null;
    connectedSince?: string | null;
    lastDisconnectedAt?: string | null;
    lastProbeAt?: string | null;
    lastProbePassed?: boolean | null;
  };
  oauth: {
    state: string;
    accessMode: string | null;
    expiresAt: string | null;
    activeClients: number | null;
  };
  runtime: {
    state: string;
    healthy: boolean;
    heartbeatAt: string | null;
    heartbeatAgeMs: number | null;
    lastDispatchAt?: string | null;
    lastSuccessAt?: string | null;
    activeJobId?: string | null;
    activeForMs?: number | null;
  };
  journal: {
    available: boolean;
    scope: string;
    coverage: string;
    counts?: Record<string, number> | null;
    terminal?: number;
    completionRate?: number | null;
    oldestAutomaticQueueMs?: number | null;
    latency?: { queue: ObservationMetric; elapsed: ObservationMetric };
    capacity?: { active: number; activeLimit: number; archived: number; archiveLimit: number };
    reasons?: Record<string, number>;
    recent: {
      id: string;
      phase: string;
      kind: string;
      operation: string | null;
      accessMode: string;
      reason: string | null;
      queueMs: number | null;
      elapsedMs: number | null;
      ageMs: number | null;
      updatedAt: string | null;
      progress: ObservationProgress[];
    }[];
  };
  mcpCalls: {
    available: boolean;
    scope: string;
    counts?: Record<string, number>;
    latency?: ObservationMetric;
    responseSuccessRate?: number | null;
    capped?: boolean;
    limit?: number;
  };
};
const observedMs = (n: number | null | undefined) =>
  n == null ? "Not measured" : n < 1000 ? n + " ms" : (n / 1000).toFixed(1) + " s";
const observedDate = (v: string | null | undefined) =>
  v ? new Date(v).toLocaleString() : "Not observed";
const observedRate = (n: number | null | undefined) =>
  n == null ? "No samples" : (n * 100).toFixed(1) + "%";
const observedLabel = (v: string) => v.replaceAll("_", " ").replaceAll("-", " ");
function ObservationProgressRows({ progress }: { progress: ObservationProgress[] }) {
  return (
    <div className="space-y-1">
      {progress.map((step, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant={step.ok ? "success" : "warning"}>{step.ok ? "Passed" : "Failed"}</Badge>
          <span>
            Round {step.round}
            {step.worker ? " · worker" : ""} · {observedLabel(step.operation)}
          </span>
          <span className="text-muted-foreground">{observedDate(step.at)}</span>
        </div>
      ))}
    </div>
  );
}
function ObservabilityPanel(p: ContextProps) {
  const [live, setLive] = useState(true);
  const { data, failed } = useHistoryData<Observation>(p, "observability", {}, true, live);
  if (failed)
    return <Empty>Observation unavailable. Refresh before trusting previous status.</Empty>;
  if (!data) return <Empty>Collecting runtime evidence…</Empty>;
  const c = data.journal.counts;
  const metrics = data.journal.latency;
  const calls = data.mcpCalls;
  return (
    <>
      <SettingsSection
        title="Native MCP readiness"
        headerAction={
          <div className="flex items-center gap-2">
            <Text>Live</Text>
            <Switch
              aria-label="Live observability refresh"
              checked={live}
              onCheckedChange={setLive}
            />
          </div>
        }
      >
        <Box>
          <Text>
            Snapshot: {observedDate(data.at)} ·{" "}
            {live ? "Refresh every 5 s while open" : "Manual refresh"}. Readiness is local evidence,
            not a live ChatGPT connection test.
          </Text>
        </Box>
        {(
          [
            ["Local execution", data.readiness.local],
            ["Remote execution", data.readiness.remote],
          ] as const
        ).map(([label, state]) => (
          <SettingsRow
            key={label}
            title={label}
            description={
              state === "ready"
                ? "Observed prerequisites passed"
                : "One or more prerequisites unavailable"
            }
            control={
              <Badge variant={state === "ready" ? "success" : "warning"}>
                {observedLabel(state)}
              </Badge>
            }
          />
        ))}
        {data.readiness.blockers.length > 0 && (
          <Box>
            <Text>Check: {data.readiness.blockers.map(observedLabel).join(" · ")}</Text>
          </Box>
        )}
        {data.backend.checks.map((check) => (
          <SettingsRow
            key={check.label}
            title={check.label}
            description={
              "HTTP " +
              (check.status ?? "—") +
              " · expected " +
              check.expected +
              " · " +
              observedMs(check.durationMs)
            }
            control={
              <Badge variant={check.passed ? "success" : "warning"}>
                {check.passed ? "Passed" : "Check required"}
              </Badge>
            }
          />
        ))}
      </SettingsSection>
      <SettingsSection title="Runtime and connection">
        <SettingsRow
          title="Scheduler"
          description={
            "Heartbeat " +
            observedMs(data.runtime.heartbeatAgeMs) +
            " ago · last dispatch " +
            observedDate(data.runtime.lastDispatchAt)
          }
          control={
            <Badge variant={data.runtime.healthy ? "success" : "warning"}>
              {observedLabel(data.runtime.state)}
            </Badge>
          }
        />
        <SettingsRow
          title="OAuth grant"
          description={
            (data.oauth.accessMode ?? "No active grant") +
            " · expiry " +
            observedDate(data.oauth.expiresAt)
          }
          control={
            <Badge variant={data.oauth.state === "granted" ? "success" : "secondary"}>
              {observedLabel(data.oauth.state)}
            </Badge>
          }
        />
        <SettingsRow
          title="Native relay"
          description={
            "Pending " +
            (data.relay.pending ?? "—") +
            " · connected since " +
            observedDate(data.relay.connectedSince)
          }
          control={
            <Badge variant={data.relay.state === "connected" ? "success" : "secondary"}>
              {observedLabel(data.relay.state)}
            </Badge>
          }
        />
        <SettingsRow
          title="Connection attempts / successful / disconnects"
          description={
            (data.relay.connectionAttempts ?? "—") +
            " / " +
            (data.relay.successfulConnections ?? "—") +
            " / " +
            (data.relay.disconnects ?? "—") +
            " since controller start"
          }
          control={
            <Button variant="outline" size="sm" onClick={() => p.go("diagnostics")}>
              Diagnostics
            </Button>
          }
        />
        <Box>
          <Text>
            Last disconnect: {observedDate(data.relay.lastDisconnectedAt)} · backend probe:{" "}
            {data.relay.lastProbePassed == null
              ? "Not observed"
              : data.relay.lastProbePassed
                ? "Passed"
                : "Failed"}{" "}
            at {observedDate(data.relay.lastProbeAt)}
          </Text>
        </Box>
      </SettingsSection>
      <SettingsSection title="Job journal">
        <Box>
          <Text>
            Scope: {observedLabel(data.journal.scope)} · active journal only. Historical archives
            are excluded from performance statistics.
          </Text>
        </Box>
        {c ? (
          <>
            <Box>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {(
                  [
                    ["Running", c.running],
                    ["Auto queue", c.queuedAutomatic],
                    ["Approval", c.awaitingApproval],
                    ["Stale grant", c.staleGrant],
                    ["Waiting remote", c.waitingRemote],
                    ["Post-hook pending", c.postPending],
                    ["Recovery required", c.recoveryRequired],
                    ["Completed", c.completed],
                    ["Failed / blocked", (c.failed ?? 0) + (c.blocked ?? 0)],
                    ["Cancelled / rejected", (c.cancelled ?? 0) + (c.rejected ?? 0)],
                  ] as const
                ).map(([label, n]) => (
                  <div key={label} className="rounded-lg border border-border/60 p-3">
                    <Text>{label}</Text>
                    <div className="mt-1 text-xl font-semibold tabular-nums">{n}</div>
                  </div>
                ))}
              </div>
            </Box>
            <SettingsRow
              title="Terminal completion rate"
              description={(data.journal.terminal ?? 0) + " settled jobs · not model correctness"}
              control={
                <span className="tabular-nums">{observedRate(data.journal.completionRate)}</span>
              }
            />
            <SettingsRow
              title="Queue p95 / elapsed p95"
              description={
                (metrics?.queue.samples ?? 0) +
                " queue samples · " +
                (metrics?.elapsed.samples ?? 0) +
                " elapsed samples"
              }
              control={
                <span className="text-sm tabular-nums">
                  {observedMs(metrics?.queue.p95Ms)} / {observedMs(metrics?.elapsed.p95Ms)}
                </span>
              }
            />
            <SettingsRow
              title="Oldest automatic queue"
              description={
                data.runtime.activeJobId ? "A job is running" : "No active job in this scope"
              }
              control={<span>{observedMs(data.journal.oldestAutomaticQueueMs)}</span>}
            />
            {data.journal.capacity && (
              <SettingsRow
                title="Host journal capacity"
                description="All workspace records; counts only"
                control={
                  <span className="text-sm tabular-nums">
                    {data.journal.capacity.active}/{data.journal.capacity.activeLimit} active ·{" "}
                    {data.journal.capacity.archived}/{data.journal.capacity.archiveLimit} archived
                  </span>
                }
              />
            )}
            {Object.entries(data.journal.reasons ?? {}).map(([reason, n]) => (
              <SettingsRow
                key={reason}
                title={observedLabel(reason)}
                control={<Badge variant="outline">{n}</Badge>}
              />
            ))}
          </>
        ) : (
          <Empty>Journal unavailable.</Empty>
        )}
      </SettingsSection>
      <SettingsSection title="MCP call metrics">
        <Box>
          <Text>
            Host-wide aggregate of recorded tool calls in the last 24 hours (up to{" "}
            {calls.limit ?? 2000}). Tool response success is not job success. Transport failures
            before recording are excluded.{calls.capped ? " Sample cap reached." : ""}
          </Text>
        </Box>
        {calls.available && calls.counts ? (
          <>
            <SettingsRow
              title="Responses"
              description={
                (calls.counts.completed ?? 0) +
                " completed · " +
                (calls.counts.failed ?? 0) +
                " failed · " +
                (calls.counts.interrupted ?? 0) +
                " interrupted · " +
                (calls.counts.running ?? 0) +
                " running"
              }
              control={<span>{observedRate(calls.responseSuccessRate)}</span>}
            />
            <SettingsRow
              title="Call p50 / p95"
              description={(calls.latency?.samples ?? 0) + " timed responses"}
              control={
                <span className="text-sm tabular-nums">
                  {observedMs(calls.latency?.p50Ms)} / {observedMs(calls.latency?.p95Ms)}
                </span>
              }
            />
          </>
        ) : (
          <Empty>History metrics unavailable.</Empty>
        )}
      </SettingsSection>
      <SettingsSection
        title="Recent jobs"
        headerAction={
          <Button variant="outline" size="sm" onClick={() => p.go("runtime")}>
            Review jobs
          </Button>
        }
      >
        {!data.journal.recent.length && <Empty>No jobs in this scope.</Empty>}
        {data.journal.recent.map((job) => (
          <Box key={job.id}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={job.reason ? "warning" : "secondary"}>
                {observedLabel(job.phase)}
              </Badge>
              <span className="text-sm font-medium">
                {observedLabel(job.operation ?? job.kind)}
              </span>
              <Text>{job.accessMode}</Text>
            </div>
            <code className="block break-all text-xs text-muted-foreground">{job.id}</code>
            <Text>
              {observedDate(job.updatedAt)} · queue {observedMs(job.queueMs)} · elapsed{" "}
              {observedMs(job.elapsedMs)}
            </Text>
            {job.reason && <Text>Review: {observedLabel(job.reason)}</Text>}
            {job.progress.length > 0 && (
              <details>
                <summary className="cursor-pointer text-sm">
                  Agent progress ({job.progress.length})
                </summary>
                <ObservationProgressRows progress={job.progress} />
              </details>
            )}
          </Box>
        ))}
      </SettingsSection>
    </>
  );
}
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
        id="agent-mcp-health"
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
type AutonomyPolicy = { version: 1; enabled: boolean; provider: "ollama" | "mlx"; model: string };
type AutonomyData = { config: AutonomyPolicy; revision: string };
type PluginData = {
  builtins: { id: string; version: number; operations: string[] }[];
  plugins: unknown[];
  revision: string;
};
function AutonomyPanel(p: ContextProps) {
  const { data: policy } = useData<AutonomyData>(p, "autonomy");
  const { data: registry } = useData<PluginData>(p, "plugins");
  if (!policy || !registry) return <Empty>Loading local agent policy…</Empty>;
  return (
    <AutonomyEditor
      key={policy.revision + registry.revision}
      {...p}
      policy={policy}
      registry={registry}
    />
  );
}
function AutonomyEditor(p: ContextProps & { policy: AutonomyData; registry: PluginData }) {
  const [enabled, setEnabled] = useState(p.policy.config.enabled);
  const [provider, setProvider] = useState(p.policy.config.provider);
  const [model, setModel] = useState(p.policy.config.model);
  const [plugins, setPlugins] = useState(() => JSON.stringify(p.registry.plugins, null, 2));
  const locked = p.locked || !p.overview.root;
  return (
    <>
      <SettingsSection title="Native agent loop">
        <SettingsRow
          title="Enable local model"
          description="Optional. MCP-driven workflows and explicit workers do not need a local model."
          control={<Switch checked={enabled} disabled={locked} onCheckedChange={setEnabled} />}
        />
        <Box>
          <label htmlFor="agent-local-provider" className="block text-xs font-medium">
            Local provider
          </label>
          <select
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            id="agent-local-provider"
            value={provider}
            disabled={locked}
            onChange={(e) => setProvider(e.target.value as AutonomyPolicy["provider"])}
          >
            <option value="ollama">Ollama — loopback :11434</option>
            <option value="mlx">MLX — loopback :8080</option>
          </select>
          <label htmlFor="agent-local-model" className="block text-xs font-medium">
            Model name
          </label>
          <Input
            nativeInput
            id="agent-local-model"
            value={model}
            placeholder="Installed model name"
            disabled={locked}
            onChange={(e) => setModel(e.target.value)}
          />
          <Text>
            Only bounded read-only workspace context is available to the model. File writes, shell
            commands and external calls remain separate authorized MCP jobs. A configured model
            server must already be running locally and be trusted. Host-configured command hooks may
            still run locally.
          </Text>
          <Button
            size="sm"
            disabled={locked || !model.trim()}
            onClick={() =>
              void p.change("autonomy-save", {
                revision: p.policy.revision,
                config: { version: 1, enabled, provider, model: model.trim() },
              })
            }
          >
            Save agent policy
          </Button>
          {locked && (
            <Text>Revoke remote access and finish active work before editing local policy.</Text>
          )}
        </Box>
      </SettingsSection>
      <SettingsSection title="Built-in agent modules">
        {p.registry.builtins.map((plugin) => (
          <SettingsRow
            key={plugin.id}
            title={plugin.id}
            description={plugin.operations.join(", ")}
            control={<Badge variant="secondary">v{plugin.version}</Badge>}
          />
        ))}
      </SettingsSection>
      <SettingsSection title="Local workflow plugins">
        <Box>
          <Text>
            Declarative JSON only. Each plugin contains a unique id, version 1, description and 1–8
            allowlisted read-only requests. No dynamic JavaScript or embedded commands.
            Host-configured hooks still apply.
          </Text>
          <Textarea
            aria-label="Local workflow plugins JSON"
            className="min-h-44"
            value={plugins}
            disabled={locked}
            onChange={(e) => setPlugins(e.target.value)}
          />
          <Button
            size="sm"
            disabled={locked}
            onClick={() => {
              try {
                const parsed: unknown = JSON.parse(plugins);
                if (!Array.isArray(parsed)) throw Error("Enter a JSON array of workflow plugins.");
                void p.change("plugins-save", { revision: p.registry.revision, plugins: parsed });
              } catch (e) {
                p.report(e);
              }
            }}
          >
            Save workflow plugins
          </Button>
        </Box>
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
              {data.config.workspace ?? "Choose a workspace in Runtime & Workspace"}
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
        id="agent-mcp-servers"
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
type HistoryContext = Pick<ContextProps, "read" | "run" | "refresh" | "report">;
type HistoryEvent = {
  seq: number;
  kind: "tool" | "note" | "user" | "assistant";
  tool: string | null;
  status: "running" | "completed" | "failed" | "interrupted";
  text: string | null;
  created: number;
  finished: number | null;
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  execution?: Record<string, unknown> & {
    phase?: string;
    checkpointId?: string;
    observedStartedAt?: string;
    observedFinishedAt?: string;
    recoveryState?: string;
    agentProgress?: ObservationProgress[];
    fileActivity?: {
      scope: string;
      limited: boolean;
      changes: {
        file: string;
        status: string;
        added?: number;
        removed?: number;
        diff?: string;
        diffOmitted?: boolean;
        truncated?: boolean;
      }[];
    };
  };
};
type HistoryPage = {
  conversation: Omit<HistoryRow, "eventCount">;
  events: HistoryEvent[];
  nextBefore: number | null;
};
function useHistoryData<T>(
  p: HistoryContext,
  operation: string,
  params: Record<string, unknown>,
  enabled: boolean,
  liveRefresh: boolean,
) {
  const [result, setResult] = useState<{ key: string; data?: T | undefined; failed: boolean }>();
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
          setResult((previous) => ({
            key,
            data: previous?.key === key ? previous.data : undefined,
            failed: true,
          }));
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

const historyDate = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});
const historyTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const historyEventTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const hasHistoryDetails = (event: HistoryEvent) =>
  Boolean(event.request || event.response || event.execution);
const historyStatus = {
  completed: { label: "Completed", icon: CheckCircle2Icon, color: "text-success-foreground" },
  failed: { label: "Failed", icon: CircleAlertIcon, color: "text-destructive-foreground" },
  interrupted: { label: "Interrupted", icon: CircleAlertIcon, color: "text-warning-foreground" },
  running: { label: "Running", icon: LoaderCircleIcon, color: "text-info-foreground" },
} as const;

function HistorySource({ source }: { source: HistoryRow["source"] }) {
  const Icon = source === "chatgpt" ? BotIcon : source === "dc-bridge" ? TerminalIcon : PlugIcon;
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      {historySourceLabel(source)}
    </span>
  );
}
type HistoryFilter =
  | "all"
  | "detailed"
  | "legacy"
  | "commands"
  | "files"
  | "errors"
  | "jobs"
  | "notes";
function matchesHistoryFilter(event: HistoryEvent, filter: HistoryFilter) {
  const name = event.tool ?? "";
  if (filter === "all") return true;
  if (filter === "detailed") return event.kind === "tool" && hasHistoryDetails(event);
  if (filter === "legacy") return event.kind === "tool" && !hasHistoryDetails(event);
  if (filter === "notes") return event.kind !== "tool";
  if (filter === "commands")
    return (
      /process|command/.test(name) ||
      event.execution?.kind === "command" ||
      Boolean(event.response?.commandResult || event.execution?.commandResult)
    );
  if (filter === "files")
    return (
      /file|edit_block|snapshot|submit_result|checkpoint/.test(name) ||
      Boolean(event.execution?.fileActivity?.changes.length || event.response?.batchOutcome)
    );
  if (filter === "errors")
    return (
      ["failed", "interrupted"].includes(event.status) ||
      ["failed", "blocked", "rejected", "cancelled"].includes(
        String(event.execution?.phase ?? event.response?.phase),
      )
    );
  return typeof event.response?.id === "string" && typeof event.response?.phase === "string";
}
function HistoryEventRow({ event }: { event: HistoryEvent }) {
  const status = historyStatus[event.status];
  const StatusIcon = status.icon;
  if (event.kind === "tool") {
    const duration = event.finished === null ? null : Math.max(0, event.finished - event.created);
    const request = event.request;
    const tool = event.tool ?? "";
    const goal = typeof request?.goal === "string" ? request.goal : null;
    const isProcess = /process|command/.test(tool) || event.execution?.kind === "command";
    const isFile = /file|edit_block|snapshot/.test(tool);
    const isEdit = /edit|write|delete|move|apply|create|submit_result/.test(tool);
    const isError = matchesHistoryFilter(event, "errors");
    const EventIcon = isError
      ? CircleAlertIcon
      : isProcess
        ? TerminalIcon
        : isFile
          ? isEdit
            ? FilePenLineIcon
            : FileSearchIcon
          : ActivityIcon;
    const eventLabel = /read_process_output/.test(tool)
      ? "Read process output"
      : /interact_with_process/.test(tool)
        ? "Process input"
        : /start_process|run_command/.test(tool)
          ? "Run command"
          : /force_terminate|kill_process/.test(tool)
            ? "Stop process"
            : isFile
              ? isEdit
                ? "File change"
                : "File access"
              : isProcess
                ? "Process activity"
                : "Tool call";
    const target = [request?.file, request?.path, request?.file_path].find(
      (value): value is string => typeof value === "string",
    );
    const command =
      typeof request?.command === "string"
        ? request.command
        : typeof request?.program === "string"
          ? [request.program, ...(Array.isArray(request.args) ? request.args : [])]
              .map(String)
              .join(" ")
          : null;
    const runtime = event.execution ?? event.response;
    const output = runtime?.commandResult as
      | {
          stdoutPreview?: string;
          stderrPreview?: string;
          exitCode?: number | null;
          status?: string;
        }
      | undefined;
    const dcOutput = runtime?.dcResult as
      | { outputPreview?: string; pid?: number; exitCode?: number | null; status?: string }
      | undefined;
    const jobPhase =
      event.execution?.phase ??
      (typeof event.response?.phase === "string" ? event.response.phase : undefined);
    return (
      <div className="flex min-w-0 items-start gap-2 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
        <span
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground",
            isError && "text-destructive-foreground",
          )}
        >
          <EventIcon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-semibold">{eventLabel}</span>
            <span className={cn("inline-flex items-center gap-1 text-2xs", status.color)}>
              <StatusIcon
                aria-hidden="true"
                className={cn(
                  "size-3 shrink-0",
                  event.status === "running" && "motion-safe:animate-spin",
                )}
              />
              {status.label}
            </span>
            {!hasHistoryDetails(event) && (
              <Badge
                variant="secondary"
                title="Only tool metadata was recorded; detailed payloads are unavailable."
              >
                Legacy log
              </Badge>
            )}
            <span className="ml-auto text-2xs tabular-nums text-muted-foreground">
              {historyEventTime.format(event.created)}
            </span>
          </div>
          <p className="mt-0.5 break-all font-mono text-2xs text-muted-foreground">
            {event.tool ?? "Unknown tool"}
            {duration === null
              ? ""
              : duration < 1000
                ? ` · ${duration} ms`
                : ` · ${(duration / 1000).toFixed(1)} s`}
          </p>
          {goal && (
            <div className="mt-2 min-w-0 rounded-md border border-border/60 bg-background/50 px-2.5 py-2">
              <p className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                <BotIcon className="size-3" /> Goal from MCP client
              </p>
              <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words text-xs [overflow-wrap:anywhere]">
                {goal}
              </p>
            </div>
          )}
          {target && !command && (
            <div className="mt-2 break-all rounded-md bg-muted/40 px-2.5 py-2 font-mono text-xs">
              {target}
            </div>
          )}
          {command && (
            <div className="mt-2 min-w-0 rounded-md bg-muted/40 px-2.5 py-2">
              <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                <TerminalIcon className="size-3" /> Command
              </div>
              <code className="block max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs [overflow-wrap:anywhere]">
                {command}
              </code>
              {typeof request?.cwd === "string" && (
                <p className="mt-1 break-all text-2xs text-muted-foreground">cwd: {request.cwd}</p>
              )}
            </div>
          )}
          {(output || dcOutput?.outputPreview !== undefined) && (
            <details open className="mt-2 min-w-0 rounded-md border border-border/60">
              <summary className="cursor-pointer px-2 py-1.5 text-xs font-medium">
                Terminal output
                {typeof (output?.exitCode ?? dcOutput?.exitCode) === "number"
                  ? " · exit " + (output?.exitCode ?? dcOutput?.exitCode)
                  : ""}
                {dcOutput?.status ? " · " + dcOutput.status : ""}
              </summary>
              <div className="space-y-2 px-2 pb-2">
                {dcOutput?.pid !== undefined && (
                  <p className="text-2xs text-muted-foreground">PID: {dcOutput.pid}</p>
                )}
                {(
                  [
                    ["stdout", output?.stdoutPreview],
                    ["stderr", output?.stderrPreview],
                    ["DC output", dcOutput?.outputPreview],
                  ] as const
                ).map(
                  ([label, value]) =>
                    typeof value === "string" && (
                      <div key={label}>
                        <p className="text-2xs text-muted-foreground">{label}</p>
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 text-xs [overflow-wrap:anywhere]">
                          {value || "(empty)"}
                        </pre>
                      </div>
                    ),
                )}
              </div>
            </details>
          )}
          {jobPhase && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="secondary">Job: {jobPhase}</Badge>
              {event.execution?.fileActivity?.changes.length ? (
                <span className="text-muted-foreground">
                  {event.execution?.fileActivity?.changes.length} observed file changes
                </span>
              ) : null}
              {event.execution?.checkpointId && (
                <span className="break-all text-muted-foreground">
                  Checkpoint: {event.execution.checkpointId}
                </span>
              )}
            </div>
          )}
          {event.execution?.observedFinishedAt && (
            <p className="mt-2 text-xs text-muted-foreground">
              Job finished {observedDate(event.execution.observedFinishedAt)}
              {event.execution.recoveryState
                ? " · " + observedLabel(event.execution.recoveryState)
                : ""}
            </p>
          )}
          {Boolean(event.execution?.agentProgress?.length) && (
            <details className="mt-2 min-w-0 rounded-md border border-border/60 p-2">
              <summary className="cursor-pointer text-xs font-medium">
                Agent execution progress · {event.execution?.agentProgress?.length} steps
              </summary>
              <ObservationProgressRows progress={event.execution?.agentProgress ?? []} />
            </details>
          )}
          {event.execution?.fileActivity && (
            <details
              open={event.execution.fileActivity.changes.length > 0}
              className="mt-2 min-w-0 rounded-md border border-border/60 bg-background/40"
            >
              <summary className="cursor-pointer px-2 py-1.5 text-xs font-medium">
                File changes · {event.execution.fileActivity.changes.length}
              </summary>
              <div className="space-y-2 px-2 pb-2">
                <p className="text-2xs text-muted-foreground">
                  Observed during execution · {event.execution.fileActivity.scope}
                  {event.execution.fileActivity.limited ? " · Partial coverage" : ""}
                </p>
                {event.execution.fileActivity.changes.map((change) => (
                  <div className="min-w-0 rounded-md border border-border/60 p-2" key={change.file}>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="min-w-0 flex-1 break-all font-mono">{change.file}</span>
                      <Badge variant="secondary">{change.status}</Badge>
                      {change.added !== undefined && (
                        <span className="text-success-foreground">+{change.added}</span>
                      )}
                      {change.removed !== undefined && (
                        <span className="text-destructive-foreground">−{change.removed}</span>
                      )}
                    </div>
                    {change.diff && (
                      <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/40 p-2 font-mono text-xs">
                        {change.diff.split("\n").map((line, index) => (
                          <span
                            key={index}
                            className={cn(
                              "block",
                              line.startsWith("+") && "text-success-foreground",
                              line.startsWith("-") && "text-destructive-foreground",
                            )}
                          >
                            {line}
                          </span>
                        ))}
                      </pre>
                    )}
                    {change.diffOmitted && (
                      <p className="mt-1 text-2xs text-muted-foreground">
                        Diff omitted (sensitive, binary or size limit).
                      </p>
                    )}
                    {change.truncated && (
                      <p className="mt-1 text-2xs text-muted-foreground">Bounded diff preview.</p>
                    )}
                  </div>
                ))}
                {!event.execution.fileActivity.changes.length && (
                  <p className="text-xs text-muted-foreground">No eligible changes observed.</p>
                )}
              </div>
            </details>
          )}
          {(event.request || event.response || event.execution) && (
            <details className="mt-2 min-w-0 rounded-md border border-border/60 bg-background/40">
              <summary className="cursor-pointer px-2 py-1.5 text-xs font-medium text-muted-foreground">
                Request / response details
              </summary>
              <div className="space-y-2 px-2 pb-2">
                {(
                  [
                    ["Received from MCP client", event.request],
                    ["Returned to MCP client", event.response],
                    ["Actual runtime result (local)", event.execution],
                  ] as const
                ).map(
                  ([label, detail]) =>
                    detail && (
                      <div key={label} className="min-w-0 space-y-1">
                        <p className="text-xs font-medium">{label}</p>
                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/50 p-2 text-xs [overflow-wrap:anywhere]">
                          {JSON.stringify(detail, null, 2)}
                        </pre>
                      </div>
                    ),
                )}
              </div>
            </details>
          )}
        </div>
      </div>
    );
  }
  const user = event.kind === "user";
  const Icon = user ? UserRoundIcon : event.kind === "assistant" ? BotIcon : StickyNoteIcon;
  const label = user ? "User" : event.kind === "assistant" ? "Assistant" : "Saved note";
  return (
    <div className={cn("flex min-w-0 items-start gap-2.5", user && "flex-row-reverse")}>
      <span
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-full",
          user ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
        )}
      >
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <div className={cn("min-w-0 max-w-[calc(100%-2.625rem)]", user && "text-right")}>
        <div
          className={cn("mb-1 flex flex-wrap items-center gap-2 text-xs", user && "justify-end")}
        >
          <span className="font-medium">{label}</span>
          <span className="text-2xs text-muted-foreground">· Saved</span>
          <span className="text-2xs text-muted-foreground">
            {historyTime.format(event.created)}
          </span>
        </div>
        <p
          className={cn(
            "whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2.5 text-left text-sm leading-relaxed [overflow-wrap:anywhere]",
            user
              ? "rounded-tr-sm bg-primary/8 text-foreground dark:bg-primary/12"
              : "rounded-tl-sm bg-muted/55 text-foreground",
          )}
        >
          {event.text}
        </p>
      </div>
    </div>
  );
}
function ConversationPanel(p: HistoryContext) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<HistoryRow["source"] | "all">("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [before, setBefore] = useState<number | undefined>();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [activityFilter, setActivityFilter] = useState<HistoryFilter>("all");
  const [destination, setDestination] = useState("");
  const [noteSeq, setNoteSeq] = useState("");
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [mobileList, setMobileList] = useState(true);
  const timelineRef = useRef<HTMLDivElement>(null);
  const followTop = useRef(true);
  const list = useHistoryData<HistoryRow[]>(
    p,
    "conversation-list",
    { query: filter, includeArchived },
    true,
    autoRefresh,
  );
  const rows = (list.data ?? []).filter(
    (row) => sourceFilter === "all" || row.source === sourceFilter,
  );
  const selectedId = rows.some((row) => row.id === selected) ? selected : (rows[0]?.id ?? null);
  const selectedRow = rows.find((row) => row.id === selectedId);
  const pageBefore = selectedId === selected ? before : undefined;
  const page = useHistoryData<HistoryPage | null>(
    p,
    "conversation-get",
    { id: selectedId, before: pageBefore },
    selectedId !== null,
    autoRefresh && pageBefore === undefined,
  );
  const destinations = useHistoryData<HistoryRow[]>(
    p,
    "conversation-list",
    { includeArchived: true },
    handoffOpen,
    false,
  );
  const selectedPage = page.data?.conversation.id === selectedId ? page.data : undefined;
  // Keep the history API's chronological ordering and pagination contract intact.
  const visibleEvents = (selectedPage?.events ?? [])
    .filter((event) => matchesHistoryFilter(event, activityFilter))
    .reverse();
  const newestSeq = visibleEvents[0]?.seq;
  const scrollToLatest = useCallback(() => {
    followTop.current = true;
    timelineRef.current?.scrollTo({ top: 0 });
  }, []);
  useEffect(scrollToLatest, [selectedId, pageBefore, activityFilter, scrollToLatest]);
  useEffect(() => {
    if (followTop.current) timelineRef.current?.scrollTo({ top: 0 });
  }, [newestSeq]);
  const jumpToLatest = () => {
    setBefore(undefined);
    setActivityFilter("all");
    scrollToLatest();
    p.refresh();
  };
  const resetSelection = () => {
    setBefore(undefined);
    setDestination("");
    setNoteSeq("");
    setCopyStatus("");
    setHandoffOpen(false);
  };
  const select = (id: string) => {
    setSelected(id);
    resetSelection();
    setMobileList(false);
  };
  const search = (value: string) => {
    setFilter(value.trim());
    resetSelection();
    setMobileList(true);
  };
  const localAction = async (operation: string, params: Record<string, unknown>, clear = false) => {
    if (mutating) return;
    setMutating(true);
    try {
      const response = await p.run("manager", { operation, params });
      if (!response.cancelled) {
        if (clear) {
          setSelected(null);
          setMobileList(true);
        }
        resetSelection();
        p.refresh();
      }
    } catch (error) {
      p.report(error);
    } finally {
      setMutating(false);
    }
  };
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(label + " copied");
    } catch (error) {
      p.report(error);
    }
  };
  return (
    <section className="@container/history min-w-0 space-y-3" aria-labelledby="mcp-history-heading">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="min-w-0">
          <h2 id="mcp-history-heading" className="text-base font-semibold tracking-tight">
            MCP conversations
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Browse local conversation history and tool activity.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span
              className={cn(
                "size-1.5 rounded-full",
                autoRefresh ? "bg-success" : "bg-muted-foreground/50",
              )}
              aria-hidden="true"
            />
            <Switch
              aria-label="Live refresh (5s)"
              checked={autoRefresh}
              onCheckedChange={setAutoRefresh}
            />
            Live
          </label>
          <Popover>
            <PopoverTrigger
              render={
                <Button size="icon-sm" variant="ghost-muted" aria-label="About MCP history" />
              }
            >
              <InfoIcon />
            </PopoverTrigger>
            <PopoverPopup align="end" width="md" padding="compact">
              <div className="space-y-2 px-2 py-2 text-xs leading-relaxed text-muted-foreground">
                <p>
                  History is stored locally for up to 30 days. Live refresh checks for new events
                  every five seconds.
                </p>
                <p>
                  Tool names, outcomes, notes, bounded local request/result previews and observed
                  file changes are saved. Diff previews omit sensitive or oversized text. Commands
                  use bounded Git or directory snapshots; explicit file targets are tracked
                  directly. Secret filtering is best effort. Avoid credentials in commands or
                  output.
                </p>
                <p>OAuth histories remain isolated unless a local note handoff is approved.</p>
              </div>
            </PopoverPopup>
          </Popover>
        </div>
      </div>
      <div className="grid min-w-0 overflow-hidden rounded-xl border border-border/70 bg-card/50 @min-[700px]/history:grid-cols-[minmax(14rem,0.78fr)_minmax(0,2fr)]">
        <aside
          className={cn(
            "min-w-0 border-border/60 bg-muted/20 @min-[700px]/history:block @min-[700px]/history:border-r",
            !mobileList && selectedId ? "hidden" : "block",
          )}
        >
          <div className="space-y-3 border-b border-border/60 p-3">
            <form
              className="flex min-w-0 items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                search(query);
              }}
            >
              <InputGroup className="min-w-0 flex-1">
                <InputGroupAddon>
                  <SearchIcon aria-hidden="true" className="text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Search conversations"
                  placeholder="Search history…"
                  maxLength={200}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {(query || filter) && (
                  <InputGroupAddon align="inline-end">
                    <Button
                      aria-label="Clear"
                      size="icon-xs"
                      variant="ghost-muted"
                      onClick={() => {
                        setQuery("");
                        search("");
                      }}
                    >
                      <XIcon />
                    </Button>
                  </InputGroupAddon>
                )}
              </InputGroup>
              <Button type="submit" size="icon-sm" variant="outline" aria-label="Search">
                <SearchIcon />
              </Button>
            </form>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {list.data === undefined ? "Conversations" : rows.length + " conversations"}
              </span>
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Switch
                  aria-label="Archived"
                  checked={includeArchived}
                  onCheckedChange={(value) => {
                    setIncludeArchived(value);
                    resetSelection();
                  }}
                />
                Archived
              </label>
            </div>
            <Choice
              label="Filter by source"
              value={sourceFilter}
              onChange={(value) => {
                setSourceFilter(value as typeof sourceFilter);
                resetSelection();
              }}
              options={[
                ["all", "All sources"],
                ["chatgpt", "ChatGPT"],
                ["dc-bridge", "DC Bridge"],
                ["mcp", "MCP client"],
              ]}
            />
          </div>
          <nav
            aria-label="Conversation list"
            className="max-h-[22rem] min-w-0 overflow-y-auto p-2 @min-[700px]/history:max-h-[37rem] [scrollbar-gutter:stable]"
          >
            {list.data === undefined ? (
              <Empty>
                {list.failed ? "History unavailable. Refresh to retry." : "Loading history…"}
              </Empty>
            ) : rows.length === 0 ? (
              <div className="px-3 py-10 text-center text-xs text-muted-foreground">
                <MessagesSquareIcon aria-hidden="true" className="mx-auto mb-2 size-6 opacity-60" />
                {filter || sourceFilter !== "all"
                  ? "No matching conversations."
                  : "No conversations yet."}
              </div>
            ) : (
              rows.map((row, i) => (
                <div key={row.id}>
                  {(i === 0 ||
                    historyDate.format(rows[i - 1]!.updated) !==
                      historyDate.format(row.updated)) && (
                    <div className="px-2 pt-3 pb-1.5 text-2xs font-medium text-muted-foreground">
                      {historyDate.format(row.updated)}
                    </div>
                  )}
                  <button
                    type="button"
                    aria-pressed={selectedId === row.id}

                    className={cn(
                      "mb-0.5 flex w-full min-w-0 items-start gap-2 rounded-lg border border-transparent px-2.5 py-2.5 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selectedId === row.id && "border-primary/20 bg-primary/8 dark:bg-primary/12",
                    )}
                    onClick={() => select(row.id)}
                  >
                    <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-background/80 text-muted-foreground">
                      <MessageSquareIcon
                        aria-hidden="true"
                        className={cn("size-3.5", selectedId === row.id && "text-primary")}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {row.title ?? "MCP conversation"}
                      </span>
                      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <HistorySource source={row.source} />
                        {row.archived !== 0 && (
                          <ArchiveIcon
                            aria-label="Archived"
                            className="size-3 text-muted-foreground"
                          />
                        )}
                      </span>
                      <span className="mt-1 flex items-center justify-between gap-1 text-2xs tabular-nums text-muted-foreground">
                        <span>
                          {row.eventCount} {row.eventCount === 1 ? "event" : "events"}
                        </span>
                        <span>{historyTime.format(row.updated)}</span>
                      </span>
                    </span>
                  </button>
                </div>
              ))
            )}
          </nav>
          <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-2 text-2xs text-muted-foreground">
            <span>Local history · 30 days</span>
            <span>Up to 100 results</span>
          </div>
        </aside>
        <div
          className={cn(
            "min-w-0 flex-col @min-[700px]/history:flex",
            mobileList && rows.length > 0 ? "hidden" : "flex",
          )}
        >
          {!selectedId ? (
            <div className="grid min-h-[20rem] place-items-center p-6 text-center text-sm text-muted-foreground">
              <div>
                <MessagesSquareIcon aria-hidden="true" className="mx-auto mb-3 size-9 opacity-50" />
                <p className="font-medium text-foreground">No conversation selected</p>
                <p className="mt-1 text-xs">Select a conversation to view its timeline.</p>
              </div>
            </div>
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
              <header className="flex min-w-0 items-start gap-2 border-b border-border/60 px-4 py-3">
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  className="@min-[700px]/history:hidden"
                  aria-label="Back to conversations"
                  onClick={() => setMobileList(true)}
                >
                  <PanelLeftIcon />
                </Button>
                <div className="min-w-0 flex-1">
                  <h3 className="break-words text-sm font-semibold tracking-tight [overflow-wrap:anywhere]">
                    {selectedPage.conversation.title ?? "MCP conversation"}
                  </h3>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <HistorySource source={selectedPage.conversation.source} />
                    <span className="text-2xs text-muted-foreground">
                      · {selectedRow?.eventCount ?? selectedPage.events.length} events
                    </span>
                    {selectedPage.conversation.archived !== 0 && (
                      <Badge variant="secondary">Archived</Badge>
                    )}
                  </div>
                </div>
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label="Copy ID"

                  onClick={() => void copy(selectedPage.conversation.id, "Conversation ID")}
                >
                  <CopyIcon />
                </Button>
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="ghost-muted"
                        aria-label="Conversation actions"
                        disabled={mutating}
                      />
                    }
                  >
                    <EllipsisIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem
                      onClick={() => void copy(JSON.stringify(selectedPage, null, 2), "Page JSON")}
                    >
                      <FileJsonIcon />
                      Copy page JSON
                    </MenuItem>
                    <MenuItem
                      onClick={() => {
                        const url = URL.createObjectURL(
                          new Blob([JSON.stringify(selectedPage, null, 2)], {
                            type: "application/json",
                          }),
                        );
                        const link = document.createElement("a");
                        link.href = url;
                        link.download =
                          "mcp-history-" + selectedPage.conversation.id.slice(0, 12) + ".json";
                        link.click();
                        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                      }}
                    >
                      <FileJsonIcon />
                      Export page JSON
                    </MenuItem>
                    <MenuItem
                      onClick={() => {
                        setSelected(selectedId);
                        setNoteSeq("");
                        setDestination("");
                        setHandoffOpen(true);
                      }}
                      disabled={!selectedPage.events.some((event) => event.text !== null)}
                    >
                      <ArrowUpRightIcon />
                      Handoff note…
                    </MenuItem>
                    <MenuItem
                      onClick={() =>
                        void localAction(
                          "conversation-archive",
                          { id: selectedId, archived: !selectedPage.conversation.archived },
                          true,
                        )
                      }
                    >
                      {selectedPage.conversation.archived ? (
                        <ArchiveRestoreIcon />
                      ) : (
                        <ArchiveIcon />
                      )}
                      {selectedPage.conversation.archived ? "Unarchive" : "Archive"}
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      variant="destructive"
                      onClick={() =>
                        void localAction("conversation-delete", { id: selectedId }, true)
                      }
                    >
                      <Trash2Icon />
                      Delete history…
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </header>
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex items-center justify-between gap-2 px-4 pt-3 text-2xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Clock3Icon className="size-3" aria-hidden="true" />
                    {pageBefore === undefined
                      ? "Latest activity · Newest first"
                      : "Older activity · Newest first"}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <span role="status">{copyStatus}</span>
                    <Button size="xs" variant="outline" onClick={jumpToLatest}>
                      <ChevronUpIcon /> Jump to latest
                    </Button>
                  </div>
                </div>
                <div className="px-4 pt-2">
                  <Choice
                    label="Filter activity"
                    value={activityFilter}
                    onChange={(value) => setActivityFilter(value as HistoryFilter)}
                    options={[
                      ["all", "All activity"],
                      ["detailed", "Detailed logs"],
                      ["legacy", "Legacy logs"],
                      ["commands", "Commands"],
                      ["files", "Files"],
                      ["errors", "Errors"],
                      ["jobs", "Jobs"],
                      ["notes", "Notes"],
                    ]}
                  />
                </div>
                <div
                  aria-label="Conversation timeline"
                  ref={timelineRef}
                  onScroll={(event) => {
                    followTop.current = event.currentTarget.scrollTop < 24;
                  }}
                  className="max-h-[35rem] min-h-[18rem] min-w-0 flex-1 space-y-4 overflow-y-auto px-3 py-4 @min-[700px]/history:px-5 [scrollbar-gutter:stable]"
                >
                  {visibleEvents.length === 0 ? (
                    <Empty>
                      {activityFilter === "all"
                        ? "No recorded events."
                        : "No matching activity on this page."}
                    </Empty>
                  ) : (
                    visibleEvents.map((event, i) => (
                      <div key={event.seq} className="min-w-0">
                        {(i === 0 ||
                          historyDate.format(visibleEvents[i - 1]!.created) !==
                            historyDate.format(event.created)) && (
                          <div className="mb-4 flex items-center gap-3 text-2xs text-muted-foreground">
                            <span className="h-px flex-1 bg-border/70" />
                            <span>{historyDate.format(event.created)}</span>
                            <span className="h-px flex-1 bg-border/70" />
                          </div>
                        )}
                        <HistoryEventRow event={event} />
                      </div>
                    ))
                  )}
                </div>
              </div>
              <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5">
                <span className="text-2xs text-muted-foreground">
                  Read-only timeline · {visibleEvents.length} / {selectedPage.events.length} shown
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={selectedPage.nextBefore === null}
                    onClick={() => {
                      setSelected(selectedId);
                      setBefore(selectedPage.nextBefore ?? undefined);
                      setNoteSeq("");
                    }}
                  >
                    <ChevronDownIcon />
                    Older events
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={pageBefore === undefined}
                    onClick={() => {
                      setBefore(undefined);
                      setNoteSeq("");
                      scrollToLatest();
                    }}
                  >
                    <ChevronUpIcon />
                    Latest events
                  </Button>
                </div>
              </footer>
              <Dialog
                open={handoffOpen}
                onOpenChange={(open) => {
                  if (!mutating) setHandoffOpen(open);
                }}
              >
                <DialogPopup>
                  <DialogHeader>
                    <DialogTitle>Handoff note</DialogTitle>
                    <DialogDescription>
                      Copy one saved note to another conversation. This requires local approval and
                      never transfers permissions or tool output.
                    </DialogDescription>
                  </DialogHeader>
                  <DialogPanel>
                    <div className="space-y-3">
                      <Field label="Source note">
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
                      </Field>
                      <Field label="Destination conversation">
                        <Choice
                          label="Destination conversation"
                          value={destination}
                          onChange={setDestination}
                          options={[
                            ["", "Select destination"],
                            ...(destinations.data ?? [])
                              .filter((row) => row.id !== selectedId)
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
                      </Field>
                      <div className="flex justify-end gap-2 pt-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={mutating}
                          onClick={() => setHandoffOpen(false)}
                        >
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          disabled={!noteSeq || !destination || mutating}
                          onClick={() =>
                            void localAction("conversation-handoff", {
                              sourceId: selectedId,
                              destinationId: destination,
                              seq: Number(noteSeq),
                            })
                          }
                        >
                          Approve note handoff
                        </Button>
                      </div>
                    </div>
                  </DialogPanel>
                </DialogPopup>
              </Dialog>
            </>
          )}
        </div>
      </div>
      {list.failed && list.data !== undefined && (
        <p className="text-xs text-warning-foreground">
          Live refresh failed. Showing the last saved list.
        </p>
      )}
    </section>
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
            Runtime & Workspace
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
    <SettingsSection id="mcp-access-gateway" title="Access Gateway">
      <SettingsRow
        title="Native MCP"
        description={
          data?.endpoint ?? "Direct OAuth connection through the existing SAH MCP server."
        }
        control={<Badge variant="secondary">Native</Badge>}
      />
      <SettingsRow
        title="Desktop Commander Bridge"
        description="Use the existing DC connection to invoke the same local SAH MCP tools."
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
              After signing in, select the SAH Desktop Commander Bridge session under Remote access
              and grant the desired Harness access. DC can then run:
            </Text>
            <Details value={data.command + " tools list"} />
            <Details value={data.command + " call t3_harness_list '{}'"} />
          </>
        )}
        <Text>
          Both routes use the same SAH runtime. MCP Driven supports multiple individually approved
          workspace grants. A saved credential is not proof of a live OAuth session. Disabling the
          bridge removes its local credential; revoke its OAuth session in Connections separately.
        </Text>
      </Box>
    </SettingsSection>
  );
}
function RemoteAccessPanel(p: ContextProps) {
  const [state, setState] = useState<Runtime | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [client, setClient] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const actionLock = useRef(false);
  useEffect(() => {
    let live = true,
      polling = false;
    const refresh = async () => {
      if (polling || actionLock.current) return;
      polling = true;
      try {
        const r = await p.run("status");
        if (live) setState((r.state as Runtime | undefined) ?? null);
      } catch {
        if (live) setState(null);
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1800);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [p.run]);
  const action = async (a: string, input: Record<string, unknown> = {}) => {
    const interrupt = a === "revoke" && input.id === undefined;
    if (actionLock.current && !interrupt) return;
    if (!interrupt) {
      actionLock.current = true;
      setActionBusy(true);
    }
    try {
      const r = await p.run(a, input);
      if (r.state) setState(r.state as Runtime);
      if (a === "clients") {
        const next = (r.clients ?? []) as Client[];
        setClients(next);
        setClient((old) => (next.some((c) => c.id === old) ? old : ""));
      }
      if (a === "grant" || a === "grant-full-access" || a === "revoke") p.refresh();
    } catch (e) {
      p.report(e);
    } finally {
      if (!interrupt) {
        actionLock.current = false;
        setActionBusy(false);
      }
    }
  };
  const grants =
    state?.config?.remoteGrants ??
    (state?.config?.remoteSession
      ? [{ id: state.config.remoteSession, accessMode: state.config.accessMode }]
      : []);
  const selected = clients.find((c) => c.id === client);
  return (
    <SettingsSection id="mcp-remote-access" title="MCP workspace access">
      <SettingsRow
        title="Current grant"
        description={
          grants.length
            ? `${grants.length} active OAuth workspace grant${grants.length === 1 ? "" : "s"}`
            : "Not configured"
        }
        control={
          <Badge variant={state?.config?.remoteSession ? "success" : "secondary"}>
            {grants.length ? "Active" : "Not granted"}
          </Badge>
        }
      />
      <Box>
        <Text>
          {state?.config?.root ?? "Choose and save a workspace in Runtime & Workspace first."}
        </Text>
        <Button size="sm" variant="outline" onClick={() => p.go("runtime")}>
          Configure workspace
        </Button>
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
            Revoke all access
          </Button>
        </Buttons>
        {grants.map((g) => {
          const session = clients.find((c) => c.id === g.id);
          return (
            <SettingsRow
              key={g.id}
              title={session?.label ?? `OAuth session ${g.id.slice(0, 8)}`}
              description={
                g.accessMode === "full-access"
                  ? "Full Access · live app grant"
                  : session?.supervised === false
                    ? "Read only"
                    : "Supervised"
              }
              control={
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={actionBusy || !!state?.active}
                  onClick={() => void action("revoke", { id: g.id })}
                >
                  Revoke
                </Button>
              }
            />
          );
        })}
        <Field label="OAuth client">
          <Choice
            label="OAuth client"
            value={client}
            onChange={setClient}
            options={[
              ["", "Select a session"],
              ...clients.map(
                (c) =>
                  [
                    c.id,
                    c.label +
                      (c.fullAccess
                        ? " · Full Access eligible"
                        : c.supervised === false
                          ? " · Read only"
                          : " · Supervised") +
                      " · " +
                      c.id.slice(0, 8),
                  ] as const,
              ),
            ]}
          />
        </Field>
        <Buttons>
          <Button
            size="sm"
            disabled={
              actionBusy ||
              !state?.config ||
              !client ||
              !clients.some((c) => c.id === client) ||
              !!state.active
            }
            onClick={() => void action("grant", { id: client })}
          >
            {selected?.supervised === false ? "Grant workspace (read only)" : "Grant supervised"}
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
          Each MCP Driven client has its own grant. Full Access requires a Full Access OAuth session
          and native confirmation; read-only clients cannot be promoted here. Full Access can run
          commands and modify files with OS permissions. Changes to the shared workspace affect all
          clients.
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
      if (a === "configure") setKey("");
      if (a === "configure") p.refresh();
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
      <SettingsSection title="Remote execution access">
        <SettingsRow
          title="Current grant"
          description={state?.config?.accessMode ?? "Not configured"}
          control={
            <Button size="sm" variant="outline" onClick={() => p.go("mcp")}>
              Manage in Connections
            </Button>
          }
        />
      </SettingsSection>
      {state?.scheduler && (
        <SettingsSection title="Automatic execution">
          <SettingsRow
            title="Scheduler"
            description={
              state.scheduler.error ??
              (state.scheduler.state === "stalled"
                ? "No recent scheduler heartbeat. Check the local runtime before resubmitting."
                : state.scheduler.lastTickAt
                  ? "Last heartbeat: " + new Date(state.scheduler.lastTickAt).toLocaleTimeString()
                  : "Waiting for the first heartbeat.")
            }
            control={
              <Badge
                variant={
                  ["authorization-unavailable", "dispatch-error", "stalled"].includes(
                    state.scheduler.state,
                  )
                    ? "secondary"
                    : state.scheduler.state === "idle" || state.scheduler.state === "running"
                      ? "success"
                      : "secondary"
                }
              >
                {state.scheduler.state.replaceAll("-", " ")}
              </Badge>
            }
          />
          <SettingsRow
            title="Pending automatic stages"
            description={
              state.scheduler.oldestQueuedAt
                ? "Oldest queued: " + new Date(state.scheduler.oldestQueuedAt).toLocaleString()
                : "No queued automatic request."
            }
            control={<Badge variant="secondary">{state.scheduler.pendingCount}</Badge>}
          />
          {state.scheduler.staleQueuedCount > 0 && (
            <Box>
              <Text>
                {state.scheduler.staleQueuedCount} queued request(s) belong to an old grant and
                cannot be replayed.
              </Text>
            </Box>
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
              {job.recoveryState && (
                <Badge variant="outline">{job.recoveryState.replaceAll("_", " ")}</Badge>
              )}
              <span className="text-sm font-medium">{job.goal}</span>
            </div>
            <Text>
              Review exact request, source, plan and proposed changes below before approving.
            </Text>
            <Details value={job} />
            {job.recoveryState === "needs_reconciliation" && (
              <Text>
                Inspect possible side effects before starting new work. This job will not replay
                automatically.
              </Text>
            )}
            <Buttons>
              {job.recoveryState === "needs_reapproval" && typeof job.revision === "number" && (
                <Button
                  size="sm"
                  disabled={
                    actionBusy ||
                    !!state?.active ||
                    !(
                      state?.config?.remoteGrants ??
                      (state?.config?.remoteSession
                        ? [{ id: state.config.remoteSession, accessMode: state.config.accessMode }]
                        : [])
                    ).some((g) => g.id === job.owner && g.accessMode === "full-access")
                  }
                  onClick={() =>
                    void action("resume-unstarted", { id: job.id, expectedRevision: job.revision })
                  }
                >
                  Reapprove and resume
                </Button>
              )}
              {["needs_reapproval", "needs_reconciliation"].includes(job.recoveryState ?? "") &&
                typeof job.revision === "number" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionBusy || !!state?.active}
                    onClick={() =>
                      void action("acknowledge-recovery", {
                        id: job.id,
                        expectedRevision: job.revision,
                      })
                    }
                  >
                    Close review without replay
                  </Button>
                )}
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
/** Same local IPC-backed history as Settings, without navigating away from the current thread. */
export function McpHistoryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const report = useCallback(
    (e: unknown) => setError(e instanceof Error ? e.message : "MCP history operation failed."),
    [],
  );
  const run = useCallback(async (action: string, input: Record<string, unknown> = {}) => {
    const bridge = window.desktopBridge?.agentManager;
    if (!bridge) throw Error("MCP history is available in the local SAH desktop app.");
    const result = await bridge({ action, input });
    if (!result.ok) throw Error(result.message ?? "Local operation refused.");
    return result;
  }, []);
  const read = useCallback(
    async <T,>(operation: string, params: Record<string, unknown> = {}) => {
      void revision;
      return (await run("manager", { operation, params })).data as T;
    },
    [run, revision],
  );
  const refresh = useCallback(() => {
    setError("");
    setRevision((n) => n + 1);
  }, []);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-h-[88dvh] max-w-[min(1100px,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>MCP History</DialogTitle>
          <DialogDescription>
            Review MCP conversations, tool calls, commands and file activity.
          </DialogDescription>
          <div>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                onOpenChange(false);
                void navigate({ to: "/settings/agent-manager", search: { tab: "checkpoints" } });
              }}
            >
              <HistoryIcon /> Review checkpoints
            </Button>
          </div>
        </DialogHeader>
        <DialogPanel className="min-w-0">
          {error && (
            <p role="alert" className="mb-2 break-words text-sm text-destructive-foreground">
              {error}
            </p>
          )}
          {open && <ConversationPanel read={read} run={run} refresh={refresh} report={report} />}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function useAgentManagerContext() {
  const navigate = useNavigate();
  const supported = APP_BASE_NAME === "Sphere Agent Hub" && !!window.desktopBridge?.agentManager;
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
    if (!bridge) throw Error("Agent Manager is available in the SAH desktop app.");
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
    if (isConnectionTab(next)) void navigate({ to: "/settings/connections" });
    else void navigate({ to: "/settings/agent-manager", search: { tab: next } });
  };
  return { supported, overview, busy, error, message, read, change, run, refresh, report, go };
}

export function AgentConnectionsSettings() {
  const context = useAgentManagerContext();
  const { supported, overview, busy, error, message, run, report, refresh, go } = context;
  const [showAdvanced, setShowAdvanced] = useState(() => {
    try {
      return (
        window.location.hash === "#mcp-access-gateway" ||
        window.location.hash === "#mcp-tool-groups" ||
        window.location.hash === "#mcp-diagnostics"
      );
    } catch {
      return false;
    }
  });
  if (!supported) return null;
  const props = overview
    ? { ...context, overview, locked: busy || overview.grantActive || overview.active }
    : null;
  const workspaceName = overview?.root
    ? (overview.root.split(/[\\/]/).filter(Boolean).pop() ?? overview.root)
    : null;
  return (
    <div id="agent-connections" className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">MCP Connections</h2>
          <Text>
            Pair ChatGPT, Claude, or Gemini, grant workspace access, and connect external MCP
            servers.
          </Text>
        </div>
        <Button size="sm" variant="outline" onClick={refresh}>
          <RefreshCwIcon /> Refresh
        </Button>
      </div>
      {overview && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-card/40 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge variant={workspaceName ? "secondary" : "warning"}>
              {workspaceName ? `Workspace: ${workspaceName}` : "No workspace"}
            </Badge>
            <Badge variant={overview.provider === "mcp-driven" ? "info" : "secondary"}>
              {overview.provider === "mcp-driven"
                ? "MCP Driven"
                : overview.provider
                  ? `Provider: ${overview.provider}`
                  : "Provider unset"}
            </Badge>
            <Badge variant={overview.grantActive ? "success" : "secondary"}>
              {overview.grantActive ? "Workspace grant active" : "Not granted"}
            </Badge>
            <Badge variant="outline">
              {overview.counts.servers} MCP {overview.counts.servers === 1 ? "server" : "servers"}
            </Badge>
          </div>
          {(!workspaceName || overview.provider !== "mcp-driven") && (
            <Button size="xs" variant="outline" onClick={() => go("runtime")}>
              Configure workspace
            </Button>
          )}
        </div>
      )}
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
      <div className="space-y-1">
        <p className="px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Step 1 · Pair Web AI &amp; Policy
        </p>
        <McpPairingSection run={run} report={report} />
      </div>
      {props ? (
        <>
          <div className="space-y-1">
            <p className="px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Step 2 · Grant Workspace Access
            </p>
            <RemoteAccessPanel {...props} />
          </div>
          <div className="space-y-1">
            <p className="px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Step 3 · External MCP Servers
            </p>
            <McpPanel {...props} />
          </div>
          <SettingsSection title="Advanced & Legacy">
            <SettingsRow
              title="Tool groups, Desktop Commander Bridge, and diagnostics"
              description="Optional settings for legacy DC Bridge, grouped tool filtering, and connection probes."
              control={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setShowAdvanced((current) => !current)}
                >
                  {showAdvanced ? <ChevronUpIcon /> : <ChevronDownIcon />}
                  {showAdvanced ? "Hide advanced" : "Show advanced"}
                </Button>
              }
            />
          </SettingsSection>
          {showAdvanced && (
            <div className="space-y-4">
              <McpToolGroupsSection run={run} report={report} />
              <AccessGatewayPanel {...props} />
              <DiagnosticsPanel {...props} />
            </div>
          )}
        </>
      ) : (
        <Empty>{error ? "Refresh to retry." : "Loading local MCP connections…"}</Empty>
      )}
    </div>
  );
}
export function AgentManagerSettings({ tab }: { tab: AgentTab }) {
  const { supported, overview, busy, error, message, read, change, run, refresh, report, go } =
    useAgentManagerContext();
  return (
    <SettingsPageContainer width={tab === "conversations" ? "expanded" : "readable"}>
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
            <Empty>Available in the SAH desktop build.</Empty>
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
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => go(overview.active ? "runtime" : "mcp")}
                    >
                      {overview.active ? "Runtime & Workspace" : "Connections"}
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
      return null;
    case "observability":
      return <ObservabilityPanel {...p} />;
    case "runtime":
      return <RuntimePanel {...p} />;
    case "autonomy":
      return <AutonomyPanel {...p} />;
    case "skills":
      return <SkillsPanel {...p} />;
    case "hooks":
      return <HooksPanel {...p} />;
    case "mcp":
      return null;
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
