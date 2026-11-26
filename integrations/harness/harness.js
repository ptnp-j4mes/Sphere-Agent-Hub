const el=id=>document.getElementById(id);let state=null,job=null,busy=false,initialized=false;
const phaseActions={queued:["plan","Run planning"],awaiting_plan:["generate","Approve plan & generate"],awaiting_review:["validate","Validate proposal"],awaiting_apply:["apply","Apply reviewed change"]};
const running=["planning","generating","validating","applying"];
const terminal=["completed","failed","rejected","blocked"];
const nextAction=j=>j.mode==="mcp-driven"?
  ({queued:["plan","Inspect file locally"],awaiting_snapshot_approval:["release","Approve snapshot sharing"],awaiting_plan:["generate","Approve plan"],awaiting_review:["validate","Validate proposal"],awaiting_apply:["apply","Apply reviewed change"]}[j.phase]):phaseActions[j.phase];
function runtimeFields(){
  const mode=el("provider").value;
  el("modellabel").hidden=mode==="mcp-driven";
  el("keylabel").hidden=!["claude-sdk","openrouter"].includes(mode);
  el("runtime").textContent=mode==="mcp-driven"?"MCP Driven / No model calls":"Optional model runtime";
}
function renderJob(j){
  job=j;el("detail").hidden=!j;if(!j)return;
  el("phase").textContent=j.phase.replaceAll("_"," ");el("jobfile").textContent=j.file;el("taskgoal").textContent=j.goal;
  el("plan").hidden=!j.plan;el("plan").textContent=j.plan?j.plan.summary+"\n\n"+j.plan.steps.map((s,i)=>(i+1)+". "+s).join("\n")+"\n\nRisks: "+j.plan.risks.join("; "):"";
  el("summary").hidden=!j.summary;el("summary").textContent=j.summary??"";
  el("snapshot").hidden=j.phase!=="awaiting_snapshot_approval";
  el("snapshot-text").textContent=j.phase==="awaiting_snapshot_approval"?j.originalText??"":"";
  el("snapshot-hash").textContent=j.originalHash?"Snapshot SHA256: "+j.originalHash:"";
  const waiting={awaiting_remote_plan:"Snapshot shared with the granted MCP session. ChatGPT can now submit a plan.",awaiting_remote_artifact:"Plan approved. ChatGPT can now submit an analysis or exact edits."}[j.phase];
  el("waiting").hidden=!waiting;el("waiting").textContent=waiting??"";
  el("review").hidden=typeof j.proposed!=="string";el("original").textContent=j.originalText??"";el("proposed").textContent=j.proposed??"";
  el("hash").textContent=j.proposedHash?"Proposed SHA256: "+j.proposedHash:"";
  el("evidence").textContent=[j.gate?j.gate.name+" — "+(j.gate.passed?"PASS":"FAIL"):"",j.error??"",j.appliedHash?"Applied SHA256: "+j.appliedHash:""].filter(Boolean).join("\n");
  const next=nextAction(j);el("next").hidden=!next;el("next").textContent=next?.[1]??"";el("next").disabled=busy||!!state?.active;
  el("reject").hidden=terminal.includes(j.phase)||running.includes(j.phase);el("reject").disabled=busy||!!state?.active;
  el("cancel").hidden=!running.includes(j.phase)||state?.active!==j.id;
  el("share").hidden=!(j.owner&&j.phase==="completed"&&j.summary&&!j.sharedSummary);el("share").disabled=busy;
}
function render(s){
  state=s;
  if(!initialized&&s.config){el("root").textContent=s.config.root;el("provider").value=s.config.provider;el("model").value=s.config.model;initialized=true;}
  runtimeFields();
  el("grant-status").textContent=s.config?.remoteSession?"One MCP client granted":"Not granted";
  const selected=el("jobs").value;el("jobs").replaceChildren(new Option("Choose a task",""));
  for(const j of s.jobs)el("jobs").append(new Option(j.phase+" · "+j.file+(j.owner?" · Remote":""),j.id));
  el("jobs").value=selected||job?.id||"";
  for(const id of ["save","pick","create","grant","revoke"])el(id).disabled=busy||!!s.active;
}
async function call(a,p){const r=await window.harness.call(a,p);if(!r.ok)throw Error(r.message);if(r.state)render(r.state);if(r.job)renderJob(r.job);return r;}
async function action(a,p){if(busy)return;busy=true;el("message").textContent="";if(job)renderJob(job);try{return await call(a,p);}catch(e){el("message").textContent=e.message??"Operation failed";}finally{busy=false;if(state)render(state);if(job)renderJob(job);}}
el("provider").onchange=()=>{runtimeFields();el("key").value="";};
el("pick").onclick=async()=>{const r=await action("pick");if(r?.root)el("root").textContent=r.root;};
el("save").onclick=async()=>{const p={provider:el("provider").value,model:el("model").value.trim(),key:el("key").value};el("key").value="";await action("configure",p);};
el("clients").onclick=async()=>{const r=await action("clients");if(r){el("session").replaceChildren(new Option("Select a session",""));for(const c of r.clients)el("session").append(new Option(c.label+" ("+c.id.slice(0,8)+")",c.id));}};
el("grant").onclick=()=>void action("grant",{id:el("session").value});el("revoke").onclick=()=>void action("revoke");
el("create").onclick=async()=>{const r=await action("create",{kind:el("kind").value,file:el("file").value.trim(),goal:el("goal").value});if(r?.job)el("jobs").value=r.job.id;};
el("jobs").onchange=()=>{const id=el("jobs").value;if(id)void action("get",{id});else renderJob(null);};
el("next").onclick=()=>{
  if(!job||!nextAction(job))return;
  const stage=nextAction(job)[0];
  const expectedHash=stage==="release"?job.originalHash:stage==="generate"?job.planHash:stage==="apply"?job.proposedHash:undefined;
  void action("step",{id:job.id,action:stage,expectedHash});
};
el("reject").onclick=()=>{if(job)void action("step",{id:job.id,action:"reject"});};
el("share").onclick=()=>{if(job)void action("share",{id:job.id});};
el("cancel").onclick=()=>void call("cancel").catch(()=>{});
async function refresh(){if(busy)return;try{await call("status");if(job){const r=await window.harness.call("get",{id:job.id});if(r.ok&&r.job)renderJob(r.job);}}catch{}}
el("refresh").onclick=()=>void refresh();
runtimeFields();
void refresh();setInterval(refresh,1500);
