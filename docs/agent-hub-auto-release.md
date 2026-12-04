# T3 Agent Hub private auto-release (macOS ARM64)

## Release contract

Agent Hub is isolated from upstream T3 Code stable/nightly channels. Local
preview builds continue to omit the update feed by default. Only explicitly
configured, signed macOS Agent Hub builds have a private GitHub feed.

Keep the source repository private and its latest GitHub release dedicated to
Agent Hub. Publish upstream T3 Code releases to a different repository.
The workflow verifies and publishes the update manifest, ZIP, DMG and blockmaps.
The private GitHub provider reads the latest regular GitHub release; the
verified release has a SemVer suffix of -agenthub.DATE.RUN but is published as
a regular GitHub release. Unsigned previews must not replace latest.

## One-time administrator setup

1. Obtain a Developer ID Application certificate from an Apple Developer team.
   Export its private key and certificate as a password-protected .p12.
2. In GitHub repository Settings, configure environment agent-hub-release
   and protect release tags/approvals so only trusted maintainers may release.
   Add environment secrets CSC_LINK (base64 of the .p12), CSC_KEY_PASSWORD,
   APPLE_API_KEY (App Store Connect .p8 contents), APPLE_API_KEY_ID and
   APPLE_API_ISSUER. Never commit these values or paste them into chat.
3. Agent Hub uses Developer ID signing and notarization without upstream
   T3 Code's restricted passkey entitlements/provisioning profile. If those
   capabilities become necessary, configure a separate Agent Hub profile.
4. Create a fine-grained GitHub personal access token scoped only to the
   private repository, with Contents: read-only (Metadata: read-only is
   implicit). On macOS open Keychain Access and create a password item:
   name "T3 Agent Hub Update Token", account "ptnp-j4mes/T3-Commander-Hub",
   password the read-only token. Do not paste the token into chat, shell
   history, environment variables, application config or release assets.
5. Back up the existing app bundle and the private ~/.t3-agent-hub directory
   using a protected local backup (it contains sensitive session information).
   Install the first signed DMG manually: an ad-hoc-signed preview cannot
   securely bootstrap into a different Developer ID identity via Squirrel.

## Publish a release

Commit and push the exact tested code first. Tag that commit with an increasing
version, for example v0.0.45-agenthub.20261204.5 (never reuse a release tag).

    git tag v0.0.45-agenthub.20261204.5
    git push origin refs/tags/v0.0.45-agenthub.20261204.5

GitHub Actions installs locked dependencies, runs update/history regression
tests, builds and notarizes the app, verifies the ZIP/DMG/update metadata and
notarization, runs the packaged MCP History smoke test, then uploads verified
assets to a draft and publishes the draft as latest. A missing signing secret,
validation failure or pre-existing release blocks publishing. Review any
partial draft before retrying. Do not publish a tag until all intended runtime
changes are committed.

## Client update

Use the existing Settings / About / Check for Updates or sidebar update pill.
The app uses the private feed and existing release notes/download/installation
UI. It will not switch to upstream T3 Code's channel. Before installing, stop
submitting MCP requests and finish/cancel pending jobs. The journal guard
checks known pending jobs and unreadable records; it is a snapshot, not a
cross-process admission lock. The existing updater stops backend instances
and records attempted versions. History and settings are stored outside the
app bundle.

If a token is missing or expires, provision a fresh read-only token and restart.
Do not bypass signature checks. If installation fails, manually reinstall
the last verified signed DMG and restore protected backups if needed.
Automatic rollback is not implemented.

## Verification

Local tests verify feed configuration, brand/channel isolation, the job guard
and artifact metadata. A real signed private release A-to-B update with
Download, Restart & Install and data preservation requires valid Apple signing
credentials and a read-only client token. Passing mocked updater tests is not
proof of a successful production auto-update.
