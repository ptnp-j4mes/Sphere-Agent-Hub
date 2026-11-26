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

No arbitrary shell tool, file creation, multi-file edit, auto-repair or
worker delegation is exposed by the harness. Job artifacts and hashes
persist in a private journal. Interrupted apply states are not retried
automatically. Inspect the file and journal before creating a new job.
This is not an OS-level sandbox or a production multi-tenant service.

## Remote MCP

The existing Dev Relay continues to be the network transport. In the local
Harness panel select an active MCP OAuth session and grant requests. The
session must also be allowed supervised writes by T3. Remote tools:
t3_harness_request, t3_harness_get, t3_harness_list.
They queue jobs and read only that client's status. The Mac owner approves
all model calls, exact edits and any result summary shared back remotely.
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

The MCP client may browse eligible names one directory at a time and request
a task. Inspect the exact source locally, then approve sharing its snapshot.
The MCP client reads the approved snapshot and submits a plan; locally approve
that plan. The client reads the approved plan and submits analysis or exact
oldText/newText edits (or a complete bounded replacement). Locally review,
validate syntax, and explicitly apply. Completion reports the actual gate
and state. Local approval is not an MCP tool.

New tools: t3_harness_browse, t3_harness_snapshot, t3_harness_submit_plan,
t3_harness_submit_result. Existing request/get/list tools also work.
All calls are scoped to the selected profile and one explicitly granted
OAuth session. A grant includes eligible filenames; source content requires
separate approval. Only the approved snapshot can be read. Hashes bind the
source, plan and proposal. Revoke the grant to refuse subsequent calls;
previously disclosed data cannot be recalled. MCP-driven tasks are bounded
to one existing UTF-8 file up to 24 KiB. No arbitrary shell, automatic
multi-file changes, or project-wide test execution is provided in this mode.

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
transactional multi-file writer. Multi-file reads use separate approved
jobs; writes remain one file per job. Native terminal/process sessions and
project-wide test recipes are not yet part of this new workflow; existing
separate export-folder DC recipe tools remain unchanged.

Rebuild the vendored distribution from the local fork with the pinned
TypeScript 6.0.3 and fastest-levenshtein 1.0.16 packages into a new directory,
compare against the vendored distribution, and review before replacing it.
