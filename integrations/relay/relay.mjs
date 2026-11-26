import http from "node:http";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { MAX_BODY, MAX_FRAME, MAX_CHUNK, MAX_PENDING, TIMEOUT, domain, route, filterHeaders, decodeBody } from "./protocol.mjs";
import { privateState, enroll, authenticate } from "./registry.mjs";

const log = (event, extra={}) => console.log(JSON.stringify({time:new Date().toISOString(),event,...extra}));
const send=(ws,message)=>{if(ws.readyState!==WebSocket.OPEN)throw new Error("Device disconnected");ws.send(JSON.stringify(message));};
function reply(res,status,body,headers={}) {
  if(res.destroyed)return;
  res.writeHead(status,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff",...headers});
  res.end(body);
}
async function body(req,limit=MAX_BODY) {
  const chunks=[];let bytes=0;
  const size=req.headers["content-length"];
  if(size!==undefined&&(!/^\d+$/.test(size)||Number(size)>limit))throw new Error("Body too large");
  for await(const chunk of req){bytes+=chunk.length;if(bytes>limit)throw new Error("Body too large");chunks.push(chunk);}
  return Buffer.concat(chunks);
}
function bearer(req) {
  const h=req.headers.authorization;
  return typeof h==="string"&&h.startsWith("Bearer ") ? h.slice(7):"";
}
export async function createRelay({host,state,listen="127.0.0.1",port=44080,logger=log}) {
  host=domain(host);
  await privateState(state);
  let active=null, pairing=false;
  const pending=new Map();
  const rates=new Map();
  const wss=new WebSocketServer({noServer:true, maxPayload:MAX_FRAME, perMessageDeflate:false});
  function rate(key,max) {
    const now=Date.now();
    let item=rates.get(key);
    if(!item||now>=item.until){item={until:now+60_000,count:0};rates.set(key,item);}
    return ++item.count<=max;
  }
  function finish(id,why,notify=true) {
    const p=pending.get(id);if(!p)return;
    pending.delete(id);clearTimeout(p.timer);
    if(notify)try{send(p.ws,{type:"cancel",id});}catch{}
    if(!p.res.writableEnded&&!p.res.destroyed){
      if(p.res.headersSent)p.res.destroy();
      else reply(p.res,why==="timeout"?504:503,"Device request interrupted",{"retry-after":"3"});
    }
    logger("request_end",{id,route:p.path.split("?")[0],outcome:why});
  }
  function disconnect(ws) {
    if(active?.ws===ws){active=null;logger("device_offline");}
    for(const [id,p] of pending)if(p.ws===ws)finish(id,"disconnected",false);
  }
  async function stillAuthorized() {
    const a=active;
    if(!a)return false;
    const d=await authenticate(state,host,a.key);
    if(!d||d.id!==a.id||a.ws.readyState!==WebSocket.OPEN){a.ws.terminate();return false;}
    return active===a;
  }
  wss.on("connection",(ws,req,d)=>{
    const key=bearer(req);
    if(active){ws.close(1008,"device already connected");return;}
    active={ws,id:d.id,key,alive:true};
    logger("device_online",{id:d.id});
    ws.on("pong",()=>{if(active?.ws===ws)active.alive=true;});
    ws.on("error",()=>disconnect(ws));
    ws.on("close",()=>disconnect(ws));
    ws.on("message",raw=>{
      let m;try{
        m=JSON.parse(raw.toString());
        const p=pending.get(m.id);
        if(!p||p.ws!==ws)return;
        if(m.type==="head"){
          if(p.head||!Number.isInteger(m.status)||m.status<200||m.status>599)throw new Error("Invalid response");
          p.head=true;
          const headers=filterHeaders(m.headers,"response");
          // Authentication responses and streamed messages are never cached.
          headers["cache-control"]="no-store";
          p.res.writeHead(m.status,headers);
          p.res.flushHeaders();
        } else if(m.type==="data"){
          if(!p.head||p.waiting||m.seq!==p.seq)throw new Error("Invalid stream sequence");
          const chunk=decodeBody(m.body,MAX_CHUNK);
          p.waiting=true;
          p.res.write(chunk,()=>{
            if(pending.get(m.id)!==p)return;
            p.waiting=false;p.seq++;
            try{send(ws,{type:"ack",id:m.id,seq:m.seq});}catch{finish(m.id,"disconnected",false);}
          });
        } else if(m.type==="end"){
          if(!p.head||p.waiting)throw new Error("Invalid stream end");
          pending.delete(m.id);clearTimeout(p.timer);p.res.end();
          logger("request_end",{id:m.id,route:p.path.split("?")[0],outcome:"completed"});
        } else if(m.type==="error")finish(m.id,"device_error",false);
        else throw new Error("Invalid frame");
      }catch{ws.close(1008,"invalid protocol frame");}
    });
  });
  const heartbeat=setInterval(async()=>{
    const a=active;if(!a)return;
    try {
      if(!a.alive||!await stillAuthorized()){a.ws.terminate();return;}
      if(active!==a)return;
      a.alive=false;a.ws.ping();
    }catch{a.ws.terminate();}
  },10_000);heartbeat.unref();
  const server=http.createServer({maxHeaderSize:32*1024,requestTimeout:20_000,headersTimeout:10_000},async(req,res)=>{
    try {
      const target=req.url??"",method=req.method??"";
      if(target==="/healthz"&&method==="GET")return reply(res,200,"ok");
      if(req.headers.host!==host)return reply(res,421,"Host not allowed");
      if(target==="/readyz"&&method==="GET"){
        const ready=await stillAuthorized();
        return reply(res,ready?200:503,ready?"device online":"device offline");
      }
      if(target==="/device/pair"&&method==="POST"){
        if(!rate("pair",12)||pairing)return reply(res,429,"Try again later",{"retry-after":"60"});
        pairing=true;
        try{
          const input=JSON.parse((await body(req,4096)).toString());
          const credential=await enroll(state,host,input.code);
          if(!credential)return reply(res,403,"Pairing refused");
          logger("device_enrolled",{id:credential.id});
          return reply(res,200,JSON.stringify(credential),{"content-type":"application/json"});
        }finally{pairing=false;}
      }
      if(!route(method,target))return reply(res,404,"Not exposed");
      const key=target.split("?")[0];
      if(!rate(key,key==="/mcp"?600:60))return reply(res,429,"Try again later",{"retry-after":"60"});
      if(pending.size>=MAX_PENDING||!await stillAuthorized())return reply(res,503,"Device unavailable",{"retry-after":"3"});
      const a=active;
      const headers=filterHeaders(req.headers,"request");
      const payload=method==="POST"?await body(req):Buffer.alloc(0);
      if(active!==a||pending.size>=MAX_PENDING||!await stillAuthorized())return reply(res,503,"Device unavailable",{"retry-after":"3"});
      const id=randomUUID();
      const timer=setTimeout(()=>finish(id,"timeout"),TIMEOUT);timer.unref();
      pending.set(id,{res,ws:a.ws,path:target,timer,head:false,seq:0,waiting:false});
      res.on("close",()=>finish(id,"client_closed"));
      logger("request_start",{id,route:key,method});
      try{send(a.ws,{type:"request",id,method,path:target,headers,body:payload.toString("base64")});}
      catch{finish(id,"disconnected",false);}
    }catch{if(!res.headersSent)reply(res,400,"Request refused");else res.destroy();}
  });
  server.on("upgrade",async(req,socket,head)=>{
    socket.on("error",()=>{});
    const refuse=(status="401 Unauthorized")=>{socket.end("HTTP/1.1 "+status+"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");};
    try{
      if(req.url!=="/device/connect"||req.headers.host!==host||req.headers.origin||!rate("upgrade",30))return refuse();
      const device=await authenticate(state,host,bearer(req));
      if(!device)return refuse();
      if(active)return refuse("409 Conflict");
      wss.handleUpgrade(req,socket,head,ws=>wss.emit("connection",ws,req,device));
    }catch{refuse();}
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,listen,resolve);});
  return {port:server.address().port,close:async()=>{
    clearInterval(heartbeat);for(const ws of wss.clients)ws.terminate();
    for(const id of pending.keys())finish(id,"shutdown",false);
    await new Promise(resolve=>server.close(resolve));wss.close();
  }};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const relay=await createRelay({host:process.env.RELAY_PUBLIC_HOST,state:process.env.RELAY_STATE??"/app/state",
    listen:process.env.RELAY_LISTEN??"0.0.0.0",port:Number(process.env.RELAY_PORT??44080)});
  log("relay_started",{port:relay.port});
  for(const signal of ["SIGTERM","SIGINT"])process.once(signal,async()=>{await relay.close();process.exit(0);});
}
