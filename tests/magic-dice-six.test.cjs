'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {axes,table,tiers,identities,field} = require('../Gamemodules/magic-dice-duel/six/content.cjs');
const {formation,plan,facts,effects,roll,validate} = require('../Gamemodules/magic-dice-duel/six/rules.cjs');
const {start,submit,bot,view,preview} = require('../Gamemodules/magic-dice-duel/six/match.cjs');
function seeded(n) {
  return limit => Math.floor(((n=(Math.imul(n,1664525)+1013904223)>>>0)/2**32)*limit);
}
function* permutations(s) {
  if (!s) yield '';
  for (const x of s) for (const rest of permutations(s.replace(x,''))) yield x+rest;
}
const blank = () => {
  const s = start(10000,'agent',seeded(5));
  for (const p of s.players) p.build=[];
  return s;
};
function move(s,seat,order,rng=()=>0) {
  return submit(s,seat,{action:'submit',matchId:s.id,round:s.round,order},rng);
}
const turn = (s,a,b) => move(move(s,0,a),1,b);
test('720 orders: no special facts, two directional selectors, independent votes',()=>{
  let count=0, attacks=0;
  const targets=[0,0], p=blank().players[0];
  for (const order of permutations(axes)) {
    const f=formation(order);
    assert.deepEqual(Object.keys(f).sort(),['attack','front','order','votes']);
    assert.equal(f.attack,[...f.front].filter(x=>'灯启杯'.includes(x)).length>=2);
    const {target}=plan(p,order);
    if (target!==null) targets[target]++;
    attacks+=Number(f.attack); count++;
  }
  assert.deepEqual([count,attacks,...targets],[720,360,24,24]);
  assert.throws(()=>formation('灯灯杯石影启'));
});
test('only the table changes: preview, bot preference and actual damage move together',t=>{
  const r=table.base.find(x=>x.effect.dot), old=r.when.set;
  t.after(()=>{r.when.set=old;});
  const s=blank(),p=s.players[0], a='灯启杯影寂石', b='影启杯灯寂石';
  const play=()=>turn(s,a,a).history[0].rows[1];
  // Same attack preference, equal jitter; alternate two shuffled fronts.
  const choose=()=>{
    const stream=[1,4,3,2,1,0, 0,4,3,2,0,0];
    let i=0;
    return bot(p,n=>n===3 && i===0 ? (i++,1) : stream[(i++-1)%stream.length]).slice(0,3);
  };
  assert.equal(choose(),b.slice(0,3));
  assert.ok(play().direct>0 && !play().dot);
  assert.ok(preview(p,b).includes(r.name));
  r.when.set='杯灯启';
  assert.ok(!preview(p,b).includes(r.name) && preview(p,a).includes(r.name));
  assert.ok(play().dot>0 && !play().direct);
  assert.equal(choose(),a.slice(0,3));
});
test('tie ordering and shared maximum, back dice do not qualify',()=>{
  const f=facts('石影寂启灯杯',[4,4,2,6,6,6]);
  assert.deepEqual([f.main,f.aux,f.share('石'),f.share('启')],['石','影',.5,0]);
  assert.equal(effects(blank().players[0],f,()=>0).weaken,.13);
  assert.equal(facts('灯启杯影寂石',[6,6,6,6,6,6]).share('灯'),1/3);
});
test('three rounds including activation; direct only; state requires build, set and ordered pair',()=>{
  const a='影启石灯寂杯',b='灯启杯影寂石',d='影启杯灯寂石';
  const s=blank(), plain=turn(s,a,b), dot=turn(s,a,d);
  s.players[0].build=[{name:'幻梦',left:1}];
  assert.deepEqual(turn(s,'启影石灯寂杯',b).states,{});
  assert.deepEqual(turn(s,'影启寂灯石杯',b).states,{});
  let active=turn(s,a,b);
  assert.ok(Math.abs(active.history[0].rows[0].direct*2-plain.history[0].rows[0].direct)<=1);
  assert.equal(turn(s,a,d).history[0].rows[0].dot,dot.history[0].rows[0].dot);
  for (let i=0;i<3;i++) active=turn(active,a,b);
  assert.deepEqual(active.history.map(h=>h.states.梦境||0),[3,2,1,0]);
});
test('environment weights compose; independent capacity unlock after exhaustion',()=>{
  const p=blank().players[0];
  p.build=['稳固','重锤'].map(name=>({name,left:null}));
  assert.deepEqual(Array.from({length:6},(_,i)=>roll(p,'石影寂启灯杯',()=>i)[0]),[2,3,4,4,5,5]);
  const card={name:'孤狼',left:0}; p.build=[card];
  const apply=d=>effects(p,facts('启灯杯影寂石',d),()=>0);
  assert.equal(apply([6,6,1,2,2,2]).extra,0);
  assert.equal(apply([6,4,1,2,2,2]).extra,1);
  assert.equal(apply([6,4,1,2,2,2]).extra,0);
});
test('catalog, field coverage, hidden orders and target HP',()=>{
  assert.equal(tiers.flat().length,36);
  assert.equal(identities.length,30);
  assert.equal(new Set(identities.flatMap(a=>identities.filter(b=>a!==b).map(b=>field(a,b).key))).size,36);
  assert.throws(()=>validate({when:{typo:true},effect:{heal:1}}));
  const s=blank(), locked=move(s,0,'影石寂启灯杯');
  assert.equal(view(locked,1).own,null);
  assert.throws(()=>move(locked,0,axes));
  const next=move(locked,1,'灯启杯影寂石');
  assert.equal(next.players[0].active,1);
  assert.equal(next.players[0].roles[0].hp,5000);
  assert.ok(next.players[0].roles[1].hp<5000);
});
test('seeded solo matches terminate with legal HP',()=>{
  for (let i=0;i<24;i++) {
    const rng=seeded(i);
    let s=start(i%2?8000:10000,null,rng);
    while (s.result===null) {
      s=move(s,0,bot(s.players[0],rng),rng);
      assert.ok(s.history.length<=table.balance.rounds);
      for (const p of s.players) for (const r of p.roles) assert.ok(Number.isInteger(r.hp)&&r.hp>=0&&r.hp<=s.maxHp/2);
    }
  }
});

test('DLC session restores hidden orders, rejects other seats and preserves live games', t=>{
  const fs=require('node:fs'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'six-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const create=require('../Gamemodules/magic-dice-duel/six/session.cjs');
  const restore=()=>create(path.join(dir,'game.json'),()=>{});
  const run=restore(), agent='agent:A';
  const first=run(agent,{action:'start'});
  const move={matchId:first.id,round:1,action:'submit',order:'影启石灯寂杯'};
  run(agent,move);
  const resume=restore();
  assert.throws(()=>resume(null,{action:'start'}));
  assert.throws(()=>resume('agent:B',{action:'status'}));
  const human=resume(null,{action:'status'});
  assert.equal(human.own,null);
  assert.ok(!JSON.stringify(human).includes(move.order));
  assert.equal(resume(null,move).round,2);
  assert.throws(()=>resume(agent,move));
  assert.equal(resume(null,{...move,round:2,action:'resign'}).result,1);
  assert.equal(resume(null,{action:'start',hp:8000}).maxHp,8000);
});

// Fixed rolls: isolate orange triggers from random identities and other cards.
const atk='灯杯启影寂石', def='影石灯杯启寂', swapDef='影石寂启灯杯';
function orange(name) {
  const s=blank(), p=s.players[0];
  p.build=[{name,left:table.build.橙.find(c=>c.name===name).uses}];
  p.roles.forEach(r=>{r.pair='灯灯';});
  return s;
}
test('星火：前排六点或前排灯石和，须攻击',()=>{
  const p=orange('星火').players[0];
  const hit=(order,a)=>effects(p,facts(order,a.concat([6,6,6])),()=>0).boost;
  assert.equal(hit(atk,[5,1,1]),0);
  assert.equal(hit(def,[6,6,6]),0);
  assert.equal(hit('石灯杯影寂启',[2,3,1]),0);
  assert.equal(hit('石灯杯影寂启',[2,4,1]),.32);
  assert.equal(hit(atk,[1,6,1]),.32);
  assert.equal(p.build[0].left,1);
});
test('镜甲：双防上限一枚，反击不释放，次数用尽后仍可追骰',()=>{
  const p=orange('镜甲').players[0];
  const use=(order,against)=>effects(p,{...facts(order,[1,1,1,1,1,1]),against},()=>4);
  use(def,false); use(def,false);
  assert.equal(use(def,true).counter,320);
  assert.deepEqual([p.extraNext,p.build[0].left],[1,0]);
  assert.equal(use(atk,true).extra,5);
  assert.equal(use(atk,true).extra,0);
});
test('圣裁：三二一轮跨姿态维持，窗口内不重复扣次',()=>{
  let s=orange('圣裁');
  for (const [a,b,pct,left,uses] of [[atk,def,15,2,2],[def,atk,15,1,2],[atk,def,15,0,2],[atk,def,30,1,1],[atk,atk,30,0,1],[atk,def,45,0,0],[atk,def,0,0,0]]) {
    s=turn(s,a,b);
    const p=s.players[0], notes=s.history.at(-1).rows[0].notes;
    assert.deepEqual([p.sanction?.left??0,p.build[0].left],[left,uses]);
    assert.deepEqual(notes.filter(n=>n.startsWith('圣裁')),pct?[`圣裁+${pct}%`]:[]);
  }
});
test('归途：鬼印逐人限次，退场生成完整场地，战报仍归承伤者',()=>{
  let s=orange('归途');
  s.players[0].roles[0].hp=1;
  s=turn(s,atk,atk);
  const p=s.players[0];
  assert.deepEqual([p.active,p.roles[0].hp,p.roles[0].ghostMark,p.field.left],[1,1,true,2]);
  assert.equal(s.history[0].rows[0].role,p.roles[0].name);
  s=turn(s,'灯杯启寂石影',atk);
  assert.equal(s.players[0].roles[0].hp,0);
  s.players[0].roles[1].hp=1;
  s=turn(s,atk,atk);
  assert.deepEqual([s.players[0].active,s.players[0].roles[1].hp,s.players[0].build[0].left],[1,1,0]);
  assert.equal(turn(s,atk,atk).result,1);
});
test('同契·悯心：防切回复260，按原始直攻回复后台两轮，侵蚀除外',()=>{
  const s=orange('同契');
  s.players[0].roles.forEach(r=>{r.hp=4000;});
  // Avoid 反震; all three front dice tie, so 灯 receives 1/3 of the weather bonus.
  const one=turn(s,'灯石寂启影杯',atk), p=one.players[0];
  assert.equal(p.roles[1].hp,4260-one.history[0].rows[0].direct);
  assert.deepEqual([p.roles[0].hp,p.pact],[4000+Math.ceil(312*1.12*.3),1]);
  const two=turn(one,def,atk).players[0];
  assert.deepEqual([two.roles[0].hp,two.pact],[p.roles[0].hp+94,0]);
  assert.equal(turn(one,def,'影杯启灯石寂').players[0].roles[0].hp,p.roles[0].hp);
});
test('暗伏：双防也按单角色上限，两轮投前跳伤，半净不免疫',()=>{
  for (const [hp,damage] of [[8000,220],[10000,275]]) {
    let s=orange('同契');
    s.maxHp=hp;
    for (const p of s.players) for (const r of p.roles) r.hp=hp/2;
    s=turn(s,swapDef,def);
    assert.deepEqual(s.players[1].preDots,[{left:2,damage}]);
    for (const n of [1,2,2]) {
      s=turn(s,def,'寂灯石杯影启');
      assert.equal(s.players[1].roles[0].hp,hp/2-n*damage);
    }
  }
});
test('净蚀：7 半净、8 全净，双方换座均可清当轮新暗伏，不追溯投前伤害',()=>{
  for (const seat of [0,1]) for (const full of [false,true]) {
    const s=orange('同契');
    if (!seat) s.players.reverse();
    const p=s.players[seat];
    p.dots=[{left:3,damage:650}];
    p.preDots=[{left:2,damage:100}];
    p.weak=.26;
    const orders=[swapDef,swapDef];
    orders[seat]='寂石灯杯影启';
    const dice=[4,1,full?4:3,1,1,1];
    const rolls=seat ? [1,1,1,1,1,1,...dice] : dice;
    const end=move(move(s,0,orders[0]),1,orders[1],()=> (rolls.shift()??1)-1);
    const q=end.players[seat], row=end.history[0].rows[seat];
    assert.ok(row.notes.includes(full?'全净蚀':'半净蚀'));
    assert.equal(row.preDot,100);
    assert.equal(row.dot,full?100:250);
    assert.equal(q.dots.length,full?0:1);
    assert.equal(q.preDots.length,full?0:2);
  }
});
test('同契：首轮双防仍满血，可次轮攻切暗伏；无影照扣次数',()=>{
  const first=turn(orange('同契'),swapDef,def);
  assert.deepEqual(first.players[1].preDots,[{left:2,damage:275}]);
  const second=turn(first,'影杯启寂灯石',def);
  assert.deepEqual(second.players[1].preDots,[{left:1,damage:275},{left:2,damage:275}]);
  const miss=turn(orange('同契'),'灯石寂启影杯',atk);
  assert.equal(miss.players[0].build[0].left,2);
  assert.deepEqual(miss.players[1].preDots,[]);
});
test('暗伏投前双杀：不消耗骰子，不伪造骰面',()=>{
  const s=blank();
  for (const p of s.players) {p.roles[1].hp=0;p.preDots=[{left:1,damage:5000}];}
  const end=move(move(s,0,atk),1,atk,()=>assert.fail('unexpected roll'));
  assert.equal(end.result,-1);
  assert.deepEqual(end.history[0].rows.map(r=>r.dice),[[],[]]);
});
test('配置变动同步星火判定与旧存档投影，不重置剩余次数', t=>{
  const s=orange('星火'), p=s.players[0], card=p.build[0];
  const cond=table.build.橙.find(c=>c.name===card.name).when.frontFaceOrSum;
  const old=cond.min;
  t.after(()=>{cond.min=old;});
  card.text='旧说明'; card.left=1;
  cond.min=7;
  const shown=view(s,0).players[0].build[0];
  assert.match(shown.text,/灯\+石≥7/);
  assert.equal(shown.left,1);
  assert.equal(effects(p,facts('石灯杯影寂启',[2,4,1,6,6,6]),()=>0).boost,0);
  assert.equal(card.left,1);
});
