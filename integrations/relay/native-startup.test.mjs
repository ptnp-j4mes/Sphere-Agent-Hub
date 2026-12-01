import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { createNativeController } from "./native-controller.mjs";
import { privateFolder, atomicJSON } from "./native-gateway.mjs";
import { createRelay } from "./relay.mjs";
import { issue, enroll } from "./registry.mjs";
import { issueUser,enrollUser } from "./registry-sqlite.mjs";
import { connectDevice } from "./device.mjs";

const host="startup-fixture.example.com";
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function fixture(t,multiUser=false){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"t3-startup-")));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const folder=path.join(root,"agent-hub","relay"),registry=path.join(root,"registry");
  await privateFolder(folder);await privateFolder(registry);
  const relay=await createRelay({host,state:registry,port:0,logger:()=>{},multiUser});
  const code=await (multiUser?issueUser(registry,host,"user01"):issue(registry,host));
  const credential=await (multiUser?enrollUser(registry,host,code):enroll(registry,host,code));
  await atomicJSON(path.join(folder,"credential.json"),credential);
  const backend=http.createServer((_req,res)=>{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({issuer:"https://"+host,authorization_endpoint:"https://"+host+"/oauth/mcp/authorize",token_endpoint:"https://"+host+"/oauth/mcp/token",registration_endpoint:"https://"+host+"/oauth/mcp/register"}));});
  await new Promise(resolve=>backend.listen(0,"127.0.0.1",resolve));
  let ready=true,connections=0,lastLink;
  const controllers=[];
  const create=async()=>{
    const c=await createNativeController({
      baseDir:root,
      backend:async()=>{if(!ready)throw Error("T3 booting");return "http://127.0.0.1:"+backend.address().port+"/";},
      bearer:async()=>{assert.fail("Startup must not mint OAuth tokens");},
      connect:opts=>{connections++;return lastLink=connectDevice({...opts,relayURL:"ws://127.0.0.1:"+relay.port+"/device/connect",allowTestLoopback:true});}
    });
    controllers.push(c);return c;
  };
  t.after(async()=>{for(const c of controllers.reverse())await c.close();await relay.close();await new Promise(r=>backend.close(r));});
  async function connected(c){const deadline=Date.now()+5000;while(c.state().phase!=="connected"&&Date.now()<deadline)await delay(25);assert.equal(c.state().phase,"connected");}
  return {create,folder,credential,ready:v=>{ready=v;},connections:()=>connections,disconnect:()=>lastLink?.close(),connected};
}

test("startup is off by default; local opt-in reconnects after primary backend starts",async t=>{
  const f=await fixture(t);
  const first=await f.create();
  assert.equal(first.state().autoStart,false);
  await first.startOnLaunch();assert.equal(f.connections(),0);
  await first.setAutoStart(true);assert.equal(first.state().autoStart,true);
  await first.close();
  f.ready(false);
  const second=await f.create();assert.equal(second.state().autoStart,true);
  const boot=second.startOnLaunch();
  await delay(50);
  assert.equal(second.state().phase,"waiting-for-backend");assert.equal(f.connections(),0);
  f.ready(true);await boot;await f.connected(second);
  assert.equal(f.connections(),1);
  await second.stop();assert.equal(second.state().autoStart,false);assert.equal(second.state().phase,"stopped");
  await second.close();
  const third=await f.create();await third.startOnLaunch();assert.equal(f.connections(),1);assert.equal(third.state().autoStart,false);
});

test("quit during startup cancels connection and preserves explicit preference",async t=>{
  const f=await fixture(t);
  const c=await f.create();await c.setAutoStart(true);
  f.ready(false);const boot=c.startOnLaunch();
  await delay(40);await c.close();await boot;
  f.ready(true);assert.equal(f.connections(),0);
  const d=await f.create();assert.equal(d.state().autoStart,true);
  await d.startOnLaunch();await f.connected(d);await d.close();
  assert.equal(f.connections(),1);
});

test("stale or corrupt auto-start preference is fail-closed",async t=>{
  const f=await fixture(t);
  const c=await f.create();await c.setAutoStart(true);await c.close();
  const file=path.join(f.folder,"auto-start.json");
  await atomicJSON(file,{version:1,enabled:true,host:"different.example.com",id:f.credential.id});
  const d=await f.create();assert.equal(d.state().autoStart,false);await d.startOnLaunch();
  await atomicJSON(file,{version:1,enabled:true,host,id:"different-id"});
  const e=await f.create();assert.equal(e.state().autoStart,false);
  await fs.writeFile(file,"invalid JSON",{mode:0o600});
  const g=await f.create();assert.equal(g.state().autoStart,false);assert.ok(g.state().startupError);
  assert.equal(f.connections(),0);
});

test("scoped native controller reconnects automatically and preserves the enrolled route",async t=>{
  const f=await fixture(t,true);
  const c=await f.create();
  await c.setAutoStart(true);
  await c.startOnLaunch();await f.connected(c);
  const url=c.state().mcpUrl;
  assert.equal(url,"https://"+host+f.credential.scope);
  assert.equal(f.connections(),1);
  f.disconnect();
  const deadline=Date.now()+5000;
  while((f.connections()<2||c.state().phase!=="connected")&&Date.now()<deadline)await delay(25);
  assert.equal(c.state().phase,"connected");assert.equal(f.connections(),2);
  assert.equal(c.state().mcpUrl,url);
  await c.close();
  const d=await f.create();assert.equal(d.state().autoStart,true);assert.equal(d.state().mcpUrl,url);
  await d.startOnLaunch();await f.connected(d);assert.equal(f.connections(),3);
});
