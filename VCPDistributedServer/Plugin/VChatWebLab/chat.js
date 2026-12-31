'use strict';
const {randomUUID,createHash}=require('node:crypto');
const {once}=require('node:events');
const key=t=>JSON.stringify([t.ownerType,t.ownerId,t.topicId]);
const valid=s=>typeof s==='string'&&s.length>0&&!['.','..'].includes(s)&&!/[\\/#?]/.test(s)&&[...s].every(c=>c.charCodeAt(0)>=32);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
async function approve(code){
  const {dialog}=require('electron');
  return (await dialog.showMessageBox({type:'question',title:'VChat Web 本机接入',message:`允许验证码 ${code} 的浏览器页面访问？`,detail:'请核对浏览器显示的数字。可读全部可见话题、发送和停止单聊（包括退回排队消息）。仅在你主动连接时允许。',buttons:['拒绝','允许此页面'],defaultId:0,cancelId:0})).response===1;
}
function mount(app,express,cds,consent=approve){
  const sessions=new Map(),streams=new Set(),reads=new Set();let prompting=false,closed=false;
  const client=()=>{if(!cds?.isAvailable||!cds.client)throw Error('offline');return cds.client;};
  function drop(s){s.view?.abort();sessions.delete(s.token);}
  async function read(res,url,options={}){
    const ctl=new AbortController();
    const cancel=()=>ctl.abort();
    reads.add(ctl);res.once('close',cancel);
    try{return await client().request('GET',url,undefined,{...options,signal:ctl.signal});}
    finally{reads.delete(ctl);res.off('close',cancel);}
  }
  const expire=setInterval(()=>{for(const s of sessions.values())if(Date.now()>s.until)drop(s)},15000);expire.unref();
  app.post('/chat',express.json({limit:'64kb'}),async(req,res)=>{
    if(req.headers.origin!=='http://'+req.headers.host||req.headers['sec-fetch-site']!=='same-origin'||!req.is('application/json'))return res.sendStatus(403);
    if(closed||res.destroyed)return res.sendStatus(503);
    const {action,code,target,text,id,reply,before}=req.body||{};
    try{
      if(action==='connect'){
        if(prompting||sessions.size>=8||typeof code!=='string'||!/^\d{6}$/.test(code))return res.sendStatus(429);
        prompting=true;try{if(!await consent(code)||closed||res.destroyed)return res.sendStatus(403);}finally{prompting=false;}
        const token=randomUUID();sessions.set(token,{token,until:Date.now()+4*3600000,allowed:new Map()});return res.json({token});
      }
      const s=sessions.get(req.get('X-WebLab'));
      if(!s||Date.now()>s.until)return res.sendStatus(401);
      if(action==='close'){drop(s);return res.json({ok:true});}
      if(action==='catalog'){
        const {owners,topics}=await read(res,'/v1/hub/bootstrap',{timeoutMs:30000});
        const list=new Map(),allowed=new Map();
        for(const o of owners)if(!o.deletedAt&&['agent','group'].includes(o.ownerType)&&valid(o.ownerId))list.set(o.ownerType+':'+o.ownerId,{id:o.ownerId,type:o.ownerType,name:o.displayName||o.ownerId,topics:[]});
        for(const t of topics){const {ownerType,ownerId,topicId}=t,owner=list.get(ownerType+':'+ownerId);
          if(!owner||t.isArchived||t.deletedAt||!valid(topicId)||topicId.startsWith('sidechat_'))continue;
          allowed.set(key(t),{ownerType,ownerId,topicId});owner.topics.push({id:topicId,title:t.displayName||topicId,time:t.lastMessageAt||t.createdAt||0});}
        for(const o of list.values())o.topics.sort((a,b)=>b.time-a.time);
        s.allowed=allowed;return res.json({owners:[...list.values()]});
      }
      const topic=target&&s.allowed.get(key(target));if(!topic)return res.sendStatus(403);
      const {ownerType,ownerId,topicId}=topic;
      if(action==='history'){
        const suffix=Number.isSafeInteger(before)&&before>0?'&before_ordinal='+before:'';
        const raw=await read(res,`/v1/hub/topics/${ownerType}/${encodeURIComponent(ownerId)}/${encodeURIComponent(topicId)}/messages?limit=40${suffix}`);
        const messages=raw.messages.filter(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string').map(({id,name,role,content,timestamp,finishReason,remoteOrdinal})=>({id,name,role,content,timestamp,finishReason,remoteOrdinal}));
        return res.json({messages,start:raw.rangeStart});
      }
      if(ownerType!=='agent')return res.sendStatus(403);
      if(action==='view'){
        s.view?.abort();const ctl=new AbortController();s.view=ctl;streams.add(ctl);s.active=null;
        res.once('close',()=>ctl.abort());
        try{await watch(cds,topic,ctl,res,r=>{if(s.view===ctl)s.active=r;});}
        finally{ctl.abort();streams.delete(ctl);if(s.view===ctl)s.active=null;}
        return res.end();
      }
      if(action==='stop'){
        if(!reply||s.active?.id!==reply||s.active.key!==key(topic))return res.json({stale:true});
        const a=await client().chat('stop',{topic,reply,scope:'all'});return res.json({stale:a.stale===true});
      }
      if(action!=='send'||typeof text!=='string'||!text.trim()||text.length>12000||typeof id!=='string'||!uuid.test(id))return res.sendStatus(400);
      const receipt={key:'web:'+id,fingerprint:createHash('sha256').update(JSON.stringify({topic,id,text})).digest('hex')};
      const a=await client().chat('submit',{topic,receipt,trigger:'reply',immediate:true,message:{id,role:'user',content:text,timestamp:Date.now()}});
      return res.json({queued:a.queued,replayed:a.replayed,messageId:a.messageId});
    }catch(e){if(!res.headersSent&&!res.destroyed)res.sendStatus(e.status===409?409:503);else res.end();}
  });
  return ()=>{closed=true;clearInterval(expire);for(const c of streams)c.abort();for(const c of reads)c.abort();sessions.clear();};
}
async function watch(cds,topic,controller,res,active){
  const {port,viewToken}=cds.lifecycle.handshake;
  if(!Number.isInteger(port)||!viewToken)throw Error('view unavailable');
  const {signal}=controller;
  const upstream=await fetch(`http://127.0.0.1:${port}/v1/chat/view`,{method:'POST',signal,redirect:'error',headers:{Authorization:'Bearer '+viewToken,'Content-Type':'application/json',Accept:'text/event-stream'},body:JSON.stringify({topics:[topic],intervalMs:50})});
  if(!upstream.ok)throw Error('view unavailable');
  res.type('application/x-ndjson');res.flushHeaders();
  let tail='',current=null;
  for await(const chunk of upstream.body.pipeThrough(new TextDecoderStream())){
    const frames=(tail+chunk).split(/\r?\n\r?\n/);tail=frames.pop();if(tail.length>8388608)throw Error('oversize');
    for(const frame of frames){
      const data=frame.split(/\r?\n/).filter(x=>x.startsWith('data:')).map(x=>x.slice(5)).join('\n');if(!data)continue;
      const f=JSON.parse(data),turns=[];
      if(f.reset){current=null;active(null);}
      for(const t of f.turns||[]){
        if(t.topic&&key(t.topic)!==key(topic))continue;
        if(t.topic&&t.id)current=t.id;
        if(!current||current!==t.id)continue;
        const phase=t.gone?'gone':t.phase;
        turns.push({id:t.id,phase,text:(t.append||[]).map(a=>typeof a.text==='string'?a.text:'').join('')});
        if(['completed','failed','cancelled','retracted','unsaved','gone'].includes(phase))current=null;
        active(current?{id:current,key:key(topic)}:null);
      }
      if(f.reset||f.changes?.length||f.reread||turns.length){
        if(!res.write(JSON.stringify({reset:!!f.reset,refresh:!!(f.changes?.length||f.reread),turns})+'\n'))await once(res,'drain',{signal});
      }
    }
  }
}
module.exports={mount};