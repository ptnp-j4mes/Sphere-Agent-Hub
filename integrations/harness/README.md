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
This is not an OS-level sandbox or a production multi-tenant service.

## Remote MCP

The existing Dev Relay continues to be the network transport. In the local
Harness panel select an active MCP OAuth session and grant requests. The
session must also have the corresponding OAuth access level in T3. Remote tools:
t3_harness_request, t3_harness_get, t3_harness_list.
They queue jobs and read only that client's status. Supervised access
requires local approvals. MCP Driven Full Access automatically advances
new eligible jobs and shares their results; no model call is involved.
Revoke the grant to block new requests and status reads; also revoke the
OAuth session in T3 when removing ChatGPT access. Profile changes invalidate
old task admission. No remote authorization is granted by default.

Run tests with npm ci --ignore-scripts and npm test in this directory.
Tests use temporary fixture files and mock model tool-call responses.

## MCP Driven: ChatGPT is the only reasoning engine

Choose MCP Driven in Harness > Standalone Harness, select a dedicated
workspace, save the profile, and grant the intended OAuth session. It needs
no API key, model ID, Claude login, Claude Agent SDK or Claude Code process.
The separate optional model runtimes remain available, but are not involved.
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
All calls are scoped to the selected profile and one explicitly granted
OAuth session. A supervised grant includes eligible filenames; source content
requires separate approval. Full Access automatically releases the snapshot. Only the approved snapshot can be read. Hashes bind the
source, plan and proposal. Revoke the grant to refuse subsequent calls;
previously disclosed data cannot be recalled. MCP-driven tasks support a single existing UTF-8 file up to 24 KiB, a batch
of 2-8 existing source files (48 KiB aggregate), and locally approved finite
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
transactional multi-file writer. The batch path uses one approved snapshot and plan for up to eight existing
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
supervised native DC tools for interactive sessions. Commands execute with local OS privileges; an
approved project script may access the filesystem or network. This is not
an OS sandbox and the runner is T3-owned, not the complete DC TerminalManager.
The official Claude SDK remains an optional authenticated model runtime;
MCP Driven never calls it. Existing export-folder DC recipes remain unchanged.

## Native Desktop Commander compatibility

Choose MCP Driven, select a dedicated workspace, and grant the intended
OAuth session. In Supervised Access, call a t3_dc_* tool; select its queued job in the local
Harness panel and inspect its entire argument JSON before selecting Review
and run DC tool. The first approved operation opens a persistent local
worker from the pinned DC 0.3.4 runtime (auto-extracted from the packaged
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
files, and stale reviewed write targets; it is not an OS sandbox. Shell
commands, recursive search and document rendering can encounter restricted
local data or access the network under OS permissions. Approve only
trusted commands and review output before sharing. Native writes are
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
checks remain. Native shell operations run with the local user's OS
permissions and are not sandboxed. An arbitrary external process that
escapes the worker's process group may survive cancellation.

Rebuild the vendored distribution from the local fork with the pinned
TypeScript 6.0.3 and fastest-levenshtein 1.0.16 packages into a new directory,
compare against the vendored distribution, and review before replacing it.
