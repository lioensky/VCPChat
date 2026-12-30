'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { runQuery, disposeWarmWorker } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner.js');
const {
    buildLineIndex,
    extractNodeSnippet,
    MAX_SNIPPET_CHARS,
} = require('../VCPDistributedServer/Plugin/ProjectForge/queryUnit.js');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js');
const exe = 'projectforge_indexer' + (process.platform === 'win32' ? '.exe' : '');
const targetDir = path.resolve(__dirname, '../rust_projectforge_indexer/target');
const binary = process.env.PF_INDEXER_BIN || process.env.PF_SERVICE_BINARY
    || ['release', 'debug'].map((p) => path.join(targetDir, p, exe)).find((p) => require('node:fs').existsSync(p))
    || require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient').resolveDefaultBinaryPath();

async function makeWorkspace(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-default-proj-'));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });
    return dir;
}

test('q exposes only the canonical 13 read-only and two staging methods', async (t) => {
    const root = await makeWorkspace(t);
    const keys = await runQuery({
        root,
        code: 'return Object.keys(q).sort();',
    });
    assert.deepEqual(keys, [
        'diff',
        'files',
        'graph',
        'history',
        'outline',
        'read',
        'refs',
        'search',
        'slice',
        'solve',
        'stageEdit',
        'stagedEdits',
        'symbols',
        'unit',
        'unitCallers',
    ]);
});

test('default return path projects incrementally before full serialization and protects scalars + compact evidence', async (t) => {
    const root = await makeWorkspace(t);
    const out = await runQuery({
        root,
        limits: { maxOutputBytes: 2048 },
        code: `
            const samples = [];
            for (let i = 0; i < 5000; i++) {
                if (i < 100) {
                    samples.push({ id: i, payload: 'sample-' + i + '-' + 'x'.repeat(80) });
                } else {
                    Object.defineProperty(samples, i, {
                        enumerable: true,
                        get() { throw new Error('tail element ' + i + ' should never be serialized or touched'); },
                    });
                }
            }
            const suspects = [
                { id: 'ex-1', file: 'src/a.js', reason: 'missing-guard' },
                { id: 'ex-2', file: 'src/b.js', reason: 'type-mismatch' },
            ];
            return {
                total: 5000,
                matched: 4998,
                exceptions: suspects.length,
                suspects,
                samples,
            };
        `,
    });

    assert.equal(out._truncated, true);
    assert.equal(Buffer.byteLength(JSON.stringify(out), 'utf8'), out.shownBytes);
    assert.ok(out.shownBytes <= 2048);
    assert.ok(out.totalBytes > 2048);
    // Tier 0 scalars & Tier 1 compact suspects survive 100% intact without any explicit q.report call.
    assert.equal(out.total, 5000);
    assert.equal(out.matched, 4998);
    assert.equal(out.exceptions, 2);
    assert.deepEqual(out.suspects, [
        { id: 'ex-1', file: 'src/a.js', reason: 'missing-guard' },
        { id: 'ex-2', file: 'src/b.js', reason: 'type-mismatch' },
    ]);
    assert.ok(Array.isArray(out.samples) && out.samples.length > 0 && out.samples.length < 30);
});

test('top-level huge array stops incrementally before touching tail elements and rejects cycles/BigInt', async (t) => {
    const root = await makeWorkspace(t);
    const out = await runQuery({
        root,
        limits: { maxOutputBytes: 1024 },
        code: `
            const arr = [];
            for (let i = 0; i < 4000; i++) {
                if (i < 64) arr.push({ idx: i, text: 'row-' + 'z'.repeat(70) });
                else {
                    Object.defineProperty(arr, i, {
                        enumerable: true,
                        get() { throw new Error('touched tail ' + i); },
                    });
                }
            }
            return arr;
        `,
    });
    assert.equal(out._truncated, true);
    assert.equal(Buffer.byteLength(JSON.stringify(out), 'utf8'), out.shownBytes);
    assert.ok(out.shownBytes <= 1024);
    assert.ok(Array.isArray(out.items) && out.items.length > 0 && out.items.length < 20);

    await assert.rejects(
        () => runQuery({ root, code: 'const a = {}; a.self = a; return a;' }),
        /QUERY_SERIALIZE_ERROR/,
    );
    await assert.rejects(
        () => runQuery({ root, code: 'return { n: 1n };' }),
        /QUERY_SERIALIZE_ERROR/,
    );
});

test('coverage gaps surface automatically in diagnostics and Query receipt even when script ignores .meta', async (t) => {
    const root = await makeWorkspace(t);
    await fs.writeFile(path.join(root, 'a.js'), 'export function target() {}\ntarget(); target(); target(); target(); target(); target(); target();\n');
    await fs.writeFile(path.join(root, 'b.js'), 'hit\nhit\nhit\nhit\n');

    // 1. Complete search -> zero coverage gaps
    let diagComplete = null;
    await runQuery({
        root,
        onDiagnostics: (d) => { diagComplete = d; },
        code: 'const h = await q.search("hit", { glob: "b.js" }); return h.length;',
    });
    assert.equal(diagComplete.coverage.status, 'complete');
    assert.equal(diagComplete.coverage.gaps.length, 0);

    // 2. Partial search (hit_limit) -> automatically recorded without reading .meta
    let diagPartial = null;
    await runQuery({
        root,
        onDiagnostics: (d) => { diagPartial = d; },
        code: 'const h = await q.search("hit", { glob: "b.js", max_results: 2 }); return h.length;',
    });
    assert.equal(diagPartial.coverage.status, 'partial');
    assert.equal(diagPartial.coverage.gaps.length, 1);
    assert.equal(diagPartial.coverage.gaps[0].op, 'search');
    assert.ok(diagPartial.coverage.gaps[0].reasons.includes('hit_limit'));

    // 3. End-to-end ProjectForgeService receipt automatically includes coverage gap warning without script reading .meta
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-cov-svc-'));
    await fs.writeFile(path.join(root, 'broken.js'), Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0xff, 0xfe, 0x0a]));
    t.after(async () => {
        await forge._test.resetForTests();
        await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
    });
    const ws = { id: 'cov-demo', alias: 'demo', path: root, enabled: true };
    await forge._test.resetForTests();
    forge.initialize({
        dbPath: path.join(dataDir, 'cov.db'),
        serviceBinaryPath: binary,
        workspaceService: { list: () => [ws], getActiveWorkspaceId: () => ws.id },
    });
    const created = await forge.processToolCall({ command: 'CreateProject', name: 'cov-auto', workspace: 'demo', maid: 'test' });
    const projectId = created.details.project.id;

    const textOf = (res) => String(res?.content?.[0]?.text ?? res?.text ?? res?.result ?? '');
    const cleanRes = await forge.processToolCall({
        command: 'Query',
        projectId,
        maid: 'test',
        code: 'const h = await q.search("hit", { glob: "b.js" }); return h.length;',
    });
    assert.ok(textOf(cleanRes).length > 0);
    assert.doesNotMatch(textOf(cleanRes), /证据完整性缺口/);

    const cappedRes = await forge.processToolCall({
        command: 'Query',
        projectId,
        maid: 'test',
        code: 'const h = await q.search("hit", { glob: "b.js", max_results: 2 }); return h.length;',
    });
    assert.match(textOf(cappedRes), /证据完整性缺口：.*q\.search\(partial: hit_limit/);

    assert.match(textOf(cappedRes), /原生 1 次.*未计量/);
    assert.doesNotMatch(textOf(cappedRes), /唯一文件 0|唯一扫描 0 B/);
    for (const max_results of [3, 4, 5]) {
        const res = await forge.processToolCall({ command: 'Query', projectId, maid: 'test',
            code: `const h = await q.search('hit',{glob:'b.js',max_results:${max_results}}); return [h.length,h.meta];` });
        const [count, meta] = res.details.value;
        assert.equal(count, Math.min(4, max_results));
        assert.equal(meta.hitLimitReached, max_results <= 4);
        assert.equal(meta.coverage, max_results < 4 ? 'partial' : 'complete');
        assert.equal(/hit_limit|证据完整性缺口|达到单次命中上限/.test(textOf(res)), max_results < 4);
    }

    const skippedCallerRes = await forge.processToolCall({
        command: 'Query',
        projectId,
        maid: 'test',
        code: 'const r = await q.unitCallers("a.js#target"); return r.totalCalls;',
    });
    assert.match(textOf(skippedCallerRes), /证据完整性缺口：.*q\.unitCallers\(partial: skipped_files/);
});

test('extractNodeSnippet preserves hit anchor and grows monotonically as contextLines increases', () => {
    const longPre = Array.from({ length: 6 }, (_, i) => `const pre${i} = "${'P'.repeat(170)}";`).join('\n');
    const hitLine = 'const hitMarker = criticalCall(alpha, beta, gamma);';
    const longPost = Array.from({ length: 6 }, (_, i) => `const post${i} = "${'Q'.repeat(170)}";`).join('\n');
    const src = `${longPre}\n${hitLine}\n${longPost}\n`;
    const buf = Buffer.from(src, 'utf8');
    const idx = buildLineIndex(buf);
    const start = buf.indexOf(Buffer.from('criticalCall', 'utf8'));
    const end = start + Buffer.byteLength('criticalCall(alpha, beta, gamma)', 'utf8');

    const lineSet = (snippet) => new Set(
        snippet.split('\n').map((l) => /^(\d+) \| /.exec(l)).filter(Boolean).map((m) => Number(m[1])),
    );

    const s0 = extractNodeSnippet(idx, { line: 7, start, end }, 0);
    const s1 = extractNodeSnippet(idx, { line: 7, start, end }, 1);
    const s2 = extractNodeSnippet(idx, { line: 7, start, end }, 2);
    const s5 = extractNodeSnippet(idx, { line: 7, start, end }, 5);

    for (const s of [s0, s1, s2, s5]) {
        assert.ok(s.length <= MAX_SNIPPET_CHARS);
        assert.match(s, /7 \| .*criticalCall\(alpha, beta, gamma\)/);
    }
    const l0 = lineSet(s0);
    const l1 = lineSet(s1);
    const l2 = lineSet(s2);
    const l5 = lineSet(s5);
    assert.ok(l0.has(7));
    for (const ln of l0) assert.ok(l1.has(ln), `context=1 dropped line ${ln}`);
    for (const ln of l1) assert.ok(l2.has(ln), `context=2 dropped line ${ln}`);
    for (const ln of l2) assert.ok(l5.has(ln), `context=5 dropped line ${ln}`);
    assert.ok(l1.size > l0.size);
});

test('warm queryPool reuses a worker 20 times without MaxListenersExceededWarning', async (t) => {
    const root = await makeWorkspace(t);
    disposeWarmWorker();
    t.after(disposeWarmWorker);

    const warnings = [];
    const onWarning = (w) => warnings.push(w);
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));

    for (let i = 0; i < 20; i++) {
        const res = await runQuery({ root, code: `return ${i} * 2;` });
        assert.equal(res, i * 2);
    }
    const maxListenersWarnings = warnings.filter((w) => w && w.name === 'MaxListenersExceededWarning');
    assert.equal(maxListenersWarnings.length, 0, `unexpected warnings: ${maxListenersWarnings.map(w => w.message).join('; ')}`);
});
