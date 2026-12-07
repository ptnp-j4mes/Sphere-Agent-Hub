# P4 — Native Relay Reliability

Base: P3 commit `ff6ac66b9`. Local implementation and scoped regression
evidence, not a production deployment.

## Decisions and behavior

Keep the existing outbound authenticated WebSocket and scoped SQLite device
registry. Reconnect only transport; never replay a request frame, restore an
old Full Access grant, or migrate an interrupted stream to a new device.
Native MCP and DC Bridge continue to use the P3 durable job contract.

| Control                            | Default                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------- |
| Bidirectional WebSocket ping/pong  | 10 s interval; terminate after a missed pong on the next check               |
| Reconnect                          | Exponential equal jitter, 0.5–30 s; reset after 30 s stable connection       |
| Backend health                     | Loopback metadata probe every 15 s; reconnect after two consecutive failures |
| Upload deadline                    | 15 s; incomplete upload closed without dispatch                              |
| Non-SSE request                    | 180 s hard deadline after dispatch                                           |
| SSE                                | 180 s idle/progress deadline, 30 min maximum lifetime                        |
| HTTP request body                  | 2 MiB                                                                        |
| Buffered uploads                   | 4 MiB per device, 16 MiB total                                               |
| WebSocket queued send data         | 8 MiB per device; 24 MiB relay request admission threshold                   |
| Pending requests including uploads | 12 per device; 96 globally in multi-user mode                                |
| Authenticated upgrade budget       | 30 per minute per enrolled device; 32 concurrent registry checks             |

Readiness is not liveness: /healthz is relay process health and /readyz
checks whether at least one authorized device is connected. The controller
checks the primary backend directly on loopback, independently of the public
gateway request quota. No additional public health endpoint or credential
disclosure is introduced. Health detection is bounded by network and probe
response time, not a hard real-time guarantee.

Ordinary requests retain their total deadline. SSE progress extends only the
idle deadline, never the lifetime ceiling. The relay preserves upstream event
bytes and acknowledges chunks after downstream writes; it does not invent
events or promise SSE resume. Disconnect propagates through the gateway even
before upstream response headers. Shutdown closes outstanding transport work
and partial uploads. An already-admitted P3 job is a separate local record.

## Failure semantics and client recovery

- `503` with `x-t3-request-outcome: not-dispatched` indicates the relay
  refused the request before forwarding it. A short Retry-After is provided.
- `503` or `504` with `x-t3-request-outcome: unknown` means a dispatched
  request may have had effects. It does not suggest blind retry.
- An interrupted response after headers may end abruptly instead of
  returning a new HTTP status. Treat its outcome as unknown.
- For P3-compatible tool submissions, choose a unique `clientRequestId`
  per intentional operation. Use `waitMs: 0` to return the durable receipt
  promptly. Poll an existing Job ID. If a response was lost and no ID is
  known, repeat the exact supported tool request with the original request
  ID; do not substitute a new key. This does not make OAuth exchanges or
  arbitrary third-party calls idempotent.
- A stalled/partial upload is closed before dispatch. No partial body is
  forwarded. One tenant's upload reservations cannot take the entire
  global upload budget on their own.
- Nginx example explicitly disables automatic upstream retries. Real
  proxy timeout and rate-limit policy must be validated on the deployed host.

## Verification (2026-12-07)

The original relay suite contained 14 tests. The final suite contains 28:
14 new cases cover silent relay detection, long/idle SSE, upload reservations,
upload deadlines, 32 authorized devices, cancellation before headers,
per-device byte limits, uncertain timeout, graceful shutdown, backend loss,
saturation-safe probing, jitter, and real relay restart/reconnection. Observed
the initial seven regressions RED, then GREEN; additional regression cases
also reproduced their intended failures before the fixes. The reconnect
restart smoke uses a new relay instance on the same port and persisted
enrollment.

- Relay suite: 28/28, exit 0.
- Standalone Harness and DC Bridge: 111/111, exit 0.
- Targeted server Harness MCP, OAuth, session registry, desktop remote IPC
  and artifact build tests: 176/176, exit 0.
- DC Sidecar: 8/8, exit 0.
- Total distinct scoped regression cases: 323/323.
- Isolated Linux Docker image build and /healthz, /readyz smoke: passed.
  Local tag: `t3-agent-hub-relay:p4-local-smoke-20261207`.
- Git diff whitespace checks passed. Final review is author self-review,
  not independent reviewer approval.

Commands (from repository root):

```sh
npm test --prefix integrations/relay
npm test --prefix integrations/harness
CI=1 ./node_modules/.bin/vp test run apps/server/src/mcp/toolkits/harness apps/server/src/auth/McpOAuth.test.ts apps/server/src/mcp/McpSessionRegistry.test.ts apps/desktop/src/remote/DesktopNativeRemote.test.ts scripts/build-desktop-artifact.test.ts
node --test integrations/desktop-commander/*.test.mjs
RELAY_SMOKE_IMAGE=t3-agent-hub-relay:p4-local-smoke-20261207 bash integrations/relay/deploy/smoke-image.sh
```

Logs on development machine: `/tmp/t3-native-mcp-p4-20261207`.

## Remaining gates

The real HTTP MCP/P3 tests and reverse relay restart tests passed separately.
The proposed combined actual MCP job + lost receipt + relay server restart
test could not be executed in this session because the tool rejected the
test command. Do not claim the combined path is verified. Verify it at the
P7 integration/chaos gate, alongside sustained load, large-buffer memory
measurement, genuine network failure, and slow clients.

No TLS/DNS, live ChatGPT connector, deployed Nginx config or installed
desktop build was exercised. The isolated Docker smoke only verifies image
startup and readiness before enrollment, not production traffic. Capacity
limits are selected defaults, not measured production memory guarantees.
P4 does not guarantee zero 504s or exactly-once side effects. Do not deploy
or merge solely on this local evidence.

Compatibility: the legacy installer now copies registry-sqlite.mjs, already
imported by relay.mjs. No installer was run on the host.
