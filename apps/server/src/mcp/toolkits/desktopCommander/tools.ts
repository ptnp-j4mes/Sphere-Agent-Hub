import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Path.Path,
    FileSystem.FileSystem,
    ChildProcessSpawner.ChildProcessSpawner,
  ],
};

export const DesktopListResult = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({ name: Schema.String, kind: Schema.Literals(["directory", "file"]) }),
  ),
  truncated: Schema.Boolean,
});
export const DesktopReadResult = Schema.Struct({
  content: Schema.String,
  bytes: Schema.Number,
  sha256: Schema.String,
});
const DesktopListTool = Tool.make("t3_desktop_list_files", {
  ...shared,
  description:
    "List up to 100 visible entries in an explicitly authorized Desktop Commander export folder. Use relative paths only. Requires host opt-in and an outside OAuth client.",
  parameters: Schema.Struct({ path: Schema.optional(Schema.String) }),
  success: DesktopListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const DesktopReadTool = Tool.make("t3_desktop_read_text", {
  ...shared,
  description:
    "Read a UTF-8 text file up to 32 KiB from the explicitly authorized Desktop Commander export folder. Relative paths only. No URLs, hidden files, symlinks, commands, or writes.",
  parameters: Schema.Struct({ path: Schema.String }),
  success: DesktopReadResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const DesktopActionResult = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["pending", "expired", "running", "succeeded", "failed", "rejected"]),
  kind: Schema.Literals(["write_text", "run_recipe"]),
  result: Schema.optional(
    Schema.Struct({
      sha256: Schema.optional(Schema.String),
      exitCode: Schema.optional(Schema.Number),
      stdout: Schema.optional(Schema.String),
      stderr: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    }),
  ),
});
export const DesktopRecipesResult = Schema.Struct({
  recipes: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
});
const DesktopRecipesTool = Tool.make("t3_desktop_list_recipes", {
  ...shared,
  description:
    "List administrator-defined command recipes. Command text and arguments are fixed by the host. No arbitrary shell commands.",
  parameters: Tool.EmptyParams,
  success: DesktopRecipesResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const DesktopRequestWriteTool = Tool.make("t3_desktop_request_write", {
  ...shared,
  dependencies: [...shared.dependencies, ThreadManagement.ThreadManagementService],
  description:
    "Request replacement of an existing text file in the export folder. Use the sha256 from t3_desktop_read_text. Nothing is written until a local human reviews and approves the exact change.",
  parameters: Schema.Struct({
    path: Schema.String,
    expectedSha256: Schema.String,
    content: Schema.String,
  }),
  success: DesktopActionResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);
const DesktopRequestRecipeTool = Tool.make("t3_desktop_request_recipe", {
  ...shared,
  dependencies: [...shared.dependencies, ThreadManagement.ThreadManagementService],
  description:
    "Request execution of an existing host-defined recipe by ID. The local human must approve the fixed command and arguments. No command is run by this request.",
  parameters: Schema.Struct({ recipe: Schema.String }),
  success: DesktopActionResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);
const DesktopActionStatusTool = Tool.make("t3_desktop_action_status", {
  ...shared,
  description:
    "Check an action requested by this OAuth client. Pending actions require local approval.",
  parameters: Schema.Struct({ id: Schema.String }),
  success: DesktopActionResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const DesktopCommanderToolkit = Toolkit.make(
  DesktopListTool,
  DesktopReadTool,
  DesktopRecipesTool,
  DesktopRequestWriteTool,
  DesktopRequestRecipeTool,
  DesktopActionStatusTool,
);
