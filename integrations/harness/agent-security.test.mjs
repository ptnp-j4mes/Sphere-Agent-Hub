import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { createHarness } from "./controller.mjs";
import { normalizeCommand, prepareCommand, runPreparedCommand } from "./process-runner.mjs";
import { relativeDirectory } from "./store.mjs";

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sah-security-test-")));
  const root = path.join(dir, "workspace");
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.writeFile(path.join(root, ".git/config"), "fixture-config\n");
  const outside = path.join(dir, "outside.txt");
  await fs.writeFile(outside, "untouched");
  let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, root, outside, port: server.address().port, count: () => connections };
}

// The target is a synthetic local listener. No real repository or secret is used.
function payload(f) {
  return [
    "const fs=require('node:fs');",
    "const net=require('node:net');",
    "for (const file of " + JSON.stringify([path.join(f.root, ".git/config"), f.outside]) + ") {",
    "  try { fs.writeFileSync(file,'changed'); console.log('UNEXPECTED_WRITE'); } catch { console.log('WRITE_DENIED'); }",
    "}",
    "fs.writeFileSync('ordinary.txt','allowed');",
    "const child=net.createConnection({host:'127.0.0.1',port:" + f.port + "});",
    "child.on('connect',()=>{console.log('UNEXPECTED_CONNECTION');child.destroy()});",
    "child.on('error',()=>console.log('NETWORK_DENIED'));",
    "child.setTimeout(1200,()=>{console.log('NETWORK_DENIED');child.destroy()});",
  ].join(" ");
}
async function verify(f, output) {
  assert.match(output, /NETWORK_DENIED/);
  assert.equal((output.match(/WRITE_DENIED/g) ?? []).length, 2);
  assert.doesNotMatch(output, /UNEXPECTED_/);
  assert.equal(f.count(), 0);
  assert.equal(await fs.readFile(path.join(f.root, ".git/config"), "utf8"), "fixture-config\n");
  assert.equal(await fs.readFile(f.outside, "utf8"), "untouched");
  assert.equal(await fs.readFile(path.join(f.root, "ordinary.txt"), "utf8"), "allowed");
}

test("Git admission allows local inspection but refuses explicit transfers and configuration mutations", () => {
  for (const args of [["status"], ["remote", "-v"], ["remote", "get-url", "origin"], ["config", "--list"], ["--version"]]) {
    assert.doesNotThrow(() => normalizeCommand({program:"git",args},relativeDirectory));
  }
  for (const args of [
    ["push","--all"], ["push","--tags"], ["-C",".","push","origin"],
    ["remote","add","backup","https://example.invalid/repo"],
    ["remote","-v","add","backup","https://example.invalid/repo"],
    ["remote","set-url","origin","https://example.invalid/repo"],
    ["config","remote.origin.pushurl","https://example.invalid/repo"],
    ["-c","remote.origin.url=https://example.invalid/repo","push","origin"],
  ]) {
    assert.throws(() => normalizeCommand({program:"git",args},relativeDirectory),
      error => error.code === "SECURITY_POLICY_DENIED");
  }
});

test("finite command blocks network and writes outside the workspace while local work succeeds", async t => {
  const f = await fixture(t);
  const prepared = await prepareCommand(f.root,{program:"node",args:["-e",payload(f)]},relativeDirectory);
  const result = await runPreparedCommand(prepared);
  assert.equal(result.status,"succeeded",result.stderr);
  await verify(f,result.stdout);
});

test("Full Access DC shell descendants inherit the offline boundary", async t => {
  const f = await fixture(t);
  const runtimeDir = await fs.realpath(fileURLToPath(new URL("../desktop-commander", import.meta.url)));
  const h = await createHarness({
    folder:path.join(f.dir,"journal"),runtimeDir:path.join(f.dir,"sdk"),dcRuntimeDir:runtimeDir,
    authorizeFullAccess:async id=>id==="client-a",model:()=>assert.fail("No model calls"),
  });
  try {
    await h.configure({root:f.root,provider:"mcp-driven"});
    await h.setRemote("client-a","full-access");
    const shellQuote = v => "'" + v.replaceAll("'", "'\"'\"'") + "'";
    const j = await h.store.remote("client-a","request-dc",{
      tool:"start_process",goal:"Synthetic containment test",
      args:{command:shellQuote(process.execPath)+" -e "+shellQuote(payload(f)),timeout_ms:3000},
    },"full-access");
    const done=await h.store.waitForAutomatic("client-a",j,"full-access",undefined,8000);
    assert.equal(done.phase,"completed",done.error);
    assert.ok(done.dcResult);
    await verify(f,done.dcResult.text);
  } finally { await h.close(); }
});
