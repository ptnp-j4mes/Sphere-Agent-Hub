const {contextBridge,ipcRenderer}=require("electron");
const allowed=new Set(["status","pick","configure","sdk-status","clients","grant","grant-full-access","revoke","close-dc","create","get","cancel","share","step","manager"]);
contextBridge.exposeInMainWorld("harness",{onSection:callback=>{if(typeof callback!=="function")throw Error("Invalid listener");ipcRenderer.on("t3-standalone-harness:section",(_event,section)=>callback(section));},call:(action,input)=>allowed.has(action)?ipcRenderer.invoke("t3-standalone-harness:action",action,input):Promise.reject(Error("Unsupported operation"))});
