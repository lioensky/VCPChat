'use strict';
const {ipcRenderer}=require('electron');
ipcRenderer.once('loom:bookmark-init',(_,row)=>{
 const form=document.querySelector('form'),title=form.elements.label,folder=form.elements.folder,tree=form.elements.tree;
 const remove=form.querySelector('[data-remove]'),subBtn=form.querySelector('[data-sub]');
 form.querySelector('h1').textContent=row.saved?'编辑收藏':'保存收藏';
 form.querySelector('small').textContent=row.host;
 const folders=Array.isArray(row.folders)?row.folders:[];
 const addOpt=(val,text)=>{const o=document.createElement('option');o.value=val;o.textContent=text;tree.append(o)};
 addOpt('','☆ 收藏栏（根目录）');
 for(const f of folders){
  const parts=f.split('/'),depth=parts.length-1;
  const prefix=depth?'　'.repeat(depth-1)+'└─ ':'';
  addOpt(f,prefix+'📁 '+parts[depth]);
 }
 addOpt('__custom__','✎ 自定义 / 新建嵌套路径…');
 const syncSelect=()=>{
  const v=folder.value.trim().replace(/^[\\/]+|[\\/]+$/g,'');
  if(!v){tree.value='';return}
  tree.value=folders.includes(v)?v:'__custom__';
 };
 title.value=row.title||'';
 folder.value=row.folder||'';
 syncSelect();
 remove.hidden=!row.saved;
 tree.onchange=()=>{
  if(tree.value==='__custom__'){folder.focus();return}
  folder.value=tree.value;
 };
 subBtn.onclick=()=>{
  const base=folder.value.trim().replace(/[\\/]+$/,'');
  folder.value=base?base+'/新文件夹':'新文件夹';
  syncSelect();
  folder.focus();
  const idx=folder.value.lastIndexOf('/');
  folder.setSelectionRange(idx+1,folder.value.length);
 };
 folder.oninput=syncSelect;
 const finish=action=>ipcRenderer.send('loom:bookmark-result',{action,title:title.value,folder:folder.value});
 form.onsubmit=e=>{e.preventDefault();finish('mark')};
 remove.onclick=()=>finish('remove');
 for(const b of form.querySelectorAll('[data-close]'))b.onclick=()=>finish('cancel');
 window.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.isComposing)finish('cancel')});
 title.focus();title.select();
});