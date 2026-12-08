# SAH : Sphere Agent Hub public auto-release (macOS ARM64)

## Release contract

Agent Hub is isolated from upstream T3 Code stable/nightly channels. Local
preview builds continue to omit the update feed by default. Only explicitly
configured, signed macOS Agent Hub builds have a public GitHub feed.

The official public repository is ptnp-j4mes/Sphere-Agent-Hub. Keep its latest
GitHub release dedicated to Agent Hub; publish upstream T3 Code releases to a
different repository. No user credential or private state may enter release assets.
The signing workflow verifies the update manifest, ZIP, DMG and blockmaps and creates a draft. A separate reviewed promotion workflow changes the live feed.
The public GitHub provider reads the latest regular GitHub release; the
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
4. No GitHub PAT or macOS Keychain token is required to download public signed
   releases. GitHub Actions uses its scoped GITHUB_TOKEN to publish. Keep
   signing secrets in the protected release environment, never in artifacts.
   Create a second environment, `agent-hub-production`, restricted to main
   with required reviewers and self-review prevention. Set its environment
   variable `AGENT_HUB_PRODUCTION_ENABLED=true` only after configuring these
   controls. The enable flag is not a substitute for GitHub protection rules.
5. Back up the existing app bundle and the private ~/.t3-agent-hub directory
   using a protected local backup (it contains sensitive session information).
   Install the first signed DMG manually: an ad-hoc-signed preview cannot
   securely bootstrap into a different Developer ID identity via Squirrel.

## Prepare and promote a release

Merge the exact reviewed code to main first. Tag that commit with an increasing
version, for example v0.0.45-agenthub.20261204.5 (never reuse a release tag).

    git tag v0.0.45-agenthub.20261204.5
    git push origin refs/tags/v0.0.45-agenthub.20261204.5

GitHub Actions requires the tag commit to be on main, installs locked
dependencies, audits production integrations, runs regression and P7 stress
gates, signs and notarizes the app, verifies both ZIP and DMG contents,
runs the packaged MCP History and scoped OAuth/MCP smoke tests, and creates
a **draft**. The live feed remains unchanged. The draft has exact source/run
markers and SHA256SUMS; the matching Actions artifact is retained for 30 days.
A missing signing secret, validation failure or pre-existing release blocks
candidate creation. Review any partial draft before retrying; never reuse a tag.

Before promotion, record the candidate commit, signed test evidence, independent
security review, long workflow, 24-hour soak, seven-day canary, actual deployment
TLS/OAuth/ChatGPT, signed update and rollback rehearsal. Use restricted candidate
distribution/manual install for the canary and a controlled signed staging update
feed for an A-to-B upgrade rehearsal; the production latest feed cannot test
an unpublished draft. Verify the real public feed after promotion.

From Actions on main, run **Promote verified Agent Hub release**, enter the
candidate tag, successful signed workflow run ID and release review reference,
and explicitly confirm the production gates. The protected production environment
must be enabled and approved. The promotion compares every downloaded draft
asset with the verified run artifact, checks exact checksums, run provenance,
main ancestry and increasing version, then publishes it as latest. Do not
edit draft assets manually or bypass this gate. Administrators must protect
tags and restrict direct release editing: workflow policy cannot stop an
administrator from bypassing it.

## Client update

Use the existing Settings / About / Check for Updates or sidebar update pill.
The app uses the public feed and existing release notes/download/installation
UI. It will not switch to upstream T3 Code's channel. Before installing, stop
submitting MCP requests and finish/cancel pending jobs. The journal guard
checks known pending jobs and unreadable records; it is a snapshot, not a
cross-process admission lock. Disconnect remote ingress, finish/cancel jobs,
reconcile uncertain effects and revoke the local execution grant before the
installation window to avoid a new admission racing the snapshot. The existing updater stops backend instances
and records attempted versions. History and settings are stored outside the
app bundle.

For legacy clients built before this public-feed change, a missing or expired
Keychain token can prevent update checks. To recover the legacy updater, provision
a fresh fine-grained token scoped to the repository with Contents: read-only,
replace the password in macOS Keychain Access (service `T3 Agent Hub Update Token`,
account matching the repository in the installed client, e.g.
`ptnp-j4mes/T3-Commander-Hub` for a legacy installation; the current public repository is `ptnp-j4mes/Sphere-Agent-Hub`), and restart the app. Never share the token.
Alternatively, download and manually install the verified public signed DMG;
public release downloads do not require a token. New public-feed clients do
not need the legacy Keychain token.

Do not bypass signature checks. If installation fails, manually reinstall
the last verified signed DMG and restore protected backups if needed.
Automatic rollback is not implemented. Do not publish a lower version as a
new update or replace a signed asset under an existing tag. Reinstall a trusted
prior DMG manually if necessary; publish a tested forward-fix with a higher
version. Do not restore old credentials or replay jobs without reconciling
effects and revocations after the backup.

## Verification

Local tests verify feed configuration, brand/channel isolation, the job guard
and artifact metadata. A real signed public release A-to-B update with
Download, Restart & Install and data preservation requires valid Apple signing
credentials. Passing mocked updater tests is not
proof of a successful production auto-update.
