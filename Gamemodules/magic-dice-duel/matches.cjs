'use strict';
const {deal}=require('./catalog.cjs');
const ladder=require('./ladder.cjs');
const {agentKey,humanKey,cleanHumanName}=require('./profiles.cjs');
const rules=s=>s?.mode?ladder:require('./engine.cjs');
const keyOf=(p,i)=>p.controller==='bot'?'bot:solo':(p.controller??(i?'agent':'human'))==='human'?humanKey:agentKey(p.name);
const seatOf=(s,key)=>s?s.players.map(keyOf).indexOf(key):-1;
const yes=v=>v===true||v==='true';
function create(db,key,a,old,humanName){
 const mode=a.mode??'classic',dual=yes(a.dual);
 if(!['classic','friendly','ladder'].includes(mode))throw Error('mode=classic/friendly/ladder');
 if(old&&old.phase!=='over'&&(!yes(a.force)||old.rated))throw Error('已有对局，排位请应战、取消或认输；其他局确认后 force=true');
 const other=a.opponent===undefined?humanKey:agentKey(a.opponent);
 if(other===key)throw Error('不能和自己对战');
 const local=cleanHumanName(humanName);
 const seats=[other,key].map(k=>k===humanKey?{name:local,controller:'human'}:{name:k.slice(6),controller:'agent'});
 const builds=seats.map((p,i)=>({...p,build:mode==='classic'?deal():db.snapshot(keyOf(p,i))}));
 const s=ladder.start(builds,a.hp,dual);s.mode=mode;s.rated=mode==='ladder';s.dual=dual;
 if(s.rated){s.phase='invite';s.active=0;s.sky=null;s.nextSky=null;for(const p of s.players){p.shield=0;p.lucky=false}}
 return s;
}
function move(db,s,key,a){
 const seat=seatOf(s,key),cmd=String(a.command).toLowerCase();
 if(seat<0||s.phase==='over'||s.id!==a.matchId||String(s.rev)!==String(a.rev))throw Error('非本桌玩家、已终局或版本过期，请 QueryStatus');
 if(s.phase==='invite'){
  if(cmd==='cancel')return {...s,phase:'over',cancelled:true,rated:false,rev:s.rev+1};
  if(cmd!=='accept'||seat!==0)throw Error('待对手 Accept，或 Cancel');
  const seats=s.players.map((p,i)=>({...p,build:i?{slot:p.slot,title:p.title,dice:p.deck.map(d=>d.kind)}:db.snapshot(key)}));
  return {...ladder.start(seats,s.maxHp,s.dual),id:s.id,rev:s.rev+1,rated:true,dual:s.dual};
 }
 if(cmd==='resign'&&yes(a.confirm))return {...s,phase:'over',active:1-seat,rev:s.rev+1,log:[...s.log,{type:'认输',seat,turn:s.turn}]};
 return rules(s).act(s,seat,a);
}
function settle(db,s){
 if(!s?.rated||s.phase!=='over'||s.cancelled)return;
 const keys=s.players.map(keyOf),i=s.active,core=j=>s.players[j].deck.find(d=>d.tier===3).kind;
 db.settleRating(s.id,keys[i],keys[1-i],{winCore:core(i),loseCore:core(1-i),turn:s.turn,sky:s.sky,hp:s.maxHp,builds:[i,1-i].map(j=>s.players[j].deck.map(d=>d.kind))});
}
function view(s){
 if(!s)return null;
 const g=rules(s),hidden=s.phase==='invite'||s.cancelled;
 const choices=g.choices(s);if(g===ladder)for(const c of choices)c.preview=g.outcome(s,[...s.pool,{...c,dice:s.table.filter(d=>c.ids.includes(d.id))}]);
 return {...s,players:hidden?s.players.map(({name,controller,hp})=>({name,controller,hp,deck:[]})):s.players,maxHp:s.maxHp??10000,spectator:seatOf(s,humanKey)<0,choices,total:g.totals(s),weather:hidden?'排位 · 待应战':g.weather[s.sky]+(s.nextSky?' → T5 '+g.weather[s.nextSky]:''),defs:g.defs};
}
module.exports={seatOf,create,move,view,settle,rules};
