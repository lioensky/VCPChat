const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
if(!process.versions.electron){
 const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mdd-'));
 try{
  const bin=path.resolve(__dirname,'../../node_modules/electron/dist/electron.exe');
  for(const args of [[],['--test-chain'],['--test-ranked']]){
   const result=require('node:child_process').spawnSync(bin,[__filename,...args],{stdio:'inherit',env:{...process.env,MDD_TEST_DIR:tmp}});
   assert.equal(result.status,0);
  }
 }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:150})}
 return;
}
const {app,BrowserWindow}=require('electron');
const tmp=process.env.MDD_TEST_DIR;assert.ok(tmp&&path.basename(tmp).startsWith('mdd-'),'Run via node tests/helpers/magic-dice-electron.cjs');app.setPath('userData',tmp);
const fixture=process.argv.includes('--test-chain');
if(fixture){
 const engine=require('../../Gamemodules/magic-dice-duel/engine.cjs');
 const state=engine.start('Kerr',n=>n===100?99:0);
 state.sky='clear';state.players[1].deck[0]={id:'D1',tier:3,kind:'nova'};fs.writeFileSync(path.join(tmp,'magic-dice-duel.json'),JSON.stringify(state));
 const original=engine.act,faces=[...'11555411111114612345'];
 engine.act=(s,i,a)=>original(s,i,a,()=>Number(faces.shift())-1);
}
const api=require('../../VCPDistributedServer/Plugin/MagicDiceDuel/duel-service.js');
const call=async(command,a={})=>(await api.processToolCall({command,maid:'Kerr',...a})).content[0].text;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
let errors=[];
app.on('web-contents-created',(_,w)=>{w.setAudioMuted(true);w.on('console-message',(_,d)=>{if(['error','warning'].includes(d.level)){console.log(d.message.slice(0,250));if(d.level==='error')errors.push(d.message)}})});
const js=code=>BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(code);
async function until(code){for(let i=0;i<150;i++){if(await js(code))return;await wait(80)}throw Error('timeout '+code+' '+await js('document.body.innerText'))}
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
 if(process.argv.includes('--test-ranked')){
  await require('../../Gamemodules/magic-dice-duel/service.cjs').openWindow();
  const get=()=>js('window.duel.state()');
  await js(`document.querySelector('#speed').value='0';document.querySelector('#workshop').click()`);
  await until(`document.querySelectorAll('.dicegrid button').length===36`);
  await js(`{const p=document.querySelector('#studio select');p.selectedIndex=1;p.dispatchEvent(new Event('change'));document.querySelector('#studio button.chosen:not(.t3):not(.t2):not(.t1)');Array.from(document.querySelectorAll('#studio button')).find(b=>b.textContent==='保存并激活').click()}`);
  await until(`document.querySelector('#studio').textContent.includes('★ 新星速攻')`);
  await js(`document.querySelector('dialog').close()`);
  for(const maid of ['Kerr','Other'])assert.match(await call('SaveDeck',{maid,slot:1,title:'构筑',dice:'君王,镜像,增幅,回响,重锤,幸运星'}),/激活 1/);
  assert.match(await call('StartNewGame',{force:true,mode:'ladder',dual:true}),/Accept/);
  await until(`!document.querySelector('#respond').hidden`);await js(`document.querySelector('#respond').click()`);
  await until(`window.duel.state().then(s=>s.phase==='ready')`);let s=await get();assert.ok(s.nextSky);
  assert.match(await call('Resign',{matchId:s.id,rev:s.rev,confirm:true}),/胜利/);
  await js(`document.querySelector('#rankings').click()`);await until(`document.querySelector('#studio').textContent.includes('1516')`);await js(`document.querySelector('dialog').close()`);
  await call('StartNewGame',{mode:'ladder',opponent:'Other'});s=await get();assert.equal(s.phase,'invite');
  await call('Accept',{maid:'Other',matchId:s.id,rev:s.rev});s=await get();assert.equal(s.spectator,true);
  await until(`document.querySelector('nav').textContent.includes('观战')&&document.querySelector('#roll').disabled`);
  await assert.rejects(js(`window.duel.act({command:'Roll',matchId:'${s.id}',rev:${s.rev}})`));
  for(let i=0;i<180&&s.phase!=='over';i++){
   const c=s.choices.sort((a,b)=>b.damage-a.damage)[0];const result=await call(c?'Settle':'Roll',{maid:s.players[s.active].name,matchId:s.id,rev:s.rev,dice:c?.ids});assert.match(result,/matchId/);s=await get();
  }
  assert.equal(s.phase,'over');assert.match(await call('Leaderboard'),/Other/);await until(`document.querySelector('output').textContent.includes('获胜')`);
  assert.deepEqual(errors,[]);console.log('MDD_RANKED_PASS');
  const before=await js(`window.duel.profile({command:'Workshop'})`);let decisions=0;
  globalThis.vcpJev={decide:async (_,q)=>{decisions++;assert.deepEqual(Object.keys(q),['action']);const choice=Object.keys(q.action.criteria).find(id=>q.action.criteria[id].startsWith('结算'));return {answers:{action:{choice}}}}};
  await js(`document.querySelector('#solo').click()`);
  await until(`document.querySelectorAll('#studio select').length===3`);
  assert.equal(await js(`document.querySelectorAll('#studio select')[1].value`),'');
  assert.equal(await js(`document.querySelectorAll('#studio select')[2].options.length`),8);
  assert.ok(await js(`document.querySelector('#studio').textContent.includes('随机预设')`));
  await js(`document.querySelectorAll('#studio select')[1].value='frost';Array.from(document.querySelectorAll('#studio button')).find(b=>b.textContent.startsWith('定制 JEV')).click()`);
  await until(`document.querySelectorAll('.dicegrid button').length===36`);
  await js(`{const p=document.querySelector('#studio select');p.value='君王三同';p.dispatchEvent(new Event('change'));Array.from(document.querySelectorAll('#studio button')).find(b=>b.textContent==='开始构筑陪练').click()}`);
  await until(`window.duel.state().then(s=>s.solo)`);
  for(let i=0;i<8&&!decisions;i++){
   await until(`window.duel.state().then(s=>s.active===0||s.phase==='over')`);s=await get();if(decisions||s.phase==='over')break;
   await js(`window.duel.act(${JSON.stringify({matchId:s.id,rev:s.rev,command:s.phase==='ready'?'Roll':'Settle',dice:s.choices[0]?.ids})})`);
  }
  s=await get();assert.equal(s.sky,'frost');assert.equal(s.rated,false);assert.equal(s.players[1].deck[0].kind,'sovereign');assert.equal(s.botSource,'JEV');assert.ok(decisions);assert.deepEqual(await js(`window.duel.profile({command:'Workshop'})`),before);
  assert.deepEqual(errors,[]);console.log('MDD_SOLO_PASS');api.cleanup();app.exit(0);return;
 }
 if(fixture){
  await require('../../Gamemodules/magic-dice-duel/service.cjs').openWindow();
  await until(`!document.querySelector('#roll').disabled`);
  if(process.platform==='win32'){
   const w=BrowserWindow.getAllWindows()[0],size=w.getSize();
   for(const width of [size[0],800]){
    w.setSize(width,720);await wait(200);w.webContents.sendInputEvent({type:'mouseMove',x:100,y:160});await wait(100);
    const layout=await js(`(()=>{
     const bar=document.querySelector('header'), overlay=navigator.windowControlsOverlay.getTitlebarAreaRect();
     const thumb=e=>getComputedStyle(e,'::-webkit-scrollbar-thumb').backgroundColor;
     const layout={drag:getComputedStyle(bar).webkitAppRegion,top:bar.getBoundingClientRect().top,
      right:document.querySelector('#turn').getBoundingClientRect().right,edge:overlay.right,
      page:thumb(document.documentElement),log:thumb(document.querySelector('aside'))};return layout;
    })()`);
    console.log('titlebar',width,layout);
    assert.equal(layout.drag,'drag');assert.equal(layout.top,0);assert.ok(layout.right<=layout.edge);
    assert.equal(layout.page,layout.log);assert.notEqual(layout.page,'rgba(0, 0, 0, 0)');
   }
   w.setSize(...size);await wait(250);
  }
  const clickRoll=()=>js(`document.querySelector('#roll').click()`);
  const ready=n=>until(`document.querySelectorAll('#hand button:not(:disabled)').length===${n}`);
  await clickRoll();await ready(6);
  assert.equal(await js(`Array.from(document.querySelectorAll('#hand button strong'),n=>n.textContent).join('')`),'115554');
  assert.equal(await js(`document.querySelector('#field').dataset.themes`),'wooden blueGreenMetal rock diceOfRolling');
  const hit=await js(`(()=>{const c=document.querySelector('canvas'),b=c.getBoundingClientRect();for(let y=5;y<b.height;y+=12)for(let x=5;x<b.width;x+=12){c.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:b.left+x,clientY:b.top+y}));const sel=document.querySelector('#hand .selected');if(sel){const name=sel.textContent;sel.click();return name}}return null})()`);
  assert.ok(hit);console.log('3D hit',hit);
  const five=()=>js(`for(const id of ['D1','D2','D3','D4','D5'])Array.from(document.querySelectorAll('#hand button')).find(b=>b.textContent.startsWith(id)).click()`);
  await five();await clickRoll();await until(`document.querySelector('.last-stand .stake')?.textContent.includes('700')`);await ready(1);assert.equal(await js(`document.querySelectorAll('.last-stand,.stake').length`),0);await js(`document.querySelector('#hand button').click()`);
  assert.equal(await js(`document.querySelector('#roll').textContent`),'连击');await clickRoll();await ready(6);
  assert.equal(await js('window.duel.state().then(s=>s.total.damage)'),800);
  assert.ok(await js(`document.querySelector('.rack[data-count="6"] canvas')?.clientWidth>0`));
  await five();await clickRoll();await until(`document.querySelector('#turn').textContent.startsWith('T2')`);
  assert.match(await call('QueryStatus'),/损失4800/);assert.equal(await js('window.duel.state().then(s=>s.pool.length)'),0);
  assert.equal(await js(`document.querySelectorAll('.rack').length`),0);
  const copied=await js(`(async()=>{document.querySelector('.deck button').click();if(!document.querySelector('#effects').open||!document.querySelector('#inspect').innerText.includes('新星'))throw Error('missing effects');let text;Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{text=t}}});await document.querySelector('#copy').onclick();return text})()`);
  const cur=await js('window.duel.state()');assert.match(copied,/空投 损失4800/);assert.ok(copied.includes(`matchId=${cur.id} rev=${cur.rev}`));assert.match(copied,/Agent 待 Roll/);
  const action=await call('Roll',{matchId:cur.id,rev:cur.rev});assert.match(action,/T2 Kerr 投掷/);assert.ok(!action.includes('T1 '+cur.players[0].name));
  await until(`document.querySelectorAll('#hand button').length===6 && document.querySelector('#msg').textContent==='等待 Agent 行动'`);
  assert.deepEqual(errors,[]);console.log('MDD_CHAIN_PASS');app.exit(0);return;
 }
 const intro=await call('StartNewGame');assert.match(intro,/matchId/);
 await until(`document.querySelector('canvas') && document.querySelector('article')`);
 const get=()=>js('window.duel.state()');let s=await get();
 for(let i=0;i<10&&s.turn<3;i++){
  let c=s.choices[0],command=c?'Settle':'Roll';
  if(s.active){const result=await call(command,{matchId:s.id,rev:s.rev,dice:c?.ids});assert.match(result,/matchId/)}
  else{
   if(c){await until(`!document.querySelector('#hand button')?.disabled`);await js(`for(const id of ${JSON.stringify(c.ids)})Array.from(document.querySelectorAll('#hand button')).find(b=>b.textContent.startsWith(id)).click()`)}
   const btn=c?'settle':'roll';await until(`!document.querySelector('#${btn}').disabled`);await js(`document.querySelector('#${btn}').click()`);
  }
  await until(`window.duel.state().then(s=>s.rev>${s.rev})`);s=await get();
  await until(`document.querySelector('#turn').textContent.startsWith('T${s.turn} ') && document.querySelector('#msg').textContent!=='投掷中…' && document.querySelectorAll('#hand button').length===${s.table.length}`);
  const status=await js(`document.querySelector('#msg').textContent`);assert.doesNotMatch(status,/不可用/);console.log(command,s.rev,status);
 }
 assert.equal(s.turn,3);assert.equal(await call('QueryStatue'),await call('QueryStatus'));assert.match(await call('QueryStatus',{full:true}),/T1/);
 const opts={maid:'Other',force:true,hp:'8000'};
 for(const a of [{force:false},{force:'false'},{hp:0}]){
  await call('StartNewGame',{...opts,...a});assert.deepEqual(await get(),s);
 }
 assert.match(await call('StartNewGame',opts),/8000\/8000/);
 const quick=await get();assert.notEqual(quick.id,s.id);assert.equal(quick.rev,0);assert.ok(quick.players.every(p=>p.hp===8000));
 assert.equal(quick.players[1].name,'Other');
 assert.match(await call('StartNewGame',{force:'true',hp:8000}),/8000\/8000/);
 const again=await get();assert.notEqual(again.id,quick.id);assert.equal(again.players[1].name,'Kerr');
 await call('Roll',{matchId:quick.id,rev:0});assert.deepEqual(await get(),again);
 await until(`document.querySelector('progress').max===8000`);
 await js(`document.querySelector('#restart').open=true;document.querySelector('#hp').value='10000';document.querySelector('#confirmRestart').click()`);
 await until(`document.querySelector('progress').max===10000`);s=await get();assert.notEqual(s.id,again.id);assert.equal(s.log.length,0);
 api.cleanup();const mod=require.resolve('../../Gamemodules/magic-dice-duel/service.cjs');delete require.cache[mod];const fresh=require(mod);await fresh.openWindow();assert.deepEqual(await get(),s);fresh.cleanup();assert.deepEqual(errors,[]);console.log('MDD_ELECTRON_PASS');app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});setTimeout(()=>app.exit(2),45000);