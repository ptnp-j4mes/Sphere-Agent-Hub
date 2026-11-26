import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createStore,existingFile,sha,MAX_FILE } from "./store.mjs";
import { PROVIDERS,generate } from "./models.mjs";
import { MCP_MODE,MCP_MODEL,planHash } from "./mcp-driven.mjs";
import {commitReviewedText} from "./commander/engine.mjs";
const exec=promisify(execFile);
const RUNNING=new Set(["planning","generating","validating","applying"]);
const TERMINAL=new Set(["completed","failed","rejected","blocked"]);
export function validConfig(input){
  if(input.provider!==MCP_MODE&&(!PROVIDERS.includes(input.provider)||typeof input.model!=="string"||!input.model.trim()||input.model.length>160||/[\r\n\0]/.test(input.model)))throw Error("Select a provider and exact model ID");
  if(!path.isAbsolute(input.root)||input.root==="/"||input.root===os.homedir())throw Error("Choose a dedicated workspace directory");
  return input;
}
export async function qualityGate(file,content){
  if(typeof content!=="string"||content.includes("\0")||Buffer.byteLength(content)>MAX_FILE)return {name:"bounded UTF-8",passed:false};
  const ext=path.extname(file).toLowerCase();
  if(ext===".json"){
    try{JSON.parse(content);return {name:"JSON parse",passed:true};}catch{return {name:"JSON parse",passed:false};}
  }
  if([".md",".txt"].includes(ext))return {name:"bounded UTF-8 text",passed:true};
  if([".ts",".tsx",".mts",".cts",".jsx"].includes(ext)){
    try{
      const require=createRequire(import.meta.url);
      let ts;try{ts=require("./vendor/typescript.cjs");}catch(e){if(e.code!=="MODULE_NOT_FOUND")throw e;ts=require("typescript");}
      const parsed=ts.createSourceFile(path.basename(file),content,ts.ScriptTarget.Latest,true);
      return {name:"TypeScript syntax parse",passed:parsed.parseDiagnostics.length===0};
    }catch{return {name:"TypeScript syntax parse unavailable",passed:false};}
  }
  if(![".js",".mjs",".cjs"].includes(ext))return {name:"No supported syntax gate for "+ext,passed:false};
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"t3-harness-gate-"));
  try{
    const target=path.join(dir,ext===".js"?"candidate.mjs":"candidate"+ext);
    await fs.writeFile(target,content,{mode:0o600});
    // Node syntax checking does not execute the candidate file. In packaged
    // Electron, use the application's own Node runtime, not a separate CLI.
    await exec(process.execPath,["--check",target],{timeout:10000,maxBuffer:16384,env:{PATH:"/usr/bin:/bin",HOME:dir,ELECTRON_RUN_AS_NODE:"1"}});
    return {name:"Node syntax check",passed:true};
  }catch{return {name:"Node syntax check",passed:false};}
  finally{await fs.rm(dir,{recursive:true,force:true});}
}
export async function createHarness({folder,runtimeDir,model=generate,unseal=()=>"",seal=()=>{throw Error("No secure key storage");},gate=qualityGate}){
  const store=await createStore(folder);
  let active=null;
  async function configure(input){
    if(active)throw Error("Finish the running stage first");
    validConfig(input);
    const root=await fs.realpath(input.root);
    validConfig({...input,root});
    if(!(await fs.stat(root)).isDirectory())throw Error("Workspace is not a directory");
    const old=await store.config();
    const provider=input.provider,model=provider===MCP_MODE?MCP_MODEL:input.model.trim();
    const sealedKey=["openrouter","claude-sdk"].includes(provider)?
      (input.key?seal(input.key):(old?.provider===provider?old.sealedKey:null)):null;
    if(["openrouter","claude-sdk"].includes(provider)&&!sealedKey)throw Error("Enter an API key");
    const unchanged=old?.root===root&&old?.provider===provider&&old?.model===model&&!input.key;
    await store.saveConfig({root,provider,model,sealedKey,profile:unchanged?old.profile:randomUUID(),
      remoteSession:unchanged?old.remoteSession??null:null});
  }
  async function setRemote(session){
    if(active)throw Error("Finish the running stage first");
    const c=await store.config();if(!c)throw Error("Configure harness first");
    await store.saveConfig({...c,remoteSession:session??null});
  }
  async function guard(job){
    const c=await store.config();
    if(!c||c.profile!==job.profile||c.root!==job.root||(job.owner&&c.remoteSession!==job.owner))throw Error("Workspace, model profile or remote grant changed; create a new task");
    return c;
  }
  async function step(id,action){
    if(active)throw Error("One stage at a time");
    const abort=new AbortController();active={id,abort};
    try{return await store.lock(id,async()=>{
      let job=await store.get(id);
      if(TERMINAL.has(job.phase)||RUNNING.has(job.phase))throw Error("Task cannot advance in its current state");
      const expected={plan:"queued",release:"awaiting_snapshot_approval",generate:"awaiting_plan",validate:"awaiting_review",apply:"awaiting_apply",reject:job.phase};
      if(!Object.hasOwn(expected,action)||expected[action]!==job.phase)throw Error("Invalid workflow transition");
      if(action==="reject")return store.update(job,"rejected");
      const c=await guard(job);
      const current=await existingFile(job.root,job.file);
      if(job.originalHash&&current.hash!==job.originalHash)return store.update(job,"blocked",{error:"Source changed after planning; create a new task"});
      const mcp=c.provider===MCP_MODE&&job.mode===MCP_MODE;
      // MCP mode never decrypts a model credential, imports an SDK, or calls
      // the model function. The only brain is the external MCP client.
      if(mcp){
        if(action==="plan")return store.update(job,"awaiting_snapshot_approval",{originalHash:current.hash,originalText:current.text,originalMode:current.mode});
        if(action==="release")return store.update(job,"awaiting_remote_plan",{snapshotApprovedHash:current.hash});
        if(action==="generate"){
          const h=planHash(job.plan);
          if(h!==job.planHash||job.snapshotApprovedHash!==current.hash)throw Error("Plan or approved snapshot changed");
          return store.update(job,"awaiting_remote_artifact",{approvedPlanHash:h});
        }
      }
      if(action==="release")throw Error("MCP-driven mode required");
      const input={config:c,key:mcp?"":c.sealedKey?unseal(c.sealedKey):"",runtimeDir,job,snapshot:current.text,signal:abort.signal};
      try{
        if(action==="plan"){
          job=await store.update(job,"planning",{originalHash:current.hash,originalText:current.text,originalMode:current.mode});
          const plan=await model({...input,stage:"plan"});
          if(abort.signal.aborted)throw Error("Cancelled");
          return store.update(job,"awaiting_plan",{plan});
        }
        if(action==="generate"){
          job=await store.update(job,"generating");
          const output=await model({...input,stage:job.kind==="analyze"?"analyze":"edit"});
          if(abort.signal.aborted)throw Error("Cancelled");
          if(job.kind==="analyze")return store.update(job,"completed",{summary:output.summary});
          if(output.content===current.text)return store.update(job,"blocked",{error:"Model proposed no change"});
          return store.update(job,"awaiting_review",{summary:output.summary,proposed:output.content,proposedHash:sha(output.content)});
        }
        if(action==="validate"){
          job=await store.update(job,"validating");
          const evidence=await gate(job.file,job.proposed);
          return store.update(job,evidence.passed?"awaiting_apply":"blocked",{gate:evidence});
        }
        if(action==="apply"){
          if(!job.gate?.passed||sha(job.proposed)!==job.proposedHash)throw Error("Validation evidence is missing or stale");
          // Only a local, explicit confirmation can reach this transition.
          // Keep the original in the private journal; never retry an
          // interrupted applying state or overwrite a changed source file.
          job=await store.update(job,"applying");
          const fresh=await existingFile(job.root,job.file);
          if(fresh.hash!==job.originalHash)return store.update(job,"blocked",{error:"Source changed before apply"});
          await commitReviewedText(fresh.file,job.proposed,{mode:fresh.mode,beforeCommit:async()=>{
            await guard(job);
            if((await existingFile(job.root,job.file)).hash!==job.originalHash)throw Error("Concurrent source change");
          }});
          if((await existingFile(job.root,job.file)).hash!==job.proposedHash)throw Error("Applied hash mismatch");
          return store.update(job,"completed",{appliedHash:job.proposedHash});
        }
        throw Error("Unsupported stage");
      }catch{return store.update(job,"failed",{error:action==="apply"?"Apply interrupted or failed; inspect the file and journal before retrying.":"Stage failed or was cancelled. Check model configuration, limits and the selected file."});}
    });}finally{active=null;}
  }
  return {store,configure,setRemote,step,create:async input=>{
    const c=await store.config();
    return store.create(input,c?.provider===MCP_MODE?c.remoteSession??null:null);
  },
    cancel:()=>active?.abort.abort(),status:async()=>({active:active?.id??null,
      config:await store.config().then(c=>c?{root:c.root,provider:c.provider,model:c.model,hasKey:!!c.sealedKey,remoteSession:c.remoteSession}:null),
      jobs:(await store.list()).map(j=>({id:j.id,goal:j.goal,file:j.file,kind:j.kind,phase:j.phase,owner:j.owner,updatedAt:j.updatedAt}))}),
    share:async id=>{if(active)throw Error("A stage is running");return store.lock(id,async()=>{
      const j=await store.get(id);await guard(j);
      if(!j.owner||j.phase!=="completed"||typeof j.summary!=="string")throw Error("No completed remote result to share");
      return store.update(j,j.phase,{sharedSummary:j.summary});
    });},
    close:async()=>{active?.abort.abort();while(active)await new Promise(r=>setTimeout(r,50));}};
}
