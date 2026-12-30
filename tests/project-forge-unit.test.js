'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUnitStore, verifyUnitPreview, parseSnippetOption, buildLineIndex, extractNodeSnippet, MAX_SNIPPET_LINE_CHARS, MAX_NODE_SPAN_LINES } = require('../VCPDistributedServer/Plugin/ProjectForge/queryUnit');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const exe = 'projectforge_indexer' + (process.platform === 'win32' ? '.exe' : '');
const target = path.resolve(__dirname, '../rust_projectforge_indexer/target');
const binary = process.env.PF_SERVICE_BINARY || ['debug', 'release'].map(p => path.join(target, p, exe)).find(p => fs.existsSync(p))
    || require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient').resolveDefaultBinaryPath();

async function fixture(t, files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-unit-'));
    const root = path.join(dir, 'repo');
    fs.mkdirSync(root);
    t.after(async () => {
        await forge._test.resetForTests();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    for (const [name, text] of Object.entries(files)) {
        const full = path.join(root, name);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
    }
    const ws = { id: 'unit', alias: 'unit', path: root, enabled: true };
    await forge._test.resetForTests();
    forge.initialize({ dbPath: path.join(dir, 'unit.db'), serviceBinaryPath: binary,
        workspaceService: { list: () => [ws], getActiveWorkspaceId: () => ws.id } });
    const made = await forge.processToolCall({ command: 'CreateProject', name: 'unit', workspace: ws.alias, maid: 'test' });
    const projectId = made.details.project.id;
    const run = async (command, args) => (await forge.processToolCall({ command, projectId, maid: 'test', ...args })).details;
    return {
        read: name => fs.readFileSync(path.join(root, name), 'utf8'),
        external: (name, source) => fs.writeFileSync(path.join(root, name), source),
        query: (code, extra) => run('Query', { code, ...(extra || {}) }),
        receipt: (command, args) => forge.processToolCall({ command, projectId, maid: 'test', ...args }),
        commit: capsuleId => run('EditCode', { capsuleId, reason: 'test structural node edits' }),
        revert: batchId => run('Rollback', { batch: `b${batchId}`, reason: 'undo test' }),
    };
}

test('graph bridge: raw endpoints, duplicates and positional routes without preload execution',async t=>{
    const files={'main.js':"// 🐳\r\nipcMain.handle('a',async(e,x)=>({ok:true}));",
        'preload.js':"throw Error('never run'); contextBridge.exposeInMainWorld('api',{load:x=>ipcRenderer.invoke('a',x)})",
        'page.js':"async function f(){const v=await window.api.load({a:1});return v.ok}",
        'other.js':"ipcMain.handle('b',()=>1);ipcMain.handle('b',()=>2)"};
    const f=await fixture(t,files);
    const {value:[a,b]}=await f.query("const g=await q.graph();return [await g.bridge('a'),await g.bridge('b')]");
    assert.deepEqual(a.issues,[]);assert.equal(a.routes[0].mapping,'positional');
    const h=a.handlers[0];assert.equal(Buffer.from(files[h.path]).subarray(h.callback.start,h.callback.end).toString(),'async(e,x)=>({ok:true})');
    assert.equal(h.params[1].name,'x');assert.match(h.version,/^[a-f0-9]{64}$/);
    assert.ok(b.issues.includes('multiple-handlers'));
});

const input = `\uFEFFimport { run as f } from './planner.js';
function compact(flag) {
    // 🐳 不能改 plan = f(0)
    let plan = null;
    plan = f('甲', /* keep */);
    if (flag) { plan = f(g(1, 2)); }
    { let plan; plan = f(3); }
    { const f = () => 42; plan = f(4); }
    function sub() { plan = f(5); }
    return plan;
}`.replace(/\n/g, '\r\n');
const select = `
    const u = await q.unit('a.js#compact');
    const plan = u.bindings.find(b => b.top && b.name === 'plan');
    const ids = new Set(plan.writes.map(w => w.call));
    const calls = u.calls.filter(c => ids.has(c.id) && c.import === './planner.js#run');
`;

test('unit: binding + import identity -> multi-file capsule -> exact rollback', async t => {
    const other = 'function sample() { return ping(); }\n';
    const f = await fixture(t, { 'a.js': input, 'b.js': other });
    const result = await f.query(select + `
        for (const c of calls) q.stageEdit(c, { appendArg: 'flag' });
        const v = await q.unit('b.js#sample');
        q.stageEdit(v.calls[0], { wrap: ['watch(', ')'] });
        return [plan.writes.length, calls.length, q.stagedEdits().count];`);
    assert.deepEqual(result.value, [4, 2, 3]);
    assert.ok(result.capsule, result.capsuleError);
    assert.equal(result.capsule.fileCount, 2);
    assert.equal(f.read('a.js'), input);
    assert.equal(f.read('b.js'), other);
    const { capsuleId } = result.capsule;
    const done = await f.commit(capsuleId);
    assert.equal(f.read('a.js'), input.replace('/* keep */)', '/* keep */flag)').replace('g(1, 2))', 'g(1, 2), flag)'));
    assert.equal(f.read('b.js'), other.replace('ping()', 'watch(ping())'));
    await assert.rejects(() => f.commit(capsuleId), /不存在|已过期|已消费/);
    await f.revert(done.batchId);
    assert.equal(f.read('a.js'), input);
    assert.equal(f.read('b.js'), other);
});

test('unit: copied handles, overlap, mixed edit modes and invalid syntax cannot stage a usable capsule', async t => {
    const f = await fixture(t, { 'a.js': input });
    const one = `q.stageEdit(calls[0], { replace: 'f(1)' });`;
    await assert.rejects(() => f.query(select + `q.stageEdit({...calls[0]}, { replace: 'x' });`), /original q.unit node/);
    await assert.rejects(() => f.query(select + one + one + 'return 1;'), /overlap/);
    await assert.rejects(() => f.query(select + one + `q.stageEdit('a.js', {target:'null', replace:'0'}); return 1;`), /mix node/);
    const bad = await f.query(select + `q.stageEdit(calls[0], { replace: 'f(' }); return 1;`);
    assert.ok(bad.capsuleError);
    assert.equal(bad.capsule, undefined);
    assert.equal(f.read('a.js'), input);
});

test('unit: stale input, unknown handles and divergent native preview fail closed', () => {
    const s = createUnitStore();
    const reg = text => s.register('a.js', Buffer.from(text), { calls: [{start:0,end:3,args:[]}], bindings:[], returns:[] });
    const u = reg('f()');
    const cap = s.compile({ count: 1, edits: [{ op:'node', handle:u.calls[0].handle, action:'wrap', value:['x(',')'] }] });
    const preview = { ...cap.plan[0], filePath:'a.js' };
    verifyUnitPreview(cap, [preview]);
    assert.throws(() => verifyUnitPreview(cap, []), /file mismatch/);
    assert.throws(() => verifyUnitPreview(cap, [{...preview, beforeHash:'stale'}]), /stale/);
    assert.throws(() => verifyUnitPreview(cap, [{...preview, afterHash:'other'}]), /byte mismatch/);
    assert.throws(() => reg('g()'), /stale/);
    s.clear();
    assert.throws(() => s.compile(cap), /unknown node/);
});

test('unit: argument and return spans, then external file drift blocks the entire batch', async t => {
    const source = 'function task() { return ping(1, /* 中 */ 2); }\n';
    const f = await fixture(t, { 'a.js': source, 'b.js': source });
    const code = `
        for (const file of ['a.js', 'b.js']) {
            const u = await q.unit(file + '#task');
            q.stageEdit(u.calls[0].args[1], { replace: '3' });
            q.stageEdit(u.returns[0], { insertBefore: '/* before */ ' });
            q.stageEdit(u.returns[0], { insertAfter: ' /* after */' });
        }
        return q.stagedEdits().count;`;
    const first = await f.query(code);
    assert.equal(first.value, 6);
    const done = await f.commit(first.capsule.capsuleId);
    const expected = 'function task() { /* before */ return ping(1, /* 中 */ 3); /* after */ }\n';
    for (const file of ['a.js', 'b.js']) assert.equal(f.read(file), expected);
    await f.revert(done.batchId);
    const next = await f.query(code);
    const id = next.capsule.capsuleId;
    const drift = source.replace('ping', 'pong');
    f.external('b.js', drift);
    const rejected = await f.commit(id).then(r => r.status, e => e.message);
    assert.notEqual(rejected, 'ok');
    assert.equal(f.read('b.js'), drift);
    assert.equal(f.read('a.js'), source);
});


test('unit V2: TypeScript + TSX cross-file barrel/NodeNext refactor -> exact rollback', async t => {
    const coreTs = `export async function plan(input: string, limit?: number): Promise<number> {\n    return input.length + (limit ?? 0);\n}\n`;
    const barrelTs = `export { plan as runPlan } from './core.js';\n`;
    const consumerTs = [
        `import type { Plan } from './types';`,
        `import * as api from './barrel.js';`,
        `import { runPlan as go } from './barrel.js';`,
        ``,
        `export class Worker {`,
        `    async execute(name: string, extra?: Plan): Promise<number> {`,
        `        let out: number = 0;`,
        `        out = await go<string>(name) as number;`,
        `        const alt = await api.runPlan(name, 2);`,
        `        return out + alt;`,
        `    }`,
        `}`,
        ``,
    ].join('\n');
    const cardTsx = [
        `const { runPlan: clean } = require('./barrel');`,
        `export function Card({ label }: { label: string }) {`,
        `    const count = clean(label);`,
        `    return <section data-label={label}>{count}</section>;`,
        `}`,
        ``,
    ].join('\n');
    const decoyTs = `function plan(x: string) { return x.length; }\nexport const decoy = plan('keep');\n`;

    const f = await fixture(t, {
        'src/core.ts': coreTs,
        'src/barrel.ts': barrelTs,
        'src/consumer.ts': consumerTs,
        'src/Card.tsx': cardTsx,
        'src/decoy.ts': decoyTs,
    });

    const res = await f.query(`
        const uDef = await q.unit('src/core.ts#plan');
        const uExec = await q.unit('src/consumer.ts#Worker.execute');
        const callers = await q.unitCallers('src/core.ts#plan');
        q.stageEdit(uDef.def, { appendParam: 'traceId?: string' });
        for (const c of callers.calls) {
            q.stageEdit(c, { appendArg: "'t1'" });
        }
        return {
            lang: uDef.lang,
            defQualified: uDef.def.qualified,
            paramNames: uDef.def.params.map(p => p.name),
            hasTypeImportBinding: uExec.bindings.some(b => b.name === 'Plan'),
            callerFiles: callers.files.map(x => x.path).sort(),
            callerCount: callers.calls.length,
            staged: q.stagedEdits().count,
        };
    `);

    assert.equal(res.value.lang, 'typescript');
    assert.equal(res.value.defQualified, 'plan');
    assert.deepEqual(res.value.paramNames, ['input', 'limit']);
    assert.equal(res.value.hasTypeImportBinding, false);
    assert.deepEqual(res.value.callerFiles, ['src/Card.tsx', 'src/consumer.ts']);
    assert.equal(res.value.callerCount, 3);
    assert.equal(res.value.staged, 4);
    assert.ok(res.capsule, res.capsuleError);
    assert.equal(res.capsule.fileCount, 3);

    const done = await f.commit(res.capsule.capsuleId);
    assert.equal(
        f.read('src/core.ts'),
        coreTs.replace('limit?: number)', 'limit?: number, traceId?: string)'),
    );
    assert.equal(
        f.read('src/consumer.ts'),
        consumerTs
            .replace('go<string>(name)', "go<string>(name, 't1')")
            .replace('api.runPlan(name, 2)', "api.runPlan(name, 2, 't1')"),
    );
    assert.equal(
        f.read('src/Card.tsx'),
        cardTsx.replace('clean(label)', "clean(label, 't1')"),
    );
    assert.equal(f.read('src/decoy.ts'), decoyTs);

    await f.revert(done.batchId);
    assert.equal(f.read('src/core.ts'), coreTs);
    assert.equal(f.read('src/consumer.ts'), consumerTs);
    assert.equal(f.read('src/Card.tsx'), cardTsx);
    assert.equal(f.read('src/decoy.ts'), decoyTs);
});

test('unit V2: Python cross-file __init__ re-export + LEGB/global/nonlocal -> exact rollback', async t => {
    const implPy = `def compute(a: int, b: int = 1) -> int:\n    return a + b\n`;
    const initPy = `from .impl import compute as calc\n`;
    const servicePy = [
        `from . import calc as fn`,
        ``,
        `counter = 0`,
        ``,
        `class Service:`,
        `    def work(self, x: int) -> int:`,
        `        global counter`,
        `        plan = fn(x, 2)`,
        `        counter = plan + 1`,
        `        return counter`,
        ``,
    ].join('\n');
    const decoyPy = `def compute(z):\n    return z\n\nout = compute(9)\n`;

    const f = await fixture(t, {
        'pkg/impl.py': implPy,
        'pkg/__init__.py': initPy,
        'pkg/service.py': servicePy,
        'pkg/decoy.py': decoyPy,
    });

    const res = await f.query(`
        const uDef = await q.unit('pkg/impl.py#compute');
        const uWork = await q.unit('pkg/service.py#Service.work');
        const callers = await q.unitCallers('pkg/impl.py#compute');
        q.stageEdit(uDef.def, { appendParam: 'debug: bool = False' });
        for (const c of callers.calls) {
            q.stageEdit(c, { appendArg: 'True' });
        }
        const counter = uWork.bindings.find(b => b.name === 'counter');
        return {
            lang: uDef.lang,
            params: uDef.def.params.map(p => p.name),
            counterTop: counter?.top,
            counterWrites: counter?.writes?.length,
            callerFiles: callers.files.map(x => x.path),
            callerCount: callers.calls.length,
        };
    `);

    assert.equal(res.value.lang, 'python');
    assert.deepEqual(res.value.params, ['a', 'b']);
    assert.equal(res.value.counterTop, false);
    assert.equal(res.value.counterWrites, 1);
    assert.deepEqual(res.value.callerFiles, ['pkg/service.py']);
    assert.equal(res.value.callerCount, 1);
    assert.ok(res.capsule, res.capsuleError);

    const done = await f.commit(res.capsule.capsuleId);
    assert.equal(
        f.read('pkg/impl.py'),
        implPy.replace('b: int = 1)', 'b: int = 1, debug: bool = False)'),
    );
    assert.equal(
        f.read('pkg/service.py'),
        servicePy.replace('fn(x, 2)', 'fn(x, 2, True)'),
    );
    assert.equal(f.read('pkg/decoy.py'), decoyPy);

    await f.revert(done.batchId);
    assert.equal(f.read('pkg/impl.py'), implPy);
    assert.equal(f.read('pkg/service.py'), servicePy);
});

test('unit V2: Rust cross-file pub use + sequential let shadow + impl method + tail return -> exact rollback', async t => {
    const mathRs = `pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n`;
    const libRs = `pub mod math;\npub mod app;\npub mod other;\npub use math::add as sum;\n`;
    const appRs = [
        `use crate::sum;`,
        ``,
        `pub struct Worker;`,
        `impl Worker {`,
        `    pub fn run(&self, x: i32) -> Result<i32, ()> {`,
        `        let v = 1;`,
        `        let v = sum(v, x);`,
        `        Ok(v)`,
        `    }`,
        `}`,
        ``,
    ].join('\n');
    const otherRs = `fn add(a: i32) -> i32 { a }\npub fn keep() -> i32 { add(7) }\n`;

    const f = await fixture(t, {
        'src/math.rs': mathRs,
        'src/lib.rs': libRs,
        'src/app.rs': appRs,
        'src/other.rs': otherRs,
    });

    const res = await f.query(`
        const uDef = await q.unit('src/math.rs#add');
        const uRun = await q.unit('src/app.rs#Worker::run');
        const callers = await q.unitCallers('src/math.rs#add');
        q.stageEdit(uDef.def, { appendParam: 'scale: i32' });
        for (const c of callers.calls) {
            q.stageEdit(c, { appendArg: '2' });
        }
        q.stageEdit(uRun.returns[0], { insertBefore: '/* tail */ ' });
        const vBindings = uRun.bindings.filter(b => b.name === 'v');
        return {
            lang: uDef.lang,
            defParams: uDef.def.params.map(p => p.name),
            runParams: uRun.def.params.map(p => p.name),
            vShadowCount: vBindings.length,
            tailImplicit: uRun.returns[0]?.implicit === true,
            callerFiles: callers.files.map(x => x.path),
            callerCount: callers.calls.length,
        };
    `);

    assert.equal(res.value.lang, 'rust');
    assert.deepEqual(res.value.defParams, ['a', 'b']);
    assert.deepEqual(res.value.runParams, ['self', 'x']);
    assert.equal(res.value.vShadowCount, 2);
    assert.equal(res.value.tailImplicit, true);
    assert.deepEqual(res.value.callerFiles, ['src/app.rs']);
    assert.equal(res.value.callerCount, 1);
    assert.ok(res.capsule, res.capsuleError);

    const done = await f.commit(res.capsule.capsuleId);
    assert.equal(
        f.read('src/math.rs'),
        mathRs.replace('b: i32)', 'b: i32, scale: i32)'),
    );
    assert.equal(
        f.read('src/app.rs'),
        appRs
            .replace('sum(v, x)', 'sum(v, x, 2)')
            .replace('        Ok(v)', '        /* tail */ Ok(v)'),
    );
    assert.equal(f.read('src/other.rs'), otherRs);

    await f.revert(done.batchId);
    assert.equal(f.read('src/math.rs'), mathRs);
    assert.equal(f.read('src/app.rs'), appRs);
});

test('unit V2: multi-language negative controls (unsupported ext, appendParam misuse, copied caller handle, syntax gate & drift)', async t => {
    const mathRs = `pub fn add(a: i32) -> i32 {\n    a + 1\n}\n`;
    const libRs = `pub mod math;\npub use math::add;\n`;
    const appRs = `use crate::add;\npub fn go() -> i32 { add(1) }\n`;
    const arrowJs = `const f = x => x + 1;\n`;

    const f = await fixture(t, {
        'notes.md': '# hello\n',
        'arrow.js': arrowJs,
        'src/math.rs': mathRs,
        'src/lib.rs': libRs,
        'src/app.rs': appRs,
    });

    // 1. Unsupported extension rejected
    await assert.rejects(() => f.query(`return await q.unit('notes.md');`), /supported languages/);

    // 2. appendParam on non-def node (call) and single-param unparenthesized arrow rejected
    await assert.rejects(
        () => f.query(`const u = await q.unit('src/app.rs#go'); q.stageEdit(u.calls[0], { appendParam: 'z: i32' }); return 1;`),
        /appendParam requires/,
    );
    await assert.rejects(
        () => f.query(`const u = await q.unit('arrow.js#f'); q.stageEdit(u.def, { appendParam: 'y' }); return 1;`),
        /appendParam requires/,
    );

    // 3. Copied handle from q.unitCallers rejected by WeakMap identity lock
    await assert.rejects(
        () => f.query(`const r = await q.unitCallers('src/math.rs#add'); q.stageEdit({...r.calls[0]}, { appendArg: '2' }); return 1;`),
        /original q\.unit node/,
    );

    // 4. Rust syntax error blocked by native Tree-sitter dryRun gate without mutating disk
    const bad = await f.query(`
        const u = await q.unit('src/math.rs#add');
        q.stageEdit(u.def, { appendParam: 'bad:::' });
        return 1;
    `);
    assert.ok(bad.capsuleError);
    assert.equal(bad.capsule, undefined);
    assert.equal(f.read('src/math.rs'), mathRs);

    // 5. External drift on cross-file caller blocks the entire batch atomically
    const staged = await f.query(`
        const u = await q.unit('src/math.rs#add');
        const r = await q.unitCallers('src/math.rs#add');
        q.stageEdit(u.def, { appendParam: 'b: i32' });
        q.stageEdit(r.calls[0], { appendArg: '2' });
        return r.calls.length;
    `);
    assert.equal(staged.value, 1);
    assert.ok(staged.capsule);
    const drifted = appRs.replace('add(1)', 'add(99)');
    f.external('src/app.rs', drifted);
    const commitRes = await f.commit(staged.capsule.capsuleId).then(r => r.status, e => e.message);
    assert.notEqual(commitRes, 'ok');
    assert.equal(f.read('src/math.rs'), mathRs);
    assert.equal(f.read('src/app.rs'), drifted);
});

test('unitCallers: a nonexistent qualifier cannot grant edit handles even on legacy indexers', async t => {
    const src = 'export function createUnitStore() {}\n';
    const usage = "import {createUnitStore as go} from './api.js'; go();\n";
    const f = await fixture(t, { 'api.js': src, 'app.js': usage });
    const good = await f.query(`const r = await q.unitCallers('api.js#createUnitStore'); return r.calls.map(c => [c.path, c.matchKind]);`);
    assert.deepEqual(good.value, [['app.js', 'exact']]);
    const bad = await f.query(`
        try {
            const r = await q.unitCallers('api.js#NoSuchClass.createUnitStore');
            for (const c of r.calls) q.stageEdit(c, {appendArg: '99'});
            return r.totalCalls;
        } catch (e) { return String(e.message); }
    `);
    assert.match(bad.value, /target mismatch|function not found|qualified target|unavailable|CODE_UNIT_FAILED/);
    assert.ok(!bad.capsule);
    assert.equal(f.read('app.js'), usage);
});

test('write impact: filter extensions before limiting the contract sample', async t => {
    const files = {};
    for (let i = 0; i < 4; i++) files['a' + i + '.txt'] = 'start\n';
    for (let i = 0; i < 17; i++) files['z' + i + '.js'] = 'export const x = 1;\n';
    const f = await fixture(t, files);
    const preview = await f.query(`
        for (let i = 0; i < 4; i++) q.stageEdit('a' + i + '.txt', { target: 'start', replace: 'end' });
        for (let i = 0; i < 17; i++) q.stageEdit('z' + i + '.js', { target: 'export const x = 1;', replace: 'export const x = 2;' });
        return q.stagedEdits().count;
    `);
    assert.equal(preview.value, 21);
    assert.ok(preview.capsule, preview.capsuleError);
    const done = await f.commit(preview.capsule.capsuleId);
    assert.deepEqual(done.contractCheckTruncated, { checked: 16, attempted: 16, total: 17 });
    assert.equal(f.read('z16.js'), 'export const x = 2;\n');
    await f.revert(done.batchId);
    for (const [file, source] of Object.entries(files)) assert.equal(f.read(file), source);
});

test('snippet helpers: parseSnippetOption, BOM/CRLF line index, multiline cap & minified center window', () => {
    assert.equal(parseSnippetOption(undefined), null);
    assert.equal(parseSnippetOption(false), null);
    assert.equal(parseSnippetOption(null), null);
    assert.equal(parseSnippetOption(true), 1);
    assert.equal(parseSnippetOption(0), 0);
    assert.equal(parseSnippetOption(3), 3);
    assert.equal(parseSnippetOption(99), 5);
    for (const bad of [-1, 1.5, Number.NaN, '1', {}, []]) {
        assert.throws(() => parseSnippetOption(bad), { code: 'QUERY_INVALID_ARG', message: /snippet must be/ });
    }

    // BOM + CRLF alignment
    const bomCrlf = Buffer.from('\uFEFFconst a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n', 'utf8');
    const idx1 = buildLineIndex(bomCrlf);
    const s1 = extractNodeSnippet(idx1, { line: 1, start: 3, end: 15 }, 1);
    assert.equal(s1, '1 | const a = 1;\n2 | const b = 2;');
    assert.ok(!s1.includes('\r') && !s1.includes('\uFEFF'));

    // Multiline cap (> MAX_NODE_SPAN_LINES)
    const manyLines = Array.from({ length: 20 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n');
    const idx2 = buildLineIndex(Buffer.from(manyLines, 'utf8'));
    const s2 = extractNodeSnippet(idx2, { line: 1, start: 0, end: Buffer.byteLength(manyLines, 'utf8') }, 0);
    const s2Lines = s2.split('\n');
    assert.equal(s2Lines.length, MAX_NODE_SPAN_LINES + 1);
    assert.match(s2Lines[s2Lines.length - 1], /… \(\+15 lines\)$/);

    // Minified ultra-long single line (ASCII + UTF-8 multi-byte): focus anchor stays centered inside window
    const padA = 'const _a='.padEnd(1100, 'x') + ';';
    const focus = "targetCall('鲸鱼锚点', 777);";
    const padB = 'const _b='.padEnd(1100, 'y') + ';';
    const minLine = `${padA}${focus}${padB}`;
    const minBuf = Buffer.from(minLine, 'utf8');
    const focusStart = Buffer.byteLength(padA, 'utf8');
    const focusEnd = focusStart + Buffer.byteLength(focus, 'utf8');
    const idx3 = buildLineIndex(minBuf);
    const s3 = extractNodeSnippet(idx3, { line: 1, start: focusStart, end: focusEnd }, 0);
    assert.ok(s3.startsWith('1 | …'), `expected leading ellipsis, got: ${s3.slice(0, 40)}`);
    assert.ok(s3.endsWith('…'), 'expected trailing ellipsis');
    assert.ok(s3.includes("targetCall('鲸鱼锚点', 777)"), `focus token missing from minified snippet: ${s3}`);
    assert.ok(!s3.includes('\uFFFD'), 'minified UTF-8 slice must not produce replacement chars');
    assert.ok(s3.length <= MAX_SNIPPET_LINE_CHARS + 20, `minified snippet too long: ${s3.length}`);
});

test('snippet E2E (JS/TS): default off, snippet=true/0/2, multiline calls & invalid option guards', async t => {
    const apiTs = [
        'export function send(msg: string): string {',
        '    return msg.trim();',
        '}',
        '',
    ].join('\n');
    const appTs = [
        "import { send } from './api';",
        'export function process(input: string): string {',
        '    // prepare value',
        '    let out = "";',
        '    out = send(',
        '        input',
        '    );',
        '    // done',
        '    return out;',
        '}',
        '',
    ].join('\n');
    const f = await fixture(t, { 'src/api.ts': apiTs, 'src/app.ts': appTs });

    const res = await f.query(`
        const uOff = await q.unit('src/app.ts#process');
        const rOff = await q.unitCallers('src/api.ts#send');
        const uOn = await q.unit('src/app.ts#process', { snippet: true });
        const uZero = await q.unit('src/app.ts#process', { snippet: 0 });
        const rOn = await q.unitCallers('src/api.ts#send', { snippet: true });
        const rTwo = await q.unitCallers({ path: 'src/api.ts', symbol: 'send', snippet: 2 });
        const rZero = await q.unitCallers('src/api.ts#send', { snippet: 0 });

        const outBindingOff = uOff.bindings.find(b => b.name === 'out');
        const outBindingOn = uOn.bindings.find(b => b.name === 'out');
        return {
            offHasDef: Object.hasOwn(uOff.def, 'snippet'),
            offHasCall: Object.hasOwn(uOff.calls[0], 'snippet'),
            offHasReturn: Object.hasOwn(uOff.returns[0], 'snippet'),
            offHasWrite: Object.hasOwn(outBindingOff.writes[0], 'snippet'),
            offHasCaller: Object.hasOwn(rOff.calls[0], 'snippet'),
            frozenCall: Object.isFrozen(uOn.calls[0]),
            frozenCaller: Object.isFrozen(rOn.calls[0]),
            defSnippetOn: uOn.def.snippet,
            defSnippetZero: uZero.def.snippet,
            callSnippetOn: uOn.calls[0].snippet,
            callSnippetZero: uZero.calls[0].snippet,
            writeSnippet: outBindingOn.writes[1].snippet,
            returnSnippet: uOn.returns[0].snippet,
            callerSnippetOn: rOn.calls[0].snippet,
            callerFileSnippet: rOn.files[0].calls[0].snippet,
            callerSnippetTwo: rTwo.calls[0].snippet,
            callerSnippetZero: rZero.calls[0].snippet,
        };
    `);
    const v = res.value;
    assert.equal(v.offHasDef, false);
    assert.equal(v.offHasCall, false);
    assert.equal(v.offHasReturn, false);
    assert.equal(v.offHasWrite, false);
    assert.equal(v.offHasCaller, false);
    assert.equal(v.frozenCall, true);
    assert.equal(v.frozenCaller, true);

    assert.ok(v.defSnippetZero.startsWith('2 | export function process'));
    assert.ok(v.defSnippetOn.includes("1 | import { send } from './api';"));
    assert.ok(v.defSnippetOn.includes('2 | export function process'));
    // Multiline call spans L5-L7; snippet:0 has exact 3 lines, snippet:true adds L4 and L8
    assert.equal(v.callSnippetZero.split('\n').length, 3);
    assert.ok(v.callSnippetZero.startsWith('5 |     out = send('));
    assert.ok(v.callSnippetZero.endsWith('7 |     );'));
    assert.equal(v.callSnippetOn.split('\n').length, 5);
    assert.ok(v.callSnippetOn.includes('4 |     let out = "";'));
    assert.ok(v.callSnippetOn.includes('8 |     // done'));
    assert.ok(v.writeSnippet.includes('5 |     out = send('));
    assert.ok(v.returnSnippet.includes('9 |     return out;'));

    // unitCallers snippets match across flat calls & grouped files[].calls
    assert.equal(v.callerSnippetOn, v.callerFileSnippet);
    assert.equal(v.callerSnippetOn, v.callSnippetOn);
    assert.equal(v.callerSnippetZero.split('\n').length, 3);
    assert.equal(v.callerSnippetTwo.split('\n').length, 7);
    assert.ok(v.callerSnippetTwo.includes('3 |     // prepare value'));
    assert.ok(v.callerSnippetTwo.includes('9 |     return out;'));

    // Invalid snippet option fails closed
    const badRes = await f.query(`
        const errs = [];
        try { await q.unit('src/app.ts#process', { snippet: -1 }); } catch (e) { errs.push(String(e.message)); }
        try { await q.unitCallers('src/api.ts#send', { snippet: 'yes' }); } catch (e) { errs.push(String(e.message)); }
        return errs;
    `);
    assert.equal(badRes.value.length, 2);
    assert.match(badRes.value[0], /QUERY_INVALID_ARG|snippet/);
    assert.match(badRes.value[1], /QUERY_INVALID_ARG|snippet/);
});

test('snippet E2E (Python & Rust): multi-language unit and unitCallers snippet fidelity', async t => {
    const apiPy = 'def compute(x):\n    return x * 2\n';
    const usePy = [
        'from .api import compute',
        'def run(v):',
        '    # python caller note',
        '    res = compute(v)',
        '    return res',
        '',
    ].join('\n');
    const mathRs = 'pub fn calc(n: i32) -> i32 {\n    n + 1\n}\n';
    const mainRs = [
        'mod math;',
        'use math::calc;',
        'pub fn run() -> i32 {',
        '    // rust caller note',
        '    let v = calc(41);',
        '    v',
        '}',
        '',
    ].join('\n');
    const f = await fixture(t, {
        'pkg/__init__.py': '',
        'pkg/api.py': apiPy,
        'pkg/use.py': usePy,
        'src/math.rs': mathRs,
        'src/main.rs': mainRs,
    });
    const res = await f.query(`
        const pyU = await q.unit('pkg/use.py#run', { snippet: true });
        const pyR = await q.unitCallers('pkg/api.py#compute', { snippet: 1 });
        const rsU = await q.unit('src/main.rs#run', { snippet: true });
        const rsR = await q.unitCallers('src/math.rs#calc', { snippet: 0 });
        return {
            pyCall: pyU.calls[0].snippet,
            pyCaller: pyR.calls[0].snippet,
            rsCall: rsU.calls[0].snippet,
            rsCaller: rsR.calls[0].snippet,
        };
    `);
    assert.ok(res.value.pyCall.includes('3 |     # python caller note'));
    assert.ok(res.value.pyCall.includes('4 |     res = compute(v)'));
    assert.equal(res.value.pyCaller, res.value.pyCall);
    assert.ok(res.value.rsCall.includes('4 |     // rust caller note'));
    assert.ok(res.value.rsCall.includes('5 |     let v = calc(41);'));
    assert.equal(res.value.rsCaller, '5 |     let v = calc(41);');
});

test('snippet + stageEdit + Query(commit=true, reason) E2E: filter callers by snippet context and atomic direct commit + Rollback', async t => {
    const apiJs = 'export function send(msg) {\n    return msg;\n}\n';
    const keepJs = [
        "import { send } from './api.js';",
        '// DO_NOT_UPGRADE',
        "export const a = send('stay');",
        '',
    ].join('\n');
    const upgradeJs = [
        "import { send } from './api.js';",
        '// NEEDS_PRIORITY',
        "export const b = send('go');",
        '',
    ].join('\n');
    const f = await fixture(t, {
        'api.js': apiJs,
        'keep.js': keepJs,
        'upgrade.js': upgradeJs,
    });

    const direct = await f.query(`
        const u = await q.unit('api.js#send', { snippet: 0 });
        const r = await q.unitCallers('api.js#send', { snippet: 1 });
        if (r.truncated || r.calls.length !== 2) throw new Error('unexpected caller count');
        const targets = r.calls.filter(c => c.snippet && c.snippet.includes('NEEDS_PRIORITY'));
        if (targets.length !== 1 || targets[0].path !== 'upgrade.js') throw new Error('snippet filter mismatch');
        q.stageEdit(u.def, { appendParam: 'priority = 1' });
        q.stageEdit(targets[0], { appendArg: '2' });
        return { matched: targets.map(c => c.path), skipped: r.calls.length - targets.length };
    `, { commit: true, reason: '按 snippet 注释筛选目标调用并一步直写追加 priority 参数' });

    assert.equal(direct.committed, true, direct.commitError || JSON.stringify(direct));
    assert.equal(direct.capsule, undefined, 'Query(commit=true, reason) 直写不应签发施工胶囊');
    assert.ok(direct.batchId != null);
    assert.deepEqual(direct.value, { matched: ['upgrade.js'], skipped: 1 });
    assert.equal(f.read('api.js'), 'export function send(msg, priority = 1) {\n    return msg;\n}\n');
    assert.equal(f.read('upgrade.js'), upgradeJs.replace("send('go')", "send('go', 2)"));
    assert.equal(f.read('keep.js'), keepJs);

    await f.revert(direct.batchId);
    assert.equal(f.read('api.js'), apiJs);
    assert.equal(f.read('upgrade.js'), upgradeJs);
    assert.equal(f.read('keep.js'), keepJs);
});

test('unitCallers E2E: exposes factual resolution and evidence across JS/TS/CJS, Python, and Rust', async t => {
    const f = await fixture(t, {
        'src/core.ts': 'export function run(x: number) { return x + 1; }\nexport const localCall = run(0);\n',
        'src/barrel.ts': "export { run as exec } from './core.js';\n",
        'src/use.ts': [
            "import { run } from './core.js';",
            "import { exec as go } from './barrel.js';",
            "import * as coreNs from './core.js';",
            'export const a = run(1);',
            'export const b = go(2);',
            'export const c = coreNs.run(3);',
            "export const d = require('./core.js').run(4);",
            '',
        ].join('\n'),
        'pkg/__init__.py': 'from .core import calc as renamed_calc\n',
        'pkg/core.py': 'def calc(x):\n    return x + 1\n',
        'pkg/use.py': [
            'from . import renamed_calc as go',
            'import pkg.core as core_mod',
            'def main():',
            '    return go(1) + core_mod.calc(2)',
            '',
        ].join('\n'),
        'rs/src/lib.rs': 'pub mod api;\npub mod use_site;\n',
        'rs/src/api.rs': 'pub fn work(x: i32) -> i32 { x }\npub struct Engine;\nimpl Engine { pub fn work(x: i32) -> i32 { x } }\n',
        'rs/src/use_site.rs': [
            'use crate::api::work as go;',
            'pub fn entry() -> i32 {',
            '    go(1) + crate::api::work(2) + crate::api::Engine::work(3)',
            '}',
            '',
        ].join('\n'),
    });

    const out = await f.query(`
        const js = await q.unitCallers('src/core.ts#run');
        const py = await q.unitCallers('pkg/core.py#calc');
        const rsFn = await q.unitCallers('rs/src/api.rs#work');
        const rsMethod = await q.unitCallers('rs/src/api.rs#Engine::work');
        const pick = r => r.calls.map(c => ({
            path: c.path,
            callee: c.callee,
            matchKind: c.matchKind,
            resolution: c.resolution,
            evidence: c.evidence,
            via: c.target?.via || [],
        }));
        return {
            js: pick(js),
            py: pick(py),
            rsFn: pick(rsFn),
            rsMethod: pick(rsMethod),
        };
    `);

    const byCallee = (list, callee) => {
        const hit = list.find(item => item.callee === callee);
        assert.ok(hit, `missing call for ${callee} in ${JSON.stringify(list)}`);
        return hit;
    };

    // JS/TS/CJS
    const jsLocal = byCallee(out.value.js, 'run');
    const jsDirect = out.value.js.find(c => c.path === 'src/use.ts' && c.callee === 'run');
    const jsAlias = byCallee(out.value.js, 'go');
    const jsNs = byCallee(out.value.js, 'coreNs.run');
    const jsCjs = byCallee(out.value.js, "require('./core.js').run");
    assert.ok(jsLocal);
    const jsSameFile = out.value.js.find(c => c.path === 'src/core.ts');
    assert.equal(jsSameFile?.resolution, 'same-file-binding');
    assert.ok(jsSameFile?.evidence.includes('lexical-binding'));
    assert.ok(jsSameFile?.evidence.includes('def-verified'));
    assert.equal(jsDirect.resolution, 'import-direct');
    assert.ok(jsDirect.evidence.includes('esm'));
    assert.ok(jsDirect.evidence.includes('lexical-binding'));
    assert.ok(jsDirect.evidence.includes('def-verified'));
    assert.equal(jsAlias.resolution, 'import-alias');
    assert.ok(jsAlias.evidence.includes('alias'));
    assert.ok(jsAlias.evidence.includes('reexport-chain'));
    assert.ok(jsAlias.evidence.includes('reexport-alias'));
    assert.deepEqual(jsAlias.via, ['src/barrel.ts']);
    assert.equal(jsNs.resolution, 'namespace-member');
    assert.ok(jsNs.evidence.includes('member-access'));
    assert.equal(jsCjs.resolution, 'inline-require');
    assert.ok(jsCjs.evidence.includes('cjs'));
    assert.ok(jsCjs.evidence.includes('member-access'));

    // Python
    const pyAlias = byCallee(out.value.py, 'go');
    const pyNs = byCallee(out.value.py, 'core_mod.calc');
    assert.equal(pyAlias.resolution, 'import-alias');
    assert.ok(pyAlias.evidence.includes('alias'));
    assert.ok(pyAlias.evidence.includes('reexport-chain'));
    assert.ok(pyAlias.evidence.includes('reexport-alias'));
    assert.equal(pyNs.resolution, 'namespace-member');
    assert.ok(pyNs.evidence.includes('member-access'));

    // Rust
    const rsAlias = byCallee(out.value.rsFn, 'go');
    const rsScoped = byCallee(out.value.rsFn, 'crate::api::work');
    const rsQual = byCallee(out.value.rsMethod, 'crate::api::Engine::work');
    assert.equal(rsAlias.resolution, 'import-alias');
    assert.ok(rsAlias.evidence.includes('rust-use'));
    assert.ok(rsAlias.evidence.includes('alias'));
    assert.equal(rsScoped.resolution, 'scoped-path');
    assert.ok(rsScoped.evidence.includes('scoped-path'));
    assert.equal(rsQual.resolution, 'scoped-path');
    assert.ok(rsQual.evidence.includes('scoped-path'));
    assert.ok(rsQual.evidence.includes('qualified-target'));
    assert.equal(rsQual.matchKind, 'qualified');
});

test('q.unit: 透传 ambiguous 候选与真实错误原因，并支持 module.exports / exports 容器限定名', async t => {
    const tavernJs = `class VCPTavern {
    stripEphemeralBlocks(messages) {
        return messages;
    }
}
module.exports = {
    stripEphemeralBlocks: (messages) => messages,
};
module.exports.helper = (x) => x + 1;
exports.run = () => 1;
`;
    const f = await fixture(t, { 'Plugin/VCPTavern/VCPTavern.js': tavernJs });

    const out = await f.query(`
        const catchMsg = async (fn) => {
            try { await fn(); return null; } catch (e) { return e.message; }
        };
        const ambigErr = await catchMsg(() => q.unit('Plugin/VCPTavern/VCPTavern.js#stripEphemeralBlocks'));
        const missingErr = await catchMsg(() => q.unit('Plugin/VCPTavern/VCPTavern.js#noSuchFn'));
        const cls = await q.unit('Plugin/VCPTavern/VCPTavern.js#VCPTavern.stripEphemeralBlocks');
        const cjsObj = await q.unit('Plugin/VCPTavern/VCPTavern.js#module.exports.stripEphemeralBlocks');
        const cjsAssign = await q.unit('Plugin/VCPTavern/VCPTavern.js#module.exports.helper');
        const expAssign = await q.unit('Plugin/VCPTavern/VCPTavern.js#exports.run');
        return {
            ambigErr,
            missingErr,
            clsQ: cls.def.qualified,
            cjsObjQ: cjsObj.def.qualified,
            cjsAssignQ: cjsAssign.def.qualified,
            expAssignQ: expAssign.def.qualified,
        };
    `);

    assert.equal(typeof out.value, 'object', JSON.stringify(out));
    assert.match(out.value.ambigErr, /ambiguous function: stripEphemeralBlocks \(candidates: VCPTavern\.stripEphemeralBlocks, module\.exports\.stripEphemeralBlocks\)/);
    assert.doesNotMatch(out.value.ambigErr, /snapshot unavailable/);
    assert.match(out.value.missingErr, /function not found: noSuchFn/);
    assert.doesNotMatch(out.value.missingErr, /snapshot unavailable/);
    assert.equal(out.value.clsQ, 'VCPTavern.stripEphemeralBlocks');
    assert.equal(out.value.cjsObjQ, 'module.exports.stripEphemeralBlocks');
    assert.equal(out.value.cjsAssignQ, 'module.exports.helper');
    assert.equal(out.value.expAssignQ, 'exports.run');
});

test('IndexerClient: codeUnit 与 codeUnitCallers 透传 RPC 真实错误，其余 L2 接口保留 null 降级契约', async () => {
    const { IndexerClient } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
    const client = new IndexerClient({
        delegate: async (method) => {
            if (method === 'index.codeUnit') throw new Error('ambiguous function: foo (candidates: A.foo, B.foo)');
            if (method === 'index.codeUnitCallers') throw new Error('symbol lookup failed: boom');
            throw new Error(`l2 failed: ${method}`);
        },
        capabilities: ['nativeL2'],
    });

    await assert.rejects(() => client.codeUnit('function foo() {}', { symbol: 'foo' }), /ambiguous function: foo \(candidates: A\.foo, B\.foo\)/);
    await assert.rejects(() => client.codeUnitCallers(process.cwd(), { file: 'a.js', symbol: 'foo' }), /symbol lookup failed: boom/);
    assert.equal(await client.projectContracts(process.cwd(), { path: 'a.js' }), null);
    assert.equal(await client.writeImpact(process.cwd(), { path: 'a.js' }), null);
    assert.equal(await client.checkContracts(process.cwd(), { path: 'a.js', text: '' }), null);
});

test('Query receipts: identity, mixed values, raw JSON, compact, fence and format guard', async t => {
    const f = await fixture(t, { 'a.js': 'export function pick(x) { return x; }\n', 'b.js': "import { pick } from './a.js';\npick(2);\n" });
    const run = (code, format) => f.receipt('Query', { code, format });
    const text = r => r.content[0].text;
    const code = "return await q.unitCallers('a.js#pick', { snippet: 1 });";
    const md = await run(code);
    assert.match(text(md), /q\.unitCallers/);
    assert.match(text(md), /b\.js:2/);
    assert.match(text(md), /pick\(2\)/);
    const raw = await run(code, 'json');
    assert.deepEqual(JSON.parse(text(raw).split('\n\n')[0]), raw.details.value);
    assert.deepEqual(md.details.value.calls, raw.details.value.calls);
    assert.doesNotMatch(text(await run(code, 'compact')), /pick\(2\)/);
    assert.match(text(await run("return {u: await q.unit('a.js#pick'), extra: 17};")), /q\.unit[\s\S]*17/);
    assert.equal(text(await run('return {calls:[],files:[]};')), '{"calls":[],"files":[]}');
    assert.match(text(await run("return '```';")), /^````/);
    assert.match(text(await run('return {n:2};', 'md')), /```json/);
    const bad = await f.receipt('Query', { format:'bad', commit:true, reason:'guard', code:"q.stageEdit('b.js',{target:'pick(2)',replace:'pick(9)'});" }).catch(e => String(e));
    assert.match(JSON.stringify(bad), /format/);
    assert.match(f.read('b.js'), /pick\(2\)/);
});

test('EditCode: numbered and array steps share original line coordinates, rollback and rejection', async t => {
    const input = 'const a = 1;\nconst b = 2;\n';
    const f = await fixture(t, { 'a.js': input });
    for (const numbered of [true, false]) {
        const edit = end => {
            const edits = [{op:'insert', after:0, content:'// header'}, { start:end, end, content:'const b = 3;' }];
            const args = numbered ? Object.fromEntries(edits.flatMap((e,i) => Object.entries(e).map(([k,v]) => [k+(i+1), v]))) : { edits };
            return f.receipt('EditCode', { path:'a.js', reason:'batch equivalence', ...args });
        };
        const ok = await edit(2);
        assert.equal(f.read('a.js'), '// header\nconst a = 1;\nconst b = 3;\n');
        await f.revert(ok.details.batchId);
        assert.equal(f.read('a.js'), input);
        await edit(999).catch(() => null);
        assert.equal(f.read('a.js'), input);
    }
});

test('Query receipts: slice, file list, preview, diagnostics and bounded fallback', async t => {
    const f = await fixture(t, { 'app.js': "const item = { label: 'ok' };\nconsole.log(item.label);\n" });
    const run = code => f.receipt('Query', { code });
    const text = r => r.content[0].text;
    const s = await run("return q.slice('app.js:2', {prop:'label'});");
    assert.match(text(s), /presence=present[\s\S]*app\.js:2[\s\S]*app\.js:1/);
    assert.equal(s.details.value.source.line, 1);
    assert.match(text(await run('return q.files();')), /q\.files[\s\S]*app\.js/);
    const p = await run(`q.stageEdit('app.js', {target:"'ok'",replace:"'new'"}); return q.stagedEdits();`);
    assert.match(text(p), /暂存计划[\s\S]*capsuleId=/);
    assert.match(f.read('app.js'), /'ok'/);
    assert.equal(text(await run('return {field:"label",presence:"absent"};')), '{"field":"label","presence":"absent"}');
    const { renderQuery } = require('../VCPDistributedServer/Plugin/ProjectForge/queryReceipt');
    const v = [{ path:'x' }];
    assert.equal(renderQuery(v, 'auto', {root:'files'}, 15), JSON.stringify(v));
    const cut = { _truncated:true, shownItems:0 };
    assert.equal(renderQuery(cut, 'auto', {root:'unit'}), JSON.stringify(cut));
});


test('Query: bounded locations for direct oversized callers only, preserving raw value and gaps', async t => {
    const f = await fixture(t, {
        'a.js': 'export function pick(x) { return x; }\n',
        '鲸.js': "import { pick } from './a.js';\n" + 'pick(123);\n'.repeat(72),
        'broken.js': Buffer.from([0xff, 0xfe, 0x0a]),
    });
    const get = "await q.unitCallers('a.js#pick', {snippet:1})";
    const run = (code, format) => f.receipt('Query', { code, format });
    const direct = `return ${get};`;
    const raw = await run(direct, 'json');
    assert.equal(raw.details.value._truncated, true);
    assert.ok(raw.content[0].text.startsWith(JSON.stringify(raw.details.value)));
    for (const format of ['auto', 'compact']) {
        const r = await run(direct, format);
        const text = r.content[0].text;
        assert.deepEqual(r.details.value, raw.details.value);
        assert.match(text, /72 个静态候选.*coverage=partial/);
        assert.match(text, /鲸\.js @[a-f0-9]{64}/);
        assert.match(text, /证据完整性缺口：.*skipped_files/);
        assert.ok(Buffer.byteLength(text.split('[Query 机制摘要]')[0]) <= 16384);
        const coords = [...text.matchAll(/^- (\d+):(\d+)–(\d+)$/gm)].map(m => m.slice(1).map(Number));
        const facts = await run(`const r = ${get}; return r.calls.map(c => [c.line,c.start,c.end]);`, 'json');
        assert.deepEqual(coords, facts.details.value);
    }
    for (const code of [`const r=${get}; r.calls=[]; return r;`, `const r=${get}; r.extra='custom'; return r;`,
        `const r=${get}; r.files[0]=Object.freeze({...r.files[0],version:'custom'}); return r;`,
        `const r=${get}; r.target.symbol='custom'; return r;`,
        `const r=${get}; r.calls[0].target.toJSON=()=>({symbol:'custom'}); return r;`,
        `const r=${get}; r.files.pop(); return r;`, `return { nested:${get} };`, `${get}; ${direct}`]) {
        assert.doesNotMatch((await run(code)).content[0].text, /定位视图/);
    }
    const {callerLocations} = require('../VCPDistributedServer/Plugin/ProjectForge/queryReceipt');
    assert.equal(callerLocations({files:[],target:{file:'a',symbol:'s'},totalCalls:1}, 128), null);
});
test('Query: oversize bound search restores only literal, unmodified read/search projections', async t => {
    const src = Array.from({length:100}, (_,i) => `const sample${i} = 'payload-鲸-0123456789ABCDEF';\n`).join('');
    const f = await fixture(t, {'鲸.js':src, 'big.js':'x'.repeat(16000)});
    const run = (code, format) => f.receipt('Query', {code,format});
    const decl = `const h=await q.search('sample',{glob:'鲸.js',context_lines:3,max_results:50});`;
    const read = `await q.read('鲸.js:1-10')`;
    const text = r => r.content[0].text;
    const head = (await run(`return ${read}`,'json')).details.value;
    for (const code of [decl+'return h;', decl+'return {hits:h, coverage:h.meta};',
        decl+`return {head:${read},h,meta:h.meta};`, `const head=${read};${decl}return {h,head};`]) {
        const ref = await run(code,'json');
        assert.equal(ref.details.value._truncated,true);
        assert.ok(text(ref).startsWith(JSON.stringify(ref.details.value)));
        for (const format of ['auto','compact']) {
            const res = await run(code, format);
            assert.deepEqual(res.details.value,ref.details.value);
            const s = text(res);
            assert.match(s,/50 条 · coverage=partial.*hit_limit/);
            assert.match(s,/证据完整性缺口/);
            assert.equal((s.match(/^>\[/gm)||[]).length,50);
            assert.ok(Buffer.byteLength(s.split('[Query 机制摘要]')[0])<=16384);
            if (code.includes('q.read')) assert.ok(s.includes(head));
            if (code.includes('h.meta')) assert.ok(s.includes(JSON.stringify(ref.details.value.meta || ref.details.value.coverage)));
        }
        assert.doesNotMatch(text(await run(code,'md')), /本次返回值已全部展开/);
    }
    for (const suffix of ['h.reverse();return {h};','h[49].text="edited";return {h};','return {h:h.slice(2)};',
        'return {h, x:h};','return {h, x:h.meta, y:h.meta};', 'return {h, get head(){return "no"}};',
        'return {h,toJSON(){return {h:h.slice(3)}}};', 'return {h, extra:await q.read("big.js")};',
        `return {h,x:${read},y:${read}};`, 'return {h, ["extra"]:false};', 'return {h, ...{h:[]}};',
        `q.stageEdit('鲸.js',{target:'sample0',replace:'sampleX'});return {h};`]) {
        const r = await run(decl+suffix);
        assert.ok(text(r).startsWith(JSON.stringify(r.details.value)),suffix);
    }
    assert.equal(f.read('鲸.js'),src);
});

test('Query: partial bound receipt retains every visible window and indexes only the missing suffix', async t => {
    const lines = Array.from({length:25}, (_,i) => 'needle-' + i + '-' + 'x'.repeat(85)).join('\n');
    const source = '鲸🐳 source\n'.repeat(820);
    const f = await fixture(t, {'a.js':lines, '鲸.js':lines, 'src.txt':source});
    const code = "const h=await q.search('needle',{glob:'*.js',context_lines:2,max_results:50});" +
        "return {m:h.meta,src:await q.read('src.txt:1-820'),rows:h};";
    const run = format => f.receipt('Query', {code,format});
    const ref = await run('json');
    const projected = ref.details.value;
    assert.equal(projected._truncated,true);
    const n = projected.rows.length;
    assert.ok(n > 0 && n < 25);
    assert.ok(ref.content[0].text.startsWith(JSON.stringify(projected)));
    for (const format of ['auto','compact']) {
        const res = await run(format);
        assert.deepEqual(res.details.value,projected);
        const text = res.content[0].text.split('\n\n[Query 机制摘要]')[0];
        assert.ok(Buffer.byteLength(text) <= 16384);
        assert.ok(text.includes('前 ' + n + '/50 条含正文'));
        assert.doesNotMatch(text,/本次返回值已全部展开/);
        assert.ok(text.includes(source.trimEnd()));
        assert.ok(text.includes(JSON.stringify(projected.m)));
        assert.ok(text.includes(projected.hint));
        assert.equal((text.match(/^>\[/gm)||[]).length,n);
        for (const hit of projected.rows) {
            assert.ok(text.includes(' L' + hit.line + ' | ' + hit.text + '\n'));
            for (const c of hit.context) assert.ok(text.includes(' L' + c.replace(': ',' | ') + '\n'));
        }
        const tail = JSON.parse(text.split('仅定位 [path, lines]：')[1].split('\n')[0]);
        const ids = Array.from({length:25}, (_,i) => i+1);
        assert.deepEqual(tail, [['a.js',ids.slice(n)],['鲸.js',ids]]);
    }
});

test('Query: oversize direct reads retain all windows and paths; no pre-filter or staged leaks', async t => {
    const dir = 'common-prefix-'.repeat(5) + '/';
    const files = Object.fromEntries(Array.from({length:180}, (_,i) => [dir + i + '.js', 'ok();\n']));
    files['鲸.js'] = Array.from({length:90}, (_,i) => `const sample${i} = 'payload-鲸-0123456789ABCDEF';\n`).join('');
    const f = await fixture(t, files);
    const run = (code, format) => f.receipt('Query', {code,format});
    const search = `q.search('sample', {glob:'鲸.js',context_lines:3,max_results:50})`;
    const text = r => r.content[0].text;
    for (const [expr,n] of [[search,50],[`q.files('**/*.js')`,181]]) {
        const code = `return await ${expr};`;
        const ref = await run(code,'json');
        assert.equal(ref.details.value._truncated,true, expr + ' bytes=' + Buffer.byteLength(JSON.stringify(ref.details.value)));
        assert.ok(text(ref).startsWith(JSON.stringify(ref.details.value)));
        for (const format of ['auto','compact']) {
            const result = await run(code, format);
            const s = text(result);
            assert.deepEqual(result.details.value,ref.details.value);
            assert.match(s,new RegExp(`${n} 条 · coverage=`));
            assert.ok(Buffer.byteLength(s.split('[Query 机制摘要]')[0]) <= 16384);
            if (expr === search) {
                assert.match(s,/coverage=partial.*hit_limit/);
                assert.match(s,/证据完整性缺口/);
                assert.equal((s.match(/^>\[/gm) || []).length,50);
                assert.match(s,/L53 \| const sample52/);
            } else {
                assert.match(s,/pathPrefix|columns=/);
                assert.equal((s.match(/^\["/gm) || []).length,n);
            }
        }
        assert.doesNotMatch(text(await run(code,'md')),/本次返回值已全部展开/);
    }
    for (const code of [
        `const r=await ${search};r.pop();return r;`, `return (${search}).then(r=>r.reverse());`,
        `return ${search}.then(r=>r.slice(0,48));`, `return {r:await ${search}};`,
        `await q.files(); return ${search};`, `const r=await ${search};r[0].text='changed';return r;`,
        `q.stageEdit('鲸.js',{target:'sample0',replace:'changed'});return ${search};`,
    ]) {
        const result = await run(code);
        assert.doesNotMatch(text(result),/本次返回值已全部展开/);
        assert.ok(text(result).startsWith(JSON.stringify(result.details.value)));
    }
    assert.equal(f.read('鲸.js'),files['鲸.js']);
});

test('unit controls: branch, predicate, throw and raise are original edit nodes across BOM/CRLF', async t => {
    const files = {
        'a.js': '\uFEFFfunction f(x) { /*鲸*/\r\n if (x) throw err();\r\n while(x) break;\r\n}\r\n',
        'b.py': 'def f(x):\n if x: raise E\n',
        'c.rs': 'fn f(x: bool) { if x { return; } }\n',
    };
    const f = await fixture(t, files);
    const pick = `const u = await q.unit('a.js#f', {snippet:0});`;
    await assert.rejects(() => f.query(pick + `q.stageEdit({...u.branches[0].condition}, {replace:'z'});`), /original q.unit node/);
    const result = await f.query(pick + `
        const py = await q.unit('b.py#f'), rs = await q.unit('c.rs#f');
        const b = u.branches[0];
        if (u.calls[0].branchId !== b.id || u.throws[0].branchId !== b.id || !Object.isFrozen(b.condition)) throw Error('identity');
        q.stageEdit(b.condition,{replace:'!x'});
        q.stageEdit(u.throws[0],{replace:'throw x;'});
        q.stageEdit(u.branches[1],{wrap:['{','}']});
        q.stageEdit(py.throws[0],{replace:'raise F'});
        q.stageEdit(rs.branches[0].condition,{replace:'!x'});
        return [b, b.condition, u.throws[0]].map(n => n.snippet.includes('throw err'));`);
    assert.deepEqual(result.value, [true,true,true]);
    assert.ok(result.capsule, result.capsuleError);
    const done = await f.commit(result.capsule.capsuleId);
    assert.equal(f.read('a.js'), files['a.js'].replace('(x) throw err()', '(!x) throw x').replace('while(x) break;', '{while(x) break;}'));
    assert.equal(f.read('b.py'), files['b.py'].replace('raise E', 'raise F'));
    assert.equal(f.read('c.rs'), files['c.rs'].replace('if x', 'if !x'));
    await f.revert(done.batchId);
    for (const [name, before] of Object.entries(files)) assert.equal(f.read(name), before);
});

test('navigation: raw slice stop -> param -> argument -> definition / target, edit and rollback', async t => {
    const files = {
        'defs.js':'\uFEFF// 鲸\r\nfunction present(k, v) {\r\n  return v.length;\r\n}\r\nmodule.exports = {present};\r\n',
        'calls.js':"\uFEFFconst {present} = require('./defs');\r\npresent(1, /*🐳*/ 'two');\r\npresent(2);\r\npresent(...xs, 3);\r\n",
    };
    const f = await fixture(t, files);
    const pre = `const s = await q.slice('defs.js:3',{prop:'length'}); const r = await q.unitCallers(s.stop);`;
    const result = await f.query(pre + `
        const x = r.links.find(l => l.call.line === 2);
        const u = await q.unit(x.arg), a = await q.unit(x.call.target), b = await q.unitCallers(x.call.target);
        const back = await q.unitCallers(u.param);
        if (u.param !== u.def.params[1] || r.param.start !== s.stop.at.start || u.param.start !== r.param.start ||
            r.param.end !== s.stop.at.end || x.arg !== x.call.args[1] || r.targetVersion !== s.versions[u.path] ||
            s.presence !== 'unknown' || b.totalCalls !== back.links.length || u.version !== a.version || !Object.isFrozen(x.arg)) throw Error('wrong node');
        q.stageEdit(x.arg,{replace:'[]'});
        q.stageEdit(u.param,{replace:'v = []'});
        return [r.meta.coverage, r.links.map(l=>[l.call.line,l.reason,!!l.arg]).sort(), u.param.name];`);
    assert.deepEqual(result.value,['complete',[[2,null,true],[3,'omitted',false],[4,'spread',false]],'v']);
    assert.ok(result.capsule, result.capsuleError);
    const done = await f.commit(result.capsule.capsuleId);
    assert.equal(f.read('calls.js'),files['calls.js'].replace("'two'",'[]'));
    assert.equal(f.read('defs.js'),files['defs.js'].replace('k, v)', 'k, v = [])'));
    await f.revert(done.batchId);
    for (const [name, src] of Object.entries(files)) assert.equal(f.read(name),src);
    await assert.rejects(f.query(pre+`return q.unit({...s.stop})`),/original parameter/);
    await assert.rejects(f.query(pre+`return q.unit({...r.links[0].arg})`),/original parameter/);
    await assert.rejects(f.query(pre+`const c=r.calls.find(c=>c.line===2); c.target.symbol='other'; return q.unit(c.args[1])`),/unverified argument target/);
    await assert.rejects(f.query(pre+`return q.unitCallers({...r.param})`),/original parameter/);
    await assert.rejects(f.query(`const s=await q.slice({entry:'defs.js',line:3,files:${JSON.stringify(files)}});return q.unitCallers(s.stop)`),/virtual/);
    await assert.rejects(f.query(`return q.unit({path:'calls.js', file:'defs.js',symbol:'present'})`),/unambiguous/);
});

test('navigation: TS this is not positional, rest, spread, extras and unresolved bindings are not paired', async t => {
    const f=await fixture(t,{'demo.ts':`function f(this: object, x: number, ...ys: number[]) {}\nf(1,2,3);\nf(...xs, 4);\nother(1);`});
    const pre=`const u=await q.unit({path:'demo.ts',symbol:'f'}); const r=await q.unitCallers(u.def.params[1]);`;
    const result=await f.query(pre+`
        const c=r.calls.find(c=>c.line===2), d=r.calls.find(c=>c.line===3);
        const x=await q.unit(c.args[0]), rest=await q.unit(c.args[2]), spread=await q.unit(d.args[1]);
        return [x.param.name,rest.reason,spread.reason,r.links.find(l=>l.call===c).arg===c.args[0],
            (await q.unitCallers(u.def.params[0])).links[0].reason,(await q.unitCallers(u.def.params[2])).links[0].reason];`);
    assert.deepEqual(result.value,['x','rest','spread',true,'this','rest']);
    await assert.rejects(f.query(`return q.unit((await q.unit('demo.ts')).calls.find(c=>c.callee==='other').args[0])`),/unverified/);
});

test('IPC slice: reject shadowed receivers, preserve Electron imports and unbound candidates',async t=>{
    const handler="ipcMain.handle('a',(e,x)=>{return {ok:x.base}})";
    const sender="async function page(){const r=await ipcRenderer.invoke('a',{base:12});return r.ok}";
    for (const [main,page,valid] of [
        [handler,sender,true],
        ["const {app,ipcMain}=require('electron');"+handler,"const {ipcRenderer}=require('electron');"+sender,true],
        ["import {ipcMain} from 'electron';"+handler,"import {ipcRenderer} from 'electron';"+sender,true],
        [`function install(ipcMain){${handler}}`,sender,false],
        [handler,sender.replace('page()','page(ipcRenderer)'),false],
        ["const {ipcMain}=require('./other');"+handler,sender,false],
        ["const ipcMain={handle(){}};"+handler,sender,false],
        [handler,"const ipcRenderer=mock;"+sender,false],
        ["const require=stub;const {ipcMain}=require('electron');"+handler,sender,false],
        [handler,`try{}catch(ipcRenderer){${sender}}`,false],
        [`if(enabled){var ipcMain=mock;} ${handler}`,sender,false],
        [`switch(mode){case 1: const ipcMain=mock; ${handler}}`,sender,false],
        ["const ipcMain=require('electron').ipcMain;"+handler,sender,true],
    ]) {
        const f=await fixture(t,{'main.js':main,'page.js':page});
        const {value:r}=await f.query(`return q.slice('main.js:1',{prop:'base',bridges:true})`);
        assert.equal(r.crossings?.length,valid?1:0,JSON.stringify({main,page,r}));
        if (valid) assert.equal(r.source?.file,'page.js');
        else { assert.equal(r.presence,'unknown'); assert.ok(r.bridgeGap?.reason); }
        const {value:response}=await f.query(`return q.slice('page.js:1',{prop:'ok',bridges:true})`);
        assert.equal(response.crossings?.length,valid?1:0,JSON.stringify({main,page,response}));
    }
});

test('IPC slice: response guard, request slot, field impact and virtual isolation',async t=>{
    const files={
        'main.js':"\ufeff// 🐳\r\nipcMain.handle('a',async(e,x)=>{const n=x.base;if(n)return {ok:true};return {ok:false,error:'oops'};});",
        'preload.js':"throw Error('never run');contextBridge.exposeInMainWorld('api',{load:x=>ipcRenderer.invoke('a',x)})",
        'page.js':"async function f(){const v=await window.api.load({base:12});\nif(!v.ok)return v.error;\nreturn v.ok;}"};
    const f=await fixture(t,files);
    const run=async code=>(await f.query(code)).value;
    const x=await run(`return q.slice('page.js:2',{prop:'error',bridges:true})`);
    assert.equal(x.presence,'present',JSON.stringify(x));assert.equal(x.crossings[0].direction,'response');
    assert.equal(x.source.file,'main.js');assert.equal(x.crossings[0].route.path,'preload.js');
    const y=await run(`return q.slice({entry:'main.js',line:2,prop:'base',bridges:true})`);
    assert.equal(y.source?.file,'page.js',JSON.stringify(y));assert.equal(y.crossings[0].argument,0);
    assert.equal(Buffer.from(files['page.js']).subarray(y.source.start,y.source.end).toString(),'12');
    const z=await run(`return (await q.graph()).bridge('a',{field:'error'})`);
    assert.equal(z.impacts.length,1);assert.equal(z.impacts[0].linked,true);assert.equal(z.impacts[0].presence,'present');
    const v=await run(`return q.slice({entry:'x.js',files:{'x.js':'r.error'},line:1,bridges:true})`);
    assert.equal(v.bridgeGap.reason,'virtual-sources');
    assert.equal((await run(`return q.slice('page.js:2',{prop:'error'})`)).crossings,undefined);
});

test('IPC slice: reject duplicate handlers, transform, spread and unselected request callers',async t=>{
    const f=await fixture(t,{
        'main.js':"ipcMain.handle('a',(e,x)=>x.base);\nipcMain.handle('b',()=>({ok:true}));ipcMain.handle('b',()=>({ok:false}));",
        'preload.js':"contextBridge.exposeInMainWorld('api',{load:x=>ipcRenderer.invoke('a',{x})})",
        'page.js':"async function f(){const a=await window.api.load(1);return a.ok;}\nasync function g(){const b=await ipcRenderer.invoke('b');return b.ok;}\nasync function h(xs){const c=await ipcRenderer.invoke('a',...xs);return c.ok;}\nipcRenderer.invoke('a',{base:42});"});
    const run=async code=>(await f.query(code)).value;
    for(const [line,reason] of [[1,'unsupported-mapping'],[2,'multiple-handlers'],[3,'spread-arguments']]) {
        const x=await run(`return q.slice('page.js:${line}',{prop:'ok',bridges:true})`);
        assert.equal(x.bridgeGap?.reason,reason,JSON.stringify(x));assert.deepEqual(x.crossings,[]);
    }
    const s=await run(`return q.slice('main.js:1',{bridges:true,prop:'base'})`);
    assert.equal(s.bridgeGap?.reason,'multiple-callers',JSON.stringify(s));
    const pre=`const c=(await (await q.graph()).bridge('a')).callers.find(x=>x.line===4);`;
    const a=await run(pre+`return q.slice('main.js:1',{prop:'base',bridges:{caller:c}})`);
    assert.equal(a.source?.file,'page.js',JSON.stringify(a));
    const b=await run(pre+`c.version='bad';return q.slice('main.js:1',{prop:'base',bridges:{caller:c}})`);
    assert.equal(b.bridgeGap.reason,'stale-or-unmatched-caller');
});

test('IPC slice: actual local observation within handler is not proof of IPC',async t=>{
    const f=await fixture(t,{
        'lib.js':"function stamp(x){return x;} module.exports={stamp};",
        'main.js':"const {stamp}=require('./lib');ipcMain.handle('t',(e,x)=>{stamp(x);return {ok:true}});",
        'page.js':"async function view(){const v=await ipcRenderer.invoke('t',123);return v.ok;}",
        'sample.test.js':"require('node:test')('stub',t=>{globalThis.ipcMain={handle:(k,fn)=>fn(null,123)};t.after(()=>delete globalThis.ipcMain);require('./main')});"});
    const id=(await f.receipt('Query',{code:'return true'})).details.projectId;
    const r=await forge.processToolCall({command:'Bash',projectId:id,maid:'test',script:'node --test sample.test.js',observe:'lib.js#stamp',probe:'()=>true',
        query:`const s=await q.slice('page.js:1',{prop:'ok',bridges:true});const o=s.crossings[0].observation;return [o.scope,o.sites,obs.sites[o.sites[0].index].samples]`},{allowBash:true});
    assert.equal(r.details.exitCode,0,r.content[0].text);
    assert.deepEqual(r.details.analysis,{ok:true,value:['lexical-only',[{role:'handler',index:0,loaded:true,count:1}],[{label:true,count:1}]]},r.content[0].text);
});

test('IPC slice: conflicting window exposures do not prove a request or return path',async t=>{
    const f=await fixture(t,{'a.js':"contextBridge.exposeInMainWorld('custom',{read:x=>ipcRenderer.invoke('a',x)})",
        'b.js':"contextBridge.exposeInMainWorld('custom',{read:x=>ipcRenderer.invoke('b',x)})",
        'main.js':"ipcMain.handle('a',(e,o)=>({ok:o.base}))",
        'page.js':"async function f(){const v=await window.custom.read({base:1});return v.ok;}"});
    for(const [file,prop] of [['page','ok'],['main','base']]) {
        const r=await f.receipt('Query',{code:`return q.slice('${file}.js:1',{prop:'${prop}',bridges:true})`});
        assert.equal(r.details.value.bridgeGap?.reason,'ambiguous-route',JSON.stringify(r.details.value));
        assert.match(r.content[0].text,/ambiguous-route/);
    }
});


test('IPC slice: frozen preload + const receiver + defaulted slot; shadowed alias must not cross',async t=>{
    const f=await fixture(t,{
        'main.js':"ipcMain.handle('chart:delete',async(event, request = {})=>{const x=request.revision;return {ok:true}});",
        'preload.js':"const chartAPI=Object.freeze({remove:request=>ipcRenderer.invoke('chart:delete',request)});contextBridge.exposeInMainWorld('chartAPI',chartAPI);",
        'page.js':"(()=>{const api=window.chartAPI;\nasync function valid(){const r=await api.remove({revision:12});return r.ok;}\nasync function fake(api){const r=await api.remove({revision:33});return r.ok;}\nasync function uncertain(x){return api.remove(x)} })();"});
    const run=async code=>(await f.query(code)).value;
    const request=line=>run(`const edge=await (await q.graph()).bridge('chart:delete');const caller=edge.callers.find(c=>c.line===${line});return q.slice('main.js:1',{prop:'revision',bridges:{caller}})`);
    const valid=await request(2);
    assert.equal(valid.source?.file,'page.js',JSON.stringify(valid));
    assert.equal(valid.crossings[0].argument,0);
    assert.equal((await request(3)).bridgeGap?.reason,'bridge_binding');
    assert.equal((await request(4)).bridgeGap?.reason,'default_param');
    const r=await run(`return q.slice('page.js:2',{prop:'ok',bridges:true})`);
    assert.equal(r.crossings?.[0]?.direction,'response',JSON.stringify(r));
    const fake=await run(`return q.slice('page.js:3',{prop:'ok',bridges:true})`);
    assert.deepEqual(fake.crossings,[]);
});

test('fusion I: path prototype, declaration and line selectors preserve precision',async t=>{
    const f=await fixture(t,{'m.js':'function f(v){\n  return v.length;\n}\nf([]);\n'});
    const r=await f.query(`const [file]=await q.files('m.js'), [decl]=await q.symbols({name:'f',exact:true}), [o]=await q.outline(file);
        const [hit]=await q.search('v.length',{glob:'m.js',is_regex:false});
        const u=await q.unit(decl), callers=await q.unitCallers(u.def), s=await q.slice(hit,{prop:'length'});
        return [file.at(-1),(await q.unit(file)).path,(await q.unit({...decl})).def.name,(await q.unit(o)).def.name,
          (await q.unitCallers(decl)).totalCalls,callers.totalCalls,await q.read(hit),await q.read([hit,o]),s.stop.reason,s.stop.at.line];`);
    assert.deepEqual(r.value,['s','m.js','f','f',1,1,'  return v.length;',['  return v.length;','function f(v){\n  return v.length;\n}'],'parameter',1]);
    await assert.rejects(f.query(`const [d]=await q.outline('m.js');return q.unit({...d,startLine:2})`),/declaration mismatch/);
    await assert.rejects(f.query(`return q.unit({...((await q.unit('m.js#f')).def)})`),/original parameter/);
});

test('fusion II: original UTF8 nodes, bounded field reads, projection and evidence rebind',async t=>{
    const src='\uFEFF// 🐳\r\nconst a={k:"鲸"}, b={k:2};\r\nfunction use(x){}\r\nuse(a.k); use(b.k); use({k:"茶"}); use(a.k+b.k);\r\n';
    const f=await fixture(t,{'app.js':src});
    const pre=`const r=await q.unitCallers('app.js#use');const [a,b,c,d]=r.calls.slice().sort((a,b)=>a.start-b.start).map(c=>c.args[0]);`;
    const x=await f.query(pre+`
        const s=await q.slice(b,{prop:'k'}),p=await q.slice(c,{project:'k'});
        const u=await q.unit(s.consumer);
        const text=await q.read([a,b,c,s.consumer,s.source,p.source,u.node]);
        const miss=await q.slice(a,{prop:'bad'}),amb=await q.slice(d,{prop:'k'});
        q.stageEdit(u.node,{replace:'a.k'});
        return [text,miss.stop.reason,amb.stop.reason,(await q.slice(c,{project:'missing'})).presence];`);
    assert.deepEqual(x.value,[['a.k','b.k','{k:"茶"}','b.k','2','"茶"','b.k'],'entry','ambiguous_entry','absent']);
    const done=await f.commit(x.capsule.capsuleId);
    assert.equal(f.read('app.js'),src.replace('use(b.k)','use(a.k)'));await f.revert(done.batchId);assert.equal(f.read('app.js'),src);
    for (const code of ['q.read({...a})','q.slice({...b})','q.stageEdit((await q.slice(a)).consumer,{replace:"z"})','q.read(a,{start:1,end:2})','q.slice(a,{offset:3})'])
        await assert.rejects(f.query(pre+'return '+code),/original|conflicting/);
    await assert.rejects(f.query(`const s=await q.slice({entry:'v.js',files:{'v.js':'const a={k:2};a.k'},line:1});return q.read(s.source)`),/original/);
    await assert.rejects(f.query(pre+`return q.slice({entry:'app.js',sourceSpan:{...a,path:'app.js',version:r.files[0].version}})`),/original/);
});

test('fusion II: one bridge call can also be a write value or condition',async t=>{
    const invoke = "ipcRenderer.invoke('x')";
    const src = `// 🐳\r\nfunction page(){const p=${invoke}; if(${invoke}) return p;}`;
    const f=await fixture(t,{'page.js':src,'main.js':"ipcMain.handle('x',()=>({ok:1}))"});
    const pre=`const edge=await (await q.graph()).bridge('x'); const [a,b]=edge.callers.sort((x,y)=>x.start-y.start);`;
    await assert.rejects(f.query(pre+`q.stageEdit(a,{replace:'oops'})`),/original/);
    const result=await f.query(pre+`
        const x=await q.unit(a), y=await q.unit(b);
        const text=await q.read([x.node,y.node]);
        q.stageEdit(x.node,{replace:'other()'});
        return [text,x.node.callee,y.node.callee,x.node.start===a.start,y.node.start===b.start];`);
    assert.deepEqual(result.value,[[invoke,invoke],'ipcRenderer.invoke','ipcRenderer.invoke',true,true]);
    const done=await f.commit(result.capsule.capsuleId);
    assert.equal(f.read('page.js'),src.replace(invoke,'other()'));
    await f.revert(done.batchId);
    assert.equal(f.read('page.js'),src);
});

test('fusion II: bridge anchors are readable but not directly editable',async t=>{
    const f=await fixture(t,{'page.js':"async function page(){const a=await ipcRenderer.invoke('x');return a.ok}",'main.js':"ipcMain.handle('x',()=>({ok:1}))"});
    const pre=`const edge=await (await q.graph()).bridge('x');const c=edge.callers[0];`;
    const x=await f.query(pre+`const u=await q.unit(c);const s=await q.slice('page.js:1',{prop:'ok',bridges:true});return q.read([u.node,edge.handlers[0].callback,s.crossings[0].call,s.source])`);
    assert.deepEqual(x.value,["ipcRenderer.invoke('x')","()=>({ok:1})","ipcRenderer.invoke('x')",'1']);
    await assert.rejects(f.query(pre+`q.stageEdit(c,{replace:'oops'})`),/original/);
});

test('fusion IV: opt-in lexical reads, reference candidates and innermost call branches',async t=>{
    const f=await fixture(t,{'m.js':`\ufeff// 鲸\r\nfunction send(v){return v}\r\nfunction run(o,a,b){if(a){if(b)send(o.k);}\r\nsend(o.k); send(o.k); o.k=2;}`});
    const run=async code=>(await f.query(code)).value;
    const pre=`const u=await q.unit('m.js#run',{readSites:true}),b=u.bindings.find(b=>b.name==='o'),r=b.readSites[0];`;
    assert.deepEqual(await run(pre+`return [b.reads,b.readSites.map(r=>r.member.writeTarget),await q.read([r,r.member]),(await q.unit('m.js#run')).readSitesIncluded??false]`),[[3,4,4,4],[false,false,false,true],['o','o.k'],false]);
    await assert.rejects(run(pre+`q.stageEdit(r,{replace:'x'})`),/original/);
    await assert.rejects(run(pre+`return q.read({...r})`),/original/);
    await assert.rejects(run(`return q.unit('m.js',{readSites:1})`),/boolean/);
    const res=await run(`const refs=await q.refs('send',{glob:'m.js'}),pick=line=>refs.usages.find(r=>r.line===line);
        const first=(await q.unit(pick(3))).reference,second=(await q.unit(pick(4))).reference;
        const c=(await q.unitCallers('m.js#send')).calls.find(c=>c.line===3),ctx=await q.unit(c);
        return [first.reason,first.matches[0]?.call?.start===c.start,second.reason,second.matches.length,await q.read(ctx.node),await q.read(ctx.branchChain.map(b=>b.condition))]`);
    assert.deepEqual(res.slice(0,5),[null,true,'multiple-reads',2,'send(o.k)']);
    assert.deepEqual(res[5].map(s=>s.replace(/[()]/g,'')),['b','a']);
});

test('fusion IV: replay one original parameter stop per selected call, not a top-level projection',async t=>{
    const f=await fixture(t,{'m.js':'\uFEFF// 鲸\r\nfunction take(v,w){ return v.config.name; }\r\nmodule.exports={take};',
        'c.js':`const {take}=require('./m');\ntake({name:0, config:{name:'茶'}},0);\ntake({config:{}},0);\ntake();\ntake(...xs);`});
    const pre=`const s=await q.slice('m.js:2',{prop:'name'}),r=await q.unitCallers(s.stop),at=line=>r.calls.find(c=>c.line===line);`;
    const run=async code=>(await f.query(pre+code)).value;
    assert.deepEqual(await run(`const x=await q.slice(s.stop,{caller:at(2)}),y=await q.slice(s.stop,{caller:at(3)});
        return [s.stop.reason,x.evidence,await q.read([x.consumer,x.source]),x.presence,y.presence,y.caller.index];`),
        ['parameter','static-selected-caller',['v.config.name',"'茶'"],'present','absent',0]);
    for(const [expr,why] of [['{...at(2)}','original'],['at(4)','omitted'],['at(5)','spread']])
        await assert.rejects(run(`return q.slice(s.stop,{caller:${expr}})`),new RegExp(why));
    await assert.rejects(run(`return q.slice({...s.stop},{caller:at(2)})`),/original/);
    await assert.rejects(run(`const u=await q.unit(s.stop),other=await q.unitCallers(u.def.params[1]);return q.slice(s.stop,{caller:other.calls[0]})`),/matching/);
});

test('fusion IV: direct consumers verify origins and never count writes, shadow or uncovered tail',async t=>{
    const f=await fixture(t,{'m.js':`function run(){const v={k:1}, other={k:2};use(other.k);{const v={k:3};use(v.k);}${'use(v.k);'.repeat(9)}}\nfunction save(x){x.k=1; x.k++;delete x.k;use(x.k);}`});
    const pre=`const u=await q.unit('m.js#run',{readSites:true}),b=u.bindings.find(b=>b.name==='v' && b.readSites.length===9),other=u.bindings.find(b=>b.name==='other');`;
    const run=async code=>(await f.query(pre+code)).value;
    assert.deepEqual(await run(`const from=(await q.slice(b.readSites[0].member)).source, x=await q.slice(b,{prop:'k',from}), y=await q.slice(other,{prop:'k',from});
        const w=(await q.unit('m.js#save',{readSites:true})).bindings.find(b=>b.name==='x');
        return [x.truncated,x.impacts.length,x.impacts.every(i=>i.linked&&i.sameSource),y.impacts[0].sameSource,(await q.slice(w,{prop:'k'})).impacts.length]`),[true,8,true,false,1]);
    await assert.rejects(run(`return q.slice(b,{prop:'k',from:{...b.readSites[0]}})`),/original/);
});

test('fusion IV: an unknown receiver does not erase the verified consumer or cross callback boundaries',async t=>{
    const f=await fixture(t,{'m.js':`function take(v){return v.length;}
function run(value){if(value)take(value);
if(value) [value].map(v=>take(v));}`});
    const {value}=await f.query(`const u=await q.unit('m.js#take',{readSites:true}),b=u.bindings.find(b=>b.name==='v');
        const [i]=(await q.slice(b,{prop:'length'})).impacts;
        const rows=[];
        for(const caller of (await q.unitCallers(i.stop)).calls){
            const r=await q.slice(i.stop,{caller});
            rows.push([caller.line,(await q.unit(caller)).branchChain.length,r.presence,r.field,await q.read(r.consumer),r.source,r.stop.reason]);
        }
        return [i.linked,i.sameSource,i.presence,rows.sort((a,b)=>a[0]-b[0])];`);
    assert.deepEqual(value,[true,null,'unknown',[[2,1,'unknown','length','v.length',null,'parameter'],[3,0,'unknown','length','v.length',null,'parameter']]]);
});

test('fusion IV: mixed-version host cannot silently drop readSites or a selected caller',async t=>{
    const f=await fixture(t,{'m.js':'function take(v){return v.k}\ntake({k:1});'});
    const mod=require('../VCPDistributedServer/Plugin/ProjectForge/queryPrimitives');
    const create=mod.createPrimitives;
    t.mock.method(mod,'createPrimitives',async opts=>{
        const host=await create(opts);
        return {...host,dispose:host.dispose,unit:target=>host.unit(target),
            slice:(target,opts)=>target?.sourceSpan?.caller ? host.slice('m.js:1',{prop:'k'}) : host.slice(target,opts)};
    });
    await assert.rejects(f.query(`return q.unit('m.js#take',{readSites:true})`),/host ignored readSites/);
    await assert.rejects(f.query(`const s=await q.slice('m.js:1',{prop:'k'}),r=await q.unitCallers(s.stop);
        return q.slice(s.stop,{caller:r.calls[0]})`),/host did not confirm selected caller/);
});

test('slice V: pick exact read from ambiguous line and AST, never choose nearest or discard invalid slot',async t=>{
    const f=await fixture(t,{'a.js':`\ufeff// 鲸\r\nconst a={k:1},b={k:2};\r\nuse('鲸',a.k,b.k);\r\nuse(${Array(17).fill('a.k').join(',')});`});
    const run=async c=>(await f.query(c)).value;
    const pre=`const s=await q.slice('a.js:3','k'),c=s.stop.candidates;`;
    assert.deepEqual(await run(pre+`const u=await q.unit('a.js'),n=await q.slice(u.calls.find(x=>x.line===3));
        const m=await q.slice('a.js:4');return [s.stop.reason,s.stop.truncated,await q.read(c),await q.read((await q.slice(c[1])).source),await q.read((await q.slice(n.stop.candidates[0])).source),m.stop.candidates.length,m.stop.truncated];`),['ambiguous_entry',false,['a.k','b.k'],'2','1',16,true]);
    assert.deepEqual(await run(`return [(await q.slice('a.js:3',{col:999})).stop.reason,(await q.slice('a.js:3',{col:1,prop:'k'})).stop.reason,(await q.slice('a.js:3',{col:11,prop:'no'})).stop.reason]`),['column_range','column_mismatch','entry']);
    for(const o of [{offset:-1},{line:1.5},{budget:0},{line:1,offset:0},{col:1},{prop:42},{files:{'../x.js':'x'}}]) await assert.rejects(run(`return q.slice({entry:'a.js',...${JSON.stringify(o)}})`),/invalid|conflicting|nonempty/);
    await assert.rejects(run(pre+`return q.slice({...c[0]})`),/original/);
    await assert.rejects(run(pre+`q.stageEdit(c[0],{replace:'0'})`),/original/);
});

function declarationFiles() {
    const files={};
    for(const file of ['define','registry','expose']) {
        const p=`preloads/core/${file}.js`;
        files[p]=fs.readFileSync(path.resolve(__dirname,'..',p),'utf8');
    }
    files['preloads/api/x.js']="const {invoke}=require('../core/define');module.exports={roles:['chat'],api:{pick:invoke('pick','id','options'),other:invoke('other','o').roles('utility')}};";
    return files;
}

test('slice V: declared forwarding requires verified helper, role and non-test or explicit caller',async t=>{
    const files={...declarationFiles(),'main.js':"ipcMain.handle('pick',(event,id,o)=>({ok:o.k}));",'tests/check.js':"async function f(){const v=await window.chatAPI.pick(0,{k:7});return v.ok;}"};
    const f=await fixture(t,files),run=async code=>(await f.query(code)).value;
    const pre=`const edge=await (await q.graph()).bridge('pick'),c=edge.callers[0];`;
    assert.deepEqual(await run(pre+`const s=await q.slice('main.js:1',{prop:'k',bridges:true});return [s.bridgeGap?.reason,c?.test,c?.mapping,c?.route.support?.length]`),['test-only-caller',true,'declared-positional',3]);
    const v=await run(pre+`const a=await q.slice('main.js:1',{prop:'k',bridges:{caller:c}}),b=await q.slice('tests/check.js:1',{prop:'ok',bridges:true});return [a.bridgeGap?.reason||null,a.source&&await q.read(a.source),a.crossings[0]?.argument,b.bridgeGap?.reason||null,b.presence];`);
    assert.deepEqual(v,[null,'7',1,null,'present']);
    const registry='preloads/core/registry.js';
    f.external(registry,files[registry].replace('entry.allowedRoles || definition.roles',"['utility']"));
    assert.equal(await run(pre+`return (await q.slice('main.js:1',{prop:'k',bridges:{caller:c}})).bridgeGap.reason`),'unsupported-mapping');
    f.external(registry,files[registry]);
    for(const [file,original,changed] of [
        ['expose','compatApi[name] = fn;', 'roleApi[name] = (...a)=>fn(a[0]);'],
        ['expose','const [name, { entry, roles }]','const [other, { entry, roles }]'],
        ['expose','roleApi[name] = fn;', 'roleApi[name] = fn.bind(null,0);'],
        ['registry','cachedRegistries.set(cacheKey, registry);','registry.clear();'],
        ['define','this.allowedRoles = null;',"this.allowedRoles = ['desktop'];"],
    ]) {
        const path=`preloads/core/${file}.js`,text=files[path].replace(original,changed);
        assert.notEqual(text,files[path]);f.external(path,text);
        assert.equal(await run(pre+`return (await q.slice('main.js:1',{prop:'k',bridges:{caller:c}})).bridgeGap.reason`),'unsupported-mapping',changed);
        f.external(path,files[path]);
    }
    const d='preloads/core/define.js';f.external(d,files[d].replace('args[index]','args[0]'));
    assert.equal(await run(pre+`return (await q.slice('main.js:1',{prop:'k',bridges:{caller:c}})).bridgeGap.reason`),'unsupported-mapping');
});

test('slice V: fixed permutations and conditional method keep a branch obligation',async t=>{
    const f=await fixture(t,{'main.js':"ipcMain.handle('p',(e,x,y)=>x.k);",'preload.js':"contextBridge.exposeInMainWorld('api',{pick:(a,b)=>ipcRenderer.invoke('p',b,a)})",'page.js':"function f(cond){return window.api[cond?'pick':'other']({k:1},{k:2})}"});
    const v=(await f.query(`const c=(await (await q.graph()).bridge('p')).callers[0];if(!c)return null;const a=await q.slice('main.js:1',{prop:'k',bridges:true}),b=await q.slice('main.js:1',{prop:'k',bridges:{caller:c}});return [a.bridgeGap?.reason,b.crossings[0]?.argument,b.source&&await q.read(b.source),await q.read(c.when[0]),c.when[0].truth,b.bridgeGap?.reason||null]`)).value;
    assert.deepEqual(v,['conditional-caller',1,'2','cond',true,null]);
});


test('slice V: fixed prefix and final rest retain argument provenance',async t=>{
    const f=await fixture(t,{'main.js':"ipcMain.handle('p',(e,x,y)=>y.k)",
        'preload.js':"contextBridge.exposeInMainWorld('api',{save:(unused,x,...rest)=>ipcRenderer.invoke('p',x,...rest)})",
        'page.js':"window.api.save(0,1,{k:5})"});
    const v=await f.query(`const s=await q.slice('main.js:1',{prop:'k',bridges:true});return [s.bridgeGap?.reason||null,s.crossings[0]?.argument,s.source&&await q.read(s.source),s.trace.some(x=>x[0]==='forward-rest')]`);
    assert.deepEqual(v.value,[null,2,'5',true]);
});

test('slice V: duplicate worlds require a selected window hypothesis and current load site',async t=>{
    const f=await fixture(t,{'main.js':`ipcMain.handle('p',(e,o)=>o.k);
        const w=new BrowserWindow({webPreferences:{preload:path.join(__dirname,'one.js')}});w.loadFile(path.join(__dirname,'index.html'));`,
        'index.html':'<script src="page.js"></script>', 'page.js':'window.api.pick({k:77});',
        'one.js':"contextBridge.exposeInMainWorld('api',{pick:o=>ipcRenderer.invoke('p',o)})",
        'two.js':"contextBridge.exposeInMainWorld('api',{pick:o=>ipcRenderer.invoke('q',o)})"});
    const v=await f.query(`const c=(await(await q.graph()).bridge('p')).callers[0];const get=bridges=>q.slice('main.js:1',{prop:'k',bridges});const a=await get(true),b=await get({caller:c});if(!c.window)return [c.pages,c.mapping];const text=await q.read(c.window.load);c.window.load.version='x';return [a.bridgeGap.reason,b.crossings[0]?.scope,b.source&&await q.read(b.source),text.startsWith('w.loadFile'),(await get({caller:c})).bridgeGap.reason]`);
    assert.deepEqual(v.value,['ambiguous-route','selected-window-candidate','77',true,'ambiguous-route']);
});


test('slice V: selected conditional forwarding candidates stay separate from IPC proof',async t=>{
    const adapter=`export function create(api){
        const method=k=>api[k].bind(api);
        const dispatch=(k,...args)=>method(k)(...args);
        return Object.freeze({save(type,id,options){return dispatch(type==='group'?'other':'pick',id,options)}});
    }`;
    const files={...declarationFiles(), 'adapter.js':adapter,
        'main.js':"ipcMain.handle('pick',(e,id,o)=>o.k)",
        'index.js':`import { create as make } from './adapter.js';import { install } from './business.js';
            const api=window.chatAPI || window.fallback;const repo=make(api);const service=install({repo});`,
        'business.js':`export function install({repo}){return flag=>repo.save('user',42,flag?{k:3}:undefined)}`};
    const f=await fixture(t,files);
    const code=`const s=await q.slice('main.js:1',{prop:'k',bridges:{forwards:true}}),c=s.bridgeGap.forwards.candidates[0];
        if(!c)return s.bridgeGap.reason;
        const [a,b]=c.argument.branches,yes=await q.slice(a.value,{project:'k'}),no=await q.slice(b.value,{project:'k'});
        const g=await (await q.graph()).bridge('pick',{forwards:true});
        return [s.presence,s.crossings.length,c.index,c.when.map(v=>v.truth),await q.read([...c.when,a.when,b.value,yes.source]),no.field,no.presence,await q.read(g.forwards.candidates[0].chain[4])];`;
    assert.deepEqual((await f.query(code)).value,['unknown',0,2,[true,false],['window.chatAPI',"type==='group'",'flag','undefined','3'],'k','unknown','api[k].bind(api)']);
    const receipt=await f.receipt('Query',{code:`return q.slice('main.js:1',{prop:'k',bridges:{forwards:true}})`,format:'md'});
    assert.match(receipt.content[0].text,/conditional-forward/);
    for(const change of [adapter.replace('bind(api)','bind(other)'),adapter.replace('method(k)(...args)','(args.reverse(),method(k)(...args))'),adapter.replace('...args);','...args.map(f));')]){
        f.external('adapter.js',change);
        assert.equal((await f.query(code)).value,'missing-caller');
    }
});


test('slice V: old indexer cannot confirm a reordered mapping with bridgeUsed alone',async()=>{
    const {createBridgeReader}=require('../VCPDistributedServer/Plugin/ProjectForge/queryBridge');
    const files={'main.js':"ipcMain.handle('p',(e,x,y)=>x.k)",'pre.js':"contextBridge.exposeInMainWorld('api',{pick:(a,b)=>ipcRenderer.invoke('p',b,a)})",'page.js':'window.api.pick(0,1)'};
    const g={files:new Map([['main.js',{}],['pre.js',{exposes:[{name:'api',keys:['pick']}]}],['page.js',{globalsUsed:[{name:'api'}]}]]),registers:new Map([['p',[{path:'main.js',method:'handle',line:1}]]]),directCalls:new Map([['p',[{path:'pre.js',method:'invoke',line:1}]]]),membership:new Map(),bridgeRefs:new Map(),pushes:new Map(),apisByChannel:new Map(),apisByName:new Map(),pages:new Map(),dynamic:[],stats:{},decls:{apis:[]}};
    const reader=createBridgeReader({graph:async()=>g,read:async p=>Buffer.from(files[p])});
    const h=(await reader.bridge('p')).handlers[0];
    const s=await reader.follow({coordinates:'raw-utf8',bridgeUsed:false,stop:{reason:'parameter',at:{file:h.path,...h.params[1]}},versions:{[h.path]:h.version}}, {},true,async()=>({bridgeUsed:true}));
    assert.equal(s.bridgeGap.reason,'unsupported-indexer');
});

test('solve fusion: core returns original unit, caller, slice and graph anchors without granting writes',
    {skip:process.env.PROJECTFORGE_Z3_BINARY?false:'requires trusted Z3'},async t=>{
    const f=await fixture(t,{'page.js':"async function page(){const a=await ipcRenderer.invoke('x');return a.ok}",
        'main.js':"ipcMain.handle('x',()=>({ok:1}))",'m.js':"function use(v){return v.n}\nfunction run(ok){if(ok)use({n:2});}"});
    const pre=`const edge=await (await q.graph()).bridge('x'), c=edge.callers[0];
        const s=await q.slice('page.js:1',{prop:'ok',bridges:true});
        const p=await q.slice('m.js:1',{prop:'n'}), call=(await q.unitCallers(p.stop)).calls[0];
        const cond=(await q.unit(call)).branchChain[0].condition;`;
    const r=await f.query(pre+`const v=Number(await q.read(s.source));
        const b=await q.solve({vars:{x:'Int'},constraints:[{expr:['=', 'x',v],at:s.source},true],
            cases:[[{expr:['>', 'x',v],at:c}],[{expr:true,at:call},{expr:['<=','x',2],at:cond}]],core:true,timeoutMs:1000});
        const [a,d]=b.results, resumed=await q.slice(p.stop,{caller:d.evidence[1].at});
        return [a.core,await q.read(a.evidence.map(e=>e.at)),a.evidence[1].at===c,d.evidence[1].at===call,
            resumed.evidence,d.evidence.map(e=>e.index),await q.read(d.evidence[2].at),JSON.stringify(b).includes('evidence'),q.stagedEdits().count];`);
    assert.deepEqual(r.value,[[0,2],['1',"ipcRenderer.invoke('x')"],true,true,'static-selected-caller',[0,2,3],'ok',false,0]);
    await assert.rejects(f.query(pre+`return q.solve({vars:{},constraints:[{expr:true,at:{...c}}]})`),/original registered/);
    await assert.rejects(f.query(pre+`const a=await q.solve({vars:{},constraints:[{expr:true,at:c}],timeoutMs:1000});
        q.stageEdit(a.evidence[0].at,{replace:'oops'})`),/original/);
});