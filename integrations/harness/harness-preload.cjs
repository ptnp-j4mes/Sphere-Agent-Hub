const {contextBridge,ipcRenderer}=require("electron");
const allowed=new Set(["status","pick","configure","sdk-status","clients","grant","grant-full-access","revoke","close-dc","create","get","cancel","share","step"]);
contextBridge.exposeInMainWorld("harness",{call:(action,input)=>allowed.has(action)?ipcRenderer.invoke("t3-standalone-harness:action",action,input):Promise.reject(Error("Unsupported operation"))});
