(() => {
  'use strict';
  const id='StablePrefixAnchorUI';
  const host=document.getElementById('contextPressureBtn');
  if (!host || window.VCPFrontendPlugins?.get(id)) return;
  const api=window.chatAPI || window.electronAPI;
  const chip=document.createElement('button');
  chip.type='button'; chip.className='cpf-chip chat-context-pressure-button'; chip.hidden=true;
  host.after(chip);
  const panel=document.createElement('section');
  const card=host.closest('.chat-input-card') || host.parentElement;
  panel.className='cpf-pop vcp-context-pressure-popover';
  panel.hidden=true; panel.id='cpf-details';
  panel.setAttribute('role','dialog'); panel.setAttribute('aria-label','缓存预填充');
  chip.setAttribute('aria-haspopup','dialog'); chip.setAttribute('aria-controls',panel.id);
  chip.setAttribute('aria-expanded','false');
  chip.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="3"/><path d="M12 8v13M8 11h8M3 14l-1 4 4-1M21 14l1 4-4-1M3 15q2 6 9 6t9-6"/></svg><span class="vcp-pressure-badge"></span>';
  panel.innerHTML=`<header class="vcp-pressure-popover-header"><b class="vcp-pressure-popover-title">缓存预填充</b><strong></strong></header><progress aria-label="最近首轮命中率" max="100"></progress><p></p>
    <div class="cpf-settings"><fieldset class="cpf-modes" disabled><legend>当前 Agent · 自动预填充</legend>
    <button type="button" data-mode="inherit">全局</button><button type="button" data-mode="auto">开启</button><button type="button" data-mode="manual">关闭</button></fieldset>
    <small class="cpf-gate"></small>
    <label>上次对话首次请求命中率低于 <b class="cpf-percent"></b> 时，下轮尝试预填充
    <input type="range" class="cpf-range" min="30" max="90" step="1"></label>
    <button type="button" class="cpf-reset">跟随全局比例</button>
    <small class="cpf-storage"></small></div>
    <div role="status"></div><p>立即预填充仅使用本话题最近一次发送时的可缓存历史，不含之后的回复或编辑。会额外请求一次模型，可能产生费用。</p>
    <div class="vcp-pressure-popover-actions"><button type="button" data-cpf-action="run" class="vcp-pressure-action-btn is-primary">立即预填充</button><button type="button" data-cpf-action="refresh" class="vcp-pressure-action-btn">刷新</button></div>`;
  card.append(panel);
  const run=panel.querySelector('[data-cpf-action="run"]');
  const refresh=panel.querySelector('[data-cpf-action="refresh"]');
  const check=panel.querySelector('.cpf-modes'), note=panel.querySelector('[role=status]');
  const scope=()=>{
    let value;
    document.dispatchEvent(new CustomEvent('vcp-current-conversation-scope',{detail:{accept:s=>{value=s;}}}));
    return value;
  };
  const range=panel.querySelector('.cpf-range'), percent=panel.querySelector('.cpf-percent'), reset=panel.querySelector('.cpf-reset');
  let adjusting=false, reading=false, savingMode=false, queuedMode=null;
  const modeLabel={inherit:'跟随全局',auto:'独立开启',manual:'独立关闭'};
  let current='', state, busy=false, disposed=false, epoch=0, next=0;
  function hide(){savingMode=false;queuedMode=null;adjusting=reading=false;epoch++;setOpen(false);chip.hidden=true;state=null;current='';busy=false;}
  const badge=chip.querySelector('span');
  function feedback(label,message,title=message){
    badge.textContent=label;
    note.textContent=message;
    chip.title=title;
    chip.setAttribute('aria-label','缓存预填充：'+title);
  }
  function draw(){
    const u=state.usage;
    const rate=u?.input && u.cached!=null ? u.cached*100/u.input : null;
    const text=rate==null?'—':rate.toFixed(1)+'%';
    const level=state.busy||state.pending||!rate?'idle':rate>=70?'cool':rate>=40?'warm':'critical';
    panel.dataset.pressureLevel=chip.dataset.pressureLevel=level;
    const origin=state.last?.source==='manual'?'手动':state.last?.source==='auto'?'自动':'';
    const message=state.busy?'正在预填充…':state.pending?`${origin}预填充已完成，等待下轮验证`:state.reason==='layout'?'本轮未找到可用的托盘或稳定历史，仅记录用量。':state.reason==='overlap'?'本轮与预填充重叠，仅记录用量。':state.last?.ok===false?'上次预填充未完成':!state.ticket?(state.last?.ok?`上次${origin}预填充已完成，下一次普通对话后再查看可用历史。`:'暂无可用历史，请先正常对话。'):'可立即预填充';
    feedback(state.busy?'进行中':state.pending?'待验证':text,message,`最近对话首轮 ${text} · ${message}`);
    run.textContent=state.busy?'预填充中…':'立即预填充';
    chip.hidden=false;
    panel.querySelector('strong').textContent=text;
    panel.querySelector('progress').value=rate??0;
    panel.querySelector('p').textContent=`本话题最近首轮：${u?.cached??'—'} / ${u?.input??'—'} Token\n全局默认：${state.auto?'自动':'仅手动'} · 当前 Agent：${modeLabel[state.mode]||'未知'}（${state.effectiveAuto?'自动':'仅手动'}）`;
    for(const b of check.querySelectorAll('button')) b.setAttribute('aria-pressed',String(b.dataset.mode===state.mode));
    const compatible=state.preferenceScope==='agent';
    check.disabled=busy||!compatible||!!state.preferenceError||(!state.persistent&&!state.tracked);
    panel.querySelector('.cpf-storage').textContent='模式和比例适用于此 Agent 的所有单聊。'+(state.persistent?'设置保存在后端。':state.preferenceError?'偏好文件读取失败，已停用自动预填充。':'当前后端重载后恢复全局默认。');
    panel.querySelector('.cpf-gate').textContent=!compatible?'请重启后端加载新版。':state.preferenceError?'请检查后端偏好文件。':!state.persistent&&!state.tracked?'请先正常对话。':state.effectiveAuto?'达到条件时会自动请求模型，可能产生费用。':'当前仅手动。选择「开启」后此 Agent 可自动付费预填充。';
    range.disabled=check.disabled||state.defaultTarget==null;
    range.value=state.target;
    percent.textContent=state.target+'%';
    reset.textContent=`跟随全局比例（${state.defaultTarget??state.target}%）`;
    reset.disabled=range.disabled||!state.customTarget;
    run.disabled=busy||state.busy||!state.ticket;
    refresh.disabled=busy;

  }
  async function update(action='status',target){
    const read=action==='status';
    if (disposed || busy || (read && (adjusting || reading))) return;
    const ctx=scope(), key=JSON.stringify(ctx);
    if (!ctx || (action!=='status' && key!==current)) return hide();
    if (key!==current) hide();
    current=key;
    const token=++epoch;
    reading=read;
    busy=!read;
    const body=JSON.stringify({...ctx,action,preferenceScope:'agent',target:action==='target'?target:undefined,ticket:action==='run'?state?.ticket:undefined,mode:action==='mode'?target:undefined});
    if (!read) {
      range.disabled=reset.disabled=run.disabled=refresh.disabled=true;
      savingMode=action==='mode';
      check.disabled=!savingMode;
      if(savingMode) note.textContent=`正在保存：${modeLabel[target]}…`;
    }
    if(action==='run'){
      run.textContent='正在提交…';
      feedback('提交中','正在提交手动预填充，请勿重复点击。');
    }
    try {
      const cfg=await api.loadSettings();
      if (token!==epoch || JSON.stringify(scope())!==key) return;
      const url=new URL('/api/plugins/StablePrefixAnchor/topic',cfg.vcpServerUrl);
      if(action==='run'){
        run.textContent='等待结果…';
        feedback('进行中','正在请求预填充，等待后端确认…');
      }
      const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(25000),
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${cfg.vcpApiKey}`},body});
      if (!res.ok) throw Error('unavailable');
      const result=await res.json();
      if (token!==epoch || JSON.stringify(scope())!==key) return;
      if(read && adjusting) return;
      state=result;busy=false;draw();
      if(action==='mode') note.textContent=`已保存：${result.mode==='inherit'?'跟随全局':result.effectiveAuto?'独立开启':'独立关闭'} · 当前${result.effectiveAuto?'自动':'仅手动'}`;
    } catch {
      if (token!==epoch) return;
      if(savingMode) { queuedMode=null; check.disabled=true; }
      if(action==='status') hide();
      else if(action==='run'){
        run.textContent='请先刷新';
        feedback('未确认','手动预填充未确认，可能已计费。请刷新核对，勿重复操作。');
        refresh.disabled=false;
      } else {note.textContent='设置未确认，请刷新核对。';refresh.disabled=false;}
    } finally {
      if(token===epoch){
        reading=busy=savingMode=false;next=Date.now()+30000;
        const desired=queuedMode;queuedMode=null;
        if(desired && key===JSON.stringify(scope()) && state?.mode!==desired && !refresh.disabled && !check.disabled) void update('mode',desired);
      }
    }
  }
  chip.onclick=()=>{
    if(current!==JSON.stringify(scope())) return hide();
    setOpen(panel.hidden);
    if(!panel.hidden) update();
  };
  function position(){
    if(panel.hidden) return;
    const box=card.getBoundingClientRect();
    const width=Math.min(296,Math.max(0,box.width-16));
    panel.style.width=width+'px';
    panel.style.left=Math.max(8,Math.min(chip.getBoundingClientRect().left-box.left,box.width-width-8))+'px';
    panel.style.maxHeight=Math.max(80,box.top-22)+'px';
  }
  function setOpen(open){
    panel.hidden=!open;
    chip.classList.toggle('is-popover-open',open);
    chip.setAttribute('aria-expanded',String(open));
    if(open) position();
    else adjusting=false;
  }
  const listeners=new AbortController();
  const opts={signal:listeners.signal};
  document.addEventListener('pointerdown',e=>{
    if(!panel.hidden && !chip.contains(e.target) && !panel.contains(e.target)) setOpen(false);
  },opts);
  document.addEventListener('keydown',e=>{
    if(!panel.hidden && e.key==='Escape'){e.stopPropagation();setOpen(false);chip.focus();}
  },opts);
  window.addEventListener('blur',()=>setOpen(false),opts);
  window.addEventListener('resize',position,opts);
  const observer=window.ResizeObserver && new ResizeObserver(position);
  observer?.observe(card);
  range.oninput=()=>{adjusting=true;percent.textContent=range.value+'%';};
  range.onchange=()=>{adjusting=false;update('target',Number(range.value));};
  // Returning to the original value need not fire change. Let native change run first.
  range.onpointerup=()=>{const token=epoch;setTimeout(()=>{
    if(!disposed && adjusting && token===epoch && state && Number(range.value)===state.target){adjusting=false;draw();}
  },0);};
  range.onblur=range.onpointercancel=()=>{if(adjusting){adjusting=false;draw();}};
  reset.onclick=()=>update('target',null);
  run.onclick=()=>update('run');refresh.onclick=()=>update();
  for (const button of check.querySelectorAll('[data-mode]')) button.onclick=()=>{
    if(current!==JSON.stringify(scope())) return hide();
    const mode=button.dataset.mode;
    if(savingMode){queuedMode=mode;note.textContent=`准备切换：${modeLabel[mode]}…`;return;}
    if(mode===state?.mode){note.textContent=`当前已是：${modeLabel[mode]}`;return;}
    void update('mode',mode);
  };
  const terminal=()=>{next=0;};
  window.addEventListener('vcp-chat-stream-terminal',terminal);
  let enabled=true, checking=false;
  async function tick(){
    if(disposed || document.hidden || checking)return;
    const key=JSON.stringify(scope());
    if(key!==current && current){hide();next=0;}
    if(!key || Date.now()<next)return;
    checking=true;
    try {
      const list=await api.listEnabledFrontendPlugins();
      enabled=list?.plugins?.some(p=>p.id===id);
      if(!enabled)hide(); else await update();
    } catch {hide();} finally {checking=false;next=Date.now()+30000;}
  }
  const timer=setInterval(()=>{tick();},1000);
  function dispose(){disposed=true;listeners.abort();observer?.disconnect();clearInterval(timer);hide();chip.remove();panel.remove();window.removeEventListener('vcp-chat-stream-terminal',terminal);}
  window.VCPFrontendPlugins?.register(id,{dispose});
  window.addEventListener('pagehide',dispose,{once:true});
  tick();
})();
