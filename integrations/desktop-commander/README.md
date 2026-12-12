# Sphere Agent Hub — Desktop Commander integration

Experimental local host tools bundled with the Sphere Agent Hub macOS preview.
The preview uses its own SAH home (~/.t3-agent-hub) and Electron profile.
The existing SAH orchestrator and its OAuth server remain the remote gateway.
Desktop Commander 0.3.5 and its MCP SDK run as a local stdio sidecar, with
telemetry disabled; no proprietary Desktop Commander relay is included.

## Set up the macOS preview

Install Sphere Agent Hub.app alongside T3 Code. Connect your own approved SAH
external OAuth client through the existing SAH connection flow (read-only for
inspection, supervised for requests). Do not expose a local MCP port directly
to the public internet. Cloud connectivity and ChatGPT custom-app setup
require the operator's own account and approval.

Run the local administrator tool from Terminal:

```sh
APP="/Applications/Sphere Agent Hub.app"
ADMIN="$APP/Contents/Resources/agent-hub/admin.mjs"
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/T3 Agent Hub" "$ADMIN" init
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/T3 Agent Hub" "$ADMIN" status
```

The packaged init command extracts the bundled runtime locally (no npm install required).
After upgrading from DC 0.3.4, run this command again for the legacy export
sidecar: it initializes runtime-export-v3 without replacing existing grants,
exports or action records. The native harness extracts runtime-v3 automatically.
It creates ~/.t3-agent-hub/agent-hub/config.json (disabled),
export/ (only explicitly shareable files) and actions/ (private approval
records). After approving an external OAuth client in SAH, find its exact
session ID using the SAH auth session list command for the Hub home or the
Connections interface. Grant access locally:

```sh
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/T3 Agent Hub" "$ADMIN" grant '<oauth-session-id>'
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/T3 Agent Hub" "$ADMIN" list
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/T3 Agent Hub" "$ADMIN" review '<action-id>'
ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/T3 Agent Hub" "$ADMIN" revoke
```

Grant and review require interactive local confirmation. Revoking this grant
disables these six tools on subsequent requests; revoke the OAuth session
in SAH as well to stop the client's other SAH tools. Never share bearer tokens.
The state folder must remain private. The host administrator can configure
fixed command recipes in actions/recipes.json (mode 0600); the default is
a harmless architecture probe. Command arguments cannot be supplied remotely.

## Tools

- t3_desktop_list_files — relative directory path; at most 100 entries.
- t3_desktop_read_text — relative UTF-8 text path, max 32 KiB, returns SHA-256.
- t3_desktop_list_recipes — lists host-approved recipe IDs and labels.
- t3_desktop_request_write — proposes replacement of an existing file with
  the expected SHA-256. The file is unchanged until local approval.
- t3_desktop_request_recipe — proposes a fixed host-defined recipe by ID.
- t3_desktop_action_status — reports pending, expired, running, succeeded,
  failed or rejected for requests belonging to the approved client.

Read-only OAuth clients cannot create actions. Approval is local only.
Pending requests expire after 15 minutes. The queue is intentionally limited
to 50 records; archive completed records locally. A command has a 30-second
timeout and bounded output; recipes are trusted administrator-defined
commands, not an OS sandbox. If the process crashes during an action, a
running record may require local inspection rather than an automatic retry.

Only the curated export tree is exposed. Never grant your whole home,
repository, secrets, or production data. Hidden files, symlinks, path
traversal, unsupported formats, oversized files, and hardlinked reads
are rejected. Keep the export and state trees under the administrator's
control, not writable by untrusted processes. Filename filtering is not
secret detection. Revocation does not interrupt an already-started action.
Unrestricted remote shell and arbitrary desktop GUI control are not exposed.

## Development

From this directory, use Node.js 22.12 or newer:

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test guard.test.mjs actions.test.mjs
```

For a development server with a separate SAH home, set the following host
environment variables: T3_AGENT_HUB_DC_NODE (absolute Node executable),
T3_AGENT_HUB_DC_BRIDGE (absolute bridge.mjs), T3_AGENT_HUB_DC_CONFIG
(absolute path to the private JSON grant). The config is read on each request.
The earlier explicit ENABLED, CLIENT_SESSION, ROOT and STATE environment
variables are still accepted only if CONFIG is not set.

For a macOS ARM64 preview build, run from the SAH root:

```sh
vp run build:desktop
node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --build-version 0.0.45-agenthub.20261126.1 --output-dir release/agent-hub --skip-build
```

MIT license notice for the upstream package: LICENSE.desktop-commander.

## Foreground remote command (ChatGPT Secure MCP Tunnel)

The locally installed `t3-hub` launcher uses the packaged Hub backend and the
official OpenAI `tunnel-client`. No GUI or separate Desktop Commander process
is required. The build has no Sphere Connect cloud configuration, so this is a
private OpenAI tunnel, not the T3-hosted relay.

1. In https://platform.openai.com/settings/organization/tunnels create a
   private tunnel associated with the intended ChatGPT workspace. Obtain a
   restricted runtime API key (Tunnels Read + Use), not an admin key.
2. Run `t3-hub run` locally; it prompts for the tunnel ID and hidden key once.
   Approve the dedicated SAH MCP client in the browser using the existing
   OAuth pairing UI (choose Read only or Supervised). It does not bypass SAH
   authentication. The key and authorization header are local mode-0600
   files, referenced by the tunnel runtime rather than placed in argv.
3. Keep this terminal open. Use http://127.0.0.1:43974/ui to inspect tunnel
   readiness. ChatGPT: Plugins > Add custom MCP server > Connection: Tunnel;
   select your private tunnel. The local client supplies the SAH OAuth
   authorization header; the plugin's upstream auth selection is No
   Authentication if supported. Restrict tunnel access to approved users:
   all callers of this tunnel share the one local OAuth client's privileges.
4. Optionally, from a second local terminal, run `t3-hub grant-desktop`.
   Confirm the client grant on the host. This enables only the curated
   export tools, not unrestricted commands. `t3-hub revoke-desktop` turns
   off direct export access; revoke the SAH OAuth session to stop all access.
5. Use http://127.0.0.1:43973 for the local Hub web interface and configure
   providers in its separate state. Ctrl+C stops both processes.

The launcher smoke test verifies the packaged backend and unauthorized MCP
rejection. The live Platform tunnel, browser OAuth, provider activation,
and actual ChatGPT plugin discovery require account-owner setup and have
not yet been verified end to end.

## ngrok mode (no OpenAI Platform tunnel or runtime API key)

The launcher can use an existing ngrok account and assigned HTTPS domain
instead of OpenAI Secure MCP Tunnel. This is a single-machine development
gateway; do not expose an unrestricted SAH backend or an organization-wide
workspace through it.

```sh
t3-hub ngrok
# or set the assigned domain explicitly:
t3-hub ngrok --domain YOUR-ASSIGNED-DOMAIN.ngrok-free.app
```

On first launch, enter the assigned domain from
https://dashboard.ngrok.com/domains and type `start` to allow public access.
The launcher remembers only the domain. It uses the locally configured ngrok
account and binds the backend, gateway, consent page and inspector to
127.0.0.1. Request inspection is disabled. No API key from OpenAI Platform
is needed for this connection.

After the READY message, create a private ChatGPT custom MCP server connection
using the printed HTTPS /mcp URL, OAuth and dynamic client registration (DCR).
Install the plugin, then initiate the OAuth flow. The gateway only accepts
ChatGPT's documented OAuth callback routes. Follow the link to the local
approval page **in a browser on this Mac**. In a second local Terminal run:

```sh
t3-hub pairing
```

Enter the one-time code into the **local** approval page within five minutes.
Choose Read only first or Supervised if you intend to start/message agents.
The gateway never exposes the native approval/decision endpoints, web
dashboard, settings, filesystem or terminal APIs directly. The browser
consent page is on 127.0.0.1:43977. A failed approval requires starting the
sign-in again. The backend still verifies and revokes its own OAuth sessions;
the ingress also stores only hashes of public-origin-issued access tokens.
Only the dedicated public-origin sessions are forwarded. Do not approve
unexpected OAuth requests.

For optional direct Desktop Commander tools, run:

```sh
t3-hub sessions
t3-hub grant-desktop --session '<approved-mcp-session-id>'
```

Grant only the exact session you recognize. This remains limited to the
curated export folder and approved command recipes; the local admin still
reviews each requested action. `t3-hub revoke-desktop` disables direct access.
Revoke the OAuth session through SAH Connections to stop other tools.

```sh
t3-hub status
t3-hub ngrok-test
```

Ctrl+C stops the local server, gateway and ngrok process. Use the same domain
for later runs to retain the plugin's server URL. An ngrok free-plan browser
warning may appear during OAuth; inspect the hostname before continuing.
The native read-only or supervised session remains subject to SAH permission
checks. The direct Desktop tools are disabled until an explicit local grant.

The automated ngrok-test runs with a temporary SAH state and loopback ports:
metadata origin pinning, blocked paths, redirect allowlist, local consent,
PKCE token exchange, MCP initialize/tools/list, and session revocation.
It does not open a public endpoint. Actual ngrok transport and ChatGPT
installation require the account owner's confirmation and are not implied
by the local test results. The gateway is experimental and not a hardened
multi-tenant service.

## Self-hosted Dev relay

See ../relay/README.md for the deployment and enrollment workflow.
Use t3-hub remote after the dedicated Dev HTTPS relay is deployed. The
existing ngrok and OpenAI tunnel modes are unchanged. Device pairing and
native SAH OAuth approval are separate; the Dev relay is single-device.
