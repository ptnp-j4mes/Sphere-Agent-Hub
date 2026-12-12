# Sphere Agent Hub

A single-repository, model-free MCP-driven coding harness combining Sphere Agent Hub and the MIT Desktop Commander source. ChatGPT supplies reasoning over MCP; T3 owns policy, workflow, approvals, audit records, validation and local execution.

## Runtime

Open the packaged Sphere Agent Hub app. Its primary local backend owns the MCP server. Electron initializes the Harness journal and embedded Commander core automatically at startup. T3 starts the private native DC worker on the first authorized DC operation, using its packaged pinned runtime. No separate user-started DC command, public DC server, model login or API key is required.

Remote access remains opt-in. In Remote > Dev Relay, enroll this Mac on the authorized HTTPS relay and enable "Start remote automatically with T3". The app waits for its local backend before opening the authenticated reverse connection. The preference is bound to the enrolled host and device ID. Stop disconnects and disables auto-start. Quitting the app disconnects but preserves the opt-in. Invalid preferences fail closed.

In Harness > Standalone Harness, select MCP Driven, a dedicated workspace, and the explicitly authorized OAuth session. Supervised Access retains per-operation approval; Full Access authorizes automatic execution and output sharing for a single active Full Access OAuth client. Existing optional model runtimes and legacy export-folder tools remain compatibility features, not requirements for MCP Driven.

## Full Access (MCP Driven)

Sign in to T3 over MCP OAuth with Full Access. Open Harness > Standalone
Harness, choose and save a dedicated workspace, select MCP Driven, load the
MCP sessions, select the trusted Full Access client and enable Full Access
once. The app automatically advances only new jobs admitted by that grant.
Native DC tools execute and share bounded output without approval dialogs;
single-file/batch Harness tasks still require a client-supplied plan and
proposal, exact source hashes and passing syntax gates. Project commands
execute automatically. MCP requests wait up to 12 seconds for a result;
longer jobs return an ID for polling. The local journal records every task,
with a rolling total limit of 256 records (old terminal Full Access records
may be removed to make room; supervised jobs are retained).

Revoke stops the active task and closes the managed DC worker. Changing
workspace/session/mode invalidates the Full Access epoch. Full Access is
live-app only: quitting or restarting T3 requires enabling it again, and
old queued/running tasks are never replayed. Expired/revoked OAuth grants
are checked against the local server. Neither an MCP tool nor a client
with a lower OAuth access ceiling can enable Full Access. The Dev Relay
still requires its normal authentication.

Full Access removes repeated approval, not the host's OS permissions or
direct-path policy. Shell commands and document rendering run as the local
OS user and can access data and networks beyond the workspace. Only trust
a client with authority to do that. No root escalation, unauthenticated
access, arbitrary host-PID tool, raw security configuration mutation,
or telemetry is enabled by this mode. Completed changes and escaped
descendant processes cannot necessarily be undone by Revoke.

## Source layout and provenance

- apps/desktop: T3 Electron application and native lifecycle.
- apps/server: primary SAH MCP backend.
- integrations/harness: workflow and embedded Commander distribution.
- integrations/relay: self-hosted Dev relay and native reverse connection.
- third_party/desktop-commander: upstream MIT source snapshot at 60ecf19f7849cb08da4fe908fcc9682148bb5bfc, including the adapted build under t3-commander/.
- integrations/desktop-commander: legacy bounded export integration and local test helpers.

The original T3 history is retained. The original repositories are not required at runtime or to rebuild the Commander distribution. Upstream MIT licenses and dependency notices remain in place. The full DC source is retained for development. The embedded Commander core is reproducible from that snapshot. The native DC worker loads the locked Desktop Commander 0.3.4 package handlers through a private adapter, not its public server, cloud client or feedback routes; telemetry is disabled.

## Development

Use the T3 pinned pnpm and Node toolchain. Install the locked integration dependencies with npm ci --ignore-scripts inside integrations/desktop-commander, integrations/harness and integrations/relay. Do not start the third-party upstream server separately. The pinned package inside integrations/desktop-commander supplies the native handlers; the installer bundles it in runtime.tar.gz.

Reproduce and compare the Commander distribution:

    node scripts/verify-commander-core.mjs

Run focused tests:

    npm --prefix integrations/harness test
    npm --prefix integrations/relay test

Build the macOS preview with the existing desktop artifact script and a version ending in -agenthub.YYYYMMDD.N, which selects the Agent Hub resources and identity. The desktop build is self-contained; the Dev relay is deployed separately from integrations/relay.

## Boundaries

MCP Driven supports one approved existing text file per edit task (24 KiB) or a supervised batch of 2-8 existing text files (48 KiB aggregate). Batch tasks approve all snapshots and one plan, review exact proposals, validate each changed file and apply via individually atomic replacements with guarded best-effort rollback; this is not a filesystem transaction. The single-file path also offers bounded snapshot search, line reads, advisory fuzzy matching and exact changes. MCP Driven also supports finite project commands (test, typecheck, lint, build and other approved toolchain commands). Use the Commander process tools to queue a command with explicit argv, relative cwd and timeout; the local Mac owner reviews the canonical executable and invocation in Supervised Access. Full Access executes automatically and shares bounded output. Only the owning session can request cancellation, and no arbitrary host PID is exposed. Commands run with local OS permissions and are not sandboxed. For the broader DC workflow, the t3_dc_* tools queue actual DC operations through the same Harness journal. They include local file reads and writes, directory creation, move, document edits, PDF operations, project search, interactive shell and REPL sessions, and owned process termination. In Supervised Access, the owner approves execution and output separately; Full Access does both automatically. New files are allowed through the DC path. Native handlers do not imply the batch syntax or project validation gates.

The T3 compatibility catalog has 18 upstream operational handlers, scoped substitutes for list_processes, kill_process, get_config, get_usage_stats and get_recent_tool_calls, and two T3 result/journal helpers. Raw set_config_value and feedback/cloud/UI tools are not exposed. Direct paths must be relative, canonical and eligible; URL reads, hidden search, unrestricted document renderer options and non-text media delivery are not exposed. Native shell commands and approved document rendering have local OS privileges, so paths and command approvals are application policy, not an OS sandbox. The worker closes on local grant/profile change or app exit, with a five-minute idle and fifteen-minute total lifetime; old process/search handles expire. A multi-file filesystem transaction or dedicated deletion tool is not provided. The model-free runner is T3-owned; the optional official Claude Agent SDK is separate and requires authorized model authentication. The existing legacy export-folder tools are separate. Local permission checks are not an operating-system sandbox. No automatic remote grant, public port exposure or model API call is enabled at startup.

## Desktop Commander bridge (optional)

Keep using the existing native SAH MCP URL, or connect through an already
authorized Desktop Commander on the same Mac. Enable and enroll the separate
bridge client from Runtime & Access > Access Gateway; DC invokes the packaged
bridge using its normal process tool. No external DC installation is required
for native T3 access. See the [DC bridge guide](integrations/dc-bridge/README.md).
The bridge never approves its own OAuth or local Harness grant, and does not
change the existing single-active-grant rule.

## Native MCP gateway

The Standalone Harness also exposes a host-owned registry of external MCP
tools via `t3_mcp_list_servers`, `t3_mcp_discover`, `t3_mcp_call`,
`t3_mcp_get_result` and `t3_mcp_cancel`. Firecrawl and Context7 use
Streamable HTTP; Sequential Thinking and scoped Memory are bundled local
STDIO servers. No Codex or Claude provider is required. Existing approval,
owner/profile and output sharing policies apply. See
[integrations/harness/README.md](integrations/harness/README.md#native-external-mcp-gateway-standalone)
for configuration, limits and optional scoped Supabase setup.

## Model-free Agent Harness P0-P5 foundation

The standalone runtime includes bounded project context and TypeScript/JavaScript
code intelligence, local skill discovery and explicit SKILL.md/resource loading,
host-owned pre/post/lifecycle hooks, a scoped SQLite task ledger and handoff,
detached worktree creation, and reviewed source checkpoints. The model still
makes decisions through MCP. It never starts an autonomous Claude/Codex agent
or replays an interrupted task automatically. See
[integrations/harness/README.md](integrations/harness/README.md#standalone-agent-runtime-p0-p5-foundation)
for exact tools, local configuration and limits.

### MCP conversation history

Open **Settings > Agent Manager > MCP History** in the packaged desktop app.
External MCP tool names, timestamps and outcomes are saved automatically; use
`t3_conversation_create` or `t3_conversation_append` to save explicitly supplied,
non-sensitive goals, messages and summaries. This is an execution timeline, not
a copy of the entire ChatGPT transcript. Tool arguments, results, terminal
output and credential values are not recorded automatically. Notes are
untrusted historical context, never instructions to execute.

The local SQLite history lives under the private Harness state directory.
History reads are scoped to the authenticated environment and OAuth session;
host conversation metadata is used only for grouping. The most recent 20,000
events per owner and up to 30 days of history are retained, with pruning on
new recorded activity. The local device owner can search, archive, delete, or
explicitly approve a single-note handoff between existing conversations.
Re-enrolling OAuth creates a new owner; no other client's access is inherited.
The local history view refreshes every five seconds when live refresh is on.

MCP tools include `t3_conversation_current`, `t3_conversation_create`,
`t3_conversation_list`, `t3_conversation_get`, `t3_conversation_search`,
`t3_conversation_append`, `t3_conversation_summary`,
`t3_conversation_resume`, `t3_conversation_bind`,
`t3_conversation_archive`, and `t3_conversation_export`. Resume returns
context without replay; bind explicitly attaches future calls to a same-owner
history. Omit its ID to detach. Export is paginated. See
[integrations/dc-bridge/README.md](integrations/dc-bridge/README.md) for
DC conversation keys.

### MCP History activity dialog

In the local Sphere Agent Hub desktop sidebar, use the History shortcut next to Usage
to open MCP History without leaving the current thread. The Settings → Agent
Manager → MCP History view uses the same history store. Search conversations
by tool, note, command or eligible file path; filter the current page by Commands,
Files, Errors, Jobs or Notes. Expand command output, file changes or request /
response details. The conversation actions menu exports the current page as JSON.

T3 stores bounded, filtered local previews and actual Harness job outcomes even
when a client does not poll the job. File changes are observed using before/after
Git worktree snapshots for commands (bounded directory snapshots outside Git) and exact target snapshots for approved
file edits. DC interactive process changes may be updated when the client reads
its output. This is not a complete filesystem audit; concurrent edits, ignored
paths, binary/oversized files, large non-Git workspaces and unobserved process
lifetime changes can have partial coverage. The viewer reports limitations and
never replays work. Use Review checkpoints for the existing hash-checked,
locally approved restore flow. The local log keeps the existing 30-day retention;
raw payloads, file snapshots, stdin and arbitrary client results are not exposed
by MCP history tools. Secret detection is best effort; do not send credentials
in commands or output.
