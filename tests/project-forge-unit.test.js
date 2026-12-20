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