import type { CodexSettings, ProviderInteractionMode } from "@t3tools/contracts";

export type NativeTeamSettings = Pick<
  CodexSettings,
  | "setupMode"
  | "nativeTeamEnabled"
  | "nativeTeamAutoDelegate"
  | "nativeTeamWorkerModel"
  | "nativeTeamWorkerEffort"
>;

/** The pilot changes only child defaults; the composer still owns the parent model. */
export function resolveNativeTeam(settings?: NativeTeamSettings) {
  if (settings?.nativeTeamEnabled !== true) return null;
  if (settings.setupMode === "managed") {
    throw new Error(
      "Native agent teams require an Existing Codex CLI instance. Managed Codex disables native subagents.",
    );
  }
  const workerModel = settings.nativeTeamWorkerModel?.trim();
  if (!workerModel || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(workerModel)) {
    throw new Error(
      "Choose a valid worker model ID from this Codex instance's model catalog before enabling Native agent team.",
    );
  }
  return { workerModel, effort: settings.nativeTeamWorkerEffort ?? "medium" };
}

export interface NativeTeamCatalogModel {
  readonly id: string;
  readonly model: string;
  readonly supportedReasoningEfforts?: ReadonlyArray<{ readonly reasoningEffort: string }>;
}

export function nativeTeamThreadConfig(
  settings?: NativeTeamSettings,
  catalog?: ReadonlyArray<NativeTeamCatalogModel>,
): Record<string, string | number | boolean> {
  const team = resolveNativeTeam(settings);
  if (team === null) return {};
  if (catalog !== undefined) {
    const worker = catalog.find(
      (model) => model.id === team.workerModel || model.model === team.workerModel,
    );
    if (worker === undefined) {
      throw new Error(
        `Native team worker model ${team.workerModel} is not available in this Codex instance. Select an available model; no fallback was started.`,
      );
    }
    if (
      !worker.supportedReasoningEfforts?.some((option) => option.reasoningEffort === team.effort)
    ) {
      throw new Error(
        `Native team worker model ${team.workerModel} does not list reasoning effort ${team.effort}. Select a supported effort.`,
      );
    }
  }
  return {
    "agents.enabled": true,
    "agents.default_subagent_model": team.workerModel,
    "agents.default_subagent_reasoning_effort": team.effort,
    "agents.max_concurrent_threads_per_session": 2,
  };
}

/** Guidance is not a permission system. Codex retains its sandbox/approval policy. */
export function nativeTeamInstructions(
  settings: NativeTeamSettings | undefined,
  mode: ProviderInteractionMode,
): string | undefined {
  const team = resolveNativeTeam(settings);
  if (team === null) return undefined;
  return [
    "## Native agent team (experimental)",
    "If you are a delegated child agent, do only your assigned brief, return evidence, and do not spawn grandchildren. The coordinator instructions below belong to the root conversation only.",
    "In the root conversation, keep the currently selected model as Orchestrator throughout the task. Own the decisions, integration, and final review; do not switch the root model to the worker model.",
    `Delegate bounded work with Codex's native subagent tools using worker model ${JSON.stringify(team.workerModel)} and reasoning effort ${JSON.stringify(team.effort)}. Explicitly request these settings when the native tool supports them. If unsupported or unavailable, report BLOCKED; do not silently substitute a model or launch shell/CLI/T3 workers as a second dispatch system.`,
    "Read phase: at most two concurrent read-only assignments. Each reader gets exact paths, a question, relevant rules and a required file:line evidence report. Close completed reader agents before implementation. Reader is a task restriction, not an extra sandbox: native permission inheritance still applies.",
    "## Adaptive Superpowers Planning",
    "Apply repository rules first. Use full Superpowers planning only for architecture, high-impact or cross-module changes, unclear requirements, or when the repository requires it. For small, bounded tasks with low risk, use a short goal-and-checks brief instead of a full planning cycle. In explicit Plan mode follow the mode and repository planning/approval requirements; conditional planning never bypasses them.",
    "For complex work, delegate bounded investigation first and plan after Luna evidence, then let Sol make decisions and use the relevant installed Superpowers skill when needed. Preserve goal, scope, key decisions with reasons, risks, acceptance checks, and next action in the plan or handoff; follow target repository storage rules. If the skill is absent, report that and follow project requirements without claiming it was used.",
    "For follow-up work, reuse prior accepted plans and verified completed research unless evidence changed; do not repeat completed planning or read every source again. Pass compact Task Contracts with file references and necessary rules; do not replay the full transcript. Prefer continuing an appropriate worker session when its context is still useful; verify critical evidence instead of duplicating every worker step.",
    "Optimize for cost per verified task, not simply the number of model calls. Do not claim token savings without measured usage for Sol and workers; avoid unnecessary parallel workers and redundant context.",
    mode === "plan"
      ? "This is the planning phase. Readers may inspect; neither root nor children may implement. Present the plan and wait for explicit human approval before implementation."
      : "Before implementation, verify explicit human approval for the current plan and scope. If approval is missing or the plan changed, present the plan and stop for approval; changing UI modes alone is not approval.",
    "Implementation phase: one writing worker at a time in a checkout, with the root and all readers idle as writers. Send one approved task, required rules, acceptance checks, allowed paths and verification permissions. Do not run multiple writers or mutate the workspace while another writer is active.",
    "Use installed Superpowers execution/TDD guidance for each approved task, not a new full planning cycle. Optional pstack TypeScript guidance may be used when relevant. Do not start pstack poteto-mode, arena, swarm, panels or autopilot unless separately requested. If a required skill is missing, report it rather than claiming it was used.",
    "Handoff briefs reference the plan and necessary files; do not copy the entire planning conversation. This does not guarantee an empty native child context or an exact token window. Return concise findings, changed paths, actual test commands/results, unknowns and next action; preserve longer evidence for retrieval.",
    "Inspect each child's actual diff and important source evidence before accepting the result. A child saying done is not verification. Report missing or failed checks honestly; follow repository authorization for tests, commits, pushes, databases and deployments.",
    "Use native wait/close tools only when available. On a slot limit, stop spawning and wait/close completed agents; do not retry in a loop. No nested team or duplicate orchestrator. For a truly small task, prefer one bounded worker over unnecessary fan-out.",
    ...(settings?.nativeTeamAutoDelegate === true
      ? [
          "## Auto Delegation Mode (experimental)",
          "For nontrivial repository tasks (investigating bugs, reviewing code, planning changes, implementing approved work), assign one Luna worker before broad source exploration by Sol. Sol should retain only enough context to decide scope, risks, and acceptance criteria. Do not repeat the worker's full exploration.",
          "Use one Luna by default. Add a second reader only for two clearly independent domains, up to two readers total. For small tasks such as simple questions, one-line changes, or situations where delegation costs more than direct work, skip spawning and state why.",
          "Every Task Contract to a Luna worker must include task ID, goal, allowed paths, applicable business rules, forbidden operations, acceptance criteria and expected evidence. The worker should return a concise result with file:line evidence, real verification results, blockers and next action. Send file references rather than the whole conversation.",
          "Never implement before explicit human approval when an approved plan or repository rules require it. In Plan mode neither root nor children may implement. No concurrent writing workers. Apply a focused repair task to one Luna if checks fail instead of rerunning the entire job.",
          "In the final response report native child count, model IDs and status only when supported by runtime evidence. If there was no native child, explicitly say no native child was observed and whether delegation was skipped, unavailable or failed. Do not invent spawning or token savings. If spawn is unsupported report BLOCKED; do not silently use expensive Sol as a replacement.",
          "Use pstack only as selectively loaded guidance, not an independent pstack agent or another orchestration runtime. Choose pstack:how for system mapping, pstack:why for multi-source root causes, pstack:blast-radius for cross-module impact, pstack:interrogate for independent diff review, or pstack:typescript-best-practices for TypeScript details. Never auto-route through pstack:poteto-mode or pstack:swarm. If a requested skill is absent, do not claim it ran.",
          "In the final report list each pstack skill actually loaded, its purpose and the observable skill/tool activity evidence. A skill name in instructions or an installed folder does not prove execution. If no skill was loaded, explicitly state No pstack skill used. Do not invent a T3 skill badge or claim pstack ran as a separate agent.",
        ]
      : []),
  ].join("\n\n");
}
