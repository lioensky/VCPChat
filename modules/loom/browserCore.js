'use strict';
const path=require('node:path');
const crypto=require('node:crypto');
const {app,BrowserWindow,WebContentsView,Menu,shell,clipboard}=require('electron');
const {transferViews}=require('./browserTransfer');
const {BrowserProfile,safeURL,normalizeFolderPath}=require('./browserProfile');
const {createApplicationSenderGuard}=require('../ipc/applicationSender');
const file='Loommodules/browser.html';
const tabs=new Map(),downloads=new Map();
let desktop,opening,profile,downloadId=0,signalReady;
const store=()=>profile??=new BrowserProfile(path.join(app.getPath('userData'),'loom-browser.sqlite'));
const isDesktop=createApplicationSenderGuard({pages:[file],getWebContents:()=>desktop?.webContents});
function track(item,filename){
 const id=++downloadId,d={id,filename,state:'progressing',item};downloads.set(id,d);
 item.once('done',(_,state)=>{d.state=state;d.path=item.getSavePath();d.item=null;for(const [key,v] of downloads)if(downloads.size>100&&!v.item)downloads.delete(key)});
}
function guarded(fn){try{fn()}catch(e){console.warn('[Loom Browser]',e.message)}}
async function openWindow(){
 if(opening)return opening;
 if(desktop&&!desktop.isDestroyed())return desktop;
 const previous=JSON.parse(store().get('desktop')||'[]');
 const win=desktop=new BrowserWindow({title:'Loom Browser',...(process.platform==='win32'?{titleBarStyle:'hidden',titleBarOverlay:{height:40,color:'#00000000',symbolColor:require('electron').nativeTheme.shouldUseDarkColors?'#eeeeee':'#202124'}}:{}),width:1200,height:820,minWidth:320,minHeight:340,show:false,autoHideMenuBar:true,webPreferences:{preload:path.resolve(__dirname,'../../preloads/loomBrowser.js'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.loomPrevious=previous;
 if(process.platform==='win32'){
  const {nativeTheme}=require('electron');
  const sync=()=>{if(!win.isDestroyed())win.setTitleBarOverlay({symbolColor:nativeTheme.shouldUseDarkColors?'#eeeeee':'#202124'})};
  nativeTheme.on('updated',sync);win.once('closed',()=>nativeTheme.off('updated',sync));
 }
 win.webContents.__vcpOwnWindowOpenHandler=true;
 win.removeMenu();win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 win.webContents.on('will-navigate',e=>e.preventDefault());
 win.once('closed',()=>{if(desktop===win)desktop=null});
 let timer;
 const ready=new Promise((resolve,reject)=>{signalReady=resolve;timer=setTimeout(()=>reject(Error('浏览器窗口初始化超时')),8000)});
 opening=Promise.all([ready,win.loadFile(path.resolve(__dirname,'../..',file))]).then(()=>win).catch(e=>{if(!win.isDestroyed())win.destroy();throw e}).finally(()=>{clearTimeout(timer);opening=null;signalReady=null});return opening;
}
async function openDesktop(rawUrl){
 const url=safeURL(rawUrl)||undefined;
 const existed=Boolean(desktop&&!desktop.isDestroyed());
 const dest=await openWindow();
 if(!dest||dest.isDestroyed())throw Error('窗口未就绪');
 if(!existed||url){
  dest.webContents.send('browser:receive',[{id:'browser:'+crypto.randomUUID(),kind:'browser',title:'浏览器',closable:true,icon:'public',scopeMode:'global',payload:{url}}]);
 }
 if(dest.isMinimized())dest.restore();
 dest.show();dest.focus();
 return true;
}
function notifyProfileChanged(env){
 const targets=new Set([env?.main?.()?.webContents,desktop?.webContents]);
 for(const wc of targets)if(wc&&!wc.isDestroyed())wc.send('browser:view-event',{name:'profile-changed'});
}
function release(t){
 if(tabs.get(t.id)!==t)return;
 tabs.delete(t.id);if(!t.win.isDestroyed())t.win.contentView.removeChildView(t.view);
 t.unbind?.();if(!t.w.isDestroyed())t.w.close();
}
const hosts=new WeakMap();
function bind(t,win){
 t.unbind?.();t.win=win;t.sender=win.webContents;
 const host=t.sender;
 if(!hosts.has(host)){
  const group=new Set();hosts.set(host,group);
  const gone=()=>{for(const item of [...group])release(item)};
  host.once('destroyed',gone);
  host.on('did-start-navigation',(e,_url,same,main)=>{if((e.isMainFrame??main)&&!(e.isSameDocument??same))gone()});
  host.on('render-process-gone',gone);
 }
 const group=hosts.get(host);group.add(t);t.unbind=()=>group.delete(t);
}
function emit(t,name,extra={}){
 if(t.sender.isDestroyed()||!t.key||t.w.isDestroyed())return;
 const w=t.w,h=w.navigationHistory;
 t.sender.send('browser:view-event',{key:t.key,name,id:w.id,url:w.getURL(),back:h.canGoBack(),forward:h.canGoForward(),...extra});
}
function wire(t){
 const w=t.w;
 w.once('destroyed',()=>{t.unbind();if(tabs.get(t.id)===t)tabs.delete(t.id)});
 for(const name of ['dom-ready','did-start-loading','did-stop-loading','media-started-playing','media-paused'])w.on(name,()=>emit(t,name));
 const visit=name=>{guarded(()=>{if(safeURL(w.getURL())){const z=Number(store().get('zoom:'+new URL(w.getURL()).origin));if(z>=0.25&&z<=4)w.setZoomFactor(z);store().visit(w)}});emit(t,name)};
 w.on('did-navigate',()=>visit('did-navigate'));
 w.on('did-navigate-in-page',(e,url,main)=>{if((e.isMainFrame??main)!==false)visit('did-navigate-in-page')});
 w.on('page-title-updated',(_,title)=>{guarded(()=>store().title(w));emit(t,'page-title-updated',{title})});
 w.on('did-fail-load',(_,errorCode,errorDescription,validatedURL,isMainFrame)=>emit(t,'did-fail-load',{errorCode,errorDescription,validatedURL,isMainFrame}));
 w.on('render-process-gone',(_,details)=>emit(t,'render-process-gone',{details}));
 w.on('found-in-page',(_,r)=>emit(t,'matches',{text:r.activeMatchOrdinal+' / '+r.matches}));
 w.on('before-input-event',(e,i)=>{if(i.type==='keyDown'&&!i.isComposing&&(i.control||i.meta)&&!i.alt&&(i.shift?/^(t|b|o|\+)$/i:/^(d|h|l|t|w|f|j|0|=|\+|-)$/i).test(i.key)){e.preventDefault();emit(t,'hotkey',{keyName:i.key,shift:i.shift})}});
 w.on('context-menu',(_,p)=>{
  const list=[];
  if(/^https?:/.test(p.linkURL))list.push({label:'在新标签页打开',click:()=>t.sender.send('browser:open-tab',{url:p.linkURL})},{label:'复制链接',click:()=>clipboard.writeText(p.linkURL)});
  if(p.mediaType==='image')list.push({label:'复制图片',click:()=>w.copyImageAt(p.x,p.y)});
  if(p.isEditable)list.push({role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'});else if(p.selectionText)list.push({role:'copy'});
  list.push({label:'后退',enabled:w.navigationHistory.canGoBack(),click:()=>w.navigationHistory.goBack()},{label:'刷新',click:()=>w.reload()},{label:'收藏此页',click:()=>emit(t,'hotkey',{keyName:'d'})});Menu.buildFromTemplate(list).popup({window:t.win});
 });
}
const editors=new WeakMap();
async function editBookmark(parent,raw,title,defaultFolder='',env){
 const url=safeURL(raw);if(!url)throw Error('不保存含凭据或登录回调的地址');
 if(editors.has(parent)){editors.get(parent).focus();return false}
 const modal=new BrowserWindow({parent,modal:true,show:false,frame:false,resizable:false,minimizable:false,maximizable:false,width:430,height:392,useContentSize:true,webPreferences:{preload:path.resolve(__dirname,'../../preloads/loomBookmark.js'),nodeIntegration:false,sandbox:true,contextIsolation:true}});
 editors.set(parent,modal);
 const wc=modal.webContents;
 wc.setWindowOpenHandler(()=>({action:'deny'}));wc.on('will-navigate',e=>e.preventDefault());
 const close=()=>{if(!modal.isDestroyed())modal.destroy()};
 parent.once('closed',close);wc.once('render-process-gone',close);
 let result;
 const closed=new Promise(resolve=>modal.once('closed',()=>{editors.delete(parent);parent.off('closed',close);resolve()}));
 try{
  const [saved,tree]=await Promise.all([store().run({op:'lookup',url}),store().run({op:'tree'}),modal.loadFile(path.resolve(__dirname,'../../Loommodules/bookmark.html'))]);
  if(modal.isDestroyed())return false;
  wc.ipc.once('loom:bookmark-result',(event,data)=>{
   if(event.senderFrame===wc.mainFrame&&(data?.action==='mark'||(saved&&data?.action==='remove')))result={op:data.action,url,title:data.title,folder:data.folder};
   close();
  });
  const initialFolder=saved?saved.folder:normalizeFolderPath(defaultFolder,{lenient:true});
  wc.send('loom:bookmark-init',{host:new URL(url).host,title:saved?.title||String(title||new URL(url).hostname).slice(0,256),folder:initialFolder||'',folders:tree?.folders||[],saved:!!saved});
  modal.show();await closed;
  if(!result||parent.isDestroyed())return false;
  await store().run(result,parent);notifyProfileChanged(env);return true;
 }finally{close()}
}
const PROFILE_MUTATION_OPS=new Set(['mark','remove','moveBookmark','createFolder','renameFolder','moveFolder','deleteFolder','import']);
async function popupFolderMenu(win,sender,p){
 const root=normalizeFolderPath(p.folder);
 if(!root||![p.x,p.y].every(Number.isFinite))throw Error('菜单参数无效');
 const data=store().subtree(root,450);
 const byParent=new Map(),byDir=new Map();
 for(const f of data.folders){
  if(f===root)continue;
  const idx=f.lastIndexOf('/'),par=idx<0?'':f.slice(0,idx),leaf=idx<0?f:f.slice(idx+1);
  let list=byParent.get(par);if(!list){list=[];byParent.set(par,list)}
  list.push({path:f,name:leaf});
 }
 for(const b of data.bookmarks){
  let list=byDir.get(b.folder);if(!list){list=[];byDir.set(b.folder,list)}
  list.push(b);
 }
 const escLabel=s=>String(s||'').slice(0,72).replaceAll('&','&&');
 const z=sender.getZoomFactor(),point=win.contentView.getBounds();
 const at=(n,limit)=>Math.max(0,Math.min(limit,Math.round(n*z)));
 return new Promise(resolve=>{
  let settled=false;
  const pick=val=>{if(!settled){settled=true;resolve(val)}};
  const build=(dir,depth=0)=>{
   const tpl=[],subs=byParent.get(dir)||[],bms=byDir.get(dir)||[];
   if(depth<8){
    for(const sub of subs)tpl.push({label:'📁 '+escLabel(sub.name),submenu:build(sub.path,depth+1)});
   }
   if(subs.length&&bms.length)tpl.push({type:'separator'});
   for(const bm of bms){
    tpl.push({label:escLabel(bm.title||bm.url),click:(_item,_w,ev)=>pick({action:(ev?.ctrlKey||ev?.metaKey||ev?.shiftKey)?'open-new':'navigate',url:bm.url})});
   }
   if(!subs.length&&!bms.length)tpl.push({label:'（空文件夹）',enabled:false});
   tpl.push({type:'separator'});
   if(bms.length>1){
    const urls=bms.slice(0,25).map(b=>b.url);
    tpl.push({label:`全部在新标签页打开 (${urls.length})`,click:()=>pick({action:'open-batch',urls})});
   }
   tpl.push({label:'新建子文件夹…',click:()=>pick({action:'new-subfolder',folder:dir})});
   tpl.push({label:'在收藏夹面板中管理…',click:()=>pick({action:'manage',folder:dir})});
   if(depth===0&&data.truncated)tpl.push({label:'书签较多，打开面板查看全部…',click:()=>pick({action:'manage',folder:root})});
   return tpl;
  };
  Menu.buildFromTemplate(build(root,0)).popup({window:win,x:at(p.x,Math.max(0,point.width-32)),y:at(p.y,point.height),callback:()=>setTimeout(()=>pick(null),30)});
 });
}
async function dispatch(sender,p,env){
 if(p?.op==='openDesktop')return openDesktop(p.url);
 const win=BrowserWindow.fromWebContents(sender),desk=win===desktop;
 if(!win||win.isDestroyed())throw Error('宿主已关闭');
 if(p.op==='ready'&&desk){signalReady?.();return true}
 if(p.op==='editBookmark')return editBookmark(win,p.url,p.title,p.folder,env);
 if(p.op==='folderMenu')return popupFolderMenu(win,sender,p);
 if(p.op==='homeTheme'&&desk){
  const source=env.main()?.webContents;if(!source||source.isDestroyed()||source.isLoadingMainFrame())return null;
  return source.executeJavaScript("(()=>{const mode=document.body.dataset.vcpTheme==='light'?'light':'dark';return {mode,image:getComputedStyle(document.body).getPropertyValue('--chat-wallpaper-'+mode).trim()}})()");
 }
 if(p.op==='more'){
  const {items,x,y}=p;
  if(!Array.isArray(items)||!items.length||items.length>32||![x,y].every(Number.isFinite))throw Error('菜单参数无效');
  const z=sender.getZoomFactor();
  const point=win.contentView.getBounds();

  const at=(n,limit)=>Math.max(0,Math.min(limit,Math.round(n*z)));
  const selected=await new Promise(resolve=>{
   const template=[];
   for(const item of items){
    if(item.separator&&template.length)template.push({type:'separator'});
    template.push({label:String(item.label).slice(0,80).replaceAll('&','&&'),enabled:!!item.enabled,click:()=>resolve(item.action)});
   }
   const done=()=>setTimeout(()=>resolve(null),30);
   // Native menu sizes are in DIP, independent of the renderer zoom.
   // Windows Menu.popup adds the content origin itself. Never add screen coordinates here.
   // Win32, current Chinese labels: 246 px outer width minus two 30 px shadows at 125%.
   const menuWidth=process.platform==='win32'?149:200;
   const left=Math.max(0,at(x,point.width)-menuWidth);
   Menu.buildFromTemplate(template).popup({window:win,x:left,y:at(y,point.height),callback:done});
  });
  if(selected!=='clear-data'||win.isDestroyed())return selected;
  const {response}=await require('electron').dialog.showMessageBox(win,{type:'question',message:'清除浏览缓存？',detail:'清理网页静态缓存、Service Worker 和离线缓存等，保留 Cookie、本地存储和浏览历史。',buttons:['取消','确认清理缓存'],defaultId:0,cancelId:0});
  return response===1?'confirm-clear-data':null;
 }
 if(p.op==='profile'&&p.data.op==='restore'&&desk)return win.loomPrevious;
 if(p.op==='profile'){
  const res=await store().run(p.data,win);
  if(PROFILE_MUTATION_OPS.has(p.data?.op)&&res)notifyProfileChanged(env);
  return res;
 }
 if(p.op==='workspace'&&desk)return store().workspace(p.rows);
 if(p.op==='downloads')return [...downloads.values()].reverse().map(d=>({id:d.id,filename:d.filename,state:d.state,received:d.item?.getReceivedBytes(),total:d.item?.getTotalBytes()}));
 if(p.op==='download'){const d=downloads.get(p.n);if(d?.item)d.item.cancel();else if(d?.state==='completed'&&d.path)shell.showItemInFolder(d.path);return}
 if(p.op==='move'){
  const rows=p.rows;
  if(!Array.isArray(rows)||!rows.length||rows.length>100||new Set(rows.map(r=>r.id)).size!==rows.length)throw Error('标签集无效');
  const dest=desk?env.main():await openWindow();
  if(!dest||dest.isDestroyed()||sender.isDestroyed()||(desk&&dest.webContents.isLoadingMainFrame()))throw Error('窗口未就绪');
  const live=[];
  for(const r of rows){const t=tabs.get(r.id);if(!t){if(r.key)throw Error('标签尚未就绪');continue}
   if(t.sender!==sender||!r.key||t.key!==r.key||t.w.isDestroyed())throw Error('标签归属已变化');live.push(t)}
  const service=env.service();
  if(live.some(t=>service?.targets.get(t.id)?.assistance)||[...(service?.pending?.values()||[])].some(r=>r.sender===sender))throw Error('请等待网页接管或宿主指令完成');
  if(live.length)transferViews(win,dest,live.map(t=>t.view),{x:0,y:0,width:1,height:1});
  for(const t of live){t.view.setVisible(false);t.key=null;bind(t,dest);env.rebind(t,sender);const inst=service?.targets.get(t.id);if(inst&&inst.view.webContents===t.w){inst.sender=t.sender;inst.window=dest}}
  const sent=rows.map(r=>({id:r.id,kind:'browser',title:r.title||'浏览器',closable:true,icon:'public',scopeMode:'global',payload:{url:tabs.get(r.id)?.w.getURL()||r.url||undefined,compact:!!r.compact}}));
  dest.webContents.send('browser:receive',!desk&&p.lazy&&!live.length?{lazy:rows}:sent);if(dest.isMinimized())dest.restore();dest.show();dest.focus();return true;
 }
 const {id,key,op,value}=p;
 if(!/^browser:[\w-]+$/.test(id)||!key)throw Error('无效页面');
 let t=tabs.get(id);
 if(op==='attach'){
  if(!env.valid(value))throw Error('不支持此协议');
  const reused=!!t;
  if(t){if(t.sender!==sender||t.key)throw Error('页面已被占用');t.key=key}
  else{
   const view=new WebContentsView({webPreferences:env.prefs});view.setVisible(false);win.contentView.addChildView(view);
   t={view,w:view.webContents,id,key};tabs.set(id,t);bind(t,win);wire(t);
   try{env.secure(t);if(value!=='about:blank')env.record(value)}catch(e){release(t);throw e}
  }
  emit(t,'did-attach');if(!reused)t.w.loadURL(value).catch(()=>{});else{emit(t,'did-navigate');emit(t,'page-title-updated',{title:t.w.getTitle()});emit(t,'dom-ready');emit(t,t.w.isLoading()?'did-start-loading':'did-stop-loading')}
  return t.w.id;
 }
 if(!t||t.sender!==sender||t.key!==key)return false;
 const w=t.w;
 switch(op){
 case 'dispose':release(t);break;
 case 'bounds':{
  if(!value){t.view.setVisible(false);break}
  const z=sender.getZoomFactor(),[mw,mh]=win.getContentSize();const [x,y,width,height]=value.map(n=>Math.round(n*z));
  if(![x,y,width,height].every(Number.isFinite)||x<0||y<0||width<1||height<1||x+width>mw+1||y+height>mh+1){t.view.setVisible(false);break}
  t.view.setBounds({x,y,width,height});t.view.setVisible(true);break;
 }
 case 'loadURL':if(!env.valid(value))throw Error('不支持此协议');env.record(value);w.loadURL(value).catch(()=>{});break;
 case 'goBack':case 'goForward':w.navigationHistory[op]();break;
 case 'reload':case 'stop':case 'focus':w[op]();break;
 case 'openDevTools':if(!app.isPackaged)w.openDevTools();break;
 case 'zoom':{const z=value===0?1:Math.max(.25,Math.min(4,w.getZoomFactor()+Math.sign(value)*.1));w.setZoomFactor(z);if(safeURL(w.getURL()))store().set('zoom:'+new URL(w.getURL()).origin,z);return Math.round(z*100)}
 case 'find':if(value.text)w.findInPage(value.text,{forward:!value.reverse,findNext:!value.next});else w.stopFindInPage('clearSelection');break;
 default:throw Error('未知浏览器命令');
 }
 return true;
}
module.exports={dispatch,isDesktop,track,openDesktop};