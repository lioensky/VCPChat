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
