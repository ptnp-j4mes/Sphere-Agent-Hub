# P3 — Durable Job Execution

Status: local implementation and regression gate. This builds on P0–P2 at
`15e774bfb`. It does not change the running installation or deploy the relay.

## Contract and client usage

The native MCP and DC bridge share the same persistent job store. Contract V2
preserves the 71 V1 tool names, previous required inputs, outputs and annotations.
New queueing calls accept optional `clientRequestId` and `waitMs` (0–12000).
Choose a unique request ID for each intentional operation, and keep it with the
exact request until a receipt is available. An identical retry uses the same
job ID and never admits another execution; a different request with that ID
returns a conflict. Without a request ID, legacy behavior creates a new job.

For example, submit a harmless command using
`t3_commander_start_process` with
`{"goal":"Check version","program":"node","args":["--version"],"clientRequestId":"version-check-001","waitMs":0}`.
Poll the returned ID with `t3_commander_read_process_output`. For agent jobs use
`t3_agent_get_result`, DC jobs `t3_dc_get_result`, external calls
`t3_mcp_get_result`, and workflow jobs `t3_harness_get`. A timeout or aborted
wait does not cancel or re-admit a persisted job. Explicit cancellation is a
separate operation; supported command/agent/external jobs can be cancelled
before dispatch. A running cancellation is a request, not proof of rollback.

Job identity is scoped to the OAuth owner and canonical workspace. After a
local grant rotation, explicitly opt in with `includeHistorical:true` on the
status call to retrieve a metadata-only historical receipt. Previous output
and arguments are not disclosed and old permission is not restored. A
different OAuth owner or workspace cannot retrieve that receipt. Keep the
stable owner via P2 refresh; reauthorizing with a new owner intentionally does
not inherit old jobs. Missing/foreign job lookup is reported as
`task_not_found`. Retry a busy journal with the same clientRequestId, not a
fresh one. Identical plan/artifact submission is also idempotent per job stage.

## Persistence and execution

- Retain the existing private JSON store to preserve compatibility. Flush a
  temporary record, atomically rename it, then sync its containing directory.
  Persist the queued receipt before acknowledging submission.
- Use monotonic job revisions and compare-and-set updates under job locks;
  serialize admission, and take an exclusive controller lease for the
  journal. Publish lock owner records atomically by hardlink. Reclaim only
  verified dead-PID locks, not live or unknown owners.
- Keep 256 active records (supervised quota 100) and up to 4096 archived
  records. Eligible settled terminal Full Access jobs move to the archive;
  an archived ID is still retrievable and deduplicated. Unreviewed recovery
  jobs stay active. When capacity is exhausted, reject admission rather than
  delete an acknowledged record. Active lists are not an archive index.
- Record executable hook intent before execution. After an interrupted stage,
  including an unfinished post-hook, preserve the job and checkpoint
  references and mark it blocked. Existing guarded single/batch checkpoint
  and rollback mechanisms remain in place. Failed commands and uncertain
  external/agent/DC/apply/hook effects require inspection.
- Preserve the live-only Full Access policy. A restart or grant change never
  silently restores execution permission. Agent Manager and the legacy
  harness expose local, revision-checked recovery confirmation.

## Recovery decision

| Recovery state         | Meaning                                                     | Local action                                                                 |
| ---------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| needs_reapproval       | V2 job never entered an executable stage                    | Regrant the same owner/workspace and explicitly reapprove the same ID        |
| needs_reconciliation   | Execution, hook, apply or outcome may have had effects      | Inspect files, checkpoint, processes and external systems; never auto-replay |
| cancelled_before_start | Queued command/agent/external job cancelled before dispatch | Terminal; do not replay                                                      |
| reviewed_no_replay     | Local operator closed the recovery review                   | Retain terminal status; not a claim of successful effects                    |

For uncertain work, close the review without replay after inspection. Start
a new intentional job only after reconciling actual effects. Do not use a
fresh request ID to bypass a conflict. Local review can make a settled Full
Access record eligible for archival, but never changes a failed job to
completed.

## Boundaries

This is bounded single-host persistence, not a distributed exactly-once
executor. OS power-loss, orphaned external subprocess effects, interrupted
third-party calls, full disk and legacy/unknown locks require operational
handling. A crash during the dead-lock recovery marker itself may require
local inspection; unknown/live owners are not force-removed. No automatic
archive deletion is implemented. Storage requires operator backup and
maintenance before the archive cap. Checkpoint rollback is guarded and
best-effort for filesystem changes, not a universal rollback of shell or
remote effects. Fsync and atomic rename were exercised on the development
Mac; other filesystems/platforms and long-running load are later gates.
No production-domain validation, installed-app smoke or independent
security review is claimed by P3.

## Verification commands

```sh
cd integrations/harness && npm test
# from repository root:
CI=1 ./node_modules/.bin/vp test run apps/server/src/auth apps/server/src/mcp apps/server/src/persistence/Migrations.test.ts apps/server/src/persistence/Migrations/055_OrchestrationV2.test.ts apps/server/src/persistence/reconcileV2PreviewMigration.test.ts
(cd integrations/relay && npm test)
node --test integrations/desktop-commander/*.test.mjs
(cd apps/server && ../../node_modules/.bin/tsc-rs --noEmit)
(cd apps/web && ../../node_modules/.bin/tsc-rs --noEmit)
```

Local test evidence: `/tmp/t3-native-mcp-p3-20261207` (development machine).

Verification results (2026-12-07):

- Server auth/MCP/migrations: 518/519 on the initial combined run; the
  one outdated queued-cancellation expectation was updated to assert the new
  authorized cancellation behavior and reject foreign/read-only callers.
  The affected integration test passed, followed by all 77/77 Harness MCP
  tests in the final targeted rerun. Thus all 519 distinct server cases
  passed across the combined and targeted runs, not one clean combined run.
- Standalone Harness: 111/111, including 14 new durability tests; the final
  targeted durability rerun passed 14/14.
- Relay: 14/14; DC sidecar: 8/8. Total distinct cases verified: 652.
- Server and Web typecheck passed. Targeted TypeScript lint reported zero
  errors and existing warnings; legacy JavaScript namespace-import lint
  errors remain (18 in the checked files). The new durability tests use
  namespace imports. No repository-wide lint-clean claim is made.
