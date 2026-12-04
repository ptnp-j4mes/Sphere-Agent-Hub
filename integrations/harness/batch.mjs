import {hashText,planHash,applyExactEdits} from "./mcp-driven.mjs";
import {validSource,commitReviewedText} from "./commander/engine.mjs";

export const MAX_BATCH_FILES=16;
const MAX_AGGREGATE=48*1024;
const MAX_SERIALIZED=80*1024;
const bounded=(s,n)=>typeof s==="string"&&s.trim()&&s.length<=n&&!s.includes("\0");
const distinct=files=>new Set(files.map(file=>file.normalize("NFC").toLowerCase())).size===files.length;
function sizeBound(items,key){
  if(items.reduce((sum,item)=>sum+Buffer.byteLength(item[key],"utf8"),0)>MAX_AGGREGATE||
     Buffer.byteLength(JSON.stringify(items),"utf8")>MAX_SERIALIZED)throw Error("Batch exceeds aggregate journal limits");
}
export function normalizeFiles(files,validateFile){
  if(!Array.isArray(files)||files.length<2||files.length>MAX_BATCH_FILES)throw Error("Select 2-16 existing source files");
  const normalized=files.map(validateFile);
  if(!distinct(normalized))throw Error("Duplicate file in batch");
  return normalized;
}
/** A direct request carries exact edits, not shell commands or fuzzy matches.
 * No source data is returned to the caller by this path. */
export function normalizeDirectChanges(changes,validateFile){
  if(!Array.isArray(changes)||changes.length<2||changes.length>MAX_BATCH_FILES)throw Error("Select 2-16 existing source files");
  const files=normalizeFiles(changes.map(c=>c?.file),validateFile);
  const normalized=changes.map((c,i)=>{
    if(!c||typeof c!=="object"||Object.keys(c).some(k=>!["file","sourceHash","edits"].includes(k))||
      c.sourceHash!==undefined&&(typeof c.sourceHash!=="string"||!/^[a-f0-9]{64}$/.test(c.sourceHash))||
      !Array.isArray(c.edits)||c.edits.length<1||c.edits.length>16)throw Error("Invalid direct file edit");
    const edits=c.edits.map(e=>{
      if(!e||typeof e!=="object"||Object.keys(e).some(k=>!["oldText","newText"].includes(k))||
        !validSource(e.oldText)||!e.oldText.length||!validSource(e.newText))throw Error("Invalid exact edit");
      return {oldText:e.oldText,newText:e.newText};
    });
    return {file:files[i],...(c.sourceHash===undefined?{}:{sourceHash:c.sourceHash}),edits};
  });
  if(Buffer.byteLength(JSON.stringify(normalized),"utf8")>64*1024)throw Error("Direct edit request exceeds journal limits");
  return normalized;
}
export function directBatchArtifact(job,snapshot){
  const plan={summary:"Apply exact multi-file edits",steps:["Check all target files and exact replacements","Validate every proposed file","Checkpoint and apply the reviewed batch"],risks:["Concurrent changes cause refusal or guarded rollback"]};
  const approvedPlanHash=planHash(plan);
  const changes=job.directChanges.map(change=>{
    const original=snapshot.originals.find(o=>o.file===change.file);
    if(!original||change.sourceHash!==undefined&&change.sourceHash!==original.sourceHash)throw Error("Direct edit source changed");
    return {file:change.file,sourceHash:original.sourceHash,edits:change.edits};
  });
  return {...snapshot,plan,planHash:approvedPlanHash,approvedPlanHash,
    ...batchArtifact({...job,...snapshot,plan,approvedPlanHash},{sourceHash:snapshot.originalHash,planHash:approvedPlanHash,summary:job.goal,changes}),
    directChanges:undefined};
}
export function snapshotHash(originals){
  return hashText(JSON.stringify(originals.map(({file,sourceHash,mode})=>({file,sourceHash,mode}))));
}
export function proposalHash(proposals){
  return hashText(JSON.stringify(proposals.map(({file,sourceHash,proposedHash})=>({file,sourceHash,proposedHash}))));
}
export async function captureBatch(root,files,readFile){
  const originals=[];
  for(const file of files){
    const value=await readFile(root,file);
    originals.push({file,sourceHash:value.hash,text:value.text,mode:value.mode});
  }
  sizeBound(originals,"text");
  return {originals,originalHash:snapshotHash(originals)};
}
export async function assertFreshBatch(job,readFile){
  if(!Array.isArray(job.originals)||job.originals.length!==job.files.length||snapshotHash(job.originals)!==job.originalHash)throw Error("Invalid batch snapshot");
  for(let i=0;i<job.originals.length;i++){
    const original=job.originals[i];
    if(original.file!==job.files[i]||hashText(original.text)!==original.sourceHash)throw Error("Stored batch snapshot changed");
    const fresh=await readFile(job.root,original.file);
    if(fresh.hash!==original.sourceHash||fresh.mode!==original.mode)throw Error("Batch source changed; create a new task");
  }
}
export function batchArtifact(job,input){
  if(!input||typeof input!=="object"||Object.keys(input).some(k=>!["id","sourceHash","planHash","summary","changes"].includes(k))||
     input.sourceHash!==job.originalHash||input.planHash!==job.approvedPlanHash||planHash(job.plan)!==job.approvedPlanHash||
     !bounded(input.summary,6000)||!Array.isArray(input.changes)||input.changes.length<1||input.changes.length>job.originals.length)throw Error("Invalid batch result");
  const proposals=[];
  for(const change of input.changes){
    if(!change||Object.keys(change).some(k=>!["file","sourceHash","edits","content"].includes(k)))throw Error("Invalid file change");
    const original=job.originals.find(o=>o.file===change.file);
    if(!original||change.sourceHash!==original.sourceHash||(change.edits===undefined)===(change.content===undefined))throw Error("Unexpected or stale batch file");
    const content=change.edits===undefined?change.content:applyExactEdits(original.text,change.edits);
    if(!validSource(content)||content===original.text)throw Error("Invalid batch replacement");
    proposals.push({file:original.file,sourceHash:original.sourceHash,content,proposedHash:hashText(content)});
  }
  if(!distinct(proposals.map(p=>p.file)))throw Error("Duplicate proposed file");
  sizeBound(proposals,"content");
  return {summary:input.summary,proposals,proposedHash:proposalHash(proposals)};
}
export function verifyProposals(job){
  if(!Array.isArray(job.proposals)||!job.proposals.length||proposalHash(job.proposals)!==job.proposedHash||
     !distinct(job.proposals.map(p=>p.file)))throw Error("Batch proposal changed");
  for(const p of job.proposals){
    const original=job.originals.find(o=>o.file===p.file);
    if(!original||original.sourceHash!==p.sourceHash||!validSource(p.content)||hashText(p.content)!==p.proposedHash)throw Error("Batch proposal changed");
  }
}
/** Each file is atomically replaced using the DC engine. This is not a
 * filesystem transaction; after a failed write, compensate only where the
 * just-applied hash still matches. Never overwrite a concurrent edit. */
export async function applyReviewedBatch(job,{readFile,guard,write=commitReviewedText}){
  verifyProposals(job);
  await guard();
  await assertFreshBatch(job,readFile);
  const applied=[],attempted=[],rolledBack=[],conflicts=[];
  async function check(file,hash,mode){
    const fresh=await readFile(job.root,file);
    if(fresh.hash!==hash||fresh.mode!==mode)throw Error("Concurrent batch source change");
    return fresh;
  }
  try{
    for(const p of job.proposals){
      const original=job.originals.find(o=>o.file===p.file);
      const fresh=await check(p.file,p.sourceHash,original.mode);
      attempted.push(p.file);
      await write(fresh.file,p.content,{mode:fresh.mode,beforeCommit:async()=>{
        await guard();await check(p.file,p.sourceHash,original.mode);
      }});
      applied.push(p.file);
      await check(p.file,p.proposedHash,original.mode);
    }
    await guard();
    for(const original of job.originals){
      const proposal=job.proposals.find(p=>p.file===original.file);
      await check(original.file,proposal?.proposedHash??original.sourceHash,original.mode);
    }
    return {ok:true,applied,rolledBack,conflicts};
  }catch{
    // A write may throw after rename. Detect only the exact proposed hash
    // for files already attempted by this controller, never unrelated paths.
    for(const file of [...attempted].reverse()){
      const p=job.proposals.find(o=>o.file===file),original=job.originals.find(o=>o.file===file);
      try{
        const fresh=await readFile(job.root,file);
        if(fresh.hash===original.sourceHash&&fresh.mode===original.mode)continue;
        if(fresh.hash!==p.proposedHash||fresh.mode!==original.mode)throw Error("Concurrent change; do not restore");
        if(!applied.includes(file))applied.push(file);
        await write(fresh.file,original.text,{mode:original.mode,beforeCommit:async()=>{await check(file,p.proposedHash,original.mode);}});
        await check(file,original.sourceHash,original.mode);
        rolledBack.push(file);
      }catch{conflicts.push(file);}
    }
    return {ok:false,applied,rolledBack,conflicts};
  }
}

