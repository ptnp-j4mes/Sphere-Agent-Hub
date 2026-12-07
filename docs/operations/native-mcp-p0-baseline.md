# Native T3 MCP reliability — P0 baseline (2026-12-07)

## Scope and isolation

- Base: `b9bcf07117a9e93fbd77a8d27036de9c00814bab` (origin/main, PR #6 merged).
- Worktree: sibling `T3-Commander-Hub-native-mcp-20261207`; branch `feat/native-mcp-reliability-20261207`.
- Original checkout `feat/dual-gateway-dc-bridge` at `b3530ccd9` contains tracked modifications and untracked Harness work, including autonomy, compaction, plugins and diagnostics. Left untouched; never reset or merge it.
- Node 24.14.0, pnpm 11.10.0, macOS arm64 fixture host. No live state, production credentials, domain, deployed relay, release, or app installation changed.
- P0 is a measurement and regression gate, not a production readiness certification. Production implementation changes belong to P1–P9.

## Reviewed contract

`apps/server/src/mcp/toolkits/harness/native-parity.v1.json` freezes the actual Harness toolkit on this base: 71 names, complete input schemas, 12 deduplicated success schemas, four MCP annotations per tool. Protocol version 2025-06-18. The capture fixture derives the contract from the actual registered toolkit; the parity tests compare it with the committed snapshot and reviewed tool names.

| Access / capability                           | Baseline behavior                                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery                                     | Native HTTP and DC Bridge advertise the same 71 Harness tools.                                                                          |
| Read-only grant                               | 18 read-only annotations; jobs requiring admission cannot be created merely because the underlying operation reads files.               |
| Supervised                                    | 53 non-read-only annotations, including tools that queue read operations; local approval/share policy governs execution and disclosure. |
| Full access                                   | Explicit local authorization for the client, profile and workspace; eligible jobs execute with the granted permissions.                 |
| Missing / foreign job, stale or revoked grant | Refused; no cross-owner result disclosure. Same owner can read its job through a new HTTP session.                                      |
| Cancellation                                  | Owned running process can be cancelled; completed job and foreign actions are refused.                                                  |

The manifest is not a positive execution test of every tool. General T3 MCP toolkits outside Harness are not counted. Autonomous model loop, new compaction and plugin WIP are not in this committed base; no independent model-driven subagent or new plugin capability is claimed. DC Pure has no native T3 task or atomic multi-file contract. Native `t3_dc_*` aliases still use the bundled local DC runtime; they do not establish independence from the local upstream package.

## Reproduce the local regression

Use the repository-pinned toolchain (the host default Node 26 is not the repository baseline):

```sh
node --version  # v24.14.0 on this host
pnpm --version # 11.10.0
pnpm install --frozen-lockfile
(cd integrations/desktop-commander && npm ci --ignore-scripts --no-audit --no-fund)
(cd integrations/harness && npm ci --ignore-scripts --no-audit --no-fund)
(cd integrations/relay && npm ci --ignore-scripts --no-audit --no-fund)
CI=1 ./node_modules/.bin/vp test run \
  apps/server/src/mcp/McpHttpServer.test.ts \
  apps/server/src/mcp/toolkits/harness/contract.test.ts \
  apps/server/src/mcp/toolkits/harness/dc.integration.test.ts \
  apps/server/src/mcp/toolkits/harness/native-parity.test.ts \
  apps/server/src/mcp/toolkits/harness/native-http-parity.test.ts
(cd integrations/harness && npm test)
(cd integrations/relay && npm test)
node --test integrations/desktop-commander/*.test.mjs
```

The HTTP test uses the real local MCP server, SDK transport, DC Bridge client, Harness controller/store and temporary workspace. OAuth authentication is supplied by a fixture callback, not a live registration or TLS endpoint. The DC Pure test starts the actual pinned upstream stdio server with an isolated HOME and temporary workspace; no cloud DC plugin is measured. Only the Pure discovery diagnostic uses a permissive result schema to inspect the malformed catalog; Native validation is not relaxed.

## Evidence

| Suite                                         | Passing / total |
| --------------------------------------------- | --------------: |
| Existing MCP HTTP / contract / DC integration |         96 / 96 |
| New manifest + HTTP parity                    |           3 / 3 |
| Standalone Harness including DC Bridge        |         90 / 90 |
| Relay                                         |         13 / 13 |
| DC sidecar actions and guard                  |           7 / 7 |
| DC Pure characterization                      |           1 / 1 |
| Total targeted tests                          |       210 / 210 |

HTTP parity exercises discovery, file write/read, batch edit, finite command, task creation/result, missing and foreign jobs, stale grant, reconnect with same owner, and active owned cancellation. Existing Harness tests exercise queued work, approval, timeout, checkpoint, OAuth pause/resume/revoke and child ownership. Relay tests exercise disconnect/reconnect, scoped routes, revocation and tenant isolation. The Pure characterization passes because it checks the observed limitations explicitly; it does not mean strict Pure discovery succeeded.

Representative single-run loopback timings (ms; native-http-parity recheck, Pure final). These are not p95, cloud/network timings or proof of a faster transport. Pure starts an interactive process, while the T3 finite command waits for completion, so those times are not equivalent.

| Operation         | DC Pure | DC Bridge → T3 | Native T3 |
| ----------------- | ------: | -------------: | --------: |
| Write file        |       6 |            423 |       609 |
| Read file         |       4 |            110 |       217 |
| Batch edit        |     N/A |            727 |       648 |
| Process call      |     208 |            213 |       223 |
| Task create       |     N/A |            110 |       111 |
| Agent result      |     N/A |              7 |         7 |
| List sessions     |       4 |            N/A |       N/A |
| Terminate process |     106 |      confirmed | confirmed |

Raw local run logs and exit codes: `/tmp/t3-native-mcp-p0-20261207/` (not committed). See `server.log`, `server-final.log`, `http-recheck.log`, `harness-ready.log`, `relay.log`, `dc-sidecar.log`, `pure-final.log`.

## Findings and phase ownership

| Finding                                                                                                                                                    | Disposition                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Initial Harness 71/90: 19 failures without the isolated DC runtime dependencies (including missing pdf-lib/exceljs/SDK).                                   | Resolved by installing the sidecar lockfile before running Harness; rerun 90/90. No production code change.                                                                                                                                            |
| DC Pure upstream 0.3.5 with SDK 1.32.1: strict tools/list rejected 25/25 input schemas (expected type object).                                             | Reproduced; diagnostic catalog 25 tools. Review compatibility in P1/P5; do not weaken Native validation. Exact upstream cause not established.                                                                                                         |
| DC Pure start_process response lacks structuredContent in this fixture.                                                                                    | Characterized; extract only returned owned PID from response for diagnostic status/cancel. P5 compatibility work.                                                                                                                                      |
| Missing/foreign/stale grant responses on committed base use generic invalid_request, "Harness operation refused. Check the local profile, grant and task." | Reproduced on both routes. Expected access denial; distinguish authorized diagnostics safely in P2/P3. Exact JOB_UNAVAILABLE symbolic code is not in this base.                                                                                        |
| Initial concurrent start/list cancellation experiment did not observe running job (http-final.log).                                                        | Recheck observes admission through the fixture's local store, then reads status and cancels through real HTTP; both routes pass. Potential admission contention not yet proven; P3/P7 must reproduce and investigate concurrent polling independently. |
| pnpm/vp refreshed six lines of deprecation metadata (no dependency version or integrity changes), including a Smithy custom logger redaction advisory.     | Keep lockfile unchanged for P0; review advisory and actual logger use during P2. No credential inspection or rotation performed.                                                                                                                       |
| Public endpoint, actual OAuth flow, TLS, packaged desktop and long soak/load are unmeasured.                                                               | P4/P7/P8 gates. Do not claim 100% production reliability.                                                                                                                                                                                              |

## P0 exit gate

- [x] Isolated base and preserved original WIP.
- [x] Reviewed versioned contract and explicit unsupported scope.
- [x] Reproducible local parity and targeted regressions with evidence and known limitations.
- [x] Record follow-on risks without changing runtime behavior.
- P1 can use this baseline. Production deployment is not approved by P0.
