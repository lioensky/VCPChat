'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'), path=require('node:path'), os=require('node:os');
const {createHash}=require('node:crypto');
const pf='../VCPDistributedServer/Plugin/ProjectForge/';
const service=require(pf+'ProjectForgeService');
const {measurement,select}=require(pf+'experiment');
const binaryPath=process.env.PF_SERVICE_BINARY||require(pf+'indexerClient').resolveDefaultBinaryPath();
const hash=x=>createHash('sha256').update(x).digest('hex');
const source=`// 鲸\r\nfunction pick(x){return Math.abs(x);}\r\nmodule.exports=pick;\r\n`;
const driver=`const fs=require('node:fs'), pick=require('./lib');
const x=pick(-7);console.log('x'.repeat(2048));
fs.writeSync(3,JSON.stringify({complete:true,rows:[x,process.argv[2],{path:'lib.js',start:0,end:1}]}));
if(process.argv[2]==='fail'){fs.appendFileSync('lib.js',' ');process.exitCode=7;}`;
const trial=`const u=await q.unit('lib.js#pick');q.stageEdit(u.calls[0],{wrap:['(', ' + 3)']});
return {entry:'main.cjs',files:[{path:'main.cjs',sha256:'${hash(driver)}'}],args:['鲸']}`;
async function fixture(t,files={'lib.js':source,'main.cjs':driver}) {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pf-trial-test-')),root=path.join(dir,'repo');
    t.after(async()=>{try{await service.cleanup();}finally{await fs.rm(dir,{recursive:true,force:true,maxRetries:3});}});
    await fs.mkdir(root);
    for (const [file,s] of Object.entries(files)) await fs.writeFile(path.join(root,file),s);
    service.initialize({serviceBinaryPath:binaryPath,indexerBinaryPath:binaryPath,dbPath:path.join(dir,'db.sqlite'),config:{BASH_ENABLED:false},workspaceService:{list:()=>[{id:'demo',alias:'demo',enabled:true,path:root}],getActiveWorkspaceId:()=>'demo'}});
    const projectId=(await service.processToolCall({command:'CreateProject',name:'experiment',dir:'.'})).details.project.id;
    const call=async(extra={},ctx={allowBash:true})=>(await service.processToolCall({command:'Bash',projectId,script:'#pf-experiment',experiment:trial,...extra},ctx)).details;
    return {root,call,projectId};
}
test('experiment: public service isolates bytes, preserves status and rejects forged sites',async t=>{
    const {root,call,projectId}=await fixture(t);
    await assert.rejects(call({timeoutMs:0}), /positive integer/);
    const capped=await call({timeoutMs:3600000});
    assert.equal(capped.exitCode,0);
    assert.deepEqual([capped.timeoutClamped,capped.requestedTimeoutMs,capped.timeoutMs],[true,3600000,1800000]);
    const d=await call({maxBytes:128,query:`let rejected=0;
        for (const fake of [{...obs.sites[0]},obs.measurement.rows[2]]) {try{await q.read(fake)}catch{rejected++}}
        return [obs.mode,await q.read(obs.sites[0]),Object.isFrozen(obs.measurement.rows[2]),rejected,obs.measurement.rows[0]]`});
    assert.equal(d.exitCode,0,d.stderr.text);assert.ok(d.stdout.truncated);assert.equal(d.result,undefined);
    assert.deepEqual(d.analysis,{ok:true,value:['experiment','Math.abs(x)',true,2,10]});
    const o=d.observation;
    assert.equal(o.versions['lib.js'],hash(source));assert.equal(o.copies['lib.js'],hash(source.replace('Math.abs(x)','(Math.abs(x) + 3)')));
    assert.equal(o.measurement.rows[1],'鲸');assert.equal(o.copyAfter,'matched');
    const bad=await call({experiment:trial.replace("['鲸']","['fail']"),query:`q.stageEdit('lib.js',{target:'pick',replace:'wrong'})`});
    assert.equal(bad.exitCode,7);assert.equal(bad.observation.execution.exitCode,7);
    assert.equal(bad.observation.measurement.status,'reported');assert.equal(bad.observation.copyAfter,'changed-or-unavailable');
    assert.match(bad.analysis.error,/read-only/);
    assert.equal(await fs.readFile(path.join(root,'lib.js'),'utf8'),source);
    const history=await service.processToolCall({command:'Query',projectId,code:`return (await q.history({path:'lib.js'})).length`});
    assert.equal(history.details.value,0);
});
test('experiment: no permission escalation, ambiguous modes, write capsule, stale dependency or unreviewed text',async t=>{
    const {call}=await fixture(t);
    await assert.rejects(call({allowBash:true},{}),/permission|disabled/i);
    for(const extra of [{script:'echo bad'},{observe:'lib.js#pick'},{commit:true},{workdir:'other'},{capsuleId:'x'},{experiment:undefined}])await assert.rejects(call(extra),/experiment/);
    await assert.rejects(call({experiment:`q.stageEdit('lib.js',{target:'pick',replace:'other'}); return {entry:'lib.js'}`}),/AST nodes/);
    await assert.rejects(call({experiment:trial.replace(hash(driver),hash('bad'))}),/stale source/);
    await assert.rejects(call({experiment:trial.replace(' + 3)',' + )')}),/experiment|syntax|语法/i);
    const no=await call({experiment:trial.split('return {entry')[0]+`return {entry:'lib.js'}`});
    assert.equal(no.exitCode,0);assert.equal(no.observation.measurement.status,'missing');
});
test('experiment: preserve an inserted final LF independently of the original terminator',async t=>{
    const src='function pick(x){return Math.abs(x);}';
    const files={'a.js':src+'\n','b.js':src+'\r\n','c.js':src};
    const {root,call}=await fixture(t,files);
    const send=`require('node:fs').writeSync(3,JSON.stringify({complete:true,rows:[pick(-7)]}));`;
    for (const [entry,original] of Object.entries(files)) {
        const eol=original.endsWith('\r\n')?'\r\n':'\n';
        const d=await call({experiment:`const entry=${JSON.stringify(entry)};const u=await q.unit(entry+'#pick');
            q.stageEdit(u.calls[0],{wrap:['(', ' + 3)']});
            q.stageEdit(u.def,{insertAfter:${JSON.stringify('\n'+send+'\n')}});return {entry}`});
        assert.equal(d.exitCode,0,d.stderr.text);
        assert.equal(d.observation.copies[entry],hash(src.replace('Math.abs(x)','(Math.abs(x) + 3)')+eol+send+eol+original.slice(src.length)));
        assert.deepEqual(d.observation.measurement,{status:'reported',rows:[10]});
        assert.equal(await fs.readFile(path.join(root,entry),'utf8'),original);
    }
});
test('experiment: bounded envelope, missing vs empty, closed file list and path aliases',()=>{
    const wire=text=>measurement({bytes:Buffer.byteLength(text),text}).status;
    assert.equal(wire(''),'missing'); assert.equal(wire('{"complete":true,"rows":[]}'),'reported');
    assert.equal(wire('{"complete":false,"rows":[1]}'),'partial');
    for(const x of ['{','{}','{"complete":true,"rows":[],"extra":1}','{"complete":true,"rows":[1e500]}',JSON.stringify({complete:true,rows:Array(1025).fill(0)})])assert.equal(wire(x),'invalid');
    assert.equal(wire('a'.repeat(65537)),'limit');
    const a=hash('a'),b=hash('b'),selectFiles=files=>select({entry:'a.js',files},[{filePath:'a.js',beforeHash:a,afterHash:b}],new Map([['a.js',{bytes:Buffer.from('b')}]]));
    for(const p of ['A.js','../a','/file','dir/./x','dir\\x','C:x','x/.git/a','aux.js','x.pyc'])assert.throws(()=>selectFiles([{path:p,sha256:a}]),/experiment/);
});
test('experiment: local Python and Rust toolchains through real node staging', {skip:process.env.PF_TRIAL_LANGS!=='1'}, async t=>{
    const {call}=await fixture(t,{'p.py':`import os,json\ndef pick(x):\n    return abs(x)\nos.write(3,json.dumps(dict(complete=True,rows=[pick(-7)])).encode())\n`, 'r.rs':`fn inc(x:i32)->i32{x+1}\nfn pick(x:i32)->i32{inc(x)}\nfn main(){let n=pick(6);std::fs::write(std::env::var("PF_RESULT_PATH").unwrap(),format!(r#"{{"complete":true,"rows":[{}]}}"#,n)).unwrap();}\n`});
    for(const entry of ['p.py','r.rs']) {
        const d=await call({experiment:`const u=await q.unit('${entry}#pick');q.stageEdit(u.calls[0],{wrap:['(', ' + 3)']});return {entry:'${entry}'}`,query:'return [obs.measurement.rows,await q.read(obs.sites[0])]'});
        assert.equal(d.exitCode,0,d.stderr.text);assert.equal(d.observation.phase,'run');
        assert.deepEqual(d.analysis,{ok:true,value:[[10],entry==='p.py'?'abs(x)':'inc(x)']});
        if(entry==='r.rs')assert.match(d.observation.artifact,/^[0-9a-f]{64}$/);
    }
});
