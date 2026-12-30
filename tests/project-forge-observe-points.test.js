'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const pf = '../VCPDistributedServer/Plugin/ProjectForge/';
const {parseSelection, locatePoints, pointEdits} = require(pf+'observePoints');
const hash = s => require('node:crypto').createHash('sha256').update(s).digest('hex');
const span = (s,part) => {
    const i = Buffer.from(s).indexOf(part);
    assert.ok(i>=0,part);
    return [i,i+Buffer.byteLength(part)];
};
const file='lib.js', target=file+'#pick';
async function tmp(t) {
    const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pf-points-')));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
    return root;
}

test('points protocol: closed JSON selection; plain selectors unaffected',()=>{
    assert.equal(parseSelection(target),null);
    const s={target,version:hash(''),points:[[2,3]]};
    assert.equal(parseSelection(JSON.stringify(s)).window.before,8);
    for(const bad of [{points:[]},{points:[[1,2],[1,2]]},{points:[[0,1.1]]},{points:[[3,2]]},{points:Array.from({length:17},(_,i)=>[i,i+1])},
        {version:'abc'},{window:{after:17}},{window:{keys:0}},{window:{limit:5}},{window:{state:{}}},{script:'bad'}])
        assert.throws(()=>parseSelection(JSON.stringify({...s,...bad})),/points/);
    assert.throws(()=>parseSelection('{'),/JSON/);
});

test('points: byte-accurate nested value taps keep receiver, getter, identity, short circuit and thrown value',async t=>{
    const root=await tmp(t),prefix='\ufeff// 🐳\r\n',body='function pick(o) { if (o.ok && o.鲸()) return o.val; return o; }';
    const src=prefix+body,version=hash(src),[start,end]=span(src,body);
    const unit={path:file,version,def:{start,end}};
    await fs.writeFile(path.join(root,file),src);
    const pts=['o.ok','o.ok && o.鲸()','o.鲸()','o.val'].map(x=>span(src,x));
    const check=points=>locatePoints(root,file,unit,{version,points});
    const found=await check(pts);
    const edits=pointEdits(found,'tap');
    let raw=Buffer.from(src);
    for(const [a,b,s] of edits.reverse()) raw=Buffer.concat([raw.subarray(0,a),Buffer.from(s),raw.subarray(b)]);
    const calls=[],pick=Function('tap',raw+';return pick')((id,v)=>{calls.push(id);return v;});
    let n=0;const o={ok:false,鲸(){return this===o;},get val(){n++;return -0;}};
    assert.equal(pick(o),o);assert.deepEqual(calls,[0,1]);calls.length=0;
    o.ok=true;assert.ok(Object.is(pick(o),-0));assert.equal(n,1);assert.deepEqual(calls,[0,2,1,3]);
    calls.length=0;o.鲸=()=>{throw o;};assert.throws(()=>pick(o),v=>v===o);assert.deepEqual(calls,[0]);
    await assert.rejects(check([[0,1]]),/outside/);
    await assert.rejects(check([[pts[2][0]+3,pts[2][1]]]),/split/);
    await assert.rejects(check([span(src,'ok &&')]),/exact/);
    await fs.appendFile(path.join(root,file),' ');await assert.rejects(check(pts),/stale/);
});

test('points: refuse references, inferred names, optional chains and nested scopes',async t=>{
    const root=await tmp(t);
    for(const [body,expr] of [['return a.f();','a.f'],['return delete a.v;','a.v'],['return typeof missing;','missing'],
        ['const f=()=>1;','()=>1'],['a.v++;','a.v'],['return a?.v.f();','a?.v'],['function inner(){return a.v;}','a.v'],['return a.x=2;','a.x']]) {
        const src=`function pick(a){${body}}`,version=hash(src);
        await fs.writeFile(path.join(root,file),src);
        await assert.rejects(locatePoints(root,file,{path:file,version,def:{start:0,end:src.length}},
            {version,points:[span(src,expr)]}),/unsafe|exact/,body);
    }
});

const {runObserved,formatObservation}=require(pf+'observeNode');
const {runBash}=require(pf+'bashRunner');
const {IndexerClient,resolveDefaultBinaryPath}=require(pf+'indexerClient');
const binaryPath=process.env.PF_SERVICE_BINARY||resolveDefaultBinaryPath();
async function rig(t,body,src='function pick(o){return o.x;}\nmodule.exports=pick;',expr='o.x',name=file) {
    const indexer=new IndexerClient({binaryPath});
    t.after(()=>indexer.stop());
    const dir=await tmp(t),root=path.join(dir,'repo');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root,name),src);
    await fs.writeFile(path.join(root,'case.cjs'),`require('node:test')('check',async()=>{const assert=require('node:assert/strict');${body}});`);
    const spec={target:name+'#pick',version:hash(src),points:[span(src,expr)]};
    const opts={root,indexer,script:'node --test case.cjs',observe:JSON.stringify(spec)};
    const run=async(probe,window,extra={})=>{
        const result=await runObserved({...opts,probe,observe:JSON.stringify({...spec,window}),...extra},script=>runBash({root,script}));
        assert.equal(result.exitCode,0,result.stdout.text+result.stderr.text);
        assert.equal(result.observation.status,'recorded',JSON.stringify(result.observation));
        return result.observation;
    };
    return {dir,root,run,spec,opts};
}
test('points: typed histories, overlapping triggers, retained windows, multiworker isolation and bounds',async t=>{
    const {root,run}=await rig(t,`const pick=require('./lib');for(const x of [[1,2],['1',2],[1,2],[1,2],['1',3],[1,4]])assert.equal(pick({x}),x);`);
    await fs.copyFile(path.join(root,'case.cjs'),path.join(root,'b.cjs'));
    const probe=`({phase,id,result:[key,label]})=>({key,label,trigger:h=>phase==='point'&&id===0&&label===2&&h.at(-1)?.label===2})`;
    const o=await run(probe,{before:1,after:1},{script:'node --test case.cjs b.cjs'});
    assert.equal(o.mode,'points');assert.equal(o.incomplete,false);assert.equal(o.sites[0].count,12);
    assert.match(formatObservation(o),/values=12/);
    assert.equal(o.traces.length,2);
    for(const r of o.traces) {
        assert.equal(r.accepted,6); assert.equal(r.fires,2);
        assert.deepEqual(r.windows.map(w=>[w.key,w.before[0].seq,w.event.seq,w.after[0].seq]),[[1,1,3,4],[1,3,4,6]]);
    }
    const [r]=(await run(probe,{before:1,after:4,keys:1,limit:1})).traces;
    assert.equal(r.overflow,2);assert.equal(r.suppressed,1);assert.ok(r.windows[0].shortAfter&&r.incomplete);
});
test('points: partial, error and timeout break histories; no getter evaluation or value leak',async t=>{
    const {run}=await rig(t,`const pick=require('./lib');let n=0;for(const x of [2,{get secret(){n++;return 'PRIVATE'}},2,3,2,4,2])assert.equal(pick({x}),x);assert.equal(n,0);`);
    const [r]=(await run(`({result:x})=>{if(x===3)throw Error('PRIVATE');if(x===4)for(;;){};return {key:true,label:x,trigger:h=>h.at(-1)?.label===2}}`)).traces;
    assert.deepEqual([r.partial,r.errors,r.accepted,r.fires,r.incomplete],[1,2,4,0,true]);
    assert.ok(!JSON.stringify(r).includes('PRIVATE'));
    const [s]=(await run(`()=>({key:0,label:1,trigger:()=>({})})`)).traces;
    assert.equal(s.errors,6);assert.equal(s.accepted,0);
});
test('points: ESM named function, zero values after short circuit or throw, non-JSON numbers',async t=>{
    const src=`export function pick(o){return o && o.x;}`;
    const {run}=await rig(t,`const {pick}=await import('./lib.mjs');assert.equal(pick(null),null);assert.throws(()=>pick({get x(){throw Error('boom')}}));for(const x of [-0,NaN,Infinity,-Infinity])assert.ok(Object.is(pick({x}),x));`,src,'o.x','lib.mjs');
    const o=await run(`({result:x})=>Object.is(x,-0)?'negzero':String(x)`,{before:0,after:0,limit:4});
    assert.deepEqual([o.hit,o.sites[0].count,o.sites[0].truthy],[1,4,2]);
    assert.deepEqual(o.traces[0].windows.map(w=>w.event.label),['negzero','NaN','Infinity','-Infinity']);
});
test('points: not loaded, errors trip probe cap, stale SHA before launch and during loading',async t=>{
    const {run,root,opts,spec}=await rig(t,'');
    const empty=await run();assert.equal(empty.targetLoaded,false);assert.ok(empty.incomplete);
    await fs.writeFile(path.join(root,'case.cjs'),`const pick=require('./lib');for(let i=0;i<40;i++)pick({x:i});`);
    const stats=await run();assert.equal(stats.sites[0].count,40);assert.equal(stats.incomplete,false);
    const [r]=(await run('()=>null')).traces;
    assert.deepEqual([r.errors,r.skipped,r.total],[16,24,40]);
    await assert.rejects(runObserved({...opts,observe:JSON.stringify({...spec,version:hash('')})}),/snapshot mismatch/);
    const stale=await runObserved(opts,async script=>{await fs.appendFile(path.join(root,file),' ');return runBash({root,script});});
    assert.notEqual(stale.exitCode,0);assert.equal(stale.observation.status,'unavailable');
});
test('points: public Bash keeps frozen obs in read-only Query, no edits or implicit permission',async t=>{
    const service=require(pf+'ProjectForgeService');t.after(()=>service.cleanup());
    const {dir,root,opts}=await rig(t,`const pick=require('./lib');assert.equal(pick({x:7}),7);`);
    service.initialize({serviceBinaryPath:binaryPath,indexerBinaryPath:binaryPath,dbPath:path.join(dir,'db.sqlite'),config:{BASH_ENABLED:false},workspaceService:{list:()=>[{id:'demo',alias:'demo',enabled:true,path:root}],getActiveWorkspaceId:()=>'demo'}});
    const projectId=(await service.processToolCall({command:'CreateProject',name:'points',dir:'.'})).details.project.id;
    const call=(query,ctx={allowBash:true})=>service.processToolCall({command:'Bash',projectId,script:opts.script,observe:opts.observe,probe:'({result})=>result===7',query},ctx);
    await assert.rejects(call('return 0',{}),/permission|disabled/i);
    const o=await call('const u=await q.unit(obs.target);const e=obs.traces[0].windows[0].event,s=obs.sites[e.id];let refused=false;try{await q.read({...s})}catch{refused=true}return [Object.isFrozen(e),e.label,u.version===obs.versions[u.path],obs.mode,await q.read(s),refused]');
    assert.deepEqual(o.details.analysis,{ok:true,value:[true,true,true,'points','o.x',true]},o.content[0].text);
    assert.match((await call(`q.stageEdit('lib.js',{target:'pick',replace:'other'})`)).details.analysis.error,/read-only/);
});

test('points: corrupted worker cannot fabricate out-of-budget, conflicting or out-of-order windows',async t=>{
    const {collectPoints}=require(pf+'observeWindow');
    const root=await tmp(t),w={before:2,after:1,limit:2,keys:1};
    const plan={files:[{path:file,version:hash(''),points:[{id:0}]}],tests:['sample.js'],target,probe:'true',window:w};
    const e=seq=>({seq,id:0,label:'tag'});
    const base={failed:false,loaded:[file],points:{rows:[{count:1025,truthy:0}],total:1025,accepted:1024,partial:0,skipped:1,errors:0,overflow:0,fires:2,suppressed:0,
        windows:[{key:1,before:[e(1)],event:e(2),after:[e(3)]},{key:1,before:[e(1),e(2)],event:e(3),after:[]}]}};
    async function check(change){const v=structuredClone(base);change?.(v.points);await fs.writeFile(path.join(root,'trace-0.json'),JSON.stringify(v));return collectPoints(root,plan,x=>x===1||x==='tag');}
    assert.equal((await check()).incomplete,true);
    for(const change of [r=>r.windows[1].event.seq=1025,r=>r.windows[1].event.label=1,r=>r.windows[0].before[0].seq=2,r=>r.skipped=0,r=>r.windows[1].event.id=1])
        await assert.rejects(check(change),/invalid point/);
});
