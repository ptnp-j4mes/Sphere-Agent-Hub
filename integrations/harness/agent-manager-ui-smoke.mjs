/** Headless Chromium rendering and real local manager actions, isolated fixtures.
 * Run with an installed Chrome/Chromium executable. No real user data. */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { createHarness } from "./controller.mjs";
import { managerAction } from "./agent-manager.mjs";
import { configure as configureBridge, status as bridgeStatus } from "../dc-bridge/state.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(here, "../../apps/desktop/package.json"));
const { chromium } = require("playwright-core");
const executablePath =
  process.env.T3_MANAGER_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-manager-ui-")));
const root = path.join(tmp, "workspace"),
  home = path.join(tmp, "home"),
  folder = path.join(tmp, "state");
await fs.mkdir(root);
await fs.mkdir(home);
let browser, h;
try {
  const skill = path.join(home, ".codex", "skills", "fixture-skill");
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(
    path.join(skill, "SKILL.md"),
    "---\nname: fixture-skill\ndescription: Synthetic browser test\n---\nFixture instructions <img src=x onerror=alert(1)>",
  );
  await fs.writeFile(path.join(root, "AGENTS.md"), "Fixture workspace instructions.");
  h = await createHarness({
    folder,
    runtimeDir: path.join(tmp, "model"),
    skillHome: home,
    model: () => assert.fail("No model calls"),
  });
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("fixture-owner");
  const j = await h.store.remote("fixture-owner", "request-agent", {
    operation: "task_create",
    argumentsJson: JSON.stringify({ title: "Fixture task", goal: "Test UI", steps: ["Inspect"] }),
    goal: "Create fixture",
  });
  const p = await h.previewAgent(j.id);
  assert.equal((await h.step(j.id, "run_agent", p.hash)).phase, "completed");
  await h.setRemote(null);
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1180, height: 850 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeFunction("fixtureCall", async (action, input) => {
    try {
      if (action === "manager") {
        const bridgeFolder = path.join(tmp, "bridge");
        const endpoint = "http://127.0.0.1:43973/mcp";
        if (["dc-bridge-enable", "dc-bridge-disable"].includes(input.operation))
          await configureBridge(bridgeFolder, input.operation === "dc-bridge-enable", endpoint);
        if (input.operation.startsWith("dc-bridge-")) {
          const state = await bridgeStatus(bridgeFolder);
          return {
            ok: true,
            data: {
              ...state,
              endpoint,
              endpointMatches: state.url === endpoint,
              command: "fixture-t3-bridge",
            },
          };
        }
        return { ok: true, data: await managerAction(h, input.operation, input.params, { home }) };
      }
      if (action === "status") return { ok: true, state: await h.status() };
      if (action === "get") return { ok: true, job: await h.store.get(input.id) };
      return { ok: false, message: "Unsupported fixture action" };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });
  await page.addInitScript(() => {
    window.harness = {
      call: (a, p) => window.fixtureCall(a, p),
      onSection: (cb) => {
        window.selectNativeSection = cb;
      },
    };
  });
  await page.goto(pathToFileURL(path.join(here, "harness.html")).href);
  const tab = async (key, label) => {
    await page.locator('[data-section="' + key + '"]').click();
    await page.locator("#manager-title").filter({ hasText: label }).waitFor();
    await page.waitForFunction(
      () =>
        !document.querySelector("#manager-content").textContent.includes("Loading local data..."),
    );
    assert.ok(!(await page.locator("#manager-content").textContent()).includes("Unable to load"));
  };
  await tab("overview", "Overview");
  assert.match(await page.locator("#manager-content").textContent(), /Discovered skills/);
  await page.evaluate(() => window.selectNativeSection("skills"));
  await page.getByRole("heading", { name: "Skill library", exact: true }).waitFor();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page
    .getByText("Fixture instructions <img src=x onerror=alert(1)>", { exact: false })
    .waitFor();
  assert.equal(await page.locator("#manager-content img").count(), 0);
  await page.getByRole("button", { name: "Disable", exact: true }).click();
  await page.getByRole("button", { name: "Enable", exact: true }).waitFor();
  await page.getByRole("button", { name: "Enable", exact: true }).click();
  await page.getByRole("button", { name: "Disable", exact: true }).waitFor();
  await tab("observability", "Observability");
  await page.getByRole("heading", { name: "Native MCP readiness", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Job journal", exact: true }).waitFor();
  await page.getByText("1 completed", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Recent jobs", exact: true }).waitFor();
  assert.match(await page.locator("#manager-content").textContent(), /local-workspace/);
  await tab("autonomy", "Agent & Plugins");
  await page.getByRole("heading", { name: "Native agent loop", exact: true }).waitFor();
  await page.locator("#manager-content").getByLabel("Model", { exact: true }).fill("fixture-model");
  await page.getByLabel("Enable optional local read-only agent").check();
  await page.getByRole("button", { name: "Save agent policy", exact: true }).click();
  await page.locator("#manager-message").filter({ hasText: "Saved locally." }).waitFor();
  assert.equal((await managerAction(h, "autonomy")).config.model, "fixture-model");
  assert.equal((await managerAction(h, "autonomy")).config.enabled, true);
  await tab("hooks", "Hooks");
  await page.getByLabel("Rule ID").fill("ui-audit");
  await page.getByRole("button", { name: "Add to draft", exact: true }).click();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.locator("#manager-message").filter({ hasText: "Saved locally." }).waitFor();
  assert.equal((await managerAction(h, "hooks", {}, { home })).config.hooks[0].id, "ui-audit");
  await tab("mcp", "MCP Servers");
  await page.getByRole("heading", { name: "Access Gateway", exact: true }).waitFor();
  await page.getByRole("button", { name: "Enable bridge", exact: true }).click();
  await page.getByText("fixture-t3-bridge login", { exact: true }).waitFor();
  assert.equal((await bridgeStatus(path.join(tmp, "bridge"))).enabled, true);
  await page.getByRole("button", { name: "Disable bridge", exact: true }).click();
  await page.getByRole("button", { name: "Enable bridge", exact: true }).waitFor();
  assert.equal((await bridgeStatus(path.join(tmp, "bridge"))).enabled, false);
  const fire = page
    .locator(".manager-row")
    .filter({ has: page.getByRole("heading", { name: "firecrawl", exact: true }) });
  await fire.getByRole("button", { name: "Disable", exact: true }).click();
  await fire.getByRole("button", { name: "Enable", exact: true }).waitFor();
  await fire.getByRole("button", { name: "Enable", exact: true }).click();
  await fire.getByRole("button", { name: "Disable", exact: true }).waitFor();
  await tab("context", "Context");
  await page.getByRole("button", { name: "Collect instructions & index" }).click();
  await page.getByText("Fixture workspace instructions.", { exact: false }).waitFor();
  await tab("tasks", "Tasks");
  await page.getByRole("heading", { name: "Fixture task", exact: true }).waitFor();
  await page
    .locator(".manager-row")
    .filter({ has: page.getByRole("heading", { name: "Fixture task", exact: true }) })
    .getByRole("button", { name: "Open", exact: true })
    .click();
  await page.getByRole("button", { name: "Pause task record" }).click();
  await page.locator("#manager-message").filter({ hasText: "Saved locally." }).waitFor();
  assert.equal(
    (await managerAction(h, "tasks", { owner: "fixture-owner" }, { home })).tasks[0].status,
    "paused",
  );
  await tab("checkpoints", "Checkpoints");
  await tab("worktrees", "Worktrees");
  await tab("audit", "Audit Log");
  // Layout at the narrow desktop minimum and standard width. No page overflow.
  for (const width of [820, 1180]) {
    await page.setViewportSize({ width, height: 850 });
    for (const [key, label] of [
      ["observability", "Observability"],
      ["skills", "Skills"],
      ["hooks", "Hooks"],
      ["mcp", "MCP Servers"],
      ["context", "Context"],
      ["tasks", "Tasks"],
    ]) {
      await tab(key, label);
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        key + " overflows at " + width,
      );
    }
  }
  await h.setRemote("fixture-owner");
  await tab("skills", "Skills");
  assert.ok(await page.getByRole("button", { name: "Disable", exact: true }).isDisabled());
  assert.match(await page.locator("#manager-policy").textContent(), /Revoke/);
  await page.locator('[data-section="runtime"]').click();
  assert.ok(await page.locator("#runtime-panel").isVisible());
  assert.deepEqual(errors, []);
  console.log(
    "PASS: real Chromium, all 10 tabs, native-section event, skill preview/toggle, hook save, MCP toggle, task pause, active-grant guard and responsive layout.",
  );
} finally {
  await browser?.close();
  await h?.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
