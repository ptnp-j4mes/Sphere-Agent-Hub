# P5 — Native Agent Integration

Base: P4 commit `0ed9654f0`. Local implementation, not a release or a
production reliability certification. The existing original worktree was
left unchanged; the relevant prior draft agent modules were ported into
the isolated P0–P5 branch.

## Native execution and limits

Contract V3 retains the 71 V2 tools and adds seven tools:
`t3_context_read`, `t3_context_compact`, `t3_agent_loop`,
`t3_subagents_run`, `t3_workflow_run`, `t3_plugins_list`,
`t3_plugin_run`. The 78-tool manifest is generated from actual schemas.
Existing input and annotation contracts are preserved; job output adds
optional `agentProgress`.

| Capability              | Limit                                                      |
| ----------------------- | ---------------------------------------------------------- |
| Local autonomous loop   | 1–8 model decisions (default 6)                            |
| Loop context            | 4096–32000 bytes (default 16000)                           |
| Optional local provider | Ollama 127.0.0.1:11434 or MLX 127.0.0.1:8080               |
| Local model response    | 45 s timeout; 256 KiB response cap                         |
| Composite job           | 180 s cooperative deadline, independent of MCP wait        |
| Explicit workflow       | 1–8 sequential read-only requests                          |
| Workers                 | 2–4 independent contexts; two concurrent                   |
| Explicit worker         | 1–4 read-only requests; no model dependency                |
| Registry                | Eight built-in modules; up to 20 local declarative plugins |
| Progress                | Last 40 metadata events, durably saved before next step    |

Host-only configuration is revision checked, private, and bound to the
selected workspace. Changing policy requires revoking the grant and
finishing work. One saved configuration per registry file: selecting a
different workspace disables it; saving new policy replaces the old
configuration. Both the primary web Agent Manager and legacy native
panel include Agent & Plugins.

MCP Driven remains model-free for explicit workflows and workers.
Autonomous decisions require a separately enabled trusted local model
server. The model chooses only bounded read-only context operations:
context_collect, context_search, context_read, code_intelligence.
No model-selected shell, writes, external network tools, arbitrary
plugin code or nested autonomous agents. Explicit write and external MCP
jobs retain existing grant and review policy. Host-configured command
hooks can run local code; nested hooks enforce the same guard and
command-hook-bearing operations are serialized. Workers have independent
contexts, not OS isolation.

Compaction is deterministic evidence truncation with hashes and omitted
counts, not semantic memory. Progress is revision-serialized and
persists operation, round, worker, timestamps, status and hashes.
It is not a resumable full model transcript. A refused step cannot be
masked by a successful model summary; summaries remain unverified.
Supervised jobs disclose results and progress only after sharing.
Full Access automatically advances eligible jobs, not the model's
untrusted actions. Cancellation and uncertain interruption retain the
P3 receipt and do not auto-replay.

Use `waitMs: 0` and a distinct `clientRequestId` per intended operation,
poll by returned Job ID, and reuse the original request ID only for the
same request if the receipt is lost. No production exactly-once claim.

## Verification

The new test suites cover compaction, registry denial, bounded model
decisions, model adapter fixture, supervised flow, model-free workers,
deduplication, policy revisions and workspace scope, nested denial,
durable progress, cancellation, failed reads, invalid optional model
configuration and supervised result sharing. Native HTTP MCP and DC
Bridge exercise all seven tools using actual fixture jobs and a scripted
model. Contract tests compare V1/V2/V3, including preservation of V2.
The desktop artifact source includes all new modules.

No live Ollama/MLX model, actual installed Electron/DMG, public relay,
or real ChatGPT connector was tested. Chromium UI smoke uses the
legacy manager in a fixture. No independent security review or sustained
load test was performed. P7 still needs combined MCP job and relay
restart testing from P4 plus chaos/load checks. The autonomous loop is
intentionally not a general-purpose coding agent; the supported
capabilities must not be equated with 100% production reliability.

### Local results (2026-12-07)

- Harness and DC Bridge: 124/124 (13 new P5 tests).
- Targeted MCP contract, native HTTP/bridge, settings logic and artifact
  tests: 168/168.
- Relay: 28/28; DC Sidecar: 8/8.
- Total distinct scoped cases: 328/328.
- Server and Web typecheck: passed.
- Legacy Agent Manager Chromium smoke: passed, including Agent & Plugins.
- Targeted lint: zero errors, 22 warnings.
- Author self-review and whitespace check passed; independent review pending.

Evidence logs: `/tmp/t3-native-mcp-p5-20261207` on development machine.
