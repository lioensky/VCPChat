export function installLibrary({doc,api,own,tab,controller,container,toolbar,field,address,empty,menu,menuItem,closeMenu,open,navigate,submitAddress,current,guest,toast,move}){
 const call=(op,data)=>api.browserView({op,data}),run=(op,p={})=>call('profile',{op,...p});
 const make=(tag,text='',cls='')=>{const el=doc.createElement(tag);el.textContent=text;if(cls)el.className=cls;return el};
 const attempt=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(e=>toast(e.message,'warning'));
 const btn=(text,fn,title=text,cls='')=>{const b=make('button',text,cls);b.type='button';b.title=title;b.setAttribute('aria-label',title);b.addEventListener('click',attempt(fn));return b};
 const panel=make('section','','loom-panel'),bar=make('div','','loom-favorites'),find=make('div','','loom-find'),matches=make('span'),term=make('input');
 let revision=0,delay,poll,folder='',offset=0,menuOpen=false;
 panel.hidden=find.hidden=true;container.append(panel);toolbar.after(bar,find);
 const hide=()=>{revision++;clearTimeout(delay);clearTimeout(poll);panel.hidden=true;panel.replaceChildren()};
 const show=(name,title)=>{closeMenu();hide();panel.dataset.mode=name;panel.hidden=false;const head=make('div','','loom-line');head.append(make('b',title),btn('×',hide,'关闭'));panel.append(head)};
 const star=btn('☆',()=>edit({url:current(),title:address.getAttribute('aria-description')}),'收藏当前网页');star.className='loom-star';star.disabled=true;field.append(star);
 const home=make('div','','loom-home'),start=make('div','','loom-start'),sites=make('div','','loom-sites');
 const form=make('form','','loom-search'),query=make('input'),go=make('button','→');
 query.placeholder=address.placeholder;query.setAttribute('aria-label','搜索或输入网址');query.autocomplete='off';go.type='submit';go.setAttribute('aria-label','前往');
 form.append(query,go);form.addEventListener('submit',e=>{e.preventDefault();if(query.value.trim()){address.value=query.value;submitAddress()}});
 start.append(btn('收藏夹',()=>library('bookmark')),btn('历史记录',()=>library('history')),btn('恢复上次工作区',restore));
 home.append(make('strong','Loom'),form,start,sites);empty.replaceChildren(home);
 const parentOf=p=>{const i=p.lastIndexOf('/');return i<0?'':p.slice(0,i)};
 // Custom property URLs resolve against the consuming stylesheet, not themes.css.
 const syncWall=()=>{
  const mode=doc.body.dataset.vcpTheme==='light'?'light':'dark';
  const raw=doc.defaultView.getComputedStyle(doc.body).getPropertyValue('--chat-wallpaper-'+mode).trim();
  const wall=raw.replace(/url\(\s*(['"]?)((?:(?:\.\.?\/)*assets\/)[^'")]+)\1\s*\)/gi,(_,quote,src)=>{
   const path=src.replace(/^(?:\.\.?\/)+/,'');
   return 'url("'+new URL('../../../'+path,import.meta.url).href+'")';
  });
  if(wall)empty.style.setProperty('--loom-wall',wall);else empty.style.removeProperty('--loom-wall');
 };
 syncWall();own.listen(doc.defaultView,'vcp-wallpaper-scope-changed',syncWall);
 own.listen(doc.defaultView,'loom-wallpaper',syncWall);
 const BM_MIME='application/x-loom-bookmark',DIR_MIME='application/x-loom-folder';
 const drag=(node,target,after)=>{
  if(target.url){
   node.draggable=true;
   node.addEventListener('dragstart',e=>e.dataTransfer.setData(BM_MIME,target.url));
  }else if(target.isFolder&&target.draggableFolder&&target.folder){
   node.draggable=true;
   node.addEventListener('dragstart',e=>e.dataTransfer.setData(DIR_MIME,target.folder));
  }
  const accepts=e=>e.dataTransfer.types.includes(BM_MIME)||(target.isFolder&&e.dataTransfer.types.includes(DIR_MIME));
  node.addEventListener('dragover',e=>{if(accepts(e)){e.preventDefault();node.classList.add('is-drop-target')}});
  node.addEventListener('dragleave',()=>node.classList.remove('is-drop-target'));
  node.addEventListener('drop',e=>{
   node.classList.remove('is-drop-target');
   const bmUrl=e.dataTransfer.getData(BM_MIME),srcDir=e.dataTransfer.getData(DIR_MIME);
   if(!bmUrl&&!(target.isFolder&&srcDir))return;
   e.preventDefault();
   void attempt(async()=>{
    if(bmUrl)await run('moveBookmark',{url:bmUrl,before:target.url,folder:target.folder});
    else if(srcDir&&srcDir!==target.folder)await run('moveFolder',{from:srcDir,to:target.folder});
    await refresh();await after?.();
   })();
  });
  return node;
 };
 const openFolderPopup=async(dirPath,anchor)=>{
  if(menuOpen)return;
  if(!api?.browserView)return library('bookmark',dirPath);
  hide();closeMenu();
  const rect=anchor.getBoundingClientRect();
  menuOpen=true;
  try{
   const res=await api.browserView({op:'folderMenu',folder:dirPath,x:rect.left,y:rect.bottom+3});
   if(!own.active||!res)return;
   if(res.action==='navigate'&&res.url)navigate(res.url);
   else if(res.action==='open-new'&&res.url)await open({url:res.url,forceNew:true});
   else if(res.action==='open-batch'&&Array.isArray(res.urls)){for(const u of res.urls)await open({url:u,forceNew:true})}
   else if(res.action==='manage')library('bookmark',res.folder||'');
   else if(res.action==='new-subfolder')library('bookmark',res.folder||'',{creatingSubfolder:true});
  }finally{menuOpen=false}
 };
 const refresh=async()=>{
  if(!api?.browserView)return;
  const url=current();
  const [tree,saved]=await Promise.all([run('tree'),/^https?:/.test(url)?run('lookup',{url}):null]);
  if(!own.active||url!==current())return;
  star.disabled=!/^https?:/.test(url);star.textContent=saved?'★':'☆';
  const rootBtn=btn('☆ 收藏夹',()=>library('bookmark'),'打开收藏夹管理面板（拖放至此移回根目录）');
  bar.replaceChildren(drag(rootBtn,{isFolder:true,folder:''}));
  for(const sub of tree?.children||[]){
   const fBtn=btn('📁 '+sub.name+' ▾',()=>openFolderPopup(sub.path,fBtn),`${sub.name}（点击展开子菜单，右键管理，支持拖入书签或文件夹）`,'loom-bar-folder');
   fBtn.addEventListener('contextmenu',e=>{e.preventDefault();library('bookmark',sub.path)});
   bar.append(drag(fBtn,{isFolder:true,folder:sub.path,draggableFolder:true}));
  }
  for(const r of tree?.rootBookmarks||[]){
   bar.append(drag(btn(r.title,()=>navigate(r.url),r.url),r));
  }
  if(!url){
   const recent=await run('list',{kind:'history'});if(!own.active||current())return;
   const seen=new Set();sites.replaceChildren();
   for(const r of recent){
    const u=new URL(r.url),host=u.hostname.replace(/^www\./,'');
    if(seen.has(host)||(/(^|\.)baidu\.com$/.test(host)&&u.pathname==='/link'))continue;
    const label=!r.title||r.title.includes(host+'/')||/^https?:/i.test(r.title)?host:r.title;
    const tile=btn('',()=>navigate(r.url),label+' · '+host);
    tile.append(make('i',host[0].toUpperCase()),make('span',label),make('small',host));
    seen.add(host);sites.append(tile);if(seen.size===6)break;
   }
  }
 };
 async function edit(r,defaultFolder=''){
  if(!/^https?:/.test(r.url))return;
  if(await api.browserView({op:'editBookmark',url:r.url,title:r.title,folder:defaultFolder})&&own.active){
   if(!panel.hidden&&panel.dataset.mode==='bookmark')library('bookmark',folder);
   await refresh();
  }
 }
 async function restore(){const rows=await run('restore');if(!rows.length)return toast('暂无上次独窗记录','info');if(controller.restore)return controller.restore(rows);await api.browserView({op:'move',rows:rows.map(r=>({...r,id:'browser:'+doc.defaultView.crypto.randomUUID()})),lazy:true})}
 function library(kind,dir='',opts={}){
  const bookmarks=kind==='bookmark';show(kind,bookmarks?'收藏夹':'历史记录');folder=dir;offset=0;
  const q=make('input'),crumbs=make('nav','','loom-crumbs'),tools=make('div','','loom-line loom-tools'),list=make('div');
  q.placeholder=bookmarks?(dir?`在「${dir}」及其子文件夹中搜索`:'搜索标题、地址和文件夹'):'搜索历史记录';
  if(bookmarks)panel.append(crumbs);
  panel.append(q,tools,list);
  const renderCrumbs=()=>{
   if(!bookmarks)return;
   crumbs.replaceChildren();
   const rootCrumb=btn('☆ 收藏栏',()=>library('bookmark',''),'返回根目录（拖放至此移回根目录）',dir?'':'is-current');
   crumbs.append(drag(rootCrumb,{isFolder:true,folder:''},()=>library('bookmark',folder)));
   if(!dir)return;
   const parts=dir.split('/');let acc='';
   for(let i=0;i<parts.length;i++){
    const seg=parts[i];acc=acc?acc+'/'+seg:seg;
    const targetPath=acc,isLast=i===parts.length-1;
    crumbs.append(make('span','/','loom-crumb-sep'));
    const cBtn=btn('📁 '+seg,()=>library('bookmark',targetPath),targetPath,isLast?'is-current':'');
    crumbs.append(drag(cBtn,{isFolder:true,folder:targetPath},()=>library('bookmark',folder)));
   }
  };
  const openCreateSubfolder=()=>{
   const input=make('input');input.placeholder=dir?`在「${dir.split('/').pop()}」下新建子文件夹…`:'新建文件夹名称（支持 a/b 多级）…';
   const submit=async()=>{
    const val=input.value.trim().replace(/^[\\/]+|[\\/]+$/g,'');if(!val)return;
    const created=await run('createFolder',{folder:dir?dir+'/'+val:val});
    await refresh();library('bookmark',created);
   };
   tools.replaceChildren(input,btn('创建',submit),btn('取消',renderTools));
   input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();void attempt(submit)()}else if(e.key==='Escape'){e.stopPropagation();renderTools()}});
   input.focus();
  };
  const renderTools=()=>{
   tools.replaceChildren();
   if(!bookmarks){
    tools.append(btn('清空历史',()=>{tools.replaceChildren(btn('确认仅清空浏览历史',async()=>{await run('clear');library(kind);await refresh()}),btn('取消',renderTools))}),btn('最近关闭',closed));
    return;
   }
   tools.append(btn('＋ 新建文件夹',openCreateSubfolder));
   if(/^https?:/.test(current()))tools.append(btn('★ 收藏当前页',()=>edit({url:current(),title:address.getAttribute('aria-description')},dir),'保存当前网页到此文件夹'));
   if(dir){
    tools.append(btn('改名/移动',()=>{
     const name=make('input');name.value=dir;name.placeholder='修改路径，或留空解包至根目录';
     const saveRename=async()=>{
      const next=name.value.trim().replace(/^[\\/]+|[\\/]+$/g,'');
      await run('renameFolder',{from:dir,to:next});
      await refresh();library('bookmark',next);
     };
     tools.replaceChildren(name,btn('保存',saveRename),btn('取消',renderTools));
     name.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();void attempt(saveRename)()}else if(e.key==='Escape'){e.stopPropagation();renderTools()}});
     name.focus();name.select();
    }),btn('删除目录',()=>{
     tools.replaceChildren(btn(`确认删除「${dir.split('/').pop()}」及子内容`,async()=>{
      await run('deleteFolder',{folder:dir});
      await refresh();library('bookmark',parentOf(dir));
     }),btn('取消',renderTools));
    }));
   }
   for(const op of ['import','export'])tools.append(btn(op==='import'?'导入 HTML':'导出 HTML',async()=>{const n=await run(op);if(n!=null){toast('已处理 '+n+' 条书签','info');await draw();await refresh()}}));
  };
  const draw=async()=>{
   const seq=++revision,searching=Boolean(q.value.trim());
   const [rows,tree]=await Promise.all([
    run('list',{kind,q:q.value,folder,offset}),
    bookmarks&&!searching&&!offset?run('tree',{folder}):null,
   ]);
   if(seq!==revision)return;
   list.replaceChildren();
   const subfolders=tree?.children||[];
   for(const sub of subfolders){
    const line=make('div','','loom-line loom-folder-row');
    const meta=`${sub.totalCount} 书签`+(sub.folderCount?` · ${sub.folderCount} 子夹`:'');
    const openBtn=btn('📁 '+sub.name,()=>library('bookmark',sub.path),`${sub.path}（${meta}）`);
    openBtn.append(make('small',meta));
    drag(openBtn,{isFolder:true,folder:sub.path,draggableFolder:true},draw);
    line.append(openBtn,btn('＋子夹',()=>library('bookmark',sub.path,{creatingSubfolder:true}),'在此新建子文件夹'),btn('×',async()=>{
     if(sub.totalCount>0||sub.folderCount>0){library('bookmark',sub.path);toast('请先在目录内确认删除非空文件夹','info');return}
     await run('deleteFolder',{folder:sub.path});await draw();await refresh();
    },'删除空文件夹'));
    list.append(line);
   }
   if(!rows.length&&!subfolders.length)list.append(make('small','暂无记录'));
   for(const r of rows){
    const line=make('div','','loom-line'),link=btn(r.title,()=>{hide();navigate(r.url)},r.url);
    const subText=bookmarks?(r.folder&&r.folder!==folder?`📁 ${r.folder} · ${r.url}`:r.url):`${new Date(r.stamp).toLocaleString()} · ${r.url}`;
    link.append(make('small',subText));line.append(link);
    if(bookmarks){
     drag(link,r,draw);
     if(r.folder&&r.folder!==folder)line.append(btn('▸',()=>library(kind,r.folder),`前往文件夹：${r.folder}`));
     line.append(btn('编辑',()=>edit(r,r.folder)));
    }
    line.append(btn('×',async()=>{await run('remove',{kind,url:r.url});await draw();await refresh()},'删除'));
    list.append(line);
   }
   if(offset)list.append(btn('上一页',()=>{offset-=100;return draw()}));
   if(rows.length===100)list.append(btn('下一页',()=>{offset+=100;return draw()}));
  };
  renderCrumbs();
  if(bookmarks&&opts.creatingSubfolder)openCreateSubfolder();
  else renderTools();
  q.addEventListener('input',()=>{offset=0;void attempt(draw)()});
  if(!opts.creatingSubfolder)q.focus();
  void attempt(draw)();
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
 own.listen(doc,'pointerdown',e=>{if(!panel.contains(e.target)&&e.target!==address)hide()},true);own.listen(address,'focus',()=>void attempt(refresh)());
 if(api?.onBrowserView){
  const offSync=api.onBrowserView(e=>{if(e?.name==='profile-changed'){void attempt(refresh)();if(!panel.hidden&&panel.dataset.mode==='bookmark')library('bookmark',folder)}});
  if(typeof offSync==='function')own.own(offSync,'browser-profile-sync','subscription');
 }
 own.own(hide,'browser-library','subscription');
 void attempt(refresh)();return {refresh:attempt(refresh),hot,items,matches,hide};
}