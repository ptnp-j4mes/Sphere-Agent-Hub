# Desktop Commander to SAH bridge

Use SAH Native MCP directly, or use an existing Desktop Commander connection
to reach the same SAH MCP server on the Mac. This is a client adapter, not a
second server or execution engine. Native MCP, the embedded Commander worker
and Dev Relay remain unchanged.

## Enroll the bridge

1. Open the packaged Sphere Agent Hub and choose MCP Driven plus a dedicated
   workspace in **Settings > Agent Manager > Runtime & Access**.
2. Under **Settings > Connections > Desktop Commander · Local pairing**,
   enable the bridge, choose Read only or Supervised access, and select
   **Pair Desktop Commander**. Approve the local confirmation to open the
   browser and display a single-use pairing code in SAH.
3. Verify that the browser page is named **SAH Desktop Commander Bridge**,
   select the matching scope, paste the code and approve. Do not share
   the code. Use **Test DC connection** to verify MCP tool discovery.
   The terminal OAuth flow remains available for other scopes.
4. Load OAuth sessions in Runtime & Access, select this client, and grant
   supervised access (or explicitly approved Full Access). SAH requires the
   existing local confirmation. A separate OAuth client does not inherit
   another client's Harness grant.
5. In ChatGPT use the existing DC app to run the displayed command via
   `start_process`, for example the command ending in `tools list` or
   `call t3_harness_list '{}'`.

Use the full command from Agent Manager, which selects the packaged Electron
Node runtime, CLI and private state directory. No npm installation, model
login, public bridge port or second relay is required on the Mac. On a source
checkout, run `node integrations/dc-bridge/cli.mjs --state-dir /absolute/path
status` (use the state directory created by the local app; do not write it
manually).

## CLI contract

- `status`: reports enabled state, endpoint and saved credential expiry, never
  the credential. A saved credential does not prove the OAuth session is live.
- `login`: normal authorization code + PKCE, local loopback callback and explicit
  user consent. No refresh token; sign in again if revoked or expired.
- `tools list`: discovers the actual server tools and input schemas.
- `call TOOL JSON`: calls a discovered tool and prints the MCP result, including
  structured content and isError. Exit 1 on a tool or transport error.

Use the existing SAH task/result/cancel tools for longer work. If a call times
out, inspect the existing journal before retrying; the bridge does not replay
operations. Do not pass credentials or secrets as command-line arguments.

## Access boundaries

The bridge is disabled until enabled locally and pins the exact
`http://127.0.0.1:PORT/mcp` endpoint. Only OAuth-authorized calls to that resource
are supported. It is designed for a trusted Desktop Commander connection on
the same OS user, not as an OS sandbox. The bearer credential is saved in a
host-owned mode-0600 file in a mode-0700 directory; it is not encrypted or
protected from arbitrary processes running as that OS user. Never grant
untrusted remote shell access to the Mac.

Native and bridge OAuth sessions are independent. The current Harness has one
active client grant per configured workspace; switch the grant through the
local UI. Task and process ownership remains enforced by the original
runtime. When the local backend endpoint changes, reconfigure the bridge and
sign in again. Disabling it invalidates the local saved credential and blocks
new bridge admissions; also revoke the OAuth client in Connections and the
Harness grant in Runtime & Access. An already admitted operation may finish.

## Verification

```sh
node --test integrations/dc-bridge/bridge.test.mjs
python3 integrations/dc-bridge/live-smoke.py
```

The second command uses a temporary home, isolated backend and disposable
OAuth clients. Set T3_AGENT_HUB_TEST_APP to test another packaged app. It does
not approve access to or change the installed live user's workspace.

## Conversation history

In **Settings > Agent Manager > MCP History**, inspect recent calls from both
gateways. Native ChatGPT requests are grouped by their host-provided anonymous
conversation ID. The DC CLI cannot see that host's conversation metadata:
supply a stable, non-sensitive conversation key for every command in one chat
(e.g. a randomly generated UUID), after the `--state-dir` option:

```sh
node integrations/dc-bridge/cli.mjs --state-dir /absolute/path \
  --conversation my-chat-uuid call t3_conversation_current '{}'
```

The same option (or `T3_CONVERSATION_ID`) works on any `call`. Without it,
separate CLI invocations may create separate conversations.

Use `t3_conversation_list`, `t3_conversation_resume`, and optionally
`t3_conversation_bind` to continue a previous history within the same OAuth
session. To switch between independently enrolled Native MCP and DC clients,
create a destination conversation, then approve a specific note handoff in the
local MCP History tab. This does not transfer OAuth or Harness access.
