# Sphere Agent Hub Self-hosted Relay 0.1.0

Development preview with legacy single-device mode and an opt-in SQLite multi-user mode. The Dev server exposes an
HTTPS MCP endpoint and holds a hash-only device registry. A Mac initiates an
authenticated outbound WebSocket. The relay forwards only the existing OAuth
and MCP routes to the Mac's local SAH gateway. SAH retains its own OAuth PKCE,
local consent, user-session permissions and revocation. It does not run the
user's agents or shell commands on the Dev server.

## Before deployment

- Use a dedicated Dev hostname reachable from ChatGPT over HTTPS, with a valid
  trusted TLS certificate. Confirm organizational authorization and workspace
  permission to create the MCP app.
- Install Docker Engine and Compose on the Dev machine. Use an existing Nginx
  reverse proxy or install one. Do not expose the relay's internal port 44080
  directly to the Internet.
- The Mac already has the Sphere Agent Hub preview and the local launcher. For
  another Mac with the preview installed, run integrations/relay/install-device.sh
  from the source repository. Node.js 22.13 or newer is required for the relay server.
- Legacy mode intentionally supports one device. Use the opt-in SQLite mode below for multiple users on one hostname. Each user still needs a separate enrolled device/T3 environment; there is no shared-OS multi-tenant sandbox or SSO.

## Dev server

Copy this directory (or the release archive) to Dev. Fill in the actual hostname:

```sh
cp .env.example .env
# Edit RELAY_PUBLIC_HOST and, if necessary, RELAY_BIND_PORT in .env.
docker compose config -q
docker compose up -d --build --wait
docker compose ps
curl -f http://127.0.0.1:44080/healthz
```

Adapt deploy/nginx.conf.example to your actual hostname, certificate paths and
loopback port. The map belongs in Nginx's http context. Enable the site only after
confirming it does not conflict with existing configuration. Run nginx -t before
reloading. Preserve the exact route allowlist and disable request/response
logging that might contain Authorization headers, OAuth queries or credentials.
The sample excludes the local approval and general SAH web/API routes.

Before pairing, /healthz on loopback returns 200 while /readyz with the correct
Host returns 503. This means the relay process is alive but no device is online.

## Pair the Mac

Generate a one-time enrollment code on Dev in an authorized administrator
terminal. Do not paste it into chat or a shared log.

```sh
docker compose exec relay node admin.mjs pair
```

On the Mac:

```sh
t3-hub remote --domain YOUR-DEV-HOSTNAME
```

Enter the one-time code when prompted (hidden input). The code is valid for
five minutes and can be consumed only once. Type start to connect the device.
The Mac stores its device credential in a private local file. Dev stores its
hash, not the plaintext key. Use the same command without --domain later.
Only one local Hub backend may run; quit the Hub GUI or previous launcher
first. Ctrl+C stops the agent and local backend. The transport reconnects
after disconnects, but interrupted requests are never replayed.

Wait for the launcher's READY message. Verify discovery against the actual
Dev hostname, then create or update the private MCP app with
https://YOUR-DEV-HOSTNAME/mcp using OAuth and dynamic client registration.
The old ngrok plugin URL must be replaced; do not reuse it unchanged.

For ChatGPT OAuth consent, open the consent link in a browser on the Mac
running T3. Generate a separate SAH OAuth approval code in a second terminal:

```sh
t3-hub pairing
```

Approve Read only first, then use Supervised only if needed. The native
local consent screen uses native HTML form controls and a decorative Sakuga
VFX stage (with reduced-motion support). The original Sakuga VFX core from
finktheartist/sakuga-vfx commit `58e1fae697fde98957d4bdad21e9ae8184bed7bf`
(MIT; see LICENSE.sakuga-vfx.txt) is pinned by SHA-256 and served only in a
bounded, non-interactive local sandboxed iframe with an opaque origin.
No external assets or dependencies are loaded. The parent CSP allows only
the exact hashed CSS and a small hash-pinned first-party event sender; the
vendor script is never executed in the credential-bearing document. Only
fixed action names (select, press, reject) cross to the frame, never access
values, typing events, codes, tickets, tokens or URLs. The frame has no
same-origin, form, popup, navigation-to-parent, or network-fetch permission.
It cannot change the authorization result or delay native submission.
Non-approval pages remain script-free. Missing or corrupted VFX assets,
blocked frames, disabled JavaScript and reduced motion do not prevent the
native approval or rejection. The parent rejects framing and limits forms
to the local origin. Verify the callback provider, full callback URL
and public endpoint; client-supplied application names are not verified.
Approval tickets expire after five minutes and are consumed once. The
gateway checks the same-origin POST, CSRF token, exact callback URI and
allowed form fields before accepting or redirecting an approval.

Full Access remains opt-in only for the eligible, unambiguous native
ChatGPT approval with its ticket-bound code. Gemini Web retains its
existing static read contract. The device enrollment and OAuth grant are
separate authorization steps. The direct Desktop Commander tools also
require the existing local session-specific grant and retain their local
approval requirements.

## Operations and revocation

```sh
docker compose exec relay node admin.mjs status
docker compose logs --tail=100 relay
docker compose exec relay node admin.mjs revoke
```

Revoking the device prevents new relay requests and terminates its active
connection when checked by the server (including the periodic heartbeat).
Revocation does not undo actions already executed on the Mac. Revoke the
individual OAuth session in SAH as well when removing ChatGPT access.
After device revocation, use t3-hub relay-forget on the Mac before enrolling
again. Back up the private relay-state volume securely. Do not copy local
OAuth credentials, pairing codes or the Mac's state to Dev.

The relay logs request IDs, allowed route names, connection state and completion
outcomes only, not request content or token values. This is operational logging,
not a complete compliance-grade audit trail. The service requires trusting the
Dev host and its TLS proxy: it transports MCP requests and responses. Ingress
rate limits and streaming/request size/time bounds are deliberately modest.
Review public exposure with the organization before production. The gateway
does not provide unlimited remote terminal or GUI control.

## Verification

```sh
npm ci --ignore-scripts
npm test
# On a Mac with the installed preview:
t3-hub relay-test
t3-hub ngrok-test
```

Tests cover exact routes, enrollment and one-time use, connection authorization,
duplicate device refusal, filtered headers, streamed responses, revocation,
and real SAH OAuth PKCE + MCP initialization/tool discovery through a reverse
WebSocket on loopback. Compose uses a non-root read-only container and a
private state volume. The actual Dev TLS hostname, production reverse proxy,
network policy and ChatGPT app registration must still be tested after deployment.

## Native Remote in Sphere Agent Hub (macOS preview)

The preview version 0.0.45-agenthub.20261126.3 adds **Remote > Dev Relay...**
to the native application menu. The controller, OAuth/MCP gateway and reverse
WebSocket connection run in Electron's main-process runtime, using the existing
primary local SAH backend. No separate Python launcher, ngrok, Desktop Commander
remote plugin or external Node CLI is required to start the relay in this mode.
The SAH provider engines retain their existing runtime requirements.

1. Deploy the Dev relay and issue the one-time enrollment code using its
   administrator command (this is a server-side administration operation).
2. Open the Sphere Agent Hub app and choose Remote > Dev Relay.
3. Pair the Mac with the dedicated HTTPS hostname and one-time code.
4. Select Start remote. Connected means the authenticated WebSocket is open.
   Verify public HTTPS discovery before installing or updating the ChatGPT app.
5. For a ChatGPT OAuth approval, continue to the local browser page. In Dev Relay,
   select Read only or Supervised and Create OAuth code, then paste the code into
   the local approval form. The desktop bearer stays in the local main process.
6. Select Stop to disconnect without stopping the SAH backend. Closing the panel
   does not disconnect; quitting the app closes the relay. An interrupted
   connection reconnects with backoff while the app remains open.

The native mode uses the same private enrollment record as the foreground
launcher. Do not run both modes simultaneously. An existing app with active
threads must remain running for remote work to continue. Native remote is opt-in
and does not start automatically at launch. Direct desktop tools retain their
existing local grants and approval boundaries. Legacy mode supports one enrolled Mac per instance; SQLite mode routes to one enrolled Mac per user. This feature is not a replacement for a provider
engine's required CLI or SDK.

The native integration fixture in native-fixture.mjs exercises the installed
SAH server, controller and relay with an isolated temporary state; no external
connection is made. The Python test harness is only used for automated tests,
not the native application runtime.

## SQLite multi-user mode

Set `RELAY_MULTI_USER=1` in the relay server environment before starting
Compose. The registry is `relay-users.sqlite` in the private relay-state
volume. This is a separate registry from legacy device.json/pair.json;
existing credentials are not migrated or accepted in multi-user mode.
Re-enroll each device explicitly; do not delete the old state.

```sh
docker compose config -q
docker compose up -d --build --wait
docker compose exec relay node admin.mjs pair user01
docker compose exec relay node admin.mjs pair user02
docker compose exec relay node admin.mjs status
docker compose exec relay node admin.mjs revoke user01
```

Enter each one-time enrollment code only on the user's own Sphere Agent Hub
device. The updated native Remote > Dev Relay panel accepts the same
hostname and code, and displays the exact user-scoped MCP URL:

```text
https://mcp-dev.example.com/mcp/user01/<43-character-base64url-route-id>
```

The route ID is random and stable for that enrollment. It is a routing
identifier, not a secret, OAuth session ID, device key or access token.
It rotates when the device is revoked and re-enrolled. The legacy
Python/ngrok launcher is not a scoped OAuth client.

Hosted Desktop requests routeVersion 2 during enrollment. Upgrade the relay
and Nginx before enrolling new devices. Older clients that omit routeVersion
continue to receive legacy /user-id/route-id URLs; existing enrollments retain
their exact stored scope, metadata, OAuth audience and token ledger. There
is no redirect or alternate alias for either format. To migrate an enrolled
device, explicitly revoke it, forget the local enrollment, and enroll again;
then reconnect OAuth clients using the newly issued URL. A pre-v2 server
may return a legacy URL to a new Desktop, which is displayed as such.

New scopes use a scope-specific private backend OAuth audience. Both public
discovery paths include the full enrollment scope (for example
/.well-known/oauth-protected-resource/mcp/user01/route-id). Reserved
managed/compatibility profiles cannot request v2. Do not roll back to a relay
version without v2 routing while v2 devices remain enrolled.

OAuth issuer, resource and RFC 8414/9728 metadata URLs are scoped to
the enrollment. The native gateway validates/rewrites the resource
and issuer for its own local backend and stores token hashes in an
enrollment-specific private ledger. Cross-tenant bearer tokens are
rejected by the destination gateway; SAH independently authenticates
and authorizes MCP tool calls. Each device must own its own local
backend and workspace. Do not enroll multiple users against one
shared local OS account/backend and assume it is a sandbox.

The SQLite registry uses transactions for one-time enrollment and
revocation. It stores user/device metadata and hashes, not plaintext
keys. One device per user, up to 64 users, 12 in-flight requests per
device and 96 globally. Request limits and rate counters are bounded.
Revocation blocks new requests and the heartbeat closes the revoked
connection; completed side effects cannot be recalled. A transport
disconnect cancels in-flight requests and reconnects without replay.
Legacy mode and scoped mode both retain the local OAuth/approval
policy (remote OAuth issues read-only or supervised sessions).
No public access is enabled automatically.

Use the updated Nginx route allowlist in deploy/nginx.conf.example.
Run nginx -t on the actual Dev host before loading it. The isolated
Docker HTTPS/WSS and enrollment persistence rehearsal is available via
`RELAY_SMOKE_IMAGE=<built-tag> bash deploy/smoke-tls.sh`. To rehearse
rollback to a distinct local image, set `RELAY_ROLLBACK_IMAGE` as well.
This fixture uses a temporary certificate and synthetic backend, not
public DNS or real OAuth. TLS, DNS,
reverse proxy, live ChatGPT registration and real multi-device
deployment remain separate acceptance tests.

Local regression (synthetic users and no public domain):

```sh
npm test
# From repo root, with an installed compatible Agent Hub:
T3_SCOPED_RELAY=1 python3 integrations/harness/mcp-smoke.py
```

## Continuous operations

See [P9 continuous reliability and recovery](../../docs/operations/native-mcp-p9-continuous-reliability.md)
for the private loopback monitor, alert checker, external readiness probe,
SQLite backup and fresh-state recovery, endurance rehearsal and incident
procedure. The Compose monitoring port is inside the container only;
never publish it through Nginx. No external alert service is configured
automatically.

## Pair MCP clients in desktop Settings

Open **Settings → Connections → MCP Pairing**. **SAH Hosted Relay** is the
primary connection mode. The initial hostname is `dev-mcp.biccorp.com`; use
**Open Access Portal** to sign in through your browser, create a dedicated
user enrollment code, and use **Pair hosted device** to enter the MCP hostname
and code in the trusted local panel. Click Start remote there, and explicitly
opt in to starting automatically with the app if desired. Copy the actual
scoped URL issued by the relay after enrollment. Hosted mode uses its own
private `relay-hosted` device credentials and OAuth ledger, not the managed
ngrok profiles. Existing legacy device credentials are not silently migrated
or revoked. If an older enrollment occupies your portal account, revoke it
through the portal before enrolling again, or keep using its legacy profile.

**Local ngrok relay (alternative)** retains the six existing managed profiles
and custom copy URL preferences. Switching the Settings view alone does not
start or stop either relay. Hosted mode currently exposes the dedicated scoped
Native Full profile with read-only or supervised OAuth, not shared short or
static Gemini routes. These modes do not extend OAuth/workspace permissions.

Use the local relay panel to enroll/start the hosted device and copy its URL.
Begin OAuth sign-in in ChatGPT or Gemini. The settings panel shows a pending
approval; select Read only or Supervised, click **Create pairing code** and
confirm locally. Copy the one-time code into the local approval page. It
expires according to the existing five-minute pairing credential policy.
No terminal is required. The code is not saved by the Settings panel;
Hide code only hides it, and an unused code can be revoked in Connections.

After the external client finishes account linking, choose **Load OAuth
sessions** and **Grant supervised** in MCP workspace access for the selected
workspace. Pairing does not itself grant workspace access, approve jobs,
or enable Full Access. Review queued jobs using the existing task UI.
Use Revoke access to stop the workspace grant, and Connections to revoke
the OAuth session. The desktop Settings panel operates on the primary
backend owned by that desktop app; it cannot mint credentials for a
separate headless test backend.

### Gemini compatibility profile (experimental v1)

The reserved relay enrollment user `gemini-v1` selects a separate,
versioned public contract at `https://<host>/gemini-v1/<opaque-route>`.
It is selected by the enrolled device scope, not a spoofable User-Agent,
clientInfo or tool parameter. All other routes retain the native contract.
Use a **dedicated backend state and enrollment** for the compatibility
rehearsal, not a second route sharing the main backend's OAuth signing
state. Existing native device enrollments and MCP URLs remain unchanged.

The v1 catalog exposes four explicitly defined operations:

- `t3_harness_browse`: eligible workspace paths
- `t3_harness_list`: owned job metadata
- `t3_agent_get_result`: owned job result
- `t3_context_read`: supervised source-read request (creates a job,
  does not modify workspace files)

The adapter publishes a fixed, simple input schema and safety annotations
without outputSchema, and returns successful structured results as JSON
in text content. It preserves tool errors and queues source reads with a
zero automatic wait. Unlisted methods, tools and arguments are rejected
before dispatch. Existing OAuth, token-ledger isolation, backend session
ownership, workspace grants, and local job approvals still apply.
The native backend must actually register the four tools. No arbitrary
command execution, write operations, dynamic tool dispatch or agent-to-agent
automation is exposed by this profile.

The gateway buffers only the selected JSON-RPC responses, with a 2 MiB
limit; it does not add GET/SSE support or change the supported MCP
protocols. This is a diagnostic/private developer profile, not evidence
of Google production approval or of a successful real Gemini account
connection. Do not enroll the reserved profile on older binaries that
lack the adapter. The combined profile-management UI and broader
capabilities are future work; do not change the v1 catalog in place for
registered clients.

Local regression: `npm test --prefix integrations/relay`.

### Hosted root MCP rehearsal (one dedicated device)

Google Connected Apps may request OAuth authorization-server metadata by
appending the well-known path to the issuer URL. Multi-user mode now accepts
the exact GET-only issuer-suffix alias in addition to the RFC 8414 route.
The metadata contents and tenant identity are identical on both paths.

For a separate root-issuer compatibility experiment, enroll a dedicated
`gemini-root-v1` device in a fresh isolated SAH backend state. Configure
`RELAY_MULTI_USER=1` and `RELAY_ROOT_SCOPE` to its **exact** enrolled
scope; configure its native controller with `rootPublic: true`. The root
resource is `https://<host>/mcp` and issuer is `https://<host>`. The
root option is off by default and is not a renderer or HTTP parameter.
The server refuses unknown enrollment scopes and ordinary user scopes.
Root routes have exactly one destination; the reserved device is never
published under its scoped URL, and revoking its enrollment closes the
root route without falling back to another device. All other tenants
keep their existing URLs. The controller's dedicated root token ledger
does not reuse scoped token hashes. Gemini receives the same four-tool
compatibility contract and a JSON authentication challenge.

This is a private developer rehearsal, **not** a cloud account service.
The local SAH OAuth authority still verifies PKCE, user consent, session
ownership and workspace access; the hosted relay owns ingress routing
and device authentication. Provision a distinct backend state for the
root device. Do not share an OAuth signing state or turn on Full Access
as part of onboarding. No public administrative or approval API is
added. Existing single-device deployments and non-root scoped
deployments remain unchanged except for the discovery alias and Gemini
JSON authentication errors.

Future production work: stable owned HTTPS domain, hosted account
identity and client registration (including confidential clients if
needed), independently reviewed OAuth/session authority and
device-binding design, revoke/rotate flows, and native Connections UI.
Do not move user tokens or private signing keys into relay storage to
simulate a hosted authority. Validate the real Gemini client before
expanding the compatibility catalog or replacing production routes.

### Desktop-managed relay and MCP client profiles

In the desktop app open **Settings → Connections → MCP Pairing**.
The **App-managed ngrok relay** uses the installed ngrok CLI and your
existing macOS ngrok account configuration. Enter the enrolled public
hostname (or your configured ngrok domain) and confirm **Start managed
relay** locally. SAH provisions two private device enrollments, starts its
own loopback relay and ngrok process, and connects both profiles to the
same already-running primary SAH backend. No auxiliary SAH backend or
pairing helper app is needed. The managed service is stopped by an
explicit Stop or quitting SAH; auto-start of the managed public tunnel is
not enabled by default.

The Native profile preserves an existing scoped device URL and full
catalog. Gemini uses the canonical root `/mcp` resource and the proven
four-tool compatibility catalog. Choose the matching profile before
creating a pairing code, and select the same scope on the browser's
local approval form. Root OAuth tokens use a distinct backend-only
audience and ledger even though the two profiles share the primary
auth database. Existing isolated-rehearsal Gemini sessions cannot be
imported: reconnect once against the app-owned authority. No signing
keys or session tokens are copied. Native and Gemini can be connected
concurrently. MCP Driven supports up to eight individually approved workspace
sessions with isolated job ownership and worker handles; stages are serialized. Select and configure a workspace in Runtime & Workspace,
load OAuth sessions, and explicitly grant the selected session in
Connections. Supervised source reads create jobs; approve and share them
in the existing task UI. The read-only OAuth scope does not permit
job creation.

Use a trusted hostname and an ngrok account already configured on the
Mac. Stop the prior dev tunnel before starting managed mode. A hostname
change or a conflicting enrollment fails closed; existing credentials
are not silently overwritten. This path is a private developer
deployment, not a cloud account service. The current Gemini contract
does not expose file edits or arbitrary terminal/agent execution.

### Native Grouped MCP (v1)

The desktop Connections page now has three profiles: **Native Full** (the
unchanged native catalog), **Native Grouped** (a separate scoped native MCP
resource), and **Gemini compatibility** (the unchanged root four-operation
catalog). The versioned `tool-groups.v1.json` registry partitions all 178
registered native operations into 15 groups. The server core contract test
compares it to the actual exported toolkits, and the grouped gateway rejects
catalog drift, duplicate names, missing tools and unsupported pagination.

In **Settings → Connections → MCP Tool Group Manager**, select the groups
you want available on the grouped endpoint while the managed relay is stopped,
then confirm Save groups locally. Start the managed relay, choose Native
Grouped in MCP Pairing, and connect a standard MCP client with its separate
URL. Sync/reconnect grouped clients after changing the selection. The group
preference is stored in private desktop state, not provided by external callers.
The original Native Full URL and Gemini root URL are unchanged. Existing
grouped OAuth sessions are affected by locally confirmed changes; OAuth
permissions, original handler validation, workspace grants, and local approval
remain authoritative. No selection creates a workspace grant.

The grouped tools use a finite action enum. Example for standard native clients:

```json
{ "name": "t3_group_file_read", "arguments": { "mode": "describe", "action": "t3_context_read" } }
```

```json
{
  "name": "t3_group_file_read",
  "arguments": {
    "mode": "call",
    "action": "t3_context_read",
    "arguments": { "file": "src/example.ts", "waitMs": 0 }
  }
}
```

Describe returns the original registered input schema and annotations from
the authenticated backend. Call forwards the exact selected operation and
arguments through the original MCP handler; the gateway does not execute the
operation itself or bypass validation. Tool results, structured content, images
and errors use the native response format. Disabled groups, cross-group
actions, unknown operations and direct native names are rejected. The grouped
device has a separate OAuth audience, route and token ledger. The Harness
supports separate grants per OAuth session in MCP Driven mode. The grouped catalog
reduces discovery payload size, but describing an unfamiliar action requires
an additional request.

**Do not use Native Grouped as a Gemini Connected App.** Google's Connected
Apps integration policies require static atomic operations and prohibit generic
runtime dispatchers and autonomous agent-to-agent integrations. The Gemini
root contract remains the four known compatibility operations, with no
arbitrary grouped dispatch. Any expanded Gemini contract needs a separate
reviewed, versioned static catalog and actual Gemini Developer Mode validation.
All 178 operations are retained in Native, not promised as callable from Gemini.

Local verification: `npm test --prefix integrations/relay` plus
`vp test run apps/server/src/mcp/toolkits/core.test.ts`.

### Gemini Static v2

The managed desktop relay additionally exposes `https://<host>/mcp/v2`.
Select **Gemini v2 — static catalog (15 tools)** in Connections → MCP
Pairing. The existing Gemini v1 `/mcp` (four tools), Native Full and
Native Grouped resources are unchanged. Connect v2 as a new app; select
the same local OAuth scope when approving and explicitly grant the new
session to the intended workspace. Gemini static profiles may coexist with
Native workspace grants, but do not gain Full Access pairing or additional tools. Managed relay startup probes all enabled profiles.

V2 uses a dedicated enrollment, resource, OAuth audience, and token
ledger. Its issuer is `https://<host>/mcp/v2`. Both RFC 8414 and the
Google path-appended metadata route resolve to this exact issuer. Only
the configured device can serve the public v2 alias. A separate relay
deployment can pin the exact dedicated enrollment with
`RELAY_MULTI_USER=1` and `RELAY_GEMINI_V2_SCOPE`.

The fixed catalog contains 15 individual inspection operations drawn
from six of the shared registry's groups: Workspace (1), File Read (3),
Search (3), Task (5), Context (1), Checkpoint (2). The Group Manager
shows which native operations appear in each Gemini version. Native
Grouped continues to expose all selected native groups. Gemini v2 does
not expose the grouped dispatcher, terminal commands, edits, arbitrary
MCP calls or autonomous agent execution. Native group selection does not
alter the static versioned catalog. New requests that create inspection
jobs have a conservative write/destructive annotation and return a
durable receipt with waitMs fixed to zero; the original backend still
checks authorization, approval and output sharing.

The catalog is not a guarantee of Google review approval or compatibility
with the actual Gemini web client. Validate in Developer Mode and use
the preserved v1 resource if discovery fails. Keep future changes on
separate versioned resources.

### App-managed short Native URLs

The Connections panel now defaults to Native Full at `https://<host>/mcp/native`.
Native Grouped is available at `https://<host>/mcp/grouped`. The app-managed
relay enrolls both named routes independently, and retains the existing
scoped Native Full and Native Grouped URLs under the legacy profiles.
Gemini v1 (`/mcp`) and v2 (`/mcp/v2`) are unchanged. All six routes must pass
readiness checks at managed startup.

A short Native route has its own OAuth issuer, protected resource, private
backend audience, and token ledger. Existing scoped OAuth sessions stay on
their old routes; connect a new client to use a short route. Both Grouped
profiles share the saved tool-group selection. Workspace permissions and
local approval remain mandatory.

The editable MCP server URL is a per-profile local copy preference. Save URL
persists the validated HTTPS value, Copy MCP URL copies the saved value, and
Reset default restores the actual generated endpoint. A custom value does
not register a route, change an enrollment, change an OAuth audience, or
start a tunnel. The configured endpoint remains visible when a custom URL
is saved. A custom domain/path must be configured separately at the relay
and its OAuth authority.

## SAH user access portal (opt-in)

The hosted SQLite multi-user relay includes an authenticated, server-rendered
Sphere Agent Hub (SAH) Access Portal. The portal identity is the existing
registry user ID, not a device key, route ID, MCP transport session or OAuth
credential. No public registration is offered. It is independent from the
app-managed short Native/Gemini profile URLs on a single desktop.

### Enable and provision

Set these values in the hosted relay environment:

```dotenv
RELAY_MULTI_USER=1
RELAY_USER_PORTAL=1
RELAY_PUBLIC_HOST=mcp-dev.example.com
RELAY_USER_PORTAL_HOST=access-dev.example.com
```

Both names must have DNS and valid HTTPS certificates. Use `deploy/nginx.conf.example` for MCP and add the separate
virtual host in `deploy/nginx.portal.conf.example` for the portal. **Do not share
the MCP origin with the portal:** a tenant-controlled device can send HTTP
content through the MCP gateway. The relay refuses to start if the hostnames
are identical. The portal hostname serves only its own pages and endpoints;
it never forwards MCP, OAuth or device connections. Keep port 44080 private
behind the trusted TLS reverse proxy. When the portal is enabled, opening the
MCP hostname at `/` redirects to `https://<RELAY_USER_PORTAL_HOST>/portal/login`.
Apply the exact-root location from the updated MCP Nginx configuration (or
forward only the root path to the relay in an equivalent TLS ingress). The
portal stays disabled by default; `/` returns 404 until it is enabled. MCP,
OAuth and device routes keep their existing behavior.

Build the relay and provision accounts from the trusted operator terminal:

```sh
docker compose up -d --build --wait
docker compose exec relay node admin.mjs portal-account operator admin
docker compose exec relay node admin.mjs portal-account user01 member
docker compose exec relay node admin.mjs portal-account user02 viewer
```

Each command generates a high-entropy initial password and displays it once.
Share it privately with its owner. Do not put passwords in command arguments,
environment files or logs. A repeated provision command resets the account,
updates its role and invalidates its browser sessions. Users can change their
password from My Access and all browser sessions are then revoked. Sign in at
`https://access-dev.example.com/portal`.

| Portal role   | Portal access                                                                  |
| ------------- | ------------------------------------------------------------------------------ |
| Admin         | Own device and monitor, User/Viewer account management, administration audit   |
| User (member) | Own device enrollment/revocation, sessions, grant and job monitor              |
| Viewer        | Own read-only monitor; cannot pair or revoke a device or authorize Central MCP |

Use the trusted operator CLI to bootstrap and recover Admin accounts. Admins
manage User/Viewer accounts in the portal. A Viewer may still change their own
password and sign out browser sessions. With Central MCP enabled, the account
role gates hosted dedicated ingress. Portal roles do not grant OAuth or
workspace permissions: set the access ceiling and workspace grant in the
owning desktop. A User without an OAuth grant has no MCP execution permission.

### Shared Central MCP Gateway (opt-in)

All enrolled accounts may use the same connector URL, e.g.
`https://dev-mcp.biccorp.com/mcp`. The hosted relay is an OAuth broker;
it never dispatches a request based on a user name, route or device ID
supplied by an MCP caller. The broker identifies the account in the
separate access portal, verifies the enrolled device, and completes the
existing local SAH OAuth approval on that device.

Enable this only on an authorized hosted relay with the isolated portal:

```dotenv
RELAY_MULTI_USER=1
RELAY_USER_PORTAL=1
RELAY_CENTRAL_MCP=1
RELAY_PUBLIC_HOST=dev-mcp.biccorp.com
RELAY_USER_PORTAL_HOST=access-dev.example.com
RELAY_ROOT_SCOPE=
```

Replace the example portal host with the configured access portal DNS/TLS
hostname. The shared root and the old single-device root are mutually
exclusive. Both HTTPS origins must be reachable, and the MCP ingress must
allow the exact `/oauth/mcp/central-callback` GET path (included in the
updated example). Do not expose local approval routes. Deploy the updated
relay **and** update each enrolled SAH desktop before using the feature.
Existing canonical v2 scoped routes and other named compatibility profiles
are unchanged. Older v1 enrollments must explicitly revoke and re-enroll
through the v2 Hosted flow; never silently migrate an existing grant.

1. Provision a member/admin portal account and enroll its SAH desktop using
   the existing single-use enrollment code. Start the hosted reverse link.
2. Open My Access to copy the shared MCP URL, or use Settings → Connections → MCP Pairing → Central MCP to verify public OAuth discovery and copy the shared URL. Register that URL in the client
   with OAuth and dynamic client registration (S256 PKCE).
3. Sign in to the access portal, confirm the displayed account and requesting
   client, and follow the handoff link on that account's enrolled machine.
4. In SAH Settings → Connections, create a local Read only or Supervised
   OAuth pairing code for the pending request. Approve locally.
5. Finish the client authorization. Each authorization produces its own
   device-local OAuth grant and central credential family.

The central broker is separate from the device's OAuth authority. Its
opaque access/refresh credentials are distinct from scoped endpoint
credentials. The SQLite broker registry stores only hashes of public
credentials and AES-256-GCM encrypted device-local credentials; the
encryption/signing master key is a service-owned 0600 file in the private
state volume. The relay decrypts only the credential associated with the
authenticated grant and forwards it to that exact enrolled device. The
desktop validates its own OAuth token, workspace permissions, and MCP
transport-session ownership as before. The broker never grants Full Access.
The account version and exact device enrollment ID are bound to every
grant. Password reset/change, account disable/re-provision, device revoke
or replacement invalidate central access. Refresh credentials rotate; a
replayed refresh invalidates the central grant family. A disconnected
device yields an unavailable response, never a different device or a
replayed tool invocation.

Protect both `central-mcp.key` and `central-mcp.sqlite` as sensitive
service state. Do not copy them into general logs, release artifacts or
source control. The existing registry recovery workflow restores identities
for re-enrollment, not live central credentials. Loss of the key or
registry requires clients to authorize again. In-flight browser sign-ins
are intentionally short-lived and lost on a relay restart; existing
credential families survive a normal restart.

Current scope: one enrolled device per account, multiple independent
OAuth grants per device, and the existing local MCP session ownership.
This is not a multi-device selector within one account, SSO, a remote
workspace sandbox, or a replacement for Desktop Commander's separate
product-specific pairing protocol. Use the dedicated Gemini compatibility
profiles if a client requires their static tool catalogs; actual hosted
ChatGPT, Gemini, and DC client interoperability must be verified before
production rollout. Roll back by disabling `RELAY_CENTRAL_MCP` and
returning clients to their previously scoped URLs (fresh authorization
required for central clients).

### Role-based access control and User Management

The access portal provides three fixed roles: **Admin**, **User** (stored as
`member` for backward compatibility), and **Viewer**. A User can enroll and
revoke their own device, authorize their own MCP clients, and inspect their own
account. Viewer can inspect their own account, but cannot pair a device or
authorize Central MCP. Admin additionally has User Management and a bounded
administration audit, with no authority to inspect or operate another workspace.

Sign in to the separate access portal as an operator-provisioned Admin and
open **User Management** (or visit the fixed MCP-host shortcut `/admin`, or
use **Settings → Connections → MCP Pairing → User Management (Admin)** in the
desktop). The shortcut redirects to the isolated portal sign-in, never serves
admin data on the MCP origin. The directory shows account counts, username,
role and status filters, device online/offline metadata and account actions.
Create User/Viewer accounts, change their roles,
enable/disable them, reset passwords, or revoke browser and Central MCP
sessions. Each mutation requires the current Admin password, CSRF validation,
and a still-valid Admin session checked in the account transaction. Admin
accounts (including the signed-in Admin) cannot be created or modified by this
browser workflow; the trusted operator CLI remains the Admin bootstrap and
recovery mechanism. Account changes are audited with actor/target/action/time.
New browser-provisioned and reset passwords are randomly generated, shown once,
and must be changed before access. Never share them through logs or public chat.

Role changes, password resets, account enable/disable, and session revocation
invalidate the affected account's browser sessions and existing Central MCP
credential families. Account versions are monotonically updated to prevent old
Central grants from reviving. With Central MCP enabled, disabled, unprovisioned,
Viewer, and password-change-required accounts are also refused at the hosted
dedicated device link, including the scoped compatibility endpoint. Ensure all
dedicated hosted users are provisioned as active User/Admin before enabling
Central mode. Named compatibility service profiles and deployments with Central
MCP disabled keep their existing policy. Scoped OAuth is independently issued
on the device: re-enabling an account can restore the existing scoped route,
so revoke its local OAuth grants/device enrollment separately when permanent
revocation is needed. Already dispatched work cannot be assumed cancelled.

### Pairing and monitoring

1. Sign in as the member. Select Create enrollment code in My Device.
2. On that user's own SAH desktop, open Remote / Dev Relay and pair against
   the **MCP hostname** with the one-time code. The code expires after five
   minutes. Do not enroll two untrusted users against one desktop backend.
3. Use the account's scoped MCP endpoint for the MCP client, complete the
   existing local OAuth consent and workspace-grant flow.
4. Refresh My Access. An updated enrolled native desktop advertises support
   for the metadata snapshot on its authenticated reverse link. The relay
   requests it only for the logged-in account's current device. Older
   devices still route normally but show monitoring as unavailable.

The dashboard reads only device metadata, route traffic outcomes, OAuth
labels and access ceilings, configured workspace grant status, and bounded
job ID/kind/phase/timestamp records for active OAuth sessions observed by
that device's private gateway. It does not transmit raw OAuth tokens, local
administrator credentials, workspace paths, source, commands or outputs.
An existing OAuth session may not appear until its next accepted token
exchange, refresh or MCP request. The device checks active sessions against
the local backend. The five-second snapshot cache is informational and
never used for authorization. Device-offline or unavailable snapshots are
not proof of absent permissions. Job monitoring is limited to current
journal records and may be incomplete. Relay traffic is bounded process-local
metadata, not a durable per-tool audit or proof of execution.

The registry still permits one enrolled device per user and requires a
separate OS account/backend/workspace or machine per untrusted tenant.
There is no new filesystem/container sandbox on a shared OS. Existing OAuth
and Harness grant checks, process ownership and serialized stages remain
authoritative. Built-in shared-desktop profile identities are reserved and
cannot receive portal accounts.

### Revocation, credentials and recovery

```sh
docker compose exec relay node admin.mjs portal-disable user01
docker compose exec relay node admin.mjs revoke user01
```

Disabling the portal account revokes browser sessions, not device enrollment
or OAuth. Revoking the device stops forwarding and invalidates its enrollment;
revoke the individual MCP OAuth session and workspace grant locally as well.
Sign-out and password rotation affect browser sessions only.

The private state directory stores the separate `relay-portal.sqlite` account
database, with salted scrypt password hashes and hashed random browser-session
tokens. Sessions expire after eight hours and are capped per account.
Browser mutations require the exact portal Origin and a per-session CSRF
token; cookies are host-only, Secure, HttpOnly and SameSite=Strict. Login
attempts and password KDF concurrency are bounded. Keep TLS and operator
access private. For hostile public traffic use additional edge rate limiting
and review account provisioning and incident response before production.

The existing device registry backup/restore format is unchanged and does not
include the portal database. Do not assume a registry restore revives portal
accounts. Re-provision users on the fresh relay; do not copy live browser
sessions or account databases into another environment. Preserve the
authoritative user ID assignments when restoring.

Tests: `npm test --prefix integrations/relay` includes account isolation,
CSRF, browser session rotation/revocation, role restrictions, separate
origins, two simultaneous device snapshots, legacy device compatibility and
scoped job metadata.
