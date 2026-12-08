<div align="center">
  <img src="assets/agent-hub/sah-logo.png" alt="SAH — Sphere Agent Hub logo" width="480" />
  <h1>SAH : Sphere Agent Hub</h1>
  <p><strong>A standalone, MCP-driven agent harness for local software development.</strong></p>
  <p>
    <a href="https://github.com/ptnp-j4mes/Sphere-Agent-Hub/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ptnp-j4mes/Sphere-Agent-Hub/actions/workflows/ci.yml/badge.svg" /></a>
    <a href="https://github.com/ptnp-j4mes/Sphere-Agent-Hub/releases"><img alt="GitHub releases" src="https://img.shields.io/github/v/release/ptnp-j4mes/Sphere-Agent-Hub" /></a>
  </p>
  <p><a href="#getting-started">Getting started</a> · <a href="#architecture">Architecture</a> · <a href="#multi-user-access-portal">User access portal</a> · <a href="#documentation">Documentation</a></p>
</div>

Formerly T3 Agent Hub (T3 Commander Hub). Internal tool identifiers and compatibility paths retain their existing T3 names.

Sphere Agent Hub combines T3 Code's desktop experience with a native execution runtime, an embedded Desktop Commander engine, and a self-hosted MCP relay. An external model such as ChatGPT provides reasoning and planning over MCP; SAH manages local tools, workflow state, permissions, approvals, and execution.

In **MCP Driven** mode, no Claude Code CLI, Claude Agent SDK, Codex CLI, separate Desktop Commander server, model login, or model API key is required by SAH.

> [!NOTE]
> The standalone Agent Hub is a development preview for macOS. The original T3 Code provider integrations remain available, but they are not dependencies of MCP Driven mode.

## Architecture

```mermaid
flowchart TD
    M["ChatGPT / external MCP client"] -->|"MCP + OAuth"| R["Dev Relay (optional remote transport)"]
    M -->|"Local MCP access"| G["SAH MCP Gateway"]
    M -->|"Existing DC connection"| D["Desktop Commander"]
    D -->|"DC start_process"| B["Local DC Bridge OAuth client"]
    B -->|"Loopback MCP + OAuth"| G
    R -->|"Authenticated reverse connection"| G
    G --> H["SAH Native Agent Harness"]
    H --> P["Access policy, approvals & audit"]
    H --> C["Context, skills & hooks"]
    H --> S["Tasks, checkpoints & worktrees"]
    H --> E["Commander & process execution"]
    H --> X["External MCP gateway"]
    E --> W["Local project, filesystem, terminal & Git"]
    X --> T["Configured MCP servers"]
```

The model decides what to do next. SAH executes authorized operations and returns results. The relay transports requests to the enrolled machine; it does not execute project commands.

## Capabilities

| Component | What it does |
| --- | --- |
| Standalone runtime | Model-driven operations without delegating to a coding-agent CLI |
| Commander engine | Exact text edits, atomic file replacement, file and directory operations, project search, interactive terminal sessions |
| Context & code intelligence | Bounded project context, instruction discovery, literal search, TS/JS definitions, references and syntax diagnostics |
| Skills | Discover and search local skills; explicitly load SKILL.md and trusted resources |
| Hooks | Host-owned lifecycle, pre-operation and post-operation rules with optional authorized commands |
| Task state | Scoped SQLite task ledger, progress, handoff and worktree operations |
| Checkpoints | Reviewed source snapshots and hash-guarded restoration |
| External MCP | Discover and call allowlisted tools from configured MCP servers |
| Agent Manager | Local runtime access, skills, hooks, MCP configuration, tasks, checkpoints, worktrees, audit and diagnostics |
| Dev Relay | Authenticated remote MCP, OAuth session isolation and optional SQLite multi-user enrollment |
| User access portal | Opt-in browser login, role-based account access, device pairing and scoped permission/job monitoring |

Firecrawl and Context7 are supported through Streamable HTTP; Sequential Thinking and scoped Memory are bundled STDIO integrations. Supabase can be configured separately with authorized credentials. Availability depends on local configuration and the provider; diagnostics can probe connectivity.

## Getting started

### 1. Install the Agent Hub preview

Use a packaged **SAH : Sphere Agent Hub** macOS build from this repository, or build one from source using the instructions below. The upstream T3 Code installers do not include these fork-specific standalone features.

### 2. Configure the runtime

1. Open **Settings > Agent Manager > Runtime & Access** (or the native **Harness > Standalone Harness** shortcut).
2. Select **MCP Driven** and save a dedicated project workspace.
3. Connect an MCP client through the SAH gateway, using the [MCP connection guide](docs/user/outside-agents.md).
4. Select the intended OAuth session and explicitly grant access in Agent Hub.
5. Start with **Supervised Access**. Enable **Full Access** only for an explicitly trusted Full Access client when unattended tool execution is appropriate.
6. Use **Settings > Agent Manager > Diagnostics** to check local gateway, OAuth, relay and external MCP status.

Manage skills, hooks, external servers and other local configuration in **Settings > Agent Manager**. Revoke active remote access before changing local execution policy.

### 3. Choose a connection route

Use either the native SAH MCP connection or your existing Desktop Commander
(DC) connection. Both reach the same Harness; neither requires a model API key
in SAH. For DC, open **Settings > Agent Manager > Runtime & Access > Access
Gateway**, enable the bridge and run the displayed sign-in command on the Mac.
Approve the new OAuth client and grant its session in Runtime & Access. DC can
then run the displayed tools/list or call command using its existing
`start_process` tool. The bridge is local-only and does not require a new relay
or a second ChatGPT plugin. See the [DC bridge guide](integrations/dc-bridge/README.md).

MCP Driven supports up to eight individually approved workspace sessions with isolated job ownership and worker handles. Execution stages remain serialized; each OAuth session requires its own explicit local workspace grant. See the [relay guide](integrations/relay/README.md) for Native Full, Native Grouped and Gemini compatibility profiles.

### 4. Connect remotely (optional)

Deploy the [self-hosted Dev Relay](integrations/relay/README.md) on an authorized HTTPS host, enroll the Mac and connect it through **Remote > Dev Relay**. Configure the external MCP client using the relay endpoint for that enrollment and complete OAuth consent.

Device enrollment and client OAuth consent are separate authorization steps. The relay supports a legacy single-device mode and an opt-in SQLite multi-user mode. Multiple users need separate enrolled SAH environments; it is not a shared-OS tenant sandbox.

## Multi-user access portal

SAH supports a shared, self-hosted MCP relay while each user runs their own enrolled desktop environment. Project files and command execution stay on the enrolled machine.

The optional [SAH user access portal](integrations/relay/README.md#sah-user-access-portal-opt-in) provides:

- Account login with administrator, member and viewer roles.
- Device enrollment and revocation for authorized members.
- Per-user monitoring of device status, OAuth access ceilings, workspace grants and bounded job metadata.

Deploy the portal on a separate HTTPS origin from MCP. Portal accounts do not grant MCP execution rights; local OAuth consent and workspace authorization remain mandatory. This is not a shared-OS tenant sandbox. Production deployment and end-to-end verification remain separate from source-level implementation.

## Access modes

| Mode | Behavior |
| --- | --- |
| Supervised Access | Local approval of eligible requests and release of results |
| Full Access | Automatically advances eligible new jobs and shares bounded results under one explicitly granted session |

Full Access does not grant root privileges or bypass the host operating system. It is active only while the local app and grant remain active; restarting requires re-enabling it. Commands run with the local OS user's privileges and may access resources beyond the selected workspace. Revocation prevents further authorized work but cannot undo completed actions.

## Runtime options

| Mode | Reasoning engine | Authentication |
| --- | --- | --- |
| MCP Driven (standalone) | External MCP client, e.g. ChatGPT | SAH OAuth and local grant; no model API key in SAH |
| Optional Claude SDK | Anthropic model via official SDK | Authorized Anthropic API key and locally provisioned SDK |
| Optional direct model API | OpenAI-compatible endpoint (e.g. OpenRouter, Ollama, MLX) | Provider credentials if required; a running server for local models |
| Legacy T3 providers | Claude Code, Codex and other upstream agents | Provider-specific installation and authentication |

## Build from source (macOS preview)

Requirements: Git, Node.js matching the root package engines (`^24.13.1`), the pinned pnpm version and [Vite+](https://viteplus.dev/).

```bash
git clone https://github.com/ptnp-j4mes/Sphere-Agent-Hub.git
cd Sphere-Agent-Hub
vp i
npm --prefix integrations/desktop-commander ci --ignore-scripts
npm --prefix integrations/harness ci --ignore-scripts
npm --prefix integrations/relay ci --ignore-scripts
```

Build an Apple Silicon DMG using an Agent Hub preview version (adjust the version for the intended release):

```bash
node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --build-version 0.0.45-agenthub.20261201.1
```

The `-agenthub.` version suffix selects the Agent Hub application identity and bundled resources. The relay is deployed separately.

For ordinary upstream T3 Code development, use `vp run dev` and see the [development guide](docs/operations/development.md).

## Verification

Run the focused local regression suites:

```bash
node scripts/verify-commander-core.mjs
npm --prefix integrations/harness test
npm --prefix integrations/relay test
node --test integrations/dc-bridge/bridge.test.mjs
```

The [harness guide](integrations/harness/README.md) also describes isolated UI smoke tests, optional live MCP checks and configuration requirements. Live provider tests are opt-in and may need provider credentials.

## Current boundaries

- MCP Driven is an externally model-driven execution harness, not an autonomous model loop equivalent to Claude Code or Codex.
- Managed edit workflows have file count/size limits, hash checks and supported syntax gates; these are not whole-project correctness guarantees. Native Commander operations have their own execution policy.
- Checkpoint restoration and multi-file rollback are guarded operations, not general filesystem transactions.
- Local tool policy is not an OS sandbox. Remote access is opt-in; interrupted jobs are not automatically replayed.
- The standalone desktop preview is documented for macOS; feature parity on other platforms is not claimed.

## Documentation

- [Commander Hub setup, architecture and security boundaries](README.commander.md)
- [Standalone Harness: tools, permissions, skills, hooks and Agent Manager](integrations/harness/README.md)
- [Self-hosted relay deployment and multi-user setup](integrations/relay/README.md)
- [MCP client connection guide](docs/user/outside-agents.md)
- [T3 Code development and architecture](docs/internals/overview.md)
- [Contributing](CONTRIBUTING.md)

## Upstream and licenses

Built on [T3 Code](https://github.com/pingdotgg/t3code) and [Desktop Commander MCP](https://github.com/wonderwhy-er/DesktopCommanderMCP). The original upstream provider integrations and applicable licenses are retained. The embedded Commander core and pinned native DC worker are described in the [provenance and source layout](README.commander.md#source-layout-and-provenance).

See [LICENSE](LICENSE) and the bundled [Commander license](integrations/harness/commander/LICENSE.desktop-commander) for license details.
