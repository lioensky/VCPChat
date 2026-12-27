const electron = require('electron');
{
    const {app,BrowserWindow}=electron;
    const path=require('node:path'), fs=require('node:fs'), assert=require('node:assert/strict');
    const root=path.resolve(__dirname,'../..');
    const direct = process.argv.includes('--direct-test');
    if (!direct) app.disableHardwareAcceleration();
    const cp=require('node:child_process'); const spawn=cp.spawn; let sensor;
    cp.spawn=(file,...args)=>{if(file.endsWith('vcp_visibility.exe')){args[1].stdio[2]='inherit';args[1].env={...process.env,VCP_VISIBILITY_PROFILE:'1'};}const p=spawn(file,...args);if(file.endsWith('vcp_visibility.exe')){sensor=p;p.stdout.on('data',b=>console.log('snapshot',String(b)));p.on('exit',n=>console.log('exit',n));}return p;};
    const wait=ms=>new Promise(r=>setTimeout(r,ms));
    setTimeout(()=>app.exit(2),35000);
    app.whenReady().then(async()=>{
        electron.ipcMain.on('app-features:inactive-folders',e=>{e.returnValue=[];});
        const base={x:80,y:100,height:240,frame:false,show:false,skipTaskbar:true};
        const w=new BrowserWindow({...base,width:600,webPreferences:{preload:path.join(root,'preloads/desktop.js'),sandbox:false}});
        const cover=new BrowserWindow({...base,width:270,backgroundColor:'#203753'});
        require('../../modules/services/desktopVisibility').attach(w,{getAppPath:()=>root});
        const run=s=>w.webContents.executeJavaScript(s);
        w.webContents.on('console-message',e=>console.log(e.message));
        await w.loadURL('data:text/html,<body>VDesktop test</body>');w.showInactive();
        await run('window.VCPDesktop={state:{widgets:new Map(),globalSettings:{}}};void 0');
        for(const name of ['residency','visibilityFreezer','widgetManager'])await run(fs.readFileSync(path.join(root,'Desktopmodules/core',name+'.js'),'utf8'));
        await run(`VCPDesktop.visibilityFreezer.init();
        for(const id of ['left','right']){
            const element=document.body.appendChild(document.createElement('div')); element.dataset.widgetId=id;
            element.style.cssText='position:absolute;top:50px;width:120px;height:120px;left:'+(id==='left'?50:400)+'px';
            element.innerHTML='<div class="desktop-widget-content"></div>';
            const shadowRoot=element.firstChild.attachShadow({mode:'open'});
            shadowRoot.innerHTML='<div class="widget-inner-content"><script>let n=0;function loop(){root.textContent=String(++n);requestAnimationFrame(loop)}loop()</script></div>';
            const w={element,shadowRoot,contentContainer:shadowRoot.firstChild,_windowListeners:[],_docListeners:[]};
            VCPDesktop.state.widgets.set(id,w); VCPDesktop.widget.processInlineScripts(w);
        }`);
        const read=()=>run('[...VCPDesktop.state.widgets.values()].map(w=>Number(w.contentContainer.textContent))');
        await wait(600); console.log('baseline',await read(),'pid',sensor?.pid); assert.ok(sensor?.pid);
        const measure = async label => {
            const metrics=()=>app.getAppMetrics().find(m=>m.pid===w.webContents.getOSProcessId());
            metrics();const start=await read();await wait(5200);const m=metrics();
            console.log('sample',label,'frames',start,await read(),'rendererCpuPct',m.cpu.percentCPUUsage,'workingSetKiB',m.memory.workingSetSize);
        };
        if(!direct) await measure('visible');
        cover.showInactive();cover.moveTop();console.log('viewport',await run('[innerWidth,innerHeight,devicePixelRatio]'),cover.getNativeWindowHandle()); await wait(1500); const a=await read();await wait(600);const b=await read();
        console.log('covered',a,b);
        if(direct){assert.ok(a[0]<b[0] && a[1]<b[1]);app.exit(0);return;}
        assert.ok(a[0]>0 && a[0]===b[0] && b[1]>a[1]);
        await measure('covered');
        await run('VCPDesktop.visibilityFreezer.setEnabled(false)');await wait(400);assert.ok((await read())[0]>b[0]);
        await run('VCPDesktop.visibilityFreezer.setEnabled(true)');await wait(800);
        cover.setSize(150,240);await wait(450);const l=await read();await wait(900);const m=await read();
        console.log('partial',l,m);assert.ok(m[0]>l[0] && m[0]-l[0] < (m[1]-l[1])/2);
        cover.hide();cover.setSize(270,240);await wait(600);const c=await read();console.log('revealed',c);assert.ok(c[0]>m[0]+15);
        cover.showInactive();
        for(let i=0;i<100;i++){cover.setPosition(80+i,100);await wait(10);}
        cover.setPosition(80,100);await wait(1200);const d=await read();await wait(300);assert.equal((await read())[0],d[0]);sensor.kill();await wait(500);const e=await read();console.log('disconnect',d,e);assert.ok(e[0]>d[0]);
        await run('VCPDesktop.state.widgets.forEach(w=>VCPDesktop.widget.disposeRuntime(w))');
        app.exit(0);
    }).catch(err=>{console.error(err);app.exit(1)});
}
