import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHarness} from "./controller.mjs";
import {existingFile} from "./store.mjs";
import {applyReviewedBatch,captureBatch,batchArtifact} from "./batch.mjs";
import {planHash} from "./mcp-driven.mjs";
import {commitReviewedText} from "./commander/engine.mjs";
const plan={summary:"Update related records",steps:["Inspect both","Propose exact replacements"],risks:[]};
async function fixture(t){
  const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"t3-batch-")));
  const root=path.join(tmp,"workspace");await fs.mkdir(root);
  for(const file of ["a.json","b.json"])await fs.writeFile(path.join(root,file),'{"value":1}\n');
  const h=await createHarness({folder:path.join(tmp,"journal"),runtimeDir:path.join(tmp,"sdk"),model:()=>assert.fail("Batch must not use a model")});
  t.after(async()=>{await h.close();await fs.rm(tmp,{recursive:true,force:true});});
  await h.configure({root,provider:"mcp-driven"});await h.setRemote("client-a");
  return {h,root};
}
async function queue(h,files=["a.json","b.json"]){
  return h.store.remote("client-a","request-batch",{files,goal:"Update both files"});
}
async function approved(h,j){
  await h.step(j.id,"plan");
  await h.step(j.id,"release");
  const snap=await h.store.remote("client-a","batch-snapshot",{id:j.id});
  await h.store.remote("client-a","batch-submit-plan",{id:j.id,sourceHash:snap.sourceHash,plan});
  await h.step(j.id,"generate");
  return h.store.remote("client-a","batch-snapshot",{id:j.id});
}
function result(snap,content='{"value":2}\n'){
  return {id:snap.id,sourceHash:snap.sourceHash,planHash:snap.planHash,summary:"Update both",changes:snap.files.map(f=>({file:f.file,sourceHash:f.sourceHash,content}))};
}
test("batch approvals, exact source hashes, validation and apply update multiple existing files",async t=>{
  const {h,root}=await fixture(t);
  const j=await queue(h);
  await assert.rejects(h.store.remote("client-a","batch-snapshot",{id:j.id}));
  await assert.rejects(h.step(j.id,"apply"));
  await h.step(j.id,"plan");
  await assert.rejects(h.store.remote("client-a","batch-snapshot",{id:j.id}));
  await h.step(j.id,"release");
  const snap=await h.store.remote("client-a","batch-snapshot",{id:j.id});
  assert.equal(snap.files.length,2);
  await assert.rejects(h.store.remote("client-b","batch-snapshot",{id:j.id}));
  await h.store.remote("client-a","batch-submit-plan",{id:j.id,sourceHash:snap.sourceHash,plan});
  await assert.rejects(h.store.remote("client-a","batch-submit-result",result({...snap,planHash:planHash(plan)})));
  await h.step(j.id,"generate");
  const reviewed=await h.store.remote("client-a","batch-snapshot",{id:j.id});
  const request=result(reviewed);
  request.changes[0]={file:"a.json",sourceHash:reviewed.files[0].sourceHash,edits:[{oldText:"1",newText:"2"}]};
  await h.store.remote("client-a","batch-submit-result",request);
  assert.equal(await fs.readFile(path.join(root,"a.json"),"utf8"),'{"value":1}\n');
  await assert.rejects(h.step(j.id,"apply"));
  assert.equal((await h.step(j.id,"validate")).phase,"awaiting_apply");
  const applied=await h.step(j.id,"apply");
  assert.equal(applied.phase,"completed");
  assert.deepEqual(applied.batchOutcome.applied,["a.json","b.json"]);
  for(const file of ["a.json","b.json"])assert.equal(await fs.readFile(path.join(root,file),"utf8"),'{"value":2}\n');
});
test("stale member, wrong hashes, duplicate paths and invalid syntax are refused",async t=>{
  const {h,root}=await fixture(t);
  for(const files of [["a.json","a.json"],["a.json","A.json"],["a.json","../b.json"],["a.json"]])await assert.rejects(queue(h,files));
  const j=await queue(h),snap=await approved(h,j);
  const bad=result(snap);bad.changes[0].sourceHash="0".repeat(64);
  await assert.rejects(h.store.remote("client-a","batch-submit-result",bad));
  const invalid=result(snap);invalid.changes[1].content="{broken";
  await h.store.remote("client-a","batch-submit-result",invalid);
  assert.equal((await h.step(j.id,"validate")).phase,"blocked");
  assert.equal(await fs.readFile(path.join(root,"a.json"),"utf8"),'{"value":1}\n');
  const k=await queue(h),snap2=await approved(h,k);
  await h.store.remote("client-a","batch-submit-result",result(snap2));
  await h.step(k.id,"validate");
  await fs.writeFile(path.join(root,"b.json"),'{"value":3}\n');
  assert.equal((await h.step(k.id,"apply")).phase,"blocked");
  assert.equal(await fs.readFile(path.join(root,"a.json"),"utf8"),'{"value":1}\n');
});
test("batch compensation restores exact writes after later failure; conflicting edits are never overwritten",async t=>{
  const {root}=await fixture(t);
  const files=["a.json","b.json"];
  const base={root,files,...await captureBatch(root,files,existingFile),plan,approvedPlanHash:planHash(plan)};
  const job={...base,...batchArtifact(base,{sourceHash:base.originalHash,planHash:base.approvedPlanHash,summary:"Update",changes:base.originals.map(f=>({file:f.file,sourceHash:f.sourceHash,content:'{"value":2}\n'}))})};
  const failOnSecond=async(file,content,options)=>{
    if(path.basename(file)==="b.json")throw Error("Injected write failure");
    return commitReviewedText(file,content,options);
  };
  const first=await applyReviewedBatch(job,{readFile:existingFile,guard:async()=>{},write:failOnSecond});
  assert.equal(first.ok,false);
  assert.deepEqual(first.rolledBack,["a.json"]);
  assert.equal(await fs.readFile(path.join(root,"a.json"),"utf8"),'{"value":1}\n');
  const conflict=await applyReviewedBatch(job,{readFile:existingFile,guard:async()=>{},write:async(file,content,options)=>{
    if(path.basename(file)==="b.json"){
      await fs.writeFile(path.join(root,"a.json"),'{"value":99}\n');
      throw Error("Concurrent user edit");
    }
    return commitReviewedText(file,content,options);
  }});
  assert.equal(conflict.ok,false);
  assert.deepEqual(conflict.conflicts,["a.json"]);
  assert.equal(await fs.readFile(path.join(root,"a.json"),"utf8"),'{"value":99}\n');
});
test("batch aggregate, symlink and profile boundaries are enforced",async t=>{
  const {h,root}=await fixture(t);
  await fs.symlink(path.join(root,"a.json"),path.join(root,"link.json"));
  const j=await queue(h,["a.json","link.json"]);
  await assert.rejects(h.step(j.id,"plan"));
  for(const file of ["a.json","b.json","c.json"])await fs.writeFile(path.join(root,file),"x".repeat(20000));
  const k=await queue(h,["a.json","b.json","c.json"]);
  await assert.rejects(h.step(k.id,"plan"));
  await h.setRemote(null);
  await assert.rejects(h.store.remote("client-a","get",{id:k.id}));
});


const directInput=(files,oldText="1",newText="2")=>({goal:"Update exact values",changes:files.map(file=>({file,edits:[{oldText,newText}]}))});
test("direct multi-file edits require local review, validate all files and apply one checkpoint",async t=>{
  const {h,root}=await fixture(t);
  const files=Array.from({length:16},(_,i)=>"file"+i+".json");
  for(const file of files)await fs.writeFile(path.join(root,file),'{"value":1,"other":3}\n');
  const input=directInput(files);
  input.changes[0].edits.push({oldText:'"other":3',newText:'"other":4'});
  input.changes[0].sourceHash=(await existingFile(root,files[0])).hash;
  for(const [owner,access] of [["client-b","approval-required"],["client-a","read-only"]])
    await assert.rejects(h.store.remote(owner,"request-direct-batch",input,access));
  for(const bad of [directInput([files[0],files[0]]),directInput([...files,"extra.json"]),directInput(["../outside.json",files[0]])])
    await assert.rejects(h.store.remote("client-a","request-direct-batch",bad));
  const j=await h.store.remote("client-a","request-direct-batch",input);
  assert.equal(j.phase,"queued");
  assert.equal(j.files.length,16);
  const review=await h.step(j.id,"plan");
  assert.equal(review.phase,"awaiting_review");
  assert.equal(review.proposals.length,16);
  assert.equal(review.directChanges,undefined);
  await assert.rejects(h.store.remote("client-a","batch-snapshot",{id:j.id}));
  await assert.rejects(h.step(j.id,"apply"));
  assert.equal((await h.step(j.id,"validate")).phase,"awaiting_apply");
  for(const file of files)assert.equal(JSON.parse(await fs.readFile(path.join(root,file),"utf8")).value,1);
  const done=await h.step(j.id,"apply");
  assert.equal(done.phase,"completed",done.error);
  assert.deepEqual(done.batchOutcome.applied,files);
  assert.ok(done.checkpointId);
  for(const file of files)assert.equal(JSON.parse(await fs.readFile(path.join(root,file),"utf8")).value,2);
  assert.equal(JSON.parse(await fs.readFile(path.join(root,files[0]),"utf8")).other,4);
});
test("direct edits refuse stale hashes, ambiguous context, invalid syntax and concurrent changes without partial writes",async t=>{
  const {h,root}=await fixture(t);
  const files=["a.json","b.json"];
  const original='{"value":1}\n';
  const request=input=>h.store.remote("client-a","request-direct-batch",input);
  const stale=directInput(files);stale.changes[1].sourceHash="0".repeat(64);
  const staleJob=await request(stale);
  assert.equal((await h.step(staleJob.id,"plan")).phase,"blocked");
  await fs.writeFile(path.join(root,"b.json"),'{"value":1,"other":1}\n');
  const ambiguous=await request(directInput(files));
  assert.equal((await h.step(ambiguous.id,"plan")).phase,"blocked");
  await fs.writeFile(path.join(root,"b.json"),original);
  const bad=directInput(files);bad.changes[1].edits[0].newText="{";
  const invalid=await request(bad);
  assert.equal((await h.step(invalid.id,"plan")).phase,"awaiting_review");
  assert.equal((await h.step(invalid.id,"validate")).phase,"blocked");
  const concurrent=await request(directInput(files));
  await h.step(concurrent.id,"plan");await h.step(concurrent.id,"validate");
  await fs.writeFile(path.join(root,"b.json"),'{"value":9}\n');
  assert.equal((await h.step(concurrent.id,"apply")).phase,"blocked");
  assert.equal(await fs.readFile(path.join(root,"a.json"),"utf8"),original);
  assert.equal(JSON.parse(await fs.readFile(path.join(root,"b.json"),"utf8")).value,9);
});
