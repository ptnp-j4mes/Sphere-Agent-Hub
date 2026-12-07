# P8 — Production release and deployment readiness

## Release and deployment procedure

Use [Agent Hub auto-release](../agent-hub-auto-release.md) for signing,
candidate preparation, manual promotion and app rollback. Use
[CI and self-hosted relay delivery](../agent-hub-ci-deployment.md) and the
[relay runbook](../../integrations/relay/README.md) for the authorized host.

A tag on reviewed main now prepares a signed draft only. Promotion requires
a separate main-branch workflow, explicitly enabled production environment,
human review, a successful candidate run, exact artifact and draft hashes,
and a version newer than the current feed. The production enable flag does
not enforce required reviewers by itself; configure the GitHub environment,
tag protection and release-edit access. The trusted workflow does not verify
the content of an external review reference or replace the operator's review.

The relay preparation workflow validates the actual Docker image and
Nginx HTTPS/WSS configuration on an isolated network before packaging
Linux amd64 source/image archives. No deployment host is selected by CI.
Preserve the existing project, enrollment registry, image and proxy
configuration. Stop ingress before offline backup, rehearse restoration on
a separate volume, and reconcile enrollment/revocation changes before
restoring older state.

## Local verification, 2026-12-07

- Base: P7 commit `9559fbeb3`; isolated native-MCP feature checkout.
- Release manifest/promotion policy: 9/9 tests. Initial RED tests caught
  absent DMG, duplicate manifest paths, conflicting legacy hashes, symlink
  asset, and incomplete/forged checksum list. Promotion refuses stale
  versions, wrong run/commit/workflow, incomplete approval and draft
  tampering. GitHub jobs themselves were not dispatched.
- Relay Docker ARM64 image built and passed health/readiness. Docker
  Nginx verified HTTPS and WSS with a temporary certificate, certificate
  validation, wrong-Host rejection, HSTS, scoped routes and private route
  refusal. An earlier ingress returned 401 instead of rejecting an
  unexpected Host with 421. Fixed before rerun. Replaced the candidate
  container with the locally retained P4 image, retaining the disposable
  SQLite registry and client enrollment; reconnect/read succeeded. This
  is an image rollback rehearsal, not a live migration or backup restore.
- npm production integration audits: a high-severity cross-spawn advisory
  (GHSA-w3gc-668g-rf8f) was present in 7.1.0. Pinned 7.1.1 and changed only
  its lock record, preserving platform/libc metadata. Rerun: no high or
  critical findings in the three integrations. DC retains seven moderate
  findings in the ExcelJS/archive/glob dependency chain; no forced
  incompatible downgrade was performed. This is not a comprehensive
  security audit.
- DC sidecar regression: 8/8. Harness: 143/143. Updater/artifact:
  175/175. Release policy: 9/9. Targeted lint: zero errors/warnings.
- Relay regression: 32/32 in isolated rerun. A combined run during the
  desktop packaging process failed the P7 maximum-payload/stalled-upload
  assertion (200 instead of expected 503). It passed unchanged in isolation.
  Root cause under combined host load is not established; repeat and
  investigate before production. Do not consider the isolated pass proof
  of saturation immunity.
- All four modified/new Actions YAML files parse and their shell steps
  pass bash syntax checks. Hosted runner, real signing, artifact upload
  and promotion are not verified.
- Local ARM64 no-feed candidate .9001 built after using the existing Rust
  toolchain path; verified DMG checksum and actual packaged scoped OAuth/MCP
  backend smoke. Final .9002 repackages the same JS bundles with the
  patched sidecar lockfile and bundled runtime archive. It is intentionally
  unsigned, not eligible for the public update feed. Final DMG checksum,
  mounted DMG/extracted ZIP bundle ID/version, selected runtime byte
  comparison, bundled cross-spawn 7.1.1 and packaged scoped OAuth/MCP
  smoke all passed. Strict codesign verification fails on the unsigned
  local app; no notarization or signed update is claimed.

## Production release blockers

- Public DNS name, authorized remote host, trusted public TLS certificate,
  firewall and real external ChatGPT connector must be supplied/tested.
- No valid Developer ID signing identity on this Mac. Read-only GitHub
  environment and signing-secret-name queries returned HTTP 404; whether
  environments are absent or inaccessible is unverified. Create/verify
  the signing environment/secrets and protected promotion environment
  before triggering the workflows.
- Real signed notarized A-to-B update/rollback with preserved job state,
  independent security review, 30-minute multi-stage workflow, 24-hour
  soak, seven-day canary and the concurrent relay test observation remain
  release gates. Use manual restricted candidate distribution for canary
  and a controlled signed staging feed for upgrade rehearsal. Production
  latest is never modified as part of local testing.
- The pre-install job guard is a snapshot, not an atomic admission
  fence. Disconnect remote ingress, finish/cancel/reconcile and revoke
  grants during the install window. Automatic desktop rollback is not
  implemented. Do not claim production reliability or 100% uptime.

Evidence directory on development Mac: `/tmp/t3-native-mcp-p8-20261207`.
No production host, live app, live private state, remote branch, tag or
GitHub release was intentionally changed.
