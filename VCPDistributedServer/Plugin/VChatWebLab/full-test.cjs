const lab=require('./lab'),chat=require('./chat'),http=require('node:http'),assert=require('node:assert/strict');
const mount=chat.mount;chat.mount=(...args)=>mount(...args,async()=>true);
const owners=['agent','group'].map((ownerType,i)=>({ownerType,ownerId:'a'+i,displayName:'测试'+i}));
const topics=owners.map((o,i)=>({...o,topicId:'t'+i,displayName:'聊天'}));
let stream,n=0,stops=0;const messages=[{role:'assistant',id:'hello',content:'欢迎',timestamp:Date.now()}];
function event(frame){stream.write('data: '+JSON.stringify(frame)+'\n\n');}
const server=http.createServer((req,res)=>{stream=res;res.writeHead(200,{'Content-Type':'text/event-stream'});event({reset:true});});
(async()=>{let browser;try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const cds={isAvailable:true,lifecycle:{handshake:{port:server.address().port,viewToken:'fixture'}},client:{
 request:async(_,url)=>url.endsWith('bootstrap')?{owners,topics}:{messages},
 async chat(cmd,{topic,reply,message}){
 assert.equal(topic.ownerType,'agent');if(cmd==='submit'){
 n++;messages.push(message);const id='r'+n;event({changes:[{}],turns:[{topic,id,phase:'waiting'}]});
 setTimeout(()=>event({turns:[{id,phase:'streaming',append:[{text:'半截'}]}]}),120);
 if(n%2===1)setTimeout(()=>event({turns:[{id,append:[{text:' **增量**\n\n$$x^2$$\n\n```mermaid\ngraph LR\n A --> B\n```\n\n下一段'}]}]}),350);
 if(n%2===0)setTimeout(()=>{messages.push({id,role:'assistant',content:'**第二轮完毕**',timestamp:Date.now()});event({turns:[{id,phase:'completed'}]});},450);
 return {messageId:message.id};}
 assert.equal(cmd,'stop');assert.equal(reply,'r'+n);stops++;messages.push({id:reply,role:'assistant',content:'半截',finishReason:'cancelled',timestamp:Date.now()});event({turns:[{id:reply,phase:'cancelled'}]});return {};
 }}};
 const url=await lab.initialize({config:{WEB_LAB_ENABLED:true,WEB_LAB_PORT:0,WEB_LAB_FULL:true},services:{chatDataService:cds}});
 browser=await require('puppeteer-core').launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 for(const width of [1280,390]){const p=await browser.newPage();p.setDefaultTimeout(4800);const errors=[];p.on('pageerror',e=>{errors.push(e.message);console.log(e.stack)});p.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),r.url())});p.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,200))});
 try{await p.setViewport({width,height:844});await p.goto(url);await p.click('#login');
 const click=async s=>{await p.waitForSelector(s,{visible:true});await p.click(s)};
 await click('[data-key=a0]');await click('[data-key=t0]');await p.waitForSelector('#messageInput:enabled');await p.type('#messageInput','测试停止');await click('#sendMessageBtn');await p.waitForFunction(()=>document.querySelector('.draft .web-stable strong')?.textContent==='增量'&&document.querySelector('.draft .katex')&&document.querySelector('.draft svg.pele'));
 const first=await p.$('.draft strong');event({turns:[{id:'r'+n,append:[{text:' `变化`'}]}]});
 await p.waitForSelector('.draft .web-tail code',{visible:true});assert.ok(await first.evaluate(el=>el.isConnected));console.log('LIVE rich + stable DOM',width);await click('#halt');await p.waitForFunction(()=>document.body.innerText.includes('已中止'));
 await p.type('#messageInput','再来');await p.keyboard.press('Enter');await p.waitForFunction(()=>document.querySelector('#chatMessages strong')?.textContent==='第二轮完毕'&&document.querySelector('#halt').hidden);
 if(width<901)await click('#nav');await click('[data-tab=agents]');await click('[data-key=a1]');await click('[data-key=t1]');await p.waitForSelector('#messageInput:disabled');assert.deepEqual(errors,[]);console.log('PASS',width,n,stops);
 }catch(e){console.log(await p.evaluate(()=>document.body.innerText.slice(-500)));throw e;}finally{await p.close();}}
 assert.equal(stops,2);assert.equal(n,4);
 }finally{await browser?.close();await lab.shutdown();server.closeAllConnections();server.close();}})().catch(e=>{console.error(e);process.exitCode=1});