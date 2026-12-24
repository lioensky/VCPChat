'use strict';
const g=require('../Gamemodules/magic-dice-duel/ladder.cjs'),decks=Object.entries(require('../Gamemodules/magic-dice-duel/presets.json'));
function rng(seed){return n=>Math.floor(((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296)*n)}
function play(pair,sky,seed,first,policy){
 const streams=pair.map((_,i)=>rng(seed+7919*i));let s=g.start(pair.map(([name,dice])=>({name,build:{dice}})),10000,false,()=>0);
 s.sky=sky;s.active=first;s.players.forEach((p,i)=>{p.shield=i===first?0:900;p.lucky=i!==first});
 while(s.phase!=='over'){
  if(s.rev>800)throw Error('过长 '+seed);
  const i=s.active,a={matchId:s.id,rev:s.rev,command:'roll'};
  if(s.phase==='select'){
   const current=g.totals(s).damage,opts=g.choices(s),foe=s.players[1-i];let best=-Infinity;
   for(const v of opts){const left=s.table.length-v.ids.length,stop=g.outcome(s,[...s.pool,{...v,dice:s.table.filter(d=>v.ids.includes(d.id))}]);
    const bank=stop.actual+0.85*(stop.heal+stop.shield),risk=[0.65,0.32,0.23,0.15,0.09,0.04,0.02][left||6];
    const push=(bank+v.chainBonus+(left||6)*policy)*(1-risk)-current*risk*0.25;
    const kill=stop.actual===foe.hp,score=kill?1e6:Math.max(bank,push);
    if(score>best){best=score;a.command=!kill&&push>bank&&s.roll<12?'reroll':'settle';a.dice=v.ids}
   }
  }
  s=g.act(s,i,a,streams[i]);
 }
 return {winner:s.active,turn:s.turn};
}
const policy=Number(process.argv[2]||95),rounds=Number(process.argv[3]||2);if(![45,95,175].includes(policy)||!Number.isInteger(rounds)||rounds<1)throw Error('45/95/175, rounds≥1');
let games=0,initiative=0,turns=0;const wins=decks.map(()=>0);
for(let i=0;i<8;i++)for(let j=i+1;j<8;j++)for(const sky of g.skies)for(let k=0;k<rounds;k++){
 const seed=Math.imul(games+42,2654435761);
 for(const first of [0,1]){const {winner,turn}=play([decks[i],decks[j]],sky,seed,first,policy);wins[winner?j:i]++;games++;turns+=turn;initiative+=Number(winner===first)}
}
console.log({policy,games,initiative,turns:turns/games,wins:Object.fromEntries(decks.map(([n],i)=>[n,wins[i]]))});