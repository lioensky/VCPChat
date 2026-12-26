'use strict';
const fs=require('node:fs');
const {queryDice,validateDeck}=require('./catalog.cjs');
const commands=new Set(['querydice','listdecks','getdeck','savedeck','activatedeck','deletedeck']);
function field(v,max){
 if(typeof v!=='string'||/[\p{Cc}\u2028\u2029]/u.test(v)||v.length>max)throw Error(`请使用不超过${max}字符的单行文本`);
 return v.trim();
}
function agentKey(name){const id=field(name,80);if(!id)throw Error('需要 maid');return 'agent:'+id}
const humanKey='human:local';
function cleanHumanName(v){
 if(typeof v!=='string')return '玩家';
 const s=v.replace(/[\p{Cc}\u2028\u2029]+/gu,' ').replace(/^[\s\u200B\u2060\uFEFF]+|[\s\u200B\u2060\uFEFF]+$/gu,'').slice(0,80);
 return /[^\s\p{Cf}]/u.test(s)?s:'玩家';
}
function createStore(file){
 function read(){
  if(!fs.existsSync(file))return {version:1,players:{},rated:{}};
  const db=JSON.parse(fs.readFileSync(file,'utf8'));
  if(db?.version!==1||!db.players||!db.rated)throw Error('档案格式错误');return db;
 }
 function save(db){
  fs.writeFileSync(file+'.tmp',JSON.stringify(db),{flush:true});fs.renameSync(file+'.tmp',file);
 }
 function player(db,key){
  if(key!==humanKey&&!(typeof key==='string'&&key.startsWith('agent:')&&key.length>6))throw Error('无效玩家');
  return db.players[key]??={rating:1500,active:null,slots:[null,null,null],rev:0};
 }
 function snapshot(key){
  const p=player(read(),key),deck=p.slots[p.active-1];
  if(!deck)throw Error('未激活卡组，请 SaveDeck 或 ActivateDeck');
  return {slot:p.active,title:deck.title,dice:validateDeck(deck.dice)};
 }
 function execute(key,a){
  const cmd=String(a.command).toLowerCase();
  if(!commands.has(cmd))throw Error('未知构筑操作');
  if(cmd==='querydice')return queryDice(a);
  const db=read(),p=player(db,key);
  const summary=()=>`天梯 ${p.rating} · 激活 ${p.active??'无'} · deckRev=${p.rev}\n`+p.slots.map((s,i)=>`${i+1}${p.active===i+1?'★':''} ${s?s.title+(s.description?'｜'+s.description:''):'空'}`).join('\n');
  if(cmd==='listdecks')return summary();
  if(!['1','2','3',1,2,3].includes(a.slot))throw Error('slot 仅支持1、2、3');
  const slot=Number(a.slot),old=p.slots[slot-1];
  if(cmd!=='savedeck'&&!old)throw Error('空槽位');
  if(cmd==='getdeck')return `${slot}${slot===p.active?'★':''} ${old.title}｜${old.description}\n${old.dice.join(',')} · deckRev=${p.rev}`;
  if(a.deckRev!==undefined&&String(a.deckRev)!==String(p.rev))throw Error('卡组已更新，请 ListDecks');
  if(cmd==='savedeck'){
   if(a.title===undefined&&a.description===undefined&&a.dice===undefined)throw Error('未提供修改内容');
   const title=field(a.title===undefined?old?.title??'':a.title,32);
   if(!title)throw Error('需要卡组 title');
   const description=field(a.description===undefined?old?.description??'':a.description,120);
   const dice=validateDeck(a.dice===undefined?old?.dice:a.dice);
   p.slots[slot-1]={title,description,dice};
   if(p.active===null||a.activate===true||a.activate==='true')p.active=slot;
  }else if(cmd==='activatedeck')p.active=slot;
  else{
   if(a.confirm!==true&&a.confirm!=='true')throw Error('删除需 confirm=true');
   p.slots[slot-1]=null;if(slot===p.active)p.active=null;
  }
  p.rev++;save(db);return summary();
 }
 // Internal only: settle both players and the receipt together. Never accept scores from plugin arguments.
 function settleRating(matchId,winner,loser,meta={}){
  if(!matchId||typeof matchId!=='string'||winner===loser)throw Error('无效结算');
  const db=read(),id='match:'+matchId;
  if(Object.hasOwn(db.rated,id))return false;
  const w=player(db,winner),l=player(db,loser);
  const delta=Math.round(32/(1+10**((w.rating-l.rating)/400)));
  w.rating+=delta;l.rating-=delta;db.rated[id]={...meta,winner,loser,delta,season:db.season||1,time:Date.now()};save(db);return true;
 }
 function workshop(){return {...player(read(),humanKey),presets:require('./presets.json'),catalog:require('./catalog.cjs').catalog}}
 function board(key,season,humanName){
  const db=read(),current=db.season||1,n=Number(season??current);
  if(!Number.isInteger(n)||n<1||n>current)throw Error('赛季不存在');
  const rows=new Map(),history=[],local=`${cleanHumanName(humanName)}（本地）`;
  const name=k=>k===humanKey?local:k.slice(6);
  function update(k,win,e){
   const p=rows.get(k)||{name:name(k),rating:1500,w:0,l:0,streak:0,best:0,builds:{}};
   p.rating+=win?e.delta:-e.delta;p[win?'w':'l']++;p.streak=win?p.streak+1:0;p.best=Math.max(p.best,p.streak);
   const core=win?e.winCore:e.loseCore;
   if(core){const stat=p.builds[core]??={wins:0,count:0};stat.count++;stat.wins+=Number(win)}rows.set(k,p);
  }
  for(const [id,e] of Object.entries(db.rated)){
   if((e.season||1)!==n)continue;
   update(e.winner,true,e);update(e.loser,false,e);
   if([e.winner,e.loser].includes(key))history.push({...e,id:id.slice(6),winner:name(e.winner),loser:name(e.loser),win:key===e.winner});
  }
  const list=[...rows.values()].sort((a,b)=>b.rating-a.rating||b.w-a.w);
  return {current,season:n,list,me:rows.get(key),history:history.reverse()};
 }
 function advance(expected){const db=read();if(expected!==(db.season||1))throw Error('请刷新赛季');db.season=expected+1;for(const p of Object.values(db.players))p.rating=1500;save(db)}
 return {execute,snapshot,settleRating,workshop,board,advance};
}
module.exports={createStore,humanKey,agentKey,commands,cleanHumanName};
