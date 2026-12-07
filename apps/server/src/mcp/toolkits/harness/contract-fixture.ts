// The reviewed public catalog. Adding/removing a tool requires explicit review.
import { Tool } from "effect/ai";
import { HarnessToolkit } from "./tools.ts";
export const EXPECTED_HARNESS_TOOLS = [
  "t3_agent_cancel",
  "t3_agent_get_result",
  "t3_agent_loop",
  "t3_agent_worktree_create",
  "t3_agent_worktree_list",
  "t3_checkpoint_create",
  "t3_checkpoint_list",
  "t3_checkpoint_restore",
  "t3_commander_edit_files",
  "t3_commander_list_processes",
  "t3_commander_read_lines",
  "t3_commander_read_process_output",
  "t3_commander_search",
  "t3_commander_start_process",
  "t3_commander_suggest_match",
  "t3_commander_terminate_process",
  "t3_context_code_intelligence",
  "t3_context_collect",
  "t3_context_compact",
  "t3_context_parallel",
  "t3_context_read",
  "t3_context_search",
  "t3_dc_create_directory",
  "t3_dc_edit_block",
  "t3_dc_force_terminate",
  "t3_dc_get_config",
  "t3_dc_get_file_info",
  "t3_dc_get_more_search_results",
  "t3_dc_get_recent_tool_calls",
  "t3_dc_get_result",
  "t3_dc_get_usage_stats",
  "t3_dc_interact_with_process",
  "t3_dc_kill_process",
  "t3_dc_list_directory",
  "t3_dc_list_processes",
  "t3_dc_list_requests",
  "t3_dc_list_searches",
  "t3_dc_list_sessions",
  "t3_dc_move_file",
  "t3_dc_read_file",
  "t3_dc_read_multiple_files",
  "t3_dc_read_process_output",
  "t3_dc_start_process",
  "t3_dc_start_search",
  "t3_dc_stop_search",
  "t3_dc_write_file",
  "t3_dc_write_pdf",
  "t3_harness_batch_snapshot",
  "t3_harness_browse",
  "t3_harness_get",
  "t3_harness_list",
  "t3_harness_request",
  "t3_harness_request_batch",
  "t3_harness_snapshot",
  "t3_harness_submit_batch_plan",
  "t3_harness_submit_batch_result",
  "t3_harness_submit_plan",
  "t3_harness_submit_result",
  "t3_hooks_list",
  "t3_hooks_status",
  "t3_mcp_call",
  "t3_mcp_cancel",
  "t3_mcp_discover",
  "t3_mcp_get_result",
  "t3_mcp_list_servers",
  "t3_plugin_run",
  "t3_plugins_list",
  "t3_skills_list",
  "t3_skills_load",
  "t3_skills_read_resource",
  "t3_skills_search",
  "t3_subagents_run",
  "t3_task_create",
  "t3_task_get",
  "t3_task_handoff",
  "t3_task_list",
  "t3_task_update",
  "t3_workflow_run",
] as const;
type Shape = {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Shape>;
  items?: Shape;
  anyOf?: Shape[];
  oneOf?: Shape[];
};
function sample(s: Shape, name = ""): unknown {
  if (Object.hasOwn(s, "const")) return s.const;
  if (s.enum?.length) return s.enum[0];
  if (s.anyOf?.length) return sample(s.anyOf[0]!, name);
  if (s.oneOf?.length) return sample(s.oneOf[0]!, name);
  switch (s.type) {
    case "object":
      return Object.fromEntries(
        (s.required ?? []).map((k) => [k, sample(s.properties?.[k] ?? {}, k)]),
      );
    case "array":
      return s.items ? [sample(s.items)] : [];
    case "boolean":
      return false;
    case "number":
    case "integer":
      return 1;
    case "null":
      return null;
    case "string":
      return name === "argumentsJson"
        ? "{}"
        : name === "requestsJson"
          ? JSON.stringify([
              { operation: "skills_list", arguments: {} },
              { operation: "context_collect", arguments: {} },
            ])
          : "fixture";
    default:
      throw Error("Add an explicit contract fixture for " + name + ": " + JSON.stringify(s));
  }
}
export function harnessInputs() {
  return Object.values(HarnessToolkit.tools).map((tool) => {
    const schema = Tool.getJsonSchema(tool);
    return { name: tool.name, schema, input: sample(schema as Shape) as Record<string, unknown> };
  });
}
