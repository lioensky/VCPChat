const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const lab=require('./lab'), chat=require('./chat');
const mount=chat.mount;
chat.mount=(...args)=>mount(...args,async()=>true);
const target={ownerType:'agent',ownerId:'a',topicId:'t'};
async function run(){
  let ended=false, cancelled=false, writes=0, release, entered;
  const pending=new Promise(r=>{release=r});
  const reading=new Promise(r=>{entered=r});
  const upstream=http.createServer((req,res)=>{
    res.on('close',()=>{ended=true});
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write('data: {"reset":true}\n\n');
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const cds={isAvailable:true,lifecycle:{handshake:{port:upstream.address().port,viewToken:'fixture'}},client:{
    chat(){writes++;throw Error('unexpected command')},
    request(method,url,body,opts){
      if(url.endsWith('bootstrap'))return {owners:[target],topics:[target]};
      opts?.signal?.addEventListener('abort',()=>{cancelled=true;release({messages:[]})},{once:true});
      entered();return pending;
    }
  }};
  let timer;
  try{
    const url=await lab.initialize({config:{WEB_LAB_ENABLED:true,WEB_LAB_FULL:true,WEB_LAB_PORT:0},services:{chatDataService:cds}});
    let token='';
    const post=action=>fetch(url+'/chat',{method:'POST',headers:{Origin:url,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json','X-WebLab':token},body:JSON.stringify({action,code:'123456',target}),signal:AbortSignal.timeout(5000)});
    token=(await (await post('connect')).json()).token;assert.ok(token);
    await (await post('catalog')).json();
    const view=await post('view');assert.equal(view.status,200);
    const stream=view.text().catch(()=>null);
    const read=post('history').then(r=>r.text()).catch(()=>null);await reading;
    const start=performance.now();
    timer=setTimeout(()=>release({messages:[]}),1500);
    await Promise.all([lab.cleanup(),lab.shutdown()]);
    const ms=Math.round(performance.now()-start);
    await Promise.all([stream,read]);await new Promise(r=>setTimeout(r,50));
    console.log({ms,ended,cancelled,writes});assert.ok(ms<750);assert.ok(ended&&cancelled);assert.equal(writes,0);
    await assert.rejects(fetch(url,{signal:AbortSignal.timeout(500)}));
  }finally{clearTimeout(timer);release({messages:[]});await lab.cleanup();upstream.close();upstream.closeAllConnections();}
}
run().catch(e=>{console.error(e);process.exitCode=1});