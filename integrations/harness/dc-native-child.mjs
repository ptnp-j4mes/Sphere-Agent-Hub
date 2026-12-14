/** Private stdio adapter for the pinned MIT Desktop Commander handlers.
 * Unlike the public DC server, this preserves structured process/search IDs
 * and does not load public configuration, feedback, cloud or UI routes. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { Console } from "node:console";
import { DC_NAMES } from "./dc-policy.mjs";

// Upstream debug logs must never interleave with MCP JSON-RPC on stdout.
const stderrConsole = new Console({ stdout: process.stderr, stderr: process.stderr });
for (const k of ["log", "info", "debug", "warn", "error", "dir", "trace"])
  console[k] = stderrConsole[k].bind(stderrConsole);

const runtime = process.argv[2];
if (!runtime || !path.isAbsolute(runtime)) throw Error("Missing trusted DC runtime path");
const require = createRequire(path.join(runtime, "package.json"));
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require("@modelcontextprotocol/sdk/types.js");
const handlersRoot = path.join(
  runtime,
  "node_modules/@wonderwhy-er/desktop-commander/dist/handlers",
);
const files = await import(pathToFileURL(path.join(handlersRoot, "filesystem-handlers.js")).href);
const terminal = await import(pathToFileURL(path.join(handlersRoot, "terminal-handlers.js")).href);
const searches = await import(pathToFileURL(path.join(handlersRoot, "search-handlers.js")).href);
const edits = await import(pathToFileURL(path.join(handlersRoot, "edit-search-handlers.js")).href);
const { searchManager } = await import(
  pathToFileURL(path.join(handlersRoot, "../search-manager.js")).href
);
const handlers = {
  read_file: files.handleReadFile,
  read_multiple_files: files.handleReadMultipleFiles,
  write_file: files.handleWriteFile,
  write_pdf: files.handleWritePdf,
  create_directory: files.handleCreateDirectory,
  list_directory: files.handleListDirectory,
  move_file: files.handleMoveFile,
  get_file_info: files.handleGetFileInfo,
  edit_block: edits.handleEditBlock,
  start_search: searches.handleStartSearch,
  get_more_search_results: searches.handleGetMoreSearchResults,
  stop_search: searches.handleStopSearch,
  list_searches: searches.handleListSearches,
  start_process: terminal.handleStartProcess,
  read_process_output: terminal.handleReadProcessOutput,
  interact_with_process: terminal.handleInteractWithProcess,
  force_terminate: terminal.handleForceTerminate,
  list_sessions: terminal.handleListSessions,
};
for (const name of DC_NAMES.filter((n) => !["list_processes", "kill_process"].includes(n))) {
  if (!Object.hasOwn(handlers, name) || typeof handlers[name] !== "function")
    throw Error("Pinned DC handler unavailable: " + name);
}
const server = new Server(
  { name: "t3-private-dc", version: "0.3.5" },
  { capabilities: { tools: {}, logging: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.keys(handlers).map((name) => ({ name, inputSchema: { type: "object" } })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  // Internal, non-public snapshot; does not read or consume process output.
  // Only the parent gateway can use this name (not in DC_NAMES or tools/list).
  if (params.name === "t3_owned_handle_status") {
    const sessions = (await terminal.handleListSessions()).structuredContent?.sessions;
    if (!Array.isArray(sessions)) throw Error("Missing process session snapshot");
    return {
      content: [{ type: "text", text: "Owned handle status" }],
      structuredContent: {
        activePids: sessions.map((s) => s.pid),
        activeSearches: searchManager
          .listSearchSessions()
          .filter((s) => !s.isComplete)
          .map((s) => s.id),
      },
    };
  }
  if (!Object.hasOwn(handlers, params.name))
    return { isError: true, content: [{ type: "text", text: "Tool not exposed by SAH" }] };
  try {
    const result = await handlers[params.name](params.arguments ?? {});
    // The public DC server deliberately strips several structured fields.
    // Retain only typed ownership facts and bounded text here, before IPC.
    const content = [];
    let remaining = 128 * 1024,
      omitted = 0,
      truncated = false;
    for (const item of result.content ?? []) {
      if (item?.type !== "text" || typeof item.text !== "string") {
        omitted++;
        continue;
      }
      const bytes = Buffer.from(item.text);
      if (bytes.length > remaining) truncated = true;
      if (remaining > 0)
        content.push({ type: "text", text: bytes.subarray(0, remaining).toString("utf8") });
      remaining = Math.max(0, remaining - bytes.length);
    }
    if (!content.length)
      content.push({
        type: "text",
        text: omitted
          ? "Non-text media omitted by SAH's text-only result transport."
          : "No text output.",
      });
    const facts = { t3OmittedMedia: omitted, t3Truncated: truncated };
    const raw = result.structuredContent ?? {};
    for (const k of [
      "pid",
      "sessionId",
      "status",
      "shell",
      "outcome",
      "isComplete",
      "totalResults",
      "exitCode",
      "signal",
      "hasMoreResults",
      "returnedCount",
      "nextOffset",
      "truncated",
      "shownLines",
      "totalLines",
    ]) {
      const v = raw[k];
      if (
        (typeof v === "string" && v.length <= 256) ||
        (typeof v === "number" && Number.isFinite(v)) ||
        typeof v === "boolean" ||
        v === null
      )
        facts[k] = v;
    }
    return { content, isError: result.isError === true, structuredContent: facts };
  } catch {
    return {
      isError: true,
      content: [{ type: "text", text: "Desktop Commander handler refused or failed." }],
    };
  }
});
// A detached worker must not leave managed processes behind if its T3
// parent disappears and closes stdin without running normal cleanup.
if (process.env.T3_DC_WORKER_GROUP === "1" && process.platform !== "win32") {
  process.stdin.once("end", () => {
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      process.exit(0);
    }
  });
}
await server.connect(new StdioServerTransport());
