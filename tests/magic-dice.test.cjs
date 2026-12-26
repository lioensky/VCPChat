const test=require('node:test'),assert=require('node:assert/strict');
const g=require('../Gamemodules/magic-dice-duel/engine.cjs');
const dice=a=>a.split('').map((n,i)=>({face:+n||1,kind:n==='*'?'wild':'plain',id:'D'+(i+1)}));
test('partitions and weather',()=>{
 for(const [a,b] of Object.entries({'11555':700,'111111':8000,'223344':1000,'123456':1500,'23456':750,'*22334':1000,'*666':1200,'*11111':8000,'123455':550}))assert.equal(g.score(dice(a),'clear').damage,b);
 assert.equal(g.score(dice('223344'),'odd'),null);assert.equal(g.score(dice('11'),'odd'),null);assert.equal(g.score(dice('22'),'pair').damage,100);
});
function step(s,command,ids=[],faces=''){return g.act(s,s.active,{command,matchId:s.id,rev:s.rev,dice:ids},()=>+faces[0]-1+(faces=faces.slice(1),0))}
test('700 → 800 → chain, repeated identity, bust and stale protection',()=>{
 let s=g.start('Kerr',n=>n===100?99:0);s.sky='clear';s=step(s,'Roll',[],'115554');s=step(s,'Reroll',s.table.slice(0,5).map(d=>d.id),'1');assert.equal(g.totals(s).damage,700);
 s=step(s,'Reroll',['D6'],'111111');assert.equal(s.chain,1);assert.equal(g.totals(s).damage,800);
 s=step(s,'Reroll',['D1','D2','D3','D4','D5'],'4');assert.equal(s.log.at(-1).lost,4800);assert.equal(s.active,1);assert.equal(g.totals(s).damage,0);
 assert.throws(()=>g.act(s,1,{matchId:s.id,command:'Roll',rev:0}));
});
test('weight cutoffs',()=>{for(let seat=0;seat<2;seat++){
 const counts=[0,0,0,0];for(let i=0;i<100;i++)counts[g.start('K',n=>n===100?i:0).players[seat].deck[0].tier]++;
 assert.deepEqual(counts,seat?[34,28,22,16]:[40,25,20,15]);
}});
test('100 deterministic duels reach a winner',()=>{
 let seed=28;const rng=n=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/2**32*n)|0;
 for(let i=0;i<100;i++){
  let s=g.start('K',rng);while(s.phase!=='over'&&s.rev<600){const c=g.choices(s).sort((a,b)=>b.damage-a.damage)[0];s=g.act(s,s.active,{command:!c?'Roll':g.totals(s).damage+c.damage<500?'Reroll':'Settle',matchId:s.id,rev:s.rev,dice:c?.ids},rng)}
  assert.equal(s.phase,'over');assert.equal(s.players[1-s.active].hp,0);
 }
});

test('boosts, weather and carry risk',()=>{
 const a=dice('155');a[0].kind='hunt';a[1].kind='spark';a[1].throws=7;
 assert.equal(g.score(a,'storm',{roll:2}).damage,1250);
 assert.equal(g.score(a,'sun').damage,1150);
 assert.equal(g.score(a,'aurora',{table:a}).damage,1650);
 assert.equal(g.score(a,'aurora',{table:dice('1552')}).damage,1050);
 for(const [kind,face,damage] of [['nova',6,600],['fang',1,300],['lone',5,450]]){
  const table=[{id:'D1',kind,face}];assert.equal(g.score(table,'pair',{table}).damage,damage);
 }
});
test('only buff skies; triple and last lone obey constrained rolls',()=>{
 const skies=new Set();for(let i=0;i<4;i++)skies.add(g.start('K',n=>i%n).sky);
 assert.deepEqual(skies,new Set(['pair','sun','storm','aurora']));
 let s=g.start('K',n=>n===100?99:0);s.players[0].deck[0].kind='triple';s.players[0].deck[5].kind='lone';
 s=step(s,'Roll',[],'311114');assert.equal(s.table[0].face,5);
 s=step(s,'Reroll',s.table.slice(0,5).map(d=>d.id),'2');assert.equal(s.table[0].face,5);
 const choice=g.choices(s)[0];assert.equal(choice.damage,450);
 const before=g.totals(s).damage;s=step(s,'Settle',['D6']);assert.equal(s.log.at(-1).damage,before+450);
});

test('healing respects match cap including legacy saves',()=>{
 for(const cap of [8000,10000,undefined]){
  const s=g.start('K',n=>n===100?99:0,cap);if(!cap)delete s.maxHp;
  s.players[0].hp-=10;s.players[0].deck[0].kind='heal';
  const end=step(step(s,'Roll',[],'111111'),'Settle',['D1']);
  assert.equal(end.players[0].hp,cap??10000);assert.equal(end.log.at(-1).heal,10);
 }
});
test('legacy engine humanName defaults to 玩家 and sanitizes dynamic userName',()=>{
 assert.equal(g.start('Kerr').players[0].name,'玩家');
 assert.equal(g.start('Kerr',undefined,10000,'  测试玩家  ').players[0].name,'测试玩家');
 assert.equal(g.start('Kerr',undefined,10000,' \u200B\n\t ').players[0].name,'玩家');
});