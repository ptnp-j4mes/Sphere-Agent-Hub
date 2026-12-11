import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { assertLocalGitCommand, offlineLaunch, SECURITY_POLICY_VERSION } from "./agent-security.mjs";

const TOOLS=new Set(["node","npm","npx","pnpm","yarn","bun","git","python3","uv","pytest","make","cargo","go","deno","ruby"]);
const MAX_OUTPUT=8*1024;
const MAX_TIMEOUT=10*60*1000;
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function normalizeCommand(input,validateDirectory){
  if(!input||typeof input!=="object"||Array.isArray(input))throw Error("Invalid command");
  const {program,args=[],cwd=".",timeoutMs=120000}=input;
  if(typeof program!=="string"||(!TOOLS.has(program)&&!/^\.\/node_modules\/\.bin\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(program)))throw Error("Choose an approved toolchain program or a project-local node_modules/.bin executable");
  if(!Array.isArray(args)||args.length>48||args.some(a=>typeof a!=="string"||a.length>2048||/[\x00-\x1f\x7f]/.test(a))||Buffer.byteLength(JSON.stringify(args))>8192)throw Error("Invalid command arguments");
  if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>MAX_TIMEOUT)throw Error("Timeout must be 100-600000 ms");
  assertLocalGitCommand(program,args);
  return {program,args:[...args],cwd:validateDirectory(cwd),timeoutMs};
}

function executablePaths(){
  return [...new Set([...(process.env.PATH??"").split(path.delimiter),"/opt/homebrew/bin","/usr/local/bin","/usr/bin","/bin"].filter(p=>path.isAbsolute(p)))];
}

export async function prepareCommand(root,spec,validateDirectory){
  const command=normalizeCommand(spec,validateDirectory);
  if(!path.isAbsolute(root)||await fs.realpath(root)!==root||!(await fs.lstat(root)).isDirectory())throw Error("Workspace changed");
  const cwd=path.resolve(root,command.cwd);
  if((cwd!==root&&!cwd.startsWith(root+path.sep))||await fs.realpath(cwd)!==cwd||!(await fs.stat(cwd)).isDirectory())throw Error("Command directory is not canonical");
  const paths=executablePaths();
  let executable;
  if(command.program==="node")executable=await fs.realpath(process.execPath);
  else if(command.program.startsWith("./")){
    const candidate=path.resolve(root,command.program);
    executable=await fs.realpath(candidate);
    if(!executable.startsWith(root+path.sep))throw Error("Project tool escapes workspace");
  }else{
    for(const dir of paths){
      try{const candidate=await fs.realpath(path.join(dir,command.program));await fs.access(candidate,fs.constants.X_OK);if((await fs.stat(candidate)).isFile()){executable=candidate;break;}}catch{}
    }
  }
  if(!executable)throw Error("Toolchain executable is unavailable");
  await fs.access(executable,fs.constants.X_OK);
  const stat=await fs.stat(executable);
  if(!stat.isFile())throw Error("Executable is not a regular file");
  const identity={dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs};
  const prepared={command,cwd,root,executable,identity,securityPolicy:SECURITY_POLICY_VERSION};
  return {...prepared,hash:hash({...prepared,paths}),paths};
}

/** Execute only after the local owner reviewed the canonical executable and argv.
 * The child receives no inherited credentials and cannot be addressed by PID
 * from MCP. The OS launch policy independently constrains child processes. */
export async function runPreparedCommand(prepared,{signal,worktreeTarget}={}){
  if(signal?.aborted)throw Error("Cancelled before execution");
  if(process.platform==="win32")throw Error("Project command execution currently requires macOS or Linux");
  const home=await fs.mkdtemp(path.join(os.tmpdir(),"t3-command-home-"));
  const started=Date.now();
  let child,timer,escalation,settled=false,reason=null;
  const buffers={stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};
  const truncated={stdout:false,stderr:false};
  function capture(stream,chunk){
    const data=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    if(buffers[stream].length+data.length>MAX_OUTPUT)truncated[stream]=true;
    buffers[stream]=Buffer.concat([buffers[stream],data.subarray(-MAX_OUTPUT)]).subarray(-MAX_OUTPUT);
  }
  function signalGroup(sig){if(child?.pid)try{process.kill(-child.pid,sig);}catch(e){if(e.code!=="ESRCH")throw e;}}
  function stop(why){
    if(settled||reason)return;
    reason=why;
    try{signalGroup("SIGTERM");}catch{}
    escalation=setTimeout(()=>{try{signalGroup("SIGKILL");}catch{}},1000);
  }
  const cancel=()=>stop("cancelled");
  try{
    if(signal?.aborted)throw Error("Cancelled before execution");
    const stat=await fs.stat(prepared.executable);
    if(hash({dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs})!==hash(prepared.identity)||await fs.realpath(prepared.cwd)!==prepared.cwd)throw Error("Reviewed command changed");
    assertLocalGitCommand(prepared.command.program,prepared.command.args);
    if(worktreeTarget!==undefined&&prepared.command.program!=="git")throw Error("Only the fixed worktree operation may write to the isolated target");
    const launch=await offlineLaunch(prepared.executable,prepared.command.args,{root:prepared.root,cwd:prepared.cwd,home,worktreeTarget});
    if(signal?.aborted)throw Error("Cancelled before execution");
    child=spawn(launch.executable,launch.args,{cwd:prepared.cwd,detached:true,shell:false,stdio:["ignore","pipe","pipe"],env:{
      PATH:prepared.paths.join(path.delimiter),HOME:home,USERPROFILE:home,TMPDIR:home,CI:"1",TERM:"dumb",
      ...(worktreeTarget!==undefined?{GIT_CONFIG_COUNT:"1",GIT_CONFIG_KEY_0:"core.hooksPath",GIT_CONFIG_VALUE_0:"/dev/null"}:{}),
      ...(prepared.command.program==="node"&&process.versions.electron?{ELECTRON_RUN_AS_NODE:"1"}:{})
    }});
    child.stdout.on("data",data=>capture("stdout",data));child.stderr.on("data",data=>capture("stderr",data));
    const completion=new Promise((resolve,reject)=>{child.once("error",reject);child.once("close",(exitCode,signal)=>resolve({exitCode,signal}));});
    timer=setTimeout(()=>stop("timed_out"),prepared.command.timeoutMs);
    signal?.addEventListener("abort",cancel,{once:true});if(signal?.aborted)cancel();
    const result=await completion;
    settled=true;
    // A command may leave descendants holding ports or pipes. Never keep a
    // background group alive after a finite, approved execution.
    try{signalGroup("SIGKILL");}catch{}
    return {...result,status:reason??(result.exitCode===0?"succeeded":"failed"),durationMs:Date.now()-started,stdout:buffers.stdout.toString("utf8"),stderr:buffers.stderr.toString("utf8"),stdoutTruncated:truncated.stdout,stderrTruncated:truncated.stderr};
  }finally{
    settled=true;clearTimeout(timer);clearTimeout(escalation);signal?.removeEventListener("abort",cancel);
    await fs.rm(home,{recursive:true,force:true});
  }
}

