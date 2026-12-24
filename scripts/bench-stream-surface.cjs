// Run: node scripts/bench-stream-surface.cjs
const electron = require('electron');
if (!process.versions.electron) {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'vchat-stream-'));
    try {
        const child = require('node:child_process').spawnSync(electron, [__filename, dir], {stdio:'inherit'});
        process.exitCode = child.status ?? 1;
    } finally { fs.rmSync(dir, {recursive:true, force:true, maxRetries:5}); }
} else if (process.type === 'renderer') {
    const {contextBridge, ipcRenderer} = electron;
    contextBridge.exposeInMainWorld('listenStream', fn => { ipcRenderer.on('bench:chunk', (_, packet) => fn(packet)); });
    contextBridge.exposeInMainWorld('received', () => ipcRenderer.send('bench:received'));
} else {
    const {app, BrowserWindow, ipcMain} = electron;
    const path = require('node:path');
    app.setPath('userData',process.argv[2]);
    const watchdog = setTimeout(()=>{console.error('bench timeout');app.exit(2);},50000);
    app.whenReady().then(async()=>{
        const w = new BrowserWindow({show:false,webPreferences:{preload:__filename,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
        const wc = w.webContents;
        wc.on('console-message',event=>{if(event.level==='error')console.error(event.message);});
        w.showInactive();
        await w.loadFile(path.join(__dirname,'bench-stream-surface.html'));
        const line = Buffer.from('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
        const decoder = new TextDecoder();
        const {createRequestLanes,createDataLane} = require('../modules/services/chatStreamLane');
        const requests = createRequestLanes();
        for(const n of [1,5,10,20,50]) for(const visible of new Set([0,1,n])) {
            await wc.executeJavaScript(`reset(${n},${visible})`);
            const ack = new Promise(resolve=>ipcMain.once('bench:received',resolve));
            let decodeMs=0, packets=0;
            const lanes = Array.from({length:n},(_,i)=>{
                const id='m'+i, context={agentId:'a',topicId:i<visible?'t':'b'+i};
                const task=requests.begin(wc,id,'op'+i,context);
                const lane=createDataLane(task,{history:[],config:{},context,send(packet){
                    packets++; wc.send('bench:chunk',packet);
                }});
                return {task,lane};
            });
            for(let k=0;k<30;k++) {
                for(let i=0;i<n;i++) {
                    const start=performance.now();
                    const chunk=JSON.parse(decoder.decode(line).slice(5));
                    decodeMs+=performance.now()-start;
                    chunk.sent=performance.timeOrigin+performance.now();
                    lanes[i].lane.write(chunk,line.length);
                }
                await new Promise(r=>setTimeout(r,8));
            }
            for(const {task,lane} of lanes){
                const terminal=lane.finish({type:'end'}); task.finish();
                if(terminal.terminalMessage.content!=='x'.repeat(30)) throw Error('terminal mismatch');
            }
            if(requests.snapshot().length) throw Error('request leaked');
            wc.send('bench:chunk',{end:true}); await ack;
            const s=await wc.executeJavaScript('stats()');
            console.log(JSON.stringify({n,visible,packets,decodeMs:+decodeMs.toFixed(2),...s}));
            if(s.count!==n*30 || s.peak>visible || s.painted!==visible || s.left) throw Error('projection mismatch');
        }
        clearTimeout(watchdog);app.exit(0);
    }).catch(err=>{console.error(err);app.exit(1);});
}