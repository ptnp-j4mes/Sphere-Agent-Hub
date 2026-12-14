/** Launch the actual packaged Agent Hub with a separate synthetic HOME.
 * Verify the main renderer route, native menu navigation, local IPC and UI.
 * Never use the live app's workspace, OAuth state, or user settings. */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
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
  const skill = path.join(root, ".agents", "skills", "integrated-fixture");
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(
    path.join(skill, "SKILL.md"),
    "---\nname: integrated-fixture\ndescription: Synthetic packaged main-window skill\n---\nIntegrated preview <img src=x onerror=alert(1)>.",
  );
  await fs.writeFile(path.join(root, "AGENTS.md"), "Synthetic integrated workspace.");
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
    args: [],
    env,
    timeout: 45000,
  });
  let page;
  for (let i = 0; i < 100; i++) {
    page = electron.windows().find((p) => p.url().startsWith("t3code://app/"));
    if (page) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(page, "Packaged SAH main window did not start");
  const paths = await electron.evaluate(({ app }) => ({
    userData: app.getPath("userData"),
    home: process.env.HOME,
  }));
  assert.equal(paths.home, home, "HOME is not isolated");
  assert.ok(paths.userData.startsWith(home + path.sep), "User data path is not isolated");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.locator("[data-app-sidebar]").waitFor({ timeout: 45000 });
  } catch (error) {
    console.error(
      "Packaged renderer startup:",
      page.url(),
      (
        await page
          .locator("body")
          .innerText({ timeout: 3000 })
          .catch(() => "unavailable")
      ).slice(0, 1500),
      errors,
    );
    throw error;
  }
  const openConnections = async () => {
    await page.getByRole("button", { name: "Connections", exact: true }).click();
    await page.waitForURL(/#\/settings\/connections/);
    await page.getByRole("heading", { name: "MCP Connections", exact: true }).waitFor();
  };
  const openManager = async () => {
    await page.getByRole("button", { name: "Agent Manager", exact: true }).click();
    await page.getByLabel("Agent Manager sections").waitFor();
  };
  if (process.env.T3_CONNECTIONS_SMOKE_ONLY === "1") {
    // Exercise the pre-existing native MCP shortcut after its destination moved.
    await electron.evaluate(({ Menu, BrowserWindow, dialog }) => {
      const main = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().startsWith("t3code://app/"),
      );
      const item = Menu.getApplicationMenu()
        ?.items.find((x) => x.label === "Harness")
        ?.submenu?.items.find((x) => x.label === "MCP Servers...");
      if (!main || !item) throw Error("Missing native MCP shortcut");
      dialog.showMessageBox = async () => ({ response: 1 });
      item.click(item, main, undefined);
    });
    await page.waitForURL(/#\/settings\/connections/, { timeout: 30000 });
    const panel = page.locator("#agent-connections");
    await panel.getByRole("heading", { name: "MCP Pairing", exact: true }).waitFor();
    for (const title of [
      "Access Gateway",
      "MCP workspace access",
      "Native MCP servers",
      "Local MCP endpoint",
      "External MCP health",
    ]) {
      await panel.getByRole("heading", { name: title, exact: true }).waitFor();
    }
    assert.equal(
      await panel.getByRole("button", { name: "Create pairing code", exact: true }).isDisabled(),
      true,
    );
    const requestPolicy = await page.evaluate(async () => {
      const allowed = await window.desktopBridge.agentManager({
        action: "manager",
        input: { operation: "native-pairing-status", params: {} },
      });
      const rejected = await window.desktopBridge.agentManager({
        action: "manager",
        input: { operation: "native-pairing-code", params: { access: "full-access" } },
      });
      let denied = false;
      try {
        await window.desktopBridge.agentManager({
          action: "manager",
          input: { operation: "checkpoint-restore", params: {} },
        });
      } catch {
        denied = true;
      }
      return { allowed: allowed.ok, rejected: !rejected.ok, denied };
    });
    assert.deepEqual(requestPolicy, { allowed: true, rejected: true, denied: true });
    assert.equal(await panel.getByLabel("MCP connection mode").inputValue(), "hosted");
    const hosted = await page.evaluate(
      async () =>
        await window.desktopBridge.agentManager({
          action: "manager",
          input: { operation: "native-pairing-status", params: { profile: "hosted" } },
        }),
    );
    assert.equal(hosted.ok, true);
    await panel.getByLabel("MCP connection mode").selectOption("ngrok");
    const profile = panel.getByLabel("MCP client profile");
    await profile.selectOption("gemini");
    await panel.getByText("Gemini connection", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "Start managed relay", exact: true }).waitFor();
    assert.equal(
      await panel.getByRole("button", { name: "Create pairing code", exact: true }).isDisabled(),
      true,
    );
    await electron.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await panel.getByLabel("Public MCP hostname").fill("fixture.example.com");
    await panel.getByRole("button", { name: "Start managed relay", exact: true }).click();
    // No actual public tunnel or enrollment in the packaged regression.
    const cancelled = await page.evaluate(
      async () =>
        await window.desktopBridge.agentManager({
          action: "manager",
          input: { operation: "native-managed-start", params: { host: "fixture.example.com" } },
        }),
    );
    assert.equal(cancelled.cancelled, true);
    const rejectedProfile = await page.evaluate(
      async () =>
        await window.desktopBridge.agentManager({
          action: "manager",
          input: { operation: "native-pairing-status", params: { profile: "unknown" } },
        }),
    );
    assert.equal(rejectedProfile.ok, false);
    const rootStatus = await page.evaluate(
      async () =>
        await window.desktopBridge.agentManager({
          action: "manager",
          input: { operation: "native-pairing-status", params: { profile: "gemini" } },
        }),
    );
    assert.equal(rootStatus.ok, true);
    assert.equal(rootStatus.data.managedPhase, "stopped");
    await profile.selectOption("gemini-v2");
    await panel.getByText("Gemini v2 connection", { exact: true }).waitFor();
    const v2Status = await page.evaluate(() =>
      window.desktopBridge.agentManager({
        action: "manager",
        input: { operation: "native-pairing-status", params: { profile: "gemini-v2" } },
      }),
    );
    assert.equal(v2Status.ok, true);
    assert.equal(v2Status.data.managedPhase, "stopped");

    // Verify the packaged renderer exposes the named profiles and persists
    // a custom copy URL without starting a public tunnel or changing OAuth.
    await profile.selectOption("native-short");
    const urlField = panel.getByLabel("Profile MCP URL");
    await page.waitForFunction(
      () =>
        document.querySelector('[aria-label="Profile MCP URL"]')?.value ===
        "https://fixture.example.com/mcp/native",
    );
    await urlField.fill("http://fixture.example.com/mcp/native");
    assert.equal(
      await panel.getByRole("button", { name: "Save URL", exact: true }).isDisabled(),
      true,
    );
    await urlField.fill("https://custom.example.com/mcp/native");
    await panel.getByRole("button", { name: "Save URL", exact: true }).click();
    await panel.getByText("MCP URL saved for this profile.", { exact: true }).waitFor();
    await profile.selectOption("grouped-short");
    await page.waitForFunction(
      () =>
        document.querySelector('[aria-label="Profile MCP URL"]')?.value ===
        "https://fixture.example.com/mcp/grouped",
    );
    await profile.selectOption("native-short");
    assert.equal(await urlField.inputValue(), "https://custom.example.com/mcp/native");
    await panel.getByRole("button", { name: "Reset default", exact: true }).click();
    assert.equal(await urlField.inputValue(), "https://fixture.example.com/mcp/native");

    await profile.selectOption("grouped");
    await panel.getByText("Grouped connection", { exact: true }).waitFor();
    const registry = page.locator("#mcp-tool-groups");
    await registry.getByRole("heading", { name: "MCP Tool Group Manager", exact: true }).waitFor();
    await registry.getByText("178 tools", { exact: true }).waitFor();
    await registry.getByText("15/15 groups", { exact: true }).waitFor();
    const terminal = registry.getByLabel("Enable Terminal", { exact: true });
    await terminal.uncheck();
    await registry.getByText("14/15 groups", { exact: true }).waitFor();
    // Cancel once, then approve the explicit local preference in synthetic HOME.
    await registry.getByRole("button", { name: "Save groups", exact: true }).click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("#mcp-tool-groups button")).some(
        (b) => b.textContent?.trim() === "Save groups" && !b.disabled,
      ),
    );
    assert.equal(await terminal.isChecked(), false);
    await electron.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 });
    });
    await registry.getByRole("button", { name: "Save groups", exact: true }).click();
    await registry
      .getByText(
        "Saved. Start the managed relay, then sync or reconnect the Native Grouped client.",
        { exact: true },
      )
      .waitFor();
    const pref = JSON.parse(
      await fs.readFile(path.join(base, "agent-hub", "relay-grouped", "groups.v1.json"), "utf8"),
    );
    assert.equal(pref.selected.length, 14);
    assert.equal(pref.selected.includes("terminal"), false);
    const view = await page.evaluate(() =>
      window.desktopBridge.agentManager({
        action: "manager",
        input: { operation: "native-tool-groups", params: {} },
      }),
    );
    assert.equal(view.ok, true);
    assert.equal(view.data.total, 178);
    assert.equal(view.data.geminiCount, 4);
    assert.equal(view.data.geminiV2Count, 15);
    assert.equal(view.data.selected.includes("terminal"), false);
    await registry.getByRole("button", { name: "Select all", exact: true }).click();
    await registry.getByRole("button", { name: "Save groups", exact: true }).click();
    await registry.getByText("15/15 groups", { exact: true }).waitFor();

    await profile.selectOption("native");
    await electron.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 });
    });

    await panel.getByRole("button", { name: "Load OAuth sessions", exact: true }).click();
    await panel.getByRole("switch", { name: "Enable firecrawl", exact: true }).click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[role="switch"][aria-label="Enable firecrawl"]')
          ?.getAttribute("aria-checked") === "false",
    );
    const config = JSON.parse(await fs.readFile(path.join(folder, "external-mcp.json"), "utf8"));
    assert.equal(config.servers.firecrawl.enabled, false);
    await openManager();
    const tabs = page.getByLabel("Agent Manager sections");
    assert.equal(await tabs.getByRole("button", { name: "MCP Servers", exact: true }).count(), 0);
    assert.equal(await tabs.getByRole("button", { name: "Diagnostics", exact: true }).count(), 0);
    await tabs.getByRole("button", { name: "Runtime & Workspace", exact: true }).click();
    await page.getByRole("heading", { name: "Runtime & workspace", exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "MCP Pairing", exact: true }).count(), 0);
    await page.getByRole("button", { name: "Manage in Connections", exact: true }).click();
    await page.waitForURL(/#\/settings\/connections/);
    await panel.getByRole("heading", { name: "MCP Pairing", exact: true }).waitFor();
    assert.equal(await panel.evaluate((el) => el.scrollWidth > el.clientWidth + 2), false);
    assert.deepEqual(errors, []);
    console.log(
      "PASS: packaged Connections route, legacy menu redirect, IPC allowlist, real server toggle, workspace shortcut, no duplicate manager controls.",
    );
  } else {
    // Native menu shortcut must navigate the existing main window, not create a popup.
    await electron.evaluate(({ Menu, BrowserWindow, dialog }) => {
      const main = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().startsWith("t3code://app/"),
      );
      const item = Menu.getApplicationMenu()
        ?.items.find((x) => x.label === "Harness")
        ?.submenu?.items.find((x) => x.label.startsWith("Skills"));
      if (!main || !item) throw Error("Missing native Skills menu");
      dialog.showMessageBox = async () => ({ response: 1 });
      item.click(item, main, undefined);
    });
    await page.waitForURL(/#\/settings\/agent-manager\?[^#]*tab=skills/, { timeout: 30000 });
    await page
      .getByRole("heading", { name: "Skill library", exact: true })
      .waitFor({ timeout: 30000 });
    await page.getByRole("button", { name: "Agent Manager", exact: true }).waitFor();
    await page.getByRole("switch", { name: "Enable integrated-fixture", exact: true }).waitFor();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page
      .getByText("Integrated preview <img src=x onerror=alert(1)>.", { exact: false })
      .waitFor();
    assert.equal(await page.locator('[role="dialog"] img[src="x"]').count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("switch", { name: "Enable integrated-fixture", exact: true }).click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[role="switch"][aria-label="Enable integrated-fixture"]')
          ?.getAttribute("aria-checked") === "false",
    );
    const registry = JSON.parse(await fs.readFile(path.join(folder, "agent-skills.json"), "utf8"));
    assert.equal(registry.disabled.length, 1);
    await page.getByRole("switch", { name: "Enable integrated-fixture", exact: true }).click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[role="switch"][aria-label="Enable integrated-fixture"]')
          ?.getAttribute("aria-checked") === "true",
    );
    const tabs = page.getByLabel("Agent Manager sections");
    await tabs.getByRole("button", { name: "Hooks", exact: true }).click();
    await page.getByRole("heading", { name: "Hook policy", exact: true }).waitFor();
    await page.getByLabel("Rule ID").fill("integrated-audit");
    await page.getByRole("button", { name: "Add to draft", exact: true }).click();
    await page.getByRole("button", { name: "Save rules", exact: true }).click();
    await page.getByText("Saved locally.", { exact: true }).waitFor();
    assert.equal(
      JSON.parse(await fs.readFile(path.join(folder, "agent-hooks.json"), "utf8")).hooks[0].id,
      "integrated-audit",
    );
    await openConnections();
    await page.getByRole("heading", { name: "Native MCP servers", exact: true }).waitFor();
    await page.getByRole("switch", { name: "Enable firecrawl", exact: true }).click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[role="switch"][aria-label="Enable firecrawl"]')
          ?.getAttribute("aria-checked") === "false",
    );
    assert.equal(
      JSON.parse(await fs.readFile(path.join(folder, "external-mcp.json"), "utf8")).servers
        .firecrawl.enabled,
      false,
    );
    // Connection diagnostics now live alongside the MCP server editor.
    await page.getByRole("heading", { name: "Local MCP endpoint", exact: true }).waitFor();
    await page.getByText("HTTP 401 · Expected 401", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "External MCP health", exact: true }).waitFor();
    // The bundled Memory server runs only in a disposable diagnostic scope.
    const memory = page.locator("#agent-connections").getByText(/^memory\s*STDIO$/i);
    await memory.waitFor();
    const memoryRow = memory.locator(
      "xpath=ancestor::*[.//button[normalize-space(.)='Test connection']][1]",
    );
    await memoryRow.getByRole("button", { name: "Test connection", exact: true }).click();
    await page.getByText("Connection test recorded.", { exact: true }).waitFor();
    const health = JSON.parse(await fs.readFile(path.join(folder, "mcp-diagnostics.json"), "utf8"));
    assert.equal(health.memory.state, "reachable");
    assert.ok(health.memory.tools > 0);
    await openManager();
    await tabs.getByRole("button", { name: "Context", exact: true }).click();
    await page.getByRole("button", { name: "Collect instructions & index" }).click();
    await page.getByText("Synthetic integrated workspace.", { exact: false }).waitFor();
    await tabs.getByRole("button", { name: "Runtime & Workspace", exact: true }).click();
    await page.getByRole("heading", { name: "Runtime & workspace", exact: true }).waitFor();
    await page.getByText(root, { exact: true }).waitFor();
    await openConnections();
    await page.getByRole("heading", { name: "Access Gateway", exact: true }).waitFor();
    // The main Settings route must expose pairing without a terminal.
    await page
      .getByRole("heading", { name: "MCP Pairing", exact: true })
      .waitFor({ timeout: 5000 });
    const generate = page.getByRole("button", { name: "Create pairing code", exact: true });
    await generate.waitFor();
    assert.equal(await generate.isDisabled(), true, "No active OAuth request may mint a code");
    const deniedPairing = await page.evaluate(async () => {
      const result = await window.desktopBridge.agentManager({
        action: "manager",
        input: { operation: "native-pairing-code", params: { access: "full-access" } },
      });
      return !result.ok;
    });
    assert.equal(deniedPairing, true);
    const [remoteWindow] = await Promise.all([
      electron.waitForEvent("window", { timeout: 15000 }),
      page.getByRole("button", { name: "Open Dev Relay", exact: true }).click(),
    ]);
    assert.ok(remoteWindow, "The real local relay window must open");
    await remoteWindow.getByRole("heading", { name: "Dev Relay", exact: true }).waitFor();
    await electron.evaluate(({ BrowserWindow }) => {
      const remote = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith("/remote-panel.html"),
      );
      if (remote) remote.close();
    });

    await page.getByRole("button", { name: "Enable bridge", exact: true }).click();
    await page.getByText(/dc-bridge.* login/).waitFor();
    const bridgeConfig = path.join(base, "agent-hub", "dc-bridge", "config.json");
    assert.equal(JSON.parse(await fs.readFile(bridgeConfig, "utf8")).enabled, true);
    await page.getByRole("button", { name: "Disable bridge", exact: true }).click();
    await page.getByRole("button", { name: "Enable bridge", exact: true }).waitFor();
    assert.equal(JSON.parse(await fs.readFile(bridgeConfig, "utf8")).enabled, false);
    await openManager();
    for (const name of ["Tasks", "Checkpoints", "Worktrees", "Audit Log", "Overview"]) {
      await tabs.getByRole("button", { name, exact: true }).click();
      await page.waitForFunction(
        () => !document.body.textContent.includes("Loading local Agent Manager"),
      );
      assert.equal(await page.locator('[role="alert"]').count(), 0);
    }
    // Check local-only route enforcement from the actual renderer.
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.waitForURL(/#\/settings\/general/);
    const denied = await page.evaluate(async () => {
      try {
        await window.desktopBridge.agentManager({ action: "status" });
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(denied, true);
    await page.getByRole("button", { name: "Agent Manager", exact: true }).click();
    await page.getByRole("heading", { name: "Agent capabilities", exact: true }).waitFor();
    await openConnections();
    await page.getByRole("heading", { name: "Native MCP servers", exact: true }).waitFor();
    // Validate no manager content overflows the readable panel at common sizes.
    for (const width of [900, 1180]) {
      await electron.evaluate(
        ({ BrowserWindow }, w) =>
          BrowserWindow.getAllWindows()
            .find((x) => x.webContents.getURL().startsWith("t3code://app/"))
            ?.setSize(w, 820),
        width,
      );
      const overflow = await page
        .locator("#agent-connections")
        .evaluate((el) => el.scrollWidth > el.clientWidth + 2);
      assert.equal(overflow, false, "Manager page overflow at " + width);
    }
    const winCount = await electron.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length,
    );
    assert.equal(winCount, 1, "Manager opened an extra window");
    assert.deepEqual(errors, []);
    console.log(
      "PASS: actual packaged main SAH renderer; sidebar and native menu route; real IPC; skill preview/toggle; hook save; MCP toggle; context/runtime/scoped tabs; unauthorized route rejected; responsive layout; single window.",
    );
  }
} finally {
  await electron?.close().catch(() => {});
  await fs.rm(tmp, { recursive: true, force: true });
}
