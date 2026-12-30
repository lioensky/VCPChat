'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const pf = '../VCPDistributedServer/Plugin/ProjectForge/';
const {runObserved} = require(pf + 'observeNode');
const {runBash} = require(pf + 'bashRunner');
const {IndexerClient,resolveDefaultBinaryPath} = require(pf + 'indexerClient');
const binaryPath = process.env.PF_SERVICE_BINARY || resolveDefaultBinaryPath();
const script = 'node --test sample.test.js';
const observe = 'lib.js#identity';
const lib = `'use strict';
function identity(x) {
    if (this !== undefined) throw Error('receiver');
    if (x === false) throw Error('expected');
    return x;
}
module.exports = {identity};`;
const source = `'use strict';
const {identity} = require('./lib');
const assert = require('node:assert/strict');
require('node:test')('鲸', async () => {
    let n = 0;
    assert.equal(identity(identity(++n)),1);
    assert.equal(identity(await Promise.resolve(++n)),2);
    assert.equal(identity(...[null, 2]),null);
    assert.throws(() => identity(false), /expected/);
    assert.equal(identity(), undefined);
    const p = Promise.resolve(0);
    assert.equal(identity(p),p);
    for (const v of ['NOT_IN_TRACE', 123, 123]) identity(v);
    if (n === 999) identity(1);
});`;
async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'pf-observe-test-'));
    const root = path.join(dir,'repo');
    const indexer = new IndexerClient({binaryPath});
    t.after(async () => { await indexer.stop(); await fs.rm(dir,{recursive:true,force:true,maxRetries:3}); });
    await fs.mkdir(root);
    await fs.writeFile(path.join(root,'lib.js'),lib);
    await fs.writeFile(path.join(root,'sample.test.js'),source);
    return {root, indexer, script, observe};
}

test('observe: reject arbitrary scripts, directories and missing selectors before spawn', async () => {
    for (const bad of ['node --test ../e.js','node --test a.js && echo','node --test a.js\necho','node --test *.js','node --test -x.js','node --test a.js a.js','node --test --require=hack a.js','node --test a.js$()' ,'node --test a.ts']) {
        await assert.rejects(runObserved({script:bad,observe}), /Bash observe/);
    }
    for (const bad of ['', 'x.js', 'x.js#a.b','../x.js#a']) await assert.rejects(runObserved({script,observe:bad}),/Bash observe/);
    await assert.rejects(runObserved({script,observe,workdir:'other'}),/root only/);
});

test('observe: reject invisible controls in paths before filesystem access, retain Unicode names', async t => {
    const opts = await fixture(t);
    for (const ch of ['\u202e','\u200b','\ufeff','\u2028','\u2029','\u0001']) {
        await assert.rejects(runObserved({...opts,observe:`a${ch}.js#identity`}), /expected project-relative JS\/CJS path/);
    }
    await fs.writeFile(path.join(opts.root,'鲸.cjs'), lib);
    await fs.writeFile(path.join(opts.root, 'sample.test.js'), source.replace('./lib', './鲸.cjs'));
    const result = await runObserved({...opts,observe:'鲸.cjs#identity'}, cmd=>runBash({root:opts.root,script:cmd}));
    assert.equal(result.exitCode,0);
    assert.equal(result.observation.target,'鲸.cjs#identity');
    assert.equal(result.observation.targetLoaded,true);
    assert.ok(result.observation.entry.count > 0);
});

test('observe: verified CJS calls preserve evaluation and identity, no captured values', async t => {
    const opts = await fixture(t);
    const result = await runObserved(opts, cmd => runBash({root:opts.root,script:cmd}));
    assert.equal(result.exitCode,0,result.stdout.text + result.stderr.text);
    const o = result.observation;
    assert.equal(o.status,'recorded');
    assert.equal(o.targetLoaded,true);
    assert.equal(o.hit,8);
    assert.equal(o.entry.count,10,JSON.stringify(o.entry));
    assert.equal(o.entry.outside,0);
    for(const s of o.sites) { assert.equal(s.identity.matched,s.count); assert.equal(s.windows[1],s.count); }
    assert.deepEqual(o.sites.find(s=>s.line===8).outcomes,[{argc:2,shape:'null,number',outcome:'null',count:1}]);
    assert.ok(o.sites.some(s=>s.outcomes.some(a=>a.outcome==='throw')));
    assert.ok(o.sites.some(s=>s.outcomes.some(a=>a.argc===0&&a.outcome==='undefined')));
    assert.equal(o.sites.length,9);
    assert.equal(o.sites.reduce((n,s)=>n+s.count,0),10);
    assert.deepEqual(o.sites.find(s=>s.count===3).shapes, {string:1, number:2});
    assert.equal(o.sites.find(s=>s.line===8).shapes['null,number'],1);
    assert.equal(o.sites.find(s=>!s.count).loaded,true);
    assert.ok(!JSON.stringify(o).includes('NOT_IN_TRACE'));
    assert.equal(await fs.readFile(path.join(opts.root,'sample.test.js'),'utf8'),source);
});

test('observe: stale snapshot fails, missing or interrupted receipt is never zero coverage', async t => {
    const opts = await fixture(t);
    for (const status of ['exited','timed_out']) {
        const {observation} = await runObserved(opts, async () => ({status}));
        assert.equal(observation.status,'unavailable');
    }
    const result = await runObserved(opts, async cmd => {
        await fs.appendFile(path.join(opts.root,'lib.js'),'\n');
        return runBash({root:opts.root,script:cmd});
    });
    assert.notEqual(result.exitCode,0);
    assert.match(result.stdout.text+result.stderr.text,/stale source/);
    assert.equal(result.observation.status,'unavailable');
});

test('observe: public Bash routing requires host authority and preserves test outcome', async t => {
    const service = require(pf + 'ProjectForgeService');
    t.after(() => service.cleanup());
    const {root} = await fixture(t);
    service.initialize({serviceBinaryPath:binaryPath,indexerBinaryPath:binaryPath,dbPath:path.join(path.dirname(root),'db.sqlite'),
        config:{BASH_ENABLED:false},workspaceService:{list:()=>[{id:'demo',alias:'demo',enabled:true,path:root}],getActiveWorkspaceId:()=>'demo'}});
    const projectId = (await service.processToolCall({command:'CreateProject',name:'observe',dir:'.'})).details.project.id;
    const call = (args={},ctx={allowBash:true})=>service.processToolCall({command:'Bash',projectId,script,observe,...args},ctx);
    await assert.rejects(call({allowBash:true},{}),/permission|disabled/i);
    await assert.rejects(call({script:'echo invalid'}),/Bash observe/);
    const r = await call();
    assert.equal(r.details.exitCode,0,r.content[0].text);
    assert.equal(r.details.observation.hit,8);
    assert.match(r.content[0].text,/\[observe\] 8\/9 hit/);
    assert.ok(r.details.truthReceipt);
    await assert.rejects(call({observe:undefined,query:'return 1'}),/requires observe/);
    await assert.rejects(call({probe:'()=>true',allowBash:true},{}),/permission|disabled/i);
    await assert.rejects(call({observe:undefined,probe:'()=>true'}),/requires observe/);
    for (const probe of ['',null,'notAFunction','async ()=>true','() => import("fs")','() => {']) {
        await assert.rejects(call({probe}),/probe/);
    }
    const joined=await call({probe:"({phase,thrown,result})=>phase==='entry'?'in':thrown?'failed':typeof result",
        query:`const u=await q.unit(obs.target); return [obs.versions[u.path]===u.version,obs.entry.samples,
            obs.sites.flatMap(s=>s.samples).filter(x=>x.label==='failed'),Object.isFrozen(obs.entry.samples[0])]`});
    assert.equal(joined.details.exitCode,0,joined.content[0].text);
    assert.deepEqual(joined.details.analysis,{ok:true,value:[true,[{label:'in',count:10}],[{label:'failed',count:1}],true]},joined.content[0].text);
    assert.ok(!JSON.stringify(joined.details.observation).includes('NOT_IN_TRACE'));
    const a=await call({query:`return [Object.isFrozen(obs.sites[0].identity),obs.hit,obs.entry.count,
        (await q.unit('lib.js#identity')).def.name,(await q.read('lib.js')).includes('identity'),Array.isArray(await q.history())]`});
    assert.deepEqual(a.details.analysis,{ok:true,value:[true,8,10,'identity',true,true]},a.content[0].text);
    if (process.env.PROJECTFORGE_Z3_BINARY) {
        const solved=await call({query:`const u=await q.unit(obs.target);
            if(obs.status!=='recorded'||obs.versions[u.path]!==u.version)throw Error('missing observation');
            const r=await q.solve({vars:{n:'Int'},core:true,timeoutMs:1000,
                constraints:[{expr:['=','n',obs.entry.count],at:u.def},['<','n',1]]});
            return [r.status,r.core,r.evidence[0].at===u.def,Object.isFrozen(obs)];`});
        assert.equal(solved.details.exitCode,0);
        assert.deepEqual(solved.details.analysis,{ok:true,value:['unsat',[0,1],true,true]},solved.content[0].text);
    }
    const blocked=await call({query:`q.stageEdit('lib.js',{target:'identity',replace:'other'})`});
    assert.match(blocked.details.analysis.error,/read-only/);
    assert.equal(blocked.details.exitCode,0);
    assert.equal(await fs.readFile(path.join(root,'lib.js'),'utf8'),lib);
    await fs.appendFile(path.join(root,'sample.test.js'),`\nrequire('node:test')('bad',()=>{ throw Error('intentional'); });`);
    const bad = await call({query:'return obs.hit'});
    assert.deepEqual(bad.details.analysis,{ok:true,value:8});
    assert.notEqual(bad.details.exitCode,0);
    assert.match(bad.content[0].text,/intentional/);
    assert.equal(bad.details.observation.status,'recorded');
});

test('observe: isolated multi-worker receipts, no direct sites and re-entry',async t=>{
    const o=await fixture(t);
    await fs.unlink(path.join(o.root,'sample.test.js'));
    for (const n of ['a.cjs','b.mjs']) await fs.writeFile(path.join(o.root,n),`require('node:test')('hit',()=>{ const lib=require('./lib.js'); Reflect.apply(lib.identity,undefined,[1]); });`.replace("require('node:test')", n.endsWith('mjs')?`import {createRequire} from 'node:module';const require=createRequire(import.meta.url); require('node:test')`:"require('node:test')"));
    const r=await runObserved({...o,script:'node --test --test-name-pattern=hit a.cjs b.mjs'},cmd=>runBash({root:o.root,script:cmd}));
    assert.equal(r.exitCode,0,r.stdout.text+r.stderr.text);
    const a=r.observation;
    assert.equal(a.workers,2,JSON.stringify(a)); assert.equal(a.sites.length,0);
    assert.equal(a.entry.outside,2); assert.equal(a.entry.frames.length,2,JSON.stringify(a.entry));
});

test('observe: matched reference is not body entry, wrapper can re-enter twice',async t=>{
    const o=await fixture(t);
    await fs.writeFile(path.join(o.root,'lib.js'),`function identity(x=fail()) { return x; } function fail(){ throw 1; }
const wrapper=x=>identity(x)+identity(x); module.exports={identity,swap(){module.exports.identity=wrapper;}};`);
    await fs.writeFile(path.join(o.root,'sample.test.js'),`const {identity}=require('./lib');
require('node:test')('separate',()=>{try{identity()}catch{};require('./lib').swap(); require('./other')});`);
    await fs.writeFile(path.join(o.root,'other.js'),`const {identity}=require('./lib'); identity(2);`);
    const r=await runObserved(o,cmd=>runBash({root:o.root,script:cmd}));
    assert.equal(r.exitCode,0,r.stdout.text+r.stderr.text);
    const a=r.observation;
    assert.equal(a.entry.count,2,JSON.stringify(a));
    assert.equal(a.sites.find(s=>s.identity.matched)?.windows[0],1);
    assert.equal(a.sites.find(s=>s.identity.different)?.windows['2+'],1);
});

test('probe: detached arguments and result, no getters, target exceptions survive probe faults',async t=>{
    const o=await fixture(t);
    const code=`const {identity}=require('./lib');
const assert=require('node:assert/strict');
require('node:test')('preserve',()=>{
    let reads=0;
    const x={context:[1],get secret(){reads++;throw Error('read')}};
    assert.equal(identity(x),x);
    assert.deepEqual(x.context,[1]);
    assert.equal(reads,0);
    assert.throws(()=>identity(false), /expected/);
    assert.equal(identity(1),1);
});`;
    await fs.writeFile(path.join(o.root,'sample.test.js'),code);
    const probe=`({args,result,thrown,phase})=>{
        if (thrown) throw Error('NOT_IN_TRACE');
        if (!Array.isArray(args[0]?.context)) return {};
        args[0].context[0]=5;
        if (phase==='call') result.context[0]=2;
        return 'has_ctx';
    }`;
    const r=await runObserved({...o,probe},cmd=>runBash({root:o.root,script:cmd}));
    assert.equal(r.exitCode,0,r.stdout.text+r.stderr.text);
    const a=r.observation;
    assert.equal(a.status,'recorded');
    assert.deepEqual(a.entry.samples,[{label:'has_ctx',count:1}]);
    assert.equal(a.entry.probeErrors,2);
    assert.equal(a.entry.probePartial,1);
    assert.equal(a.sites.find(s=>s.outcomes[0]?.outcome==='throw').probeErrors,1);
    assert.deepEqual(a.sites.flatMap(s=>s.samples),a.entry.samples);
    assert.ok(!JSON.stringify(a).includes('NOT_IN_TRACE'));
    assert.equal(await fs.readFile(path.join(o.root,'sample.test.js'),'utf8'),code);
    assert.equal((await runObserved({...o,probe},async()=>({status:'exited'}))).observation.status,'unavailable');
});

test('probe: timeout, undefined vs null, argc and snapshot budget remain distinct',async t=>{
    const o=await fixture(t);
    await fs.writeFile(path.join(o.root,'sample.test.js'),`const {identity}=require('./lib');
        require('node:test')('args',()=>{for(const args of [[undefined],[null],[],[3],Array(40).fill(1)]) identity(...args)});`);
    const probe=`({args,argc,partial})=>{
        if (args[0]===3) for(;;) {}
        if (partial) return argc;
        return !argc?'empty':args[0]===null?'null':typeof args[0];
    }`;
    const r=await runObserved({...o,probe},cmd=>runBash({root:o.root,script:cmd,timeoutMs:5000}));
    assert.equal(r.exitCode,0,r.stdout.text+r.stderr.text);
    assert.equal(r.observation.sites.length,1);
    for(const row of [r.observation.entry,...r.observation.sites]) {
        assert.equal(row.probeErrors,1); assert.equal(row.probePartial,1);
        assert.equal(row.samples.length,4);
        assert.deepEqual(new Map(row.samples.map(x=>[x.label,x.count])),new Map([['undefined',1],['null',1],['empty',1],[40,1]]));
    }
});

test('probe: per worker and merged cap, typed tags, partial and invalid output',async t=>{
    const o=await fixture(t);
    await fs.unlink(path.join(o.root,'sample.test.js'));
    await fs.writeFile(path.join(o.root,'driver.js'),`const {identity}=require('./lib');
        module.exports=start=>{for(let i=0;i<20;i++) identity(i+start)};`);
    for (const start of [0,20]) await fs.writeFile(path.join(o.root,start+'.js'),`require('node:test')('loop',()=>require('./driver')(${start}));`);
    const probe=`({args:[x]})=>x===0?'__proto__':x===1?true:x===2?'true':x===3?Infinity:x===4?'鲸'.repeat(22):x`;
    const r=await runObserved({...o,script:'node --test 0.js 20.js',probe},cmd=>runBash({root:o.root,script:cmd}));
    assert.equal(r.exitCode,0,r.stdout.text+r.stderr.text);
    const a=r.observation;
    assert.equal(a.status,'recorded'); assert.equal(a.workers,2);
    assert.equal(a.sites.length,1);
    for(const s of [a.entry,a.sites[0]]) {
        assert.equal(s.count,40); assert.equal(s.samples.length,16); assert.equal(s.probeErrors,2);
        assert.equal(s.sampleOther,22); assert.equal(s.probeSkipped,0);
        for(const tag of ['__proto__',true,'true']) assert.ok(s.samples.some(v=>v.label===tag));
    }
});
