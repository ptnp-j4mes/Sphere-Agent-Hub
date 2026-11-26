import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHarness,qualityGate} from "./controller.mjs";
import {directModel,claudeRuntime} from "./models.mjs";
import {existingFile,relativeFile} from "./store.mjs";
const plan={summary:"Change one value",steps:["Read and replace"],risks:[]};
const sample=async({stage})=>stage==="plan"?plan:stage==="analyze"?{summary:"Analysis only"}:{summary:"Updated value",content:'{"value":2}\n'};
async function fixture(t,model=sample){
  const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"t3-harness-test-")));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,"workspace");await fs.mkdir(root);
  await fs.writeFile(path.join(root,"sample.json"),'{"value":1}\n');
  const h=await createHarness({folder:path.join(tmp,"journal"),runtimeDir:path.join(tmp,"sdk"),model});
  await h.configure({root,provider:"ollama",model:"fixture"});
  return {h,root};
}
test("supervised workflow requires each gate; applies exact verified replacement",async t=>{
  const {h,root}=await fixture(t);
  const j=await h.create({kind:"edit",file:"sample.json",goal:"Update value"});
  await assert.rejects(h.step(j.id,"apply"));
  assert.equal((await h.step(j.id,"plan")).phase,"awaiting_plan");
  assert.equal((await h.step(j.id,"generate")).phase,"awaiting_review");
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":1}\n');
  await assert.rejects(h.step(j.id,"apply"));
  assert.equal((await h.step(j.id,"validate")).phase,"awaiting_apply");
  assert.equal((await h.step(j.id,"apply")).phase,"completed");
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":2}\n');
});
test("stale source and failed syntax prevent completion",async t=>{
  const {h,root}=await fixture(t,async({stage})=>stage==="plan"?plan:{summary:"Invalid",content:"{broken"});
  const j=await h.create({kind:"edit",file:"sample.json",goal:"Edit"});
  await h.step(j.id,"plan");await h.step(j.id,"generate");
  assert.equal((await h.step(j.id,"validate")).phase,"blocked");
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":1}\n');
  const k=await h.create({kind:"edit",file:"sample.json",goal:"Edit again"});
  await h.step(k.id,"plan");await fs.writeFile(path.join(root,"sample.json"),'{"value":3}\n');
  assert.equal((await h.step(k.id,"generate")).phase,"blocked");
});
test("remote grant and ownership, no remote approval or automatic disclosure",async t=>{
  const {h}=await fixture(t);
  const input={kind:"analyze",file:"sample.json",goal:"Read value"};
  await assert.rejects(h.store.remote("client-a","request",input));
  await h.setRemote("client-a");
  const j=await h.store.remote("client-a","request",input);
  assert.equal(j.phase,"queued");assert.equal(j.root,undefined);
  await assert.rejects(h.store.remote("client-b","get",{id:j.id}));
  await assert.rejects(h.store.remote("client-a","apply",{id:j.id}));
  await h.step(j.id,"plan");await h.step(j.id,"generate");
  assert.equal((await h.store.remote("client-a","get",{id:j.id})).summary,undefined);
  await h.share(j.id);
  assert.equal((await h.store.remote("client-a","get",{id:j.id})).summary,"Analysis only");
  await h.setRemote(null);await assert.rejects(h.store.remote("client-a","get",{id:j.id}));
});
test("filesystem bounds and input validation",async t=>{
  const {h,root}=await fixture(t);
  for(const name of ["../sample.json",".env","nested/.git/config.json","private_key.json","/tmp/test.json","node_modules/x.js"])assert.throws(()=>relativeFile(name));
  await fs.symlink(path.join(root,"sample.json"),path.join(root,"link.json"));
  await assert.rejects(existingFile(root,"link.json"));
  await fs.link(path.join(root,"sample.json"),path.join(root,"hard.json"));
  await assert.rejects(existingFile(root,"hard.json"));
  await assert.rejects(h.step("../outside","plan"));
});
test("direct API agent tool loop with pinned destination and no arbitrary tools",async()=>{
  const observed=[];
  const fetcher=async(url,options)=>{
    observed.push({url,body:JSON.parse(options.body),headers:options.headers,redirect:options.redirect});
    const call=observed.length===1?{id:"a",function:{name:"read_selected_file",arguments:"{}"}}:{id:"b",function:{name:"submit_artifact",arguments:JSON.stringify(plan)}};
    return new Response(JSON.stringify({choices:[{message:{tool_calls:[call]}}]}));
  };
  const input={config:{provider:"openrouter",model:"fixture"},key:"fixture-key",stage:"plan",job:{goal:"Analyze",file:"sample.json"},snapshot:'{"value":1}',fetcher};
  assert.deepEqual(await directModel(input),plan);
  assert.equal(observed.length,2);assert.equal(observed[0].url,"https://openrouter.ai/api/v1/chat/completions");assert.equal(observed[0].redirect,"error");
  assert.equal(observed[0].headers.authorization,"Bearer fixture-key");
  assert.ok(observed[1].body.messages.some(m=>m.role==="tool"&&m.content.includes("value")));
  await assert.rejects(directModel({...input,fetcher:async()=>new Response(JSON.stringify({choices:[{message:{tool_calls:[{id:"x",function:{name:"run_shell",arguments:"{}"}}]}}]}))}));
});
test("real syntax gates",async()=>{
  assert.equal((await qualityGate("sample.json",'{"a":1}')).passed,true);
  assert.equal((await qualityGate("sample.json","{")).passed,false);
  assert.equal((await qualityGate("sample.ts","const value: number = 1;")).passed,true);
  assert.equal((await qualityGate("sample.js","const = ;")).passed,false);
  assert.equal((await qualityGate("sample.tsx","export const C = () => <div />;")).passed,true);
});

async function mcpFixture(t){
  const never=async()=>{assert.fail("MCP Driven must not invoke a model")};
  const {h,root}=await fixture(t,never);
  await h.configure({root,provider:"mcp-driven"});
  assert.equal((await h.status()).config.hasKey,false);
  assert.equal((await h.store.config()).sealedKey,null);
  await h.setRemote("client-a");
  const call=(action,input)=>h.store.remote("client-a",action,input);
  const queue=kind=>call("request",{kind,file:"sample.json",goal:"Inspect or update a single value"});
  return {h,root,call,queue};
}

test("MCP Driven exact edit from ChatGPT: no model, key, or CLI; local approvals are mandatory",async t=>{
  const {h,root,call,queue}=await mcpFixture(t);
  const j=await queue("edit");
  assert.equal(j.mode,"mcp-driven");
  assert.equal(j.phase,"queued");
  assert.equal(j.root,undefined);
  await assert.rejects(call("snapshot",{id:j.id}));
  await assert.rejects(call("submit-plan",{id:j.id,sourceHash:"0".repeat(64),plan}));
  await assert.rejects(h.step(j.id,"apply"));
  const inspected=await h.step(j.id,"plan");
  assert.equal(inspected.phase,"awaiting_snapshot_approval");
  assert.equal(inspected.originalText,'{"value":1}\n');
  await assert.rejects(call("snapshot",{id:j.id}));
  assert.equal((await h.step(j.id,"release")).phase,"awaiting_remote_plan");
  const snapshot=await call("snapshot",{id:j.id});
  assert.equal(snapshot.text,'{"value":1}\n');
  assert.equal(snapshot.root,undefined);
  assert.equal(snapshot.planHash,undefined);
  await assert.rejects(h.store.remote("client-b","snapshot",{id:j.id}));
  await assert.rejects(call("submit-plan",{id:j.id,sourceHash:"0".repeat(64),plan}));
  assert.equal((await call("submit-plan",{id:j.id,sourceHash:snapshot.sourceHash,plan})).phase,"awaiting_plan");
  await assert.rejects(call("snapshot",{id:j.id}));
  await assert.rejects(call("submit-result",{id:j.id,sourceHash:snapshot.sourceHash,planHash:"0".repeat(64),summary:"Edit",content:'{"value":2}'}));
  assert.equal((await h.step(j.id,"generate")).phase,"awaiting_remote_artifact");
  const approved=await call("snapshot",{id:j.id});
  assert.deepEqual(approved.plan,plan);
  const input={id:j.id,sourceHash:approved.sourceHash,planHash:approved.planHash,summary:"Update value"};
  await assert.rejects(call("submit-result",{...input,planHash:"0".repeat(64),content:'{"value":2}'}));
  await assert.rejects(call("submit-result",{...input,edits:[{oldText:"missing",newText:"2"}]}));
  await assert.rejects(call("submit-result",{...input,content:'{"value":2}',edits:[{oldText:"1",newText:"2"}]}));
  assert.equal((await call("submit-result",{...input,edits:[{oldText:'"value":1',newText:'"value":2'}]})).phase,"awaiting_review");
  await assert.rejects(call("submit-result",{...input,content:'{"value":3}'}));
  await assert.rejects(call("apply",{id:j.id}));
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":1}\n');
  assert.equal((await h.step(j.id,"validate")).phase,"awaiting_apply");
  assert.equal((await h.step(j.id,"apply")).phase,"completed");
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":2}\n');
  assert.equal((await call("get",{id:j.id})).gate.passed,true);
  assert.equal((await call("get",{id:j.id})).summary,undefined);
  await h.share(j.id);
  assert.equal((await call("get",{id:j.id})).summary,"Update value");
});

test("MCP Driven browse reveals only eligible names and honors session grant",async t=>{
  const {h,root,call}=await mcpFixture(t);
  await fs.mkdir(path.join(root,"src"));
  await fs.mkdir(path.join(root,"node_modules"));
  await fs.writeFile(path.join(root,"src","main.ts"),"export const value = 1;");
  await fs.writeFile(path.join(root,".env"),"fixture-only");
  await fs.writeFile(path.join(root,"secret.json"),"{}");
  await fs.symlink(path.join(root,"src"),path.join(root,"linked"));
  const r=await call("browse",{});
  assert.deepEqual(r.entries,[{path:"src",kind:"directory"},{path:"sample.json",kind:"file"}]);
  assert.deepEqual((await call("browse",{path:"src"})).entries,[{path:"src/main.ts",kind:"file"}]);
  for(const p of ["../","/","node_modules","linked",".git"])await assert.rejects(call("browse",{path:p}));
  await h.setRemote(null);
  await assert.rejects(call("browse",{}));
});

test("MCP Driven stale snapshot, failed gate, revocation and analysis constraints",async t=>{
  const {h,root,call,queue}=await mcpFixture(t);
  const j=await queue("edit");
  await h.step(j.id,"plan");
  await fs.writeFile(path.join(root,"sample.json"),'{"value":3}');
  assert.equal((await h.step(j.id,"release")).phase,"blocked");
  const k=await queue("edit");
  await h.step(k.id,"plan");await h.step(k.id,"release");
  let snap=await call("snapshot",{id:k.id});
  await call("submit-plan",{id:k.id,sourceHash:snap.sourceHash,plan});
  await h.step(k.id,"generate");
  snap=await call("snapshot",{id:k.id});
  await call("submit-result",{id:k.id,sourceHash:snap.sourceHash,planHash:snap.planHash,summary:"Bad JSON",content:"{broken"});
  assert.equal((await h.step(k.id,"validate")).phase,"blocked");
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":3}');
  const a=await queue("analyze");
  await h.step(a.id,"plan");await h.step(a.id,"release");
  snap=await call("snapshot",{id:a.id});
  await call("submit-plan",{id:a.id,sourceHash:snap.sourceHash,plan});
  await h.step(a.id,"generate");
  snap=await call("snapshot",{id:a.id});
  const result={id:a.id,sourceHash:snap.sourceHash,planHash:snap.planHash,summary:"Analysis only"};
  await assert.rejects(call("submit-result",{...result,content:"{}"}));
  assert.equal((await call("submit-result",result)).phase,"completed");
  await h.setRemote(null);
  await assert.rejects(call("get",{id:a.id}));
});

test("MCP Driven exact edits reject ambiguity and invalid Unicode",async()=>{
  const {applyExactEdits}=await import("./mcp-driven.mjs");
  assert.throws(()=>applyExactEdits("aa aa",[{oldText:"aa",newText:"b"}]));
  assert.throws(()=>applyExactEdits("x",[{oldText:"x",newText:"\ud800"}]));
  assert.throws(()=>applyExactEdits("x",[{oldText:"x",newText:"x"}]));
  assert.equal(applyExactEdits("first second",[{oldText:"first",newText:"one"},{oldText:"second",newText:"two"}]),"one two");
});

test("Commander fork preserves DC line semantics, CRLF and exact edits",async()=>{
  const {readLines,replaceExact,suggestMatch,searchSnapshots}=await import("./commander/engine.mjs");
  assert.deepEqual(readLines("first\r\nsecond\r\nthird",{offset:-2,length:1}),
    {offset:1,linesRead:1,totalLines:3,text:"second\r\n",hasMore:true,lineEnding:"crlf"});
  assert.equal(readLines("",{}).totalLines,0);
  assert.equal(readLines("one\rtwo\r",{}).totalLines,2);
  assert.equal(readLines("one\r\ntwo\n",{}).lineEnding,"mixed");
  assert.equal(replaceExact("first\r\nsecond\r\n","first\nsecond","new\nline"),"new\r\nline\r\n");
  assert.equal(replaceExact("one\r\ntwo\n","two\n","new\n"),"one\r\nnew\n");
  assert.throws(()=>replaceExact("aaa","aa","b"));
  assert.throws(()=>replaceExact("a","a","\ud800"));
  assert.throws(()=>readLines("a",{length:201}));
  const r=suggestMatch("const total = 10;\n",{query:"const total = 11;"});
  assert.equal(r.advisory,true);assert.ok(r.similarity>.8);
  const search=searchSnapshots([{id:"a",file:"a.ts",sourceHash:"fixture",text:"value 1\r\nvalue 2"},{id:"b",file:"b.ts",sourceHash:"fixture",text:"value 3"}],{query:"value",maxResults:2});
  assert.equal(search.matches.length,2);assert.equal(search.truncated,true);
  assert.equal(search.matches[1].line,2);
  assert.throws(()=>searchSnapshots([],{query:"a"}));
});

test("Commander MCP search across released snapshots enforces scope, hashes and revocation",async t=>{
  const {h,root,call,queue}=await mcpFixture(t);
  const a=await queue("edit");
  await fs.writeFile(path.join(root,"second.ts"),"export const value = 2;\r\n// value\r\n");
  const b=await call("request",{kind:"analyze",file:"second.ts",goal:"Inspect second fixture"});
  await assert.rejects(call("commander-search",{ids:[a.id,b.id],query:"value"}));
  await h.step(a.id,"plan");await h.step(a.id,"release");
  const snap=await call("snapshot",{id:a.id});
  await assert.rejects(call("commander-read-lines",{id:a.id,sourceHash:"0".repeat(64)}));
  const lines=await call("commander-read-lines",{id:a.id,sourceHash:snap.sourceHash});
  assert.equal(lines.text,snap.text);assert.equal(lines.totalLines,1);
  await assert.rejects(call("commander-search",{ids:[a.id,b.id],query:"value"}));
  await h.step(b.id,"plan");await h.step(b.id,"release");
  const result=await call("commander-search",{ids:[a.id,b.id],query:"value"});
  assert.equal(result.filesSearched,2);assert.equal(result.matches.length,3);
  assert.equal(result.matches[2].line,2);
  const suggestion=await call("commander-suggest",{id:a.id,sourceHash:snap.sourceHash,query:'"value":2'});
  assert.equal(suggestion.advisory,true);assert.equal(suggestion.file,"sample.json");
  assert.equal(await fs.readFile(path.join(root,"sample.json"),"utf8"),'{"value":1}\n');
  await assert.rejects(call("commander-search",{ids:[a.id,a.id],query:"value"}));
  await assert.rejects(h.store.remote("client-b","commander-search",{ids:[a.id],query:"value"}));
  await fs.writeFile(path.join(root,"second.ts"),"changed");
  await assert.rejects(call("commander-search",{ids:[a.id,b.id],query:"value"}));
  await h.setRemote(null);
  await assert.rejects(call("commander-read-lines",{id:a.id,sourceHash:snap.sourceHash}));
});

test("Commander durable write preserves mode and refuses stale pre-commit guard",async t=>{
  const {commitReviewedText}=await import("./commander/engine.mjs");
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"commander-write-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"file.ts");
  await fs.writeFile(file,"old",{mode:0o640});
  await assert.rejects(commitReviewedText(file,"new",{mode:0o640,beforeCommit:async()=>{throw Error("stale source")}}));
  assert.equal(await fs.readFile(file,"utf8"),"old");
  assert.deepEqual(await fs.readdir(dir),["file.ts"]);
  await commitReviewedText(file,"new",{mode:0o640,beforeCommit:async()=>{}});
  assert.equal(await fs.readFile(file,"utf8"),"new");
  assert.equal((await fs.stat(file)).mode&0o777,0o640);
  assert.deepEqual(await fs.readdir(dir),["file.ts"]);
});

test("Commander refuses FIFO instead of blocking source read",async t=>{
  const {h,root}=await mcpFixture(t);
  const {execFileSync}=await import("node:child_process");
  execFileSync("/usr/bin/mkfifo",[path.join(root,"pipe.txt")]);
  const job=await h.store.remote("client-a","request",{kind:"analyze",file:"pipe.txt",goal:"Invalid fixture"});
  await assert.rejects(h.step(job.id,"plan"));
});
