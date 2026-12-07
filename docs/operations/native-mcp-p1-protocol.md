# Native T3 MCP reliability - P1 protocol gate (2026-12-07)

## Scope

- Continue the P0 baseline at `46f3af618` in the same isolated worktree and branch.
- Prefer MCP `2025-11-25` for new handshake negotiation; retain `2025-06-18` for existing clients and the local DC Bridge. Unknown offered handshake revisions receive the preferred supported revision. The server's transport remains sessionful Streamable HTTP.
- Do not change authentication/grants, execution semantics, dependencies, production state, deployed relay, or the live desktop installation.

## Changes and regression coverage

| Area                | Implemented / verified                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native HTTP         | Initialize, initialized notification (202), ping, tools/list, tools/call, input/output schemas, session deletion (204), expired/missing session, and unknown protocol negotiation.                                                                                                                                                                                                                                                 |
| Negative wire cases | Invalid Origin, content type, Accept, unknown session/version, malformed JSON, invalid RPC, batches, unknown method, missing/wrong-type tool arguments. A real registered probe is not dispatched for invalid requests; a subsequent valid call succeeds.                                                                                                                                                                          |
| DC Bridge           | Refuse missing/unsolicited session IDs, incorrect response media/status, nonempty or incorrect notification acknowledgements, invalid JSON-RPC envelopes, malformed tool schema roots, duplicate tool names and invalid/cyclic pagination. Preserve the existing no-retry policy for tool calls; close a known session if connect fails.                                                                                           |
| Bundled DC stdio    | P0 strict discovery failure (25 malformed input schemas) reproduced with the security-pinned Zod 4 and the upstream Zod 3 converter. The bundled transport repairs malformed roots from the upstream tool argument schemas using Zod's input JSON schema generator. Preserve tool metadata, filtering, and call policy; do not downgrade dependencies. Strict SDK discovery now succeeds for all 25 tools in the isolated fixture. |
| P0 contract         | Unchanged versioned 71-tool manifest. Updated test fixtures to satisfy server TypeScript and lint, preserving real local execution checks and the original historical P0 measurement.                                                                                                                                                                                                                                              |

The DC Pure compatibility fix is in T3's bundled `child.mjs`; it does not repair a separately installed Desktop Commander server or its cloud connector. No new process result adapter was added.

## Verification

Run on macOS arm64, Node 24.14.0, using the installed P0 worktree dependencies.

| Suite                                  | Passing / total |
| -------------------------------------- | --------------: |
| Server MCP regression (34 files)       |       372 / 372 |
| Standalone Harness including DC Bridge |         94 / 94 |
| Relay                                  |         13 / 13 |
| Bundled DC sidecar and strict parity   |           8 / 8 |
| Total across these suites              |       487 / 487 |

After test-fixture typing/style cleanup, repeated the focused server suite (103/103) and the formatted Bridge/DC tests (10/10); these are subsets, not additional unique tests. Server typecheck exits 0 and targeted lint reports zero warnings/errors. TypeScript and lint findings in P0 test fixtures were corrected rather than changing runtime policy.

```sh
CI=1 ./node_modules/.bin/vp test run apps/server/src/mcp
(cd integrations/harness && npm test)
(cd integrations/relay && npm test)
node --test integrations/desktop-commander/*.test.mjs
(cd apps/server && ../../node_modules/.bin/tsc-rs --noEmit)
```

Logs and exit codes are retained locally in `/tmp/t3-native-mcp-p1-20261207/` (not committed). The tests use actual local HTTP and stdio transports, temporary workspaces and fixture authorization, not real ChatGPT OAuth registration or a public TLS endpoint.

## Exit gate / follow-on decisions

- [x] Support both selected stateful MCP revisions with backward compatibility.
- [x] Validate wire admission, JSON-RPC errors, tool schemas and session lifecycle locally.
- [x] Reject malformed Bridge replies and strict-discovery regressions; maintain the P0 71-tool contract.
- [x] Existing scoped regression, server typecheck and targeted lint pass.
- [x] Keep original checkout and live deployment untouched.

The newer sessionless MCP revision is intentionally not enabled in P1: the current relay, client grants, conversation binding and session lifecycle are designed around the handshake era. Evaluate the migration separately with real client capability negotiation and security review. The next gate is P2 (authorization, OAuth/token lifecycle, origin/resource binding and tenant isolation). P3 owns durable execution and typed safe job diagnostics, including missing/foreign jobs; P4/P7/P8 own public network tests, stress/soak tests and production release. P1 is not a production reliability or uptime certification.

Review: implementation and tests self-reviewed in the isolated worktree; no independent reviewer, deployed endpoint, or packaged desktop release was exercised.
