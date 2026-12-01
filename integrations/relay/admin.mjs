import { privateState, issue, revoke, readDevice } from "./registry.mjs";
import {issueUser,revokeUser,listUsers} from "./registry-sqlite.mjs";
import { domain } from "./protocol.mjs";
const folder=await privateState(process.env.RELAY_STATE ?? "/app/state");
const host=domain(process.env.RELAY_PUBLIC_HOST);
const [action,user]=process.argv.slice(2);
const multi=process.env.RELAY_MULTI_USER==="1";
if(multi){
  if(action==="pair"&&user){console.log("One-time enrollment code (5 minutes; enter only on the Mac):\n"+await issueUser(folder,host,user));}
  else if(action==="revoke"&&user){await revokeUser(folder,user);console.log("User enrollment revoked.");}
  else if(action==="status"&&!user){console.log(JSON.stringify(await listUsers(folder),null,2));}
  else throw Error("Usage: node admin.mjs pair USER|status|revoke USER");
}else
if(action==="pair") {
  const code=await issue(folder,host);
  console.log("One-time enrollment code (5 minutes; enter only on the Mac):\n"+code);
} else if(action==="revoke") {
  await revoke(folder);
  console.log("Device and unused enrollment code revoked.");
} else if(action==="status") {
  const d=await readDevice(folder);
  console.log(JSON.stringify(d ? {id:d.id,host:d.host,createdAt:d.createdAt,enrolled:true} : {enrolled:false},null,2));
} else throw new Error("Usage: node admin.mjs pair|status|revoke");
