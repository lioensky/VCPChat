'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const W = require('../VCPDistributedServer/Plugin/ProjectForge/workAwareness');
async function env(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'pf-awareness-'));
    t.after(async () => { await forge.cleanup(); fs.rmSync(root,{recursive:true,force:true,maxRetries:3}); });
    const ws = {id:'w',alias:'w',path:root,enabled:true};
    const state = forge.initialize({dbPath:path.join(root,'db','test.db'),config:{BASH_ENABLED:true},workspaceService:{list:()=>[ws],getActiveWorkspaceId:()=>ws.id}});
    const cold = await Promise.allSettled(Array.from({length:100},(_,i)=>forge.processToolCall(i%3 ? {command:'ReadCode',path:'a.txt',maid:'x'} : {command:'ListProjects',maid:'x'})));
    for (const r of cold) if (r.status === 'rejected') assert.doesNotMatch(r.reason.message,/owned|已关闭|ENOENT|locked/);
    assert.equal(fs.readdirSync(path.join(root,'db')).filter(x=>x.startsWith('.service-')).length,1);
    const projectId = (await forge.processToolCall({command:'CreateProject',workspace:'w',name:'test',maid:'x'})).details.project.id;
    const call = (command,args={},topicId='A',maid='Kerr') => forge.processToolCall({command,projectId,maid,...args},{vcpContext:{topicId,agentId:maid}});
    const edit = (target,replace,topic,maid) => call('EditCode',{path:'a.txt',target,replace,reason:'next'},topic,maid);
    return {call,edit,state,root,projectId};
}
test('cold start, own edits, topic isolation, reissue, consume once, external drift',async t=>{
    const {call,edit,root} = await env(t);
    await call('CreateFile',{path:'a.txt',content:'aa bb cc',reason:'seed'});
    for (const [a,b] of [['aa','AAA'],['AAA','AAAA']]) assert.equal((await edit(a,b)).details.status,'ok');
    await edit('bb','BBB','B');
    const r = await edit('cc','CCC');
    assert.equal(r.details.status,'awaiting_confirmation',r.content[0].text);
    assert.match(r.content[0].text,/Kerr.*b\d+/);
    assert.match(r.content[0].text,/BBB/);
    const confirm = (res,topic) => call('ConfirmEdit',{ticketId:res.details.ticketId},topic);
    await assert.rejects(confirm(r,'B'),/票据/);
    await edit('BBB','BBBB','B');
    const next = await confirm(r);
    assert.equal(next.details.status,'awaiting_confirmation');
    const file = path.join(root,'a.txt');
    assert.match(fs.readFileSync(file,'utf8'),/BBBB cc/);
    await assert.rejects(confirm(r),/票据/);
    assert.equal((await confirm(next)).details.status,'ok');
    assert.equal((await edit('CCC','DD')).details.status,'ok');
    fs.writeFileSync(file,'AAAA EE DD');
    const external = await edit('DD','FF');
    assert.match(external.content[0].text,/外部/);
    assert.equal(external.details.committed,false);
    assert.equal((await confirm(external)).details.status,'ok');
});
test('ReadCode, Query read, Query commit and batch preserve all-or-nothing',async t=>{
    const {call,edit,root} = await env(t);
    fs.writeFileSync(path.join(root,'a.txt'),'aa bb');
    fs.writeFileSync(path.join(root,'b.txt'),'aa');
    await call('ReadCode',{path:'a.txt'});
    await call('Query',{code:"return await q.read('a.txt')"},'C');
    await edit('bb','BB','B','Nova');
    const result = await call('EditCode',{files:['a.txt','b.txt'].map(path=>({path,target:'aa',replace:'AA'})),reason:'batch'});
    assert.equal(result.details.status,'awaiting_confirmation',result.content[0].text);
    assert.equal(fs.readFileSync(path.join(root,'b.txt'),'utf8'),'aa');
    const q = await call('Query',{code:"q.stageEdit('a.txt',{target:'aa',replace:'aa2'});return 1;",commit:true,reason:'query'},'C');
    assert.equal(q.details.status,'awaiting_confirmation',q.content[0].text);
    assert.equal((await call('ConfirmEdit',{ticketId:result.details.ticketId})).details.status,'ok');
    assert.equal(fs.readFileSync(path.join(root,'b.txt'),'utf8'),'AA');
});
test('same lock message distinguishes pre-dispatch, unknown and committed',async t=>{
    const {call,state} = await env(t);
    const fail = async()=>{throw Error('database is locked');};
    const orig = state.store.getProject;
    state.store.getProject = fail;
    await assert.rejects(call('Bash',{script:'echo hi'}),e=>e.phase==='project_resolve' && e.outcome==='not_started');
    state.store.getProject = orig;
    const runner = require('../VCPDistributedServer/Plugin/ProjectForge/bashRunner');
    const old = runner.runBash;
    runner.runBash = fail;
    try {
        await assert.rejects(call('Bash',{script:'echo hi'}),e=>e.phase==='executor' && e.outcome==='unknown');
    } finally { runner.runBash = old; }
    const client = state.store.client, request = client.request.bind(client);
    const edit = () => call('EditCode',{path:'a.txt',target:'a',replace:'b',reason:'fault'});
    await call('CreateFile',{path:'a.txt',content:'a',reason:'seed'});
    client.request = (method,p) => method==='edit.execute' ? fail() : request(method,p);
    await assert.rejects(edit(),e=>e.phase==='native_dispatch' && e.outcome==='unknown' && Boolean(e.pfOutcome.operationId));
    client.request = request;
    state.store.getNode = fail;
    await assert.rejects(edit(),e=>e.phase==='postprocess' && e.outcome==='committed' && !!e.pfOutcome.batchId);
});
test('lost native receipt is reconciled without a second mutation',async t=>{
    const {call,state,root,edit} = await env(t);
    const client=state.store.client, request=client.request.bind(client);
    let writes=0;
    client.request=async (method,...rest)=>{
        const result=await request(method,...rest);
        if (method==='file.execute') { writes++; throw Error('database is locked'); }
        return result;
    };
    await assert.rejects(call('CreateFile',{path:'a.txt',reason:'lost',content:'a'}),e=>e.phase==='reconciled' && e.outcome==='committed' && e.pfOutcome.nodeIds.length===1);
    assert.equal(writes,1);
    assert.equal(fs.readFileSync(path.join(root,'a.txt'),'utf8'),'a');
    assert.equal((await edit('a','b')).details.status,'ok');
});
test('partial read cannot acknowledge drift; only one concurrent confirmation commits',async t=>{
    const {call,edit,root} = await env(t);
    await call('CreateFile',{path:'a.txt',reason:'seed',content:'aa bb cc'});
    await edit('bb','BBB','B','Nova');
    await call('ReadCode',{path:'a.txt',lines:'1'});
    const r=await edit('aa','AA');
    assert.match(r.details.ticketId,/^aw_/);
    const results=await Promise.allSettled([1,2].map(()=>call('ConfirmEdit',{ticketId:r.details.ticketId})));
    assert.equal(results.filter(r=>r.status==='fulfilled' && r.value.details.status==='ok').length,1);
    assert.equal(results.filter(r=>r.status==='rejected').length,1);
    assert.equal(fs.readFileSync(path.join(root,'a.txt'),'utf8'),'AA BBB cc');
    const q=await call('Query',{code:"q.stageEdit('a.txt',{target:'cc',replace:'CC'});return true;",commit:true,reason:'next'});
    assert.equal(q.details.committed,true);
    assert.equal((await edit('CC','DD')).details.status,'ok');
});
test('failed handshake releases candidate; inferred and queued requests share next startup',async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'pf-handshake-'));
    t.after(async()=>{await forge.cleanup();fs.rmSync(root,{recursive:true,force:true});});
    let started=0,closed=0;
    const state=forge.initialize({dbPath:path.join(root,'db'),serviceClientFactory:()=>({
        async start(){started++;}, async close(){closed++;},
        async request(method){
            if(method==='store.info') return {serviceSchemaVersion:started===1?4:5};
            if(method==='store.listProjectSummaries') return {items:[],total:0};
            return [];
        }
    })});
    const list=()=>forge.processToolCall({command:'ListProjects',maid:'x'});
    await assert.rejects(list(),/schema 5/);
    assert.equal(closed,1);assert.equal(state.facade,null);
    await Promise.allSettled([forge.processToolCall({command:'ReadCode',path:'a.txt',maid:'x'}),list(),list()]);
    await list();assert.equal(started,2);assert.equal(closed,1);
});
test('expired window does not block edits',async()=>{
    let clock=0;
    const w=W.createWindow({now:()=>clock,fileOf:()=>({abs:'a.txt'}),readDisk:()=>{throw Error('expired');}});
    await w.run({maid:'test'},{},async()=>w.observe('p','a.txt','hash'));
    clock=600001;
    await w.run({maid:'test'},{},async()=>{W.current().ctx={};await w.guard('edit.execute',{projectId:'p',filePath:'a.txt'});});
});