'use strict';
const {createHash}=require('node:crypto');
function bridge(cds,config){
  const ownerId=config.WEB_LAB_AGENT,topicId=config.WEB_LAB_TOPIC;
  if(!cds || ![ownerId,topicId].every(s=>typeof s==='string'&&/^[\w-]{1,128}$/.test(s))) throw Error('WebLab: missing CDS or invalid scope');
  const topic={ownerType:'agent',ownerId,topicId};
  const digest=s=>createHash('sha256').update(s).digest('hex');
  const tag=digest(JSON.stringify(topic)).slice(0,12);
  const id='weblab_'+tag, text=`WebLab 联调 ${tag}，请只回复 PONG-${tag}，不要调用工具。`;
  const client=()=>{if(!cds.isAvailable||!cds.client)throw Error('CDS unavailable');return cds.client;};
  let used=false;
  async function read(){
    const raw=await client().request('GET',`/v1/hub/topics/agent/${ownerId}/${topicId}/messages?limit=20`);
    if(!Array.isArray(raw.messages)) throw Error('invalid history');
    const messages=raw.messages.filter(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string').map(({id,role,content,timestamp})=>({id,role,content,timestamp}));
    if(messages.some(m=>m.id===id||m.role==='user'))used=true;
    return {messages,text,id,used,verified:messages.some((m,i)=>m.role==='assistant'&&m.content.includes('PONG-'+tag)&&messages.slice(0,i).some(q=>q.role==='user'&&q.id===id))};
  }
  async function send(value){
    if(value!==text||used)return null;
    const snapshot=await read();
    if(used||snapshot.messages.length!==1||!snapshot.messages[0].content.includes('WebLab 专用测试话题'))return null;
    used=true;
    const body={topic,trigger:'reply',immediate:true,message:{id,role:'user',content:text,timestamp:Date.now()}};
    const receipt={key:`weblab:${tag}`,fingerprint:digest(JSON.stringify({topic,id,text}))};
    const ack=await client().chat('submit',{...body,receipt});
    return {queued:!!ack.queued,replayed:!!ack.replayed,messageId:ack.messageId};
  }
  return {read,send};
}
module.exports={bridge};