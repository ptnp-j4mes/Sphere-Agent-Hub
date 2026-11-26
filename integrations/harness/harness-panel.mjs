import { BrowserWindow,ipcMain,dialog,safeStorage } from "electron";
import path from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";
import { createHarness } from "./controller.mjs";
import { claudeRuntime } from "./models.mjs";
import {readLines,replaceExact} from "./commander/engine.mjs";
import { loopbackPort } from "../remote/native-gateway.mjs";
const here=path.dirname(fileURLToPath(import.meta.url));
const url=pathToFileURL(path.join(here,"harness.html")).href;
const channel="t3-standalone-harness:action";
export function createHarnessPanel(options){
  let controller=null,loading=null,window=null,disposed=false,registered=false,selectedRoot=null;
  const runtimeDir=path.join(options.baseDir,"agent-hub","claude-runtime");
  const get=()=>controller?Promise.resolve(controller):loading??(loading=createHarness({
    folder:path.join(options.baseDir,"agent-hub","harness"),runtimeDir,
    seal:key=>{if(typeof key!=="string"||key.length>4096||!safeStorage.isEncryptionAvailable())throw Error("Secure storage unavailable");return safeStorage.encryptString(key).toString("base64");},
    unseal:value=>safeStorage.decryptString(Buffer.from(value,"base64"))
  }).then(c=>(controller=c)).finally(()=>{loading=null;}));
  async function clients(){
    const port=loopbackPort(await options.backend());
    const bearer=await options.bearer();
    const res=await fetch("http://127.0.0.1:"+port+"/api/auth/clients",{headers:{authorization:"Bearer "+bearer},redirect:"error",signal:AbortSignal.timeout(10000)});
    if(!res.ok)throw Error("Cannot load MCP sessions");
    const rows=await res.json();
    if(!Array.isArray(rows))throw Error("Unexpected session response");
    return rows.filter(s=>s.subject==="mcp-client"&&Date.parse(s.expiresAt)>Date.now()).map(s=>({id:s.sessionId,label:s.client?.label??"MCP client"}));
  }
  const confirm=async(message,detail,button="Approve")=>(await dialog.showMessageBox(window,{type:"warning",message,detail,buttons:["Cancel",button],defaultId:0,cancelId:0})).response===1;
  async function initialize(){
    if(disposed)throw Error("Harness is closing");
    const line=readLines("runtime\nready",{offset:1,length:1});
    if(line.text!=="ready"||replaceExact("ready","ready","ok")!=="ok")throw Error("Commander core failed self-check");
    // Loads the native engine and creates the private journal while the app
    // starts, even if no Harness or Remote window is ever opened.
    await get();
  }
  async function open(){
    if(disposed)throw Error("Harness is closing");
    await initialize();
    if(window&&!window.isDestroyed()){window.show();window.focus();return;}
    window=new BrowserWindow({title:"T3 Agent Hub - Standalone Harness",width:1000,height:820,minWidth:730,minHeight:600,show:false,
      webPreferences:{preload:path.join(here,"harness-preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false,partition:"t3-standalone-harness"}});
    const w=window;
    w.webContents.session.setPermissionRequestHandler((_wc,_p,cb)=>cb(false));
    w.webContents.session.setPermissionCheckHandler(()=>false);
    w.webContents.setWindowOpenHandler(()=>({action:"deny"}));
    w.webContents.on("will-navigate",e=>e.preventDefault());w.webContents.on("will-redirect",e=>e.preventDefault());
    if(!registered){
      ipcMain.handle(channel,async(e,action,input)=>{
        if(disposed||!window||window.isDestroyed()||e.sender!==window.webContents||e.senderFrame!==window.webContents.mainFrame||e.senderFrame.url!==url)throw Error("Unauthorized harness panel");
        const c=await get();
        try{
          if(action==="status")return {ok:true,state:await c.status()};
          if(action==="pick"){
            const r=await dialog.showOpenDialog(window,{properties:["openDirectory"]});
            if(!r.canceled&&r.filePaths.length===1)selectedRoot=r.filePaths[0];
            return {ok:true,root:selectedRoot};
          }
          if(action==="configure"){
            const previous=(await c.status()).config;
            const root=selectedRoot??previous?.root;
            if(!root)throw Error("Choose a dedicated workspace");
            if(!await confirm("Save runtime and workspace?",root+"\n"+input.provider+(input.provider==="mcp-driven"?"\nNo model API or login. A separately granted MCP client can browse eligible filenames.":" / "+input.model+"\nOnly explicitly approved files will be sent to the selected model endpoint."),"Save profile"))return {ok:true,state:await c.status()};
            await c.configure({root,provider:input.provider,model:input.model,key:input.key});selectedRoot=null;
          }else if(action==="sdk-status"){
            try{await claudeRuntime(runtimeDir);return {ok:true,ready:true};}catch{return {ok:true,ready:false};}
          }else if(action==="clients")return {ok:true,clients:await clients()};
          else if(action==="grant"){
            const chosen=(await clients()).find(s=>s.id===input.id);
            if(!chosen)throw Error("Session unavailable");
            const cfg=(await c.status()).config;
            const scope=cfg?.provider==="mcp-driven"?"\nMay browse eligible filenames within the selected workspace, queue tasks, read snapshots you approve, and submit plans/proposals. Cannot approve disclosures or apply edits.":"\nMay queue one-file tasks and see their status. Cannot approve model calls or file writes.";
            if(await confirm("Grant remote harness access?",chosen.label+"\nWorkspace: "+(cfg?.root??"Not configured")+scope,"Grant access"))await c.setRemote(chosen.id);
          }else if(action==="revoke")await c.setRemote(null);
          else if(action==="create"){
            const cfg=(await c.status()).config;
            if(cfg?.provider==="mcp-driven"&&!await confirm("Queue task for the granted MCP client?","The client will see the filename and task goal. File contents require separate approval.\n"+input.file+"\n"+input.goal,"Queue task"))return {ok:true,state:await c.status()};
            const j=await c.create(input);return {ok:true,job:j,state:await c.status()};
          }
          else if(action==="get")return {ok:true,job:await c.store.get(input.id)};
          else if(action==="cancel"){c.cancel();}
          else if(action==="share"){
            const j=await c.store.get(input.id);
            if(await confirm("Share this result with the requesting MCP client?",String(j.summary??""),"Share summary"))await c.share(input.id);
          }else if(action==="step"){
            const j=await c.store.get(input.id),cfg=(await c.status()).config;
            const detail="Workspace: "+j.root+"\nFile: "+j.file+"\nTask: "+j.goal;
            if(j.mode==="mcp-driven"&&input.action==="release"){
              if(input.expectedHash!==j.originalHash)throw Error("Snapshot changed; reopen review");
              if(!await confirm("Share this reviewed source snapshot with ChatGPT?",detail+"\nSHA256: "+j.originalHash+"\nThe approved MCP client will receive the exact source text. Confirm that it contains no restricted information.","Share snapshot"))return {ok:true,job:j,state:await c.status()};
            }else if(j.mode==="mcp-driven"&&input.action==="generate"){
              if(input.expectedHash!==j.planHash)throw Error("Plan changed; reopen review");
              if(!await confirm("Approve the reviewed plan?",detail+"\nPlan SHA256: "+j.planHash+"\nThe MCP client may submit its proposal. No file is modified.","Approve plan"))return {ok:true,job:j,state:await c.status()};
            }else if((input.action==="plan"||input.action==="generate")&&j.mode!=="mcp-driven"){
              if(!await confirm(input.action==="plan"?"Send selected file to the model?":"Approve plan and run model?",detail+"\nEndpoint: "+cfg?.provider+" / "+cfg?.model,"Run stage"))return {ok:true,job:j,state:await c.status()};
            }else if(input.action==="apply"){
              if(j.mode==="mcp-driven"&&input.expectedHash!==j.proposedHash)throw Error("Proposal changed; reopen review");
              if(!await confirm("Apply the reviewed replacement?",detail+"\nSHA256: "+j.proposedHash+"\nPassed gate: "+j.gate?.name+"\nNo project-wide tests are implied.","Apply exact change"))return {ok:true,job:j,state:await c.status()};
            }else if(input.action==="reject"){
              if(!await confirm("Reject this task?",detail,"Reject"))return {ok:true,job:j,state:await c.status()};
            }
            const result=await c.step(input.id,input.action);
            return {ok:true,job:result,state:await c.status()};
          }else throw Error("Unsupported operation");
          return {ok:true,state:await c.status()};
        }catch{
          return {ok:false,message:"Operation refused or failed. Check the workspace, model profile, session grant and current job stage."};
        }
      });registered=true;
    }
    w.on("closed",()=>{if(window===w)window=null;});
    w.once("ready-to-show",()=>{if(!w.isDestroyed())w.show();});
    await w.loadFile(path.join(here,"harness.html"));
  }
  return {open,initialize,close:async()=>{disposed=true;if(registered){ipcMain.removeHandler(channel);registered=false;}if(window&&!window.isDestroyed())window.destroy();if(loading)await loading.catch(()=>{});if(controller)await controller.close();}};
}
