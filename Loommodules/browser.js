import {createBrowserSideProvider} from '../modules/ui-system/side-pane/browserSideProvider.js';
const api=window.loom,strip=document.querySelector('nav'),pages=document.querySelector('main'),status=document.querySelector('output');
const tabs=[],views=new Map(),recent=[];
const overlay=navigator.windowControlsOverlay;
function layoutCaption(){
 const root=document.documentElement,area=overlay?.getTitlebarAreaRect();
 root.classList.toggle('overlay',!!overlay?.visible);
 if(!overlay?.visible)return;
 root.style.setProperty('--cap-h',area.height+'px');
 root.style.setProperty('--cap-w',area.width+'px');
 root.style.setProperty('--cap-x',area.x+'px');
}
overlay?.addEventListener('geometrychange',layoutCaption);
window.addEventListener('resize',layoutCaption);
layoutCaption();
let active,saveTimer,msgTimer;
function notify(msg){status.textContent=msg;status.hidden=false;clearTimeout(msgTimer);msgTimer=setTimeout(()=>{status.hidden=true},3000)}
function save(){if(!tabs.length)return;clearTimeout(saveTimer);saveTimer=setTimeout(()=>{if(tabs.length)void api.browserView({op:'workspace',rows:tabs.map(t=>({url:t.payload?.url,title:t.title,active:t.id===active}))})},250)}
function render(){
 strip.replaceChildren();
 for(const t of tabs){
  const row=document.createElement('div'),name=document.createElement('button'),close=document.createElement('button');
  row.draggable=true;row.classList.toggle('current',active===t.id);name.textContent=t.title||'新标签页';name.title=t.payload?.url||name.textContent;close.textContent='×';close.title='关闭标签页';
  row.addEventListener('dragstart',e=>e.dataTransfer.setData('application/x-loom-tab',t.id));row.addEventListener('dragover',e=>e.preventDefault());
  row.addEventListener('drop',e=>{e.preventDefault();const i=tabs.findIndex(x=>x.id===e.dataTransfer.getData('application/x-loom-tab'));if(i<0)return;const j=tabs.indexOf(t);tabs.splice(j,0,...tabs.splice(i,1));render()});
  name.addEventListener('click',()=>controller.openTab(t));close.addEventListener('click',()=>controller.closeTab(t.id));row.append(name,close);strip.append(row);
 }
 strip.querySelector('.current')?.scrollIntoView({inline:'nearest'});save();
}
const controller={
 getSnapshot:()=>({tabs,activeTabId:active}),setVisible(){},getRecentlyClosedTabs:()=>recent,
 reopenClosedTab(id){const i=recent.findIndex(r=>r.id===id);if(i>=0)return this.openTab(recent.splice(i,1)[0].tab)},
 updateTab(id,patch){const t=tabs.find(x=>x.id===id);if(t){Object.assign(t,patch);render()}},
 async openTab(t){
  if(!tabs.some(x=>x.id===t.id))tabs.push(t);
  active=t.id;for(const [id,v] of views)v.el.hidden=id!==active;
  let v=views.get(active);
  if(!v){const el=document.createElement('section');pages.append(el);v={el,ready:provider.mountTab(t,el)};views.set(active,v)}
  render();const h=await v.ready;if(active===t.id){h.resume();h.focus()}return h;
 },
 async closeTab(id,{discard=false}={}){
  const i=tabs.findIndex(t=>t.id===id);if(i<0)return;const [tab]=tabs.splice(i,1),v=views.get(id);views.delete(id);
  if(!discard){recent.unshift({tab,id,title:tab.title});if(recent.length>30)recent.pop()}
  if(v){v.el.remove();await (await v.ready).dispose()}
  if(!tabs.length){clearTimeout(saveTimer);if(discard){await api.browserView({op:'workspace',rows:[]});window.close()}else await provider.openBrowserTab({forceNew:true});return}
  if(active===id)await this.openTab(tabs[Math.min(i,tabs.length-1)]);else render();
 },
 async restore(rows){const batch=rows.map(r=>({id:'browser:'+crypto.randomUUID(),title:r.title,kind:'browser',payload:{url:r.url}}));tabs.push(...batch);return this.openTab(batch[rows.findIndex(r=>r.active)]||batch[0])}
};
const provider=createBrowserSideProvider({api,sidePaneController:controller,notify});
api.onBrowserReceive(async rows=>{if(rows.lazy)return controller.restore(rows.lazy);for(const row of rows)await controller.openTab(row)});
void api.browserView({op:'ready'});
api.onBrowserAgentRequest(async request=>{try{const data=await provider.handleAgentRequest(request);await api.browserAgentResponse({requestId:request.requestId,success:true,data})}catch(e){await api.browserAgentResponse({requestId:request.requestId,success:false,error:e.message})}});
document.querySelector('header>button').addEventListener('click',()=>provider.openBrowserTab({forceNew:true}));
window.addEventListener('error',e=>notify(e.message));window.addEventListener('unhandledrejection',e=>notify(e.reason?.message||'操作失败'));
window.addEventListener('beforeunload',()=>{if(tabs.length)void api.browserView({op:'workspace',rows:tabs.map(t=>({url:t.payload?.url,title:t.title,active:t.id===active}))})});

async function syncHomeTheme(){
 const theme=await api.browserView({op:'homeTheme'}).catch(()=>null);
 if(!theme)return;
 document.body.dataset.vcpTheme=theme.mode;
 const key='--chat-wallpaper-'+theme.mode;
 if(theme.image&&CSS.supports('background-image',theme.image))document.body.style.setProperty(key,theme.image);
 else document.body.style.removeProperty(key);
 window.dispatchEvent(new Event('loom-wallpaper'));
}
window.addEventListener('focus',syncHomeTheme);void syncHomeTheme();