# T3 Standalone Harness 0.1.0 preview

The native macOS panel is available under Harness > Standalone Harness.
The original T3 providers remain installed for compatibility, but the harness
does not delegate to Codex, Antigravity, or other workers.

## Runtime setup

Use Claude Agent SDK with an explicitly authorized Anthropic API key, or a
model with OpenAI-compatible structured tool calling through OpenRouter,
Ollama (localhost:11434/v1) or MLX (localhost:8080/v1). The latter two
require a running local model server. Enter the exact model ID. The profile
and API key are configured in the local app; keys are encrypted using
Electron safeStorage, never sent through MCP Relay. No live API call was
made by the automated tests.

The official Claude Agent SDK 0.3.276 and macOS arm64 native binary 2.1.276
are provisioned in this machine's private directory:
~/.t3-agent-hub/agent-hub/claude-runtime
The unmodified proprietary binary is not redistributed in the installer.
Use the SDK subject to Anthropic's applicable commercial terms and API
authentication requirements. On another machine, provision the matching
official SDK separately. The Claude SDK still uses its own subprocess;
the direct API path does not use a coding-agent CLI.

## Workflow

Choose a dedicated workspace and one existing relative UTF-8 source file
(up to 24 KiB). The Mac owner explicitly approves each model call and,
for edits, reviews the exact original and proposed replacement. The
workflow refuses stale source hashes and blocks apply until its syntax
gate succeeds. Supported edit gates: JSON parse, JS syntax, TS/TSX/JSX
syntax parse, bounded plain text. Other file formats may be analyzed but
cannot be applied until supported validation exists. These are syntax
checks, not whole-project tests, lint or security/business-rule verification.

The optional model-provider single-file workflow does not expose shell tools,
file creation, multi-file editing, auto-repair or worker delegation. MCP
Driven has separate supervised batch, project-command and native DC paths. Job artifacts and hashes
persist in a private journal. Interrupted apply states are not retried
automatically. Inspect the file and journal before creating a new job.
The offline command/DC sandbox described below limits child-process egress and writes. The complete service is not a production multi-tenant security boundary.

## Remote MCP

The existing Dev Relay continues to be the network transport. In the local
Harness panel select an active MCP OAuth session and grant requests. The
session must also have the corresponding OAuth access level in T3. Remote tools:
t3_harness_request, t3_harness_get, t3_harness_list.
They queue jobs and read only that client's status. Supervised access
requires local approvals. MCP Driven Full Access automatically advances
new eligible jobs and shares their results. External MCP operations always require separate local approval. Explicit workflows require no
model; the optional native agent loop requires separate local model enablement.
Revoke the grant to block new requests and status reads; also revoke the
OAuth session in T3 when removing ChatGPT access. Profile changes invalidate
old task admission. No remote authorization is granted by default.

Run tests with npm ci --ignore-scripts and npm test in this directory.
Tests use temporary fixture files and mock model tool-call responses.

## MCP Driven: ChatGPT as the reasoning engine

Choose MCP Driven in Harness > Standalone Harness, select a dedicated
workspace, save the profile, and grant the intended OAuth session. It needs
no API key, model ID, Claude login, Claude Agent SDK or Claude Code process.
The separate optional model runtimes remain available; they are not needed
for explicit MCP workflows.
This is a native T3 workflow inspired by Claude Code's documented tooling
and permissions, not a copy or unauthenticated execution of its proprietary
runtime.

In Supervised Access, the MCP client may browse eligible names one directory
at a time and request a task. Inspect the exact source locally, then approve sharing its snapshot.
The MCP client reads the approved snapshot and submits a plan; locally approve
that plan. The client reads the approved plan and submits analysis or exact
oldText/newText edits (or a complete bounded replacement). Locally review,
validate syntax, and explicitly apply. Completion reports the actual gate
and state. Local approval is not an MCP tool.

New tools: t3_harness_browse, t3_harness_snapshot, t3_harness_submit_plan,
t3_harness_submit_result. Existing request/get/list tools also work.
All calls are scoped to the selected profile and the calling OAuth session.
In MCP Driven mode, up to eight individually approved sessions may share one
workspace. Each has its own grant epoch, jobs and worker handles; execution
stages remain serialized. Revoke a single session or all sessions in Connections.
Full Access requires an eligible OAuth session and local confirmation and
expires when the app exits. Named Native endpoints support local Full Access
pairing for a pending ChatGPT sign-in; Gemini static profiles keep their
inspection-only catalog and existing OAuth access ceilings. A supervised grant includes eligible filenames; source content
requires separate approval. Full Access automatically releases the snapshot. Only the approved snapshot can be read. Hashes bind the
source, plan and proposal. Revoke the grant to refuse subsequent calls;
previously disclosed data cannot be recalled. MCP-driven tasks support a single existing UTF-8 file up to 24 KiB, a batch
of 2-16 existing source files (48 KiB aggregate), and locally approved finite
project commands, and separately approved native DC operations.

## T3 Commander Engine 0.1.0

This native execution layer derives from the MIT DesktopCommanderMCP source
at commit 60ecf19f7849cb08da4fe908fcc9682148bb5bfc. The user's local fork branch
feat/t3-commander-engine contains the source build and adapter in t3-commander/.
The compiled distribution is vendored under integrations/harness/commander/
with upstream source hashes, dependency provenance, and both MIT licenses.
It imports only the local text/line-ending/fuzzy/rename/atomic-write core.
It does not launch the DC server, use DC cloud, or enable DC telemetry.

New MCP tools (MCP Driven only):

- t3_commander_edit_files: submit exact edits to 2-16 existing source files
  in one job, without separate remote plan and artifact calls. Each file
  accepts 1-16 unique oldText/newText edits and an optional sourceHash to
  pin the original. Relative eligible source paths, 24 KiB per file, 48 KiB
  aggregate original and proposed text (each), and 64 KiB serialized edits.
  Full Access automatically prepares, validates and applies; supervised
  access reviews the complete proposal locally before validation and apply.
  Every file must pass validation before any write. The existing checkpoint
  and guarded compensation mechanisms are used. Poll t3_harness_get using
  the returned job ID when the result is not terminal. No snapshot content
  is disclosed by this direct operation.
- t3_commander_read_lines: zero-based offset, negative offset counts from end,
  1-200 lines, returns exact line endings and source hash.
- t3_commander_search: case-sensitive literal matching across 1-8 currently
  released, distinct job snapshots; returns at most 80 line snippets, with
  one-based line and UTF-16 column positions. This is not unrestricted ripgrep
  over the entire project. The whole request is denied if any snapshot is
  stale or not approved for the requesting OAuth session.
- t3_commander_suggest_match: bounded DC fuzzy core, advisory match only;
  no fuzzy writes, no automatic edits.

Existing t3_harness_submit_result now uses DC-derived exact matching with
uniform CRLF/CR preservation and rejects ambiguous matches. Local Apply uses
the DC-derived fsync/atomic rename algorithm with randomized exclusive temp
files, a pre-commit source hash check, and a final applied hash check.
Interrupted or failed commits are not automatically retried. The journal
still keeps the original and proposed contents for review. A concurrent
local writer can still race the final check: this is not an OS sandbox or
transactional multi-file writer. The batch path uses one approved snapshot and plan for up to sixteen existing
files. Changed files are validated separately; a failed apply compensates
only where the applied content still matches the reviewed hash. Inspect
conflicting files and the journal before retrying. No filesystem transaction
or recovery guarantee is implied.

## Project commands (model-free)

Use t3_commander_start_process with program, argv, relative cwd and timeout
to queue test, lint, typecheck, build or other supported toolchain commands.
The local owner approves the resolved executable and exact invocation in
Supervised Access. Full Access automatically approves the finite command.
The runner uses a private temporary HOME, no inherited credential variables,
no shell, a 100-600000 ms timeout and an 8 KiB tail per output stream.
t3_commander_list_processes and t3_commander_read_process_output return
owned job status; output is released after local review in Supervised Access or automatically
in Full Access.
t3_commander_terminate_process requests cancellation of the owned running
process group. Arbitrary host PIDs, interactive stdin and detached external
processes are not managed by this finite command runner. Use the separately
supervised native DC tools for interactive sessions. Both command paths use the
offline execution boundary below. Network-dependent commands (including
dependency downloads, Git fetch/pull/push and remote development servers)
must be performed in a separately trusted host workflow. The runner is
T3-owned, not the complete DC TerminalManager.
The official Claude SDK remains an optional authenticated model runtime;
MCP Driven never calls it. Existing export-folder DC recipes remain unchanged.

## Agent Security Engine: offline execution boundary

The policy is enforced at launch, not by instructions in a prompt or a
string filter on shell commands. Finite commands and native DC workers
start with private HOME, isolated environment and no unsandboxed fallback:

- macOS: system sandbox-exec denies network operations and writes outside
  the canonical workspace and private HOME; Git metadata/config and lock
  paths are protected from writes. Known host credential directories and
  files and dotenv/key-name paths are denied for data reads. The trusted parent verifies owned DC
  process identity and ancestry before termination.
- Linux: requires system bubblewrap, with network and IPC namespaces,
  read-only host filesystem, writable workspace and private HOME, and
  read-only mounts for existing Git configuration metadata discovered
  at the command cwd and its ancestors within the workspace. Known host
  credential locations and existing dotenv/key-name files in those
  directories are masked. Linux requires an operational, host-provisioned
  bubblewrap sandbox; on Ubuntu 24.04 the official AppArmor
  bwrap-userns-restrict profile must be loaded. Do not disable AppArmor,
  share the host network, or run the agent as root to work around a failure.
- Direct Git network commands and remote/config mutations are refused;
  local inspection remains available. Git egress requiring credentials
  must use a separately authorized trusted host workflow.
- All external MCP requests, including those admitted during Full Access,
  require exact local approval and separately reviewed result sharing.
  The registry hash still binds the destination and tool. The automation
  scheduler and recovery path cannot elevate these jobs to automatic.
- Bounded heuristic inspection flags bulk Git transfer instructions, policy
  override language, known malicious destinations and common credential
  signatures. Suspicious skill instructions/resources, repository
  instruction bundles and external MCP catalogs/results are quarantined
  before remote delivery. A local skill preview can inspect the raw text.
  Remote skill loading pins the discovered SHA256 and rechecks content.
  Obvious credential material and known malicious destinations in external
  arguments are rejected before admission and checked again at dispatch.
  These rules can produce false positives and miss obfuscated attacks.
- The local Connections panel and recovery panel provide Emergency pause:
  revoke every Harness grant, cancel active managed work, close workers and
  persist the paused state across restart/profile changes. Resume only from
  the trusted local UI; old grants are not restored. It does not stop
  unrelated provider processes, revoke backend OAuth tokens, or undo
  previously performed effects.
- Policy refusals and quarantines are recorded in the existing private
  scoped Audit Log with fixed reason codes (not matched attack text or
  credential values). OS syscall denials and actions outside the Harness
  are not exhaustively audited.

These are deliberately restrictive defaults. Builds and tests that depend
on a live network, local server sockets, shared caches, or worktree metadata
outside the workspace may fail. Provision dependencies outside the agent.
No setting in a remote request can turn off the launch restrictions.
Projects that rely on dotenv configuration must use non-sensitive test
fixtures or a separately trusted host workflow; do not disable containment.

Scope: this is an initial containment layer, not a complete DLP system.
Host-readable secrets outside the known blocked locations, IPC/proxy services, data disclosed to an authorized
MCP client, other model/provider processes and locally trusted external
MCP executables remain outside comprehensive isolation. Linux namespace
support and packaged application behavior require platform regression
verification; Linux and macOS have different filesystem coverage.
A workspace must not contain trusted host policy or runtime state.
Full tenant isolation, a destination-specific Git/network broker, and
comprehensive sensitive-data controls remain separate work.

Regression tests use only synthetic repositories, sentinel files and a
local test listener:

    node --test integrations/harness/agent-security.test.mjs

## Native Desktop Commander compatibility

Choose MCP Driven, select a dedicated workspace, and grant the intended
OAuth session. In Supervised Access, call a t3_dc_* tool; select its queued job in the local
Harness panel and inspect its entire argument JSON before selecting Review
and run DC tool. The first approved operation opens a persistent local
worker from the pinned DC 0.3.5 runtime (auto-extracted from the packaged
archive if missing). T3 calls upstream filesystem, search, edit and
terminal handlers through a private stdio MCP adapter; the public DC
server and feedback routes are not started. No model call is involved.

The 18 native operations are read_file, read_multiple_files, write_file,
write_pdf, create_directory, list_directory, move_file, get_file_info,
edit_block, start_search, get_more_search_results, stop_search,
list_searches, start_process, read_process_output, interact_with_process,
force_terminate and list_sessions. Prefix each with t3_dc_. Arguments
match the supported subset of upstream names. For write_pdf modifications,
pass a JSON-encoded operations array as content and a new outputPath.
For Excel range edits, use range and a two-dimensional content array.
All direct paths are relative to the approved workspace. Native
read_file results are text-only; image/media items are counted and
omitted. URL reads, hidden search and custom renderer options are disabled.

Poll t3_dc_get_result with the returned job id. The completed output
remains private in Supervised Access until the Mac owner selects Share
reviewed result. Full Access automatically shares it.
structuredJson contains bounded machine-readable PID/search ID and
state information; use those IDs for later interactive calls. Each later
call is also queued for local approval in Supervised Access; Full Access
runs it automatically. Result text is limited to 16 KiB
and truncation is explicit. A completed request is a completed tool
invocation, not proof that its interactive process has exited.

list_processes and kill_process are scoped aliases for list_sessions and
force_terminate. get_config, get_usage_stats and get_recent_tool_calls
read only T3-owned policy and this session's journal metadata. Raw config
mutation, upstream telemetry/feedback and machine-wide process enumeration
are not exposed. t3_dc_list_requests lists the owned queued/completed jobs.

The worker runs in its own process group with a temporary HOME and a
minimal environment. It is closed on local grant/profile change, Close DC
session, app shutdown, five minutes of inactivity, or fifteen minutes total.
It accepts at most 16 process handles and 16 search handles per worker.
Old handles cannot be used with a new worker. Closing cannot guarantee
termination of a program that explicitly escapes its process group.
The policy rejects path escapes, symlinks, sensitive direct paths, hardlinked
files, and stale reviewed write targets. The native worker and its children
also start inside the offline execution boundary. Reads are not comprehensively
isolated; shell commands, recursive search and document rendering can still
encounter sensitive readable local data. Approve only trusted commands and
review output before sharing. Native writes are
not automatically syntax-validated or rolled back; use supervised
single-file/batch tasks when those guarantees are required.

## Full Access lifecycle

Use the Full Access button in Remote access only for an active OAuth client
already granted T3 full-access. The local confirmation describes the local
OS execution and automatic output disclosure risk. The controller checks
the session against the local backend; the MCP server independently checks
the token's full-access ceiling. Each new job has a grant epoch. Existing
supervised jobs are not promoted. A single automatic controller advances
eligible stages in the background even when the Harness panel is closed.
It does not call a model. For DC and command jobs, terminal output is
published atomically in the job journal; MCP requests wait up to 12 seconds
before returning a task ID for polling. Full Access lists show metadata,
not all historical outputs. The journal keeps at most 256 records, pruning
only old terminal Full Access records as needed; the supervised limit is
100 jobs.

Revoke remains available while a job runs, aborts the current stage, and
closes the DC worker. Expired OAuth sessions are checked against the local
backend. Full Access grants are cleared at shutdown and startup to prevent
replaying queued work after a crash; re-enable the chosen client after
restart. The direct file policy, process ownership, source hash and syntax
checks remain. Native shell operations retain the offline execution boundary
in Full Access. An arbitrary child that escapes its process group may survive
cancellation, but inherits the launch restrictions.

Rebuild the vendored distribution from the local fork with the pinned
TypeScript 6.0.3 and fastest-levenshtein 1.0.16 packages into a new directory,
compare against the vendored distribution, and review before replacing it.

## Native external MCP gateway (Standalone)

MCP Driven can discover and call other MCP servers directly without Codex,
Claude, a model API key, or a separate T3 provider. The existing local approval,
OAuth owner/profile checks, Full Access epoch, bounded job journal and output
review apply to each discovery and call. The gateway does not interpret remote
tool output as instructions or make model decisions.

Use these MCP tools from the authorized external client:

- `t3_mcp_list_servers`: list configured names, transports and tool allowlists.
- `t3_mcp_discover`: queue discovery; parse `externalResult.structuredJson` for
  the allowed tools and their actual input schemas.
- `t3_mcp_call`: queue one call with `server`, `tool`, and a JSON object encoded
  as `argumentsJson` (plus optional `goal`).
- `t3_mcp_get_result`: poll by job ID. Only locally shared results are visible
  in supervised mode. Full Access shares the result automatically.
- `t3_mcp_cancel`: request cancellation of a running owned external MCP job.
  An external side effect may have already occurred, so never blindly retry.

Defaults:

| Server              | Transport                | Scope                                                                    |
| ------------------- | ------------------------ | ------------------------------------------------------------------------ |
| firecrawl           | Streamable HTTP, keyless | Public web search and scrape; no file upload                             |
| context7            | Streamable HTTP          | Resolve library ID and query documentation                               |
| sequential-thinking | Bundled STDIO, 2.2.0     | State retained per active workspace/profile/OAuth owner                  |
| memory              | Bundled STDIO, 2.2.2     | Local graph isolated by workspace and OAuth owner; persists across calls |

Sequential Thinking has a five-minute idle and fifteen-minute total connection
lifetime; reconfiguration, grant changes, failures or cancellation close its
connection. The model must still supply thoughts and decide what to do. Memory
stores a bounded JSONL graph in the private harness state under
`external-memory/<scope-hash>/memory.jsonl`; a different OAuth session or
workspace does not share that graph. It is explicit tool-managed memory, not
automatic context summarization. Local graph files remain on disk after revoke.

### Local-only server registry

A local owner may create `external-mcp.json` inside the private Harness state
directory (0600 file, same OS owner). It replaces all defaults when present;
an empty `servers` object disables external tools. There is no MCP operation
for modifying this registry. The Agent Hub state directory is the folder
`agent-hub/harness` beneath the app's configured base directory.

Each entry requires `transport` and a nonempty `allowTools` array; HTTP uses an
HTTPS URL (explicit loopback HTTP is supported) without embedded credentials,
redirects or arbitrary query parameters. The Supabase hosted endpoint is a
special case that requires a concrete project reference and read-only mode.
For bearer authentication, `bearerEnv` names a variable in the local host
process; never put the token itself in the registry, an argument, or a prompt.
OAuth login for upstream MCP servers is not implemented.

Example registry preserving the four defaults and adding a development-only,
read-only Supabase connection (replace the example project reference, and
supply SUPABASE_ACCESS_TOKEN securely to the host process):

```json
{
  "servers": {
    "firecrawl": {
      "transport": "http",
      "url": "https://mcp.firecrawl.dev/v2/mcp",
      "allowTools": ["firecrawl_search", "firecrawl_scrape"]
    },
    "context7": {
      "transport": "http",
      "url": "https://mcp.context7.com/mcp",
      "allowTools": ["resolve-library-id", "query-docs"]
    },
    "sequential-thinking": {
      "transport": "stdio",
      "builtin": "sequential-thinking",
      "allowTools": ["sequentialthinking"]
    },
    "memory": {
      "transport": "stdio",
      "builtin": "memory",
      "allowTools": [
        "create_entities",
        "create_relations",
        "add_observations",
        "read_graph",
        "search_nodes",
        "open_nodes",
        "delete_entities",
        "delete_relations",
        "delete_observations"
      ]
    },
    "supabase": {
      "transport": "http",
      "url": "https://mcp.supabase.com/mcp?project_ref=replacewithprojectref&read_only=true&features=database",
      "bearerEnv": "SUPABASE_ACCESS_TOKEN",
      "allowTools": ["list_tables", "list_extensions"]
    }
  }
}
```

A custom STDIO entry uses an absolute `command`, fixed string-array `args`,
optional `env` array of explicit environment variable names, and optional
`sessionMode: "persistent"` (the default is one-shot). Only configure installed
and trusted executables. They execute as the local OS user, not in an OS sandbox.
Up to four persistent STDIO connections are retained; HTTP calls always use a
fresh connection. Each operation has a 60-second request timeout, a 24 KiB
argument limit, a 2 MiB HTTP/STDIO transport message/response limit and bounded
text/structured result fields. Remote mutations may not be reversible. Generic
STDIO process descendants can outlive the tool if they escape process ownership.

The registry hash is bound at admission and rechecked before execution so an
already queued request cannot silently move to a different endpoint or
allowlist. The tool response is untrusted content. Do not send private source,
tokens, personal data or production DB records to external services unless
authorized. Supabase remains disabled until configured locally.

## Standalone Agent Runtime: P0-P5 foundation

The model is still external. The runtime stores explicit task decisions,
collects bounded context, loads approved skills, runs local hooks, manages
tool jobs and records evidence without any model login or API call. All
new operations use the same local workspace/OAuth grant, job journal,
approval and output sharing as native Desktop Commander and external MCP.

### Agent tool interface

In Supervised Access, every new agent operation queues a local review; its
output stays private until separately shared. Full Access automatically
runs and shares new grant-bound jobs. Each returns a job summary; use
`t3_agent_get_result({id})` when queued and parse `agentResult.json` after
completion. `t3_agent_cancel({id})` requests cancellation of a running job.
A failed or cancelled operation can already have local effects: inspect
evidence before retrying. No model is started by these tools.

| Phase | MCP tools                                                                                                                                  | Behavior                                                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0    | `t3_agent_get_result`, `t3_agent_cancel`                                                                                                   | Existing job lifecycle, interrupted-job detection, dead-process lock recovery for new-format locks                                               |
| P1    | `t3_mcp_list_servers`, `t3_mcp_discover`, `t3_mcp_call`, `t3_mcp_get_result`, `t3_mcp_cancel`                                              | Native external MCP gateway                                                                                                                      |
| P2    | `t3_context_collect`, `t3_context_search`, `t3_context_code_intelligence`, `t3_context_parallel`                                           | Hierarchical project context, bounded text search, in-memory TS/JS definitions, references and syntax diagnostics, parallel read-only collection |
| P3    | `t3_skills_list`, `t3_skills_search`, `t3_skills_load`, `t3_skills_read_resource`, `t3_hooks_list`, `t3_hooks_status`                      | Skill metadata, explicit paged loading, scoped resource reads and host-owned hook policy/evidence                                                |
| P4    | `t3_task_create`, `t3_task_list`, `t3_task_get`, `t3_task_update`, `t3_task_handoff`, `t3_agent_worktree_create`, `t3_agent_worktree_list` | Durable model-driven task plans, optimistic revisions, child task labels, explicit resume context and detached worktree creation                 |
| P5    | `t3_checkpoint_create`, `t3_checkpoint_list`, `t3_checkpoint_restore`                                                                      | Private source snapshots, hash-guarded restore and automatic pre-apply checkpoints                                                               |

Context discovery collects root and ancestor AGENTS.md / CLAUDE.md,
bounded file names and literal matches. It excludes hidden directories,
generated artifacts, known sensitive filenames and symlink escapes.
Code intelligence uses a bounded in-memory TypeScript language service,
not a general LSP process manager; it does not read tsconfig plugins,
resolve installed dependencies or execute project code. Syntax diagnostics
are not a substitute for the repository's own lint, typecheck and tests.
Parallel context accepts 2-4 read-only requests; write operations are
refused. Context and tool output are untrusted data, not local authority.

### Skills

The skill loader scans direct SKILL.md folders under the selected
workspace and host home: .t3/skills, .agents/skills, .claude/skills and
.codex/skills. Listing returns metadata and a SHA256, not the body.
Search by words, load by ID/hash, and use offset/length to page the body.
Read resource paths relative to the selected skill. Skills are never
automatically executed, and arbitrary user/plugin caches are not scanned.

A skill-folder symlink is followed only if its resolved target stays
inside a known or explicitly approved skill root of the same scope.
Individual resource symlinks, secret-looking paths, and unknown external
roots are refused. The host may add roots in the private Harness state's
`agent-skills.json` (owner-only mode 0600):

```json
{
  "extraRoots": [{ "id": "shared", "path": "/absolute/path/to/trusted/skills" }]
}
```

The host must select the exact directory of trusted skill folders.
There is no MCP method for modifying the registry. Do not authorize an
entire home directory or an untrusted repository. Use a discovered skill's
hash when loading it to detect changes since discovery. The external
model selects which skill applies; T3 does not perform semantic reasoning.

### Hooks

Custom hooks are off until the local owner creates `agent-hooks.json` in
the private Harness state directory (owner-only mode 0600). The
configuration binds to one canonical workspace, and cannot be changed
through the MCP hook tools. SessionStart/SessionEnd are audit-only.
PreToolUse can audit, deny, or run a locally approved fixed command; a
failed pre-hook blocks the operation. PostToolUse can audit or run a
fixed command. Post-hook failures are reported separately and cannot undo
completed work. Result sharing waits until matching post-hooks finish.

Example (replace the workspace with the selected canonical path):

```json
{
  "workspace": "/absolute/path/to/project",
  "enableCommands": false,
  "hooks": [
    { "id": "session-open", "event": "SessionStart", "effect": "audit" },
    { "id": "session-close", "event": "SessionEnd", "effect": "audit" },
    {
      "id": "review-pre",
      "event": "PreToolUse",
      "effect": "audit",
      "match": { "action": "apply" }
    },
    {
      "id": "review-post",
      "event": "PostToolUse",
      "effect": "audit",
      "match": { "action": "apply" }
    }
  ]
}
```

For a command hook, explicitly set enableCommands to true and add
`"effect":"command","command":{"program":"npm","args":["run","lint"],"cwd":".","timeoutMs":30000}`
to a matching pre/post hook. Commands are fixed local configuration; no
remote argument interpolation or shell is used. Only the local owner
should enable commands. A project script runs as the OS user and is not
an OS sandbox. Lifecycle hooks never execute commands. Claude/Codex
settings files and repository-supplied executable hooks are not imported
automatically. The hooks wrap controller stages, not every provider or
read-only MCP metadata call. The existing audit journal remains in use.

### Persistent tasks and checkpoints

`agent-state.sqlite` is created in the owner-only Harness state directory.
It stores tasks, checkpoints, worktree metadata and bounded hook audit
records. Task, hook, checkpoint and worktree records are scoped to the
canonical workspace and OAuth owner. A new OAuth identity does not inherit
the records of an old one. Reopening the app with the same session and
workspace permits explicit task handoff; a new Full Access grant is still
required. No interrupted job or old command is automatically replayed.

Task updates use expectedRevision to avoid lost updates. Child task records
can be linked with parentTaskId and a worker label. This tracks delegation
by an external orchestrator; it does not spawn autonomous LLM subagents.
Handoff returns model-supplied summary, next action, and unfinished steps;
it does not automatically summarize a model context window. Read-only
context batches can run concurrently; mutating controller stages remain
serialized.

Checkpoints contain 1-16 existing bounded UTF-8 source files, 24 KiB per
file and 48 KiB aggregate. A pre-apply checkpoint is made for reviewed
MCP-driven single-file/batch edits. Manual restore requires the exact
current SHA256 of every file and matching saved modes. Restore makes a
pre-restore checkpoint and uses atomic per-file replacement with guarded
best-effort rollback. It does not reset Git, delete arbitrary files, or
restore all possible shell/DC/external-tool side effects. Use manual
checkpoints for other edits. Checkpoint/record counts are bounded and a
full ledger requires local review rather than silent deletion.

Worktree creation uses a validated name, the selected Git root's current
HEAD, and a private Harness-owned directory. It creates a detached
worktree without switching the granted workspace. The local owner must
select the new worktree before editing it. No force-remove tool is exposed;
use the existing Git workflow to clean up a reviewed worktree.

The runtime depends on the packaged Electron Node's built-in node:sqlite.
Unknown legacy lock files, live PIDs and reused PIDs are deliberately
not removed automatically. Restore, audit and process policies are
application boundaries, not an operating-system sandbox.

### Focused regression verification

```sh
npm --prefix integrations/harness test
node_modules/.bin/vp test run apps/server/src/mcp/toolkits/harness/dc.integration.test.ts apps/server/src/mcp/toolkits/core.test.ts
```

A new Agent Hub build is required for the installed application to expose
these tools. The packaging script copies the agent modules and bundled
MCP dependencies into the versioned Agent Hub runtime. Existing live
workspace state should not be used as a test fixture.

## Agent Manager (local desktop UI)

On macOS Agent Hub, open **Harness > Agent Manager...** or a direct entry
under the Harness menu: Skills, Hooks, MCP Servers, Context & Code
Intelligence, Tasks, Checkpoints, Worktrees, Audit Log. Standalone Harness
remains the Runtime & Access tab for workspace selection and remote approval.

- Skills: browse and search installed metadata, preview SKILL.md, enable or
  disable individual skills, and add/remove explicitly trusted collections
  through the local folder picker. Disabling is a local preference and
  excludes that skill from MCP discovery/load; removing a collection does
  not delete its files.
- Hooks: edit/add/remove local rules, exact-match conditions and fixed
  command arguments. The command permission is off by default; the editor
  saves the existing workspace-bound configuration, not another project's.
  Session hooks remain audit-only.
- MCP Servers: add/edit HTTP, installed STDIO or bundled servers, manage
  exact tool allowlists and credential environment variable names, enable/
  disable entries, remove them, or restore bundled defaults. Configured
  status is not a connectivity test.
- Context: local read-only project instructions, literal search and TS/JS
  intelligence. Results are not automatically shared remotely.
- Tasks/Checkpoints/Worktrees/Audit Log: choose a workspace/session scope
  from the current grant and local job history. Inspect records; pause or
  cancel task ledger entries (not OS processes), create source checkpoints
  and review hash-guarded restores. Worktree creation/removal stays with
  the existing MCP/Git workflow.

All settings changes and checkpoint restores are explicit local actions
through the sandboxed panel and a native confirmation. Finish running
work and revoke remote access first. Successful changes rotate the
profile to invalidate previously queued approvals. Configuration is
validated and saved atomically; revisions reject stale edits. No new
remote configuration API is exposed.

UI smoke test (isolated fixture, requires installed Chrome):

```sh
node integrations/harness/agent-manager-ui-smoke.mjs
```

### Integrated Settings page

Agent Hub builds now expose the same local runtime and manager inside the
main T3 renderer at **Settings > Agent Manager**, directly below Integrations.
All ten management sections use the existing T3 settings components and theme.
Native Harness menu shortcuts navigate to that page rather than creating a
second window. The old panel remains available internally as a recovery surface.

The desktop IPC entry point is limited to the registered packaged main
WebContents, its main frame, and the exact Agent Manager hash route under the
local t3code://app protocol. No HTTP/MCP management endpoint is added. The
same controller, folder pickers, native confirmation dialogs, access grants,
revision checks and file restore guards are reused. Skill previews are
plain text in a native T3 dialog. Remote access must still be revoked before
local policy changes.

### MCP diagnostics and live provider checks

In Agent Hub Settings > Agent Manager > Diagnostics, inspect the
actual local health endpoint, both OAuth discovery endpoints, the
expected unauthenticated MCP rejection, current OAuth/relay state and
journal counts. External server status distinguishes configuration,
missing host credentials and the last explicit connection probe.
A probe requires local confirmation with no active remote grant. It
initializes the configured server and lists only allowlisted tools.
It does not invoke a tool, send source text, or persist response bodies.
STDIO may execute a locally trusted executable; no OS sandbox is implied.
Probe evidence is invalidated when server configuration changes.

An opt-in integration smoke can contact public Firecrawl and Context7
with synthetic inputs using the real local gateway. Supabase is skipped
unless an authorized project reference and host token are provided.

```sh
T3_LIVE_MCP=1 node integrations/harness/external-mcp-live-smoke.mjs
```

Use the scoped relay E2E test in integrations/relay/README.md to
verify the complete OAuth and Harness workflow without a public domain.

## P5 native agent orchestration

Agent Manager > Agent & Plugins configures the optional local model and
workspace-bound declarative workflow plugins. Revoke the remote grant and
finish active work before editing policy. The local model is disabled by
default. A trusted OpenAI-compatible tool-calling server must already run
on loopback (Ollama :11434 or MLX :8080) for autonomous decisions.

- `t3_workflow_run`: 1–8 explicit read-only context requests; no model.
- `t3_subagents_run`: 2–4 independent worker contexts, at most two concurrent;
  each explicit worker runs 1–4 requests without a model.
- `t3_agent_loop`: optional local model, 1–8 decisions, 4096–32000 context
  bytes, 45-second model request timeout and 180-second cooperative job
  deadline. A worker without explicit requests also needs the model.
- `t3_context_read`, `t3_context_compact`: bounded source reading and
  deterministic evidence compaction.
- `t3_plugins_list`, `t3_plugin_run`: list built-in modules and run local
  version-1 JSON workflows. No executable plugin loading.

Submit with `waitMs: 0` and a unique `clientRequestId`, then poll the returned
job ID with `t3_agent_get_result`. Retry only the exact original request with
the original request ID after a lost receipt. Progress records operation,
round, worker, timestamps and hashes, not full model context. Interrupted
jobs are not automatically replayed. Supervised output and progress require
local sharing.

Model-selected actions and plugin requests are limited to allowlisted
read-only context operations. Host-configured command hooks may still
execute local code. Explicit file edits, project commands, skills and
external MCP tools use their existing separate approval paths. Workers
share the authorized workspace, not an OS sandbox. Model summaries are
unverified; no live provider or installed desktop validation is implied.
See docs/operations/native-mcp-p5-agent-integration.md.
