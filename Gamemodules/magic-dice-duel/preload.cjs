const {ipcRenderer:ipc,contextBridge}=require('electron');
contextBridge.exposeInMainWorld('duel',{
 state:()=>ipc.invoke('mdd:state'),act:a=>ipc.invoke('mdd:act',a),motion:a=>ipc.invoke('mdd:motion',a),
 listen:fn=>ipc.on('mdd:update',(_,v)=>fn(v))
});