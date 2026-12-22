const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {JSDOM} = require('jsdom');
const file = ext => fs.readFileSync(require.resolve('../Memomodules/memo'+ext),'utf8');
const tick = () => new Promise(resolve=>setImmediate(resolve));
function setup(t, call) {
    const {window:w}=new JSDOM(file('.html'),{runScripts:'outside-only'});
    t.after(()=>w.close());
    const $=s=>w.document.querySelector(s);
    w.api={loadSettings:async()=>({})};
    w.memoFolderCatalog=['A','B','RiverFix'];
    w.vcpServerRoutes={postHumanTool:call};
    $('#memo-lab').showModal=()=>{};
    w.eval(file('-lab.js'));
    $('#lab-open').click();
    $('#memo-lab [name=query]').value='test';
    return {$,w};
}
const data={schema:'memo-lab-v1',ranks:{'TDB 向量基线':[],Jev:[],'双曲 RiverMemo V5':[{id:1,score:0.4}]},
    chunks:[{id:1,fileId:7,text:'<b>raw</b>',dbName:'A'},{id:2,fileId:7,text:'second',dbName:'A'}],
    fileTags:{7:[{id:4,name:'独有',globalFileUnique:true,position:1}]},recallPools:{tdb:[],warped:[1,2],overlap:0},
    v5:{omega:{omega:.9},candidates:[{chunkId:1,rank:1,score:.4,topologyV3:{genusGate:0,fixWitnesses:[[8,{sourceId:4,targetId:9,weight:1,original:.2,affinity:.8}]]}}],
        queryRiverGraph:{nodes:[{id:9,name:'目标'}],edges:[{sourceId:4,targetId:9,flow:.8}]}}};
test('Memo lab renders file chains once, filters indices, links witnesses and observed flows',async t=>{
    let sent;
    const {$,w}=setup(t,async (_,name,args)=>{sent={name,...args};return {ok:true,json:async()=>data};});
    const scope=$('#memo-lab select');scope.value='pick';scope.dispatchEvent(new w.Event('change'));
    $('.ml-run').click(); assert.equal(sent,undefined);
    $('.ml-folders input').click();$('.ml-maid').value='Alice';$('#memo-lab [name=jev]').click();
    $('.ml-run').click();await tick();
    assert.equal(sent.name,'LightMemo');assert.equal(sent.command,'memory_ab');assert.equal(sent.output,'data');
    assert.equal(sent.signature,'Alice');assert.equal(sent.folders.join(),'A');assert.equal(sent.searchAll,false);
    assert.equal(sent.candidateK,100);assert.equal(sent.compareJev,false);
    assert.equal($('.ml-copy').textContent,'<b>raw</b>');assert.equal($('.ml-copy b'),null);
    assert.match($('.ml-flow').textContent,/目标/);assert.match($('.ml-exclusive').textContent,/✦/);
    const click=text=>[...w.document.querySelectorAll('.ml-body button')].find(b=>b.textContent===text).click();
    click('Top-K 并集');click('Tag 河道');
    assert.equal($('.ml-pane').querySelectorAll('.ml-chain').length,1);
    click('#2');assert.equal($('.ml-copy').textContent,'second');click('传播河网');
    assert.match($('.ml-flow').textContent,/0.80000/);
    $('.ml-exclusive').click();assert.match($('.ml-pane').textContent,/1 文件/);
});
test('Memo lab ignores cancelled results and reports denied transport',async t=>{
    let release, count=0;
    const {$}=setup(t,()=>++count===1?new Promise(resolve=>{release=resolve;}):Promise.resolve({ok:false,status:403}));
    $('.ml-run').click();await tick();$('.ml-run').click();$('.ml-run').click();await tick();
    release({ok:true,json:async()=>data});await tick();
    assert.match($('#memo-lab [role=status]').textContent,/未授权/);assert.equal($('.ml-copy'),null);
});

test('index search retains invisible checked folders',t=>{
    const {$,w}=setup(t,()=>{});
    const scope=$('#memo-lab select');scope.value='pick';scope.dispatchEvent(new w.Event('change'));
    const a=$('.ml-folders input');a.click();
    const q=$('.ml-filter input');q.value='b';q.dispatchEvent(new w.Event('input'));
    assert.equal(a.parentElement.hidden,true);assert.equal(a.checked,true);
    assert.equal($('.ml-folders label:not([hidden])').textContent,'B');
});
test('link editor keeps hashes and never posts to diary routes',async t=>{
    const {$,w}=setup(t,()=>{});
    const d=$('#rf-editor');d.showModal=()=>{d.open=true;};d.close=()=>{d.open=false;};
    w.confirm=()=>true;w.currentFolder='RiverFix';w.loadMemos=()=>{};
    const calls=[];
    w.apiFetch=async (url,o)=>{const body=JSON.parse(o?.body||'{}');calls.push([url,body.expectedHash]);return {path:'x.md',text:'Title: X',hash:String(calls.length),staged:true};};
    w.eval(file('-riverfix.js'));
    await w.memoLinks.open();$('#rf-editor input').value='x';
    const save=$('[data-rf=save]');save.click();await tick();save.click();await tick();
    $('[data-rf=close]').click();await w.memoLinks.open('x.md');
    $('[data-rf=delete]').click();await tick();
    assert.deepEqual(calls,[['/riverfix/create',null],['/riverfix/save','1'],['/riverfix/read?path=x.md',undefined],['/riverfix/delete','3']]);
});

test('valid submit collapses indices without changing subsequent scope',async t=>{
    const calls=[];
    const {$,w}=setup(t,async (_,name,args)=>{calls.push(args);return {ok:true,json:async()=>data};});
    const scope=$('#memo-lab select');scope.value='pick';scope.dispatchEvent(new w.Event('change'));
    const panel=$('.ml-folders'), filter=$('.ml-filter input');
    assert.equal(filter.closest('.ml-bar'),$('.ml-maid').parentElement);
    $('.ml-run').click();assert.equal(panel.hidden,false);
    $('.ml-folders input').click();filter.value='b';filter.dispatchEvent(new w.Event('input'));
    for(let i=0;i<2;i++){
        $('.ml-run').click();await tick();assert.equal(panel.hidden,true);
        assert.equal(calls[i].folders.join(),'A');assert.equal(calls[i].searchAll,false);
    }
    $('.ml-toggle').click();assert.equal(panel.hidden,false);assert.equal(filter.value,'b');
    assert.equal($('.ml-folders input').checked,true);
});

test('maintenance separates preview, confirmed repairs and confirmed training',async t=>{
    const {$,w}=setup(t,()=>{});
    const dialog=$('#rf-review'), calls=[];
    dialog.showModal=()=>{dialog.open=true;};dialog.close=()=>{dialog.open=false;dialog.dispatchEvent(new w.Event('close'));};
    w.AbortSignal.timeout=()=>undefined;
    const preview={token:'t',expiresAt:Date.now()+60000,createdAt:Date.now(),requiresConfirmation:true,summary:{affectedFiles:1},riverFix:{generation:2,stamp:'s',missing:1}};
    w.memoAdminFetch=async (path,o)=>{
        calls.push([path,o.body && JSON.parse(o.body)]);
        if(path.endsWith('/preview')) return {success:true,task:{status:'completed',preview}};
        if(path.endsWith('/apply')) return {success:true,result:{applied:true}};
        if(path.endsWith('/status')) return {success:true,task:{status:'idle'}};
        return {success:true,result:{queued:true,task:{taskId:'x',status:'running',phase:'build'}}};
    };
    w.eval(file('-maintenance.js'));
    const click=async s=>{$(s).click();await tick();};
    const first='#rf-review footer button';
    await click('[data-mode=check]');assert.match(dialog.textContent,/G2/);
    w.confirm=()=>false; await click(first);assert.equal(calls.length,1);
    w.confirm=()=>true; await click(first+' + button');assert.deepEqual(calls.at(-1),['/rag-tag-consistency/apply',{token:'t',target:'riverFix',stamp:'s'}]);
    await click(first);await click(first);assert.deepEqual(calls.at(-1)[1],{token:'t'});
    dialog.close();await click('[data-mode=train]');assert.match(dialog.textContent,/空链接目录/);
    w.confirm=()=>false;await click(first);assert.equal(calls.at(-1)[0],'/rag-active-full-training/status');
    w.confirm=()=>true;await click(first);assert.deepEqual(calls.at(-1),['/rag-active-full-training',{}]);
    assert.equal($(first).textContent,'刷新状态');dialog.close();
});

test('Link lab samples full product by file, excludes zero and covered, previews without writes',async t=>{
    const out=structuredClone(data);
    out.chunks.push({id:3,fileId:8,text:'positive'},{id:4,fileId:8,text:'other'},{id:5,fileId:9,text:'zero'});
    out.fileTags[8]=[7,8].map(id=>({id,name:'S'+id,globalFileUnique:true}));
    out.recallPools.warped=[1,3,4,5];out.ranks.Jev=[2,3,4,5].map(id=>({id,score:id===5?0:.1}));
    out.v5.candidates.push({chunkId:3,rank:14,topologyV3:{linkTagIds:[7,8],linkAxes:[[9,.4,.61]],genusGate:.5,differentiaScore:.6}});
    out.v5.parameters={queryCalibration:{supersededIds:[9],differentiaConfidence:1,differentiaMixingCap:.5}};
    out.linkLab={targets:[{id:10,name:'T1',distances:{7:.2,8:.8},cos:{9:.5}},{id:11,name:'T2',distances:{7:.9,8:.3},cos:{9:.8}}]};
    let sent;
    const {$,w}=setup(t,async (_,name,args)=>{sent=args;return {ok:true,json:async()=>out};});
    w.eval(file('-link-lab.js'));w.eval(file('-riverfix.js'));
    $('#rf-editor').showModal=()=>{};w.apiFetch=()=>assert.fail('unexpected write');
    $('#memo-lab [name=k]').value='1';out.ranks.Jev=[{id:3,score:.1}];
    $('.ml-run').click();await tick();assert.equal(sent.linkLab,true);
    const press=s=>[...w.document.querySelectorAll('.ml-body button')].find(x=>x.textContent.startsWith(s)).click();
    press('Link 实验室 · 1');press('折中');assert.match($('.ml-body').textContent,/S8 → T2/);
    press('最远');assert.match($('.ml-body').textContent,/S7 → T2/);
    press('0.80000');assert.match($('.ml-body').textContent,/Δ 查询混合项 0.00000/);
    press('0.90000');assert.match($('.ml-body').textContent,/Δ 查询混合项 0.15000/);
    const slider=$('.ml-body [type=range]');slider.value='.5';slider.dispatchEvent(new w.Event('input'));
    assert.match($('.ml-body').textContent,/Δ 查询混合项 0.00000/);
    press('选用此 Link');press('生成初稿');assert.equal($('#rf-editor textarea').value,'Title: test\nLink: S7 → T2 [0.50]\n');
    press('手动');
    const search=$('.ml-link-search'), visible=()=>w.document.querySelectorAll('.ml-link-row:not([hidden])');
    const filter=value=>{search.value=value;search.dispatchEvent(new w.Event('input'));};
    search.focus();filter('s7 t2');assert.equal(visible().length,1);assert.equal(w.document.activeElement,search);
    filter('不存在');assert.equal(visible().length,0);
    press('Jev 补集');assert.equal(visible().length,0);
    filter('');assert.equal(visible().length,1);assert.ok(visible()[0].querySelector('input').checked);
    out.recallPools.warped=[1,6,7,8,3,4,5];out.ranks.Jev=[2,3,4,5].map(id=>({id,score:id===5?0:.1}));
    $('#memo-lab [name=k]').value='4';$('.ml-run').click();await tick();press('Link 实验室 · 1');
    assert.equal(w.document.querySelectorAll('.ml-link-row').length,1);
});
