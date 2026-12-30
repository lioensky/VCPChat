import {mountSix} from './six/panel.js';
const $=q=>document.querySelector(q),api=window.duel;
const call=(command,a={})=>api.profile({...a,command});
const dlg=$('#studio'),body=$('#studioBody'),note=$('#studio-note');
function add(parent,tag,text='',cls=''){
 const n=document.createElement(tag);n.className=cls;n.textContent=text;parent.append(n);return n;
}
function guard(fn){return async()=>{try{note.textContent='';await fn()}catch(e){note.textContent=e.message}}}
function button(parent,label,fn,cls=''){const b=add(parent,'button',label,cls);b.addEventListener('click',guard(fn));return b}
function open(title){body.replaceChildren();$('#studio-title').textContent=title;if(!dlg.open)dlg.showModal()}
$('#close-studio').addEventListener('click',()=>dlg.close());
mountSix({api,dlg,body,note,open,add,button});
$('#solo').onclick=guard(async()=>{
 const s=await api.state(),p=await call('Workshop');open('单人陪练 · 不计天梯分');
 if(s&&s.phase!=='over'&&!s.solo){add(body,'p','请先结束当前对局，不会覆盖其他玩家的桌。');return}
 const config={matchId:s?.id??null,rev:s?.rev??null};
 const row=add(body,'div','','mrow'),hp=add(row,'select'),sky=add(row,'select');
 for(const n of [10000,8000])hp.add(new Option(n+' HP',n));
 sky.add(new Option('随机天气',''));sky.add(new Option('双天气 · T5','dual'));
 for(const [k,v] of Object.entries(p.weather))sky.add(new Option('构筑限定 · '+v,k));
 hp.value=String(s?.maxHp||10000);sky.value=s?.fixed||(s?.dual?'dual':'');
 async function launch(dice,style='custom',preset,resetTour=false){
  const built=!!dice||style!=='custom';
  if(s?.tour&&s.tour.remaining.length&&(style!=='tour'||resetTour)&&!confirm('将清除当前巡回进度，继续吗？'))return;
  if(!built&&sky.value&&sky.value!=='dual')throw Error('经典局请选择随机或双天气');
  if(s&&s.phase!=='over'&&!confirm('放弃当前单人局？'))return;
  await api.solo({...config,command:'Start',mode:built?'friendly':'classic',dice,style,preset,resetTour,hp:hp.value,dual:sky.value==='dual',sky:sky.value==='dual'?'':sky.value,confirm:true});dlg.close();
 }
 button(body,'经典随机 · 立即开局',()=>launch());
 add(body,'p','天梯规则练习 · 我方：'+(p.slots[p.active-1]?.title||'请先在构筑工坊激活卡组'));
 const panel=add(body,'div','','mrow');
 const action=(label,fn,cls='')=>{const b=button(panel,label,fn,cls);b.disabled=!p.active;return b};
 action('⚄ 随机预设',()=>launch(null,'random'),'chosen');
 action('镜像对练',()=>launch(null,'mirror'));
 const preset=add(panel,'select');preset.setAttribute('aria-label','陪练预设');
 for(const name of Object.keys(p.presets))preset.add(new Option(name,name));
 action('挑战指定流派',()=>launch(null,'preset',preset.value));
 const t=s?.solo&&s.tour;
 if(t){const played=[...t.results];if(s.phase==='over')played.push({name:s.players[1].title,win:s.active===0});
  add(body,'p',`巡回 ${played.length}/8 · ${played.filter(x=>x.win).length} 胜 ｜ `+played.map(x=>(x.win?'✓ ':'× ')+x.name).join(' · '));
 }
 if(t?.remaining.length&&s.phase==='over')action('继续巡回',()=>launch(null,'tour'),'chosen');
 action(t?'重新巡回':'八流派巡回',()=>launch(null,'tour',null,true));
 add(body,'small','巡回每场随机抽取未挑战流派，固定己方构筑及设置。进度仅随当前桌保存，换桌会结束巡回。');
 const prior=s?.solo&&s.mode==='friendly'?s.players[1].deck.map(d=>d.kind):null;
 button(body,'定制 JEV 六骰 →',()=>editor(1,{dice:prior||Object.values(p.presets)[0],title:'',description:''},launch),'chosen').disabled=!p.active;
 add(body,'p','对方可套预设、复制槽位、导入或逐颗编辑，不占存档槽。JEV 不可用时自动切换本地策略。');
});
async function editor(slot,copy,launch){
 const p=await call('Workshop');slot??=p.active||1;
 const saved=p.slots[slot-1],draft=copy||saved||{title:'',description:'',dice:[]},map=new Map(p.catalog.map(d=>[d.id,d]));let dice=[...draft.dice];
 open(launch?'定制 JEV · 临时构筑':'构筑工坊 · '+p.rating+' 分');
 const tabs=add(body,'div','','mrow');p.slots.forEach((d,i)=>{const b=button(tabs,`${i+1} ${p.active===i+1?'★ ':''}${d?.title||'空槽'}`,()=>launch?(d&&editor(i+1,d,launch)):editor(i+1),!launch&&slot===i+1?'chosen':'');b.title=d?.description||''});
 const meta=add(body,'div','','mrow');function input(placeholder,maxLength,value){const e=add(meta,'input');Object.assign(e,{placeholder,maxLength,value});e.setAttribute('aria-label',placeholder);return e}
 const title=input('标题',32,draft.title),desc=input('打法描述',120,draft.description);desc.style.flex='1';
 if(launch){meta.remove();tabs.prepend('复制我的槽位：');for(const [i,b] of [...tabs.querySelectorAll('button')].entries())b.disabled=!p.slots[i]}
 const kit=add(body,'div','','mrow'),presets=add(kit,'select');presets.add(new Option('套用预设…',''));for(const name of Object.keys(p.presets))presets.add(new Option(name,name));
 presets.onchange=()=>{if(presets.value){title.value=presets.value;desc.value='';dice=[...p.presets[presets.value]];draw()}};
 const code=add(kit,'input');code.placeholder='分享码：6 个 ID';code.style.flex='1';
 button(kit,'导入',()=>{const ids=code.value.trim().split(/[,，\s]+/);if(ids.length!==6||ids.some(k=>!map.has(k)))throw Error('请填6个有效ID');dice=ids;draw()});
 button(kit,'复制',async()=>{code.value=dice.join(',');code.select();await navigator.clipboard.writeText(code.value);note.textContent='已复制六骰 ID'});
 const tray=add(body,'div','','mrow tray'),actions=add(body,'div','','mrow');
 async function write(cmd,extra={}){await call(cmd,{slot,deckRev:p.rev,...extra});await editor(slot);note.textContent='已更新 · 对局中更改只影响下一局'}
 function save(activate){if((copy||!saved||title.value!==saved.title)&&saved&&!confirm('覆盖 '+saved.title+'？'))return;return write('SaveDeck',{title:title.value,description:desc.value,dice,activate})}
 let saveBtn,useBtn;
 if(launch){saveBtn=useBtn=button(actions,'开始构筑陪练',()=>launch(dice),'chosen');button(actions,'清空六骰',()=>{dice=[];draw()})}else{
 saveBtn=button(actions,'保存',()=>save(false)),useBtn=button(actions,'保存并激活',()=>save(true),'chosen');
 button(actions,'激活已存版本',()=>write('ActivateDeck')).disabled=!saved;
 button(actions,'删除',()=>confirm('删除槽 '+slot+'？')&&write('DeleteDeck',{confirm:true})).disabled=!saved;
 const to=add(actions,'select');[1,2,3].forEach(n=>to.add(new Option('槽 '+n,n)));to.value=String(slot%3+1);button(actions,'复制草稿到',()=>editor(+to.value,{title:title.value,description:desc.value,dice}));
 }
 const filter=add(body,'div','','mrow'),search=add(filter,'input');search.placeholder='检索骰名、效果或 ID';let tier=0;
 for(const [i,n] of ['全部','蓝','紫','橙'].entries())button(filter,n,()=>{tier=i;draw()},'t'+i);
 const grid=add(body,'div','','dicegrid');search.oninput=draw;
 function draw(){tray.replaceChildren();grid.replaceChildren();const counts=[0,0,0,0];for(const id of dice)counts[map.get(id).tier]++;
  add(tray,'small',`橙 ${counts[3]}/1 紫 ${counts[2]}/2 蓝 ${counts[1]}/3`);
  dice.forEach((id,i)=>{const d=map.get(id);button(tray,d.name+' ×',()=>{dice.splice(i,1);draw()},'t'+d.tier).title=d.effect});
  saveBtn.disabled=useBtn.disabled=dice.length!==6||counts.some((v,i)=>v>[0,3,2,1][i])||dice.some(id=>dice.filter(x=>x===id).length>(map.get(id).tier===1?2:1));
  for(const {id,name,effect,tier:t} of p.catalog){if(tier&&tier!==t||!(name+id+effect).includes(search.value.trim().toLowerCase()))continue;
   const count=dice.filter(x=>x===id).length;
   const b=button(grid,name+(count?' ×'+count:''),()=>{dice.push(id);draw()},'t'+t+(count?' chosen':''));add(b,'small',effect);b.title=id;b.disabled=dice.length>=6||counts[t]>=[0,3,2,1][t]||count>=(t===1?2:1);
  }
 }draw();
}
async function board(season){
 const b=await call('Board',{season}),p=await call('Workshop'),names=Object.fromEntries(p.catalog.map(d=>[d.id,d.name]));open('庄园天梯 / S'+b.season);
 const top=add(body,'div','','mrow');const select=add(top,'select');for(let i=b.current;i>0;i--)select.add(new Option('赛季 '+i,i));select.value=String(b.season);select.onchange=guard(()=>board(+select.value));
 add(top,'span','我的积分 '+(b.me?.rating??1500)+' · 最高连胜 '+(b.me?.best||0));
 if(b.current===b.season)button(top,'归档并新开赛季',async()=>{if(!confirm('结束整个庄园本赛季？所有积分将重置为1500，卡组及历史保留。'))return;await call('AdvanceSeason',{season:b.current,confirm:true});await board()});
 const table=add(body,'table');function row(values){const tr=add(table,'tr');for(const value of values)add(tr,'td',value)}row(['排名','选手','积分','胜 / 负','胜率','连胜','常用核心']);
 b.list.forEach((x,i)=>{const core=Object.keys(x.builds).sort((a,b)=>x.builds[b].count-x.builds[a].count)[0];row([i+1,x.name,x.rating,`${x.w} / ${x.l}`,(100*x.w/(x.w+x.l)).toFixed(1)+'%',x.streak,names[core]||'—'])});
 if(!b.list.length)add(body,'p','还没有已结算的排位。友谊赛不计分。');add(body,'h3','我的对局 · 最近在前');
 for(const e of b.history){const item=add(body,'details');add(item,'summary',`${new Date(e.time).toLocaleString()} ${e.winner} 胜 ${e.loser} ${e.win?'+':'−'}${e.delta} T${e.turn}`);for(const ds of e.builds||[])add(item,'p',ds.map(id=>names[id]).join(' / '));add(item,'small',e.id)}
}
$('#workshop').onclick=guard(()=>editor());$('#rankings').onclick=guard(()=>board());
