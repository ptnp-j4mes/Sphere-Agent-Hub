# P9 — Continuous reliability, monitoring and recovery

Base: P8 commit `9c58ecd62`. This runbook is for the fork's self-hosted
Native MCP relay, not upstream T3 Connect/Alchemy. No production deployment,
live user state, real credentials or installed application was changed.

## Monitoring boundaries

- Existing P6 Agent Manager Observability remains the device-local view of
  grants, scheduler heartbeat, queue age, post-hooks and recovery blockers.
  A process cannot reliably monitor itself while hung. A remote monitor must
  observe missing samples, not interpret them as zero errors.
- Compose enables a separate relay monitor at 127.0.0.1:44081 **inside the
  container**. Do not publish that port or proxy it through Nginx. It refuses
  an unexpected Host, Origin, method or route. The public relay has no
  metrics route. Other processes with local container access are trusted.
- Counters are bounded in cardinality and reset on process restart; each
  sample contains an instance identifier and timestamps. Counters contain
  no user/device identifiers, scope URLs, credentials, request bodies,
  command arguments or response bodies.
- HTTP counters cover requests addressed to an existing permitted resource
  after route/registry resolution. They exclude health checks, pair calls,
  invalid routes, unknown tenants and registry lookup failures before that
  point. HTTP completion means the relay finished writing a response, not
  that the client received it or that an MCP job succeeded. 4xx may be
  expected authorization/refusal. Latency buckets include upload and
  streaming time; they are not valid-call MCP p95 metrics.
- Transport records attempts, completed reverse responses, explicit
  uncertain outcomes, disconnects, timeouts and upload/admission pressure.
  An upstream explicit unknown or an interruption after dispatch is
  uncertain; a completed HTTP response may still carry an error.
- The external unauthenticated probe verifies TLS with the configured trust
  store, exact scoped OAuth metadata and the anonymous MCP 401 challenge.
  It follows no redirect, never sends a token, executes no tool and emits
  no endpoint URL. It is a readiness probe, not authenticated availability.

## Operator sampling and alerting

Run in the authorized relay Compose directory:

```sh
docker compose exec -T relay node ops-check.mjs --expected-devices 1
# Preserve the preceding JSON on the monitoring host, not in a user workspace.
docker compose exec -T relay node ops-check.mjs --expected-devices 1 \
  --previous - < previous-sample.json
# On an independent monitoring machine with this exact reviewed source:
node integrations/relay/ops-public-probe.mjs YOUR_REAL_DNS_HOST /USER/ROUTE_ID
# Legacy single-device mode: omit the scope argument.
```

Schedule these read-only checks once per minute using the authorized host's
monitoring system; save samples in a protected location. Write a new sample
to a temporary file and rename it only after valid JSON is received. Supply
the previous valid sample to the next check. Keep missing/failed invocations
as separate alert evidence. Do not expose monitor output or Docker socket
access to the public. Alert delivery, scheduler, retention and escalation
contact are operator configuration and have not been installed.

Exit codes for local check: 0 healthy, 2 alert, 1 invalid/unreachable.
The external probe uses 0 passed, 2 failed, 1 invalid input. A first sample
has no delta; restart, a gap over five minutes, stale sample or counter
reset must not be used as zero-error evidence.

| Alert                            | Threshold / response                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Devices offline                  | Below explicitly expected count; inspect device, network and local T3 grant.                                                   |
| Stale heartbeat                  | Over 30 seconds; inspect relay/process health and host load.                                                                   |
| Pending/upload pressure          | At least 80% of aggregate configured limit; stop new work and inspect admission.                                               |
| Memory pressure                  | RSS at least 85% of configured limit (default 256 MiB); inspect host/container limits and request mix.                         |
| HTTP 5xx rate                    | More than 1% over at least 20 completed responses in the sample window; inspect status/transport and separate invalid callers. |
| Uncertain outcome                | Any new uncertain dispatch; reconcile the existing job/side effects before resubmitting.                                       |
| Capacity refusal                 | Any new capacity refusal; reduce concurrency and honor retry/backpressure.                                                     |
| Relay restarted / monitoring gap | Start a new baseline; investigate unexplained downtime.                                                                        |

These are initial operational alert thresholds, not the proposed SLO
thresholds. Tune only against real measured demand. Never turn off an
alert simply to pass a test.

## SLO and release evidence

The plan targets 99.95% relay monthly availability and at least 99.9%
successful connected **valid MCP calls**. Record numerator, denominator,
sampling interval, failed/missing samples, test build/commit and environment.
Measure external reachability independently; separately exercise a dedicated
read-only authenticated canary with an approved OAuth grant and validate
actual MCP responses. Include connection and protocol failures from that
canary, not just completed HTTP status counters. Keep real credentials
outside logs/source. Do not count anonymous 401 probes as authenticated
MCP success. A missing monitoring window is unknown, not up.

For a release review, collect:

- Actual 30-minute multi-stage workflow, 24-hour transport soak and
  seven-day monitored canary on the reviewed candidate.
- Actual public DNS/TLS, external ChatGPT connector consent, revocation,
  scoped isolation and verified tool result evidence.
- Signed notarized A-to-B update, rollback and preserved journal evidence.
- Independent security review; zero observed cross-tenant disclosures,
  lost acknowledged receipts or duplicate effects in the tested workloads.

The manual Native MCP endurance rehearsal workflow runs a real 30-minute
multi-stage fixture plus stress and short soak and retains logs with the
exact commit. It does not deploy or publish. It is opt-in to avoid
unrequested recurring runner usage. CI continues to run short regression
on each pull request. Hosted workflow has not been dispatched locally.

Local/authorized isolated test commands:

```sh
# Default CI smoke, then opt-in real duration:
npm test --prefix integrations/harness
npm test --prefix integrations/relay
T3_P9_LONG_SECONDS=1800 node --test integrations/harness/p9-endurance.test.mjs
T3_P7_STRESS=1 node --test integrations/relay/p7-load.test.mjs
T3_P7_SOAK_SECONDS=86400 node --test --test-name-pattern='paced relay soak' integrations/relay/p7-load.test.mjs
```

The endurance fixture uses six finite node commands, each within the
existing 10-minute per-command limit. It checkpoints between stages,
restarts the controller once, verifies a quiesced offline journal copy
with no active grant, and checks every receipt and effect. This is not a
single 30-minute command or autonomous model run. Soak uses synthetic
transport; the production canary is a separate test. Record actual
elapsed time, not configured duration alone.

## Incident response and recovery

1. Detect and record commit, sanitized metrics, timestamps and affected
   scope in the protected incident record. Distinguish offline, refused
   before dispatch, unknown after dispatch, and completed tool responses.
2. Stop new ingress when necessary; keep the last verified app/image and
   private state. Never clear a journal, delete a volume, or kill unrelated
   processes to recover service. Do not bypass OAuth or use DC as a blind
   retry after an uncertain Native request.
3. On the Mac use P6 observability and the local journal to reconcile.
   Poll original Job ID or reuse the exact original clientRequestId only
   where idempotency is supported. For needs_reconciliation inspect the
   actual effect; for needs_reapproval use local review. Revoke compromised
   session/device credentials separately. No recovery can undo arbitrary
   external effects.
4. Prefer reconnect or reviewed image rollback with the same compatible
   registry. Follow P8 rollback documentation. Verify health, exact
   endpoint, permissions and one read-only workflow before resuming.
5. If registry data is lost, use the safe fresh-state recovery below.
   If journal data is lost, restore only a protected, consistent offline
   copy with ingress stopped; inspect uncertain effects and revoke
   grants before admitting any work. Never replay restored pending jobs
   merely because the old record looks queued.

## Backup and restore

The new multi-user SQLite utility is an operator-only CLI. Run as the relay
service user with private source and backup parent paths on an authorized
host. Before taking a production backup, stop ingress and pause registry
administration, quiesce the relay and make sure its state is consistent.
For Docker use an authorized one-off container with the stopped registry
volume mounted read-only and a separate protected backup volume mounted
writable. The utility never selects Docker projects or mounts by itself.

```sh
node registry-recovery.mjs backup /absolute/registry /absolute/new-backup
node registry-recovery.mjs verify /absolute/new-backup
node registry-recovery.mjs restore-reenroll /absolute/new-backup /absolute/new-state
```

The backup uses SQLite VACUUM INTO, integrity/foreign-key checks, private
permissions and SHA-256; files and new directory are synced. It is not
encrypted or digitally signed; protect the copy and trusted manifest with
encrypted storage, restricted access and off-host retention. Never share
the registry archive or put it in CI artifacts. The source and backup
are not overwritten. Restore validates the backup and creates a fresh
folder only. All old device grants and unused enrollment codes are
removed, then the restored users must explicitly enroll again. This
deliberately trades reconnect convenience for avoiding resurrection of
revoked credentials. Before cutover verify the current authorized user
list (the backup may contain users since removed), revoke old OAuth
sessions on the devices, and issue new enrollment codes. Keep ingress off
until validated. No automatic live switch or restore is implemented.

This CLI is for SQLite multi-user mode only. Legacy JSON registry, local
journal, MCP history and OAuth state require separate protected offline
backups. Stop the app/relay, retain ownership and permissions, rehearse on
an isolated volume, and reconcile permissions after the backup point.
RPO/RTO must be measured in actual disaster rehearsal. Establish backup
frequency and retention according to operational risk; do not claim
zero data loss from backups alone.

## Local P9 evidence (2026-12-07)

- Relay regression after external probe integration: 45/45. Harness:
  144/144. Native MCP and auth: 512/512; DC sidecar: 8/8; release policy: 9/9. New P9 tests cover private monitoring, metrics, alerts,
  backup/restore, external readiness and multi-stage endurance.
- Full relay load: 10,000/10,000, 20 devices, 40 concurrent calls,
  p95 78.27 ms, 792 calls/s, zero wrong-tenant responses. Peak process
  RSS 237 MiB on the development Mac; this is close to the nominal
  256 MiB container limit. Do not claim Docker fleet capacity until
  stress-tested at its actual limits.
- Reconnect: 100/100, p95 10.27 ms. 30-second transport soak: 240/240,
  p95 35.27 ms. Both synthetic.
- P8 stalled-upload test now flushes request headers and observes actual
  two-upload reservation before checking refusal, rather than polling
  new requests hoping reservation has occurred. Ten repeated cases
  passed while other tests were running, plus the full suite/stress.
  Original P8 timing failure was not reproduced; exact original cause
  remains unproven. No production timeout or quota was loosened.
- 12-second endurance smoke: six finite stages, 13.766 seconds elapsed,
  one restart, offline copy verified, no missing receipts or duplicate
  fixture effects. Full 30-minute test was not run.
- Actual Docker ARM64 image passed health/readiness, loopback monitor,
  CLI delta, offline-device alert and empty-registry backup/restore.
  Populated backup with three synthetic users, revoked device and
  pending enrollment was exercised in Node tests. Nginx TLS/WSS fixture
  passed public probe and registry-preserving rollback to the P8 image.
- Local targeted lint and whitespace checks pass; author self-review only. No production deploy,
  signed release or independent security review.

Logs on development Mac: `/tmp/t3-native-mcp-p9-20261207`.

## Remaining production gates

P0–P9 local implementation does not establish measured production
reliability. Public host/domain/TLS, real connector and signing setup
remain P8 prerequisites. The 30-minute workflow, 24-hour soak, seven-day
canary, container saturation profile, external alert delivery, backup
retention/restore policy and independent review are still unverified.
