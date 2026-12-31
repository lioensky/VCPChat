import {createInternalChatRendererFactory} from '/modules/renderer/internalChatRenderer.js';
const $=s=>document.querySelector(s), input=$('#messageInput'), send=$('#sendMessageBtn'), status=$('[role=status]');
const live=document.body.dataset.cds==='yes';
const agents=live?[{id:'test',name:'诺诺',type:'agent',topics:[{id:'probe',title:'WebLab · 回环联调 0101',messages:[],draft:''}]}]:['Kerr','小克','小娜','Nova'].map((name,i)=>({name,id:'a'+i,type:'agent',topics:['自由聊天','实验记录'].map((title,j)=>({title,id:`t${i}-${j}`,messages:[],draft:''}))}));
let selected,topic,context,surface,renderer,conversation,busy=false,tab='agents';
const deny=()=>{throw Error('No durable writes in lab');};
const center=window.notificationCenter.mount();
function note(message){
  window.notificationRenderer.renderVCPLogNotification({type:'WebLab',message},null,$('#notificationsList'));
  center.update(); $('#bell').textContent='通知 '+center.getCounts().all;
}
function drawer(side){
  if(matchMedia('(min-width:901px)').matches)document.body.classList.toggle('hide-'+side);
  else document.body.dataset.drawer=document.body.dataset.drawer===side?'':side;
}
$('#nav').onclick=()=>drawer('left');$('#bell').onclick=()=>drawer('right');
document.addEventListener('keydown',e=>{if(e.key==='Escape')document.body.dataset.drawer='';});
document.addEventListener('click',e=>{if(!e.target.closest('aside,#nav,#bell'))document.body.dataset.drawer='';});
function list(){
  const owners=tab==='agents';
  for(const b of document.querySelectorAll('[data-tab]')) b.classList.toggle('active',b.dataset.tab===tab);
  for(const id of ['Agents','Topics']){
    const panel=$('#tabContent'+id),active=id.toLowerCase()===tab;
    panel.classList.toggle('active',active);panel.setAttribute('aria-hidden',String(!active));
  }
  const ul=$(owners?'#agentList':'#topicList');ul.replaceChildren();
  const query=$('#search').value.trim().toLowerCase();
  for(const item of owners?agents:selected.topics){
    const label=item.name||item.title;if(!label.toLowerCase().includes(query))continue;
    const li=document.createElement('li'),b=document.createElement('button');
    b.dataset.key=item.id;b.textContent=label;b.setAttribute('aria-current',String(item===(owners?selected:topic)));
    b.onclick=()=>openTopic(owners?item:selected,owners?item.topics[0]:item);li.append(b);ul.append(li);
  }
}
$('#search').oninput=list;
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=()=>{tab=b.dataset.tab;$('#search').value='';list();};
async function openTopic(agent,next){
  if(busy){status.textContent='请等待本轮完成';return;}
  document.body.dataset.drawer='';if(next===topic)return;
  busy=true;send.disabled=input.disabled=true;
  try{
  if(topic)topic.draft=input.value;
  await surface?.dispose();$('#chatMessages').replaceChildren();
  selected=agent;topic=next;context={agentId:agent.id,topicId:next.id};
  input.value=next.draft;$('#title').textContent=agent.name+' · '+next.title;
  surface=createInternalChatRendererFactory({
  currentSelectedItemRef:{get:()=>selected},currentTopicIdRef:{get:()=>context.topicId},getGlobalSettings:()=>({userName:'我',enableSmoothStreaming:false}),
  chatRepository:{getHistory:async()=>surface.conversation.historyRef.get(),saveHistory:deny},historyMutationAuthority:{replace:deny},
  uiHelperFunctions:{showToastNotification:console.info},chatAPI:{},getMarked:()=>window.marked
})({root:$('#chatMessages'),mode:'interactive'});
  ({renderer,conversation}=surface);
  conversation.historyRef.set([...topic.messages]);
  for(const m of topic.messages)await renderer.renderMessage({...m});
  list();status.textContent='本地模拟';
  }finally{busy=false;input.disabled=send.disabled=false;}
}
async function probe(action,text){
  const r=await fetch('/probe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,text}),signal:AbortSignal.timeout(10000)});
  if(!r.ok)throw Error('CDS '+r.status);
  return r.json();
}
let sent=false, timer, last='';
async function sync(){
  const snap=await probe('read');
  sent ||= snap.used;
  input.readOnly=true;input.value=sent?'':snap.text;
  send.disabled=sent||busy;
  const hash=JSON.stringify(snap.messages);
  if(hash!==last){
    topic.messages=snap.messages.map(m=>({...m,...context,name:m.role==='user'?'我':selected.name}));
    conversation.historyRef.set([...topic.messages]);
    $('#chatMessages').replaceChildren();
    for(const m of topic.messages)await renderer.renderMessage({...m});
    last=hash;
  }
  status.textContent=snap.verified?'已读回 PONG':sent?'已锁定 · 核对历史':'实发一次 · 点击发送';
  return snap.verified;
}
async function poll(){
  for(let i=0;i<60;i++){
    try{if(await sync()){note('CDS 已读回诺诺回复');return;}}catch{status.textContent='等待读回';}
    await new Promise(r=>{timer=setTimeout(r,1500)});
  }
  status.textContent='未确认 PONG · 请核对历史';
}
async function submit(){
  if(live){
    if(sent||busy||send.disabled)return;
    busy=sent=send.disabled=true;status.textContent='真实提交中';
    try{await probe('send',input.value);note('CDS 已受理，等待历史');}
    catch{note('未确认受理，不自动重发');}
    finally{busy=false;void poll();}
    return;
  }
  const text=input.value.trim(); if(!text||busy) return;
  busy=true; send.disabled=true; status.textContent='发送中';
  const id=crypto.randomUUID(); let started=false;
  const user={...context,id:crypto.randomUUID(),role:'user',name:'我',content:text,timestamp:Date.now()};
  try {
    const res=await fetch('/mock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text}),signal:AbortSignal.timeout(12000)});
    if(!res.ok) throw Error(`HTTP ${res.status}`);
    if(input.value.trim()===text) input.value='';
    conversation.historyRef.set([...conversation.historyRef.get(),user]);
    topic.messages.push(user);await renderer.renderMessage(user);
    await renderer.startStreamingMessage({...context,id,role:'assistant',name:selected.name,content:'',timestamp:Date.now()}); started=true;
    let pending='',fullResponse='',count=0,done=false;
    const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
    for(;;){const part=await reader.read();if(part.done)break;
      const lines=(pending+part.value).split('\n'); pending=lines.pop();
      for(const line of lines){const frame=JSON.parse(line);
        if(frame.done){done=true;continue;}
        fullResponse+=frame.chunk;renderer.appendStreamChunk(id,frame.chunk,context);
        status.textContent=`接收 ${++count}`;
      }
    }
    if(!done)throw Error('分片不完整');
    await renderer.projectStreamTerminal(id,'stop',context,{fullResponse});
    topic.messages.push({...context,id,role:'assistant',name:selected.name,content:fullResponse,timestamp:Date.now()});
    status.textContent=`完成 · ${count} 片`;note(`${selected.name} · ${topic.title} 已完成`);
  } catch(e){if(started)renderer.discardStreamingMessage(id);status.textContent=e.message;console.error(e);}
  finally {busy=false;send.disabled=false;}
}
send.addEventListener('click',submit);
input.addEventListener('keydown',e=>{if(!e.isComposing&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();submit();}});
window.addEventListener('pagehide',e=>{if(!e.persisted){center.dispose();void surface?.dispose();}});
await openTopic(agents[0],agents[0].topics[0]);
if(live){
  send.disabled=input.readOnly=true;status.textContent='读取测试话题';
  window.addEventListener('pagehide',()=>clearTimeout(timer));
  try{if(!await sync()&&sent)void poll();}
  catch{send.disabled=true;status.textContent='CDS 暂不可用 · 请刷新';}
}else note('本地模拟 · 刷新清空');
