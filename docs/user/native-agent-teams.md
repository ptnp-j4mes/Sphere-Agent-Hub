# Native Codex agent teams (experimental)

Keep your selected chat model as coordinator and delegate reading and implementation to a different native Codex model. This opt-in pilot uses Codex's own subagents and T3's existing child-thread views, not another task runner.

## Start a team

In **Settings -> Providers**, open an **Existing Codex CLI** instance. Enable **Native agent team (experimental)**, enter an exact **Team worker model ID** from that instance's model catalog, and choose its reasoning effort. Restart the agent session and start a new thread after changing team mode. Select the coordinator model in the chat composer; the team setting does not replace it.

Use an instance dedicated to experiments: these settings apply to every new session using that instance, not just one project. They do not modify your global Codex configuration files.

For the requested Sol/Luna workflow, select the Sol model actually listed in your catalog for the main conversation and the listed Luna model for workers. There is no hard-coded model fallback. The server checks the worker model and effort against the native catalog before the first root turn in each session. A listed model is not a guarantee of account entitlement or sufficient quota; native execution errors remain errors.

Start in **Plan** mode with read-only/approval-required permissions. Ask the coordinator to assign up to two readers, compare their evidence, and present a plan. Approve the specific plan explicitly before switching to Build and permitting a writing worker. Keep the main conversation on the coordinator model.

## Auto Delegation Mode

For concise requests such as "check Mobile errors," enable **Auto Delegation Mode (experimental)** under the same Codex provider settings. With the main chat set to Sol, the coordinator is instructed to send nontrivial exploration and bounded tasks to one Luna child before duplicating the exploration itself. A second reader is optional for genuinely independent areas; it is not spawned by default. Small requests can remain on the coordinator when delegation would cost more than it saves.

Auto Delegation is **a model policy, not a server-enforced task dispatcher**. Codex may skip delegation, lack native spawn tools, or refuse a model override. Use the existing subagent activity view to confirm child model and result; if no child is observed, do not assume Luna performed the work or that any tokens were saved. The policy does not bypass Plan mode, the sandbox, approval requirements, or the repository's restrictions.

Restart the provider session and create a new thread after switching this option.

## Team behavior

The instance requests a native limit of two simultaneously open child threads. The coordinator is instructed to close readers before launching one writing worker, inspect its diff and test results, and then assign the next task. A small task should not cause unnecessary fan-out.

Child briefs carry the goal, allowed files, required rules, approved plan reference, acceptance checks and next action. Ask for concise results with file/line evidence, actual checks and unresolved questions. T3 continues showing the native child threads and reported model selections.

## Superpowers and pstack

Install these skills in the Codex environment that runs the workspace; this switch does not install plugins or trust hooks. Use Superpowers for substantial planning when complexity or repository rules require it; small low-risk tasks use a short scoped brief rather than a full planning cycle. In explicit Plan mode, follow the mode and approval requirements. Reuse verified research, approved plans, and compact evidence handoffs instead of restarting planning on every turn. Use pstack's TypeScript guidance selectively. Do not enable automatic poteto-mode/swarm/arena orchestration on top of this team unless that extra workflow is intentional.

Missing skills must be reported as missing, not presented as executed. In Auto Delegation Mode, Sol is asked to identify which pstack skills actually loaded, with activity evidence, or say no pstack skill was used. The native child-agent UI tracks spawned agents, not skill usage; installing a skill does not add a pstack indicator to T3. This policy reports usage in the assistant's summary and does not add a dedicated skill telemetry panel. For an initial transport smoke test, explicitly request native reading only without a skill dependency. Install and verify skill discovery before testing the complete Superpowers/pstack workflow.

## Boundaries

- Only Existing Codex CLI instances are supported. T3-managed token-sharing Codex disables native subagents and is rejected by this pilot; its restriction is not bypassed.
- Approval-before-writing, reader-only tasks, no grandchildren and one-writer-at-a-time are **model instructions**, not additional OS sandbox or server-enforced workflow gates. Keep native permissions restrictive and supervise the pilot.
- Child default model/effort can be overridden by explicit native spawn parameters or custom agent configuration. Verify the reported child model; the pilot does not claim to enforce every override.
- Native context inheritance is unchanged. A short brief is not a guarantee of a fresh context or a 128K limit. This mode does not manage compaction or copy hidden reasoning.
- Disabling the setting removes this feature's instructions and overrides from newly opened sessions; start a new thread to avoid settings retained by an existing native conversation. It does not terminate already running children.
- No automatic commit, push, deployment or database mutation is authorized by enabling teams. Repository rules still apply.
