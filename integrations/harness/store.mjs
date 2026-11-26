/** Local, private job journal. Remote callers may request a job, never approve it. */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { MCP_MODE, normalizePlan, planHash, artifactFor, browse } from "./mcp-driven.mjs";
import {readLines,searchSnapshots,suggestMatch} from "./commander/engine.mjs";
export const MAX_FILE=24*1024;
export const MAX_JOBS=100;
const MAX_RECORD=256*1024;
const ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SENSITIVE=/(^|[._-])(secret|secrets|password|passwd|credentials?|tokens?|private[-_]?key|id_rsa|id_ed25519|keychain|auth)([._-]|$)/i;
export const sha=value=>createHash("sha256").update(value).digest("hex");
export function relativeDirectory(value){
  if(value===".")return value;
  if(typeof value!=="string"||!value||value.length>512||/[\\\x00-\x1f\x7f]/.test(value)||path.isAbsolute(value))throw Error("Use one relative path");
  if(value.split("/").some(p=>!p||p.startsWith(".")||SENSITIVE.test(p)||["node_modules","vendor","dist","build"].includes(p)))throw Error("Path is outside the allowed source scope");
  return value;
}
export function relativeFile(value){
  relativeDirectory(value);
  if(!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|css|html|sql|yaml|yml)$/i.test(value))throw Error("Unsupported source file type");
  if(/(?:package-lock|pnpm-lock|bun\.lock|yarn\.lock)/i.test(value))throw Error("Generated lockfile is not supported");
  return value;
}
export async function privateFolder(folder){
  await fs.mkdir(folder,{recursive:true,mode:0o700});
  const stat=await fs.lstat(folder);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)||(process.getuid&&stat.uid!==process.getuid()))throw Error("Unsafe private harness folder");
  return folder;
}
export async function readJSON(file,limit=MAX_RECORD){
  const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=await fd.stat();
    if(!st.isFile()||st.nlink!==1||st.size>limit||(st.mode&0o077)||(process.getuid&&st.uid!==process.getuid()))throw Error("Unsafe harness record");
    return JSON.parse(await fd.readFile("utf8"));
  }finally{await fd.close();}
}
export async function atomicJSON(file,data){
  const payload=JSON.stringify(data);
  if(Buffer.byteLength(payload)>MAX_RECORD)throw Error("Harness record too large");
  const tmp=file+"."+randomUUID()+".tmp";
  try{
    await fs.writeFile(tmp,payload,{flag:"wx",mode:0o600});
    await fs.rename(tmp,file);
  }finally{await fs.unlink(tmp).catch(()=>{});}
}
export async function existingFile(root,relative){
  relative=relativeFile(relative);
  if(!path.isAbsolute(root)||await fs.realpath(root)!==root||!(await fs.lstat(root)).isDirectory())throw Error("Workspace is not canonical");
  const file=path.join(root,relative);
  if(!file.startsWith(root+path.sep)||await fs.realpath(file)!==file)throw Error("Symlink or escaped workspace");
  const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=await fd.stat();
    if(!st.isFile()||st.nlink!==1||st.size>MAX_FILE||(st.mode&0o111))throw Error("File is not a bounded non-executable source file");
    const bytes=await fd.readFile();
    if(bytes.length>MAX_FILE)throw Error("File grew beyond the limit");
    const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    if(text.includes("\0")||!Buffer.from(text).equals(bytes))throw Error("Not an exact UTF-8 text file");
    return {file,text,hash:sha(bytes),mode:st.mode&0o777};
  }finally{await fd.close();}
}
export function publicJob(job){
  return {id:job.id,goal:job.goal,file:job.file,kind:job.kind,phase:job.phase,updatedAt:job.updatedAt,
    ...(job.mode?{mode:job.mode}:{}),...(job.gate?{gate:job.gate}:{}),...(job.sharedSummary?{summary:job.sharedSummary}:{})};
}
export async function createStore(folder){
  if(!path.isAbsolute(folder))throw Error("Absolute state directory required");
  await privateFolder(folder);
  const jobs=await privateFolder(path.join(folder,"jobs"));
  const configFile=path.join(folder,"config.json");
  const jobFile=id=>{if(typeof id!=="string"||!ID.test(id))throw Error("Invalid job ID");return path.join(jobs,id+".json");};
  async function config(){
    try{return await readJSON(configFile,16384);}catch(e){if(e.code==="ENOENT")return null;throw e;}
  }
  async function get(id){return readJSON(jobFile(id));}
  async function list(){
    const result=[];
    for(const entry of await fs.readdir(jobs)){
      if(!entry.endsWith(".json")||!ID.test(entry.slice(0,-5)))continue;
      result.push(await get(entry.slice(0,-5)));
    }
    return result.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  async function lock(key,fn){
    if(key!=="admission"&&!ID.test(key))throw Error("Invalid lock ID");
    const file=path.join(folder,"."+key+".lock");
    const fd=await fs.open(file,"wx",0o600);
    try{return await fn();}finally{await fd.close();await fs.unlink(file);}
  }
  async function create(input,owner=null){
    return lock("admission",async()=>{
      const c=await config();
      if(!c?.root||!c.provider||!c.model)throw Error("Configure the harness locally first");
      if(owner!==null&&c.remoteSession!==owner)throw Error("Remote harness access not granted");
      if(c.provider===MCP_MODE&&!owner)throw Error("MCP-driven jobs require an explicitly granted remote owner");
      if(!["analyze","edit"].includes(input.kind)||typeof input.goal!=="string"||!input.goal.trim()||input.goal.length>4000)throw Error("Invalid task");
      const file=relativeFile(input.file);
      if((await list()).length>=MAX_JOBS)throw Error("Job journal is full");
      const time=new Date().toISOString(),id=randomUUID();
      const job={id,owner,root:c.root,profile:c.profile,mode:c.provider===MCP_MODE?MCP_MODE:"model",kind:input.kind,file,goal:input.goal.trim(),
        phase:"queued",createdAt:time,updatedAt:time,events:[{phase:"queued",at:time}]};
      await fs.writeFile(jobFile(id),JSON.stringify(job),{flag:"wx",mode:0o600});
      return job;
    });
  }
  async function update(job,phase,patch={}){
    const at=new Date().toISOString();
    const next={...job,...patch,phase,updatedAt:at,events:[...job.events,{phase,at}].slice(-40)};
    await atomicJSON(jobFile(job.id),next);return next;
  }
  async function grant(owner){
    const c=await config();
    if(!owner||c?.remoteSession!==owner)throw Error("Remote harness access not granted");
    return c;
  }
  function owned(job,c,owner){
    if(job.owner!==owner||job.profile!==c.profile||job.root!==c.root)throw Error("Job unavailable in this profile");
    return job;
  }
  async function approvedSnapshot(job,c,owner){
    owned(job,c,owner);
    if(c.provider!==MCP_MODE||job.mode!==MCP_MODE||
       !["awaiting_remote_plan","awaiting_remote_artifact"].includes(job.phase)||
       job.snapshotApprovedHash!==job.originalHash||typeof job.originalText!=="string"||sha(job.originalText)!==job.originalHash)throw Error("Local snapshot approval required");
    if((await existingFile(job.root,job.file)).hash!==job.originalHash)throw Error("Source changed; create a new task");
    return {id:job.id,file:job.file,sourceHash:job.originalHash,text:job.originalText};
  }
  async function withJobLocks(ids,fn){
    const next=async index=>index===ids.length?fn():lock(ids[index],()=>next(index+1));
    return next(0);
  }
  async function remote(owner,action,input){
    if(action==="request"){
      await grant(owner);
      return publicJob(await create(input,owner));
    }
    // Serialize access against profile and grant changes. Revocation affects
    // subsequent calls, but cannot retract a snapshot already delivered.
    return lock("admission",async()=>{
      const c=await grant(owner);
      if(action==="list")return (await list()).filter(j=>j.owner===owner&&j.profile===c.profile&&j.root===c.root).map(publicJob);
      if(action==="browse"){
        if(c.provider!==MCP_MODE)throw Error("MCP-driven mode required");
        return browse(c.root,input.path,relativeDirectory,relativeFile);
      }
      if(action==="get")return publicJob(owned(await get(input.id),c,owner));
      if(action==="commander-search"){
        const ids=input.ids;
        if(!Array.isArray(ids)||ids.length<1||ids.length>8||ids.some(id=>typeof id!=="string"||!ID.test(id))||new Set(ids).size!==ids.length)throw Error("Use 1-8 distinct approved job IDs");
        return withJobLocks([...ids].sort(),async()=>{
          const snapshots=[];
          for(const id of ids)snapshots.push(await approvedSnapshot(await get(id),c,owner));
          return searchSnapshots(snapshots,input);
        });
      }
      if(action==="commander-read-lines"||action==="commander-suggest"){
        return lock(input.id,async()=>{
          const snap=await approvedSnapshot(await get(input.id),c,owner);
          if(input.sourceHash!==snap.sourceHash)throw Error("Stale source hash");
          const {text,...meta}=snap;
          const result=action==="commander-read-lines"?readLines(text,input):suggestMatch(text,input);
          return {...meta,...result};
        });
      }
      if(!["snapshot","submit-plan","submit-result"].includes(action))throw Error("Unsupported remote operation");
      return lock(input.id,async()=>{
        const job=owned(await get(input.id),c,owner);
        if(c.provider!==MCP_MODE||job.mode!==MCP_MODE)throw Error("MCP-driven mode required");
        // Approval is recorded by the local controller, never set via MCP.
        const expected=action==="submit-plan"?["awaiting_remote_plan"]:action==="submit-result"?["awaiting_remote_artifact"]:["awaiting_remote_plan","awaiting_remote_artifact"];
        if(!expected.includes(job.phase)||job.snapshotApprovedHash!==job.originalHash||typeof job.originalText!=="string"||sha(job.originalText)!==job.originalHash)throw Error("Local approval is required");
        if((await existingFile(job.root,job.file)).hash!==job.originalHash)throw Error("Source changed; create a new task");
        if(action==="snapshot"){
          const result={id:job.id,file:job.file,kind:job.kind,goal:job.goal,sourceHash:job.originalHash,text:job.originalText,phase:job.phase};
          if(job.phase==="awaiting_remote_artifact"){
            if(planHash(job.plan)!==job.approvedPlanHash)throw Error("Approved plan changed");
            Object.assign(result,{plan:job.plan,planHash:job.approvedPlanHash});
          }
          return result;
        }
        if(action==="submit-plan"){
          if(input.sourceHash!==job.originalHash)throw Error("Stale source");
          const plan=normalizePlan(input.plan);
          return publicJob(await update(job,"awaiting_plan",{plan,planHash:planHash(plan)}));
        }
        const artifact=artifactFor(job,input);
        return publicJob(await update(job,job.kind==="analyze"?"completed":"awaiting_review",artifact));
      });
    });
  }
  return {folder,config,saveConfig:c=>lock("admission",()=>atomicJSON(configFile,c)),get,list,create,update,lock,remote};
}
