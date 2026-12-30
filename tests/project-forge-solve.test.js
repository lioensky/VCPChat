'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const pf = '../VCPDistributedServer/Plugin/ProjectForge/';
const { createSolver, compile, receipt } = require(pf+'querySolve');
const binary = process.env.PROJECTFORGE_Z3_BINARY;
const live = { skip:binary ? false : 'set PROJECTFORGE_Z3_BINARY to a trusted absolute Z3 path' };
const spec = { vars:{x:'Int',ok:'Bool'}, constraints:[['<','x',0], 'ok'] };
function mockPluginEnv(t, initial = '') {
    const fs = require('node:fs');
    const file = path.resolve(__dirname, pf, 'config.env');
    const stat = fs.statSync, read = fs.readFileSync;
    let raw = initial, stamp = -1;
    t.mock.method(fs, 'statSync', (p, ...args) => p === file ? {mtimeMs: stamp, size: raw.length} : stat(p, ...args));
    t.mock.method(fs, 'readFileSync', (p, ...args) => p === file ? raw : read(p, ...args));
    return text => { raw = text; stamp--; };
}

function configure(t, value) {
    if (value === undefined) mockPluginEnv(t);
    const key = 'PROJECTFORGE_Z3_BINARY';
    t.after(() => { if (binary === undefined) delete process.env[key]; else process.env[key] = binary; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test('solve: typed QF_LIA only, never interpolate a name, option or program', () => {
    const plan = compile({vars:{exit:'Int'},constraints:[['=', 'exit', -2]]});
    assert.match(plan.script,/\(= v0 \(- 2\)\)/);
    assert.doesNotMatch(plan.script,/exit/);
    for (const bad of [null, {}, {...spec,binary:'z3'}, {...spec,timeoutMs:3001}, {...spec,timeoutMs:0},
        {vars:{'x) (exit)':'Int'},constraints:[true]}, {vars:{constructor:'Int'},constraints:[true]},
        {vars:JSON.parse('{"__proto__":"Int"}'),constraints:[true]}, {...spec,vars:{x:'Real'}},
        {...spec,constraints:[]},{...spec,constraints:Array(129).fill(true)},
        ...['(exit)', ['include','file'], ['+',1,2], ['*','x','x'], ['=','ok',0], ['=',1,2,3],
            ['=',1,0.1], ['=',1,Number.MAX_SAFE_INTEGER+1], ['=', 'x','missing'], ['and',true,'x'],
            Array.from({length:33}).reduce(a=>['not',a],true)].map(x=>({...spec,constraints:[x]}))]) {
        assert.throws(()=>compile(bad),/q\.solve/);
    }
    const constraints = Array(128).fill(['and',['and',true,true],['and',true,['not','ok']]]);
    assert.doesNotThrow(()=>compile({...spec,constraints})); // 128 * 8 = 1024
    constraints[0] = ['not', constraints[0]];
    assert.throws(()=>compile({...spec,constraints}),/budget/);
});

test('solve: missing, duplicate, inaccurate and malformed replies never pass', () => {
    const plan = compile(spec);
    for (const text of ['', 'sat', 'unsat\n(error)', 'unknown', 'sat\n()', 'sat\n((v0 1)(v1 true))',
        'sat\n((v0 (- 1))(v0 true))','sat\n((v0 true)(v1 true))','sat\n((v0 (- 1))(v2 true))',
        'sat\n((v0 (- 1))(v1 true))echo', 'sat\n((v0 (- 1))(v1 true)']) {
        assert.equal(receipt(plan,text).status,'unknown',text);
    }
    assert.deepEqual(receipt(plan,'sat\r\n((v1 true) (v0 (- 2)))'),{status:'sat',model:{x:-2,ok:true}});
    assert.equal(receipt(plan,'sat\n((v0 (- 9007199254740993))(v1 true))').model.x,'-9007199254740993');
    assert.deepEqual(receipt(plan,'unsat\n'),{status:'unsat'});
});

test('solve: explicit opt-in, no PATH fallback, missing binary and limits fail closed', async t => {
    configure(t, undefined);
    const s = createSolver(); t.after(()=>s.dispose());
    assert.equal((await s.solve(spec)).reason,'not-configured');
    process.env.PROJECTFORGE_Z3_BINARY = 'z3';
    assert.equal((await s.solve(spec)).reason,'invalid-binary-path');
    process.env.PROJECTFORGE_Z3_BINARY = path.resolve(__dirname,'does-not-exist-z3.exe');
    assert.equal((await s.solve(spec)).status,'unknown');
    for(let i=3;i<16;i++) await s.solve(spec);
    assert.equal((await s.solve(spec)).reason,'call-limit');
    const expired = createSolver({deadlineAt:Date.now()-1});
    assert.equal((await expired.solve(spec)).reason,'timeout'); expired.dispose();
});

test('solve: live linear integer and boolean models, unsat, constants and exact large integers', live, async t => {
    const s = createSolver(); t.after(()=>s.dispose());
    const r = await s.solve({...spec,timeoutMs:1000,constraints:[...spec.constraints,['=', ['+', ['*',-3,'x'],2],8],['!=','x',1],['or',['not','ok'],['>=',0,'x']]]});
    assert.deepEqual(r,{status:'sat',model:{x:-2,ok:true}});
    assert.deepEqual(await s.solve({...spec,constraints:[...spec.constraints,['>=','x',0]]}),{status:'unsat'});
    assert.deepEqual(await s.solve({vars:{},constraints:[true]}),{status:'sat',model:{}});
    assert.deepEqual(await s.solve({vars:{x:'Int'},constraints:[['=', 'x',['+',Number.MAX_SAFE_INTEGER,2]]]}),{status:'sat',model:{x:'9007199254740993'}});
});

test('solve: live concurrency cap, disposal, abort and subsequent reuse',live,async t=>{
    const ac = new AbortController();
    const a=createSolver({signal:ac.signal}), b=createSolver(), c=createSolver();
    t.after(()=>{ a.dispose(); b.dispose(); c.dispose(); });
    const one=a.solve(spec), two=b.solve(spec), three=c.solve(spec);
    ac.abort(); b.dispose();
    assert.equal((await three).reason,'busy');
    assert.equal((await one).reason,'cancelled');
    assert.equal((await two).reason,'cancelled');
    const limited = await c.solve({...spec,timeoutMs:1});
    assert.ok(['sat','unknown'].includes(limited.status)); // a very fast solver can win the race
    assert.equal((await c.solve(spec)).status,'sat');
});

const { runQuery, disposeWarmWorker } = require(pf+'queryRunner');
const root = path.resolve(__dirname, '..');
const invoke = (code, options={}) => runQuery({root,code,...options});
test.after(() => disposeWarmWorker());

test('solve RPC: opt-in, closed input, step and response budgets',async t=>{
    configure(t, undefined);
    const expr = `q.solve(${JSON.stringify(spec)})`;
    assert.deepEqual(await invoke(`return [typeof q.solve,await ${expr},q.stagedEdits().count]`),
        ['function',{status:'unknown',reason:'not-configured'},0]);
    assert.equal(await invoke(`return (await q.read('VCPDistributedServer/Plugin/ProjectForge/querySolve.js:1')).trim()`),"'use strict';");
    await assert.rejects(invoke(`return q.solve({vars:{},constraints:[true],binary:'anything'})`),/expected .*vars/);
    await assert.rejects(invoke(`return q.solve({},'extra')`),/expected one/);
    await assert.rejects(invoke(`return q.solve({vars:{},constraints:['a'.repeat(65536)]})`),/64 KiB/);
    await assert.rejects(invoke(`await ${expr};return ${expr}`,{limits:{maxPrimitiveSteps:1}}),/step limit|STEP_LIMIT/i);
    await assert.rejects(invoke(`return ${expr}`,{limits:{maxTotalBytes:2}}),/cumulative read budget/);
});

test('solve RPC: live same-query source fact, constraints and isolated observation',live,async()=>{
    const value = await invoke(`
        const str = await q.read('VCPDistributedServer/Plugin/ProjectForge/bashRunner.js');
        const limit = Number(str.match(/const MAX_TIMEOUT_MS = ([0-9_]+);/)[1].replaceAll('_',''));
        const solve = op => q.solve({vars:{t:'Int'},timeoutMs:1000,
            constraints:[['>=','t',1],['<=','t',limit],[op,'t',limit]]});
        const a=await solve('='),b=await solve('>');
        return [a.status,a.model.t===limit,b.status,q.stagedEdits().count];`);
    assert.deepEqual(value,['sat',true,'unsat',0]);
    const observation = {hit:3};
    assert.deepEqual(await invoke(`return q.solve({vars:{hits:'Int'},constraints:[['=','hits',obs.hit]],timeoutMs:1000})`,{observation}),
        {status:'sat',model:{hits:3}});
    await assert.rejects(invoke(`q.stageEdit('x',{target:'a',replace:'b'})`,{observation}),/read-only/);
});

const rich = {vars:{n:'Int', flag:'Bool'}, constraints:[['>=','n',0],['<=','n',100]], timeoutMs:1200};
test('solve: strict grouped and objective inputs; budgets are shared, not per case',()=>{
    for(const extra of [{core:1},{cases:[]},{cases:[1]},{cases:[[]]},{cases:Array(17).fill([true])},
        {cases:[[1]]},{cases:[['missing']]},{cases:[Array(127).fill(true)]},
        {cases:[Array(126).fill(['and',['and',true,true],['and',true,['not',['not',true]]]])]},
        {minimize:'flag'},{maximize:'missing'},{minimize:'n',maximize:'n'},{minimize:['ite','n',1,0]},
        {maximize:['ite',true,1,false]},{minimize:['ite',true,0]},{minimize:['*','n','n']}])
        assert.throws(()=>compile({...rich,...extra}),/q\.solve/);
    const p=compile({...rich,core:true});
    for (const bad of ['unsat','unsat\n()','unsat\n(a0 a0)','unsat\n(a2)','unsat\n(a0) extra'])
        assert.equal(receipt(p,bad).status,'unknown',bad);
});

test('solve: incremental base + cases, original indices, no sticky assertions, ite and optima',live,async t=>{
    const s=createSolver(); t.after(()=>s.dispose());
    const cases=[[['<','n',0]],['flag',['>=','n',7]],[['not','flag'],['>=','n',9]],[['>','n',100]]];
    const r=await s.solve({...rich,cases,core:true,minimize:['ite','flag',['+',3,'n'],'n']});
    assert.equal(r.status,'batch',JSON.stringify(r));
    assert.deepEqual(r.results,[{status:'unsat',core:[0,2]},
        {status:'sat',model:{n:7,flag:true},optimum:10},
        {status:'sat',model:{n:9,flag:false},optimum:9},{status:'unsat',core:[1,2]}]);
    const neg=await s.solve({vars:{n:'Int'},constraints:[['<=','n',-9]],maximize:'n',timeoutMs:1200});
    assert.deepEqual(neg,{status:'sat',model:{n:-9},optimum:-9});
    const huge=await s.solve({...rich,maximize:['+',Number.MAX_SAFE_INTEGER,'n']});
    assert.equal(huge.optimum,'9007199254741091');
    const unbounded=await s.solve({vars:{n:'Int'},constraints:[true],minimize:'n',timeoutMs:1200});
    assert.equal(unbounded.status,'unknown'); assert.equal('optimum' in unbounded,false);
    assert.deepEqual(await s.solve({vars:{},constraints:[true,false],core:true}),{status:'unsat',core:[1]});
    assert.deepEqual(await s.solve({vars:{},constraints:[true],cases:[[false],[true]]}),
        {status:'batch',results:[{status:'unsat'},{status:'sat',model:{}}]});
    assert.equal((await s.solve({...rich,cases:Array(7).fill([true])})).reason,'call-limit');
});

test('solve: plugin config fallback, process override and live reload', async t => {
    const key = 'PROJECTFORGE_Z3_BINARY';
    configure(t, '   ');
    const update = mockPluginEnv(t, `${key}="relative"`);
    const solver = createSolver(); t.after(() => solver.dispose());
    assert.equal((await solver.solve(spec)).reason, 'invalid-binary-path');
    update('');
    assert.equal((await solver.solve(spec)).reason, 'not-configured');
    process.env[key] = 'relative';
    assert.equal((await solver.solve(spec)).reason, 'invalid-binary-path');
});
