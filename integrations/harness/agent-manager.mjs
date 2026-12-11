/** Local desktop management only. No remote MCP handler imports this module. */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { atomicJSON, existingFile, grantViews, accessMode } from "./store.mjs";
import {
  readPrivateJson,
  taskOperation,
  checkpointOperation,
  hookHistory,
  listWorktrees,
} from "./agent-state.mjs";
import {
  canonicalDirectory,
  collectContext,
  searchCode,
  codeIntelligence,
  hash,
} from "./agent-context.mjs";
import {
  localSkills,
  skillOperation,
  readSkillConfig,
  validateSkillConfig,
} from "./agent-skills.mjs";
import {
  readExternalConfig,
  defaultExternalConfig,
  validateExternalConfig,
} from "./external-mcp.mjs";
import { validateHookConfig } from "./agent-hooks.mjs";
import { readAutonomyConfig, validateAutonomyConfig } from "./agent-autonomy.mjs";
import { BUILTIN_PLUGINS, readPlugins, validatePlugins } from "./agent-plugins.mjs";
import { normalize } from "./agent-runtime.mjs";
import { observeRuntime } from "./runtime-observability.mjs";
const WRITES = new Set([
  "autonomy-save",
  "plugins-save",
  "skill-toggle",
  "skill-root-add",
  "skill-root-remove",
  "hooks-save",
  "mcp-save",
  "mcp-remove",
  "mcp-reset",
  "mcp-probe",
  "task-update",
  "checkpoint-create",
  "checkpoint-restore",
]);
const FILES = { skills: "agent-skills.json", hooks: "agent-hooks.json", mcp: "external-mcp.json" };
const asObject = (x) => x && typeof x === "object" && !Array.isArray(x);
const revision = (x) => hash(JSON.stringify(x));
function requireRevision(input, current) {
  if (input.revision !== revision(current))
    throw Error("Configuration changed. Refresh before editing.");
}
export function isManagerWrite(operation) {
  return WRITES.has(operation);
}
export async function managerAction(controller, operation, input = {}, options = {}) {
  if (!asObject(input)) throw Error("Invalid management request");
  const folder = controller.store.folder,
    home = options.home ?? os.homedir();
  const scope = async (cfg, requested) => {
    if (!cfg?.root) throw Error("Choose and save a workspace first");
    const owners = new Set(
      [
        ...grantViews(cfg).map((g) => g.remoteSession),
        ...(await controller.store.list()).filter((j) => j.root === cfg.root).map((j) => j.owner),
      ].filter(Boolean),
    );
    const owner = requested ?? cfg.remoteSession ?? [...owners][0];
    if (!owner || !owners.has(owner)) throw Error("No matching local OAuth session history");
    return { root: cfg.root, owner };
  };
  return controller.manageLocal(
    async (cfg, commit) => {
      const root = cfg?.root ?? null;
      const skillOptions = { home, folder };
      if (operation === "observability") return observeRuntime(controller, cfg, options);
      if (operation === "autonomy" || operation === "autonomy-save") {
        const current = await readAutonomyConfig(folder, root);
        if (operation === "autonomy") return { config: current, revision: revision(current) };
        requireRevision(input, current);
        if (!root) throw Error("Choose a workspace before configuring autonomy");
        const next = validateAutonomyConfig({ ...input.config, workspace: root });
        await commit(() => atomicJSON(path.join(folder, "agent-autonomy.json"), next));
        return { saved: true };
      }
      if (operation === "plugins" || operation === "plugins-save") {
        const current = await readPlugins(folder, normalize, root);
        if (operation === "plugins")
          return { builtins: BUILTIN_PLUGINS, plugins: current, revision: revision(current) };
        requireRevision(input, current);
        if (!root) throw Error("Choose a workspace before configuring plugins");
        const plugins = validatePlugins({ version: 1, plugins: input.plugins }, normalize);
        const next = { version: 1, workspace: root, plugins };
        if (Buffer.byteLength(JSON.stringify(next)) > 64 * 1024)
          throw Error("Plugin registry too large");
        await commit(() => atomicJSON(path.join(folder, "agent-plugins.json"), next));
        return { saved: true };
      }

      if (operation === "diagnostics" || operation === "mcp-probe") {
        const config = await readExternalConfig(folder);
        const stored = (await readPrivateJson(folder, "mcp-diagnostics.json")) ?? {};
        if (operation === "mcp-probe") {
          requireRevision(input, config);
          if (
            typeof input.name !== "string" ||
            !Object.hasOwn(config.servers, input.name) ||
            !config.servers[input.name].enabled
          )
            throw Error("Enable the selected MCP server first");
          const server = config.servers[input.name];
          const result = await controller.probeExternal(input.name, cfg);
          const current = await readExternalConfig(folder);
          requireRevision(input, current);
          // Persist only bounded health evidence, never arguments, bodies,
          // credentials, paths, or provider errors. Drop removed entries.
          const next = Object.fromEntries(
            Object.entries(stored).filter(([k]) => Object.hasOwn(current.servers, k)),
          );
          Object.defineProperty(next, input.name, {
            value: { ...result, at: new Date().toISOString(), revision: revision(server) },
            enumerable: true,
          });
          await atomicJSON(path.join(folder, "mcp-diagnostics.json"), next);
          return { result };
        }
        const safe = async (fn, fallback) => {
          try {
            return fn ? ((await fn()) ?? fallback) : fallback;
          } catch {
            return fallback;
          }
        };
        const [backend, relay, clients, state] = await Promise.all([
          safe(options.localHealth, { available: false, checks: [] }),
          safe(options.relayStatus, { phase: "unavailable", paired: false }),
          safe(options.clients, null),
          controller.status(),
        ]);
        const counts = { queued: 0, running: 0, terminal: 0, waiting: 0 };
        for (const j of state.jobs) {
          if (j.phase === "queued") counts.queued++;
          else if (
            [
              "planning",
              "generating",
              "validating",
              "applying",
              "running_command",
              "running_dc",
              "running_external",
              "running_agent",
            ].includes(j.phase)
          )
            counts.running++;
          else if (["completed", "failed", "blocked", "rejected", "cancelled"].includes(j.phase))
            counts.terminal++;
          else counts.waiting++;
        }
        return {
          at: new Date().toISOString(),
          backend,
          relay,
          oauth: {
            available: Array.isArray(clients),
            count: Array.isArray(clients) ? clients.length : null,
            grantActive: !!cfg?.remoteSession,
            grantLive:
              Array.isArray(clients) && cfg?.remoteSession
                ? grantViews(cfg).every((g) =>
                    clients.some(
                      (c) =>
                        c.id === g.remoteSession &&
                        (accessMode(g) !== "full-access" || c.fullAccess === true),
                    ),
                  )
                : null,
          },
          workspaceConfigured: !!root,
          provider: cfg?.provider ?? null,
          counts,
          revision: revision(config),
          servers: Object.entries(config.servers).map(([name, server]) => {
            const evidence = Object.hasOwn(stored, name) ? stored[name] : null;
            const valid =
              evidence?.revision === revision(server) &&
              ["reachable", "no-allowed-tools", "unavailable", "credential-missing"].includes(
                evidence.state,
              );
            return {
              name,
              transport: server.transport,
              enabled: server.enabled,
              credentialMissing: !!server.bearerEnv && !process.env[server.bearerEnv],
              allowedTools: server.allowTools.length,
              probe: valid
                ? {
                    state: evidence.state,
                    tools: evidence.tools,
                    durationMs: evidence.durationMs,
                    at: evidence.at,
                  }
                : null,
            };
          }),
        };
      }
      if (operation === "overview") {
        const state = await controller.status();
        const owners = [
          ...new Set(
            [
              ...grantViews(cfg).map((g) => g.remoteSession),
              ...(await controller.store.list()).filter((j) => j.root === root).map((j) => j.owner),
            ].filter(Boolean),
          ),
        ];
        return {
          root,
          provider: cfg?.provider ?? null,
          grantActive: !!cfg?.remoteSession,
          active: !!state.active,
          owners,
          currentOwner: cfg?.remoteSession ?? owners[0] ?? null,
          counts: {
            jobs: state.jobs.length,
            skills: (await localSkills(root, skillOptions)).length,
            servers: Object.keys((await readExternalConfig(folder)).servers).length,
          },
        };
      }
      if (operation === "skills") {
        const config = await readSkillConfig(folder, root, home);
        return {
          skills: await localSkills(root, skillOptions),
          roots: config.extraRoots,
          revision: revision(config),
        };
      }
      if (operation === "skill-preview") {
        return skillOperation(
          root,
          "skills_load",
          { id: input.id, sha256: input.sha256 },
          { ...skillOptions, includeDisabled: true, localPreview: true },
        );
      }
      if (operation.startsWith("skill-")) {
        const config = await readSkillConfig(folder, root, home);
        requireRevision(input, config);
        if (operation === "skill-toggle") {
          const s = (await localSkills(root, skillOptions)).find(
            (s) => s.id === input.id && s.preferenceKey === input.preferenceKey,
          );
          if (!s || typeof input.enabled !== "boolean") throw Error("Skill not found");
          config.disabled = config.disabled.filter((k) => k !== s.preferenceKey);
          if (!input.enabled) config.disabled.push(s.preferenceKey);
        } else if (operation === "skill-root-add") {
          // pickedRoot is supplied by the Electron main process's native dialog,
          // never by an arbitrary path typed by an MCP client or renderer.
          const picked = options.pickedRoot;
          if (typeof picked !== "string") throw Error("Choose a trusted skill directory");
          const dir = await fs.realpath(picked);
          await canonicalDirectory(dir);
          if (dir === home || dir === root || dir === path.parse(dir).root)
            throw Error("Select a specific skill collection, not the workspace or home");
          let found = false,
            visited = 0;
          for await (const e of await fs.opendir(dir)) {
            if (++visited > 300) break;
            if (!e.isDirectory()) continue;
            try {
              if ((await fs.lstat(path.join(dir, e.name, "SKILL.md"))).isFile()) {
                found = true;
                break;
              }
            } catch {}
          }
          if (!found) throw Error("Choose a directory containing skill folders with SKILL.md");
          config.extraRoots.push({ id: "local-" + randomUUID().slice(0, 12), path: dir });
        } else if (operation === "skill-root-remove") {
          if (!config.extraRoots.some((r) => r.id === input.id))
            throw Error("Skill root not found");
          config.extraRoots = config.extraRoots.filter((r) => r.id !== input.id);
        } else throw Error("Unknown skill operation");
        const normalized = validateSkillConfig(config, root, home);
        if (Buffer.byteLength(JSON.stringify(normalized)) > 64 * 1024)
          throw Error("Skill registry too large");
        await commit(() => atomicJSON(path.join(folder, FILES.skills), normalized));
        return { saved: true };
      }
      if (operation === "hooks" || operation === "hooks-save") {
        const raw = await readPrivateJson(folder, FILES.hooks);
        const current = raw
          ? validateHookConfig(raw)
          : { workspace: root, enableCommands: false, hooks: [] };
        if (operation === "hooks")
          return {
            config: current,
            revision: revision(current),
            matchesWorkspace: !!root && current.workspace === root,
          };
        if (!root) throw Error("Choose a workspace before configuring hooks");
        requireRevision(input, current);
        if (raw && current.workspace !== root)
          throw Error(
            "Existing hooks belong to another workspace. Select that workspace before editing.",
          );
        if (!Array.isArray(input.hooks) || typeof input.enableCommands !== "boolean")
          throw Error("Invalid hooks");
        const normalized = validateHookConfig({
          workspace: root,
          enableCommands: input.enableCommands,
          hooks: input.hooks,
        });
        if (Buffer.byteLength(JSON.stringify(normalized)) > 64 * 1024)
          throw Error("Hook registry too large");
        await commit(() => atomicJSON(path.join(folder, FILES.hooks), normalized));
        return { saved: true };
      }
      if (
        operation === "mcp" ||
        operation === "mcp-save" ||
        operation === "mcp-remove" ||
        operation === "mcp-reset"
      ) {
        const current = await readExternalConfig(folder);
        if (operation === "mcp")
          return {
            servers: Object.entries(current.servers).map(([name, server]) => ({ name, ...server })),
            revision: revision(current),
          };
        requireRevision(input, current);
        let next = current;
        if (operation === "mcp-reset") next = defaultExternalConfig();
        else if (operation === "mcp-remove") {
          if (typeof input.name !== "string" || !Object.hasOwn(current.servers, input.name))
            throw Error("Unknown MCP server");
          delete current.servers[input.name];
        } else {
          if (typeof input.name !== "string" || !asObject(input.server))
            throw Error("Invalid MCP server");
          if (input.previousName !== undefined && input.previousName !== input.name)
            throw Error("Server names cannot be renamed; add a new entry instead");
          if (input.previousName === undefined && Object.hasOwn(current.servers, input.name))
            throw Error("Server already exists; select Edit instead");
          // Use own data property, not prototype setter semantics.
          Object.defineProperty(current.servers, input.name, {
            value: input.server,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        const normalized = validateExternalConfig(next);
        await commit(() => atomicJSON(path.join(folder, FILES.mcp), normalized));
        return { saved: true };
      }
      if (operation === "context") {
        if (!root) throw Error("Choose a workspace before collecting context");
        if (input.mode === "search")
          return searchCode(root, { query: input.query, path: input.path ?? "." });
        if (input.mode === "code")
          return codeIntelligence(root, {
            file: input.file,
            kind: input.kind,
            line: input.line,
            column: input.column,
          });
        return collectContext(root, { path: input.path ?? "." });
      }
      if (
        [
          "tasks",
          "task-detail",
          "task-update",
          "checkpoints",
          "checkpoint-preview",
          "checkpoint-create",
          "checkpoint-restore",
          "worktrees",
          "audit",
        ].includes(operation)
      ) {
        const job = await scope(cfg, input.owner);
        if (operation === "tasks") return taskOperation(folder, job, "task_list", {});
        if (operation === "task-detail")
          return taskOperation(folder, job, "task_handoff", { id: input.id });
        if (operation === "task-update") {
          if (!["paused", "cancelled"].includes(input.status))
            throw Error("Local task status must be paused or cancelled");
          return commit(() =>
            taskOperation(folder, job, "task_update", {
              id: input.id,
              expectedRevision: input.expectedRevision,
              status: input.status,
            }),
          );
        }
        const services = {
          readFile: existingFile,
          guard: async () => {
            if ((await fs.realpath(job.root)) !== job.root) throw Error("Workspace changed");
          },
        };
        if (operation === "checkpoints")
          return checkpointOperation(folder, job, "checkpoint_list", {}, services);
        if (operation === "checkpoint-create")
          return commit(() =>
            checkpointOperation(
              folder,
              job,
              "checkpoint_create",
              { files: input.files, label: input.label },
              services,
            ),
          );
        if (operation === "checkpoint-preview") {
          const { checkpoints } = await checkpointOperation(
            folder,
            job,
            "checkpoint_list",
            {},
            services,
          );
          const c = checkpoints.find((c) => c.id === input.id);
          if (!c) throw Error("Checkpoint unavailable");
          const files = [];
          for (const f of c.files) {
            const current = await existingFile(job.root, f.file);
            files.push({ ...f, currentSha256: current.hash, currentMode: current.mode });
          }
          return { id: c.id, label: c.label, files };
        }
        if (operation === "checkpoint-restore")
          return commit(() =>
            checkpointOperation(
              folder,
              job,
              "checkpoint_restore",
              { id: input.id, expectedHashes: input.expectedHashes },
              services,
            ),
          );
        if (operation === "worktrees") return listWorktrees(folder, job);
        return { events: await hookHistory(folder, job) };
      }
      throw Error("Unknown management operation");
    },
    { write: WRITES.has(operation) },
  );
}
