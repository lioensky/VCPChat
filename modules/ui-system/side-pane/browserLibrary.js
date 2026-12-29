export function installLibrary({doc,api,own,tab,controller,container,toolbar,field,address,empty,menu,menuItem,closeMenu,open,navigate,current,guest,toast,move}){
 const call=(op,data)=>api.browserView({op,data}),run=(op,p={})=>call('profile',{op,...p});
 const make=(tag,text='',cls='')=>{const el=doc.createElement(tag);el.textContent=text;el.className=cls;return el};
 const attempt=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(e=>toast(e.message,'warning'));
 const btn=(text,fn,title=text)=>{const b=make('button',text);b.type='button';b.title=title;b.setAttribute('aria-label',title);b.addEventListener('click',attempt(fn));return b};
 const panel=make('section','','loom-panel'),bar=make('div','','loom-favorites'),find=make('div','','loom-find'),matches=make('span'),term=make('input');
 let revision=0,delay,poll,folder='',offset=0;
 panel.hidden=find.hidden=true;container.append(panel);toolbar.after(bar,find);
 const hide=()=>{revision++;clearTimeout(delay);clearTimeout(poll);panel.hidden=true;panel.replaceChildren()};
 const show=(name,title)=>{closeMenu();hide();panel.dataset.mode=name;panel.hidden=false;const head=make('div','','loom-line');head.append(make('b',title),btn('×',hide,'关闭'));panel.append(head)};
 const star=btn('☆',async()=>{const url=current();const saved=await run('lookup',{url});if(current()===url)edit(saved||{url,title:address.getAttribute('aria-description')||url})},'收藏当前网页');star.className='loom-star';field.append(star);
 const start=make('div','','loom-start');empty.replaceChildren(make('strong','Loom'),start);
 const drag=(node,row,after)=>{
  const type='application/x-loom-bookmark';
  if(row.url){node.draggable=true;node.addEventListener('dragstart',e=>e.dataTransfer.setData(type,row.url))}
  node.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes(type))e.preventDefault()});
  node.addEventListener('drop',e=>{
   const url=e.dataTransfer.getData(type);if(!url)return;e.preventDefault();
   void attempt(async()=>{await run('moveBookmark',{url,before:row.url,folder:row.folder});await refresh();await after?.()})();
  });return node;
 };
 const refresh=async()=>{
  const url=current(),rows=await run('list');if(!own.active||url!==current())return;
  const saved=url&&await run('lookup',{url});if(!own.active||url!==current())return;
  star.disabled=!/^https?:/.test(url);star.textContent=saved?'★':'☆';bar.replaceChildren(btn('☆ 收藏夹',()=>library('bookmark')));
  drag(bar.firstChild,{folder:''});
  const folders=new Set();
  for(const r of rows){
   if(!r.folder)bar.append(drag(btn(r.title,()=>navigate(r.url),r.url),r));
   else if(!folders.has(r.folder)){
    folders.add(r.folder);bar.append(drag(btn('▸ '+r.folder,()=>library('bookmark',r.folder)),{folder:r.folder}));
   }
  }
  if(!url){const recent=await run('list',{kind:'history'});if(!own.active)return;start.replaceChildren(btn('收藏夹',()=>library('bookmark')),btn('历史记录',()=>library('history')),btn('恢复上次工作区',restore));for(const r of recent.slice(0,6))start.append(btn(r.title,()=>navigate(r.url),r.url))}
 };
 function edit(r){
  if(!/^https?:/.test(r.url))return;show('edit','保存收藏');const title=make('input'),dir=make('input');title.value=r.title;dir.value=r.folder||'';dir.placeholder='文件夹名称（留空放在收藏栏）';
  panel.append(title,dir,make('small',r.url),btn('保存',async()=>{await run('mark',{url:r.url,title:title.value,folder:dir.value});hide();await refresh()}),btn('取消收藏',async()=>{await run('remove',{url:r.url});hide();await refresh()}));title.focus();title.select();
 }
 async function restore(){const rows=await run('restore');if(!rows.length)return toast('暂无上次独窗记录','info');if(controller.restore)return controller.restore(rows);await api.browserView({op:'move',rows:rows.map(r=>({...r,id:'browser:'+doc.defaultView.crypto.randomUUID()})),lazy:true})}
 function library(kind,dir=''){
  const bookmarks=kind==='bookmark';show(kind,bookmarks?'收藏夹':'历史记录');folder=dir;offset=0;
  const q=make('input'),tools=make('div','','loom-line'),list=make('div');q.placeholder='搜索标题、地址和文件夹';panel.append(q,tools,list);
  const draw=async()=>{const seq=++revision,rows=await run('list',{kind,q:q.value,folder,offset});if(seq!==revision)return;
   list.replaceChildren();if(!rows.length)list.append(make('small','暂无记录'));
   for(const r of rows){const line=make('div','','loom-line'),link=btn(r.title,()=>{hide();navigate(r.url)},r.url);link.append(make('small',(bookmarks?r.folder:new Date(r.stamp).toLocaleString())+' · '+r.url));line.append(link);
    if(bookmarks){drag(link,r,draw);if(r.folder)line.append(btn('▸',()=>library(kind,r.folder),r.folder));line.append(btn('编辑',()=>edit(r)))}line.append(btn('×',async()=>{await run('remove',{kind,url:r.url});await draw();await refresh()},'删除'));list.append(line)}
   if(offset)list.append(btn('上一页',()=>{offset-=100;return draw()}));if(rows.length===100)list.append(btn('下一页',()=>{offset+=100;return draw()}));
  };
  if(bookmarks){if(dir){tools.append(btn(dir+' ×',()=>library(kind)),btn('改名',()=>{
   const name=make('input');name.value=dir;name.placeholder='留空移至根目录';
   tools.replaceChildren(name,btn('保存',async()=>{await run('renameFolder',{from:dir,to:name.value});library(kind,name.value.trim());await refresh()}),btn('取消',()=>library(kind,dir)));name.focus();name.select();
  }))}for(const op of ['import','export'])tools.append(btn(op==='import'?'导入 HTML':'导出 HTML',async()=>{const n=await run(op);if(n!=null){toast('已处理 '+n+' 条书签','info');await draw();await refresh()}}))}
  else tools.append(btn('清空历史',()=>{tools.replaceChildren(btn('确认仅清空浏览历史',async()=>{await run('clear');library(kind);await refresh()}),btn('取消',()=>library(kind)))}),btn('最近关闭',closed));
  q.addEventListener('input',()=>{offset=0;void attempt(draw)()});q.focus();void attempt(draw)();
 }
 const recent=()=>controller.getRecentlyClosedTabs?.().filter(r=>r.tab.kind==='browser')||[];
 function closed(){show('closed','最近关闭');for(const r of recent())panel.append(btn(r.title,()=>{hide();return controller.reopenClosedTab(r.id)}));panel.append(btn('恢复上次独窗工作区',restore))}
 function downloads(){show('downloads','下载内容');const list=make('div');panel.append(list);const tick=attempt(async()=>{const seq=++revision,rows=await call('downloads');if(seq!==revision)return;list.replaceChildren();if(!rows.length)list.append(make('small','暂无下载'));for(const d of rows){const line=make('div','','loom-line');line.append(make('span',d.filename+' · '+(d.state==='progressing'?`${d.received} / ${d.total||'?'} B`:d.state)));if(['progressing','completed'].includes(d.state))line.append(btn(d.state==='completed'?'显示位置':'取消',()=>api.browserView({op:'download',n:d.id})));list.append(line)}if(rows.some(d=>d.state==='progressing'))poll=setTimeout(tick,650)});void tick()}
 const search=(next=false,reverse=false)=>guest()?.command?.('find',{text:term.value,next,reverse});
 const endFind=()=>{find.hidden=true;term.value='';matches.textContent='';search();guest()?.focus()};term.placeholder='在页面中查找';term.addEventListener('input',()=>search());term.addEventListener('keydown',e=>{if(e.key==='Escape')endFind();if(e.key==='Enter')search(true,e.shiftKey)});find.append(term,matches,btn('↑',()=>search(true,true)),btn('↓',()=>search(true)),btn('×',endFind));
 const beginFind=()=>{find.hidden=false;term.focus();term.select()};const zoom=async v=>{const n=await guest()?.command?.('zoom',v);if(n)toast(n+'%','info')};
 const actions={move:()=>move(false),all:()=>move(true),bookmark:()=>library('bookmark'),history:()=>library('history'),closed,downloads,find:beginFind,minus:()=>zoom(-1),plus:()=>zoom(1),reset:()=>zoom(0)};
 const items=Object.entries({move:api.desktop?'移回 VChat 侧栏':'以独立窗口打开',all:api.desktop?'全部移回侧栏':'分离全部浏览器标签',bookmark:'收藏夹',history:'历史记录',closed:'最近关闭',downloads:'下载内容',find:'页内查找',minus:'缩小 −',plus:'放大 +',reset:'实际大小'}).map(([id,label])=>{const b=menuItem(id==='move'?'open_in_new':'chevron_right',label,'loom-'+id);b.addEventListener('click',()=>{closeMenu();void attempt(actions[id])()});return b});menu.prepend(...items);
 const hot=(k,shift)=>{const key=k.toLowerCase();if(shift&&!['t','b','o','+'].includes(key))return false;const action={l:()=>{address.focus();address.select()},t:shift?()=>recent()[0]&&controller.reopenClosedTab(recent()[0].id):()=>open({forceNew:true}),w:()=>controller.closeTab(tab.id),h:actions.history,j:downloads,d:()=>star.click(),f:beginFind,o:shift&&actions.bookmark,b:shift&&(()=>{bar.hidden=!bar.hidden}),'-':actions.minus,'+':actions.plus,'=':actions.plus,'0':actions.reset}[key];if(action)void attempt(action)();return !!action};
 own.listen(container,'keydown',e=>{if(e.key==='Escape')hide();if((e.ctrlKey||e.metaKey)&&!e.altKey&&hot(e.key,e.shiftKey)){e.preventDefault();e.stopPropagation()}},true);
 own.listen(address,'input',()=>{hide();const q=address.value.trim();if(!q)return;const seq=revision;delay=setTimeout(attempt(async()=>{const rows=await run('list',{q,suggest:true});if(seq!==revision||doc.activeElement!==address)return;const openTabs=controller.getSnapshot().tabs.filter(t=>t.kind==='browser'&&t.id!==tab.id&&(t.title+' '+t.payload?.url).toLowerCase().includes(q.toLowerCase()));if(!rows.length&&!openTabs.length)return;show('suggest','地址建议');for(const t of openTabs)panel.append(btn('切换 · '+t.title,()=>{hide();return controller.openTab(t)}));for(const r of rows)panel.append(btn((r.kind==='bookmark'?'★ ':'◷ ')+r.title,()=>{hide();navigate(r.url)},r.url))}),130)});
 own.listen(address,'keydown',e=>{if(e.key==='Enter')hide();if(e.key==='ArrowDown'&&!panel.hidden&&panel.dataset.mode==='suggest'){e.preventDefault();panel.querySelector(':scope>button')?.focus()}});
 own.listen(panel,'keydown',e=>{if(panel.dataset.mode!=='suggest'||!['ArrowUp','ArrowDown'].includes(e.key))return;e.preventDefault();const rows=[...panel.querySelectorAll(':scope>button')];const i=rows.indexOf(doc.activeElement)+(e.key==='ArrowDown'?1:-1);(rows[i]||address).focus()});
 own.listen(doc,'pointerdown',e=>{if(!panel.contains(e.target)&&e.target!==address)hide()},true);own.listen(address,'focus',()=>void attempt(refresh)());own.own(hide,'browser-library','subscription');
 void attempt(refresh)();return {refresh:attempt(refresh),hot,items,matches,hide};
}