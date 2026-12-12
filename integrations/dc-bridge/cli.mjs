#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { config, credential, status } from "./state.mjs";
import { BridgeClient } from "./client.mjs";
import { login, refreshCredential } from "./oauth.mjs";

const args = process.argv.slice(2);
let dir = path.join(os.homedir(), ".t3-agent-hub", "agent-hub", "dc-bridge");
if (args[0] === "--state-dir") {
  dir = args[1];
  args.splice(0, 2);
}
let conversation = process.env.T3_CONVERSATION_ID;
if (args[0] === "--conversation") {
  conversation = args[1];
  if (!conversation) throw Error("Missing conversation key");
  args.splice(0, 2);
}
const [verb, ...rest] = args;
const print = (value) => console.log(JSON.stringify(value));
async function main() {
  if (!verb || verb === "--help") {
    console.log(
      "SAH DC Bridge: [--state-dir ABSOLUTE_PATH] [--conversation KEY] status | login | tools list | call TOOL JSON",
    );
    return;
  }
  if (verb === "status" && !rest.length) {
    print(await status(dir));
    return;
  }
  if (verb === "login" && !rest.length) {
    await login(dir, {
      onAuthorize: (url) =>
        console.log("Open on this Mac and approve the SAH OAuth client:\n" + url),
    });
    print(await status(dir));
    return;
  }
  if (
    !(verb === "tools" && rest[0] === "list" && rest.length === 1) &&
    !(verb === "call" && rest.length === 2)
  )
    throw Error("Invalid command; see --help");
  const c = await config(dir),
    saved = await refreshCredential(dir, c);
  if (!saved)
    throw Error("DC Bridge is disabled or not signed in; use the local Agent Manager and login");
  const client = new BridgeClient(c.url, saved.token, {
    guard: async () => {
      const live = await credential(dir, c);
      if (!live || live.token !== saved.token) throw Error("Bridge access changed; sign in again");
    },
  });
  try {
    await client.connect();
    const tools = await client.list();
    if (verb === "tools") {
      print({ tools });
      return;
    }
    if (!tools.some((tool) => tool.name === rest[0]))
      throw Error("Tool not available to this OAuth client");
    let input;
    try {
      input = JSON.parse(rest[1]);
    } catch {
      throw Error("Tool arguments must be valid JSON");
    }
    const result = await client.call(rest[0], input, conversation);
    print(result);
    if (result?.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}
main().catch((error) => {
  // Do not dump stacks, HTTP bodies, request headers or OAuth credentials.
  console.error(
    JSON.stringify({
      error:
        error?.message === "fetch failed"
          ? "Local SAH endpoint unavailable"
          : error instanceof SyntaxError
            ? "Invalid SAH response"
            : String(error?.message ?? "Bridge operation failed").slice(0, 200),
    }),
  );
  process.exitCode = 1;
});
