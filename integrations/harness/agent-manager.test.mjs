import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness } from "./controller.mjs";
import { managerAction } from "./agent-manager.mjs";
import { skillOperation } from "./agent-skills.mjs";
import { externalServers, normalizeExternalRequest } from "./external-mcp.mjs";
import { loadHooks } from "./agent-hooks.mjs";
import { hash } from "./agent-context.mjs";
const runtime = await fs.realpath(fileURLToPath(new URL("../desktop-commander", import.meta.url)));
async function fixture(t) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t3-manager-test-")));
  const root = path.join(tmp, "workspace"),
    folder = path.join(tmp, "journal"),
    home = path.join(tmp, "home");
  await fs.mkdir(root);
  await fs.mkdir(home);
  const h = await createHarness({
    folder,
    runtimeDir: path.join(tmp, "model"),
    dcRuntimeDir: runtime,
    skillHome: home,
    model: () => assert.fail("No model calls"),
  });
  t.after(async () => {
    await h.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const manage = (op, params = {}, options = {}) =>
    managerAction(h, op, params, { home, ...options });
  return { h, tmp, root, folder, home, manage };
}
async function skill(base, name) {
  const dir = path.join(base, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    "---\nname: " + name + "\ndescription: Fixture skill\n---\nSafe fixture instructions",
  );
}
async function agent(h, op, args = {}) {
  const j = await h.store.remote("a", "request-agent", {
    operation: op,
    argumentsJson: JSON.stringify(args),
    goal: "Test " + op,
  });
  const p = await h.previewAgent(j.id);
  const r = await h.step(j.id, "run_agent", p.hash);
  assert.equal(r.phase, "completed", r.error);
  return JSON.parse(r.agentResult.json);
}
test("local manager browses skills before workspace setup; toggles affect the actual remote loader", async (t) => {
  const { h, root, folder, home, manage } = await fixture(t);
  await skill(path.join(home, ".codex", "skills"), "fixture");
  let list = await manage("skills");
  assert.equal(list.skills.length, 1);
  assert.equal((await manage("overview")).counts.skills, 1);
  const s = list.skills[0];
  assert.equal(s.enabled, true);
  assert.match(
    (await manage("skill-preview", { id: s.id, sha256: s.sha256 })).text,
    /Safe fixture/,
  );
  await manage("skill-toggle", {
    revision: list.revision,
    id: s.id,
    preferenceKey: s.preferenceKey,
    enabled: false,
  });
  assert.equal((await skillOperation(root, "skills_list", {}, { home, folder })).total, 0);
  await assert.rejects(
    manage("skill-toggle", {
      revision: list.revision,
      id: s.id,
      preferenceKey: s.preferenceKey,
      enabled: true,
    }),
    /Configuration changed/,
  );
  list = await manage("skills");
  assert.equal(list.skills[0].enabled, false);
  await manage("skill-toggle", {
    revision: list.revision,
    id: s.id,
    preferenceKey: s.preferenceKey,
    enabled: true,
  });
  assert.equal((await skillOperation(root, "skills_list", {}, { home, folder })).total, 1);
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("a");
  list = await manage("skills");
  await assert.rejects(
    manage("skill-toggle", {
      revision: list.revision,
      id: s.id,
      preferenceKey: s.preferenceKey,
      enabled: false,
    }),
    /Revoke remote access/,
  );
});
test("trusted roots use a main-process picker path and are removable without deleting skills", async (t) => {
  const { tmp, folder, home, root, manage } = await fixture(t);
  const collection = path.join(tmp, "approved");
  await skill(collection, "local-skill");
  const list = await manage("skills");
  await assert.rejects(
    manage("skill-root-add", { revision: list.revision, path: collection }),
    /Choose a trusted/,
  );
  await manage("skill-root-add", { revision: list.revision }, { pickedRoot: collection });
  let data = await manage("skills");
  assert.equal(data.skills.length, 1);
  assert.equal(data.roots[0].path, collection);
  assert.equal((await skillOperation(root, "skills_list", {}, { home, folder })).total, 1);
  await manage("skill-root-remove", { revision: data.revision, id: data.roots[0].id });
  assert.equal((await manage("skills")).skills.length, 0);
  assert.ok(await fs.stat(path.join(collection, "local-skill", "SKILL.md")));
});
test("MCP enable/disable and validated local config writes update the real registry", async (t) => {
  const { folder, manage } = await fixture(t);
  let data = await manage("mcp");
  assert.equal(data.servers.length, 4);
  const { name, ...server } = data.servers.find((s) => s.name === "firecrawl");
  await manage("mcp-save", {
    revision: data.revision,
    name,
    previousName: name,
    server: { ...server, enabled: false },
  });
  assert.ok(!(await externalServers(folder)).servers.some((s) => s.name === "firecrawl"));
  await assert.rejects(
    normalizeExternalRequest(folder, { server: "firecrawl", operation: "discover" }),
  );
  data = await manage("mcp");
  assert.equal(data.servers.find((s) => s.name === "firecrawl").enabled, false);
  await assert.rejects(
    manage("mcp-save", {
      revision: data.revision,
      name: "unsafe",
      server: { transport: "http", url: "http://evil.example/mcp", allowTools: ["read"] },
    }),
    /HTTPS/,
  );
  assert.equal((await manage("mcp")).revision, data.revision);
  await manage("mcp-save", {
    revision: data.revision,
    name: "fixture",
    server: {
      transport: "http",
      url: "https://example.com/mcp",
      allowTools: ["read"],
      enabled: true,
    },
  });
  data = await manage("mcp");
  assert.equal(data.servers.length, 5);
  await manage("mcp-remove", { revision: data.revision, name: "fixture" });
  data = await manage("mcp");
  await manage("mcp-reset", { revision: data.revision });
  assert.equal((await externalServers(folder)).servers.length, 4);
});
test("hook edits validate, rotate approvals, and actually block the controller", async (t) => {
  const { h, root, folder, manage } = await fixture(t);
  await h.configure({ root, provider: "mcp-driven" });
  const before = await h.store.config();
  const current = await manage("hooks");
  await assert.rejects(
    manage("hooks-save", {
      revision: current.revision,
      enableCommands: false,
      hooks: [
        {
          id: "bad",
          event: "SessionStart",
          effect: "command",
          command: { program: "node", args: [], cwd: ".", timeoutMs: 1000 },
        },
      ],
    }),
  );
  assert.equal((await h.store.config()).profile, before.profile);
  await manage("hooks-save", {
    revision: current.revision,
    enableCommands: false,
    hooks: [{ id: "deny", event: "PreToolUse", effect: "deny", match: { tool: "context_search" } }],
  });
  assert.notEqual((await h.store.config()).profile, before.profile);
  assert.equal((await loadHooks(folder, root))[0].effect, "deny");
  await h.setRemote("a");
  const j = await h.store.remote("a", "request-agent", {
    operation: "context_search",
    argumentsJson: '{"query":"hello"}',
    goal: "Blocked fixture",
  });
  const p = await h.previewAgent(j.id);
  const r = await h.step(j.id, "run_agent", p.hash);
  assert.equal(r.phase, "blocked");
  assert.ok(
    (await manage("audit", { owner: "a" })).events.some((e) => e.hookId === "deny" && !e.passed),
  );
});
test("local owner can inspect past scoped tasks and restore reviewed checkpoints after revoke", async (t) => {
  const { h, root, manage } = await fixture(t);
  await h.configure({ root, provider: "mcp-driven" });
  await h.setRemote("a");
  await fs.writeFile(path.join(root, "a.json"), '{"v":1}');
  const task = await agent(h, "task_create", {
    title: "Fixture",
    goal: "Local review",
    steps: ["Inspect"],
  });
  const cp = await agent(h, "checkpoint_create", { files: ["a.json"], label: "Before" });
  assert.equal((await manage("tasks", { owner: "a" })).tasks[0].id, task.id);
  await assert.rejects(manage("tasks", { owner: "other" }));
  await h.setRemote(null);
  assert.equal(
    (await manage("task-detail", { owner: "a", id: task.id })).task.goal,
    "Local review",
  );
  const updated = await manage("task-update", {
    owner: "a",
    id: task.id,
    expectedRevision: task.revision,
    status: "paused",
  });
  assert.equal(updated.status, "paused");
  await fs.writeFile(path.join(root, "a.json"), '{"v":2}');
  const preview = await manage("checkpoint-preview", { owner: "a", id: cp.id });
  assert.equal(preview.files[0].currentSha256, hash('{"v":2}'));
  const restored = await manage("checkpoint-restore", {
    owner: "a",
    id: cp.id,
    expectedHashes: { "a.json": preview.files[0].currentSha256 },
  });
  assert.equal(restored.ok, true);
  assert.equal(await fs.readFile(path.join(root, "a.json"), "utf8"), '{"v":1}');
  assert.equal((await manage("checkpoints", { owner: "a" })).checkpoints.length, 2);
});
