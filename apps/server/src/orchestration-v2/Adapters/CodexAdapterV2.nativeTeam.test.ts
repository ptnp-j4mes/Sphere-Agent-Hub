import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import { buildCodexTurnStartParams, codexThreadRuntimeParams } from "./CodexAdapterV2.ts";

const settings = Schema.decodeUnknownSync(CodexSettings)({
  nativeTeamEnabled: true,
  nativeTeamWorkerModel: "test-worker-model",
  nativeTeamWorkerEffort: "medium",
});
const policy = {
  runtimeMode: "approval-required" as const,
  interactionMode: "plan" as const,
  cwd: "/workspace",
};
const selection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "test-orchestrator-model",
};

describe("Codex native team adapter", () => {
  it("sets child defaults and the two-agent limit without replacing the parent model", () => {
    const params = codexThreadRuntimeParams({
      mcpSession: undefined,
      modelSelection: selection,
      nativeTeam: settings,
    });
    assert.equal(params.model, "test-orchestrator-model");
    assert.equal(params.config["agents.enabled"], true);
    assert.equal(params.config["agents.default_subagent_model"], "test-worker-model");
    assert.equal(params.config["agents.default_subagent_reasoning_effort"], "medium");
    assert.equal(params.config["agents.max_concurrent_threads_per_session"], 2);
    assert.notProperty(params.config, "sandbox_mode");
    assert.notProperty(params.config, "approval_policy");
  });

  it("does not override native defaults while the feature is disabled", () => {
    const normal = codexThreadRuntimeParams({ mcpSession: undefined });
    const disabled = codexThreadRuntimeParams({
      mcpSession: undefined,
      nativeTeam: { nativeTeamEnabled: false, nativeTeamWorkerModel: "unused" },
    });
    assert.deepEqual(normal, disabled);
  });

  it("refuses enabled teams without a worker model instead of inheriting the expensive parent", () => {
    assert.throws(
      () =>
        codexThreadRuntimeParams({
          mcpSession: undefined,
          nativeTeam: { nativeTeamEnabled: true },
        }),
      /worker model/i,
    );
  });

  it.effect(
    "adds team guidance without MCP while preserving native plan and sandbox policies",
    () =>
      Effect.gen(function* () {
        const result = yield* buildCodexTurnStartParams({
          nativeThreadId: "parent",
          codexInput: [{ type: "text", text: "Plan the change" }],
          runtimePolicy: policy,
          modelSelection: selection,
          hasT3Mcp: false,
          nativeTeam: settings,
        });
        assert.equal(result.model, "test-orchestrator-model");
        assert.equal(result.collaborationMode?.mode, "plan");
        assert.equal(result.sandboxPolicy?.type, "readOnly");
        assert.equal(result.approvalPolicy, "untrusted");
        assert.include(
          result.collaborationMode?.settings.developer_instructions ?? "",
          "test-worker-model",
        );
        assert.include(
          result.collaborationMode?.settings.developer_instructions ?? "",
          "explicit human approval",
        );
        assert.include(
          result.collaborationMode?.settings.developer_instructions ?? "",
          "Superpowers",
        );
      }),
  );

  it.effect("retains T3 instructions and pstack delegation boundaries in build mode", () =>
    Effect.gen(function* () {
      const result = yield* buildCodexTurnStartParams({
        nativeThreadId: "parent",
        codexInput: [{ type: "text", text: "Implement approved task 1" }],
        runtimePolicy: { ...policy, interactionMode: "default", runtimeMode: "auto-accept-edits" },
        modelSelection: selection,
        hasT3Mcp: true,
        nativeTeam: settings,
      });
      assert.equal(result.collaborationMode?.mode, "default");
      assert.equal(result.sandboxPolicy?.type, "workspaceWrite");
      const instructions = result.collaborationMode?.settings.developer_instructions ?? "";
      assert.include(instructions, "<collaboration_mode>");
      assert.include(instructions, "one writing worker");
      assert.include(instructions, "pstack");
    }),
  );
});
