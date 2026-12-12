// Local host administrator only: never expose this program as a remote tool.
import { createInterface } from "node:readline/promises";
import {
  mkdir,
  writeFile,
  readFile,
  realpath,
  lstat,
  rename,
  unlink,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { listActions, inspectAction, reviewAction } from "./actions.mjs";

const file =
  process.env.T3_AGENT_HUB_DC_CONFIG ??
  path.join(os.homedir(), ".t3-agent-hub", "agent-hub", "config.json");
const parent = path.dirname(file);
const [command, id] = process.argv.slice(2);
async function load() {
  const stat = await lstat(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.size > 16 * 1024 ||
    stat.mode & 0o077
  )
    throw new Error("Invalid private grant");
  return JSON.parse(await readFile(file, "utf8"));
}
async function save(config) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
async function confirm(prompt) {
  if (!process.stdin.isTTY) throw new Error("Interactive local approval required");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await terminal.question(prompt);
  } finally {
    terminal.close();
  }
}
if (command === "init") {
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if ((await realpath(parent)) !== parent || (await lstat(parent)).mode & 0o077)
    throw new Error("Grant directory must be canonical and private");
  const archive = path.join(path.dirname(fileURLToPath(import.meta.url)), "runtime.tar.gz");
  if (
    await lstat(archive)
      .then((info) => info.isFile())
      .catch((error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      })
  ) {
    const runtime = path.join(parent, "runtime-export-v3");
    const exists = await lstat(runtime)
      .then((info) => {
        if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077)
          throw new Error("Unsafe runtime");
        return true;
      })
      .catch((error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
    if (!exists) {
      const staging = await mkdtemp(path.join(parent, ".runtime-"));
      try {
        execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", staging], { stdio: "ignore" });
        await writeFile(path.join(staging, ".initialized"), "agent-hub-runtime-v1", {
          flag: "wx",
          mode: 0o600,
        });
        await rename(staging, runtime);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
  }
  const root = path.join(parent, "export"),
    state = path.join(parent, "actions");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(state, { recursive: true, mode: 0o700 });
  const create = (target, content) =>
    writeFile(target, content, { flag: "wx", mode: 0o600 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  await create(path.join(root, ".t3-agent-hub-export"), "t3-agent-hub-export-v1");
  await create(
    path.join(root, "welcome.txt"),
    "Sphere Agent Hub export folder. Place only explicitly shareable files here.\n",
  );
  await create(
    path.join(state, "recipes.json"),
    JSON.stringify(
      { architecture: { label: "Host CPU architecture", command: "/usr/bin/uname", args: ["-m"] } },
      null,
      2,
    ),
  );
  await create(file, JSON.stringify({ enabled: false, sessionId: "", root, state }, null, 2));
  console.log("Initialized (disabled by default): " + file);
} else if (command === "grant" && id && id.length <= 256 && /^[A-Za-z0-9_.:-]+$/.test(id)) {
  const config = await load();
  console.log(
    JSON.stringify({ sessionId: id, exportFolder: config.root, state: config.state }, null, 2),
  );
  if (
    (await confirm("Verify this is your approved SAH OAuth client. Type grant to enable: ")) ===
    "grant"
  ) {
    await save({ ...config, enabled: true, sessionId: id });
    console.log("Granted. Changes take effect on the next MCP request.");
  }
} else if (command === "revoke") {
  await save({ ...(await load()), enabled: false, sessionId: "" });
  console.log(
    "Revoked direct export access. Revoke the OAuth session in SAH to stop other SAH tools.",
  );
} else {
  const config = await load();
  if (command === "status") console.log(JSON.stringify(config, null, 2));
  else {
    if (!config.enabled || !config.sessionId) throw new Error("Grant disabled");
    const { root, state, sessionId } = config;
    if (command === "list")
      console.log(JSON.stringify(await listActions(root, state, sessionId), null, 2));
    else if (command === "review" && id) {
      const review = await inspectAction(root, state, sessionId, id);
      console.log(JSON.stringify(review, null, 2));
      const decision = await confirm("Type approve or reject (anything else leaves pending): ");
      if (decision === "approve" || decision === "reject") {
        const current = await load();
        if (
          !current.enabled ||
          current.sessionId !== sessionId ||
          current.root !== root ||
          current.state !== state
        )
          throw new Error("Grant changed");
        console.log(
          JSON.stringify(await reviewAction(root, state, sessionId, id, decision, review), null, 2),
        );
      }
    } else
      throw new Error(
        "Usage: admin.mjs init | grant <oauth-session-id> | revoke | status | list | review <action-id>",
      );
  }
}
