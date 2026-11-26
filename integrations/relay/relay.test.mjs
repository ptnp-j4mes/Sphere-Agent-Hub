import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, chmod, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRelay } from "./relay.mjs";
import { connectDevice } from "./device.mjs";
import { issue, revoke, readDevice } from "./registry.mjs";
import { secret, domain, route } from "./protocol.mjs";

const host="test-relay.example.com";
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve(server.address().port)));
function call(port,target,{method="GET",headers={},body}={}){
  return new Promise((resolve,reject)=>{
    const request=http.request({host:"127.0.0.1",port,path:target,method,headers:{host,...headers}},response=>{
      const chunks=[];
      response.on("data",chunk=>chunks.push(chunk));
      response.on("end",()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks)}));
      response.on("error",reject);
    });
    request.on("error",reject);request.setTimeout(8000,()=>request.destroy(new Error("test timeout")));request.end(body);
  });
}
test("exact route and DNS validation",()=>{
  assert.equal(domain(host),host);
  for(const name of ["localhost","127.0.0.1","evil.example:443","https://example.com","example.com/path","-bad.example.com"])assert.throws(()=>domain(name));
  for(const target of ["/","/api/settings","/connect-agent","/oauth/mcp/decision","/mcp?token=a","/%6dcp","//mcp","/mcp/../api"])assert.equal(route("GET",target),false,target);
  assert.equal(route("GET","/oauth/mcp/authorize?client_id=x"),true);
  assert.equal(route("POST","/mcp"),true);
});
test("enrollment, authentication, streaming, header filtering, disconnect and revocation",async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),"t3-relay-test-"));
  await chmod(dir,0o700);t.after(()=>rm(dir,{recursive:true,force:true}));
  let count=0;
  let observed;
  const upstream=http.createServer((req,res)=>{
    observed={headers:req.headers,path:req.url};count++;
    if(req.url==="/mcp"&&req.method==="GET"){
      res.writeHead(200,{"content-type":"text/event-stream","mcp-session-id":"test-session","set-cookie":"secret=do-not-forward"});
      res.write("event: message\ndata: first\n\n");
      setTimeout(()=>res.end("data: second\n\n"),80);
      return;
    }
    if(req.url==="/mcp"&&req.method==="POST"){
      const chunks=[];req.on("data",x=>chunks.push(x));req.on("end",()=>{
        res.writeHead(200,{"content-type":"application/json"});res.end(Buffer.concat(chunks));
      });return;
    }
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({issuer:"https://"+host}));
  });
  const upstreamPort=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
  const relay=await createRelay({host,state:dir,port:0,logger:()=>{}});
  t.after(()=>relay.close());
  const port=relay.port;
  assert.equal((await call(port,"/mcp")).status,503);
  assert.equal((await call(port,"/api/settings")).status,404);
  assert.equal((await call(port,"/mcp",{headers:{host:"bad.example.com"}})).status,421);
  const code=await issue(dir,host);
  assert.equal((await call(port,"/device/pair",{method:"POST",body:JSON.stringify({code:secret()})})).status,403);
  const paired=await call(port,"/device/pair",{method:"POST",body:JSON.stringify({code})});
  assert.equal(paired.status,200);
  const credential=JSON.parse(paired.body);
  assert.equal(credential.host,host);
  assert.equal((await call(port,"/device/pair",{method:"POST",body:JSON.stringify({code})})).status,403);
  const registry=await readFile(path.join(dir,"device.json"),"utf8");
  assert.ok(!registry.includes(credential.key));
  assert.ok(!registry.includes(code));
  assert.ok(await readDevice(dir));
  const opts={localPort:upstreamPort,relayURL:"ws://127.0.0.1:"+port+"/device/connect",allowTestLoopback:true};
  const bad=connectDevice({...opts,credential:{...credential,key:secret()}});
  await assert.rejects(bad.ready);await bad.done;
  const device=connectDevice({...opts,credential});await device.ready;
  t.after(()=>{device.close();return device.done;});
  assert.equal((await call(port,"/readyz")).status,200);
  const second=connectDevice({...opts,credential});await assert.rejects(second.ready);await second.done;
  const body=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",padding:"a".repeat(100000)});
  const result=await call(port,"/mcp",{method:"POST",headers:{authorization:"Bearer oauth-fixture","content-type":"application/json","x-forwarded-host":"bad.example.com",cookie:"secret=not-forwarded"},body});
  assert.equal(result.status,200);assert.equal(result.body.toString(),body);
  assert.equal(observed.headers.authorization,"Bearer oauth-fixture");
  assert.equal(observed.headers.host,host);assert.equal(observed.headers.cookie,undefined);assert.equal(observed.headers["x-forwarded-host"],undefined);
  const streamed=await call(port,"/mcp",{headers:{accept:"text/event-stream","mcp-session-id":"test-session"}});
  assert.equal(streamed.status,200);assert.equal(streamed.headers["mcp-session-id"],"test-session");assert.equal(streamed.headers["set-cookie"],undefined);
  assert.equal(streamed.body.toString(),"event: message\ndata: first\n\ndata: second\n\n");
  const responses=await Promise.all(Array.from({length:4},()=>call(port,"/.well-known/oauth-authorization-server")));
  assert.ok(responses.every(r=>r.status===200));
  await revoke(dir);
  const before=count;
  assert.equal((await call(port,"/mcp")).status,503);
  assert.equal(count,before);
  await device.done;
  const revoked=connectDevice({...opts,credential});await assert.rejects(revoked.ready);await revoked.done;
});
