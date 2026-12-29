'use strict';
const {ipcRenderer}=require('electron');
ipcRenderer.once('loom:bookmark-init',(_,row)=>{
 const form=document.querySelector('form'),title=form.elements.label,folder=form.elements.folder;
 const remove=form.querySelector('[data-remove]');
 form.querySelector('h1').textContent=row.saved?'编辑收藏':'保存收藏';
 form.querySelector('small').textContent=row.host;
 title.value=row.title;folder.value=row.folder;remove.hidden=!row.saved;
 const finish=action=>ipcRenderer.send('loom:bookmark-result',{action,title:title.value,folder:folder.value});
 form.onsubmit=e=>{e.preventDefault();finish('mark')};
 remove.onclick=()=>finish('remove');
 for(const b of form.querySelectorAll('[data-close]'))b.onclick=()=>finish('cancel');
 window.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.isComposing)finish('cancel')});
 title.focus();title.select();
});