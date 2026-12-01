// Test-only native desktop controller and actual reverse relay on loopback.
// No external server, developer account, or real T3 user state is used.
import { createRelay } from "./relay.mjs";
import { issue, enroll } from "./registry.mjs";
import {issueUser,enrollUser} from "./registry-sqlite.mjs";
import { connectDevice } from "./device.mjs";
import { createNativeController } from "./native-controller.mjs";
import { createNativeGateway, privateFolder, atomicJSON } from "./native-gateway.mjs";
import path from "node:path";
const [host,root,backendPort,mode]=process.argv.slice(2);
const multiUser=mode==="scoped";
const state=path.join(root,"native-relay-state");
const folder=path.join(root,"agent-hub","relay");
await privateFolder(state);await privateFolder(folder);
const relay=await createRelay({host,state,port:0,logger:()=>{},multiUser});
const code=await (multiUser?issueUser(state,host,"user01"):issue(state,host));
const credential=await (multiUser?enrollUser(state,host,code):enroll(state,host,code));
await atomicJSON(path.join(folder,"credential.json"),credential);
let gateway;
const createController=()=>createNativeController({
  baseDir:root,backend:async()=>"http://127.0.0.1:"+backendPort+"/",
  bearer:async()=>{throw new Error("Fixture does not mint admin sessions");},
  connect:opts=>connectDevice({...opts,relayURL:"ws://127.0.0.1:"+relay.port+"/device/connect",allowTestLoopback:true}),
  makeGateway:async opts=>(gateway=await createNativeGateway(opts)),
});
// Exercise the same persisted opt-in used by the native app, not a manual CLI.
const enrollmentController=await createController();
await enrollmentController.setAutoStart(true);
await enrollmentController.close();
const controller=await createController();
if(!controller.state().autoStart)throw Error("Startup preference was not persisted");
await controller.startOnLaunch();
const deadline=Date.now()+10000;
while(controller.state().phase!=="connected"&&Date.now()<deadline)await new Promise(r=>setTimeout(r,30));
if(controller.state().phase!=="connected")throw new Error("Native controller failed to connect");
console.log(JSON.stringify({relayPort:relay.port,approvalPort:gateway.approvalPort,publicPort:gateway.publicPort,scope:credential.scope??""}));
for(const signal of ["SIGTERM","SIGINT"])process.once(signal,async()=>{
  await controller.close();await relay.close();process.exit(0);
});
