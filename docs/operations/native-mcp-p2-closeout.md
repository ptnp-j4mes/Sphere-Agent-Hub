# Native MCP P2 closeout - authentication and session security

Date: 2026-12-07. Worktree branch: feat/native-mcp-reliability-20261207.
Baseline: 74ea3f82b. All changes and tests use the isolated worktree, test SQLite databases and loopback fixtures. No live credentials, installed app, original checkout, public endpoint, release or remote branch were modified.

## Implemented gate

- SQLite migration 63 stores refresh credential HMACs, client/resource binding, owner/session ID, runtime mode, proof key, expiry and consumed state. Initial issuance and rotation are transactional. The refreshed access token has the same owner ID and scopes. A matching replay revokes the entire family; wrong client/resource/proof is refused. Concurrent exchange, restart and expiry are covered.
- New MCP OAuth grants have access tokens of up to 24 hours and a fixed refresh/grant lifetime of up to 30 days. The family is capped at 512 refresh records. Earlier access tokens remain valid until their individual expiry unless the grant is revoked. Reauthorization after family expiry is explicit; credentials without the signed resource claim from before P2 still require OAuth again. Refresh does not increase access or automatically regrant local Full Access.
- Native direct MCP supports optional ES256 DPoP. An approval with dpop_jkt binds its authorization code; proof is validated at exchange, MCP authentication and refresh, including replay checks, method/URI and access-token hash where applicable. Bound tokens cannot fall back to Bearer. Ordinary Bearer clients remain supported.
- Public scoped Relay intentionally remains Bearer-only. It does not advertise DPoP, refuses proof-bound authorization requests, and rejects DPoP headers/schemes at ingress rather than stripping proof and silently issuing Bearer. A remote sender-constrained flow requires trusted public-target binding across URL translation and actual client interoperability; this is not claimed as implemented. Relay enrollment/credential isolation remains separate from OAuth sender constraint.
- Relay refresh admission is restricted to the issuing scope, persists hashes only, checks expiry and retains consumed refresh hashes so the backend can detect replay. Ledger limit: 4096 records. Gateway restart and cross-tenant requests are tested.
- DC Bridge refreshes an expired credential before establishing a new transport. It never replays a tool after refusal. Atomic private credential storage plus an exclusive cross-process refresh reservation prevents duplicate refresh submission; ambiguous exchange requires a fresh login rather than a blind retry.
- Harness verifies the current OAuth grant in Full Access and supervised modes. Tests wait for a real subprocess to start, revoke its grant, and verify the delayed side effect does not occur and the job is not replayed. Revocation cannot undo completed effects or guarantee containment of escaped/unmanaged OS processes. Production panel grant checks are cached for up to one second, and runtime cancellation is cooperative/polled.

## Verification

| Suite                                                          | Passed / total |
| -------------------------------------------------------------- | -------------: |
| Server authentication, MCP and migration regression (49 files) |      518 / 518 |
| Standalone Harness including DC Bridge                         |        97 / 97 |
| Relay (rerun after ingress proof downgrade regression)         |        14 / 14 |
| Bundled DC sidecar                                             |          8 / 8 |
| Total                                                          |      637 / 637 |

Server TypeScript typecheck: exit 0. Targeted TypeScript lint: 0 warnings, 0 errors. JavaScript lint baseline comparison against 74ea3f82b on the same nine changed JS paths: both baseline and current have 37 namespace-import errors and 7 pre-existing warnings (no increase); legacy style cleanup is intentionally not part of the security change. The proof downgrade test reproduced HTTP 200 before the fix and returned HTTP 400 after it. No independent security review was performed.

Evidence: /tmp/t3-native-mcp-p2-close-20261207/ (test logs and exit codes; not committed). Commands:

```sh
CI=1 ./node_modules/.bin/vp test run apps/server/src/auth apps/server/src/mcp apps/server/src/persistence/Migrations.test.ts apps/server/src/persistence/Migrations/055_OrchestrationV2.test.ts apps/server/src/persistence/reconcileV2PreviewMigration.test.ts
(cd integrations/harness && npm test)
(cd integrations/relay && npm test)
node --test integrations/desktop-commander/*.test.mjs
(cd apps/server && ../../node_modules/.bin/tsc-rs --noEmit)
```

## Phase decision

P2's local supported-mode implementation and regression gate is complete. This is not a production security certificate. Public TLS/domain, real ChatGPT OAuth refresh, packaged desktop update, remote sender-constrained DPoP if supported by the client, and broader capacity/fault/security review remain deployment and relay validation gates. P3 should proceed with durable job execution, checkpoint/recovery, idempotency and reconciliation after interruption.
