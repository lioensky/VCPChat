'use strict';
const {catalog}=require('./catalog.cjs');
const names=Object.fromEntries(catalog.map(d=>[d.id,d.name]));
const has=(ds,k)=>ds.some(d=>d.kind===k);
function group(ds,sky){
 const n=ds.length,a=ds.filter(d=>d.kind!=='wild'||d.face!==1).map(d=>d.face),u=new Set(a),f=a[0]||1;
 let base=0,rate=0,extra=0,label='单点';const fx=[];
 if(u.size<=1){
  if(n===1)base=f===1?100:f===5?50:f===6&&has(ds,'nova')?600:0;
  if(n===2){base=has(ds,'twins')?250:sky==='pair'?100:0;label='对子'}
  if(n>=3){label=n+'同';base=(f===1?1000:f*100)*2**(n-3);
   if(sky==='mirror_mist')rate+=40;
   if(sky==='chaos'&&f>=2&&f<=4)rate+=80;
   if(has(ds,'sovereign')){rate+=50;fx.push('sovereign')}
   if(has(ds,'triple'))extra+=240;
  }
 }
 if(n>=4&&u.size===a.length&&Math.max(...a)-Math.min(...a)<n){
  const od=has(ds,'odyssey');label=n+'连顺';base=n===6?1500:n===5?(u.has(1)?500:750):od?550:0;
  if(od){fx.push('odyssey');if(n>=5)extra+=450}
  if(sky==='tide')rate+=50;
 }
 if(n===6&&u.size===3&&a.every(x=>a.filter(y=>y===x).length<=2)){base=1000;label='三对';if(sky==='tide')rate+=50}
 if(!base)return null;
 if(n>=3&&ds.some(d=>d.kind==='gambler'&&d.face===6))extra+=300;
 if(a.length<n&&n>1)fx.push('wild');if(n===1&&f===6)fx.push('nova');
 return {base,extra,rate,fx,label,ids:ds.map(d=>d.id)};
}
function score(ds,sky,s,cache=new Map()){
 if(!ds.length)return null;
 const n=ds.length,left=s.table.length-n,faces=ds.map(d=>d.face),me=s.players[s.active],enemy=s.players[1-s.active];
 const low=enemy.hp*2<=s.maxHp,fx=[];
 let pct=({sun:50,storm:s.roll>=2?100:0,eclipse:n<3?50:n>3?25:0,gale:s.roll===1?40:s.roll>=3?-20:0,bloodmoon:20})[sky]||0;
 let flat=sky==='aurora'&&!left?600:sky==='gravity'&&faces.some(f=>f>=5)?180:0,heal=0,shield=0;
 for(const d of ds){const hit=[1,5].includes(d.face);switch(d.kind){
 case 'sharp':if(hit)flat+=130;break;
 case 'change':if(d.throws>1)flat+=150;break;
 case 'heal':heal+=140;break;
 case 'fang':if(n===1)flat+=230;break;
 case 'spark':flat+=Math.min(400,100*((d.throws||1)-1));break;
 case 'iron':if(!s.pool.some(b=>b.dice.some(x=>x.id===d.id)))shield+=150;break;
 case 'nimble':if(hit)flat+=100;break;
 case 'heavy':if(d.face>=4)flat+=160;break;
 case 'echo':if(new Set(faces).size<n)flat+=160;break;
 case 'step':if(faces.some(f=>faces.includes(f+1)))flat+=210;break;
 case 'greedy':if(s.chain)flat+=380;break;
 case 'breeze':if(left>=2)flat+=170;break;
 case 'cycle':if(hit&&d.throws>1)flat+=250;break;
 case 'vampire':flat+=80;break;
 case 'cascade':if(s.chain)flat+=180;break;
 case 'gambler':if(d.face===1)flat+=240;break;
 case 'anchor':if(s.roll===1)flat+=40;break;
 case 'amplify':pct+=25;break;
 case 'counter':if(me.hp<enemy.hp)flat+=320;else shield+=200;break;
 case 'lone':if(s.table.length<=2){flat+=s.table.length===1?680:240;fx.push(d.kind)}break;
 case 'kronos':flat+=Math.min(600,s.roll*120);fx.push(d.kind);break;
 case 'reaper':if(low)pct+=45;else flat+=200;fx.push(d.kind);break;
 case 'aegis':shield+=150;heal+=90;fx.push(d.kind);break;
 case 'phoenix':if(d.rescue){flat+=380;fx.push(d.kind)}break;
 }}
 const lucky=ds.filter(d=>d.kind==='lucky7').length,hunt=n>=3&&has(ds,'hunt'),chainBonus=!left&&has(ds,'cascade')?650:0;
 let best=null;const groups=[];
 function split(list,base,scaled,extra){
  if(!list.length){const bonus=flat+extra+(base>=500?170*lucky:0)+(hunt&&base>=300?240:0),damage=Math.round((scaled+base*pct)/100)+bonus;
   if(!best||damage>best.damage)best={base,damage,heal,shield,pct,bonus,chainBonus,groups:[...groups],fx:fx.concat(groups.flatMap(g=>g.fx))};return}
  for(let m=1;m<1<<list.length;m+=2){const part=[],rest=[];list.forEach((d,i)=>(m>>i&1?part:rest).push(d));
   const key=part.map(d=>d.id).join(',');if(!cache.has(key))cache.set(key,group(part,sky));const g=cache.get(key);if(!g)continue;
   groups.push(g);split(rest,base+g.base,scaled+g.base*(100+g.rate),extra+g.extra);groups.pop();
  }
 }
 split(ds,0,0,0);return best;
}
function choices(s,first=false){const out=[],cache=new Map();if(s.phase!=='select')return out;
 for(let m=1;m<1<<s.table.length;m++){const ds=s.table.filter((_,i)=>m>>i&1),v=score(ds,s.sky,s,cache);if(v){out.push({...v,ids:ds.map(d=>d.id)});if(first)break}}
 return out;
}
module.exports={score,choices,has,names};