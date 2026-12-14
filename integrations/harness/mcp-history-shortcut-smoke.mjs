/** Launch the actual packaged Agent Hub with a separate synthetic HOME.
 * Verify the main renderer route, native menu navigation, local IPC and UI.
 * Never use the live app's workspace, OAuth state, or user settings. */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(here, "../../apps/desktop/package.json"));
const { _electron } = require("playwright-core");
const appPath = process.env.T3_AGENT_HUB_TEST_APP;
if (!appPath) throw Error("Set T3_AGENT_HUB_TEST_APP");
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-integrated-ui-")));
const home = path.join(tmp, "home"),
  root = path.join(tmp, "workspace"),
  base = path.join(home, ".t3-agent-hub"),
  folder = path.join(base, "agent-hub", "harness");
await fs.mkdir(folder, { recursive: true, mode: 0o700 });
await fs.mkdir(root);
await fs.mkdir(path.join(base, "userdata"), { recursive: true });
await fs.writeFile(
  path.join(base, "userdata", "client-settings.json"),
  JSON.stringify({ onboardingCompletedAt: "2026-12-01T00:00:00.000Z" }),
  { mode: 0o600 },
);
let electron;
try {
  await fs.writeFile(
    path.join(folder, "config.json"),
    JSON.stringify({
      root,
      provider: "mcp-driven",
      model: "chatgpt-mcp",
      profile: "fixture",
      remoteSession: null,
      accessMode: "approval-required",
      fullAccessGrant: null,
    }),
    { mode: 0o600 },
  );

  const history = await import(
    pathToFileURL(
      path.join(appPath, "Contents/Resources/agent-hub/harness/conversation-history.mjs"),
    ).href
  );
  const a = history.historyConversation(
    history.historyOwner("fixture-env", "fixture-native"),
    { "openai/session": "fixture-chat" },
    1,
  );
  history.historyNote(folder, a, "History shortcut fixture", "user");
  const legacy = history.historyStart(folder, a, "t3_dc_read_file");
  history.historyFinish(folder, a, legacy, "completed");
  // Simulate a pre-activity-detail record using only this disposable fixture.
  const fixtureDb = new DatabaseSync(path.join(folder, "conversation-history", "history.sqlite"));
  fixtureDb.prepare("DELETE FROM event_details WHERE seq=?").run(legacy);
  fixtureDb.close();
  const id = "11111111-2222-4333-8444-555555555555";
  const seq = history.historyStart(folder, a, "t3_commander_start_process", {
    goal: "Review changed files",
    program: "git",
    args: ["status", "--short"],
    cwd: ".",
  });
  history.historyFinish(folder, a, seq, "completed", {
    structuredContent: { id, kind: "command", phase: "queued" },
  });
  history.historyRecordJob(
    folder,
    {
      id,
      owner: "fixture-native",
      kind: "command",
      phase: "completed",
      updatedAt: new Date().toISOString(),
      commandResult: {
        stdout: "M src/example.ts",
        stderr: "",
        exitCode: 0,
        status: "succeeded",
        durationMs: 12,
      },
    },
    {
      scope: "git-worktree",
      limited: false,
      changes: [
        {
          file: "src/example.ts",
          status: "modified",
          added: 1,
          removed: 1,
          diff: "@@ -1,1 +1,1 @@\n-old\n+new",
        },
      ],
    },
  );
  const server = net.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  const env = { ...process.env, HOME: home, T3CODE_HOME: base, T3CODE_PORT: String(port) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const sphereExecutable = path.join(appPath, "Contents/MacOS/Sphere Agent Hub");
  const executablePath = await fs
    .access(sphereExecutable)
    .then(() => sphereExecutable)
    .catch(() => path.join(appPath, "Contents/MacOS/T3 Agent Hub"));
  electron = await _electron.launch({
    executablePath,
    // The synthetic HOME must not open the real macOS Keychain.
    args: ["--use-mock-keychain", "--password-store=basic"],
    env,
    timeout: 45000,
  });
  let page;
  for (let i = 0; i < 100; i++) {
    page = electron.windows().find((p) => p.url().startsWith("t3code://app/"));
    if (page) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(page, "Missing app main window");
  page.setDefaultTimeout(20000);
  const paths = await electron.evaluate(({ app }) => ({
    userData: app.getPath("userData"),
    home: process.env.HOME,
  }));
  assert.equal(paths.home, home);
  assert.ok(paths.userData.startsWith(home + path.sep));
  await page.locator("[data-app-sidebar]").waitFor({ timeout: 45000 });
  await electron.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith("t3code://app/"))
      ?.setSize(1400, 900),
  );
  const shortcut = page.getByRole("button", { name: "MCP History", exact: true });
  await shortcut.waitFor({ timeout: 30000 });
  const url = page.url();
  await shortcut.click();
  const dialog = page.getByRole("dialog", { name: "MCP History", exact: true });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: /History shortcut fixture/ }).click();
  await dialog.getByText("git status --short", { exact: true }).waitFor();
  await dialog.getByText("Job: completed", { exact: true }).waitFor();
  await dialog.getByText("M src/example.ts", { exact: true }).waitFor();
  await dialog.getByText("Review changed files", { exact: true }).waitFor();
  await dialog.getByText("Newest first", { exact: false }).waitFor();
  const timeline = dialog.getByLabel("Conversation timeline");
  const body = await timeline.innerText();
  assert.ok(
    body.indexOf("git status --short") < body.indexOf("t3_dc_read_file"),
    "Newest event must appear before legacy event",
  );
  await dialog.getByText("Legacy log", { exact: true }).waitFor();
  await dialog.getByLabel("Filter activity").selectOption("detailed");
  assert.equal(await timeline.getByText("Legacy log", { exact: true }).count(), 0);
  await dialog.getByRole("button", { name: "Jump to latest", exact: true }).click();
  await dialog.getByText("Legacy log", { exact: true }).waitFor();
  await dialog.getByText("src/example.ts", { exact: true }).waitFor();
  await dialog.getByText("+new", { exact: true }).waitFor();
  await dialog.getByLabel("Filter activity").selectOption("errors");
  await dialog.getByText("No matching activity on this page.", { exact: true }).waitFor();
  await dialog.getByLabel("Filter activity").selectOption("commands");
  await dialog.getByText("git status --short", { exact: true }).waitFor();
  const next = history.historyStart(folder, a, "t3_commander_start_process", {
    command: "echo live-history-fixture",
  });
  history.historyFinish(folder, a, next, "completed", {
    structuredContent: { commandResult: { exitCode: 0, stdout: "live-history-fixture" } },
  });
  await timeline
    .getByText("echo live-history-fixture", { exact: true })
    .waitFor({ timeout: 15000 });
  assert.ok(
    (await timeline.innerText()).indexOf("echo live-history-fixture") <
      (await timeline.innerText()).indexOf("git status --short"),
    "Live event must appear first",
  );
  if (process.env.T3_HISTORY_SCREENSHOT)
    await page.screenshot({ path: process.env.T3_HISTORY_SCREENSHOT });
  // A provider-update toast can cover the close icon; use the supported keyboard dismissal.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(page.url(), url, "Shortcut must not navigate away");
  await electron.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().startsWith("t3code://app/"))
      ?.setSize(900, 820),
  );
  await shortcut.click();
  await dialog.waitFor();
  await dialog.getByRole("button", { name: /History shortcut fixture/ }).click();
  await dialog.getByText("git status --short", { exact: true }).waitFor();
  assert.equal(
    await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 2),
    false,
    "Dialog overflows at narrow window size",
  );
  if (process.env.T3_HISTORY_SCREENSHOT_NARROW)
    await page.screenshot({ path: process.env.T3_HISTORY_SCREENSHOT_NARROW });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  console.log(
    "PASS: packaged desktop shortcut, newest-first history, goal, visible output/diff, legacy filters, jump to latest, live refresh, close and narrow dialog.",
  );
} finally {
  if (electron) await electron.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
