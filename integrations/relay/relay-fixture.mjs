// Test-only: connect both ends on loopback; no external network.
import { createRelay } from "./relay.mjs";
import { issue, enroll } from "./registry.mjs";
import { connectDevice } from "./device.mjs";
const [host,state,localPort]=process.argv.slice(2);
const relay=await createRelay({host,state,port:0,logger:()=>{}});
const code=await issue(state,host);
const credential=await enroll(state,host,code);
const device=connectDevice({credential,localPort:Number(localPort),relayURL:"ws://127.0.0.1:"+relay.port+"/device/connect",allowTestLoopback:true});
await device.ready;
console.log("READY "+relay.port);
for(const signal of ["SIGTERM","SIGINT"])process.once(signal,async()=>{
  device.close();await device.done;await relay.close();process.exit(0);
});
