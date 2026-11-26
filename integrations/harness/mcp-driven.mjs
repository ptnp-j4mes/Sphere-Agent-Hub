/** Model-free, locally supervised execution. Remote instructions are data. */
import fs from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";
import {replaceExact} from "./commander/engine.mjs";

export const MCP_MODE = "mcp-driven";
export const MCP_MODEL = "chatgpt-mcp";
const MAX_BYTES=24*1024;
export const hashText=value=>createHash("sha256").update(value).digest("hex");
const bounded=(s,n)=>typeof s==="string"&&s.trim().length>0&&s.length<=n&&!s.includes("\0");
const hashOK=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const sourceText=s=>typeof s==="string"&&!s.includes("\0")&&Buffer.byteLength(s)<=MAX_BYTES&&Buffer.from(s,"utf8").toString("utf8")===s;
const object=v=>v&&typeof v==="object"&&!Array.isArray(v);
const exactKeys=(v,keys)=>object(v)&&Object.keys(v).every(k=>keys.includes(k));

export function normalizePlan(input){
  if(!exactKeys(input,["summary","steps","risks"])||!bounded(input.summary,6000)||
     !Array.isArray(input.steps)||input.steps.length<1||input.steps.length>12||!input.steps.every(s=>bounded(s,1000))||
     !Array.isArray(input.risks)||input.risks.length>12||!input.risks.every(s=>bounded(s,1000)))throw Error("Invalid plan");
  return {summary:input.summary,steps:[...input.steps],risks:[...input.risks]};
}
export function planHash(plan){return hashText(JSON.stringify(normalizePlan(plan)));}
export function applyExactEdits(source,edits){
  if(!sourceText(source)||!Array.isArray(edits)||edits.length<1||edits.length>16)throw Error("Invalid edit batch");
  let value=source;
  for(const edit of edits){
    if(!exactKeys(edit,["oldText","newText"])||!sourceText(edit.oldText)||!edit.oldText.length||!sourceText(edit.newText))throw Error("Invalid exact edit");
    value=replaceExact(value,edit.oldText,edit.newText);
    if(!sourceText(value))throw Error("Proposed file exceeds UTF-8 limits");
  }
  if(value===source)throw Error("No change proposed");
  return value;
}
export function artifactFor(job,input){
  if(!exactKeys(input,["id","sourceHash","planHash","summary","edits","content"])||
    !hashOK(input.sourceHash)||input.sourceHash!==job.originalHash||
    !hashOK(input.planHash)||input.planHash!==job.approvedPlanHash||
    planHash(job.plan)!==job.approvedPlanHash||!bounded(input.summary,6000))throw Error("Stale or invalid artifact");
  if(job.kind==="analyze"){
    if(input.edits!==undefined||input.content!==undefined)throw Error("Analysis cannot edit");
    return {summary:input.summary};
  }
  if((input.edits===undefined)===(input.content===undefined))throw Error("Provide exact edits or one full replacement");
  const content=input.edits===undefined?input.content:applyExactEdits(job.originalText,input.edits);
  if(!sourceText(content)||content===job.originalText)throw Error("Invalid replacement");
  return {summary:input.summary,proposed:content,proposedHash:hashText(content)};
}
/** One directory only, metadata only. The local grant explicitly covers names;
 * content still requires a per-task snapshot approval. */
export async function browse(root,requested,validateDirectory,validateFile){
  const relative=validateDirectory(requested??".");
  if(await fs.realpath(root)!==root||!(await fs.lstat(root)).isDirectory())throw Error("Workspace changed");
  const absolute=path.resolve(root,relative);
  if(absolute!==root&&!absolute.startsWith(root+path.sep))throw Error("Path escapes workspace");
  if(await fs.realpath(absolute)!==absolute)throw Error("Symlink directory");
  const dir=await fs.opendir(absolute);
  const entries=[];let visited=0,truncated=false;
  for await(const entry of dir){
    if(++visited>1000||entries.length>=150){truncated=true;break;}
    const rel=relative==="."?entry.name:relative+"/"+entry.name;
    try{
      if(entry.isDirectory()){validateDirectory(rel);entries.push({path:rel,kind:"directory"});}
      else if(entry.isFile()){
        validateFile(rel);
        const filename=path.join(root,rel);
        const st=await fs.lstat(filename);
        if(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size<=MAX_BYTES&&!(st.mode&0o111)&&await fs.realpath(filename)===filename)entries.push({path:rel,kind:"file"});
      }
    }catch{}
  }
  return {path:relative,entries:entries.sort((a,b)=>a.kind.localeCompare(b.kind)||a.path.localeCompare(b.path)),truncated};
}
