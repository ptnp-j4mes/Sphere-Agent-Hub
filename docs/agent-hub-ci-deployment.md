# Agent Hub CI and self-hosted relay delivery

## Active workflows

- CI: focused Agent Hub regression, macOS desktop/web/server typechecks,
  lint, MCP/IPC/updater tests, desktop bundle build and Linux relay smoke.
  The aggregate Check job requires both core and runtime jobs to pass.
- Agent Hub signed release candidate: macOS ARM64 signed drafts, triggered
  by explicit v*-agenthub.* tags on reviewed main commits.
- Promote verified Agent Hub release: manual, main-only, protected production
  gate that verifies the exact candidate bytes and publishes the latest feed.
  See agent-hub-auto-release.md for signing and approval setup.
- Prepare Agent Hub self-hosted relay: manual, main-only test/build/package
  workflow. It produces artifacts; it does not declare a production deployment.
- Agent Hub security audit: locked integration dependency audit and tracked
  sensitive-filename checks. High/critical dependency findings fail the audit.
  This is not a comprehensive secret scanner or a full supply-chain audit.

All active jobs use standard GitHub-hosted runners. The previous upstream
workflows are preserved verbatim (except the existing Agent Hub tag exclusion)
in .github/workflows-upstream/ for reference. They do not execute there.
The removed upstream jobs included mobile, Windows, AUR, upstream cloud
deployment, nightly release, PR utilities and upstream performance/reporting
checks. The focused CI is not a replacement for every upstream test suite.
Restore an upstream workflow only after reviewing runner, credentials,
target and cost. GitHub-hosted usage in a private repo can consume paid minutes.

## Prepare a relay release

From Actions, choose Prepare Agent Hub self-hosted relay, then Run workflow
on main. Download the artifact matching the reviewed commit. It contains
COMMIT, SHA256SUMS, relay-linux-amd64.tar.gz and relay-source.tar.gz.

Verify the artifact came from the expected repository/run/commit, and verify
SHA256SUMS on the authorized server. The image archive is for Linux amd64.
For another architecture, build from the verified exact source instead.
No cloud infrastructure credentials, production SSH keys, hostname, or
user state are required to prepare an artifact. The isolated image smoke also
checks TLS ingress, actual WSS, scoped routes, certificate validation and
registry persistence across image replacement using a temporary Docker network
and fixture certificate.

## Apply to an existing authorized relay host

This is a manual operator step until the real destination and deployment
credentials are configured. Do not assume the CI machine is the host.
Use the existing Compose project name, data volume and environment settings.
Back up relay state and preserve the last working image and configuration.
Coordinate active sessions, stop ingress and stop the relay before taking a
consistent offline copy of its private volume (including SQLite files).
Protect backups as credentials, retain filesystem ownership/mode and test
restoration in an isolated volume. Never delete the live volume. Extract the verified source to a
staging directory; review changes against the deployed source. Preserve the
existing private .env and persistent volume. Do not overwrite them with
examples. Review the Nginx route allowlist if it changed.

For Linux amd64, the tested image can be imported with:

    sha256sum -c SHA256SUMS
    gzip -dc relay-linux-amd64.tar.gz | docker load

Use a reviewed Compose override selecting the exact image tag printed in
COMMIT (t3-agent-hub-relay:<commit>) with pull_policy: never. Keep the existing
Compose project name and configuration. Validate docker compose config -q
before updating. Apply with docker compose up -d --no-build --wait using the
existing base file and reviewed override. Never use down -v. For other
architectures, build the verified source on the target. Confirm /healthz
returns 200 and /readyz with the correct Host returns 200 when the enrolled
device is online (503 is expected before enrollment or while disconnected).
Verify TLS, OAuth discovery, MCP connection and tenant isolation before
declaring success. Do not expose port 44080 directly. If deployment fails,
restore the previous reviewed image/config with the same private volume and
verify its state compatibility. If schema rollback requires restoration,
reconcile any enrollments/revocations after the backup first; a stale registry
must not resurrect revoked credentials. Do not replay interrupted MCP calls.
A lost receipt must be reconciled against its existing Job ID or stable
clientRequestId, not submitted again under a new key.
Refer to integrations/relay/README.md for enrollment and Nginx configuration.

## Continuous reliability

Use [P9 monitoring and recovery](operations/native-mcp-p9-continuous-reliability.md)
for sample/alert operation, the manual endurance workflow and external
release gates. The relay image smoke also checks private monitoring and
safe SQLite backup/restore. Production promotion still requires reviewed
external evidence; do not treat local CI or a short smoke as a canary.

## Known boundaries

The original Cloudflare/PlanetScale/Clerk/Axiom deployment is retired here.
Historical failed/cancelled deployment records remain on GitHub. New
production deployment success must be based on the actual server health,
not an artifact build. Real production host access and automation credentials
are not configured by this change. Signed Agent Hub releases still require
Apple signing/notarization credentials; public downloads do not require a client token.
