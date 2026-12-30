'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const path=require('node:path'),fs=require('node:fs');
const matches=require('./matches.cjs');
const {simulate}=require('./physics.cjs');
let state,win,initialized=false,busy=false;
const file=()=>path.join(app.getPath('userData'),'magic-dice-duel.json');
const {createStore,agentKey,humanKey,commands,cleanHumanName}=require('./profiles.cjs');
const profiles=()=>createStore(path.join(app.getPath('userData'),'magic-dice-profiles.json'));
function settingsFile(){
 const dir=process.env.VCPCHAT_APP_DATA_DIR?.trim();
 return dir?path.join(path.resolve(dir),'settings.json'):globalThis.vcpJev?.settingsManager?.settingsPath||path.resolve(__dirname,'../../AppData/settings.json');
}
function humanName(){try{return cleanHumanName(JSON.parse(fs.readFileSync(settingsFile(),'utf8'))?.userName)}catch{return '玩家'}}
function load(){if(!state&&fs.existsSync(file()))state=JSON.parse(fs.readFileSync(file(),'utf8'));matches.settle(profiles(),state);return state}
function save(next){const f=file();fs.writeFileSync(f+'.tmp',JSON.stringify(next));fs.renameSync(f+'.tmp',f);state=next;matches.settle(profiles(),next)}
function handoff(s){
 const end=s.log.findLast(e=>e.seat===0&&['空投','结算'].includes(e.type));
 if(!end)return '';
 const lines=[`T${end.turn} ${s.players[0].name} · ${matches.rules(s).weather[end.sky||s.sky]}`];
 for(const e of s.log){
  if(e.turn!==end.turn||e.seat!==0)continue;
  if(e.type==='投掷')lines.push(`#${e.roll} `+e.dice.map(d=>`${d.id}:${d.magic?d.raw+'→':''}${d.face}`).join(' '));
  if(e.type==='保留')lines.push('留 '+e.dice.map(d=>d.id).join(',')+` +${e.damage}`+(e.heal?` 待疗${e.heal}`:''));
  if(e.type==='连击')lines.push(`连击×${e.chain}`);
 }
 lines.push(end.type==='空投'?`空投 损失${end.lost}`:`结算 伤害${end.damage} 回复${end.heal}`);
 if(s.mode)lines.push('实伤'+end.actual+' 挡'+end.blocked+' 盾'+end.shield+' 回复'+end.heal+' 当前'+matches.rules(s).weather[s.sky]);
 lines.push(`当前 HP（上限${s.maxHp??10000}）${s.players.map(p=>p.name+':'+p.hp).join(' ')} · T${s.turn} matchId=${s.id} rev=${s.rev}`);
 lines.push(s.phase==='over'?'对局结束':!s.active?'Human 行动中':s.phase==='ready'?'Agent 待 Roll':'Agent 已投掷，请 QueryStatus');
 return lines.join('\n');
}
function restart(s,name,a){
 if(!s||s.players[1].name!==name||a.matchId!==s.id||String(a.rev)!==String(s.rev))throw Error('重开需要本桌玩家及最新 matchId、rev，请 QueryStatus');
 if(s.solo||s.rated||s.players[0].controller==='agent')throw Error('请重新邀请');
 return publish(matches.create(profiles(),agentKey(name),{hp:a.hp,force:true,mode:s.mode&&s.mode!=='classic'?'friendly':'classic',dual:s.dual},s,humanName()));
}
function view(s){const v=matches.view(s);if(v)v.handoff=v.spectator||v.solo?'':handoff(s);return v}
function report(s,full,offset=0){
 if(s.cancelled||s.phase==='invite')return 'matchId='+s.id+' rev='+s.rev+(s.cancelled?' 已取消': ' '+s.players[1].name+' 邀请 '+s.players[0].name+' 排位 '+s.maxHp+'HP '+(s.dual?'双':'单')+'天气，待 Accept / Cancel');
 const lines=[`魔骰决斗 matchId=${s.id} rev=${s.rev} · ${s.weather}`,`第${s.turn}回合 ${s.players[s.active].name} · ${s.phase==='over'?'胜利':s.phase==='ready'?'待 Roll':'待 Reroll / Settle'}`];
 s.players.forEach((p,i)=>{
  lines.push(`${p.controller||(i?'Agent':'Human')} ${p.name} ${p.hp}/${s.maxHp} HP ${p.lucky?s.mode?'后手':'后手 Lucky':'先手'} 盾${p.shield||0}`);
  if(full)lines.push(p.deck.map(d=>d.id+' '+s.defs[d.kind]).join(' | '));
 });
 const faces=ds=>ds.map(d=>d.id+':'+(d.magic?d.raw+'→':'')+d.face).join(' ');
 for(const e of s.log.slice(full?0:offset)){if(!full&&e.turn<s.turn-1)continue;
  lines.push(`T${e.turn} ${s.players[e.seat].name} ${e.type} `+({投掷:'#'+e.roll+' '+(e.dice?faces(e.dice):''),保留:(e.dice?faces(e.dice):'')+` +${e.damage} 治疗${e.heal}`,空投:`损失${e.lost}`,结算:`伤害${e.damage} 回复${e.heal}`,连击:'×'+e.chain,认输:"结束"}[e.type]+(e.actual!=null?" 实伤"+e.actual+" 挡"+e.blocked+" 盾"+e.shield:"" )));
 }
 if(s.phase==='select'){
  lines.push(`攻击池 ${s.total.damage} 治疗 ${s.total.heal} 盾${s.total.shield||0} 连击 ${s.chain}`,s.table.map(d=>`${d.id}=${d.face} ${s.defs[d.kind]}`).join(' | '));
  lines.push('合法保留（新增伤害/治疗/盾→实伤）：'+s.choices.map(c=>`${c.ids.join(',')} +${c.damage}/${c.heal}/${c.shield||0}${c.preview?"→"+c.preview.actual:""}${c.chainBonus?" 连击+"+c.chainBonus:""}${c.ids.length===s.table.length?' 可连击':''}`).join('；'));
 }return lines.join('\n');
}
function publish(next){save(next);const v=view(next);if(win&&!win.isDestroyed()&&!win.webContents.isLoading())win.webContents.send('mdd:update',v);return v}
let expansion;
function six(agent,args){
 if(!expansion) expansion=require('./six/session.cjs')(path.join(app.getPath('userData'),'magic-dice-six.json'),()=>{
  if(win&&!win.isDestroyed()&&!win.webContents.isLoading())win.webContents.send('mdd:six-update');
 });
 return expansion(agent,args);
}
function initialize(){
 if(initialized)return;initialized=true;
 const bind=(key,fn)=>ipcMain.handle('mdd:'+key,(e,a)=>{
  if(!win||win.isDestroyed()||e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame)throw Error('非本桌窗口');return fn(a);
 });
 bind('six',a=>six(null,a));
 bind('profile',a=>{
  const db=profiles(),s=load();
  if(a.command==='Workshop')return {...db.workshop(),weather:require('./ladder.cjs').weather};
  if(a.command==='Board')return db.board(humanKey,a.season,humanName());
  if(a.command==='AdvanceSeason'){
   if(a.confirm!==true||s&&s.phase!=='over')throw Error('先结束当前桌并确认');db.advance(a.season);return db.board(humanKey,undefined,humanName());
  }
  return db.execute(humanKey,a);
 });
 let pending;
 const solo=require('./solo.cjs');
 bind('solo',async a=>{
  const s=load(),owner=win;
  if(a.command==='Start')return publish(solo.start(profiles(),s,a,humanName()));
  if(a.command!=='Step'||!s||pending===s)throw Error('陪练请求无效或处理中');
  pending=s;
  try{
   const next=await solo.step(s,a,globalThis.vcpJev);
   if(state!==s||win!==owner||owner.isDestroyed())return null;
   return publish(next);
  }finally{if(pending===s)pending=null}
 });
 bind('state',()=>view(load()));bind('act',a=>a.command==='Restart'?restart(load(),load()?.players[1].name,a):publish(matches.move(profiles(),load(),humanKey,a)));
 bind('motion',async a=>{
  const s=load(),e=s?.log[a.index];if(busy||s?.id!==a.id||e?.type!=='投掷')throw Error('轨迹不可用');
  busy=true;try{for(let i=0;i<3;i++){
   try{return await simulate(e.dice.map(d=>d.raw))}catch(err){if(err.message!=='Unstable landing'||i===2)throw err}
  }}finally{busy=false}
 });
}
async function openWindow(){
 initialize();if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus();return}
 const w=win=new BrowserWindow({title:'魔骰决斗',width:1220,height:900,minWidth:800,minHeight:720,backgroundColor:'#0d191b',
  ...(process.platform==='win32'?{titleBarStyle:'hidden',titleBarOverlay:{color:'#00000000',symbolColor:'#e8d5ac',height:44}}:{}),
  webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,preload:path.join(__dirname,'preload.cjs')}});
 w.setMenu(null);w.webContents.setWindowOpenHandler(()=>({action:'deny'}));w.webContents.on('will-navigate',e=>e.preventDefault());
 w.once('closed',()=>{if(win===w)win=null});
 try{await w.loadFile(path.join(__dirname,'index.html'))}catch(e){if(!w.isDestroyed())w.destroy();throw e}
}
async function processToolCall(args={}){
 const text=text=>({content:[{type:'text',text}]});
 try{
  const name=typeof args.maid==='string'?args.maid.trim():'',cmd=String(args.command||'').toLowerCase();
  const key=agentKey(name);
  if(cmd==='sixspirits'){
   const result=six(key,args);
   if(args.action==='start')await openWindow();
   if(!result||typeof result==='string')return text(result||'未开局');
   return text(JSON.stringify({...result,matchId:result.id,history:result.history.slice(-2)}));
  }
  if(commands.has(cmd))return text(profiles().execute(key,args));
  const db=profiles(),s=load();let result;
  if(cmd==='leaderboard'||cmd==='record'){
   const b=db.board(key,args.season,humanName());return text('S'+b.season+' '+(cmd==='leaderboard'?b.list.map((p,i)=>(i+1)+' '+p.name+' '+p.rating+' '+p.w+'胜/'+p.l+'负 连胜'+p.streak).join('\n'):JSON.stringify({me:b.me,history:b.history.slice(0,10)})));
  }
  if(cmd==='startnewgame'){
   result=publish(matches.create(db,key,args,s,humanName()));await openWindow();
  }else{
   if(matches.seatOf(s,key)<0)throw Error('没有本Agent的当前对局');
   if(cmd==='querystatus'||cmd==='querystatue'){ // 旧版拼写仅作输入别名
    if(args.matchId&&args.matchId!==s.id)throw Error('当前桌号不同');result=view(s);
   }else result=publish(matches.move(db,s,key,args));
  }
  return text(report(result,cmd==='startnewgame'||cmd==='accept'||String(args.full)==='true',['roll','reroll','settle'].includes(cmd)?s.log.length:0));
 }catch(e){return text('魔骰决斗：'+e.message)}
}
function cleanup(){if(win&&!win.isDestroyed())win.destroy();if(initialized)for(const c of ['state','act','motion','profile','solo','six'])ipcMain.removeHandler('mdd:'+c);initialized=false}
module.exports={initialize,openWindow,processToolCall,cleanup};