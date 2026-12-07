# P6 — Runtime and Observability

Base: P5 commit `01229cf5c`. This phase adds device-local monitoring, not
production certification. It preserves the Native MCP V3 tool contract.

## Operation

Open Agent Manager > Observability (or Harness > Runtime Observability
in the packaged desktop menu). The main renderer refreshes every five
seconds while live refresh is enabled and the section is mounted; requests
do not overlap. Disable live refresh or use Refresh for manual snapshots.
The legacy panel offers manual refresh.

- Native MCP readiness combines loopback health, OAuth issuer and resource
  metadata, unauthenticated MCP refusal (HTTP 401), live grant evidence,
  workspace configuration, journal availability and scheduler heartbeat.
  Remote readiness additionally requires the connected relay and no
  reported failed backend probe. Neither status proves a successful live
  authenticated ChatGPT connection.
- Scheduler heartbeat is distinct from dispatch progress and continues
  while a stage is running. Heartbeats older than 15 seconds are not
  considered healthy. The UI shows dispatch time and recovery blockers.
- Native relay connection attempts, successful connections, disconnects,
  connection timestamps and last backend probe are process-local counters.
  They reset with the native controller, not with each UI refresh.
- Journal monitoring separates automatic queue, manual approval, waiting
  remote, running, post-hook pending, stale grant and terminal outcomes.
  Recovery counts overlap the phase counts. Active journal metrics are
  scoped to the current session and workspace; with no remote grant,
  the local operator sees the selected workspace. Host capacity is an
  aggregate count across workspaces, not their records.
- New job revisions persist first observed start and settled finish times
  with the existing journal write. Sharing results and polling do not
  change a recorded finish. Legacy records without timestamps are excluded
  from the affected timing sample rather than assigned invented times.
  Queue time is admission to first observed execution; elapsed time is
  admission to settled finish, including waiting. These are not CPU times.
- Recent jobs are limited to 30 rows, with up to 40 allowlisted progress
  events each. Agent progress and final timing are correlated with the
  existing local MCP Activity Timeline by job ID. Remote history does not
  expose these local execution details.
- MCP response metrics read the existing private history database, covering
  the most recent 24 hours and at most 2,000 recorded tool calls. The panel
  labels sample caps and missing samples. Response success means a recorded
  successful tool response, not a completed job. Unrecorded transport
  failures are excluded. P50/P95 use the nearest-rank method.
- The new snapshot is host-only and read-only. It excludes command arguments,
  raw errors, payloads, source contents, model output, credentials, workspace
  paths and OAuth owner identifiers. A grant or workspace change during
  probing invalidates the snapshot. Unknown probes fail closed for readiness.
  Probes are bounded by an 8.5-second asynchronous deadline; no remote
  telemetry service or external tool is contacted.

## Verification (2026-12-07)

- P6 observability tests: 12/12, included in Harness.
- Standalone Harness and DC Bridge: 136/136.
- Server MCP/auth, native remote IPC, desktop menu, settings logic and
  artifact regression: 603/603 across 50 test files.
- Native Relay: 28/28 in final isolated run.
- Desktop Commander Sidecar: 8/8.
- Total distinct scoped regression tests: 775/775.
- Web and Desktop typecheck: exit 0.
- Legacy Agent Manager real Chromium smoke, including Observability and
  narrow layout: exit 0.
- Targeted lint: 0 errors, 16 warnings; git whitespace check: passed.

The initial concurrent relay suite produced one failure in the existing
P4 SSE timing test (120 ms fixture deadline). The unchanged test passed
in the subsequent isolated suite. This is a load-sensitive observation,
not proof that the production transport is immune to saturation.
Keep the combined load/chaos gate in P7.

Evidence logs: `/tmp/t3-native-mcp-p6-20261207` on the development Mac.

## Boundaries

The operator snapshot is local evidence, not continuous production
telemetry, an uptime SLO or an independent security review. A stuck main
process cannot serve its own heartbeat snapshot. Archive latency metrics,
full historical job totals, external alert delivery and multi-host
aggregation are not included. No live connector, public domain,
installed Electron/DMG or production deployment was exercised.
The web renderer was typechecked; real Chromium smoke exercises the
legacy manager. Independent review and the P7 stress/chaos tests remain
required before release. No live user state was intentionally modified.
