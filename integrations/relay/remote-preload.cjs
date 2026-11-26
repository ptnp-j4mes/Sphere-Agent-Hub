const { contextBridge,ipcRenderer }=require("electron");
const actions=new Set(["status","pair","start","stop","forget","copy-url","create-code","auto-start"]);
contextBridge.exposeInMainWorld("relay",{
  call:(action,input)=>{if(!actions.has(action))return Promise.reject(new Error("Unsupported operation"));return ipcRenderer.invoke("t3-native-remote:action",action,input);}
});
