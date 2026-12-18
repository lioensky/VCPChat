'use strict';
const $ = id => document.getElementById(id);
let state, dirty=false;
const buttons=[...document.querySelectorAll('button:not(#dismiss)')];
function dismiss() {
    if (!dirty || confirm('放弃未保存的修改并关闭？')) window.close();
}
$('dismiss').addEventListener('click',dismiss);
document.addEventListener('keydown',e=>{
    if (e.key==='Escape' && !e.isComposing && !e.repeat) dismiss();
});
async function run(op) {
    if (dirty && op!=='save' && !confirm('放弃尚未保存的订阅与规则编辑？')) return;
    const disabled = [...$('lists').querySelectorAll('input:not(:checked)')].map(n=>n.value);
    buttons.forEach(b=>b.disabled=true);
    $('custom').disabled=true;
    $('lists').inert=true;
    $('msg').textContent='处理中…';
    try {
        state = await window.shield(op,{host:state?.host,version:state?.version,disabled,custom:$('custom').value});
        dirty=false;
        $('site').textContent = state.host || '暂无网页';
        $('count').textContent = `拦截 ${state.count} 次`;
        $('toggle').textContent = state.except?'恢复本站防护':'本站加入例外';
        $('pause').textContent = state.paused?'结束暂停':'本标签暂时停用';
        $('log').textContent = state.log.join('\n') || '暂无记录';
        $('msg').textContent = state.error || (state.enabled?'防护中':'未启用') + (state.partial?' · 部分订阅未就绪':'') + (op==='save'?' · 已保存':'');
        $('custom').value = state.custom;
        $('lists').replaceChildren(...state.lists.map(l=>{
            const row=document.createElement('label'), box=document.createElement('input'), info=document.createElement('small');
            box.type='checkbox'; box.checked=l.enabled; box.value=l.name;
            info.textContent=l.error?'更新失败':l.time?new Date(l.time).toLocaleDateString():'尚未下载';
            info.title=l.error || '';
            row.append(box,l.name,info);return row;
        }));
    } catch(e) { $('msg').textContent=e.message; }
    finally {
        $('custom').disabled=false; $('lists').inert=false;
        buttons.forEach(b=>b.disabled=!state || (!state.host && ['toggle','pause','pick','reload'].includes(b.id)) || (state.except && b.id==='pause'));
    }
}
for (const b of buttons) b.addEventListener('click',()=>run(b.id));
document.addEventListener('input',()=>{dirty=true;});
void run('get');
