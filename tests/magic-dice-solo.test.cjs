const test=require('node:test'),assert=require('node:assert/strict');
const solo=require('../Gamemodules/magic-dice-duel/solo.cjs');
function table(){
 const s=solo.start(null,null,{matchId:null,rev:null,mode:'classic'});
 Object.assign(s,{active:1,phase:'select',roll:1,sky:'pair'});
 s.players[0].shield=0;
 s.players[1].deck=['wild','twins','hunt','iron','heal','echo'].map((kind,i)=>({kind,id:'D'+(i+1),tier:i===0?3:i<3?2:1}));
 s.table=s.players[1].deck.map(d=>({...d,face:1,raw:1,throws:1}));return s;
}
const run=(s,decide)=>solo.step(s,{matchId:s.id,rev:s.rev},{decide});
test('63 legal keeps, one joint choice, one undominated settlement',async()=>{
 for(const choice of ['a0','a63','unknown']){
  let calls=0,q,opts;
  const next=await run(table(),async(_,questions,options)=>{calls++;q=questions;opts=options;return {answers:{action:{choice}}}});
  assert.equal(calls,1);assert.equal(opts.maxRetries,0);assert.deepEqual(Object.keys(q),['action']);
  const labels=Object.values(q.action.criteria);assert.equal(labels.length,64);assert.match(labels[0],/^结算/);assert.match(labels[63],/连击/);
  assert.equal(next.botSource,choice==='unknown'?'本地策略':'JEV');assert.equal(next.log[1].type,choice==='a63'?'连击':'结算');
 }
});
test('forced roll and guaranteed win skip JEV',async()=>{
 let calls=0;const ask=()=>{calls++};const s=table();await run({...s,phase:'ready',table:[]},ask);s.players[0].hp=1;assert.equal((await run(s,ask)).phase,'over');assert.equal(calls,0);
});

test('solo presets, mirror and eight unique tour opponents survive JSON reload',()=>{
 const presets=require('../Gamemodules/magic-dice-duel/presets.json'),names=Object.keys(presets);
 const db={snapshot:()=>({title:'test',slot:1,dice:presets[names[0]]})};
 const start=(style,prev,extra={})=>solo.start(db,prev,{matchId:prev?.id??null,rev:prev?.rev??null,mode:'friendly',style,...extra});
 const rand=start('random');assert.ok(names.includes(rand.players[1].title));assert.equal(rand.fixed,null);assert.ok(require('../Gamemodules/magic-dice-duel/ladder.cjs').skies.includes(rand.sky));
 const mirror=start('mirror');assert.deepEqual(mirror.players[0].deck,mirror.players[1].deck);
 assert.throws(()=>start('preset',null,{preset:'bad'}),/未知预设/);
 for(const preset of names)assert.deepEqual(start('preset',null,{preset}).players[1].deck.map(d=>d.kind),presets[preset]);
 let s;const seen=new Set();for(let i=0;i<8;i++){
  s=start('tour',s,{sky:'frost'});assert.equal(s.sky,'frost');assert.equal(s.rated,false);assert.equal(s.tour.results.length,i);seen.add(s.players[1].title);
  s=JSON.parse(JSON.stringify({...s,phase:'over',active:i%2}));if(i<7)assert.throws(()=>start('tour',s,{sky:'sun'}),/巡回/);
 }assert.equal(seen.size,8);assert.equal(s.tour.remaining.length,0);assert.equal(s.tour.results.filter(x=>x.win).length,4);
 assert.equal(solo.start(null,null,{matchId:null,rev:null,mode:'classic'}).players[0].name,'玩家');
 assert.equal(solo.start(null,null,{matchId:null,rev:null,mode:'classic'},'  测试玩家  ').players[0].name,'测试玩家');
});