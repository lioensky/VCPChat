import {climate,spell} from './arena.js';
const speed=()=>Number(document.querySelector('#speed').value);
const titleOverlay = navigator.windowControlsOverlay;
if (titleOverlay) {
 const syncTitle = () => document.documentElement.classList.toggle('overlay', titleOverlay.getTitlebarAreaRect().height > 0);
 titleOverlay.addEventListener('geometrychange', syncTitle);
 syncTitle();
}
import {loadArt,createRack,themes} from './art.js';
import * as T from '../../vendor/three.module.js';
import {DiceSoundscape} from '../../Dicemodules/dice-soundscape.js';
const $=q=>document.querySelector(q),api=window.duel;
function el(parent,tag,text,cls=''){const n=document.createElement(tag);n.textContent=text;n.className=cls;parent.append(n);return n}
class TableSound extends DiceSoundscape{
 loadBuffer(url){return super.loadBuffer(new URL('../../Dicemodules'+url,import.meta.url).href)}
}
const sound=new TableSound(),selected=new Set();
let state,busy=false,queue=Promise.resolve(),warning='';
const scene=new T.Scene(),cam=new T.OrthographicCamera(-9,9,5.1,-5.1,.1,60),field=$('#field');
cam.position.set(0,24,.001);cam.lookAt(0,0,0);
const light=new T.DirectionalLight(0xffecd2,2.5);light.position.set(4,10,5);scene.add(light,new T.HemisphereLight(0xfffafa,0x536975,1.65));
let renderer;
function render(){renderer?.render(scene,cam)}
try{
 renderer=new T.WebGLRenderer({antialias:true,alpha:true});field.append(renderer.domElement);
 new ResizeObserver(()=>{const {clientWidth:w,clientHeight:h}=field;if(!w||!h)return;const a=w/h;
 cam.right=Math.max(9,5.1*a);cam.left=-cam.right;cam.top=cam.right/a;cam.bottom=-cam.top;cam.updateProjectionMatrix();renderer.setPixelRatio(Math.min(2,devicePixelRatio));renderer.setSize(w,h,false);render()}).observe(field);
}catch{warning='WebGL 不可用，使用下方骰面'}
const palette=['#eee2c7','#367dac','#854cbe','#ce8d27'];
function face(n,t){
 const c=document.createElement('canvas');c.width=c.height=128;const g=c.getContext('2d');g.fillStyle=palette[t];g.fillRect(0,0,128,128);g.strokeStyle='#ffffff55';g.lineWidth=3;g.strokeRect(4,4,120,120);
 g.fillStyle=t?'#fff8da':'#291a13';for(const i of [[4],[0,8],[0,4,8],[0,2,6,8],[0,2,4,6,8],[0,2,3,5,6,8]][n-1]){g.beginPath();g.arc(27+i%3*37,27+Math.floor(i/3)*37,11,0,Math.PI*2);g.fill()}
 const map=new T.CanvasTexture(c);map.colorSpace=T.SRGBColorSpace;return new T.MeshStandardMaterial({map,roughness:.56,metalness:t*.12});
}
const mats=palette.map((_,i)=>[3,4,1,6,2,5].map(n=>face(n,i))),geo=new T.BoxGeometry();
const meshes=Array.from({length:6},()=>{const m=new T.Mesh(geo,mats[0]);m.visible=false;scene.add(m);const outline=new T.LineSegments(new T.EdgesGeometry(geo),new T.LineBasicMaterial({color:0x87ff98}));outline.scale.setScalar(1.07);outline.visible=false;m.add(outline);return m});
let art,rack;
if(renderer){
 try{rack=createRack($('#pool'))}catch(e){console.warn('rack',e)}
 try{art=await loadArt();field.dataset.themes=themes.join(' ')}catch(e){console.warn('D6 textures',e)}
}
function dress(m,d){m.geometry=art?.geometry||geo;m.material=art?.materials[d.tier]||mats[d.tier];m.name=d.id}
function showPool(pool,chain){
 const node=$('#pool');node.textContent=`攻击池 · ${chain} 连击 · ${pool.reduce((n,b)=>n+b.dice.length,0)} 枚`;
 if(rack)rack(pool,(m,d)=>{dress(m,d);orient(m,d.face)});
 else for(const b of pool)el(node,'span',b.dice.map(d=>d.face).join(' ') ).title='+'+b.damage;
}
const pause=ms=>new Promise(r=>setTimeout(r,ms/(speed()||1000)));
async function cue(text,color){
 const n=el(field,'div',text,'cue');n.style.color=color;
 try{await pause(570)}finally{n.remove()}
}
function weather(s){document.body.dataset.sky=s.sky;climate(s.sky);$('#sky').textContent=s.weather}
async function prism(dice){
 const changed=[];
 dice.forEach((d,i)=>{if(d.magic){const m=meshes[i],from=m.quaternion.clone();orient(m,d.face);changed.push({m,from,to:m.quaternion.clone()});m.quaternion.copy(from)}});
 if(!changed.length)return;
 await pause(180);
 const start=performance.now();
 await Promise.all([cue('魔法改点 · '+dice.filter(d=>d.magic).map(d=>`${d.id} ${d.raw} → ${d.face}`).join(' / '),'#dabaff'),new Promise(resolve=>{
  function tick(){const t=Math.min(1,(performance.now()-start)*(speed()||1000)/420);
   for(const {m,from,to} of changed)m.quaternion.slerpQuaternions(from,to,t*t*(3-2*t));
   render();if(t<1)requestAnimationFrame(tick);else resolve()}
  tick();
 })]);
}
function setup(dice){meshes.forEach((m,i)=>{const d=dice[i];m.visible=!!d;m.children[0].visible=false;if(!d)return;dress(m,d);m.position.set((i-(dice.length-1)/2)*1.6,1,0);orient(m,d.face)});render()}
function orient(m,n){m.quaternion.setFromUnitVectors(new T.Vector3(...[null,[0,1,0],[0,0,1],[1,0,0],[-1,0,0],[0,0,-1],[0,-1,0]][n]),new T.Vector3(0,1,0))}
async function play(s,index,stake){
 const dice=s.log[index].dice;if(!speed()||!renderer){setup(dice);return}
 const solo=dice.length===1&&speed()===1&&!matchMedia('(prefers-reduced-motion: reduce)').matches;
 let banner;
 try{
  const paths=await api.motion({id:s.id,index});setup([]);
  if(solo){
   field.classList.add('last-stand');
   banner=el(field,'div','孤注一掷 · 攻击池 '+stake,'stake');
   await pause(280);
  }
  sound.start({theme:themes[Math.max(...dice.map(d=>d.tier))],diceCount:dice.length});
  const start=performance.now(),end=Math.max(...paths.map((p,i)=>p.length+i*7)),finished=new Set();
  await new Promise(resolve=>{function tick(){const elapsed=(performance.now()-start)*.09*(speed()||1000);
   const slow=Math.min(end*.42,36),lead=end-slow;
   const step=Math.floor(solo&&elapsed>lead?lead+(elapsed-lead)*.38:elapsed);
   if(solo&&elapsed>lead){const t=Math.min(1,(elapsed-lead)*.38/Math.max(1,slow));
    const x=meshes[0].position.clone().project(cam);
    renderer.domElement.style.transformOrigin=((x.x+1)*50)+'% '+((1-x.y)*50)+'%';
    renderer.domElement.style.transform='scale('+(1+.55*Math.sin(t*Math.PI))+')';
   }
   paths.forEach((p,i)=>{const j=step-7*i;if(j<0)return;
    const m=meshes[i],d=dice[i],pose=p[Math.min(j,p.length-1)];m.visible=true;dress(m,d);m.position.fromArray(pose);m.quaternion.fromArray(pose,3);
    if(j>=p.length&&!finished.has(i)){finished.add(i);sound.onDieComplete()}
   });render();if(step<end)requestAnimationFrame(tick);else resolve()}
   tick();
  });
  sound.complete();
  await prism(dice);
  if(banner){banner.textContent=dice[0].rescue?'不死鸟 · 绝境重生':s.log[index+1]?.type==='空投'?'空投 · '+dice[0].face+' 点':'命中 · '+dice[0].face+' 点';banner.style.color=s.log[index+1]?.type==='空投'?'#ff896c':'#87ffe0';await pause(360)}
 }catch(e){console.warn(e);warning='物理预演不可用，已显示权威骰面';setup(dice)}
 finally{if(solo){banner?.remove();field.classList.remove('last-stand');renderer.domElement.style.transform='';renderer.domElement.style.transformOrigin=''}}
}

function toggle(id){if(busy||state?.spectator||state?.active!==0||!state.table.some(d=>d.id===id))return;selected.has(id)?selected.delete(id):selected.add(id);controls()}
field.addEventListener('click',ev=>{if(!renderer)return;const r=renderer.domElement.getBoundingClientRect(),ray=new T.Raycaster();ray.setFromCamera(new T.Vector2((ev.clientX-r.left)/r.width*2-1,1-(ev.clientY-r.top)/r.height*2),cam);const hit=ray.intersectObjects(meshes.filter(m=>m.visible),false)[0];if(hit)toggle(hit.object.name)});
function controls(){
 const s=state;if(!s)return;
 const invite=s.phase==='invite';
 $('#restart').hidden=s.solo||s.spectator||s.rated||s.cancelled;
 $('#confirmRestart').disabled=busy||s.spectator||s.rated;
 $('#respond').hidden=!invite||s.spectator;$('#respond').disabled=busy;
 $('#leave').hidden=s.spectator||s.phase==='over';$('#leave').disabled=busy;$('#leave').textContent=invite?'拒绝':'认输';
 $('#mode-tag').textContent=(s.solo?(s.tour?'巡回 '+(s.tour.results.length+1)+'/8 · ':'单人 · ')+(s.botSource||'JEV')+' · ':s.spectator?'观战 · ':'')+(s.cancelled?'已取消':s.rated?'天梯排位':s.mode==='classic'?'经典随机':s.mode?'构筑友谊':'经典旧档')+(s.dual?' · 双天气':'');
 $('#copy').disabled=busy||!s.handoff;
 const own=!busy&&!invite&&!s.spectator&&s.active===0&&s.phase!=='over',v=s.choices.find(c=>c.ids.length===selected.size&&c.ids.every(id=>selected.has(id)));
 const hand=$('#hand');hand.replaceChildren();for(const d of s.table){const b=el(hand,'button','','t'+d.tier+(selected.has(d.id)?' selected':''));el(b,'span',d.id+' ');el(b,'strong',String(d.face));b.setAttribute('aria-label',`${d.id}，${d.face}点`);b.setAttribute('aria-pressed',String(selected.has(d.id)));b.title=s.defs[d.kind];b.disabled=!own;b.onclick=()=>toggle(d.id)}
 meshes.forEach(m=>m.children[0].visible=selected.has(m.name));render();
 $('#roll').textContent=s.phase==='ready'?'首投':v&&v.ids.length===s.table.length?'连击':'重投';$('#roll').disabled=!own||s.phase!=='ready'&&!v;$('#settle').disabled=!own||!v;
 $('output').textContent=s.phase==='over'?s.players[s.active].name+' 获胜':`攻击 ${s.total.damage} + ${v?.damage||0}  ·  治疗 ${s.total.heal+(v?.heal||0)}`;
 const p=v?.preview;
 $('#forecast').textContent=p?v.groups.map(g=>g.label+' '+g.base+(g.rate?' +'+g.rate+'%':'')).join(' / ')+' · 批次 '+v.pct+'% · 附伤 '+v.bonus+(v.chainBonus?' · 连击另加 '+v.chainBonus:''):'';
 if(p)$('output').textContent='结算实伤 '+p.actual+' · 挡 '+p.blocked+' · 治疗 '+p.heal+' · 盾 '+p.shield;
 else if(s.mode&&s.phase==='select')$('output').textContent+=' · 待盾 '+s.total.shield;
 if(invite||s.cancelled){$('output').textContent=s.cancelled?'邀请已取消':'等待 '+s.players[0].name+' 应战';$('#msg').textContent='排位 · '+s.maxHp+' HP · 应战后公开天气和构筑';return}
 $('#msg').textContent=busy?'投掷中…':warning||(s.phase==='over'?'对局终了':s.spectator?'观战 · '+s.players[s.active].name+' 行动中':s.active?s.solo?'陪练决策中…':'等待 Agent 行动':s.phase==='ready'?'轮到你了':v?'可结算或继续冒险':!selected.size?'点击骰子选择保留':s.sky==='odd'&&selected.size%2===0?`单数诅咒：已选 ${selected.size} 颗，只能保留 1、3、5 颗`:'选中的骰子无法全部计分，请调整选择');
}
function inspectDice(s){
 const panel=$('#inspect');panel.replaceChildren();
 for(const p of s.players){
  const list=el(panel,'div','');el(list,'b',p.name+' · 魔法骰效果');
  for(const d of p.deck.filter(d=>d.tier))el(list,'div',`${d.id} ${['普通','稀有','史诗','传奇'][d.tier]} · ${s.defs[d.kind]}`,'t'+d.tier);
  if(!p.deck.some(d=>d.tier))el(list,'small','普通骰组，无被动效果');
 }
}
$('#copy').onclick=async()=>{
 const s=state;if(!s?.handoff||busy)return;
 const box=$('#manual');
 try{
  await navigator.clipboard.writeText(s.handoff);
  if(state===s)$('#copy').textContent='已复制 · rev '+s.rev;
 }catch{
  if(state!==s)return;
  box.hidden=false;box.value=s.handoff;box.focus();box.select();$('#copy').textContent='请按 Ctrl+C 复制';
 }
};
function draw(s){
 $('#restart').open=false;$('#hp').value=String(s.maxHp);
 inspectDice(s);$('#manual').hidden=true;$('#copy').textContent='复制我的上一回合';
 weather(s);$('#turn').textContent=`T${s.turn} · ${s.players[s.active].name}`;
 $('#players').replaceChildren();s.players.forEach((p,i)=>{const a=el($('#players'),'article','',s.active===i?'active':'');el(a,'b',`${p.name} · ${s.phase==='invite'||s.cancelled?'':p.lucky?s.mode?'后手':'后手 Lucky':'先手'}${s.mode?' ◇'+(p.shield||0):''}  ♥ ${p.hp} / ${s.maxHp}`);if(p.title)el(a,'small',' · '+p.title);const bar=el(a,'progress','');bar.max=s.maxHp;bar.value=p.hp;const deck=el(a,'div','','deck');for(const d of p.deck){const b=el(deck,'button',d.id+' '+s.defs[d.kind].split(' ')[0],'t'+d.tier);b.title=s.defs[d.kind];b.onclick=()=>{$('#effects').open=true;$('#inspect').scrollIntoView({block:'nearest'})}}});
 showPool(s.pool,s.chain);
 const log=$('aside');log.textContent='战报 · 最新在前';for(const e of s.log.slice(-70).reverse())el(log,'div',`T${e.turn} ${s.players[e.seat].name} · ${e.type}\n`+(e.dice?.map(d=>d.id+':'+(d.magic?d.raw+'→':'')+d.face).join(' ')||'')+(e.damage?' +'+e.damage:'')+(e.heal?' 回复'+e.heal:'')+(e.actual!=null?' 实伤'+e.actual+' 抵挡'+e.blocked+' 盾'+e.shield:'')+(e.type==='空投'?'损失 '+e.lost:''));
 controls();
}
function receive(next,restored=false){queue=queue.then(async()=>{
 if(!next||state?.id===next.id&&state.rev>=next.rev)return;
 const from=state?.id===next.id?state.log.length:0;busy=true;selected.clear();controls();
  if(!from||restored)weather(next);
  if(!restored){
   const pool=from?[...state.pool]:[];
   for(let i=from;i<next.log.length;i++){
    const e=next.log[i];if(e.sky)climate(e.sky);if(speed())spell(e,speed());
    if(e.type==='保留'){
     pool.push(e);showPool(pool,e.chain);
     for(const m of meshes)if(e.dice.some(d=>m.name===d.id))m.visible=false;
     render();$('output').textContent=`攻击 ${pool.reduce((v,b)=>v+b.damage,0)}`;
    }else if(e.type==='投掷')await play(next,i,pool.reduce((a,b)=>a+b.damage,0));
    else if(e.type==='连击')await cue('六骰连击 × '+e.chain,'#ffdf91');
    else if(e.type==='空投'||e.type==='结算'){
     await cue(e.type==='空投'?`空投 · 损失 ${e.lost}`:`攻击 −${e.actual??e.damage}`,'#ffac95');
     pool.length=0;showPool(pool,0);
    }
   }
  }
 if(restored||next.phase!=='select')setup(next.table);
 state=next;busy=false;draw(next);
 if(next.solo&&next.active===1&&next.phase!=='over')setTimeout(()=>{
  if(state!==next)return;
  api.solo({command:'Step',matchId:next.id,rev:next.rev}).catch(e=>{if(state===next)$('#msg').textContent=e.message});
 },speed()===1?350:40);
 }).catch(e=>{busy=false;$('#msg').textContent=e.message});return queue}
async function submit(command){if(busy)return;busy=true;controls();try{await receive(await api.act({command,hp:$('#hp').value,confirm:command==='Resign',rev:state.rev,matchId:state.id,dice:[...selected]}))}catch(e){busy=false;controls();$('#msg').textContent=e.message;receive(await api.state(),true)}}
$('#respond').onclick=()=>submit('Accept');
$('#leave').onclick=()=>{if(state.phase==='invite')submit('Cancel');else if(confirm('确定认输？排位会扣分。'))submit('Resign')};
$('#confirmRestart').onclick=()=>submit('Restart');
$('#roll').onclick=()=>submit(state.phase==='ready'?'Roll':'Reroll');$('#settle').onclick=()=>submit('Settle');
api.listen(s=>receive(s));api.state().then(s=>receive(s,true));