const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {JSDOM}=require('jsdom');
test('cache chip: explicit manual request only, guard scope, dispose',async t=>{
 const dom=new JSDOM(fs.readFileSync('main.html','utf8'),{runScripts:'outside-only',pretendToBeVisual:true});
 const w=dom.window,d=w.document; t.after(()=>w.close());
 let topicId='A',plugin;const calls=[];
 let cached=65;
 w.AbortSignal=AbortSignal;
 d.addEventListener('vcp-current-conversation-scope',e=>e.detail.accept({agentId:'a',topicId,ownerType:'agent',isGroupMessage:false}));
 w.VCPFrontendPlugins={register:(_,p)=>{plugin=p;},get:()=>plugin};
 w.chatAPI={loadSettings:async()=>({vcpServerUrl:'http://localhost:6005'}),listEnabledFrontendPlugins:async()=>({plugins:[{id:'StablePrefixAnchorUI'}]})};
 w.fetch=async(url,opt)=>{const req=JSON.parse(opt.body);calls.push(req);return {ok:true,json:async()=>({preferenceScope:'agent',usage:{input:100,cached},auto:false,mode:req.mode??'inherit',effectiveAuto:req.mode==='auto',defaultTarget:60,customTarget:req.target!=null,target:req.target??60,tracked:true,ticket:req.action==='status'?'one':null,pending:req.action==='run'})};};
 w.eval(fs.readFileSync('VCPDistributedServer/Plugin/StablePrefixAnchorUI/plugin.js','utf8'));
 await new Promise(r=>setImmediate(r));
 const chip=d.querySelector('#contextPressureBtn + .cpf-chip');assert.equal(chip.hidden,false);assert.match(chip.textContent,/65.0%/);
 assert.equal(d.querySelector('.cpf-modes [data-mode=inherit]').textContent,'全局');
 const btn=d.querySelector('.cpf-pop .vcp-pressure-popover-actions button');btn.click();btn.click();await new Promise(r=>setImmediate(r));
 assert.deepEqual(calls.map(c=>c.action),['status','run']);assert.equal(calls[1].ticket,'one');assert.equal(btn.disabled,true);
 d.querySelector('.cpf-pop .vcp-pressure-popover-actions button:last-child').click();await new Promise(r=>setImmediate(r));
 topicId='B';btn.click();await new Promise(r=>setImmediate(r));assert.equal(calls.length,3);assert.equal(chip.hidden,true);
 topicId='A';w.dispatchEvent(new w.Event('vcp-chat-stream-terminal'));await new Promise(r=>setTimeout(r,1100));
 const slider=d.querySelector('.cpf-range'),check=d.querySelector('.cpf-modes');
 assert.equal(check.disabled,false);for(const mode of ['auto','manual','inherit']){
  const button=check.querySelector('[data-mode='+mode+']');button.click();await new Promise(r=>setImmediate(r));
  assert.equal(calls.at(-1).preferenceScope,'agent');assert.equal(calls.at(-1).mode,mode);assert.equal(calls.at(-1).target,undefined);assert.equal(button.getAttribute('aria-pressed'),'true');
 }
 slider.value='73';slider.dispatchEvent(new w.Event('input'));assert.equal(d.querySelector('.cpf-percent').textContent,'73%');
 slider.dispatchEvent(new w.Event('change'));await new Promise(r=>setImmediate(r));assert.equal(calls.at(-1).target,73);
 d.querySelector('.cpf-reset').click();await new Promise(r=>setImmediate(r));assert.equal(slider.value,'60');assert.equal(calls.filter(c=>c.action==='run').length,1);
 const panel=d.querySelector('.cpf-pop');
 for (const [value,level] of [[100,'cool'],[70,'cool'],[69,'warm'],[40,'warm'],[39,'critical'],[0,'idle'],[null,'idle']]) {
  cached=value;chip.click();await new Promise(r=>setImmediate(r));
  assert.equal(panel.hidden,false);assert.equal(chip.dataset.pressureLevel,level);
  assert.equal(panel.dataset.pressureLevel,level);
  chip.querySelector('svg').dispatchEvent(new w.Event('pointerdown',{bubbles:true}));
  chip.click();assert.equal(panel.hidden,true);
 }
 chip.click();d.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape'}));assert.equal(panel.hidden,true);
 chip.click();d.body.dispatchEvent(new w.Event('pointerdown',{bubbles:true}));assert.equal(panel.hidden,true);
 assert.equal(calls.filter(c=>c.action==='run').length,1);
 await new Promise(r=>setImmediate(r));
 const real=w.fetch, flush=()=>new Promise(r=>setImmediate(r));
 const refresh=panel.querySelector('.vcp-pressure-popover-actions button:last-child');
 slider.value='61';slider.dispatchEvent(new w.Event('input'));
 slider.value='60';slider.dispatchEvent(new w.Event('input'));slider.dispatchEvent(new w.Event('pointerup'));
 await new Promise(r=>setTimeout(r,10));
 for(const action of ['mode','run']){
  let release;
  w.fetch=async(...args)=>{const response=await real(...args);if(JSON.parse(args[1].body).action==='status')await new Promise(resolve=>{release=resolve;});return response;};
  refresh.click();await flush();assert.equal(typeof release,'function');
  const auto=check.querySelector('[data-mode=auto]');
  (action==='mode'?auto:btn).click();await flush();assert.equal(calls.at(-1).action,action);
  release();await flush();w.fetch=real;
  if(action==='mode'){assert.equal(auto.getAttribute('aria-pressed'),'true');refresh.click();await flush();}
  else assert.equal(btn.disabled,true);
 }
 refresh.click();await flush();
 let finishRun;
 w.fetch=()=>new Promise(resolve=>{finishRun=resolve;});
 btn.click();assert.equal(chip.textContent,'提交中');assert.equal(btn.disabled,true);
 await flush();assert.equal(chip.textContent,'进行中');assert.equal(btn.textContent,'等待结果…');
 finishRun({ok:false,status:409});await flush();assert.equal(chip.textContent,'未确认');
 assert.equal(refresh.disabled,false);assert.equal(btn.disabled,true);
 w.fetch=real;refresh.click();await flush();assert.equal(btn.textContent,'立即预填充');
 let finishMode;
 const history=[];
 w.fetch=async(_,options)=>{
  const {mode}=JSON.parse(options.body);history.push(mode);
  if(mode==='auto') await new Promise(resolve=>{finishMode=resolve;});
  return {ok:true,json:async()=>({mode,auto:true,effectiveAuto:true,tracked:true,target:60,defaultTarget:60,preferenceScope:'agent',ticket:null})};
 };
 check.querySelector('[data-mode=auto]').click();await flush();
 check.querySelector('[data-mode=inherit]').click();await flush();
 assert.deepEqual(history,['auto']);finishMode();await flush();
 assert.deepEqual(history,['auto','inherit']);
 assert.equal(check.querySelector('[data-mode=inherit]').getAttribute('aria-pressed'),'true');
 assert.match(panel.querySelector('p').textContent,/跟随全局（自动）/);
 w.fetch=async()=>({ok:true,json:async()=>({persistent:true,tracked:false,mode:'inherit',auto:false,effectiveAuto:false,preferenceScope:'agent',ticket:null,target:60,defaultTarget:60})});
 refresh.click();await flush();assert.equal(check.disabled,false);assert.equal(slider.disabled,false);assert.equal(btn.disabled,true);
 assert.match(panel.querySelector('.cpf-storage').textContent,/保存在后端/);
 plugin.dispose();assert.equal(d.querySelector('.cpf-chip'),null);
});
