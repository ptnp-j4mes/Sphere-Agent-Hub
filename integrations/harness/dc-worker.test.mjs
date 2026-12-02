import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {createHarness} from "./controller.mjs";
import {DC_NAMES,normalizeDcRequest,prepareDcRequest} from "./dc-policy.mjs";
const runtimeDir=await fs.realpath(fileURLToPath(new URL("../desktop-commander",import.meta.url)));
async function fixture(t){
  const tmp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"t3-dc-test-")));
  const root=path.join(tmp,"workspace");await fs.mkdir(root);
  const h=await createHarness({folder:path.join(tmp,"journal"),runtimeDir:path.join(tmp,"sdk"),dcRuntimeDir:runtimeDir,model:()=>assert.fail("Native DC cannot invoke model")});
  t.after(async()=>{await h.close();await fs.rm(tmp,{recursive:true,force:true});});
  await h.configure({root,provider:"mcp-driven"});await h.setRemote("client-a");
  return {h,root,tmp};
}
const request=(h,tool,args={})=>h.store.remote("client-a","request-dc",{tool,args,goal:"Test "+tool});
async function call(h,tool,args={},expected="completed"){
  const j=await request(h,tool,args);
  const preview=await h.previewDc(j.id);
  const result=await h.step(j.id,"run_dc",preview.hash);
  assert.equal(result.phase,expected,JSON.stringify(result.dcResult??result.error));
  if(result.dcResult){
    assert.equal((await h.store.remote("client-a","dc-get",{id:j.id})).dcResult,undefined);
    await h.share(j.id);
    return (await h.store.remote("client-a","dc-get",{id:j.id})).dcResult;
  }
  return result;
}
test("native DC executes real filesystem tools only after exact local approval and result review",async t=>{
  const {h,root}=await fixture(t);
  const j=await request(h,"create_directory",{path:"src/nested"});
  assert.equal(j.phase,"queued");
  await assert.rejects(fs.stat(path.join(root,"src")));
  await assert.rejects(h.store.remote("client-a","run_dc",{id:j.id}));
  await assert.rejects(h.step(j.id,"run_dc","wrong-hash"));
  await assert.rejects(h.store.remote("client-b","dc-get",{id:j.id}));
  const preview=await h.previewDc(j.id);
  assert.equal((await h.step(j.id,"run_dc",preview.hash)).phase,"completed");
  await call(h,"write_file",{path:"src/nested/a.txt",content:"alpha\n"});
  await call(h,"write_file",{path:"src/nested/a.txt",content:"beta\n",mode:"append"});
  assert.equal(await fs.readFile(path.join(root,"src/nested/a.txt"),"utf8"),"alpha\nbeta\n");
  const r=await call(h,"read_file",{path:"src/nested/a.txt"});assert.match(r.text,/alpha/);
  await call(h,"edit_block",{file_path:"src/nested/a.txt",old_string:"alpha",new_string:"gamma"});
  assert.match(await fs.readFile(path.join(root,"src/nested/a.txt"),"utf8"),/gamma/);
  await call(h,"move_file",{source:"src/nested/a.txt",destination:"src/b.txt"});
  await assert.rejects(fs.stat(path.join(root,"src/nested/a.txt")));
  await call(h,"write_file",{path:"src/c.txt",content:"delta"});
  assert.match((await call(h,"read_multiple_files",{paths:["src/b.txt","src/c.txt"]})).text,/delta/);
  assert.match((await call(h,"list_directory",{path:".",depth:3})).text,/b\.txt/);
  assert.match((await call(h,"get_file_info",{path:"src/b.txt"})).text,/size/i);
  assert.ok((await h.store.remote("client-a","list-dc",{})).length>=9);
});
test("native DC search supports persistent search sessions",async t=>{
  const {h,root}=await fixture(t);
  await fs.writeFile(path.join(root,"sample.txt"),"fixture-needle\n");
  const initial=await call(h,"start_search",{path:".",pattern:"fixture-needle",searchType:"content",literalSearch:true});
  const {sessionId}=JSON.parse(initial.structuredJson);
  assert.ok(sessionId);
  const more=await call(h,"get_more_search_results",{sessionId,offset:0,length:20});
  assert.match(initial.text+"\n"+more.text,/sample\.txt/);
  await call(h,"list_searches");
  await call(h,"stop_search",{sessionId});
  await call(h,"get_more_search_results",{sessionId:"unknown"}, "failed");
});
test("native DC interactive process and owned process aliases are session-scoped",async t=>{
  const {h}=await fixture(t);
  const initial=await call(h,"start_process",{command:"printf 'ready\\n'; read line; printf 'got:%s\\n' \"$line\"; sleep 10",timeout_ms:200});
  const {pid}=JSON.parse(initial.structuredJson);assert.ok(pid>0);
  const output=await call(h,"interact_with_process",{pid,input:"hello",timeout_ms:500});
  assert.match(output.text,/got:hello/);
  const list=await call(h,"list_processes");assert.match(list.text,new RegExp(String(pid)));
  await call(h,"read_process_output",{pid,timeout_ms:200});
  await call(h,"kill_process",{pid});
  await call(h,"force_terminate",{pid:2147483647},"failed");
  await h.closeDc();
  await call(h,"read_process_output",{pid},"failed");
  await h.setRemote(null);
  await assert.rejects(h.store.remote("client-a","list-dc",{}));
});
test("DC policy refuses unsafe paths, configuration mutation, arbitrary URLs and stale writes",async t=>{
  const {h,root,tmp}=await fixture(t);
  for(const [tool,args] of [
    ["set_config_value",{key:"allowedDirectories",value:[]}],["read_file",{path:"../secret.txt"}],["read_file",{path:"https://example.com",isUrl:true}],["read_file",{path:".env"}],["start_search",{path:".",pattern:"x",includeHidden:true}],["start_process",{command:"echo hi",shell:"/bin/custom"}],["kill_process",{pid:0}]
  ])await assert.rejects(request(h,tool,args));
  await fs.symlink(tmp,path.join(root,"link"));
  const j=await request(h,"list_directory",{path:"link"});
  await assert.rejects(h.previewDc(j.id));
  await fs.writeFile(path.join(root,"original.txt"),"one");
  const k=await request(h,"write_file",{path:"original.txt",content:"two"});
  const preview=await h.previewDc(k.id);
  await fs.writeFile(path.join(root,"original.txt"),"three");
  await assert.rejects(h.step(k.id,"run_dc",preview.hash));
  assert.equal(await fs.readFile(path.join(root,"original.txt"),"utf8"),"three");
  assert.equal(DC_NAMES.length,20);
});


test("native DC handles local PDF page operations without changing the original",async t=>{
  const {h,root}=await fixture(t);
  const {createRequire}=await import("node:module");
  const require=createRequire(path.join(runtimeDir,"package.json"));
  const {PDFDocument,StandardFonts}=require("pdf-lib");
  const pdf=await PDFDocument.create();
  const font=await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText("DC fixture page one",{x:50,y:700,font});
  pdf.addPage().drawText("DC fixture page two",{x:50,y:700,font});
  const original=await pdf.save();
  await fs.writeFile(path.join(root,"original.pdf"),original);
  await call(h,"write_pdf",{path:"original.pdf",outputPath:"result.pdf",content:JSON.stringify([{type:"delete",pageIndexes:[0]}])});
  const result=await PDFDocument.load(await fs.readFile(path.join(root,"result.pdf")));
  assert.equal(result.getPageCount(),1);
  assert.deepEqual(await fs.readFile(path.join(root,"original.pdf")),Buffer.from(original));
});
test("native DC reads and edits an Excel range using the actual handler",async t=>{
  const {h,root}=await fixture(t);
  const {createRequire}=await import("node:module");
  const require=createRequire(path.join(runtimeDir,"package.json"));
  const ExcelJS=require("exceljs");
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet("Sheet1");
  sheet.getCell("A1").value="before";
  await book.xlsx.writeFile(path.join(root,"fixture.xlsx"));
  assert.match((await call(h,"read_file",{path:"fixture.xlsx",sheet:"Sheet1",range:"A1:A1"})).text,/before/);
  await call(h,"edit_block",{file_path:"fixture.xlsx",range:"Sheet1!A1:A1",content:[["after"]]});
  const fresh=new ExcelJS.Workbook();
  await fresh.xlsx.readFile(path.join(root,"fixture.xlsx"));
  assert.equal(fresh.getWorksheet("Sheet1").getCell("A1").value,"after");
});
test("revoking the session shuts down the owned worker and clears process handles",async t=>{
  const {h}=await fixture(t);
  const started=await call(h,"start_process",{command:"sleep 30",timeout_ms:100});
  const {pid}=JSON.parse(started.structuredJson);
  assert.ok(pid>0);
  await h.setRemote(null);
  await assert.rejects(h.store.remote("client-a","list-dc",{}));
  await h.setRemote("client-b");
  const j=await h.store.remote("client-b","request-dc",{tool:"read_process_output",args:{pid},goal:"Check old handle"});
  const preview=await h.previewDc(j.id);
  assert.equal((await h.step(j.id,"run_dc",preview.hash)).phase,"failed");
  // The captured PID was started by this fixture. Do not terminate by name.
  for(let i=0;i<30;i++){
    try{process.kill(pid,0);}catch(e){if(e.code==="ESRCH")return;throw e;}
    await new Promise(r=>setTimeout(r,50));
  }
  assert.fail("Owned fixture process survived revocation");
});


test("completed process handles do not exhaust the active quota",async t=>{
  const {h}=await fixture(t);
  for(let i=0;i<20;i++){
    const result=await call(h,"start_process",{command:"pwd",timeout_ms:1000});
    assert.equal(JSON.parse(result.structuredJson).status,"finished");
  }
});

test("unpolled processes release capacity when they exit, without consuming output",async t=>{
  const {h,root}=await fixture(t);
  const pids=[];
  for(let i=0;i<16;i++){
    const r=await call(h,"start_process",{command:"while [ ! -f release ]; do sleep 0.1; done; printf 'finished-marker\\n'",timeout_ms:100});
    const state=JSON.parse(r.structuredJson);assert.notEqual(state.status,"finished");pids.push(state.pid);
  }
  const blocked=await call(h,"start_process",{command:"pwd"},"failed");
  assert.match(blocked.error,/16 active handles/);
  await fs.writeFile(path.join(root,"release"),"go");
  // Wait for the worker's exit events, but do not poll/read any process output.
  for(let i=0;i<30;i++){
    const status=await call(h,"list_sessions");
    if(!pids.some(pid=>status.text.includes(`PID: ${pid},`)))break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.match((await call(h,"start_process",{command:"pwd"})).text,/workspace/);
  const output=await call(h,"read_process_output",{pid:pids[0],timeout_ms:100});
  assert.match(output.text,/finished-marker/);
  await assert.rejects(request(h,"t3_owned_handle_status",{}));
});
test("completed searches release capacity even without result polling",async t=>{
  const {h,root}=await fixture(t);
  await fs.writeFile(path.join(root,"sample.txt"),"fixture-needle\n");
  let last;
  for(let i=0;i<20;i++){
    const r=await call(h,"start_search",{path:".",pattern:"fixture-needle",searchType:"content",literalSearch:true,timeout_ms:100});
    last=JSON.parse(r.structuredJson).sessionId;
  }
  const result=await call(h,"get_more_search_results",{sessionId:last});
  assert.match(result.text,/sample\.txt/);
});
