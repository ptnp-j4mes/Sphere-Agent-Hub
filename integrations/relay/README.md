# T3 Agent Hub Self-hosted Relay 0.1.0

Single-owner, single-device development preview. The Dev server exposes an
HTTPS MCP endpoint and holds a hash-only device registry. A Mac initiates an
authenticated outbound WebSocket. The relay forwards only the existing OAuth
and MCP routes to the Mac's local T3 gateway. T3 retains its own OAuth PKCE,
local consent, user-session permissions and revocation. It does not run the
user's agents or shell commands on the Dev server.

## Before deployment

- Use a dedicated Dev hostname reachable from ChatGPT over HTTPS, with a valid
  trusted TLS certificate. Confirm organizational authorization and workspace
  permission to create the MCP app.
- Install Docker Engine and Compose on the Dev machine. Use an existing Nginx
  reverse proxy or install one. Do not expose the relay's internal port 44080
  directly to the Internet.
- The Mac already has the T3 Agent Hub preview and the local launcher. For
  another Mac with the preview installed, run integrations/relay/install-device.sh
  from the source repository. Node.js 22.12 or newer is required.
- This version intentionally supports one enrolled device per deployment. For
  additional devices use separate instances, state volumes, ports and hostnames.
  There is no shared multi-tenant registry, SSO, or multi-device routing UI.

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
The sample excludes the local approval and general T3 web/API routes.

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
running T3. Generate a separate T3 OAuth approval code in a second terminal:

```sh
t3-hub pairing
```

Approve Read only first, then use Supervised only if needed. No full-access
option is exposed by the local consent screen. The device enrollment and
the ChatGPT OAuth grant are separate authorization steps. The direct Desktop
Commander tools also require the existing local session-specific grant and
retain their local approval requirements.

## Operations and revocation

```sh
docker compose exec relay node admin.mjs status
docker compose logs --tail=100 relay
docker compose exec relay node admin.mjs revoke
```

Revoking the device prevents new relay requests and terminates its active
connection when checked by the server (including the periodic heartbeat).
Revocation does not undo actions already executed on the Mac. Revoke the
individual OAuth session in T3 as well when removing ChatGPT access.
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
and real T3 OAuth PKCE + MCP initialization/tool discovery through a reverse
WebSocket on loopback. Compose uses a non-root read-only container and a
private state volume. The actual Dev TLS hostname, production reverse proxy,
network policy and ChatGPT app registration must still be tested after deployment.

## Native Remote in T3 Agent Hub (macOS preview)

The preview version 0.0.45-agenthub.20261126.3 adds **Remote > Dev Relay...**
to the native application menu. The controller, OAuth/MCP gateway and reverse
WebSocket connection run in Electron's main-process runtime, using the existing
primary local T3 backend. No separate Python launcher, ngrok, Desktop Commander
remote plugin or external Node CLI is required to start the relay in this mode.
The T3 provider engines retain their existing runtime requirements.

1. Deploy the Dev relay and issue the one-time enrollment code using its
   administrator command (this is a server-side administration operation).
2. Open the T3 Agent Hub app and choose Remote > Dev Relay.
3. Pair the Mac with the dedicated HTTPS hostname and one-time code.
4. Select Start remote. Connected means the authenticated WebSocket is open.
   Verify public HTTPS discovery before installing or updating the ChatGPT app.
5. For a ChatGPT OAuth approval, continue to the local browser page. In Dev Relay,
   select Read only or Supervised and Create OAuth code, then paste the code into
   the local approval form. The desktop bearer stays in the local main process.
6. Select Stop to disconnect without stopping the T3 backend. Closing the panel
   does not disconnect; quitting the app closes the relay. An interrupted
   connection reconnects with backoff while the app remains open.

The native mode uses the same private enrollment record as the foreground
launcher. Do not run both modes simultaneously. An existing app with active
threads must remain running for remote work to continue. Native remote is opt-in
and does not start automatically at launch. Direct desktop tools retain their
existing local grants and approval boundaries. The Dev relay continues to support
one enrolled Mac per instance. This feature is not a replacement for a provider
engine's required CLI or SDK.

The native integration fixture in native-fixture.mjs exercises the installed
T3 server, controller and relay with an isolated temporary state; no external
connection is made. The Python test harness is only used for automated tests,
not the native application runtime.
