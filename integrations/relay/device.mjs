/** Reverse connection to the self-hosted relay. No local listening socket. */
import http from "node:http";
import { readFile, lstat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { MAX_FRAME, MAX_BODY, MAX_CHUNK, MAX_PENDING, TIMEOUT, domain, route, validSecret, tenantScope, filterHeaders, decodeBody } from "./protocol.mjs";

export async function readCredential(file) {
  const st=await lstat(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>16384||(st.mode&0o077)||
      (process.getuid&&st.uid!==process.getuid()))throw new Error("Unsafe device credential file");
  const d=JSON.parse(await readFile(file,"utf8"));
  if(!validSecret(d.key)||typeof d.id!=="string"||!d.id)throw new Error("Invalid device credential");
  domain(d.host);
  if(d.scope!==undefined)tenantScope(d.scope);
  return d;
}

/** A single authenticated reverse link. The only upstream is the narrow
 * T3 OAuth/MCP gateway on loopback; the relay cannot select a host or port.
 * The local gateway continues to authenticate all MCP users. */
export function connectDevice({credential,localPort=43976,relayURL,allowTestLoopback=false,onEvent=()=>{}}) {
  const host=domain(credential.host);
  if(!validSecret(credential.key))throw new Error("Invalid credential");
  if(!Number.isInteger(localPort)||localPort<1||localPort>65535)throw new Error("Invalid local port");
  const url=new URL(relayURL??"wss://"+host+"/device/connect");
  if(url.pathname!=="/device/connect"||url.search||url.hash||url.username||url.password||
     (!(url.protocol==="wss:"&&url.host===host)&&!(allowTestLoopback&&url.protocol==="ws:"&&url.hostname==="127.0.0.1")))throw new Error("Refusing insecure or unexpected relay URL");
  const pending=new Map();
  const ws=new WebSocket(url,{headers:{Host:host,Authorization:"Bearer "+credential.key},maxPayload:MAX_FRAME,
     perMessageDeflate:false,handshakeTimeout:10000,followRedirects:false,rejectUnauthorized:true});
  const send=m=>{if(ws.readyState!==WebSocket.OPEN)throw new Error("Relay disconnected");ws.send(JSON.stringify(m));};
  let connected=false;
  let settled=false;
  let openResolve,openReject;
  const ready=new Promise((resolve,reject)=>{openResolve=resolve;openReject=reject;});
  let doneResolve;
  const done=new Promise(resolve=>{doneResolve=resolve;});
  function stopJob(id) {
    const p=pending.get(id);if(!p)return;
    pending.delete(id);clearTimeout(p.timer);
    p.request?.destroy();p.response?.destroy();
    p.ack?.reject(new Error("Request cancelled"));
  }
  function errorJob(id) {
    if(!pending.has(id))return;
    try{send({type:"error",id});}catch{}
    stopJob(id);
  }
  async function stream(id,p,response) {
    try{
      if(pending.get(id)!==p){response.destroy();return;}
      p.response=response;
      send({type:"head",id,status:response.statusCode,headers:filterHeaders(response.headers,"response")});
      let seq=0;
      for await(const chunk of response){
        for(let offset=0;offset<chunk.length;offset+=MAX_CHUNK){
          if(pending.get(id)!==p)return;
          const bytes=chunk.subarray(offset,offset+MAX_CHUNK);
          await new Promise((resolve,reject)=>{
            p.ack={seq,resolve,reject};
            try{send({type:"data",id,seq,body:bytes.toString("base64")});}catch(e){reject(e);}
          });
          seq++;
        }
      }
      if(pending.get(id)!==p)return;
      send({type:"end",id});
      pending.delete(id);clearTimeout(p.timer);
    }catch{errorJob(id);}
  }
  ws.on("open",()=>{connected=true;settled=true;openResolve();onEvent("connected");});
  ws.on("message",raw=>{
    try {
      const m=JSON.parse(raw.toString());
      if(!m||typeof m.id!=="string"||!/^[a-f0-9-]{36}$/.test(m.id))throw new Error("Invalid frame");
      if(m.type==="cancel"){stopJob(m.id);return;}
      if(m.type==="ack"){
        const p=pending.get(m.id);
        if(!p)return;
        if(!p.ack||p.ack.seq!==m.seq)throw new Error("Unexpected acknowledgement");
        const ack=p.ack;p.ack=null;ack.resolve();return;
      }
      if(m.type!=="request"||pending.has(m.id)||!route(m.method,m.path))throw new Error("Invalid request");
      if(pending.size>=MAX_PENDING){send({type:"error",id:m.id});return;}
      const body=decodeBody(m.body,MAX_BODY);
      if(m.method!=="POST"&&body.length)throw new Error("Unexpected body");
      const headers=filterHeaders(m.headers,"request");
      // Never forward the relay's pairing credential to T3; only the request's
      // OAuth Authorization header goes through to the local MCP gateway.
      headers.host=host;
      if(m.method==="POST")headers["content-length"]=String(body.length);
      const p={request:null,response:null,ack:null,timer:null};
      pending.set(m.id,p);
      p.timer=setTimeout(()=>errorJob(m.id),TIMEOUT);p.timer.unref();
      const upstream=http.request({hostname:"127.0.0.1",port:localPort,method:m.method,path:m.path,headers,agent:false},
        response=>{void stream(m.id,p,response);});
      p.request=upstream;upstream.on("error",()=>errorJob(m.id));
      upstream.end(body);
    }catch{ws.close(1008,"Invalid relay frame");}
  });
  ws.on("error",()=>{if(!settled){settled=true;openReject(new Error("Relay connection failed"));}});
  ws.on("close",()=>{
    if(!settled){settled=true;openReject(new Error("Relay refused connection"));}
    for(const id of pending.keys())stopJob(id);
    onEvent(connected?"disconnected":"unavailable");doneResolve();
  });
  return {ready,done,close:()=>{ws.terminate();}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const credential=await readCredential(process.argv[2]);
  const localPort=Number(process.argv[3]??43976);
  let stopping=false,link=null;
  for(const signal of ["SIGTERM","SIGINT"])process.once(signal,()=>{stopping=true;link?.close();});
  // Reconnect is transport-only. Interrupted MCP operations are never replayed.
  let delay=1000;
  while(!stopping){
    link=connectDevice({credential,localPort,onEvent:event=>console.log("T3 Relay device: "+event)});
    try{await link.ready;delay=1000;}catch{}
    await link.done;
    if(stopping)break;
    await new Promise(resolve=>setTimeout(resolve,delay));
    delay=Math.min(delay*2,30000);
  }
}
