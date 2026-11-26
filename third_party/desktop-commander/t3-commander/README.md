# T3 Commander Engine (local fork)
This branch adds a headless, local-only engine to DesktopCommanderMCP, pinned
to commit 60ecf19f7849cb08da4fe908fcc9682148bb5bfc under the upstream MIT license.
T3 Agent Hub is the MCP server and owns OAuth, task journals, workspace policy,
local approvals, syntax gates and file authorization. ChatGPT is the reasoning
engine. No Claude, Codex, model API, DC cloud login, telemetry or remote-device
code is needed for this engine.
The build extracts DC's TextFileHandler (line semantics), line ending utilities,
pure fuzzy matching, rename retry and atomic file write. The exact-match edit
branch is adapted to bounded text snapshots. The atomic-write temp file is
hardened with exclusive random names. Local-only sanitized logging replaces
the upstream logger. The literal scanner searches only approved snapshots,
not arbitrary paths. Fuzzy suggestions do not write. T3 supplies a checked
file target and pre-commit hash guard. This is not an OS sandbox.
Build with the explicitly pinned TypeScript 6.0.3 compiler and
fastest-levenshtein 1.0.16 package, using build.mjs and a fresh output directory.
LICENSE and provenance are included in the distribution.
