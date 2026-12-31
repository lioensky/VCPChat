import {createMessageSkeleton} from '/modules/renderer/domBuilder.js';
import {createDocumentContentSurface} from '/modules/renderer/documentContentSurface.js';
const $=s=>document.querySelector(s),input=$('#messageInput'),send=$('#sendMessageBtn'),root=$('#chatMessages'),status=$('.chat-header [role=status]'),title=$('#title'),search=$('#search');
input.disabled=send.disabled=true;
const center=window.notificationCenter.mount(),drafts=new Map();
let token='',owners=[],owner,tab='agents',current;
function button(label,click){const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=click;return b;}
function note(message){window.notificationRenderer.renderVCPLogNotification({type:'WebLab',message},null,$('#notificationsList'));center.update();$('#bell').textContent='通知 '+center.getCounts().all;}
function drawer(side){if(matchMedia('(min-width:901px)').matches)document.body.classList.toggle('hide-'+side);else document.body.dataset.drawer=document.body.dataset.drawer===side?'':side;}
$('#nav').onclick=()=>drawer('left');$('#bell').onclick=()=>drawer('right');
document.addEventListener('keydown',e=>{if(e.key==='Escape')document.body.dataset.drawer='';});
document.addEventListener('click',e=>{if(!e.target.closest('aside,#nav,#bell'))document.body.dataset.drawer='';});
async function api(action,data={},signal){
  const res=await fetch('/chat',{method:'POST',headers:{'Content-Type':'application/json','X-WebLab':token},body:JSON.stringify({action,...data}),signal:signal||AbortSignal.timeout(action==='connect'?90000:35000)});
  if(!res.ok)throw Error(res.status===401?'授权过期，请刷新':`请求失败 ${res.status}`);
  return action==='view'?res:res.json();
}
function list(next=tab){
  if(next!==tab)search.value='';tab=next;
  for(const b of document.querySelectorAll('[data-tab]'))b.classList.toggle('active',b.dataset.tab===tab);
  for(const id of ['Agents','Topics']){const p=$('#tabContent'+id),on=id.toLowerCase()===tab;p.classList.toggle('active',on);p.setAttribute('aria-hidden',String(!on));}
  const agents=tab==='agents',ul=$(agents?'#agentList':'#topicList');ul.replaceChildren();
  const items=agents?owners:owner?.topics||[];
  for(const x of items){const label=x.name||x.title;if(!label.toLowerCase().includes(search.value.trim().toLowerCase()))continue;
    const li=document.createElement('li'),b=button('',()=>{if(agents){owner=x;search.value='';list('topics');}else open(owner,x);});
    b.dataset.key=x.id;b.setAttribute('aria-current',String(agents?x===owner:current?.topic===x));
    const icon=document.createElement('span');icon.textContent=agents?(x.type==='group'?'群':Array.from(label)[0]):'·';
    const text=document.createElement('span');text.textContent=label;const count=document.createElement('small');count.textContent=agents?x.topics.length:'';b.append(icon,text,count);li.append(b);ul.append(li);
  }
  if(!ul.children.length)ul.textContent='没有匹配项';
}
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=()=>list(b.dataset.tab);search.oninput=()=>list();
const older=button('更早消息',()=>load(current,true)),stop=button('■ 停止',halt);stop.id='halt';stop.title='中止当前回复，排队的用户消息会退回桌面';older.id='older';older.hidden=stop.hidden=true;
root.before(older);send.before(stop);input.maxLength=12000;
function controls(c){if(c!==current)return;
  input.disabled=!c.ready||c.owner.type!=='agent';send.disabled=input.disabled||!!c.reply||c.posting;
  stop.hidden=!c.reply||input.disabled;stop.disabled=c.stopping===c.reply;older.hidden=!c.start||!!c.reply;older.disabled=!!c.loading;
}
import {createStableBoundaryState} from '/modules/renderer/streamStableBoundary.js';
function liveBody(root,createHost){
  const scanner=createStableBoundaryState(),appendEpoch={},blocks=[];
  let source='',offset=0,raf=0,disposed=false;
  const tail=document.createElement('div');
  tail.className='web-tail';root.append(tail);
  const preview=createHost(tail);
  function paintBlock(el,host,text,stable){
    try{
      const valid=host.mount(text);
      if(stable||!/^ {0,3}(```|~~~)/m.test(text))host.renderDiagrams(valid);
      void host.renderMath(valid).catch(()=>{});
      if(stable)for(const code of el.querySelectorAll('pre code'))host.highlightCode(code);
    }catch{host.clear();el.textContent=text;}
  }
  function flush(){
    raf=0;if(disposed||!root.isConnected)return;
    const sc=root.closest('.chat-messages-container');
    const follow=sc&&sc.scrollHeight-sc.scrollTop-sc.clientHeight<100;
    const {cutoff}=scanner.update(source,{appendEpoch});
    if(cutoff>offset){
      const el=document.createElement('div');el.className='web-stable';tail.before(el);
      const host=createHost(el);blocks.push(host);
      paintBlock(el,host,source.slice(offset,cutoff),true);offset=cutoff;
    }
    if(source.length>offset)paintBlock(tail,preview,source.slice(offset),false);
    else preview.clear();
    if(follow)sc.scrollTop=sc.scrollHeight;
  }
  return {
    append(text){source+=text;if(!raf)raf=requestAnimationFrame(flush);},
    dispose(){disposed=true;cancelAnimationFrame(raf);scanner.reset();preview.dispose();for(const host of blocks)host.dispose();}
  };
}
function panel(m,c,stream=false){
  const {messageItem,contentDiv}=createMessageSkeleton({...m,name:m.name||(m.role==='user'?'我':c.owner.name),isGroupMessage:c.owner.type==='group'},{},c.owner,{document});
  const createHost=el=>createDocumentContentSurface({root:el,parser:window.marked,sanitize:(html,opts)=>window.DOMPurify.sanitize(html,{...opts,FORBID_TAGS:[...(opts.FORBID_TAGS||[]),'input','button','textarea','select','video','audio'],FORBID_ATTR:['style','id','name','srcset'],ALLOW_DATA_ATTR:false,ADD_ATTR:['data-mermaid-code']})});
  const host=stream?liveBody(contentDiv,createHost):createHost(contentDiv);
  const item={node:messageItem,host,contentDiv};
  if(stream){contentDiv.classList.add('draft');messageItem.classList.add('streaming');}
  else {const valid=host.mount(m.content,{role:m.role});item.finish=()=>{host.renderDiagrams(valid);void host.renderMath(valid);};}
  return item;
}
function clear(c){for(const it of c.items.values())it.host.dispose();c.items.clear();c.live?.host.dispose();c.live=null;}
function paint(c){
  const sc=root.parentElement,follow=sc.scrollHeight-sc.scrollTop-sc.clientHeight<90||!c.items.size;
  const keep=new Set(c.messages.map(m=>m.id));
  for(const [id,it] of c.items)if(!keep.has(id)){it.host.dispose();it.node.remove();c.items.delete(id);}
  let prev=older;
  for(const m of c.messages){if(m.id===c.reply)continue;
    let it=c.items.get(m.id);if(!it||it.text!==m.content){it?.host.dispose();it?.node.remove();it=panel(m,c);it.text=m.content;c.items.set(m.id,it);}
    const before=prev===older?root.firstChild:prev.nextSibling;if(before!==it.node)root.insertBefore(it.node,before);prev=it.node;it.finish?.();it.finish=null;
  }
  if(follow)sc.scrollTop=sc.scrollHeight;
}
async function load(c,back=false){
  if(!c||current!==c)return;
  if(c.loading){c.dirty=true;return;}
  c.loading=(async()=>{
    const snap=await api('history',{target:c.target,before:back?c.start:undefined});if(current!==c)return;
    const sc=root.parentElement,height=sc.scrollHeight;
    const rows=back?[...snap.messages,...c.messages]:snap.messages;
    c.messages=[...new Map(rows.map(m=>[m.id,m])).values()];c.start=snap.start;paint(c);
    if(!back&&c.owner.type==='agent')c.ready=true;
    if(back)sc.scrollTop+=sc.scrollHeight-height;
  })();controls(c);
  try{await c.loading;}catch(e){if(current===c)status.textContent=e.message;}finally{c.loading=null;controls(c);if(c.dirty){c.dirty=false;void load(c);}}
}
function resetTurn(c){c.live?.host.dispose();c.live?.node.remove();c.live=null;c.reply=null;c.stopping=null;}
async function frame(c,f){
  if(f.reset){resetTurn(c);c.ready=false;status.textContent='已连接';}
  let refresh=f.reset||f.refresh;
  for(const t of f.turns){
    if(['completed','cancelled','failed','retracted','gone','unsaved'].includes(t.phase)){
      if(t.id===c.reply)resetTurn(c);refresh=true;
      status.textContent=({completed:'已完成',cancelled:'已中止',failed:'回复失败',unsaved:'尚未落盘',gone:'同步历史',retracted:'已撤回'})[t.phase];note(status.textContent);continue;
    }
    if(c.reply!==t.id){resetTurn(c);c.reply=t.id;c.live=panel({id:t.id,role:'assistant',timestamp:Date.now()},c,true);root.append(c.live.node);}
    const sc=root.parentElement,follow=sc.scrollHeight-sc.scrollTop-sc.clientHeight<100;
    if(t.text)c.live.host.append(t.text);status.textContent=t.phase==='waiting'?'准备中':'生成中';if(follow)sc.scrollTop=sc.scrollHeight;
  }
  controls(c);if(refresh)void load(c);
}
async function subscribe(c){
  while(current===c&&!c.controller.signal.aborted){
    try{
      const resp=await api('view',{target:c.target},c.controller.signal);
      const reader=resp.body.pipeThrough(new TextDecoderStream()).getReader();let tail='';
      try{for(;;){const {value,done}=await reader.read();if(done||current!==c)break;
        const lines=(tail+value).split('\n');tail=lines.pop();for(const line of lines){if(current!==c)return;await frame(c,JSON.parse(line));}
      }}finally{await reader.cancel().catch(()=>{});}
    }catch(e){if(current!==c)return;if(e.message.includes('授权')){status.textContent=e.message;c.ready=false;controls(c);return;}}
    if(current!==c)return;c.ready=false;controls(c);status.textContent='重新连接中';await new Promise(r=>setTimeout(r,1800));
  }
}
function open(o,t){
  if(current){drafts.set(current.key,input.value);current.controller.abort();clear(current);}root.replaceChildren();document.body.dataset.drawer='';
  const target={ownerId:o.id,ownerType:o.type,topicId:t.id};
  const c=current={target,owner:o,topic:t,key:JSON.stringify(target),items:new Map(),messages:[],controller:new AbortController()};
  owner=o;input.value=drafts.get(c.key)||'';title.textContent=o.name+' · '+t.title;title.title=title.textContent;status.textContent='连接中';list();controls(c);
  if(o.type==='group'){status.textContent='群聊只读';void load(c);}else void subscribe(c);
}
async function submit(){
  const c=current,text=input.value.trim();if(!c||!text||send.disabled||!c.ready||c.owner.type!=='agent'||c.reply)return;
  const id=crypto.randomUUID();c.posting=true;controls(c);status.textContent='提交中';
  try{await api('send',{target:c.target,text,id});if(current!==c)return;
    if(input.value.trim()===text)input.value='';if(status.textContent==='提交中')status.textContent='已受理';await load(c);
  }catch{if(current===c){status.textContent='未确认，请先核对历史';void load(c);}}
  finally{c.posting=false;controls(c);}
}
async function halt(){const c=current,reply=c?.reply;if(!reply||stop.disabled)return;
  c.stopping=reply;controls(c);status.textContent='请求停止';
  try{const a=await api('stop',{target:c.target,reply});if(current===c&&reply===c.reply)status.textContent=a.stale?'该轮已结束':'等待内核确认';}
  catch{if(current===c&&reply===c.reply){c.stopping=null;status.textContent='停止未确认';controls(c);}}
}
send.onclick=submit;input.onkeydown=e=>{if(!e.isComposing&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();void submit();}};
input.oninput=()=>{input.style.height='auto';input.style.height=Math.min(input.scrollHeight,160)+'px';};
const code=String(100000+crypto.getRandomValues(new Uint32Array(1))[0]%900000);
const login=button('连接本机 VChat · '+code,async()=>{
  login.disabled=true;try{
    if(!token)token=(await api('connect',{code})).token;
    owners=(await api('catalog')).owners;login.remove();list();title.textContent='选择助手与话题';status.textContent='已授权';
    note(`目录已载入 · ${owners.length} 个助手与群组`);
    document.body.dataset.drawer='left';
  }catch(e){login.disabled=false;status.textContent=e.message;}
});login.id='login';title.textContent='VChat Web';status.textContent='请核对桌面验证码';root.append(login);
window.addEventListener('pagehide',()=>{current?.controller.abort();if(token)void fetch('/chat',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json','X-WebLab':token},body:'{"action":"close"}'}).catch(()=>{});});window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});