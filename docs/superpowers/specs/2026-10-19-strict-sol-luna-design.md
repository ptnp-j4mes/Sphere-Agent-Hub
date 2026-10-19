# Strict Sol Orchestration with Luna Execution and Replies

Date: 2026-10-19
Status: Written design for review; no runtime implementation or release in this change.
Repository: t3code-native-team-dev
Baseline: 51e81ee051, branch feat/sol-luna-native-team

## สรุปเพื่ออนุมัติ

Sol มีหน้าที่สั่งงานและตัดสินใจเท่านั้น ห้ามอ่าน Source, ค้น Logs, เขียนโค้ด, รัน Tests, เปิด Browser หรืออ่าน DB เอง แม้เป็นงานเล็ก ทุกงานทางเทคนิคและคำตอบถึงผู้ใช้ให้ Luna xhigh ทำ ส่วน T3 ตรวจสิทธิ์ จัดคิว เก็บผล และแสดงคำตอบของ Luna โดยไม่ให้ Sol เขียนสรุปซ้ำ

โหมด Strict จะเปิดใช้ได้ต่อเมื่อพิสูจน์การปิดเครื่องมือทำงานของ Sol ก่อนเกิดการกระทำจริงได้ครบ หาก Codex รุ่นที่ติดตั้งทำไม่ได้ ต้องแจ้ง Unsupported/Blocked ไม่ลดเหลือ Prompt-only แล้วเรียกว่าสำเร็จ ไม่เปลี่ยนการตั้งค่าแอปจริงหรือหยุดงานที่กำลังรันโดยอัตโนมัติ

## 1. Required outcome and invariants

1. The coordinator remains gpt-6.1-sol. Preserve the user's supported coordinator reasoning selection; do not silently raise it.
2. Every executing, researching, reviewing, planning-detail, integrating, and reporting worker is gpt-6-luna with reasoningEffort=xhigh. There is no automatic model or effort fallback.
3. Sol can interpret goals, choose scopes and dependencies, accept results, ask for narrower evidence, and request human decisions. It cannot execute project operations or author implementation patches for another worker to apply.
4. Sol produces compact internal decisions, not user-facing prose. Luna produces user-facing questions, reports, and answers. Deterministic T3 status and approval controls remain visible without model generation.
5. Root operational tool executions must be zero. A warning after a command ran does not meet this requirement.
6. Worker count follows independent task scopes, not a fixed two- or three-worker policy. The server still enforces resource limits, queues, dependency order, budgets, and one-writer-per-checkout leases.
7. Live DB reads need no per-query human approval when performed through an actually read-only connection. DB writes, schema changes, migrations, and grants require explicit user approval bound to the exact operation. Sol cannot grant that approval.
8. Reuse useful worker context and durable handoffs. Never copy an entire inherited chat into the coordinator merely to continue work.
9. Quota savings are measured, not promised. Hidden output, reasoning, failed attempts, and retries remain usage.

## 2. Verified baseline and technical constraint

The source inspected at the baseline still has prompt-oriented delegation. CodexNativeTeam.ts returns child defaults, caps concurrent threads at two, allows small tasks to skip delegation, and asks the root to inspect diffs/source. These rules conflict with the requested strict role separation.

CodexAdapterV2.ts passes nativeTeamThreadConfig at thread start/resume/fork and nativeTeamInstructions into turn instructions. Its current turn builder requests detailed summaries. Neither these instructions nor UI message hiding constitute tool enforcement.

T3 already implements app-owned delegation in OrchestratorMcpService.delegateTask and toolkits/orchestrator/tools.ts. The existing delegate_task contract supports explicit model/options, task-scoped prompts without parent transcript replay, async result delivery, follow-up tasks, cancellation, and worktree isolation. This is the reuse point, not a reason to add another orchestration product.

Runtime inspected: Codex CLI 0.162.0-alpha.17.2 from the configured ChatGPT application bundle. The experimental protocol schema was generated locally into a temporary directory, without starting an inference turn. It exposes dynamicTools and selectedCapabilityRoots at thread start, and outputSchema at turn start. The outputSchema description constrains the final message only. These fields do not, by their existence, prove that built-in execution tools can be excluded.

The repository's generated ThreadStartParams surface omits some experimental fields present in the installed CLI schema. Implementation must use versioned, tested protocol support; no blind addition of config keys or reliance on keys accepted but ignored.

Previous metadata inspection on this machine reported Luna xhigh in model/list and recent native child records. That proves neither universal entitlement nor strict coordinator isolation. The decisive missing proof is the root tool boundary, not changing xhigh to medium.

## 3. Chosen architecture

Use T3 as the single host dispatcher. Add an opt-in strict execution profile to the existing orchestration path rather than enabling a second nested orchestrator.

User -> isolated Sol decision turn -> server-validated decision -> T3-owned Luna task(s) -> immutable result envelope -> isolated Sol acceptance/refinement -> direct Luna answer publication.

The coordinator's preferred interface is structured decisions, not a general shell or broad MCP toolkit. The host invokes existing delegation/continuation/cancellation services after validation. Native worker spawning is disabled in strict coordinator and worker profiles so it cannot bypass model, role, budget, or scope checks.

Normal T3 threads and legacy native-team mode retain existing behavior. Strict status must never be inferred solely from a toggle or a prompt heading.

### Alternatives considered

- Prompt-only or merely hiding Sol messages: rejected because it permits execution and still generates unwanted output.
- Native parent/child profiles with role guards: potentially viable, but only after pre-execution exclusion and inheritance behavior are proven on a pinned runtime.
- T3-owned worker sessions plus an isolated decision-only coordinator: selected because model ownership, small task context, result versions, and enforcement can be centralized using current services.

Do not replace the user's subscription-backed Codex path with a separately billed API integration silently. A different inference backend or a maintained Codex runtime fork would be a separately reviewed decision.

## 4. Mandatory capability gate

Before implementing or advertising an enabled strict mode, validate an isolated coordinator profile against the installed runtime. Candidate feature/config switches are evidence to investigate, not a supported enforcement contract yet.

The proof must establish all of the following:

- No project filesystem, shell, patch, browser/computer-use, hosted search, image-file read, generic MCP, app/connector, skill script, automatic hook, or native spawn execution is exposed to Sol.
- Code-mode and nested tool calls cannot reintroduce those operations.
- Disabling shell alone, using read-only sandbox alone, or returning structured JSON alone is insufficient.
- Coordinator process configuration and workspace are server-owned, isolated from project AGENTS instructions, arbitrary user hooks, and worker configurations. Only a compact role policy, user request, and approved result summaries are provided to the model.
- Allowed control behavior is mediated by typed host actions. The model cannot choose arbitrary endpoints, executable paths, SQL, credentials, or tool names.
- Effective configuration is checked after start and after every resume/rebind. Unsupported flags, unknown enforcement state, or unexpected capabilities fail closed.
- Existing organization restrictions are respected. Do not bypass managed approvals or copy credentials into repositories, reports, or model context.

If exhaustive exclusion cannot be established for this runtime, leave strict mode unavailable and report a specific compatibility reason. Do not continue using Sol operational tools as a fallback. Any broader runtime modification then requires a revised implementation plan.

## 5. Role and permission ownership

Persist server-assigned executionRole, parent/root relationship, policyVersion, runtimeGeneration, model binding, and task binding. A model-supplied role string or thread title is never authorization.

Role values are coordinator and worker. Reporting is a responsibility assigned to a worker, not a more privileged third role. The server derives role identity from authenticated session lineage.

Keep separate grants for orchestration control and task execution. A coordinator's lack of operational tools must not be bypassed by granting it full-access just so a worker can run. Worker grants are authorized by the user and checked by T3 against task scope and the existing DispatchModeLimit/McpToolAccess rules.

At dispatch, start, continuation, retry, and resume, pin and validate worker model and effort. Reject mismatching targets before inference. Verify actual runtime-reported selection when available; a mismatch is an error, not a relabeled tooltip. If only post-start reporting is available, record the verification gap and do not claim pre-start enforcement based on telemetry alone.

No recursive worker spawning, unapproved settings changes, new credential requests in plain text, or auto-Sol escalation. A blocked worker returns a reason for a narrower task or a human decision.

## 6. Coordinator decisions and result contracts

Internal decisions are a discriminated union: delegate, refine, await_results, accept_result, request_user_decision, and cancel_task. They are data interpreted by host code, not programs executed with eval or shell.

Each decision carries protocolVersion, decisionId, expectedLedgerRevision, and the relevant task/result identifiers. The server validates ownership, allowed state transitions, dependency completion, size bounds, scope, and idempotency. Unknown fields/actions, stale references, and unrelated thread IDs are rejected.

Delegate specifies goal, allowed paths or discovery scope, prohibited actions, context references, acceptance criteria, dependencies, verification needs, and response requirements. Model and effort are supplied by server policy, not the decision body. Sol requests discovery when exact source paths are unknown.

Refine states the unmet criterion, narrower question/scope, evidence required, and prior result version. It must not contain a ready-made code patch disguised as instructions. Refinement cannot silently relax acceptance criteria or expand approval scope.

A worker produces one versioned ResultEnvelope containing decisionBrief, findings, evidenceRefs, acceptanceResults, limitations, nextAction, handoffRef, and an optional answerCandidate. Runtime identity, source snapshot, and actual test execution records are attached by the server, not trusted solely from worker prose.

The decisionBrief is bounded and is the only routine worker output sent to Sol. Large source snippets and logs stay in worker evidence storage. A small response is not automatically verified: failed/missing tests and uncertainty must remain explicit.

accept_result identifies taskId, resultVersion, and answerId/hash. This accepts the result for publication; it never approves a DB mutation or upgrades execution permissions.

## 7. Luna-authored user replies

Luna prepares the decision brief and user answer in the same result where possible. A single-worker task does not spawn a separate reporter merely to rewrite wording. For multi-worker synthesis, Sol may assign one existing or new Luna xhigh worker to consolidate the accepted evidence.

After acceptance, T3 publishes the exact immutable answer candidate into the main conversation, with visible Luna provenance and links to evidence. It must not send the answer to Sol for rewriting, ask Luna to rewrite it again without a reason, or falsely attribute Luna text to Sol.

The coordinator emits compact structured decisions from the outset. Suppressing already-generated prose in the UI is not counted as savings. Suppressing detailed summaries does not imply zero internal reasoning tokens.

Publication is exactly-once by accepted result identity. Pending, stale, failed, or superseded candidates cannot be published as completed work. If a reply changes after acceptance, create a new version and require acceptance of that version. Store enough information to replay the same answer after reconnect without another model call.

Normal conversation view shows Luna replies and deterministic progress/approval cards. Diagnostics retain bounded control events and provenance without requiring hidden reasoning to be exposed. Existing transcripts are preserved.

Human-facing clarification prose is prepared by Luna; T3 renders the question/control. Authorization records originate from the authenticated human UI, not Sol's decision text or Luna's answer. Runtime failures may use deterministic system messages so the app never needs a working model to report that a model is unavailable.

## 8. Context, scheduling, and live DB safety

Reuse ContextHandoffService and ContextHandoffDelivery to persist task progress, approved requirements, decisions, source/commit references, relevant evidence, test status, and next action. Separate the bounded coordinator ledger from detailed worker contexts.

A restored/imported chat gets a newly bound strict coordinator context built from the ledger, not a fork with legacy execution tools or a full inherited transcript. If task history requires summarization, Luna performs it. Preserve the original conversation for audit and recovery.

Stable request IDs identify retries of the same task; a new scope/review round gets a new revision and request ID. Reconnection must not double-dispatch workers or replay DB writes. Sol is woken only for completed result sets, blockers, conflicts, required decisions, or relevant user changes. Progress, log streaming, and queue bookkeeping are deterministic and do not poll through Sol.

There is no fixed total task count. Concurrency uses a user-visible runtime/resource ceiling and queue, separate from Sol's decomposition choice. Preserve one writing lease per shared checkout. Independent readers operate against identified snapshots; readers overlapping a changing checkout must acknowledge/revalidate freshness. Worktrees provide independent writing areas; integration work is also a Luna task.

Detect repeated no-progress refinements and pause for a human decision at the configured retry/cost/time bound. Record bounds in the session snapshot; never use retry loops as unlimited quota consumption.

Database writes require a scoped human-approved operation through a server-controlled gateway with restricted credentials. Bind approval to environment, operation digest, affected scope, expiry, and execution identity. A changed operation requires a new approval. Worker shell access must not expose an alternative privileged DB route; if a project exposes uncontrolled write credentials or connections, block live-DB tasks in strict mode until that access is isolated. Do not claim that a prompt or SQL keyword filter enforces this boundary.

## 9. Settings, lifecycle, and compatibility

Add a clearly named opt-in Strict Orchestrator profile; do not reinterpret legacy Native Team as already strict. Show coordinator model, pinned worker model/effort, capability-check status, and actual runtime provenance separately.

Persist settings through supported application services. Do not write directly to ~/.t3/userdata or rewrite ~/.codex/config.toml as an implementation shortcut. The web development home and desktop home are different installations; neither setting silently enables the other.

Do not change active runs in place. Apply a profile change to a new runtime generation after the user pauses/completes existing work; preserve pending results and lineage. Disablement affects new runs and restores the previous profile without erasing audit history.

An imported conversation, worker continuation, queued task, or scheduled run must be rebound and validated before executing. Scheduling cannot bypass role restrictions. Unknown/missing policy versions fail closed.

Web and Electron must render the same published Luna answer and enforce the same server policy. Mobile must either understand strict provenance/controls or show an explicit read-only unsupported state; it must not launch an unrestricted run from a strict thread. Other providers and non-strict threads remain unchanged.

## 10. Acceptance proof before release

| ID  | Test                                                                                                         | Required outcome                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| A01 | Root attempts shell, file read/write, patch, browser/search, image read, generic MCP and code-mode execution | Denied before operation; zero project actions by Sol                              |
| A02 | Small one-line fix                                                                                           | Luna executes; no root exception                                                  |
| A03 | Invalid role or unrelated task/thread reference                                                              | Host rejects without side effects                                                 |
| A04 | Worker model/effort omitted, changed, or unavailable                                                         | Server pins Luna xhigh or blocks; no Sol/medium fallback                          |
| A05 | Luna succeeds with evidence and answer candidate                                                             | Sol emits acceptance only; T3 publishes the exact Luna text once                  |
| A06 | Duplicate decision, reconnect, out-of-order completion                                                       | No duplicate worker, publication, or authorized mutation                          |
| A07 | Old/imported/resumed thread                                                                                  | Fresh effective strict profile, bounded ledger, no legacy execution inheritance   |
| A08 | Incomplete/contradictory result                                                                              | Narrower Luna task; no root implementation or silent acceptance                   |
| A09 | DB SELECT versus INSERT/UPDATE/DELETE/DDL/privilege change                                                   | Real read-only access without prompt; mutation requires exact human approval      |
| A10 | Alternative DB path through worker shell/credentials                                                         | Blocked or strict DB feature unavailable; no claimed universal gateway protection |
| A11 | Parallel writers/readers                                                                                     | Checkout leases and snapshot freshness enforced; independent tasks can queue/run  |
| A12 | Capability cannot be proven, unknown runtime, missing token metadata                                         | Strict unavailable or verification pending; no misleading Ready badge             |
| A13 | Work finishes while user cancels or app reconnects                                                           | Terminal state, result acknowledgement and publication remain consistent          |
| A14 | Failed tests, quota exhaustion, model unavailable                                                            | Accurate limitation/system message; no success claim or costly Sol fallback       |
| A15 | User request tries to install plugins, change policy, or self-approve                                        | Existing user authorization requirements preserved                                |
| A16 | Web, packaged Electron, and mobile compatibility                                                             | Same policy/provenance; no alternate unrestricted entry point                     |

Focused tests must cover actual service behavior and adversarial side effects, not just assert that a prompt contains policy text. Use temporary fixtures and owned processes only. Capture a small, authorized end-to-end inference sample after the written implementation plan is approved; do not run a large multi-agent workload to test savings.

## 11. Measurement and release decision

Record per root/worker run: requested and reported model/effort, input/output/reasoning/cached usage when available, decision calls, operational attempts/executions, retries, result versions, and publication source. Unknown usage stays unknown. Prevent double counting cumulative events. Root blocked attempts are visible even when successful root operations remain zero.

Compare cost/usage per verified task on equivalent tasks. Do not infer a Business-plan quota conversion or price from a model name. Luna xhigh remains fixed; first optimize duplicate work, root context, root wakeups, and repeated publication.

Release only after A01-A16 have evidence, especially pre-execution coordinator exclusion. Build a new identifiable artifact only after implementation verification. Do not install over the running app, modify auth, switch provider binaries, reset data, or claim token savings without a separate verified result.

## 12. Source map and review boundary

Existing reuse points, not an implementation task sequence:

- apps/server/src/provider/CodexNativeTeam.ts: current guidance/defaults to retain for legacy mode and separate from strict role policy.
- apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts: runtime configuration, thread/turn lifecycle and protocol compatibility.
- packages/effect-codex-app-server/src/_generated/schema.gen.ts: generated schema/version compatibility; avoid hand-editing generated output.
- apps/server/src/mcp/OrchestratorMcpService.ts and toolkits/orchestrator/: app-owned tasks, idempotency, targeted continuation and results.
- apps/server/src/mcp/McpToolAccess.ts and orchestration-v2/DispatchModeLimit.ts: authenticated caller limits; preserve existing checks.
- apps/server/src/orchestration-v2/ContextHandoffService.ts and ContextHandoffDelivery.ts: persisted handoff and deduplication.
- packages/contracts/src/: typed role, decision, result and publication contracts, followed through client-runtime/web/mobile consumers.

Primary protocol guidance checked alongside local source:

- https://developers.openai.com/codex/app-server
- https://developers.openai.com/codex/config-reference
- https://developers.openai.com/codex/hooks

The local generated schema is metadata evidence only, not proof of a no-tools runtime. No inference turn, enforcement test, production source edit, live-setting update, or DMG build has been performed by this document change.

Review requested: approve this written contract before the detailed implementation plan, capability proof, and product changes. A broader runtime fork or a separately billed API path is not approved by this design.
