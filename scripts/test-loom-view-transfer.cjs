const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
if (!process.versions.electron) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'loom-p0-'));
 const env={...process.env,LOOM_PROBE:root};delete env.ELECTRON_RUN_AS_NODE;
 try {
  const result=require('node:child_process').spawnSync(require('electron'),[__filename],{env,stdio:'inherit',timeout:30000});
  process.exitCode=result.status??1;
 } finally {fs.rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:200})}
 return;
}
const {app,BrowserWindow,WebContentsView}=require('electron');
const root=process.env.LOOM_PROBE;
if(!root)throw Error('Run via node scripts/test-loom-view-transfer.cjs');
app.setPath('userData',root);
const run=async()=>{
 console.log(process.versions.electron,process.execPath);
 const host=()=>new BrowserWindow({show:false,width:520,height:500});
 const a=host(),b=host(); const tabs=[];
 const url=p=>require('node:url').pathToFileURL(path.resolve(__dirname,'..',p)).href;
 const fixture=path.join(root,'pane.html');
 fs.writeFileSync(fixture,`<!doctype html><link rel="stylesheet" href="${url('styles/ui-system/side-pane-browser.css')}"><div class="vcp-ui-scope" style="height:420px"></div>`);
 await a.loadFile(fixture);
 const sizes=await a.webContents.executeJavaScript(`(async()=>{
  const {createBrowserSideProvider}=await import(${JSON.stringify(url('modules/ui-system/side-pane/browserSideProvider.js'))});
  const el=document.querySelector('div'),tabs=[1,2].map(n=>({id:'browser:'+n,kind:'browser',title:'Page '+n}));
  let opened;
  await createBrowserSideProvider({document,api:null,sidePaneController:{getSnapshot:()=>({tabs}),openTab:t=>{opened=t.id}}}).mountTab(tabs[0],el);
  const get=s=>el.querySelector('.side-browser-'+s);
  return [320,390,479,480,760,1050].map(width=>{
   el.style.width=width+'px';
   const rect=s=>get(s).getBoundingClientRect();
   const phone=width<480;
   if(phone){get('quick').lastChild.click();if(!rect('tabs').height)throw Error('drawer hidden');get('tabs').lastChild.click();if(opened!==tabs[1].id)throw Error('switch failed')}
   if(rect('tabs').height||rect('nav').right>width+9||rect('field').width<100||(phone?rect('nav').top<rect('body').bottom:rect('nav').top>rect('body').top))throw Error('layout '+width);
   return [width,rect('field').width];
  });
 })()`);
 console.log('pane/address widths',sizes);
 for(let i=0;i<3;i++){
  const v=new WebContentsView({webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,partition:'loom-p0'}});
  a.contentView.addChildView(v);v.setBounds({x:10,y:50,width:330,height:380});
  const w=v.webContents; await w.loadURL('data:text/html,<input>');
  await w.executeJavaScript(`document.querySelector('input').value='draft${i}';window.marker=${i}`);
  let nav=0;w.on('did-start-navigation',()=>nav++);
  tabs.push({v,id:w.id,check:async()=>{assert.equal(w.id,v.webContents.id);assert.deepEqual(await w.executeJavaScript(`[marker,document.querySelector('input').value]`),[i,'draft'+i]);assert.equal(nav,0)}});
 }
 const {transferViews}=require('../modules/loom/browserTransfer');
 const move=(list,from,to)=>transferViews(from,to,list.map(t=>t.v),{x:0,y:80,width:460,height:350});
 const original=tabs[1].v.setBounds;
 let fail=true;
 tabs[1].v.setBounds=function(rect){if(fail){fail=false;throw new Error('fault')}return original.call(this,rect)};
 assert.throws(()=>move([tabs[2],tabs[1]],a,b),/fault/);
 tabs[1].v.setBounds=original;
 assert.deepEqual(a.contentView.children.map(v=>v.webContents.id),tabs.map(t=>t.id));
 assert.equal(b.contentView.children.length,0);
 for(const t of tabs){assert.equal(t.v.getBounds().width,330);await t.check()} 
 for(const group of [tabs.slice(1,2),tabs]){move(group,a,b);for(const t of tabs)await t.check();move(group,b,a)}
 move(tabs,a,b);a.destroy();for(const t of tabs){await t.check();t.v.webContents.close()}
 b.destroy(); console.log('PASS: 3 pages, single + group + return + source destruction');
};
const timer=setTimeout(()=>app.exit(2),20000);
app.whenReady().then(run).then(()=>{clearTimeout(timer);app.exit(0)},e=>{console.error(e);app.exit(1)});
