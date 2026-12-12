/** Verify the actual packaged Electron panel, preload and IPC in an isolated
 * Electron fixture. The live Agent Hub and live user state are not used. */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(here, "../../apps/desktop/package.json"));
const { _electron } = require("playwright-core");
const electronPath = require("electron");
const appPath = process.env.T3_AGENT_HUB_TEST_APP;
if (!appPath) throw Error("Set T3_AGENT_HUB_TEST_APP to the packaged .app path");
const modulePath = path.join(appPath, "Contents/Resources/agent-hub/harness/harness-panel.mjs");
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-native-manager-ui-")));
const home = path.join(tmp, "home"),
  base = path.join(tmp, "base"),
  root = path.join(tmp, "workspace");
const folder = path.join(base, "agent-hub", "harness");
await fs.mkdir(home);
await fs.mkdir(root);
await fs.mkdir(folder, { recursive: true, mode: 0o700 });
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
  const skill = path.join(root, ".agents", "skills", "native-fixture");
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(
    path.join(skill, "SKILL.md"),
    "---\nname: native-fixture\ndescription: Isolated packaged Electron test\n---\nSynthetic fixture instructions.",
  );
  await fs.writeFile(path.join(root, "AGENTS.md"), "Synthetic project instructions.");
  const main = path.join(tmp, "main.cjs");
  await fs.writeFile(
    main,
    `const {app,dialog}=require("electron");
const {pathToFileURL}=require("node:url");
app.setName("SAH Agent Manager Fixture");
app.setPath("userData",${JSON.stringify(path.join(tmp, "electron-user"))});
app.on("window-all-closed",()=>{});
app.whenReady().then(async()=>{
  if(app.dock)app.dock.hide();
  // Only this synthetic fixture accepts confirmation dialogs.
  dialog.showMessageBox=async()=>({response:1});
  const {createHarnessPanel}=await import(pathToFileURL(${JSON.stringify(modulePath)}).href);
  globalThis.fixturePending=0;globalThis.fixtureIssued=[];
  globalThis.testPanel=createHarnessPanel({baseDir:${JSON.stringify(base)},backend:async()=>{throw Error("No backend in isolated UI fixture");},bearer:async()=>{throw Error("No credential in fixture");},
    relayStatus:async()=>({paired:true,phase:"connected",pending:globalThis.fixturePending}),
    createNativeOAuthCode:async access=>{globalThis.fixtureIssued.push(access);return {code:"fixture-one-time-code",expiresAt:new Date(Date.now()+300000).toISOString()};}
  });
  await globalThis.testPanel.open("skills");
}).catch(e=>{console.error(e);app.exit(1);});
`,
  );
  const env = { ...process.env, HOME: home };
  delete env.ELECTRON_RUN_AS_NODE;
  electron = await _electron.launch({
    executablePath: electronPath,
    args: [main],
    env,
    timeout: 30000,
  });
  const page = await electron.firstWindow({ timeout: 30000 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page
    .getByRole("heading", { name: "Skill library", exact: true })
    .waitFor({ timeout: 20000 });
  await page.getByRole("heading", { name: "native-fixture", exact: true }).waitFor();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByText("Synthetic fixture instructions.", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Disable", exact: true }).click();
  await page.getByRole("button", { name: "Enable", exact: true }).waitFor();
  const registry = JSON.parse(await fs.readFile(path.join(folder, "agent-skills.json"), "utf8"));
  assert.equal(registry.disabled.length, 1);
  await electron.evaluate(async () => {
    await globalThis.testPanel.open("hooks");
  });
  await page.getByRole("heading", { name: "Hook rules", exact: true }).waitFor();
  await page.getByLabel("Rule ID").fill("fixture-audit");
  await page.getByRole("button", { name: "Add to draft", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.locator("#manager-message").filter({ hasText: "Saved locally." }).waitFor();
  assert.equal(
    JSON.parse(await fs.readFile(path.join(folder, "agent-hooks.json"), "utf8")).hooks[0].id,
    "fixture-audit",
  );
  await electron.evaluate(async () => {
    await globalThis.testPanel.open("mcp");
  });
  await page.getByRole("heading", { name: "Native MCP servers", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "firecrawl", exact: true }).count(), 1);
  await page
    .locator(".manager-row")
    .filter({ has: page.getByRole("heading", { name: "firecrawl", exact: true }) })
    .getByRole("button", { name: "Disable", exact: true })
    .click();
  await page
    .locator(".manager-row")
    .filter({ has: page.getByRole("heading", { name: "firecrawl", exact: true }) })
    .getByRole("button", { name: "Enable", exact: true })
    .waitFor();
  assert.equal(
    JSON.parse(await fs.readFile(path.join(folder, "external-mcp.json"), "utf8")).servers.firecrawl
      .enabled,
    false,
  );
  await electron.evaluate(async () => {
    await globalThis.testPanel.open("overview");
  });
  await page.getByRole("heading", { name: "Agent capabilities", exact: true }).waitFor();
  // Run the actual sandboxed preload and local IPC handler, not a renderer mock.
  const invoke = async (operation, params = {}) =>
    page.evaluate(
      ({ operation, params }) => window.harness.call("manager", { operation, params }),
      { operation, params },
    );
  const status = await invoke("native-pairing-status");
  assert.deepEqual(status.data, { paired: true, phase: "connected", pending: 0 });
  assert.equal((await invoke("native-pairing-code", { access: "read-only" })).ok, false);
  await electron.evaluate(() => {
    globalThis.fixturePending = 1;
  });
  assert.equal((await invoke("native-pairing-code", { access: "full-access" })).ok, false);
  await electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0 });
  });
  assert.equal(
    (await invoke("native-pairing-code", { access: "approval-required" })).cancelled,
    true,
  );
  assert.deepEqual(await electron.evaluate(() => globalThis.fixtureIssued), []);
  await electron.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 });
  });
  const approved = await invoke("native-pairing-code", { access: "approval-required" });
  assert.equal(approved.ok, true);
  assert.equal(approved.data.code, "fixture-one-time-code");
  assert.deepEqual(await electron.evaluate(() => globalThis.fixtureIssued), ["approval-required"]);
  assert.deepEqual(errors, []);
  await electron.evaluate(async () => {
    await globalThis.testPanel.close();
  });
  console.log(
    "PASS: packaged Electron BrowserWindow, native section navigation, sandboxed preload IPC, local confirmation path, skill/hook/MCP persistence.",
  );
} finally {
  await electron?.close().catch(() => {});
  await fs.rm(tmp, { recursive: true, force: true });
}
