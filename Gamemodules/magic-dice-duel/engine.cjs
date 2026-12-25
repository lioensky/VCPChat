'use strict';
const {randomInt,randomUUID}=require('node:crypto');
const {cleanHumanName}=require('./profiles.cjs');
const weather={clear:'晴 · 标准计分',pair:'双月 · 任意对子100',odd:'单数诅咒 · 每批仅允许1/3/5颗'};
const defs={plain:'普通',sharp:'锐利 · 以1或5入池额外100',change:'不重复 · 重投不再出现上次点数',heal:'生命 · 保留积累100治疗，结算兑现',wind:'奇风 · 参与投掷时奇数总权重60%，不叠加',cycle:'轮转 · 重投点数加一，6回到1',twins:'双生 · 与同点组成对子200',wild:'万象 · 掷出1计分可作任意点',prism:'棱镜 · 每回合首投复制他骰，优先1或5'};
// clear and odd remain valid for pre-update saves only.
const skies=['pair','sun','storm','aurora'];
Object.assign(weather,{
 sun:'烈日 · 每批基础伤害 +50%',
 storm:'雷暴 · 从第2投起，每批基础伤害翻倍',
 aurora:'极光 · 每次收完余骰额外 +600，结算也生效'
});
Object.assign(defs,{
 fang:'狼牙 · 单独保留这颗额外 +200',
 spark:'余烬 · 本回合每多投一次自身，入池额外 +100，最多 +400',
 triple:'三叶 · 只掷出1、3、5',
 hunt:'围猎 · 同批保留至少3颗时自身额外 +450',
 lone:'孤狼 · 仅剩自身投掷时必出1或5，此时入池额外 +400',
 nova:'新星 · 自身掷出6可单独计600，仍可参与组合'
});
const pools=[['plain'],['sharp','change','heal','fang','spark'],['wind','cycle','twins','triple','hunt'],['wild','prism','lone','nova']];

const choose=(a,r)=>a[r(a.length)];
function deck(lucky,r){return Array.from({length:6},(_,i)=>{
 const v=r(100);
 const [legend,epic,rare]=lucky?[16,38,66]:[15,35,60];
 const tier=v<legend?3:v<epic?2:v<rare?1:0;
 return {id:'D'+(i+1),tier,kind:choose(pools[tier],r)};
})}
function reset(s){s.pool=[];s.table=[];s.last={};s.throws={};s.chain=0;s.roll=0;s.phase='ready'}
function start(agent,r=randomInt,hp=10000,humanName='玩家'){
 if(![8000,10000,'8000','10000'].includes(hp))throw Error('hp 仅支持 8000 或 10000');
 const maxHp=Number(hp);
 const active=r(2),sky=choose(skies,r);
 const s={id:randomUUID(),maxHp,rev:0,turn:1,sky,active,players:[cleanHumanName(humanName),agent].map((name,i)=>({name,hp:maxHp,lucky:i!==active,deck:deck(i!==active,r)})),log:[]};reset(s);return s;
}
// A wildcard never changes the physical face.
function score(dice,sky,ctx={}){
 if(!dice.length||sky==='odd'&&dice.length%2===0)return null;
 const memo=new Map();
 function solve(list){
  if(!list.length)return 0;
  const key=list.map(d=>d.id).join();if(memo.has(key))return memo.get(key);
  let best=-Infinity;
  for(let mask=1;mask<1<<list.length;mask+=2){
   const group=[],rest=[];list.forEach((d,i)=>(mask>>i&1?group:rest).push(d));
   const n=group.length,w=group.filter(d=>d.kind==='wild'&&d.face===1).length;
   const a=group.filter(d=>!(d.kind==='wild'&&d.face===1)).map(d=>d.face),unique=new Set(a);
   let value=0;
   if(unique.size<=1){const face=a[0]||1;
    if(n===1)value=face===1?100:face===5?50:face===6&&group[0].kind==='nova'?600:0;
    if(n===2)value=group.some(d=>d.kind==='twins')?200:sky==='pair'?100:0;
    if(n>=3)value=(face===1?1000:face*100)*2**(n-3);
   }
   if(unique.size===a.length){
    if(n===5&&!unique.has(6))value=Math.max(value,500);
    if(n===5&&!unique.has(1))value=Math.max(value,750);
    if(n===6)value=Math.max(value,1500);
   }
   if(n===6&&unique.size<=3&&[...unique].every(v=>a.filter(x=>x===v).length<=2)&&a.length+w===6)value=Math.max(value,1000);
   if(value)best=Math.max(best,value+solve(rest));
  }
  memo.set(key,best);return best;
 }
 const base=solve(dice);if(!Number.isFinite(base))return null;
 let damage=base*(sky==='sun'?1.5:sky==='storm'&&ctx.roll>1?2:1);
 if(sky==='aurora'&&dice.length===ctx.table?.length)damage+=600;
 for(const d of dice){
  if(d.kind==='sharp'&&[1,5].includes(d.face))damage+=100;
  if(d.kind==='fang'&&dice.length===1)damage+=200;
  if(d.kind==='spark')damage+=Math.min(400,100*((d.throws||1)-1));
  if(d.kind==='hunt'&&dice.length>=3)damage+=450;
  if(d.kind==='lone'&&ctx.table?.length===1)damage+=400;
 }
 return {base,damage,heal:100*dice.filter(d=>d.kind==='heal').length};
}
function choices(s){const out=[];if(s.phase!=='select')return out;
 for(let m=1;m<1<<s.table.length;m++){
  const dice=s.table.filter((_,i)=>m>>i&1),v=score(dice,s.sky,s);
  if(v)out.push({...v,ids:dice.map(d=>d.id)});
 }return out;
}
function totals(s){return s.pool.reduce((a,b)=>({damage:a.damage+b.damage,heal:a.heal+b.heal}),{damage:0,heal:0})}
function log(s,type,data){s.log.push({turn:s.turn,seat:s.active,type,...data})}
function end(s){if(s.players.some(p=>p.hp===0)){s.phase='over';return} s.active=1-s.active;s.turn++;reset(s)}
function toss(s,dice,r){
 const wind=dice.some(d=>d.kind==='wind');s.roll++;
 const raw=dice.map(d=>{
  const prev=s.last[d.id];const domain=d.kind==='triple'?[1,3,5]:d.kind==='lone'&&dice.length===1?[1,5]:[1,2,3,4,5,6];
  const faces=domain.filter(x=>d.kind!=='change'||x!==prev);
  const bag=wind?faces.flatMap(x=>Array(x%2?3:2).fill(x)):faces;
  const face=d.kind==='cycle'&&prev?prev%6+1:choose(bag,r);
  s.last[d.id]=face;s.throws[d.id]=(s.throws[d.id]||0)+1;
  return {...d,throws:s.throws[d.id],raw:face,face};
 });
 s.table=raw.map(d=>{
  if(d.kind!=='prism'||s.roll!==1)return d;
  const others=raw.filter(x=>x.id!==d.id),high=others.filter(x=>[1,5].includes(x.face));
  return {...d,face:choose(high.length?high:others,r).face,magic:true};
 });
 s.phase='select';log(s,'投掷',{roll:s.roll,dice:s.table});
 if(!choices(s).length){log(s,'空投',{lost:totals(s).damage});end(s)}
}
function act(state,seat,args,r=randomInt){
 if(args.matchId!==state.id||Number(args.rev)!==state.rev)throw Error('对局或版本已变化，请 QueryStatus');
 if(state.phase==='over'||seat!==state.active)throw Error('当前不可行动');
 const s={...state,players:state.players.map(p=>({...p})),last:{...state.last},throws:{...state.throws},pool:[...state.pool],log:[...state.log],rev:state.rev+1};
 const me=s.players[seat],enemy=s.players[1-seat],cmd=args.command.toLowerCase();
 if(cmd==='roll'&&s.phase==='ready'){toss(s,me.deck,r);return s}
 if(s.phase!=='select'||!['reroll','settle'].includes(cmd))throw Error('错误阶段或动作');
 const ids=Array.isArray(args.dice)?args.dice:String(args.dice||'').split(/[ ,，]+/);
 const selected=s.table.filter(d=>ids.includes(d.id));const v=score(selected,s.sky,s);
 if(!v||selected.length!==ids.length)throw Error('非法保留，请选择合法计分组合');
 const rest=s.table.filter(d=>!ids.includes(d.id));
 const batch={...v,dice:selected,chain:s.chain};s.pool.push(batch);log(s,'保留',batch);
 if(cmd==='settle'){
  const sum=totals(s),heal=Math.min((s.maxHp??10000)-me.hp,sum.heal);me.hp+=heal;enemy.hp=Math.max(0,enemy.hp-sum.damage);
  log(s,'结算',{damage:sum.damage,heal});end(s);
 }else{
  if(!rest.length)log(s,'连击',{chain:++s.chain});
  toss(s,rest.length?rest:me.deck,r);
 }
 return s;
}
module.exports={start,act,choices,score,totals,defs,weather};