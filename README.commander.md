# T3 Commander Hub

A single-repository, model-free MCP-driven coding harness combining T3 Code and the MIT Desktop Commander source. ChatGPT supplies reasoning over MCP; T3 owns policy, workflow, approvals, audit records, validation and local execution.

## Runtime

Open the packaged T3 Agent Hub app. Its primary local backend owns the MCP server. Electron initializes the Harness journal and the embedded Commander core automatically at startup; opening the Harness panel is not required. There is no separate Desktop Commander command, server, model login or API key for MCP Driven mode.

Remote access remains opt-in. In Remote > Dev Relay, enroll this Mac on the authorized HTTPS relay and enable "Start remote automatically with T3". The app waits for its local backend before opening the authenticated reverse connection. The preference is bound to the enrolled host and device ID. Stop disconnects and disables auto-start. Quitting the app disconnects but preserves the opt-in. Invalid preferences fail closed.

In Harness > Standalone Harness, select MCP Driven, a dedicated workspace, and the explicitly authorized OAuth session. Source disclosure, plans and writes retain local approval. Existing optional model runtimes and legacy export-folder tools remain compatibility features, not requirements for MCP Driven.

## Source layout and provenance

- apps/desktop: T3 Electron application and native lifecycle.
- apps/server: primary T3 MCP backend.
- integrations/harness: workflow and embedded Commander distribution.
- integrations/relay: self-hosted Dev relay and native reverse connection.
- third_party/desktop-commander: upstream MIT source snapshot at 60ecf19f7849cb08da4fe908fcc9682148bb5bfc, including the adapted build under t3-commander/.
- integrations/desktop-commander: legacy bounded export integration and local test helpers.

The original T3 history is retained. The original repositories are not required at runtime or to rebuild the Commander distribution. Upstream MIT licenses and dependency notices remain in place. The full DC source is retained for development, but its upstream server, remote-cloud client and telemetry are not loaded by the embedded Commander core.

## Development

Use the T3 pinned pnpm and Node toolchain. Install the locked integration dependencies with npm ci --ignore-scripts inside integrations/desktop-commander, integrations/harness and integrations/relay. Do not install or run the third-party upstream DC package for the embedded runtime.

Reproduce and compare the Commander distribution:

    node scripts/verify-commander-core.mjs

Run focused tests:

    node --test integrations/harness/harness.test.mjs
    npm --prefix integrations/relay test

Build the macOS preview with the existing desktop artifact script and a version ending in -agenthub.YYYYMMDD.N, which selects the Agent Hub resources and identity. The desktop build is self-contained; the Dev relay is deployed separately from integrations/relay.

## Boundaries

MCP Driven currently supports one approved existing text file per edit task (24 KiB), bounded snapshot search, line reads, advisory fuzzy matching, exact changes and syntax validation. Full upstream DC terminal/process management and project-wide testing are not yet integrated into this workflow. The existing legacy export-folder tools are separate. Local permission checks are not an operating-system sandbox. No automatic remote grant, public port exposure or model API call is enabled at startup.
