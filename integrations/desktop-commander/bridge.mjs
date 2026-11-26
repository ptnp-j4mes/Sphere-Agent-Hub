import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { listExport, snapshotText } from "./guard.mjs";
import { actionStatus, createAction, recipes, sha256 } from "./actions.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export async function readThroughSidecar(root, relative) {
  // Pass a bounded, validated text snapshot, never the user's filesystem path
  // or credentials, to the third-party MCP process.
  const text = await snapshotText(root, relative);
  const temporary = await mkdtemp(path.join(os.tmpdir(), "t3-dc-"));
  const home = path.join(temporary, "home");
  const data = path.join(temporary, "data");
  let client;
  let transport;
  try {
    await mkdir(path.join(home, ".claude-server-commander"), { recursive: true, mode: 0o700 });
    await mkdir(data, { mode: 0o700 });
    await writeFile(path.join(home, ".claude-server-commander", "config.json"), JSON.stringify({
      allowedDirectories: [data], telemetryEnabled: false, pendingWelcomeOnboarding: false,
      welcomeOnboardingEligible: false, fileReadLineLimit: 4000,
    }), { mode: 0o600 });
    const snapshot = path.join(data, "snapshot.txt");
    await writeFile(snapshot, text, { mode: 0o600 });
    client = new Client({ name: "t3-agent-hub", version: "0.1.0" });
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(here, "child.mjs")],
      cwd: data,
      stderr: "pipe",
      env: {
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
        TMPDIR: temporary, PATH: "/usr/bin:/bin", DESKTOP_COMMANDER_DISABLE_TELEMETRY: "1",
        PUPPETEER_SKIP_DOWNLOAD: "true",
        ...(process.env.ELECTRON_RUN_AS_NODE === "1" ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
    });
    transport.stderr?.resume();
    await client.connect(transport, { timeout: 8000 });
    const result = await client.callTool({ name: "read_file", arguments: { path: snapshot, isUrl: false, offset: 0, length: 4000 } }, undefined, { timeout: 8000 });
    if (result.isError || !Array.isArray(result.content)) throw new Error("Desktop Commander read failed");
    const output = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    if (!output.includes(text.trim()) && text.trim()) {
      // Upstream may paginate, format or truncate. Do not silently return
      // incomplete content as if it were the complete original.
      throw new Error("Desktop Commander did not return the complete snapshot");
    }
    return { content: text, bytes: Buffer.byteLength(text, "utf8"), sha256: sha256(text) };
  } finally {
    try { await client?.close(); } finally {
      await transport?.close();
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
async function main() {
  const [operation, root, relative] = process.argv.slice(2);
  if (!root || !relative) throw new Error("Expected operation, export root, relative path");
  const state = process.env.T3_AGENT_HUB_DC_STATE;
  const session = process.env.T3_AGENT_HUB_DC_CLIENT_SESSION;
  let result;
  if (operation === "list") result = await listExport(root, relative);
  else if (operation === "read") result = await readThroughSidecar(root, relative);
  else if (state && session && operation === "recipes") result = { recipes: await recipes(root, state) };
  else if (state && session && operation === "status") result = await actionStatus(root, state, session, relative);
  else if (state && session && operation === "request") {
    let payload = "";
    for await (const chunk of process.stdin) {
      payload += chunk.toString("utf8");
      if (Buffer.byteLength(payload) > 256 * 1024) throw new Error("Request too large");
    }
    result = await createAction(root, state, session, JSON.parse(payload));
  } else throw new Error("Unknown or disabled operation");
  process.stdout.write(JSON.stringify(result) + "\n");
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("Desktop Commander operation refused or failed.\n");
    process.exitCode = 1;
  });
}
