const {ipcRenderer:ipc,contextBridge}=require('electron');
contextBridge.exposeInMainWorld('duel',{
 solo:a=>ipc.invoke('mdd:solo',a),
 profile:a=>ipc.invoke('mdd:profile',a),
 state:()=>ipc.invoke('mdd:state'),act:a=>ipc.invoke('mdd:act',a),motion:a=>ipc.invoke('mdd:motion',a),
 listen:fn=>ipc.on('mdd:update',(_,v)=>fn(v))
});