# Native grouped MCP v1 verification — 2026-12-08

## Contract and decisions

- The canonical inventory is the 178 registered toolkit operations, not every
  presentation alias (the old t3_thread_start display alias is excluded).
  The registry partitions them into 15 non-overlapping groups and a server
  contract test compares every name against the exported toolkits.
- Native Full and Gemini v1 keep their public URLs and catalogs. Grouped is
  an additional scoped native profile with its own enrollment, private backend
  OAuth audience and token ledger. Do not use it as a Google Connected App:
  Google's Connected Apps policies prohibit generic dispatch and autonomous
  agent-to-agent integration. The established four-tool Gemini contract is not
  expanded in this change.
- Grouped calls target exactly one declared operation in an enabled group.
  Original input validation, session ownership, OAuth capability checks,
  workspace grants, local job approval and output sharing are still authoritative.
  Mode describe returns the exact registered schema; it costs an additional
  backend catalog request, rather than publishing all individual schemas.
- Group selection is a private local preference. Changes require managed relay
  stopped and desktop confirmation. Existing Grouped clients must sync or
  reconnect. An invalid persisted preference fails closed; managed startup
  requires all three public routes to pass readiness checks.
- Git/Document/etc. group labels organize only tools that actually exist.
  No new Git, Excel, terminal, provider, or remote execution capability is
  synthesized. Existing MCP Apps content is passed through for standard clients.
- The native grouped route is a private developer feature, not an approved
  Gemini integration or a production cloud account service.

## Registry counts

| Group              | Operations |
| ------------------ | ---------: |
| Workspace          |         11 |
| File Read          |          8 |
| File Write         |         12 |
| Search             |          9 |
| Terminal           |         13 |
| Git                |          7 |
| Agent              |         21 |
| Task               |         28 |
| Context            |         14 |
| Skills             |          4 |
| Hooks              |          2 |
| Checkpoint         |          8 |
| MCP                |          5 |
| Document & Preview |         31 |
| Diagnostics        |          5 |
| Total              |        178 |

## Evidence

Targeted commands in the isolated development worktree:

- `npm test --prefix integrations/relay`: 62/62, including explicit
  selected-group filtering and exact route translation for all 178 names.
- `npm test --prefix integrations/harness`: 144/144.
- Server toolkit core test: 17/17, including complete registry parity.
- Connections/Settings/desktop IPC tests: 79/79.
- Desktop packaging tests: 81/81.
- Server, web, desktop typechecks: exit 0.
- Targeted lint of the new/modified routing, UI and core contract files:
  0 warnings, 0 errors.

A separate synthetic backend state using the installed .9007 server and
development gateways exercised real OAuth PKCE and all three catalogs:

| Profile                       | Tools visible | Response bytes |
| ----------------------------- | ------------: | -------------: |
| Native Full                   |           178 |         646695 |
| Gemini v1                     |             4 |           1810 |
| Native Grouped (all selected) |            15 |          14166 |

The grouped action enums exactly matched the 178 native names. Real
cross-profile authorization code exchange and bearer reuse were rejected.
Real describe returned the original source-read schema and annotations.
Cross-group calls and calls without a workspace grant were rejected.
A supervised grouped session browsed a sample workspace, enqueued a
source-read job, and retrieved its result only after local approval and
sharing. Revoking its workspace grant denied further browse calls.
A separate read-only grouped OAuth session with a sample workspace grant
could browse but was denied source-read job creation with capability_denied.
The fixtures used no real project data or live OAuth signing state.

These are structural parity checks for all 178 operations plus representative
real execution tests, not execution coverage for every tool. No external
ChatGPT or Gemini account was used in this iteration. A signed update and
public release require separate release validation. Review was performed
by the implementing agent (no independent reviewer).
