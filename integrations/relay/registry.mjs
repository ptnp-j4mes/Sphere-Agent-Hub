import { lstat, mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digest, matches, secret, domain } from "./protocol.mjs";

export async function privateState(folder) {
  if (!path.isAbsolute(folder)) throw new Error("State path must be absolute");
  await mkdir(folder, { recursive:true, mode:0o700 });
  const st=await lstat(folder);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error("Relay state must be private and owned by its service user");
  return folder;
}
async function read(folder,name) {
  const file=path.join(folder,name);
  try {
    const st=await lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink!==1 || st.size>16384 || (st.mode & 0o077) || (process.getuid && st.uid!==process.getuid())) throw new Error("Invalid registry record");
    return JSON.parse(await readFile(file,"utf8"));
  } catch(e) { if(e.code==="ENOENT")return null; throw e; }
}
async function replace(folder,name,value) {
  const tmp=path.join(folder,".new-"+randomUUID());
  try {
    await writeFile(tmp,JSON.stringify(value),{mode:0o600,flag:"wx"});
    await rename(tmp,path.join(folder,name));
  } finally { await unlink(tmp).catch(()=>{}); }
}
const remove=(folder,name)=>unlink(path.join(folder,name)).catch(e=>{if(e.code!=="ENOENT")throw e;});
export const readDevice=folder=>read(folder,"device.json");
export async function issue(folder,host) {
  domain(host);
  return locked(folder,async()=>{
    if(await readDevice(folder))throw new Error("A device is already enrolled; revoke it before issuing a new code");
    const code=secret();
    await replace(folder,"pair.json",{hash:digest(code),host,expires:Date.now()+5*60_000});
    return code;
  });
}
// Exclusive lock serializes enrollment and administrative revocation. A crash
// leaves a lock deliberately, requiring the operator to inspect locally.
async function locked(folder,action) {
  const lock=path.join(folder,".registry.lock");
  await writeFile(lock,"locked",{flag:"wx",mode:0o600});
  try{return await action();}finally{await unlink(lock);}
}
export async function enroll(folder,host,code) {
  return locked(folder,async()=>{
    const record=await read(folder,"pair.json");
    if (!record || record.host!==host || record.expires<=Date.now() || !matches(code,record.hash) || await readDevice(folder)) return null;
    await remove(folder,"pair.json");
    const key=secret(),id=randomUUID();
    await writeFile(path.join(folder,"device.json"),JSON.stringify({id,host,hash:digest(key),createdAt:new Date().toISOString()}),{flag:"wx",mode:0o600});
    return {id,key,host};
  });
}
export async function revoke(folder) {
  await locked(folder,async()=>{await remove(folder,"pair.json");await remove(folder,"device.json");});
}
export async function authenticate(folder,host,token) {
  const device=await readDevice(folder);
  return device && device.host===host && matches(token,device.hash) ? device : null;
}
