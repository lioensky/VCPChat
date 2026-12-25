'use strict';
const game=require('./ladder.cjs');
const {deal,validateDeck}=require('./catalog.cjs');
const {humanKey,cleanHumanName}=require('./profiles.cjs');
const {view}=require('./matches.cjs');
const presets=require('./presets.json');
const {randomInt}=require('node:crypto');
function start(db,old,a,humanName){
 if((old?.id??null)!==a.matchId||(old?.rev??null)!==a.rev)throw Error('桌面已变，请重新打开单人设置');
 if(old&&old.phase!=='over'&&(!old.solo||a.confirm!==true))throw Error('请先结束当前对局');
 const custom=a.mode==='friendly';if(!custom&&a.mode!=='classic')throw Error('单人模式不计分');
 const fixed=custom&&a.sky||null;if(fixed&&!game.skies.includes(fixed))throw Error('未知天气');
 const human=custom?db.snapshot(humanKey):deal();
 const style=a.style??'custom',names=Object.keys(presets);
 let bot,tour=null;
 if(!custom)bot=deal();
 else if(style==='custom')bot={title:'陪练构筑',dice:validateDeck(a.dice)};
 else if(style==='mirror')bot={title:'镜像 · '+human.title,dice:human.dice};
 else{
  let name=a.preset;
  if(style==='random')name=names[randomInt(names.length)];
  else if(style==='tour'){
   const prev=old?.solo&&old.tour;
   const resume=prev&&old.phase==='over'&&prev.remaining.length&&!a.resetTour;
   if(prev&&old.phase!=='over'&&!a.resetTour)throw Error('请结束当前场再继续巡回');
   if(resume&&(old.players[0].deck.map(d=>d.kind).join()!==human.dice.join()||old.maxHp!==Number(a.hp??10000)||old.fixed!==fixed||old.dual!==(a.dual===true&&!fixed)))throw Error('巡回期间请保持原卡组、血量和天气设置，或重新开始巡回');
   const remaining=resume?[...prev.remaining]:names;
   name=remaining.splice(randomInt(remaining.length),1)[0];
   tour={remaining,results:resume?[...prev.results,{name:old.players[1].title,win:old.active===0}]:[]};
  }else if(style!=='preset')throw Error('未知陪练方式');
  if(typeof name!=='string'||!Object.hasOwn(presets,name))throw Error('未知预设');
  bot={title:name,dice:presets[name]};
 }
 const dual=a.dual===true&&!fixed;
 const s=game.start([{name:cleanHumanName(humanName),controller:'human',build:human},{name:'JEV',controller:'bot',build:bot}],a.hp,dual);
 if(fixed)s.sky=fixed;
 return {...s,solo:true,mode:a.mode,dual,fixed,rated:false,tour};
}
function actions(v){
 const moves=new Map(),front=[];
 const dominates=(x,y)=>x.actual>=y.actual&&x.heal>=y.heal&&x.shield>=y.shield;
 for(const c of v.choices){
  if(front.some(f=>dominates(f.preview,c.preview)))continue;
  for(let i=front.length-1;i>=0;i--)if(dominates(c.preview,front[i].preview))front.splice(i,1);
  front.push(c);
 }
 function add(command,c,label){moves.set('a'+moves.size,{command,dice:c.ids,label})}
 for(const c of front){
  const p=c.preview;
  add('Settle',c,`结算 ${c.ids} 实伤${p.actual} 疗${p.heal} 盾${p.shield}`);
 }
 for(const c of v.choices){
  const rest=v.table.filter(d=>!c.ids.includes(d.id)).map(d=>d.id);
  add('Reroll',c,`留${c.ids} ${rest.length?'重投'+rest:'连击重投全组'} 池${v.total.damage+c.damage+c.chainBonus} 待疗${v.total.heal+c.heal} 待盾${v.total.shield+c.shield}`);
 }
 return moves;
}
async function decide(s,jev){
 if(s.phase==='ready')return {command:'Roll'};
 const v=view(s),cs=v.choices;
 const lethal=cs.find(c=>c.preview.actual>=s.players[0].hp);
 if(lethal)return {command:'Settle',dice:lethal.ids,source:'确定斩杀'};
 const value=c=>c.preview.actual+c.preview.heal+c.preview.shield;
 const best=cs.reduce((x,y)=>value(y)>value(x)?y:x);
 function fallback(){
  const left=s.table.filter(d=>!best.ids.includes(d.id));
  const again=v.total.damage+best.damage+best.chainBonus<800&&(!left.length||left.length>=3||left.some(d=>d.kind==='lone'));
  return {command:again?'Reroll':'Settle',dice:best.ids,source:'本地策略'};
 }
 if(typeof jev?.decide!=='function')return fallback();
 const moves=actions(v),criteria=Object.fromEntries([...moves].map(([id,m])=>[id,m.label]));
 const data={weather:v.weather,turn:s.turn,maxHp:s.maxHp,roll:s.roll,chain:s.chain,pool:v.total,players:s.players.map(p=>({hp:p.hp,shield:p.shield,deck:p.deck.map(d=>[d.id,d.kind])})),table:s.table.map(d=>[d.id,d.face,d.throws]),used:s.pool.flatMap(b=>b.dice.map(d=>d.id)),effects:Object.fromEntries(s.players[1].deck.map(d=>[d.kind,game.defs[d.kind]]))};
 const questions={action:{type:'choice',instructions:'你是players[1]，选一项完整行动最大化胜率。结算已扣盾并计入治疗上限。重投池是累计值，不是实伤；空投通常损失全池及待疗盾。考虑余骰技能、连击、保底与对手斩杀风险。',criteria}};
 const ctrl=new AbortController();let timer;
 try{
  const reply=await Promise.race([jev.decide(data,questions,{timeoutMs:4000,maxRetries:0,signal:ctrl.signal}),new Promise((_,reject)=>{timer=setTimeout(()=>{ctrl.abort();reject(Error('timeout'))},4500)})]);
  const move=moves.get(reply?.answers?.action?.choice);
  if(move)return {command:move.command,dice:move.dice,source:'JEV'};
 }catch{ /* 不发二次请求 */ }finally{clearTimeout(timer)}
 return fallback();
}
async function step(s,a,jev){
 if(!s?.solo||s.rated||s.active!==1||s.players[1].controller!=='bot'||!['ready','select'].includes(s.phase)||s.id!==a.matchId||s.rev!==a.rev)throw Error('陪练回合已变化');
 const move=await decide(s,jev),next=game.act(s,1,{...move,matchId:s.id,rev:s.rev});
 if(move.source)next.botSource=move.source;
 return next;
}
module.exports={start,step};