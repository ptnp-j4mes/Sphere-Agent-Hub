# P7 — Stress and chaos testing

Base: P6 commit `6e38a13e1`. All tests use temporary private journals and
workspaces, loopback servers and synthetic credentials. No production
deployment or live user state is involved.

## Workloads and reproducibility

The default Harness, Relay and native HTTP parity suites now exercise
bounded P7 smoke cases. The opt-in `T3_P7_STRESS=1` workload increases
counts without bypassing the production admission, rate or permission
limits.

Run from the isolated repository checkout with the pinned dependencies:

```sh
# Complete scoped regression
npm test --prefix integrations/harness
npm test --prefix integrations/relay
node --test integrations/desktop-commander/*.test.mjs
CI=1 ./node_modules/.bin/vp test run apps/server/src/mcp apps/server/src/auth

# Large local workloads and the three-route benchmark
T3_P7_STRESS=1 node --test integrations/harness/p7-stress.test.mjs
T3_P7_STRESS=1 node --test integrations/relay/p7-load.test.mjs
CI=1 T3_P7_STRESS=1 ./node_modules/.bin/vp test run apps/server/src/mcp/toolkits/harness/native-http-parity.test.ts
T3_P7_STRESS=1 node --test integrations/desktop-commander/native-parity.test.mjs
# Repeat only the 30-read comparison with the smaller status workload
CI=1 T3_P7_BENCH=1 ./node_modules/.bin/vp test run apps/server/src/mcp/toolkits/harness/native-http-parity.test.ts

# Paced transport soak (4 calls/s per enrolled device, two devices)
T3_P7_SOAK_SECONDS=86400 node --test --test-name-pattern='paced relay soak' integrations/relay/p7-load.test.mjs
```

### What is measured

- Local native MCP: ten SDK clients, 10,000 valid calls to the real
  status tool for one completed job. No intentional retries; failures
  are counted. P50/P95/P99/max include all measured call durations.
- Remote reverse-link MCP: six SDK clients, 400 valid status calls
  through actual Relay and Device transport. Fixture authorization
  substitutes the OAuth authenticator; it does not exercise production
  DNS/TLS or the public native gateway's OAuth token ledger. The
  workload respects the per-device 600/minute rate budget.
- Relay transport fleet: 20 scoped enrolled devices, two concurrent
  calls each, 500 calls per device (10,000 total). The backend is a
  synthetic HTTP echo server that returns the addressed tenant and
  exact payload; no claim of 818 actual agent jobs per second.
- Deterministic jobs: 1,000 read-only workflows through the real
  controller and durable store. Submissions use stable request keys,
  check deduplication and final result/progress, and verify all receipts,
  including archived records. This workload does not depend on a model.
- Recovery: 100 records (50 uncertain and 50 never started) across one
  actual worker process exit; 100 separate link disconnect/reconnect
  cycles. The latter are not 100 controller crashes.
- Lost receipt: an actual native MCP request starts a finite fixture
  command, relay closes while it is executing, and the original response
  is interrupted. Relay restarts on the same port with its persisted
  enrollment. The exact request key returns the same job ID, and the
  filesystem contains one append.
- Runtime crash: an isolated real controller exits after a finite
  command produces a fixture append and before its result is settled.
  The recovered receipt is blocked for reconciliation, cannot resume
  as a never-started job, and does not replay the append.
- Edge coverage: 2 MiB body, oversize rejection, partial uploads that
  reserve the per-tenant byte budget, a 100 ms paused reader, and
  deterministic SSE idle/progress/absolute deadline checks.
- Three-route comparison: 30 sequential completed reads of the same
  small fixture text for each route. Pure DC uses bundled STDIO;
  Native and Bridge include T3's durable job scheduling and execution.
  They are not identical security or persistence contracts. The
  additional reverse-relay status benchmark is not a read benchmark.

### Finding and fix: admission lock contention

The initial heavy job run reached 960 completed workflows and failed
admission with EEXIST before the full workload settled. The initial
10,000 native status calls produced eight Journal busy errors.
At the same time, the 400 relayed status calls succeeded. This
demonstrates a real contention problem, not a protocol schema failure.

The focused RED test holds an admission lock and queues eight callers
from independent store instances. The old implementation creates eight
competing filesystem lock candidates. The GREEN test confirms no
waiting candidates and FIFO ordering. A process-local queue keyed by
the canonical journal directory now permits only its head to compete
for the existing durable interprocess lock. The total 2.5-second wait
budget is preserved, with at most 128 local waiters. Expired waiters
cannot execute later. The file lock, ownership, revision checks,
recovery, and fail-closed admission remain unchanged. FIFO is local
to each process; cross-process fairness is not guaranteed. Overload
may still return a deliberate busy response.

The strict 10,000-call local MCP and 400-call reverse-link MCP workloads
passed after the FIFO fix, including the p95 gates of 500 ms and 2 s.
The next heavy workflow run still encountered admission backpressure
after 960 completed workflows. To isolate the remaining bottleneck,
the full-journal regression seeds 256 terminal records, adds 2 ms of
fixture-only latency to each record open, and submits a 16-job burst.
The serial scan rejected 13 of 16 admissions with Journal busy.
Reading batches of at most 16 records concurrently passed all 16
admissions and preserved the original archived receipt and its
idempotency key. The scan preserves identity validation, sort order,
and fail-closed handling of read errors other than ENOENT. This
does not relax the 2.5-second budget or guarantee that every load
pattern can be admitted.

The previous P4 real SSE smoke used 120 ms fixture deadlines and failed
once during concurrent P6 regression. The deterministic timer test
verifies deadline semantics independently of host scheduling. Real
relay stream/transport tests remain enabled; production deadline values
were not changed to make a test pass.

## Local workload evidence (2026-12-07)

| Workload                                                     | Result                                                                  |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Strict local Native MCP status, 10 SDK clients               | 10,000/10,000 successful after FIFO; p95 <= 500 ms                      |
| Real reverse-link MCP status, six SDK clients                | 400/400 successful after FIFO; p95 <= 2,000 ms                          |
| Synthetic relay fleet, 20 enrolled devices                   | 10,000/10,000; zero wrong-tenant responses; 818 calls/s; p95 69.92 ms   |
| Reverse-link reconnect                                       | 100/100; p95 9.84 ms                                                    |
| Real deterministic workflows, after bounded scan fix         | 1,000/1,000; zero missing receipts or duplicate executions              |
| Journal after 1,000 workflows                                | 256 active, 744 archived                                                |
| Workflow admission                                           | p50 406.94 ms; p95 930.57 ms; max 1,070.46 ms                           |
| Runtime exit recovery                                        | 100/100 records; 50 uncertain, 50 never started; zero automatic replays |
| Relay restart during a command                               | Same job ID recovered; one append                                       |
| Runtime exit after command effect                            | Receipt recovered; one append; reconciliation required                  |
| Maximum payload, oversize refusal, slow client and deadlines | Passed                                                                  |
| Full-journal latency injection                               | 3/16 before scan fix; 16/16 after                                       |
| Corrupt record identity                                      | Admission and list both refuse                                          |
| Paced relay soak smoke                                       | 120/120 calls over 15 seconds; p95 20.91 ms                             |

The 1,000-workflow run uses a single real scheduler and the full journal
limits, and includes checking every retained receipt and replay key.
Elapsed time was 221.57 seconds. Admission is a job-creation metric,
not the status-tool latency gate. The initial local status workload
had eight failures in 10,000 calls; the post-FIFO strict run exited
successfully, but its exact quantiles were not emitted to the log.
The thresholds are verified by test assertions; do not assign invented
quantile values. Fleet RSS was 71 MiB at baseline and 231 MiB at peak.
These are local workload measurements, not cloud capacity estimates.

### Three-route read benchmark

Thirty sequential completed reads per route, same fixture text:

| Route                   | Successful reads | p50 ms | p95 ms |
| ----------------------- | ---------------: | -----: | -----: |
| Bundled DC Pure (STDIO) |            30/30 |   1.10 |   2.87 |
| Native T3 MCP           |            30/30 | 242.17 | 368.51 |
| DC Bridge to T3         |            30/30 | 252.29 | 406.45 |

The two T3 measurements include durable scheduling and final result
delivery. The Pure measurement is direct STDIO with different safety
and persistence semantics. Pure was sampled in a separate local run.
No general throughput ranking for arbitrary workflows follows from
this small read benchmark. The latest post-scan status smoke used
60 local calls (p95 34.02 ms) and 30 relayed calls (p95 18.42 ms);
these are separate from the larger status stress gate.

### Regression

- Harness and DC Bridge: 143/143 after the bounded scan change.
- Server MCP/auth and desktop integration regression: 603/603 before
  the final scan optimization; targeted Harness server rerun afterward:
  85/85, including the 30-read comparison and native lost-receipt chaos.
- Relay: 32/32; bundled Desktop Commander: 8/8.
- Targeted new/modified test lint passed. No repository-wide lint or
  independent security audit is claimed.

## Remaining release gates

A local stress pass is not production reliability certification.
The 24-hour soak and seven-day production canary cannot be represented
by a short smoke. The existing finite command limit is ten minutes,
and the optional composite agent limit is three minutes; an actual
single 30-minute job is not supported by those operations. A long
multi-stage workflow/checkpoint test is needed for the plan's
30-minute workload gate; do not raise limits just to claim a pass.
The paced relay soak measures transport only.

Production DNS/TLS, actual ChatGPT OAuth/connector integration,
signed installed-app build, independent security review and
deployment/rollback validation remain P8/P9 work. No push or merge
is implied. The local metrics are not guarantees of 99.95% uptime,
99.9% future request success, or exactly-once arbitrary effects.

Raw logs are retained locally at
`/tmp/t3-native-mcp-p7-20261207`. The synthetic workspace and journals
are disposed by the fixtures.
