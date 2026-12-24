'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const path=require('node:path'),fs=require('node:fs');
const game=require('./engine.cjs');
const {simulate}=require('./physics.cjs');
let state,win,initialized=false,busy=false;
const file=()=>path.join(app.getPath('userData'),'magic-dice-duel.json');
function load(){if(!state&&fs.existsSync(file()))state=JSON.parse(fs.readFileSync(file(),'utf8'));return state}
function save(next){const f=file();fs.writeFileSync(f+'.tmp',JSON.stringify(next));fs.renameSync(f+'.tmp',f);state=next}
function handoff(s){
 const end=s.log.findLast(e=>e.seat===0&&['空投','结算'].includes(e.type));
 if(!end)return '';
 const lines=[`T${end.turn} 莱恩 · ${game.weather[s.sky]}`];
 for(const e of s.log){
  if(e.turn!==end.turn||e.seat!==0)continue;
  if(e.type==='投掷')lines.push(`#${e.roll} `+e.dice.map(d=>`${d.id}:${d.magic?d.raw+'→':''}${d.face}`).join(' '));
  if(e.type==='保留')lines.push('留 '+e.dice.map(d=>d.id).join(',')+` +${e.damage}`+(e.heal?` 待疗${e.heal}`:''));
  if(e.type==='连击')lines.push(`连击×${e.chain}`);
 }
 lines.push(end.type==='空投'?`空投 损失${end.lost}`:`结算 伤害${end.damage} 回复${end.heal}`);
 lines.push(`当前 HP（上限${s.maxHp??10000}）${s.players.map(p=>p.name+':'+p.hp).join(' ')} · T${s.turn} matchId=${s.id} rev=${s.rev}`);
 lines.push(s.phase==='over'?'对局结束':!s.active?'Human 行动中':s.phase==='ready'?'Agent 待 Roll':'Agent 已投掷，请 QueryStatue');
 return lines.join('\n');
}
function restart(s,name,a){
 if(!s||s.players[1].name!==name||a.matchId!==s.id||String(a.rev)!==String(s.rev))throw Error('重开需要本桌玩家及最新 matchId、rev，请 QueryStatue');
 return publish(game.start(name,undefined,a.hp));
}
function view(s){return s?{...s,maxHp:s.maxHp??10000,handoff:handoff(s),choices:game.choices(s),total:game.totals(s),weather:game.weather[s.sky],defs:game.defs}:null}
function report(s,full,offset=0){
 const lines=[`魔骰决斗 matchId=${s.id} rev=${s.rev} · ${s.weather}`,`第${s.turn}回合 ${s.players[s.active].name} · ${s.phase==='over'?'胜利':s.phase==='ready'?'待 Roll':'待 Reroll / Settle'}`];
 s.players.forEach((p,i)=>{
  lines.push(`${i?'Agent':'Human'} ${p.name} ${p.hp}/${s.maxHp} HP ${p.lucky?'后手 Lucky':'先手'}`);
  if(full)lines.push(p.deck.map(d=>d.id+' '+s.defs[d.kind]).join(' | '));
 });
 const faces=ds=>ds.map(d=>d.id+':'+(d.magic?d.raw+'→':'')+d.face).join(' ');
 for(const e of s.log.slice(full?0:offset)){if(!full&&e.turn<s.turn-1)continue;
  lines.push(`T${e.turn} ${s.players[e.seat].name} ${e.type} `+({投掷:'#'+e.roll+' '+(e.dice?faces(e.dice):''),保留:(e.dice?faces(e.dice):'')+` +${e.damage} 治疗${e.heal}`,空投:`损失${e.lost}`,结算:`伤害${e.damage} 回复${e.heal}`,连击:'×'+e.chain}[e.type]));
 }
 if(s.phase==='select'){
  lines.push(`攻击池 ${s.total.damage} 治疗 ${s.total.heal} 连击 ${s.chain}`,s.table.map(d=>`${d.id}=${d.face} ${s.defs[d.kind]}`).join(' | '));
  lines.push('合法保留（新增伤害/治疗）：'+s.choices.map(c=>`${c.ids.join(',')} +${c.damage}/${c.heal}${c.ids.length===s.table.length?' 可连击':''}`).join('；'));
 }return lines.join('\n');
}
function publish(next){save(next);const v=view(next);if(win&&!win.isDestroyed()&&!win.webContents.isLoading())win.webContents.send('mdd:update',v);return v}
function initialize(){
 if(initialized)return;initialized=true;
 const bind=(key,fn)=>ipcMain.handle('mdd:'+key,(e,a)=>{
  if(!win||win.isDestroyed()||e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame)throw Error('非本桌窗口');return fn(a);
 });
 bind('state',()=>view(load()));bind('act',a=>a.command==='Restart'?restart(load(),load()?.players[1].name,a):publish(game.act(load(),0,a)));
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
  const name=String(args.maid||args.valet||'').trim(),cmd=String(args.command||'').toLowerCase();
  if(!name||name.length>80||/[\r\n]/.test(name))throw Error('请提供Agent署名');
  const force=cmd==='startnewgame'&&(args.force===true||args.force==='true');
  const s=force?null:load();let result;
  if(cmd==='startnewgame'){
   if(s&&s.phase!=='over')throw Error('已有对局，确认放弃后传 force=true 重开，无需旧桌信息');
   result=publish(game.start(name,undefined,args.hp));
   await openWindow();
  }else{
   if(!s||name!==s.players[1].name)throw Error('没有本Agent的当前对局');
   if(['querystatue','querystatus'].includes(cmd)){
    if(args.matchId&&args.matchId!==s.id)throw Error('当前桌号不同');result=view(s);
   }else result=publish(game.act(s,1,args));
  }
  return text(report(result,cmd==='startnewgame'||String(args.full)==='true',['roll','reroll','settle'].includes(cmd)?s.log.length:0));
 }catch(e){return text('魔骰决斗：'+e.message)}
}
function cleanup(){if(win&&!win.isDestroyed())win.destroy();if(initialized)for(const c of ['state','act','motion'])ipcMain.removeHandler('mdd:'+c);initialized=false}
module.exports={initialize,openWindow,processToolCall,cleanup};