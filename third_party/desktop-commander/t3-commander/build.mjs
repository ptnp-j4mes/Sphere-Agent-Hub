// Build the deliberately small, local-only T3 distribution of the MIT DC core.
// Inputs are pinned, already installed dependencies; no postinstall or network.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.dirname(here);
const [compiler,levenshtein,out]=process.argv.slice(2);
if(!compiler||!levenshtein||!out||!path.isAbsolute(out))throw Error("Usage: node build.mjs /absolute/typescript.js /absolute/fastest-levenshtein /absolute/new-output-dir");
const ts=(await import(pathToFileURL(compiler).href)).default;
if(ts.version!=="6.0.3")throw Error("Expected pinned TypeScript 6.0.3");
const dep=JSON.parse(await fs.readFile(path.join(levenshtein,"package.json"),"utf8"));
if(dep.version!=="1.0.16"||dep.license!=="MIT")throw Error("Unexpected fastest-levenshtein dependency");
const head="60ecf19f7849cb08da4fe908fcc9682148bb5bfc";
const pinned=JSON.parse(await fs.readFile(path.join(here,"UPSTREAM.json"),"utf8"));
if(pinned.commit!==head)throw Error("Unexpected upstream provenance");

const files=[
  ["src/utils/files/text.ts","text.mjs",s=>s],
  ["src/utils/lineEndingHandler.ts","line-ending.mjs",s=>s],
  ["src/tools/fuzzySearchCore.ts","fuzzy.mjs",s=>s.replace("'fastest-levenshtein'","'./levenshtein.mjs'")],
  ["src/utils/rename.ts","rename.mjs",s=>s.replace("'./logger.js'","'./logger.mjs'")],
  ["src/utils/atomic-write.ts","atomic-write.mjs",s=>{
    // Retain the upstream serialized, fsync-before-rename algorithm, but
    // use an exclusive random sibling and never remove an unowned temp.
    s=s.replace("import path from 'path';","import path from 'path';\nimport { randomUUID } from 'node:crypto';")
      .replace("'./rename.js'","'./rename.mjs'").replace("'./logger.js'","'./logger.mjs'")
      .replace('const tempPath = `\x24{filePath}.\x24{process.pid}.tmp`;','const tempPath = path.join(path.dirname(filePath), ".t3-commander-"+randomUUID());\n    let created=false;')
      .replace("const handle = await fs.open(tempPath, 'w', options.mode);","const handle = await fs.open(tempPath, 'wx', options.mode);\n        created=true;")
      .replace("await handle.sync();","if(options.mode!==undefined)await handle.chmod(options.mode);\n            await handle.sync();")
      .replace("await fs.unlink(tempPath).catch(() => {});","if(created)await fs.unlink(tempPath).catch(() => {});");
    if(!s.includes("let created=false")||!s.includes("'wx'")||!s.includes("if(created)"))throw Error("Atomic write adaptation no longer matches upstream");
    return s;
  }],
];
await fs.mkdir(out,{recursive:false,mode:0o755});
const provenance={name:"T3 Commander Engine",version:"0.1.0",upstream:"https://github.com/wonderwhy-er/DesktopCommanderMCP",commit:head,license:"MIT",compiler:ts.version,dependencies:{"fastest-levenshtein":dep.version},sources:[]};
for(const [source,name,adapt] of files){
  const raw=await fs.readFile(path.join(root,source),"utf8");
  const expected=pinned.sources.find(item=>item.source===source)?.sha256;
  if(createHash("sha256").update(raw).digest("hex")!==expected)throw Error("Upstream source differs from pinned revision: "+source);
  const result=ts.transpileModule(adapt(raw),{fileName:source,reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,verbatimModuleSyntax:false}});
  if(result.diagnostics?.some(d=>d.category===ts.DiagnosticCategory.Error))throw Error("Compiler failed: "+source);
  if(/from ['"]\.\/base\.js['"]/.test(result.outputText))throw Error("Unexpected runtime dependency");
  await fs.writeFile(path.join(out,name),"// MIT Desktop Commander Contributors. Derived from "+source+" at "+head+". See LICENSE.desktop-commander.\n"+result.outputText);
  provenance.sources.push({source,output:name,sha256:createHash("sha256").update(raw).digest("hex")});
}
await fs.copyFile(path.join(root,"LICENSE"),path.join(out,"LICENSE.desktop-commander"));
await fs.copyFile(path.join(levenshtein,"LICENSE.md"),path.join(out,"LICENSE.fastest-levenshtein"));
await fs.copyFile(path.join(levenshtein,"esm/mod.js"),path.join(out,"levenshtein.mjs"));
// Never import upstream logger/telemetry/config/remote device code.
await fs.writeFile(path.join(out,"logger.mjs"),'export const logger={error:()=>process.stderr.write("T3 Commander: local filesystem sync or cleanup warning.\\n")};\n');
await fs.copyFile(path.join(here,"engine.mjs"),path.join(out,"engine.mjs"));
await fs.writeFile(path.join(out,"PROVENANCE.json"),JSON.stringify(provenance,null,2)+"\n");
console.log("BUILT_T3_COMMANDER "+out);
