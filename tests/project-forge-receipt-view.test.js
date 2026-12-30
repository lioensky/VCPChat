'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const pf = '../VCPDistributedServer/Plugin/ProjectForge/';
const {parseTruthReceipt, testOutputView} = require(pf+'truthReceipt');
const cmd = 'node --test cases.cjs';
const footer = 'ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 6.4\n';
const lines = Array.from({length:5},(_,i)=>`✔ measured task ${i} (0.91ms)\n`).join('');
const raw = lines+'keep: ordinary log\n'+footer;
const verdict = (stdout,extra={})=>parseTruthReceipt({cmd,stdout,exitCode:0,...extra});
test('view: only complete, matching node PASS can lose success lines',()=>{
    const view = testOutputView(cmd,raw,verdict(raw));
    assert.ok(view.endsWith('keep: ordinary log\n'+footer));
    assert.match(view,/折叠 5/);
    assert.doesNotMatch(view,/measured task/);
    assert.deepEqual(verdict(view),verdict(raw));
    for(const s of [raw+raw, '✔ extra (1ms)\n'+raw,raw.replace('✔','??'),raw.replace('pass 5','pass 4'),raw.replace('pass 5','pass 4').replace('fail 0','fail 1'),raw.replace('pass 5','pass 4').replace('skipped 0','skipped 1')]) assert.equal(testOutputView(cmd,s,verdict(s)),s);
    for(const extra of [{exitCode:7},{truncated:true},{exitCode:null}]) assert.equal(testOutputView(cmd,raw,verdict(raw,extra)),raw);
    for(const c of ['echo hello',cmd+'; echo done',cmd+' | cat','#pf-experiment']) assert.equal(testOutputView(c,raw,verdict(raw)),raw);
});
test('view: flat TAP success blocks only, preserve unexpected diagnostics',()=>{
    const tap = ('TAP version 13\n'+Array.from({length:5},(_,i)=>`# Subtest: line ${i}\nok ${i+1} - line ${i}\n  ---\n  duration_ms: 1.1\n  type: 'test'\n  ...\n`).join('')+'# warning here\n1..5\n'+footer.replaceAll('ℹ','#')).replaceAll('\n','\r\n');
    const out = testOutputView(cmd,tap,verdict(tap));
    assert.match(out,/折叠 5/); assert.match(out,/# warning here/); assert.deepEqual(verdict(out),verdict(tap));
    const odd = tap.replace('  ...','  diagnostic: keep\r\n  ...');
    assert.equal(testOutputView(cmd,odd,verdict(odd)),odd);
});
async function setup(t){
    const service = require(pf+'ProjectForgeService');
    const bin=process.env.PF_SERVICE_BINARY || require(pf+'indexerClient').resolveDefaultBinaryPath();
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pf-receipt-')),root=path.join(dir,'repo');
    t.after(async()=>{try{await service.cleanup();}finally{await fs.rm(dir,{recursive:true,force:true,maxRetries:3});}});
    await fs.mkdir(root);
    service.initialize({serviceBinaryPath:bin,indexerBinaryPath:bin,dbPath:path.join(dir,'db.sqlite'),config:{BASH_ENABLED:false},workspaceService:{list:()=>[{id:'demo',alias:'demo',enabled:true,path:root}],getActiveWorkspaceId:()=>'demo'}});
    let projectId;
    const call=(command,extra={})=>service.processToolCall({command,projectId,maid:'bench',...extra},{allowBash:true});
    projectId=(await call('CreateProject',{dir:'.',name:'receipt-bench',todos:'one,two,three,four'})).details.project.id;
    return {call,root};
}
test('view: public Bash preserves raw streams and full=true; real warning and failure survive',async t=>{
    const saved = process.env.NODE_TEST_CONTEXT;
    if (saved !== undefined) {
        delete process.env.NODE_TEST_CONTEXT;
        t.after(()=>{process.env.NODE_TEST_CONTEXT=saved;});
    }
    const {root,call}=await setup(t);
    await fs.writeFile(path.join(root,'cases.cjs'),`const t=require('node:test');for(let i=0;i<129;i++)t('case '+i+': successful registration and cleanup of an independent source snapshot',()=>{});console.log('DIAG: keep this line');`);
    for(const full of [false,true]){
        const r=await call('Bash',{script:cmd,maxBytes:65536,full}), text=r.content[0].text;
        assert.match(text,/DIAG: keep this line/); assert.match(text,/\[PASS\]/);
        assert.equal(text.includes('case 123:'),full); assert.match(r.details.stdout.text,/case 123:/);
        assert.equal(r.details.truthReceipt.passed,129);
    }
    await fs.appendFile(path.join(root,'cases.cjs'),`require('node:test')('bad',()=>{throw Error('kept-failure')})`);
    const r=await call('Bash',{script:cmd,maxBytes:65536});
    assert.equal(r.details.truthReceipt.verdict,'FAIL'); assert.match(r.content[0].text,/kept-failure/); assert.match(r.content[0].text,/case 123:/);
});

test('view: report ACK, unchanged persistence, full read, current vs historical and review suffix', async t=>{
    const {call}=await setup(t);
    const change='historic batch not on the first screen';
    await call('CreateFile',{path:'old.js',content:'module.exports=1;',reason:change});
    await call('CreateFile',{path:'new.js',content:'module.exports=2;',reason:'current batch'});
    await call('UpdateTodos',{seq:1,note:'before restart'});
    const conclusion='summary\n## 结论\nliteral text',issues='outstanding\n## 参与者\nkeep this entire suffix';
    const ack=await call('SubmitReport',{conclusion,issues});
    assert.match(ack.content[0].text,/报告已保存.*review/);
    assert.ok(!ack.content[0].text.includes(conclusion) && !ack.content[0].text.includes(change));
    await call('UpdateTodos',{seq:1,note:'after restart'});
    const r=await call('GetProject',{timeline:1}),raw=r.details.project.report,text=r.content[0].text;
    assert.ok(text.includes('before restart') && text.includes('after restart') && text.includes('current batch'));
    assert.ok(text.includes(conclusion) && text.includes(issues) && text.includes('full=true'));
    const historyStart=raw.indexOf('\n## 开发脉络\n');
    assert.ok(historyStart>0 && raw.slice(historyStart).includes(change));
    assert.ok(text.endsWith(raw.slice(historyStart)));
    assert.ok(!text.split('### 验收报告（历史快照')[0].includes(change));
    assert.ok(text.includes('历史文件清单和参与者已折叠') && !text.includes('## 改动文件（'));
    await assert.rejects(call('SubmitReport',{conclusion:'wrong',full:'bad'}),/布尔/);
    const all=await call('GetProject',{full:true,timeline:1});
    assert.ok(all.content[0].text.endsWith(raw)); assert.equal(all.details.project.report,raw);
    assert.equal((await call('GetProject',{timeline:1})).details.timeline.length,1);
    await call('UpdateTodos',{seq:2,note:'line1\n## 改动文件（1）\ncustom note'});
    const custom=await call('SubmitReport',{conclusion,full:true});
    assert.ok((await call('GetProject')).content[0].text.endsWith(custom.content[0].text));
});
