const lab=require('./lab.js'),assert=require('node:assert/strict');
(async()=>{
 let browser;
 try {
 const url=await lab.initialize({config:{WEB_LAB_ENABLED:true,WEB_LAB_PORT:0}});
 browser=await require('puppeteer-core').launch({executablePath:process.env.EDGE_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
 for(const width of [1280,390]){
 const p=await browser.newPage(), errors=[];
 p.on('pageerror',e=>{errors.push(e.message);console.log(e.stack?.slice(0,460))});
 p.on('response',r=>{if(r.status()>=400) errors.push(r.url()); if(r.url().endsWith('/styles/themes.css')) console.log('theme',r.status())});
 p.on('console',m=>{if(m.type()==='error') console.log(m.text().slice(0,160))});
 await p.setViewport({width,height:844});await p.goto(url,{waitUntil:'load'});
 console.log(width,await p.evaluate(()=>[document.body.innerText.slice(0,150),...['#messageInput','#sendMessageBtn'].map(s=>document.querySelector(s)?.getBoundingClientRect().toJSON())]));
 await p.type('#messageInput','你好 Web');await p.click('#sendMessageBtn');
 await new Promise(r=>setTimeout(r,550));console.log('mid',await p.evaluate(()=>document.body.innerText.slice(-150)));
 await new Promise(r=>setTimeout(r,1650));
 const result=await p.evaluate(()=>({text:document.querySelector('main').innerText,n:document.querySelectorAll('.message-item').length,math:!!document.querySelector('.katex'),svg:!!document.querySelector('svg.pele'),width:document.documentElement.scrollWidth,theme:[...document.styleSheets].map(s=>s.href).filter(Boolean)})); console.log(result);
 assert.equal(result.n,2);assert.match(result.text,/完成 · 3 片/);assert.ok(result.math&&result.svg);assert.deepEqual(errors,[]);assert.ok(result.width<=width);
 await p.type('#messageInput','第二轮');await p.keyboard.press('Enter');
 await p.waitForFunction(()=>document.querySelectorAll('.message-item').length===4&&document.querySelector('[role=status]').textContent.includes('完成'),{timeout:5000});
 console.log('second turn',width,await p.evaluate(()=>document.querySelector('#chatMessages').innerText.slice(-96)));
 const narrow=width<901;
 const choose=async(key,tab)=>{if(narrow)await p.click('#nav');await p.click(`[data-tab=${tab}]`);await p.click(`[data-key="${key}"]`);await p.waitForFunction(k=>document.querySelector(`[data-key="${k}"]`)?.getAttribute('aria-current')==='true'&&!document.querySelector('#messageInput').disabled,{timeout:3000},key)};
 await p.type('#messageInput','draft');await choose('t0-1','topics');assert.equal(await p.$$eval('.message-item',a=>a.length),0);
 await choose('a1','agents');assert.match(await p.$eval('#title',e=>e.textContent),/小克/);
 await choose('a0','agents');assert.equal(await p.$$eval('.message-item',a=>a.length),4);assert.equal(await p.$eval('#messageInput',e=>e.value),'draft');
 if(narrow)await p.click('#bell');
 const cards=()=>p.$$eval('#notificationsList .notification-item',a=>a.filter(x=>x.getClientRects().length).length);
 console.log('cards',width,await cards());assert.equal(await cards(),3);for(const [filter,n] of [['error',0],['all',3]]){await p.click(`#notificationToolbar [data-filter=${filter}]`);await p.waitForSelector(`#notificationsList[data-filter=${filter}]`,{timeout:2000});assert.equal(await cards(),n);}
 console.log('PASS',width);assert.deepEqual(errors,[]);await p.close();}
 } finally {await browser?.close();await lab.shutdown();}
})().catch(e=>{console.error(e);process.exitCode=1});
