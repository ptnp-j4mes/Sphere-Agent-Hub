# Gemini static MCP v2 — 2026-12-08

## Scope and decisions

Native Grouped remains the 15-group / 178-operation profile. Gemini v2
is deliberately not a grouped runtime dispatcher. It exposes 15 atomic
read/inspection operations from six groups in the same registry, while
Gemini v1 remains available at /mcp. The new /mcp/v2 alias has a dedicated
enrollment, backend-only OAuth audience, and token ledger. Its issuer is
the full versioned URI and the relay accepts both documented metadata
discovery forms.

This is a private developer candidate, not a Google-reviewed integration.
Google Connected Apps Platform registration policies prohibit dynamic
schema discovery, generic runtime dispatch and autonomous agent-to-agent
integrations. No terminal, source editing, arbitrary external MCP call
or model execution is newly exposed to Gemini. Fixed inspection jobs
still use the original OAuth capabilities, workspace grant, local
approval and output-sharing policies. Their waitMs is fixed at zero.
No live workspace or OAuth session was altered during code testing.
MCP Driven now allows individually approved workspace grants to coexist.
The static Gemini catalog and its OAuth ceilings remain unchanged.

## Catalog

| Registry group | Static v2 operations                                                            |
| -------------- | ------------------------------------------------------------------------------- |
| Workspace      | t3_harness_browse                                                               |
| File Read      | t3_context_read, t3_commander_read_lines, t3_harness_snapshot                   |
| Search         | t3_context_search, t3_context_code_intelligence, t3_commander_search            |
| Task           | t3_harness_list, t3_agent_get_result, t3_harness_get, t3_task_list, t3_task_get |
| Context        | t3_context_collect                                                              |
| Checkpoint     | t3_checkpoint_list, t3_agent_worktree_list                                      |

The 15-tool serialized static JSON-RPC list response measures 9,458
bytes. The existing native grouped selection does not modify either
Gemini version. Future changes require a separate versioned contract.

## Verification

- Relay regression: 66/66, including v2 route isolation, both metadata
  discovery locations through a real loopback relay/device/controller,
  static allowlist, bounded input types, and mocked token isolation.
- Harness regression: 144/144.
- Server toolkit core: 18/18, including comparing the exposed v2
  parameter names and required fields to actual registered Harness
  schemas. This is not execution coverage for all 15 operations.
- Settings / desktop IPC focused tests: 10/10.
- Earlier combined core, Settings, and packaging regression: 168/168
  (includes the original 17 core tests; do not add them again).
- Server, web and desktop typechecks: exit 0.
- Targeted lint: zero errors and warnings.
- Additional synthetic real-backend OAuth end-to-end automation was
  blocked by the tool safety check; it was not retried. The new route
  still needs a real Gemini Developer Mode OAuth and call test.
- No independent reviewer was available. The implementing agent
  self-reviewed the diff. No production release or push is implied.

## User verification

On the Mac, open Settings > Connections > MCP Pairing, start the
managed relay, choose Gemini v2 and copy its URL. Connect it as a new
custom app with the appropriate local OAuth scope. Explicitly grant
the new session a selected workspace, and use local supervision for
inspection jobs. Verify discovery and representative tool calls in
Gemini Developer Mode. Use the preserved v1 endpoint if the new
catalog is rejected. The legacy profile remains available.
