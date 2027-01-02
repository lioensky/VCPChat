'use strict';
if(!require('./helpers/electron-test-entry.cjs').runFromNode(__filename)){
 const {app,BrowserWindow,net}=require('electron'),assert=require('node:assert/strict'),path=require('node:path');
 const root=path.resolve(__dirname,'..');process.env.VCPCHAT_APP_DATA_DIR=app.getPath('userData');
 const server=require('node:http').createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<title>Local test</title><input><p>Loom test page</p>')});
 const wait=async(fn,why)=>{for(let n=0;n<140;n++){if(await fn())return;await new Promise(r=>setTimeout(r,40))}throw Error('Timeout '+why)};
 app.on('web-contents-created',(_,wc)=>wc.on('console-message',d=>{if(d.level==='error'||d.level==='warning')console.error(d.message)}));
 app.whenReady().then(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port+'/';
  const handlers=require('../modules/ipc/browserHandlers');
  const a=new BrowserWindow({show:false,width:430,height:600,webPreferences:{preload:path.join(root,'preloads/loomBrowser.js'),sandbox:true,partition:'loom-host-test'}});
  const exec=(win,s)=>win.webContents.executeJavaScript(s),run=s=>exec(a,s);
  a.webContents.session.protocol.handle('file',req=>new URL(req.url).pathname.endsWith('/main.html')?new Response('<!doctype html><link rel="stylesheet" href="styles/ui-system/side-pane-browser.css"><link rel="stylesheet" href="styles/ui-system/side-pane-shell.css"><body class="vcp-ui-scope"><div class="resizer is-pane-shown" id="resizerRight" style="position:absolute;left:4px;width:4px;height:500px"></div><main style="height:520px"></main><div aria-modal="true" style="display:none">dialog</div>',{headers:{'Content-Type':'text/html'}}):net.fetch(req.url,{bypassCustomProtocolHandlers:true}));
  const {createDomainActivator,channelsForDomain}=require('../modules/ipc/domainActivator');
  const {createSidePaneSenderGuard}=require('../modules/ipc/sidePaneIpcPolicy');
  const {describeApis}=require('../preloads/core/registry');
  const domains=createDomainActivator({ipcMain:require('electron').ipcMain});
  domains.register('browser',{eager:true,channels:channelsForDomain(describeApis(),'browser'),allowSender:createSidePaneSenderGuard('browser',()=>a,handlers.isBrowserWindowSender),load:()=>handlers,init:(mod,{ipcMain})=>mod.initialize({mainWindow:a,ipcMain})});
  handlers.attachToWindow(a);await a.loadFile(path.join(root,'main.html'));
  await run(`(async()=>{
   const {createBrowserSideProvider}=await import('./modules/ui-system/side-pane/browserSideProvider.js');
   const tabs=[],el=document.querySelector('main'),views=new Map();
   const c={getSnapshot:()=>({tabs}),openTab:async t=>{for(const v of views.values())v.el.hidden=true;tabs.push(t);const section=document.createElement('section');section.style.height='100%';el.append(section);const h=await provider.mountTab(t,section);views.set(t.id,{el:section,h});return h},closeTab:async id=>{tabs.splice(tabs.findIndex(r=>r.id===id),1);const v=views.get(id);views.delete(id);v.el.remove();await v.h.dispose()},updateTab:(id,p)=>Object.assign(tabs.find(t=>t.id===id),p)};
   const provider=createBrowserSideProvider({api:{...window.loom,desktop:false},sidePaneController:c,notify:m=>console.error(m)});
   window.provider=provider;window.loom.onBrowserReceive(async rows=>{for(const row of rows)await c.openTab(row)});await provider.openBrowserTab({url:${JSON.stringify(url)}});
  })()`);
  a.showInactive();const child=win=>win.contentView.children[0];await wait(()=>child(a)?.getVisible()&&child(a).webContents.getTitle()==='Local test','first native view');
  const v=child(a),w=v.webContents;await w.executeJavaScript(`document.querySelector('input').value='draft'`);
  const click=async(win,sel)=>{await wait(()=>exec(win,`!!document.querySelector(${JSON.stringify(sel)})`),'button '+sel);return exec(win,`document.querySelector(${JSON.stringify(sel)}).click()`)};
  for(const width of [240,280,320,390,260,380]){
   await run(`document.querySelector('main').style.width='${width}px'`);
   await wait(()=>v.getVisible()&&Math.abs(v.getBounds().width-width)<=6,'visible width '+width);
   assert.equal(await w.executeJavaScript(`document.querySelector('input').value`),'draft');
  }
  await run(`document.querySelector('[aria-modal]').style.display='block'`);await wait(()=>!v.getVisible(),'modal');
  await run(`document.querySelector('[aria-modal]').style.display='none'`);await wait(()=>v.getVisible(),'modal dismissal');
  const editor=()=>a.getChildWindows().find(x=>x.isModal()&&x.isVisible());
  await click(a,'.loom-star');await wait(()=>editor(),'bookmark modal');
  assert.ok(v.getVisible());assert.equal(await w.executeJavaScript(`document.querySelector('input').value`),'draft');
  assert.ok(await exec(editor(),`document.querySelector('footer').getBoundingClientRect().bottom<=innerHeight`));
  await click(editor(),'button[type=submit]');await wait(()=>!editor()&&run(`document.querySelector('.loom-star').textContent==='★'`),'bookmark saved');
  await click(a,'.loom-star');await wait(()=>editor(),'edit modal');await click(editor(),'footer [data-close]');
  await wait(()=>!editor()&&v.getVisible(),'dismiss editor');
  const {Menu}=require('electron');const popup=Menu.prototype.popup;let shownMenu,anchor;
  Menu.prototype.popup=function(options){shownMenu=this;anchor=options;return popup.call(this,options)};
  const measure=process.platform==='win32'&&process.env.LOOM_RECT==='1';
  const screen=require('electron').screen;
  for(const [x,width] of (measure?[[100,550],[260,390],[260,550]]:[[0,0]])){
   if(measure){a.setBounds({x,y:80,width,height:600});await new Promise(r=>setTimeout(r,200));await run(`document.querySelector('main').style.width='auto'`)}
   shownMenu=null;
   const button=await run(`(()=>{const b=document.querySelector('.side-browser-more'),r=b.getBoundingClientRect();b.dispatchEvent(new MouseEvent('click',{detail:1,bubbles:true}));return [r.right,r.bottom]})()`);await wait(()=>shownMenu,'native popup');
   await new Promise(r=>setTimeout(r,150));assert.ok(v.getVisible());
   const z=a.webContents.getZoomFactor();
   assert.equal(anchor.x,Math.max(0,Math.round(button[0]*z)-(process.platform==='win32'?149:200)));
   assert.equal(anchor.y,Math.round((button[1]+3)*z));
   if(measure){
    const o=a.getContentBounds();
    const target=screen.dipToScreenPoint({x:o.x+Math.round(button[0]*z),y:o.y+Math.round((button[1]+3)*z)});
    const rects=require('node:child_process').execFileSync('pwsh',['-NoProfile','-File',path.join(__dirname,'helpers/loom-popup-rect.ps1'),String(process.pid)],{windowsHide:true,encoding:'utf8'});
    const scale=screen.getDisplayMatching(o).scaleFactor;
    const aligned=rects.trim().split(/\r?\n/).some(line=>{
     const [left,top,w]=line.split(' ').slice(1).map(Number);
     // GetWindowRect includes Chromium's 24 DIP side shadow and 12 DIP top shadow.
     const faceRight=left+w-24*scale;
     return left<target.x-100*scale && Math.abs(faceRight-target.x)<=3*scale && Math.abs(top+12*scale-target.y)<=3*scale;
    });
    console.log('MENU',JSON.stringify({target,rects}));
    assert.ok(aligned,JSON.stringify({target,rects}));
   }
   shownMenu.closePopup(a);
   await wait(()=>run(`document.querySelector('.side-browser-more').getAttribute('aria-expanded')==='false'`),'dismiss');
  }
  const choose=async(win,label)=>{
   let selected=false;
   Menu.prototype.popup=function(options){const entry=this.items.find(i=>i.label===label);if(!entry?.enabled)return;selected=true;entry.click(entry,win,{});options.callback()};
   try{await click(win,'main>section:not([hidden]) .side-browser-more');await wait(()=>selected,label)}finally{Menu.prototype.popup=popup}
  };
  await run(`document.body.dataset.vcpTheme='light';document.body.style.setProperty('--chat-wallpaper-light','url("assets/wallpaper/vcp_industrial_core_dark.jpg")')`);
  await choose(a,'以独立窗口打开');
  const desktop=()=>BrowserWindow.getAllWindows().find(x=>x!==a);await wait(()=>desktop()&&child(desktop())===v&&v.getVisible(),'detach');const b=desktop();
  assert.equal(await w.executeJavaScript(`document.querySelector('input').value`),'draft');
  assert.equal(await exec(b,`window.loom.browserView({op:'profile',data:{op:'list'}}).then(r=>r.length)`),1);
  await click(b,'.loom-star');const childModal=()=>b.getChildWindows().find(x=>x.isModal()&&x.isVisible());
  await wait(()=>childModal(),'desktop bookmark');assert.ok(v.getVisible());await click(childModal(),'footer [data-close]');await wait(()=>!childModal(),'desktop dismiss');
  await click(b,'header>button');
  await wait(()=>exec(b,`document.body.dataset.vcpTheme==='light'&&!!document.querySelector('.loom-home')`),'desktop light theme');
  assert.ok(await exec(b,`(async()=>{const home=document.querySelector('main>section:not([hidden]) .loom-home'),bg=getComputedStyle(home.parentElement).backgroundImage;const image=new Image();image.src=bg.split('url("')[1].split('"')[0];await image.decode().catch(()=>{throw Error('Wallpaper decode failed: '+image.src)});return image.src.includes('industrial_core_dark')&&home.clientWidth>0})()`));
  await click(b,'nav .current button:last-child');await wait(()=>v.getVisible(),'close home');
  const {dialog,shell}=require('electron');
  const html=path.join(app.getPath('userData'),'bookmarks.html');
  dialog.showSaveDialog=async()=>({filePath:html});dialog.showOpenDialog=async()=>({filePaths:[html]});
  const profile=data=>exec(b,`window.loom.browserView({op:'profile',data:${JSON.stringify(data)}})`);
  assert.equal(await profile({op:'export'}),1);assert.equal(await profile({op:'remove',url}),1);
  assert.equal(await profile({op:'import'}),1);assert.equal((await profile({op:'lookup',url})).url,url);
  assert.equal((await profile({op:'list',kind:'history'})).length,1);
  const core=require('../modules/loom/browserCore');
  await profile({op:'createFolder',folder:'研发/前端/Vue'});
  await profile({op:'mark',url:url+'nested',title:'Nested Vue',folder:'研发/前端/Vue'});
  await wait(()=>exec(b,`[...document.querySelectorAll('main>section:not([hidden]) .loom-bar-folder')].some(n=>n.textContent.includes('研发'))`),'top folder in desktop bar');
  await click(b,'.loom-star');await wait(()=>childModal(),'bookmark modal with tree');
  assert.ok(await exec(childModal(),`[...document.querySelector('select[name=tree]').options].some(o=>o.value==='研发/前端/Vue') && document.querySelector('footer').getBoundingClientRect().bottom<=innerHeight`));
  await click(childModal(),'footer [data-close]');await wait(()=>!childModal(),'dismiss tree modal');
  let nestedNav=false;
  Menu.prototype.popup=function(options){
   const l1=this.items.find(i=>i.label.includes('前端'));
   const l2=l1?.submenu?.items?.find(i=>i.label.includes('Vue'));
   const leaf=l2?.submenu?.items?.find(i=>i.label.includes('Nested Vue'));
   if(leaf){nestedNav=true;options.callback()}
  };
  try{
   await exec(b,`document.querySelector('main>section:not([hidden]) .loom-bar-folder').click()`);
   await wait(()=>nestedNav,'3-level native cascading folder menu');
   assert.ok(v.getVisible(),'WebContentsView stays visible during native folder menu');
  }finally{Menu.prototype.popup=popup}
  await profile({op:'deleteFolder',folder:'研发'});
  const item=()=>Object.assign(new (require('node:events').EventEmitter)(),{getSavePath:()=>html,getReceivedBytes:()=>5,getTotalBytes:()=>10,cancel(){this.emit('done',{},'cancelled')}});
  const first=item();core.track(first,'local.txt');const dl=()=>exec(b,`window.loom.browserView({op:'downloads'})`);
  const d1=(await dl())[0];assert.equal(d1.received,5);await exec(b,`window.loom.browserView({op:'download',n:${d1.id}})`);assert.equal((await dl())[0].state,'cancelled');
  const second=item();core.track(second,'complete.txt');second.emit('done',{},'completed');let shown;shell.showItemInFolder=p=>{shown=p};
  await exec(b,`window.loom.browserView({op:'download',n:${(await dl())[0].id}})`);assert.equal(shown,html);
  if(process.platform==='win32'){
   const dims=await exec(b,`(()=>{const r=document.querySelector('header').getBoundingClientRect(),o=navigator.windowControlsOverlay;return [o.visible,r.height,r.right,o.getTitlebarAreaRect().width,innerWidth]})()`);
   assert.ok(dims[0]&&dims[1]<=42&&dims[2]<=dims[3]+1&&dims[3]<dims[4],JSON.stringify(dims));
  }
  await choose(b,'移回 VChat 侧栏');await wait(()=>child(a)===v&&v.getVisible(),'return');
  assert.equal(await w.executeJavaScript(`document.querySelector('input').value`),'draft');
  await run(`provider.openBrowserTab({url:${JSON.stringify(url+'second')}}).then(()=>true)`);
  await wait(()=>a.contentView.children.length===2&&a.contentView.children[1].webContents.getTitle()==='Local test','second tab');
  const v2=a.contentView.children[1];await choose(a,'分离全部浏览器标签');
  await wait(()=>desktop()&&desktop().contentView.children.length===2&&v2.getVisible()&&!v.getVisible(),'group detach');const d=desktop();
  const act=sel=>click(d,'main>section:not([hidden]) '+sel);
  await choose(d,'放大 +');await wait(()=>v2.webContents.getZoomFactor()>1,'zoom');
  await choose(d,'页内查找');await wait(()=>exec(d,`!!document.querySelector('main>section:not([hidden]) .loom-find:not([hidden])')`),'find open');
  await exec(d,`(()=>{const term=document.querySelector('main>section:not([hidden]) .loom-find input');term.value='Loom';term.dispatchEvent(new Event('input'))})()`);
  await wait(()=>exec(d,`document.querySelector('main>section:not([hidden]) .loom-find span').textContent.includes('/ 1')`),'find');
  await act('.loom-find button:last-child');d.focus();v2.webContents.focus();await wait(()=>v2.webContents.isFocused(),'native focus');
  await click(d,'nav .current button:last-child');await wait(()=>d.contentView.children.length===1&&v.getVisible(),'close');
  await choose(d,'最近关闭');await act('.loom-panel>button');await wait(()=>d.contentView.children.length===2,'reopen');
  await wait(()=>exec(d,`document.querySelectorAll('nav>div').length===2`),'desktop tabs');
  await new Promise(r=>setTimeout(r,400));d.close();await wait(()=>!desktop(),'desktop closed');
  await core.openDesktop();
  await wait(()=>desktop()&&exec(desktop(),`document.querySelectorAll('nav>div').length===1&&!!document.querySelector('.loom-home')`),'cold launch openDesktop from app launcher');
  desktop().close();await wait(()=>!desktop(),'cold-launched desktop closed');
  await run(`provider.openBrowserTab({forceNew:true}).then(()=>true)`);assert.ok(await run(`!!document.querySelector('.loom-search input') && getComputedStyle(document.querySelector('.loom-home').parentElement).backgroundImage.includes('wallpaper')`));await click(a,'.loom-start button:nth-child(3)');
  await wait(()=>desktop()&&desktop().contentView.children.length===1,'restore');assert.equal(await exec(desktop(),`document.querySelectorAll('nav>div').length`),2);
  await exec(desktop(),`window.loom.browserView({op:'profile',data:{op:'createFolder',folder:'跨窗同步/子夹'}})`);
  await wait(()=>run(`[...document.querySelectorAll('main>section:not([hidden]) .loom-bar-folder')].some(n=>n.textContent.includes('跨窗同步'))`),'dual-host live profile broadcast');
  await run(`(()=>{const f=document.querySelector('main>section:not([hidden]) .loom-search');f.querySelector('input').value=${JSON.stringify(url)};f.requestSubmit()})()`);
  await wait(()=>a.contentView.children.some(item=>item.getVisible()&&item.webContents.getURL()===url),'home navigation');
  desktop().destroy();a.destroy();server.close();app.exit(0);
 }).catch(e=>{console.error(e);app.exit(1)});
}