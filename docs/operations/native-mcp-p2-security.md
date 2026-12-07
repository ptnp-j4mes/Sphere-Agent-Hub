# Native T3 MCP reliability - P2 authentication and session security (2026-12-07)

**Historical baseline:** this document describes the first P2 commit, `74ea3f82b`. See [P2 closeout](native-mcp-p2-closeout.md) for the completed refresh, direct DPoP, and live revocation work and its remaining deployment limits.

## Scope

Continue P1 at `8f1f5064e` in `feat/native-mcp-reliability-20261207`. The original checkout, installed application, live credentials and production relay were not modified. All authentication tests use isolated test configuration and SQLite; HTTP tests use temporary fixtures.

## Implemented controls

| Control                 | Implementation and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth resource audience | The authorization code's exact resource is included in the signed MCP access-token claims. Authentication requires that exact resource at /mcp and a non-proof-bound MCP bearer credential. Existing ordinary browser/provider session behavior is preserved.                                                                                                                                                                                                           |
| Canonical resource      | Explicit resource indicators must equal the canonical resource; query, fragment, userinfo, alternate paths and trailing slash are rejected. An omitted resource remains compatible with existing clients and is bound to the authorization endpoint's canonical resource.                                                                                                                                                                                               |
| Approval integrity      | Browser approval CSRF now includes resource and client state in addition to browser session, client ID, redirect and PKCE challenge. Modified approval parameters cannot reuse the old CSRF token.                                                                                                                                                                                                                                                                      |
| Signed token validation | Reject extra segments and noncanonical signature encodings. Verify the original signature, expiry, persisted revocation, and MCP audience before admission.                                                                                                                                                                                                                                                                                                             |
| MCP transport ownership | Bind the transport ID issued by the SDK to the authenticated environment and grant namespace. Authentication is checked on every request, including DELETE; unknown and foreign IDs return 404 without dispatch. SDK appends the session header via a pre-response handler; binding is registered after that handler.                                                                                                                                                   |
| Session admission       | Per-owner maximum 64, global binding/reservation maximum 4096, idle binding expiry 24h, pending initialization reservation 60s. Reserve before dispatch, recheck before issuing the binding, respond 429 on capacity, and reclaim bindings on successful DELETE/404. No eviction of another owner's live binding to admit a new connection. Concurrent fixture: 65 initializations, exactly 64 accepted, other owner remains usable and an explicit close frees a slot. |
| Access boundaries       | Existing read-only/supervised/full-access ceilings, OAuth PKCE S256, one-use authorization codes, relay route and ledger scoping, and harness workspace/grant checks continue passing their regression suites.                                                                                                                                                                                                                                                          |

## Upgrade and limits

- Previously issued MCP access tokens have no signed resource claim. They intentionally fail closed with a 401 OAuth challenge after this version is deployed. Reauthorize clients and review/regrant any local full-access permission. Reauthorization currently creates a new OAuth owner ID; it is not an automatic migration of old job ownership.
- The existing authorization-code-only grant and 30-day access-token expiry remain unchanged. **Automatic refresh-token rotation is not implemented.** A durable design must preserve a stable grant/owner identity, bind client/resource, rotate refresh credentials atomically, revoke the family, and update the scoped relay ledger. Do not advertise refresh support until the entire path is tested.
- Environment/relay routing and credential binding are not cryptographic sender-constrained device proof for third-party MCP clients. DPoP/device proof negotiation remains open; do not claim that a stolen valid bearer cannot be replayed at its authorized resource.
- Full-access explicitly authorizes OS-level shell operations and is not an OS filesystem sandbox. Revocation prevents new requests; already running processes, concurrent authorization/revocation races and durable job reconciliation require P3 and fault-injection testing. A revoked client cannot use its old transport to submit a new call.
- The bounded binding table is not a complete SDK session garbage-collection or DoS certification. Idle/aborted SDK allocation cleanup, sustained multi-tenant capacity and public route/origin enforcement require P4/P7/P8 verification. Current public gateway remains responsible for trusted proxy routing and its scoped token ledger.
- P0's Smithy advisory: a targeted scan found no direct AWS/Smithy SDK import in the searched application and integration source. No comprehensive transitive dependency audit or independent penetration test was performed.
- Decisions: strict legacy MCP reauthentication is preferable to treating an unbound token as valid; retain the old OAuth grant type rather than ship a refresh scheme that silently changes the Harness owner. Choose conservative local session limits and do not evict other owners.

## Verification

| Suite                                   | Passed / total |
| --------------------------------------- | -------------: |
| Server Auth + MCP regression (46 files) |      499 / 499 |
| Standalone Harness including DC Bridge  |        94 / 94 |
| Relay                                   |        13 / 13 |
| Bundled DC sidecar                      |          8 / 8 |
| Total across these suites               |      614 / 614 |

Server TypeScript typecheck exits 0 and targeted lint reports 0 warnings and 0 errors. P0's 71-tool catalog remains unchanged. RED/GREEN regressions cover cross-owner transport use and deletion, cross-resource token reuse, ambiguous resources, altered approval state/resource, token encoding, expiry/revocation and the concurrent session limit.

```sh
CI=1 ./node_modules/.bin/vp test run apps/server/src/auth apps/server/src/mcp
(cd integrations/harness && npm test)
(cd integrations/relay && npm test)
node --test integrations/desktop-commander/*.test.mjs
(cd apps/server && ../../node_modules/.bin/tsc-rs --noEmit)
```

Local evidence: `/tmp/t3-native-mcp-p2-20261207/` (logs and exit codes, not committed). Self-review only, no independent reviewer. The implemented local security regression gate passes. The full P2 roadmap is still open for refresh-token lifecycle and cryptographic device binding; production security readiness is not certified.
