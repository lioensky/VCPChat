const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root='../Gamemodules/magic-dice-duel/',g=require(root+'ladder.cjs'),m=require(root+'matches.cjs'),c=require(root+'catalog.cjs'),profiles=require(root+'profiles.cjs');
const key='agent:Kerr',other='agent:Other',dice=Object.values(require(root+'presets.json'))[0];
function fresh(t){const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mdd-ranked-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return profiles.createStore(path.join(dir,'db.json'))}
const send=(db,s,k,command)=>m.move(db,s,k,{command,rev:s.rev,matchId:s.id,confirm:true});
test('classic uses shared engine and dual sky without slots',()=>{
 const s=m.create(null,key,{dual:true,hp:8000});a.equal(m.rules(s),g);a.equal(s.rated,false);a.equal(s.players[1-s.active].shield,720);a.notEqual(s.sky,s.nextSky);a.equal(g.skies.length,12);a.equal(c.catalog.length,36);
 for(const p of s.players)c.validateDeck(p.deck.map(d=>d.kind));
 const seen=new Set();for(let i=0;i<14;i++)for(const d of c.validateDeck(c.deal(n=>i%n).dice))seen.add(d);a.equal(seen.size,36);
 const before=s.nextSky;let v=s;while(v.turn<5){const choice=g.choices(v)[0];v=g.act(v,v.active,{command:choice?'Settle':'Roll',dice:choice?.ids,matchId:v.id,rev:v.rev},()=>0)}a.equal(v.sky,before);
});
test('profile edit, alias, duplicate guard and immutable match snapshot',t=>{
 const db=fresh(t);for(const k of [key,other])db.execute(k,{command:'SaveDeck',slot:3,title:'Nova',dice});
 const s=m.create(db,key,{mode:'friendly',opponent:'Other'});a.equal(m.rules(s),g);a.equal(s.rated,false);
 db.execute(key,{command:'SaveDeck',slot:3,description:'修订',deckRev:1});a.throws(()=>db.execute(key,{command:'ActivateDeck',slot:3,deckRev:1}));
 db.execute(key,{command:'DeleteDeck',slot:3,confirm:true});a.throws(()=>db.snapshot(key));a.deepEqual(db.snapshot(other).dice,dice);a.equal(s.players[1].deck[0].kind,'nova');
 a.throws(()=>c.validateDeck('新星,锚点,三叶,锐利,锐利,锐利'));a.throws(()=>c.validateDeck('新星,锚点,锚点,锐利,锐利,狼牙'));
});
test('invite concealment, acceptance, force guard, idempotent Elo and archive',t=>{
 const db=fresh(t);for(const k of [key,other])db.execute(k,{command:'SaveDeck',slot:1,title:'A',dice});
 let s=m.create(db,key,{mode:'ladder',opponent:'Other'});a.ok(m.view(s).players.every(p=>!p.deck.length));a.throws(()=>send(db,s,key,'Accept'));s=send(db,s,other,'Accept');a.throws(()=>m.create(db,key,{force:true},s));a.throws(()=>send(db,s,'human:local','Roll'));
 s=send(db,s,key,'Resign');m.settle(db,s);m.settle(db,s);a.equal(db.board(key).me.rating,1484);a.equal(db.board(other).me.rating,1516);db.advance(1);m.settle(db,s);a.equal(db.board(key).list.length,0);a.equal(db.board(key,1).history.length,1);a.equal(db.snapshot(key).slot,1);
});
test('optimal partition, additive multipliers, frost cap and shield counter',()=>{
 const s=m.create(null,key,{});s.roll=1;s.players[1-s.active].shield=0;
 function score(kinds,faces,sky){s.table=kinds.split(' ').map((kind,i)=>({kind,face:+faces[i],id:'D'+i}));return g.score(s.table,sky,s)}
 a.equal(score('plain odyssey plain plain plain','12345','storm').damage,950);
 a.equal(score('sovereign amplify heavy','666','mirror_mist').damage,1450);
 s.sky='frost';s.players[s.active].deck=[{kind:'ember_guard'}];s.pool=[{shield:550,damage:1000,heal:0,dice:[{kind:'aegis'}]}];a.equal(g.outcome(s).counter,210);a.equal(g.outcome(s,s.pool,true).damage,600);
});
test('last die phoenix takes precedence over frost; lone never misses',()=>{
 const s=m.create(null,key,{});s.sky='frost';s.phase='select';s.roll=1;s.table=[{id:'D1',kind:'sharp',face:1},{id:'D2',kind:'phoenix',face:3}];const v=g.act(s,s.active,{command:'Reroll',dice:'D1',matchId:s.id,rev:0},()=>2);a.equal(v.log.at(-1).damage,710);a.equal(v.turn,2);a.equal(s.table[1].face,3);
 for(let i=0;i<6;i++)a.ok([1,5].includes(g.rollDice(s,[{kind:'lone',id:'D1'}],n=>i%n)[0].face));
});

test('Kronos maps all six faces from first roll and caps bonus at 600',()=>{
 const d={id:'D1',kind:'kronos',tier:3};
 for(const roll of [1,2,5,6])for(let raw=1;raw<=6;raw++){
  const s={roll:roll-1,last:{},throws:{},pool:[],active:0,players:[{hp:8000},{hp:8000}],maxHp:8000};
  s.table=g.rollDice(s,[d],()=>raw-1);
  const x=s.table[0];a.equal(x.raw,raw);a.equal(x.face,[1,3,4,5,5,6][raw-1]);
  if(raw===4)a.equal(g.score(s.table,'mirror_mist',s).damage,50+Math.min(600,120*roll));
 }
});
test('humanName dynamic rendering and human:local archive compatibility',t=>{
 const db=fresh(t);for(const k of [profiles.humanKey,key])db.execute(k,{command:'SaveDeck',slot:1,title:'A',dice});
 a.equal(m.create(null,key,{}).players[0].name,'玩家');
 let s=m.create(db,key,{mode:'ladder'},null,'  测试玩家  ');a.equal(s.players[0].name,'测试玩家');
 s=send(db,s,profiles.humanKey,'Accept');s=send(db,s,key,'Resign');m.settle(db,s);
 const b1=db.board(profiles.humanKey,undefined,'测试玩家');
 a.equal(b1.me.name,'测试玩家（本地）');a.equal(b1.history[0].winner,'测试玩家（本地）');
 const b2=db.board(profiles.humanKey,undefined,'新昵称');
 a.equal(b2.me.name,'新昵称（本地）');a.equal(b2.me.rating,1516);a.equal(b2.history[0].winner,'新昵称（本地）');
 a.equal(db.board(profiles.humanKey,undefined,'\u200B  ').me.name,'玩家（本地）');
});