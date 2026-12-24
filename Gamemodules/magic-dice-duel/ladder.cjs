'use strict';
const {randomUUID,randomInt}=require('node:crypto');
const {catalog,validateDeck}=require('./catalog.cjs');
const {score,choices,has}=require('./scoring.cjs');
const defs=Object.fromEntries(catalog.map(d=>[d.id,d.name+' · '+d.effect]));
const weather={sun:'烈日 · 基础+50%',storm:'雷暴 · 第2投起+100%',eclipse:'日蚀 · 1/2骰+50%，4+骰+25%',pair:'双月 · 对子100',tide:'潮汐 · 顺子/三对+50%',mirror_mist:'镜雾 · 三同以上+40%',aurora:'极光 · 清桌+600',gale:'疾风 · 首投+40%，第3投起−20%',frost:'霜降 · 空投保30%，疗盾+30%',bloodmoon:'血月 · +20%，吸血15%',gravity:'重压 · 含5/6加180',chaos:'混沌 · 234三同以上+80%'};
const skies=Object.keys(weather),pick=(a,r)=>a[r(a.length)];
function reset(s){Object.assign(s,{phase:'ready',pool:[],table:[],roll:0,chain:0,last:{},throws:{}})}
function start(seats,hp=10000,dual=false,r=randomInt){
 if(![8000,10000,'8000','10000'].includes(hp))throw Error('hp 仅支持 8000 或 10000');
 const maxHp=Number(hp),active=r(2),sky=pick(skies,r),nextSky=dual?pick(skies.filter(k=>k!==sky),r):null;
 const players=seats.map(({name,controller,build},i)=>({name,controller,slot:build.slot??null,title:build.title??null,hp:maxHp,lucky:i!==active,shield:i===active?0:maxHp*0.09,deck:validateDeck(build.dice).map((kind,j)=>({kind,tier:catalog.find(d=>d.id===kind).tier,id:'D'+(j+1)}))}));
 const s={mode:'ladder',id:randomUUID(),maxHp,active,sky,nextSky,players,turn:1,rev:0,log:[]};reset(s);return s;
}
function rollDice(s,ds,r){
 const wind=has(ds,'wind');s.roll++;
 const dice=ds.map(d=>{
  const k=d.kind,p=s.last[d.id];let bag=({triple:[1,3,5],nimble:[1,2,3,4,5],heavy:[1,2,3,4,4,5,5,6,6],gambler:[1,2,4,6]})[k]||[1,2,3,4,5,6];
  if(k==='lone'&&ds.length<=2)bag=[1,5];if(k==='change')bag=bag.filter(f=>f!==p);
  if(wind&&bag.some(f=>f%2)&&bag.some(f=>!(f%2))){const odd=r(5)<3;bag=bag.filter(f=>!!(f%2)===odd)}
  const raw=k==='cycle'&&p?p%6+1:pick(bag,r);
  const face=k==='anchor'&&s.roll===1&&![1,5].includes(raw)?1:k==='kronos'&&s.roll>=2&&raw>=2&&raw<=4?raw+1:raw;
  return {id:d.id,tier:d.tier,kind:k,raw,face,throws:s.throws[d.id]=(s.throws[d.id]||0)+1};
 });
 for(const k of ['mirror','prism']){const d=dice.find(x=>x.kind===k);if(!d||dice.length<2||(k==='mirror'?r(100)>=45:ds.length!==6))continue;
  const a=dice.filter(x=>x!==d).map(x=>x.face),rank=f=>100*a.filter(x=>x===f).length+(f===1?20:k==='prism'&&f===5?10:f);
  d.face=a.sort((x,y)=>rank(y)-rank(x))[0];d.copied=true;
 }
 for(const d of dice){s.last[d.id]=d.face;d.magic=d.copied||d.face!==d.raw}return dice;
}
function totals(s){return s.pool.reduce((a,b)=>({damage:a.damage+b.damage,heal:a.heal+b.heal,shield:a.shield+b.shield}),{damage:0,heal:0,shield:0})}
function log(s,type,data){s.log.push({turn:s.turn,seat:s.active,type,sky:s.sky,...data})}
function outcome(s,pool=s.pool,bust=false){
 const me=s.players[s.active],enemy=s.players[1-s.active],t=totals({pool}),frost=s.sky==='frost',boost=frost?130:100;
 const used=k=>pool.some(b=>has(b.dice,k));
 const shield=bust?0:Math.min(600,Math.round(t.shield*boost/100));
 const counter=used('aegis')?Math.round(shield*0.35):0;
 const damage=bust?Math.round(t.damage*Math.min(60,(frost?30:0)+(has(me.deck,'ember_guard')?35:0))/100):t.damage+counter;
 const blocked=Math.min(enemy.shield,damage),actual=Math.min(enemy.hp,damage-blocked);
 const drain=(s.sky==='bloodmoon'?actual*0.15:0)+(!bust&&used('vampire')?Math.min(450,actual*0.15):0);
 const heal=Math.min(s.maxHp-me.hp,Math.round(((bust?0:t.heal)+drain)*boost/100));
 return {damage,actual,blocked,heal,shield,counter,lost:bust?t.damage-damage:0};
}
function finish(s,bust=false){const v=outcome(s,s.pool,bust),me=s.players[s.active],enemy=s.players[1-s.active];
 me.shield=v.shield;me.hp+=v.heal;enemy.shield=0;enemy.hp-=v.actual;log(s,bust?'空投':'结算',v);
 if(!enemy.hp){s.phase='over';return} s.active=1-s.active;s.turn++;reset(s);if(s.turn===5&&s.nextSky){s.sky=s.nextSky;s.nextSky=null}
}
function keep(s,dice,v,again){const b={...v,damage:v.damage+(again?v.chainBonus:0),dice,chain:s.chain};s.pool.push(b);log(s,'保留',b)}
function toss(s,ds,r){s.table=rollDice(s,ds,r);s.phase='select';const e={roll:s.roll,dice:s.table};log(s,'投掷',e);
 if(choices(s,true).length)return;
 const bird=s.table.find(d=>d.kind==='phoenix');if(!bird)return finish(s,true);
 Object.assign(bird,{face:1,magic:true,rescue:true});keep(s,[bird],score([bird],s.sky,s),false);finish(s);
}
function act(state,seat,a,r=randomInt){
 if(!state||a.matchId!==state.id||String(a.rev)!==String(state.rev))throw Error('对局或版本已变化，请 QueryStatus');
 if(state.phase==='over'||seat!==state.active)throw Error('当前不可行动');
 const s={...state,players:state.players.map(p=>({...p})),last:{...state.last},throws:{...state.throws},pool:[...state.pool],log:[...state.log],rev:state.rev+1};
 const cmd=String(a.command).toLowerCase(),deck=s.players[seat].deck;
 if(cmd==='roll'&&s.phase==='ready'){toss(s,deck,r);return s}
 if(s.phase!=='select'||!['reroll','settle'].includes(cmd))throw Error('错误阶段或动作');
 const ids=Array.isArray(a.dice)?a.dice:String(a.dice||'').split(/[ ,，]+/),ds=s.table.filter(d=>ids.includes(d.id)),v=score(ds,s.sky,s);
 if(!v||ds.length!==ids.length)throw Error('非法保留');keep(s,ds,v,cmd==='reroll');
 if(cmd==='settle')finish(s);else{const rest=s.table.filter(d=>!ids.includes(d.id));if(!rest.length)log(s,'连击',{chain:++s.chain});toss(s,rest.length?rest:deck,r)}return s;
}
module.exports={start,act,choices,score,weather,defs,totals,rollDice,outcome,skies};