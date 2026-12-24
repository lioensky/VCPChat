const g=require('../../Gamemodules/magic-dice-duel/engine.cjs');
let seed=28;
const rng=n=>Math.floor((seed=Math.imul(1664525,seed)+1013904223>>>0)/2**32*n);
const rounds=[],bySky={};let steps=0,first=0;
for(let i=0;i<300;i++){
 let s=g.start('K',rng);const starter=s.active;
 while(s.phase!=='over'&&s.rev<500){
  const c=g.choices(s).sort((a,b)=>b.damage-a.damage)[0];
  const command=!c?'Roll':g.totals(s).damage+c.damage>=Math.min(500,s.players[1-s.active].hp)?'Settle':'Reroll';
  s=g.act(s,s.active,{command,matchId:s.id,rev:s.rev,dice:c?.ids},rng);
 }
 if(s.phase!=='over')throw Error('timeout');
 rounds.push(s.turn);(bySky[s.sky]??=[]).push(s.turn);steps+=s.rev;first+=+(starter===s.active);
}
for(const [name,a] of Object.entries({all:rounds,...bySky})){
 a.sort((a,b)=>a-b);console.log(name,a.length,'median',a[Math.floor(a.length/2)],'p90',a[Math.floor(a.length*.9)]);
}
console.log('mean actions',steps/rounds.length,'starter wins',first);