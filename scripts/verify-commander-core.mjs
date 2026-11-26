import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const temp=await fs.mkdtemp(path.join(os.tmpdir(),"commander-verify-"));
const out=path.join(temp,"commander");
const existing=path.join(root,"integrations/harness/commander");
try{
  execFileSync(process.execPath,[
    path.join(root,"third_party/desktop-commander/t3-commander/build.mjs"),
    path.join(root,"integrations/harness/node_modules/typescript/lib/typescript.js"),
    path.join(root,"integrations/desktop-commander/node_modules/fastest-levenshtein"),
    out
  ],{cwd:root,stdio:"inherit"});
  const names=(await fs.readdir(out)).sort();
  assert.deepEqual(names,(await fs.readdir(existing)).sort());
  for(const name of names)assert.deepEqual(await fs.readFile(path.join(out,name)),await fs.readFile(path.join(existing,name)),name);
  console.log("COMMANDER_SOURCE_REPRODUCIBLE");
}finally{await fs.rm(temp,{recursive:true,force:true});}
