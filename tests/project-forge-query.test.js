'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
    createPrimitives,
    normalizeLimits,
    DEFAULT_LIMITS,
} = require('../VCPDistributedServer/Plugin/ProjectForge/queryPrimitives.js');
const { runQuery, LIMITS } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner.js');
const linkGraph = require('../VCPDistributedServer/Plugin/ProjectForge/linkGraph.js');

test('query providers cross IPC and an unused warm worker is acquired once', async t => {
    const root = await makeWorkspace(t);
    const { disposeWarmWorker, getWarmPoolStats } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner.js');
    disposeWarmWorker();
    t.after(disposeWarmWorker);
    const entry = { id: 2, batch_id: 3, file_path: 'a.js', maid: 'tester', op: 'edit' };
    const ledgerProvider = {
        async history(opts) { assert.equal(opts.actor, 'tester'); return { nodes: [entry] }; },
        async diff(opts) { assert.deepEqual(opts, { node: 'n2' }); return { entries: [{ ...entry, patch: '+line' }] }; },
    };
    const refsProvider = async (name, opts, ctx) => {
        assert.equal(ctx.root, await fs.realpath(root));
        assert.equal(opts.limit, 2);
        return { name, declarations: [{ path: 'a.js', line: 1 }], usages: [], folded: [], counts: {} };
    };
    const before = getWarmPoolStats();
    assert.deepEqual(await runQuery({ root, ledgerProvider, refsProvider, code: `
        const r = await q.refs('x', { limit: 2 });
        const [h] = await q.history({ actor: 'tester' });
        const [d] = await q.diff(h);
        return [r.name, r.declarations[0].endsWith('.js'), r.declarations[0].length, h.node, h.batch, [...h].join(''), d.patch];
    ` }), ['x', true, 4, 'n2', 'b3', 'a.js', '+line']);
    assert.equal(getWarmPoolStats().idle, true);
    assert.equal(await runQuery({ root, code: 'return 42' }), 42);
    assert.equal(getWarmPoolStats().hits, before.hits + 1);
    const idle = getWarmPoolStats();
    assert.equal(await runQuery({ root, code: 'return 1', allowPrewarm: false }), 1);
    assert.equal(await runQuery({ root, code: 'return 2', limits: { maxHeapMiB: 96 } }), 2);
    assert.equal(getWarmPoolStats().hits, idle.hits);
    assert.equal(getWarmPoolStats().misses, idle.misses + 2);
    assert.equal(getWarmPoolStats().maxHeapMiB, LIMITS.maxHeapMiB);
});

test('q.graph reuses an injected graph cache while preserving glob scoping', async t => {
    const root = await makeWorkspace(t);
    const indexer = makeIndexer();
    let hits = 0;
    const graphCache = {
        async getGraph(actualRoot, opts) {
            assert.equal(actualRoot, await fs.realpath(root));
            assert.equal(opts.indexer, indexer);
            hits++;
            return { graph: { files: new Map([['a.js', {}], ['b.css', {}]]), deps: new Map(), rdeps: new Map() } };
        },
    };
    assert.deepEqual(await runQuery({ root, indexer, graphCache, code: 'return (await q.graph("*.js")).files()' }), ['a.js']);
    assert.equal(hits, 1);
    assert.equal(indexer.calls.facts, 0);
});

test('working-tree diff confines Git metadata and disables repository filters', async t => {
    const root = await makeWorkspace(t);
    const { execFileSync } = require('node:child_process');
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    const diff = code => runQuery({ root, code });
    assert.equal((await diff('return q.diff()')).isGitRepo, false);
    git('init');
    await writeFile(root, '.gitattributes', 'a.txt filter=probe\n');
    await writeFile(root, 'a.txt', 'before\n');
    git('add', '--', 'a.txt');
    git('config', 'filter.probe.clean', 'echo ran > filter-ran.txt; cat');
    git('config', 'filter.probe.required', 'true');
    await writeFile(root, 'a.txt', 'after\n');
    const result = await diff('return q.diff({ path: "a.txt", contextLines: 0 })');
    assert.equal(result.isGitRepo, true);
    assert.deepEqual(result.files, [{ path: 'a.txt', status: 'M' }]);
    assert.match(result.patch, /\+after/);
    await assert.rejects(fs.stat(path.join(root, 'filter-ran.txt')), { code: 'ENOENT' });
    assert.match((await diff('return q.diff({ staged: true })')).patch, /\+before/);
    await writeFile(root, '.git/commondir', '../../outside\n');
    await assert.rejects(diff('return q.diff()'), /metadata directory escapes/);
    await fs.rename(path.join(root, '.git'), path.join(root, 'metadata'));
    await fs.symlink(path.join(root, 'metadata'), path.join(root, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(diff('return q.diff()'), /symbolic link/);
    await fs.unlink(path.join(root, '.git'));
    await writeFile(root, '.git', 'gitdir: ../outside\n');
    await assert.rejects(diff('return q.diff()'), /metadata directory escapes/);
});

test('pathological glob is polynomial and depth-four truncation retains a skeleton', () => {
    const { _test } = require('../VCPDistributedServer/Plugin/ProjectForge/queryPrimitives.js');
    const { softTruncateJson } = require('../VCPDistributedServer/Plugin/ProjectForge/queryTruncation.cjs');
    const start = performance.now();
    assert.equal(_test.matchSimpleGlob('a'.repeat(1024), '*a'.repeat(16) + 'b'), false);
    assert.ok(performance.now() - start < 100);
    const out = softTruncateJson(JSON.stringify({ a: { b: { c: { d: { e: [{ big: 'x'.repeat(5000) }] } } } } }), 900);
    assert.equal(out.truncated, true);
    assert.deepEqual(out.value.a.b.c.d.e, [{}]);
});

async function makeWorkspace(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-query-test-'));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });
    return dir;
}

async function writeFile(root, rel, text) {
    const abs = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, text, 'utf8');
    return abs;
}

function makeIndexer({ symbols = [], hits = [], facts = null } = {}) {
    const calls = { outline: 0, findSymbols: 0, facts: 0 };
    return {
        usable: true,
        calls,
        async outline() {
            calls.outline += 1;
            return { symbols };
        },
        async findSymbols() {
            calls.findSymbols += 1;
            return {
                hits,
                total: hits.length,
                scanned: 1,
                parsed: 1,
                truncated: false,
            };
        },
        async facts() {
            calls.facts += 1;
            return typeof facts === 'function' ? facts() : facts;
        },
    };
}

test('createPrimitives exposes only the canonical query methods and host budgets', async (t) => {
    const root = await makeWorkspace(t);
    const q = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: {
            maxPrimitiveSteps: 3,
            maxFiles: 7,
            maxFileBytes: 100,
            maxTotalBytes: 200,
        },
    });

    assert.deepEqual(Object.keys(q).sort(), ['diff', 'files', 'graph', 'history', 'outline', 'read', 'refs', 'search', 'slice', 'solve', 'symbols', 'unit', 'unitCallers']);
    assert.equal(Object.prototype.propertyIsEnumerable.call(q, 'limits'), false);
    assert.equal(q.limits.maxPrimitiveSteps, 3);
    assert.equal(q.limits.maxFiles, 7);
    assert.equal(q.limits.maxFileBytes, 100);
    assert.equal(q.limits.maxTotalBytes, 200);
    for (const alias of [
        'maxSteps', 'stepBudget', 'maxReadBytes',
        'maxConcurrency', 'maxConcurrentRpc', 'concurrency',
    ]) {
        assert.equal(q.limits[alias], undefined);
    }
    assert.ok(Object.isFrozen(q));
    assert.ok(Object.isFrozen(q.limits));

    const clamped = normalizeLimits({
        maxPrimitiveSteps: 0,
        maxFileBytes: 1,
        maxTotalBytes: 1,
        maxSteps: 3,
        maxConcurrency: 2,
    });
    assert.equal(clamped.maxPrimitiveSteps, 1);
    assert.equal(clamped.maxFileBytes, 1);
    assert.equal(clamped.maxTotalBytes, 1);
    assert.equal(clamped.maxSteps, undefined);
    assert.equal(clamped.maxConcurrency, undefined);

    const raised = normalizeLimits({
        maxPrimitiveSteps: 9999,
        maxFileBytes: 1024 * 1024,
        maxTotalBytes: 16 * 1024 * 1024,
    });
    assert.equal(raised.maxPrimitiveSteps, 9999);
    assert.equal(raised.maxFileBytes, 1024 * 1024);
    assert.equal(raised.maxTotalBytes, 16 * 1024 * 1024);
    assert.equal(DEFAULT_LIMITS.maxPrimitiveSteps, 256);
    assert.equal(DEFAULT_LIMITS.maxFileBytes, 512 * 1024);
    assert.equal(DEFAULT_LIMITS.maxTotalBytes, 24 * 1024 * 1024);
});

test('q.files reuses workspace ignores and supports comma/brace globs', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'a.txt', 'a');
    await writeFile(root, 'src/b.js', 'b');
    await writeFile(root, 'src/nested/c.md', 'c');
    await writeFile(root, 'node_modules/ignored.js', 'ignored');
    await writeFile(root, 'vendor/ignored.js', 'ignored');
    await writeFile(root, '.git/secret.txt', 'secret');
    await writeFile(root, '.DS_Store', 'junk');
    await writeFile(root, 'desktop.ini', 'junk');
    await writeFile(root, 'ignored-by-git.txt', 'ignored by root gitignore');
    await writeFile(root, 'src/generated.txt', 'ignored by root gitignore');
    await writeFile(root, '.gitignore', 'ignored-by-git.txt\nsrc/generated.txt\n');
    await writeFile(root, 'customvenv/pyvenv.cfg', 'home = fake\n');
    await writeFile(root, 'customvenv/inside.py', 'alpha');

    const q = await createPrimitives({ root, indexer: makeIndexer() });
    const braceHits = await q.files('**/*.{txt,js,md}');
    assert.deepEqual(braceHits.map((item) => item.path), [
        'a.txt', 'src/b.js', 'src/nested/c.md',
    ]);
    assert.ok(braceHits.every((item) => Number.isInteger(item.size)));

    const all = await q.files();
    const paths = all.map((item) => item.path);
    assert.ok(paths.includes('a.txt'));
    for (const ignored of [
        'node_modules/ignored.js',
        'vendor/ignored.js',
        '.git/secret.txt',
        '.DS_Store',
        'desktop.ini',
        'ignored-by-git.txt',
        'src/generated.txt',
        'customvenv/pyvenv.cfg',
        'customvenv/inside.py',
    ]) {
        assert.equal(paths.includes(ignored), false, `${ignored} should be ignored`);
    }

    assert.deepEqual((await q.files('*.txt,*.md')).map((item) => item.path), ['a.txt']);
    assert.deepEqual((await q.files('src/**/*.js')).map((item) => item.path), ['src/b.js']);

    const limited = await createPrimitives({ root, indexer: makeIndexer(), limits: { maxFiles: 1 } });
    assert.equal((await limited.files()).length, 1);
    await assert.rejects(q.files(123), /q\.files: glob must be a string/);
});

test('q.read range: CRLF across chunks, byte cutoff and stream cleanup on early close, error or abort', async t => {
    const root = await makeWorkspace(t);
    await fs.writeFile(path.join(root, 'range.txt'), 'nonempty');
    const plain = await createPrimitives({ root, signal: null });
    t.after(() => plain.dispose?.());
    assert.equal(await plain.read('range.txt:1'), 'nonempty');
    const { PassThrough } = require('node:stream');
    const { getEventListeners } = require('node:events');
    const io = require('node:fs');
    const controller = new AbortController();
    const signal = controller.signal;
    const warnings = [];
    const q = await createPrimitives({root, signal, limits:{maxFileBytes:7}, onWarning:w => warnings.push(w)});
    t.after(() => q.dispose?.());
    let stream, send;
    t.mock.method(io, 'createReadStream', () => {
        stream = new PassThrough({encoding:'utf8'});
        setImmediate(send, stream);
        return stream;
    });
    const cleaned = () => {
        assert.equal(stream.destroyed, true);
        assert.equal(getEventListeners(signal, 'abort').length, 0);
    };
    send = s => { s.write('skip\r'); s.write('\n鲸\r\n鲸\r\nextra\n'); };
    assert.equal(await q.read('range.txt:2-3'), '鲸\n鲸');
    assert.deepEqual(warnings, []);
    cleaned();
    send = s => s.write('鲸🐳extra\nkept out\n');
    assert.equal(await q.read('range.txt:1-10'), '鲸🐳');
    assert.equal(warnings.length, 1);
    cleaned();
    send = s => s.destroy(new Error('range IO fault'));
    await assert.rejects(q.read('range.txt:1-2'), /range IO fault/);
    cleaned();
    send = s => { s.write('first\n'); controller.abort(); };
    await assert.rejects(q.read('range.txt:1-2'), /已被取消/);
    cleaned();
});

test('q.read range options share the legacy slice, warnings and payload budget', async t => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'range.txt', 'first\r\n鲸\r\nthree\r\nlast\r\n');
    const warnings = [];
    const q = await createPrimitives({ root, onWarning: w => warnings.push(w) });
    const expected = await q.read('range.txt:2-3');
    assert.equal(expected, '鲸\nthree');
    assert.deepEqual(await Promise.all(['range.txt:2-3'].map(q.read)), [expected]);
    assert.equal(await q.read('range.txt', { startLine: 2, endLine: 3 }), expected);
    assert.equal(await q.read({ path: 'range.txt' }, { start: 2, end: 3 }), expected);
    assert.equal(await q.read('range.txt', { start: 4, end: 20 }), 'last');
    assert.equal(await q.read('range.txt', { start: 5, end: 6 }), '');
    assert.ok(warnings.some(w => w.includes('range.txt:5-6')));
    await assert.rejects(q.read('../outside.txt', { start: 1, end: 1 }), /outside project root/);
    const tight = await createPrimitives({ root, limits: { maxTotalBytes: 3 } });
    assert.equal(await tight.read('range.txt', { start: 2, end: 2 }), '鲸');
    await assert.rejects(tight.read('range.txt:1'), /cumulative read budget/);
});

test('q.read forwards ranges through the Worker without changing file entries or map callbacks', async t => {
    const root = await makeWorkspace(t);
    const text = 'one\ntwo\nthree\nfour\n';
    await writeFile(root, 'data.txt', text);
    const result = await runQuery({ root, code: `
        const [file] = await q.files('data.txt');
        return Promise.all([
            q.read(file, { startLine: 2, endLine: 3 }), q.read(file.path, { start: 1, end: 1 }),
            q.read({ path: file.path, startLine: 3, endLine: 4 }), q.read(file, undefined),
            ...[file, file.path].map(q.read)
        ]);
    ` });
    assert.deepEqual(result, ['two\nthree', 'one', 'three\nfour', text, text, text]);
});

test('q.read rejects malformed options and competing selectors rather than reading the whole file', async t => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'data.txt', 'one\ntwo\n');
    const q = await createPrimitives({ root });
    const pair = { start: 1, end: 2 };
    const invalid = [null, 2, [], {}, { start: 1 }, { endLine: 2 }, { start: 1, endLine: 2 },
        { ...pair, start: 0 }, { ...pair, end: 0 }, { ...pair, start: 1.5 }, { ...pair, start: '1' },
        { ...pair, end: 2 ** 53 }, { ...pair, start: 3 }, { ...pair, typo: 1 },
        { ...pair, startLine: 1, endLine: 2 }];
    for (const opts of invalid) await assert.rejects(q.read('data.txt', opts), /q\.read:.*startLine/);
    await assert.rejects(q.read('data.txt', undefined, 2), /q\.read:.*startLine/);
    await assert.rejects(q.read('data\n.txt', pair), /single-line path/);
    for (const suffix of [':1', ':1-2', ':head:2', ':tail:2', '#fn']) {
        await assert.rejects(q.read('data.txt' + suffix, pair), /q\.read:.*selector/);
    }
    const rejected = await runQuery({ root, code: `
        const bad = [() => q.read('data.txt', { lines: '1-2' }), () => q.read('data.txt', 1, 2),
            () => q.read({ path: 'data.txt', startLine: 1, endLine: 1 }, { start: 1, end: 2 })];
        const out = [];
        for (const f of bad) { try { await f(); out.push(false); } catch (e) { out.push(e.message.includes('q.read:')); } }
        return out;
    ` });
    assert.deepEqual(rejected, [true, true, true]);
});

test('q.read returns full, line-range and symbol slices with boundary checks', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'data.txt', 'one\ntwo\nthree\nfour\n');
    await writeFile(root, 'code.js', 'function alpha() {\n  return 1;\n}\n');
    const indexer = makeIndexer({
        symbols: [
            { name: 'alpha', qualified: 'alpha()', kind: 'function', start: 1, end: 2 },
        ],
    });
    const q = await createPrimitives({ root, indexer });

    assert.equal(await q.read('data.txt'), 'one\ntwo\nthree\nfour\n');
    assert.equal(await q.read('data.txt:2-3'), 'two\nthree');
    assert.equal(await q.read('data.txt:3-99'), 'three\nfour');
    assert.equal(await q.read('data.txt:5-6'), '');
    assert.equal(await q.read('data.txt:head:2'), 'one\ntwo');
    assert.equal(await q.read('data.txt:tail:2'), 'three\nfour');
    await assert.rejects(q.read('data.txt:tail:0'), /invalid tail count/);
    await assert.rejects(q.read('data.txt:3-2'), /invalid line range/);
    assert.equal(await q.read('code.js#alpha()'), 'function alpha() {\n  return 1;');
    await assert.rejects(q.read('code.js#missing'), /symbol "missing" not found/);
    await assert.rejects(q.read('../outside.txt'), /outside project root/);
    await assert.rejects(q.read(path.join(os.tmpdir(), 'pf-query-outside.txt')), /outside project root/);

    const outside = path.join(os.tmpdir(), `pf-query-outside-${process.pid}-${Date.now()}.txt`);
    await fs.writeFile(outside, 'secret', 'utf8');
    t.after(async () => fs.rm(outside, { force: true }));
    const link = path.join(root, 'link.txt');
    let linked = false;
    try {
        await fs.symlink(outside, link, 'file');
        linked = true;
    } catch {
        // Windows 可能因开发者模式/权限不允许创建符号链接；../ 用例仍覆盖词法边界。
    }
    if (linked) {
        await assert.rejects(q.read('link.txt'), /outside project root/);
        assert.equal((await q.files()).some((item) => item.path === 'link.txt'), false);
    }
});

test('missing Query paths report project-relative candidates without choosing a file', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'modules/global-settings-manager.js', 'correct\nline two\n');
    await writeFile(root, 'other/global-settings-manager.js', 'same name');
    await writeFile(root, 'node_modules/global-settings-manager.js', 'ignored');
    const q = await createPrimitives({ root, indexer: makeIndexer() });
    const wrong = 'modules/settings/global-settings-manager.js';
    for (const suffix of ['', ':2-2', '#render']) {
        await assert.rejects(q.read(wrong + suffix), error => {
            assert.equal(error.code, 'QUERY_PATH_NOT_FOUND');
            assert.ok(error.message.includes(wrong + suffix));
            assert.ok(error.message.includes('"modules/global-settings-manager.js' + suffix + '"'));
            assert.ok(error.message.includes('"other/global-settings-manager.js' + suffix + '"'));
            assert.ok(!error.message.includes('node_modules'));
            assert.ok(!error.message.includes(root));
            return true;
        });
    }
    const canonicalRoot = await fs.realpath(root);
    await assert.rejects(q.outline(path.join(canonicalRoot, wrong)), error => {
        assert.equal(error.code, 'QUERY_PATH_NOT_FOUND');
        assert.ok(error.message.includes(wrong));
        assert.ok(!error.message.includes(canonicalRoot));
        return true;
    });
    await assert.rejects(q.read('no-such-name.js'), /project-relative path.*q\.files\(\)/);
    assert.equal(await q.read('modules/global-settings-manager.js:2-2'), 'line two');
});
test('q.search covers all text files, literal fallback, globs, context and ignores', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'notes.txt', 'Alpha one\nbeta two\nALPHA three\nvalue [ here\n');
    await writeFile(root, 'src/code.js', 'const alpha = 1;\n');
    await writeFile(root, 'readme.md', 'alpha docs\n');
    await writeFile(root, 'blob.weird', 'alpha without an allowlisted extension\n');
    await writeFile(root, 'image.bin', 'alpha\0binary\n');
    await writeFile(root, 'literal.txt', 'a.b\naxb\n');
    await writeFile(root, 'node_modules/dep.js', 'alpha in node_modules\n');
    await writeFile(root, 'ignored-by-git.txt', 'alpha in gitignored file\n');
    await writeFile(root, '.gitignore', 'ignored-by-git.txt\n');

    const q = await createPrimitives({ root, indexer: makeIndexer() });
    const hits = await q.search('alpha');
    assert.equal(hits.some((hit) => hit.path === 'blob.weird'), true);
    assert.equal(hits.some((hit) => hit.path === 'image.bin'), false);
    assert.equal(hits.some((hit) => hit.path === 'node_modules/dep.js'), false);
    assert.equal(hits.some((hit) => hit.path === 'ignored-by-git.txt'), false);
    assert.equal(hits.some((hit) => hit.path === 'readme.md'), true);

    const txtHits = await q.search('alpha', { glob: '*.txt' });
    assert.deepEqual(txtHits.map((hit) => [hit.path, hit.line]), [
        ['notes.txt', 1], ['notes.txt', 3],
    ]);

    const caseHits = await q.search('ALPHA', { case_sensitive: true });
    assert.deepEqual(caseHits.map((hit) => [hit.path, hit.line]), [['notes.txt', 3]]);

    const bracketHits = await q.search('[', { glob: 'notes.txt' });
    assert.deepEqual(bracketHits.map((hit) => hit.line), [4]);

    const contextHits = await q.search('beta', { context_lines: 1, glob: 'notes.txt' });
    assert.equal(contextHits.length, 1);
    assert.deepEqual(contextHits[0].context, ['1: Alpha one', '3: ALPHA three']);

    const commaHits = await q.search('alpha', { glob: '*.txt,*.md' });
    assert.equal(commaHits.some((hit) => hit.path === 'src/code.js'), false);
    assert.equal(commaHits.some((hit) => hit.path === 'readme.md'), true);

    const literalHits = await q.search('a.b', { glob: 'literal.txt', is_regex: false });
    assert.deepEqual(literalHits.map((hit) => hit.line), [1]);
    const regexHits = await q.search('a.b', { glob: 'literal.txt' });
    assert.deepEqual(regexHits.map((hit) => hit.line), [1, 2]);

    await assert.rejects(q.search('x', { glob: 42 }), /q\.search: glob must be a string/);
});

test('q.outline and q.symbols project native fields and enforce AST limits', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'code.js', 'function alpha() {\n  return 1;\n}\n');
    await writeFile(root, 'big.js', 'x'.repeat(2048));
    const outlineSymbols = [
        {
            name: 'alpha',
            qualified: 'alpha()',
            kind: 'function',
            start: 1,
            end: 2,
            signature: 'function alpha()',
        },
    ];
    const symbolHits = [
        {
            path: 'code.js',
            name: 'alpha',
            qualified: 'alpha()',
            kind: 'function',
            start: 1,
            end: 2,
        },
    ];
    const indexer = makeIndexer({ symbols: outlineSymbols, hits: symbolHits });
    const q = await createPrimitives({ root, indexer, limits: { maxAstFileBytes: 1024 } });

    assert.deepEqual(await q.outline('code.js'), [
        {
            name: 'alpha',
            qualifiedName: 'alpha()',
            kind: 'function',
            startLine: 1,
            endLine: 2,
            signature: 'function alpha()',
        },
    ]);
    assert.deepEqual(await q.symbols({ name: 'alpha', limit: 1 }), [
        {
            path: 'code.js',
            name: 'alpha',
            qualifiedName: 'alpha()',
            kind: 'function',
            startLine: 1,
            endLine: 2,
        },
    ]);
    await assert.rejects(
        q.outline('big.js'),
        (error) => error && error.code === 'QUERY_FILE_TOO_LARGE' && /exceeds 1024 bytes/.test(error.message),
    );
    await assert.rejects(q.outline('../code.js'), /outside project root/);
    await assert.rejects(q.symbols({ glob: 7 }), /q\.symbols: glob must be a string/);

    const noIndexer = await createPrimitives({ root, indexer: null });
    await assert.rejects(noIndexer.outline('code.js'), /q\.outline: AST indexer is not available/);
    await assert.rejects(noIndexer.symbols(), /q\.symbols: AST indexer is not available/);
});

test('q.graph returns a plain JSON snapshot and graph(glob) is explicitly scoped', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'src/a.js', 'require("./b.js");\n');
    await writeFile(root, 'src/b.js', 'module.exports = 1;\n');
    await writeFile(root, 'lib/c.js', 'module.exports = 2;\n');
    const facts = {
        files: [
            {
                path: 'src/a.js',
                kind: 'js',
                requires: [{ spec: './b.js', line: 1 }],
                ipc: [{ side: 'register', channel: 'demo:ping', method: 'handle', line: 4 }],
            },
            { path: 'src/b.js', kind: 'js' },
            { path: 'lib/c.js', kind: 'js' },
        ],
        scanned: 3,
        parsed: 3,
        truncated: false,
    };
    const q = await createPrimitives({ root, indexer: makeIndexer({ facts }) });
    const full = await q.graph();

    assert.deepEqual(full.files, ['lib/c.js', 'src/a.js', 'src/b.js']);
    assert.deepEqual(full.deps['src/a.js'][0], { path: 'src/b.js', line: 1, kind: 'require' });
    assert.deepEqual(full.rdeps['src/b.js'][0], { path: 'src/a.js', line: 1, kind: 'require' });
    assert.deepEqual(full.ipc.find((item) => item.path === 'src/a.js'), {
        channel: 'demo:ping',
        direction: 'handle',
        side: 'register',
        method: 'handle',
        path: 'src/a.js',
        line: 4,
    });
    assert.equal(full.truncated, false);
    assert.equal(full.stats.scanned, 3);
    assert.equal(typeof full.depsOf, 'undefined');
    assert.equal(typeof full.rdepsOf, 'undefined');
    assert.equal(typeof full.files.map, 'function');
    assert.equal(typeof JSON.stringify(full), 'string');

    const scoped = await q.graph('src/*.js');
    assert.deepEqual(scoped.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scoped.deps['src/a.js'][0], { path: 'src/b.js', line: 1, kind: 'require' });
    assert.deepEqual(scoped.rdeps['src/b.js'][0], { path: 'src/a.js', line: 1, kind: 'require' });
    assert.equal(scoped.deps['lib/c.js'], undefined);
    assert.equal(scoped.ipc.some((item) => item.path === 'lib/c.js'), false);
    assert.equal(scoped.stats.filtered, true);
    assert.equal(scoped.stats.glob, 'src/*.js');
    assert.equal(scoped.stats.matchedFiles, 2);
    assert.equal(scoped.stats.totalFiles, 3);

    const none = await q.graph('nope/**');
    assert.deepEqual(none.files, []);
    assert.deepEqual(none.deps, {});
    assert.deepEqual(none.rdeps, {});
    assert.deepEqual(none.ipc, []);
    assert.equal(none.stats.filtered, true);
    assert.equal(none.stats.matchedFiles, 0);

    const withoutFacts = await createPrimitives({ root, indexer: makeIndexer({ facts: null }) });
    await assert.rejects(withoutFacts.graph(), /q\.graph: AST indexer facts unavailable/);

    const originalBuildGraph = linkGraph.buildGraph;
    try {
        linkGraph.buildGraph = () => ({ files: {}, deps: {}, rdeps: {}, stats: {}, dynamic: [] });
        const malformed = await createPrimitives({ root, indexer: makeIndexer({ facts: { files: [] } }) });
        await assert.rejects(malformed.graph(), /q\.graph: graph structure mismatch/);
    } finally {
        linkGraph.buildGraph = originalBuildGraph;
    }
});

test('concurrent reads share one atomic total budget without a private concurrency cap', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'a.txt', 'a'.repeat(80));
    await writeFile(root, 'b.txt', 'b'.repeat(80));

    const tight = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: { maxFileBytes: 128, maxTotalBytes: 100 },
    });
    const settled = await Promise.allSettled([tight.read('a.txt'), tight.read('b.txt')]);
    assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = settled.find((item) => item.status === 'rejected');
    assert.equal(rejected.reason.code, 'QUERY_READ_BUDGET_EXCEEDED');
    assert.match(rejected.reason.message, /cumulative read budget 100 bytes exceeded/);

    const loose = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: {
            maxFileBytes: 1024,
            maxTotalBytes: 4096,
            maxConcurrency: 1,
        },
    });
    assert.equal(loose.limits.maxConcurrency, undefined);
    const values = await Promise.all([
        loose.read('a.txt'),
        loose.read('b.txt'),
        loose.read('a.txt'),
        loose.read('b.txt'),
    ]);
    assert.deepEqual(values.map((value) => value.length), [80, 80, 80, 80]);
});

test('q.search soft-stops on scan budgets with a warning while q.read keeps the hard payload budget', async (t) => {
    const root = await makeWorkspace(t);
    for (let i = 0; i < 20; i += 1) {
        await writeFile(root, `f${String(i).padStart(2, '0')}.txt`, `needle ${'x'.repeat(30)}\n`);
    }
    await writeFile(
        root,
        'big.txt',
        `needle\n${Array.from({ length: 20 }, () => 'x'.repeat(20)).join('\n')}\n`,
    );

    // 搜索扫描字节触顶：保留已捕获的命中并挂提示，不再抛 QUERY_READ_BUDGET_EXCEEDED。
    const scanWarnings = [];
    const budgeted = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: { maxFileBytes: 64, maxTotalBytes: 100, maxSearchScanBytes: 100, maxSearchResults: 100 },
        onWarning: (message) => scanWarnings.push(message),
    });
    assert.deepEqual((await budgeted.search('needle')).map((hit) => hit.path), ['f00.txt', 'f01.txt']);
    assert.equal(scanWarnings.length, 1);
    assert.match(scanWarnings[0], /q\.search\("needle"\): 扫描触及预算上限（扫描字节达到上限 \(100 字节\)），已返回当前捕获的 2 条命中/);

    // 搜索不占用 q.read 的载荷预算：同一实例里 20 个文件全部搜到，读文件仍按 maxTotalBytes 硬失败。
    const q = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: { maxFileBytes: 64, maxTotalBytes: 100, maxSearchResults: 100 },
    });
    const hits = await q.search('needle');
    assert.equal(hits.length, 20);
    assert.equal(hits.some((hit) => hit.path === 'big.txt'), false);
    await q.read('f00.txt');
    await q.read('f01.txt');
    await assert.rejects(
        q.read('f02.txt'),
        (error) => error && error.code === 'QUERY_READ_BUDGET_EXCEEDED' &&
            /cumulative read budget 100 bytes exceeded/.test(error.message),
    );

    // 整文件超限：按行安全截断返回前缀，而不是 QUERY_FILE_TOO_LARGE。
    const reader = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: { maxFileBytes: 64, maxTotalBytes: 1024 },
    });
    const prefix = await reader.read('big.txt');
    // 预算 64 字节：needle(6) + 2 行 x（各 20 + 1 换行）= 48 字节，第 3 行会到 69 > 64。
    assert.equal(prefix, `needle\n${Array.from({ length: 2 }, () => 'x'.repeat(20)).join('\n')}`);
    assert.equal(await reader.read('big.txt:1-1'), 'needle');

    // 经 worker 的端到端路径：提示透传到调用方，查询本身成功返回。
    const warnings = [];
    const value = await runQuery({
        root,
        indexer: makeIndexer(),
        limits: { maxFileBytes: 64, maxSearchScanBytes: 100, maxOutputBytes: 64 * 1024 },
        warnings,
        code: `
            const hits = await q.search("needle");
            const prefix = await q.read("big.txt");
            return { paths: hits.map((hit) => hit.path), prefix };
        `,
    });
    assert.deepEqual(value.paths, ['f00.txt', 'f01.txt']);
    assert.equal(value.prefix, prefix);
    assert.equal(warnings.length, 2);
    assert.ok(warnings.some((w) => /q\.search\("needle"\).*扫描字节达到上限/.test(w)));
    assert.ok(warnings.some((w) => /q\.read\("big\.txt"\): 文件大小 \(\d+ 字节\) 超过单次上限 \(64 字节\)/.test(w)));
});

test('runQuery resolves raw JSON values and rebuilds graph methods', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'a.txt', 'hello\n');
    const indexer = makeIndexer({
        facts: {
            files: [{ path: 'a.txt', kind: 'text' }],
            scanned: 1,
            parsed: 0,
            truncated: false,
        },
    });

    const value = await runQuery({
        root,
        indexer,
        code: `
            const files = await q.files("*.txt");
            const text = await q.read("a.txt");
            const graph = await q.graph();
            return {
                files,
                text,
                graphFiles: graph.files(),
                hasDepsOf: typeof graph.depsOf === "function",
                hasRdepsOf: typeof graph.rdepsOf === "function",
                hasIpc: typeof graph.ipc === "function",
                truncated: graph.truncated
            };
        `,
        limits: { maxOutputBytes: 64 * 1024 },
    });

    assert.deepEqual(value.files.map((item) => item.path), ['a.txt']);
    assert.equal(value.text, 'hello\n');
    assert.deepEqual(value.graphFiles, ['a.txt']);
    assert.equal(value.hasDepsOf, true);
    assert.equal(value.hasRdepsOf, true);
    assert.equal(value.hasIpc, true);
    assert.equal(value.truncated, false);

    assert.equal(await runQuery({ root, indexer, code: 'return "raw";' }), 'raw');
    assert.deepEqual(await runQuery({ root, indexer, code: 'return [1, 2];' }), [1, 2]);
});

test('runQuery shares maxTotalBytes across Promise.all primitives', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'a.txt', 'a'.repeat(80));
    await writeFile(root, 'b.txt', 'b'.repeat(80));

    const value = await runQuery({
        root,
        indexer: makeIndexer(),
        code: `
            const settled = await Promise.allSettled([q.read("a.txt"), q.read("b.txt")]);
            return settled.map((item) => item.status === "fulfilled"
                ? { status: item.status, value: item.value }
                : { status: item.status, message: item.reason.message });
        `,
        limits: {
            maxFileBytes: 100,
            maxTotalBytes: 100,
            maxOutputBytes: 64 * 1024,
        },
    });
    assert.equal(value.filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = value.find((item) => item.status === 'rejected');
    assert.match(rejected.message, /cumulative read budget 100 bytes exceeded/);
});

test('runQuery enforces step budget, cancellation and timeout', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'a.txt', 'a');
    const indexer = makeIndexer();

    await assert.rejects(
        runQuery({
            root,
            indexer,
            code: 'await q.files(); await q.files(); await q.files(); return 1;',
            limits: { maxPrimitiveSteps: 2, maxOutputBytes: 64 * 1024 },
        }),
        /step/i,
    );

    const aborter = new AbortController();
    const pending = runQuery({
        root,
        indexer,
        code: 'await new Promise(() => {}); return 1;',
        signal: aborter.signal,
        timeoutMs: 5000,
    });
    setTimeout(() => aborter.abort(), 50);
    await assert.rejects(
        pending,
        (error) => error && (error.code === 'QUERY_ABORTED' || /QUERY_ABORTED/.test(error.message)),
    );

    await assert.rejects(
        runQuery({
            root,
            indexer,
            code: 'await new Promise(() => {}); return 1;',
            timeoutMs: 150,
        }),
        (error) => error && (error.code === 'QUERY_TIMEOUT' || /QUERY_TIMEOUT/.test(error.message)),
    );
});

test('runQuery returns a legal truncated frame instead of oversized raw output', async (t) => {
    const root = await makeWorkspace(t);
    const value = await runQuery({
        root,
        indexer: makeIndexer(),
        code: 'return "x".repeat(20000);',
        limits: { maxOutputBytes: 1024 },
    });
    assert.equal(value && value._truncated, true);
    assert.equal(typeof value.preview, 'string');
    assert.ok(value.totalBytes > 1024);
});

test('recursive brace glob supports wildcards, nesting, optional empty branch and malformed braces safely', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'root.js', 'const marker = "root";\r\nendHere\r\n');
    await writeFile(root, 'modules/a/b.js', 'const marker = "nested";\n');
    await writeFile(root, 'modules/a/c.mjs', 'const marker = "mjs";\n');
    await writeFile(root, 'Groupmodules/g.js', 'const marker = "group";\n');
    await writeFile(root, 'src/b/d/deep.js', 'const marker = "deep";\n');
    await writeFile(root, 'foo.js', 'const marker = "foo";\n');
    await writeFile(root, 'foo.test.js', 'const marker = "footest";\n');

    const q = await createPrimitives({ root, indexer: makeIndexer() });

    const rootAndModules = await q.files('{*.js,modules/**/*.js}');
    assert.deepEqual(rootAndModules.map((f) => f.path), ['foo.js', 'foo.test.js', 'modules/a/b.js', 'root.js']);

    const dualExt = await q.files('{modules,Groupmodules}/**/*.{js,mjs}');
    assert.deepEqual(dualExt.map((f) => f.path), ['Groupmodules/g.js', 'modules/a/b.js', 'modules/a/c.mjs']);

    const nestedBrace = await q.files('src/{a,b/{c,d}}/*.js');
    assert.deepEqual(nestedBrace.map((f) => f.path), ['src/b/d/deep.js']);

    const optionalBranch = await q.files('foo{,.test}.js');
    assert.deepEqual(optionalBranch.map((f) => f.path), ['foo.js', 'foo.test.js']);

    // 未闭合或空花括号不得抛正则语法错误
    assert.deepEqual(await q.files('unclosed{*.js'), []);
    assert.deepEqual(await q.files('empty{}.js'), []);

    // Windows CRLF 文件上的行尾 $ 锚点必须被多行快筛无损命中
    const crlfHits = await q.search('endHere$', { glob: '{*.js,modules/**/*.js}' });
    assert.deepEqual(crlfHits.map((h) => [h.path, h.line]), [['root.js', 2]]);
});

test('runQuery exposes dual string/object q.files entries, path unwrapping and q.graph string/object forms', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'modules/a.js', 'function alpha() { return 1; }\n');
    await writeFile(root, 'modules/b.js', 'function beta() { return 2; }\n');
    await writeFile(root, 'other/c.js', 'function gamma() { return 3; }\n');
    const indexer = makeIndexer({
        symbols: [{ name: 'alpha', qualified: 'alpha', kind: 'function', start: 1, end: 1 }],
        facts: {
            files: [
                { path: 'modules/a.js', kind: 'js', requires: [{ spec: './b.js', line: 1 }] },
                { path: 'modules/b.js', kind: 'js' },
                { path: 'other/c.js', kind: 'js' },
            ],
            scanned: 3,
            parsed: 3,
            truncated: false,
        },
    });

    const result = await runQuery({
        root,
        indexer,
        code: `
            const all = await q.files('**/*');
            const modFiles = all.filter(f => f.startsWith('modules/') && f.endsWith('.js'));
            const first = modFiles[0];
            const readByObj = await q.read(first);
            const readByTemplate = await q.read(\`\${first}:1-1\`);
            const outlineByObj = await q.outline(first);
            const gStr = await q.graph('modules/*.js');
            const gObj = await q.graph({ glob: 'modules/*.js' });
            return {
                rawEntry: first,
                splitLen: first.split('/').length,
                regexMatch: /modules\\/a\\.js$/.test(first),
                readEqual: readByObj.trim() === readByTemplate.trim(),
                outlineCount: outlineByObj.length,
                gStrFiles: gStr.files(),
                gObjFiles: gObj.files(),
                depsByObj: gStr.depsOf(first).map(d => d.path),
            };
        `,
    });

    assert.deepEqual(result.rawEntry, { path: 'modules/a.js', size: 'function alpha() { return 1; }\n'.length });
    assert.equal(result.splitLen, 2);
    assert.equal(result.regexMatch, true);
    assert.equal(result.readEqual, true);
    assert.equal(result.outlineCount, 1);
    assert.deepEqual(result.gStrFiles, ['modules/a.js', 'modules/b.js']);
    assert.deepEqual(result.gObjFiles, ['modules/a.js', 'modules/b.js']);
    assert.deepEqual(result.depsByObj, ['modules/b.js']);

    await assert.rejects(
        runQuery({ root, indexer, code: 'return await q.graph(123);' }),
        /q\.graph: expected a glob string or \{ glob \}/,
    );
});

test('q.search diagnostics report skipped large files and budget error guides to CodeSearcher family plugins', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'a.txt', `needle ${'a'.repeat(50)}\n`);
    await writeFile(root, 'b.txt', `needle ${'b'.repeat(50)}\n`);
    await writeFile(root, 'huge.txt', `needle ${'h'.repeat(300)}\n`);

    const q = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: { maxFileBytes: 120, maxTotalBytes: 90, maxSearchBytes: 90, maxSearchResults: 10 },
    });
    await assert.rejects(
        q.search('needle'),
        (error) => error &&
            error.code === 'QUERY_READ_BUDGET_EXCEEDED' &&
            /cumulative read budget 90 bytes exceeded/.test(error.message) &&
            /工程共索引 3 个文件/.test(error.message) &&
            /CodeSearcher 系列插件/.test(error.message),
    );
    const diag = q.getDiagnostics();
    assert.equal(diag.workspaceTotalFiles, 3);
    assert.equal(diag.searches.length, 1);
    assert.equal(diag.searches[0].budgetExceeded, true);
});

test('orthogonal read/search budgets deduplicate repeated searches, clip minified lines, and clear on dispose()', async (t) => {
    const root = await makeWorkspace(t);
    for (let i = 0; i < 6; i += 1) {
        await writeFile(root, `mod/f${i}.js`, `// padding ${'x'.repeat(20 * 1024)}\nconst token_${i} = "HIT_${i}";\n`);
    }
    await writeFile(root, 'mod/mid-390k.js', `${'a'.repeat(390 * 1024)}\nconst bigSourceHit = "MID_OK";\n`);
    await writeFile(root, 'mod/minified.js', `${'z'.repeat(2500)}NEEDLE_IN_MINIFIED${'w'.repeat(2500)}\n`);

    const q = await createPrimitives({ root, indexer: makeIndexer(), cacheScan: true });
    // 同目录连续搜索 6 次：唯一文件计费仅计 1 遍，后 5 次全走热缓存，且绝不扣减 q.read 载荷预算
    for (let i = 0; i < 6; i += 1) {
        const hits = await q.search(`HIT_${i}`, { glob: 'mod/**/*.js' });
        assert.equal(hits.length, 1);
        assert.equal(hits[0].path, `mod/f${i}.js`);
    }
    // 390 KiB 源码文件（>256 KiB 且 <=1 MiB）可被 q.search 正常检出
    const midHits = await q.search('MID_OK', { glob: 'mod/**/*.js' });
    assert.deepEqual(midHits.map((h) => h.path), ['mod/mid-390k.js']);

    // 超长 minified 单行命中必须围绕匹配点截断，防止撑爆 IPC 帧
    const miniHits = await q.search('NEEDLE_IN_MINIFIED', { glob: 'mod/minified.js' });
    assert.equal(miniHits.length, 1);
    assert.match(miniHits[0].text, /NEEDLE_IN_MINIFIED/);
    assert.match(miniHits[0].text, /已截取匹配窗口/);
    assert.ok(miniHits[0].text.length < 1100);

    // 验证载荷池与扫描池完全正交：8 次搜索后 totalBytesUsed 依然为 0
    const beforeDispose = q.getDiagnostics();
    assert.equal(beforeDispose.totalBytesUsed, 0);
    assert.equal(beforeDispose.uniqueSearchFiles, 8);
    assert.ok(beforeDispose.searchBytesUsed < 1024 * 1024);
    assert.ok(beforeDispose.searches.slice(1, 6).every((s) => s.diskReads === 0 && s.cacheHits >= 6));
    assert.ok(beforeDispose.searchCacheBytes > 0);

    // dispose() 钩子必须彻底清零缓存与去重账本
    q.dispose();
    const afterDispose = q.getDiagnostics();
    assert.equal(afterDispose.uniqueSearchFiles, 0);
    assert.equal(afterDispose.searchCacheBytes, 0);
});

test('runQuery supports repeated overlapping q.search across the same files without draining q.read budget', async (t) => {
    const root = await makeWorkspace(t);
    for (let i = 0; i < 5; i += 1) {
        await writeFile(root, `src/s${i}.js`, `const marker_${i} = ${i};\n${'x'.repeat(30 * 1024)}\n`);
    }
    let diag = null;
    const value = await runQuery({
        root,
        indexer: makeIndexer(),
        onDiagnostics: (d) => { diag = d; },
        code: `
            const h0 = await q.search('marker_0', { glob: 'src/**/*.js' });
            const h1 = await q.search('marker_1', { glob: 'src/**/*.js' });
            const h2 = await q.search('marker_2', { glob: 'src/**/*.js' });
            const h3 = await q.search('marker_3', { glob: 'src/**/*.js' });
            const h4 = await q.search('marker_4', { glob: 'src/**/*.js' });
            const slice = await q.read('src/s0.js:1-1');
            return { counts: [h0.length, h1.length, h2.length, h3.length, h4.length], slice };
        `,
    });
    assert.deepEqual(value.counts, [1, 1, 1, 1, 1]);
    assert.equal(value.slice, 'const marker_0 = 0;');
    assert.equal(diag.uniqueSearchFiles, 5);
    assert.equal(diag.totalBytesUsed, Buffer.byteLength('const marker_0 = 0;', 'utf8'));
    assert.equal(diag.searches[0].diskReads, 5);
    assert.equal(diag.searches[4].diskReads, 0);
    assert.equal(diag.searches[4].cacheHits, 5);
});


test('q.read soft-clamps out-of-range starts, empty files, and oversized slices with non-fatal warnings', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'empty.js', '');
    await writeFile(root, 'sample.js', 'line1\nline2\nline3\n');
    await writeFile(root, 'wide.txt', '第一行中文\n第二行很长很长的内容\n第三行末尾\n');
    const symBody = Array.from({ length: 10 }, (_, i) => `  const k${i} = 1;`).join('\n');
    await writeFile(root, 'sym.js', `function bigFn() {\n${symBody}\n}\n`);
    const indexer = makeIndexer({
        symbols: [{ name: 'bigFn', qualified: 'bigFn', kind: 'function', start: 1, end: 12 }],
    });

    const warnings = [];
    const value = await runQuery({
        root,
        indexer,
        limits: { maxFileBytes: 42, maxOutputBytes: 64 * 1024 },
        warnings,
        code: `
            const [past, empty, ok, head, tail, cap, tailCap, symCap] = await Promise.all([
                q.read('sample.js:1200-1500'),
                q.read('empty.js:1-10'),
                q.read('sample.js:2-99'),
                q.read('sample.js:head:2'),
                q.read('sample.js:tail:2'),
                q.read('wide.txt:1-3'),
                q.read('wide.txt:tail:3'),
                q.read('sym.js#bigFn'),
            ]);
            return { past, empty, ok, head, tail, cap, tailCap, symCap };
        `,
    });

    assert.equal(value.past, '');
    assert.equal(value.empty, '');
    assert.equal(value.ok, 'line2\nline3');
    assert.equal(value.head, 'line1\nline2');
    assert.equal(value.tail, 'line2\nline3');
    assert.equal(value.cap, '第一行中文');
    assert.equal(value.tailCap, '第三行末尾');
    assert.match(value.symCap, /^function bigFn/);
    assert.ok(Buffer.byteLength(value.symCap, 'utf8') <= 42);
    assert.ok(!value.cap.includes('\uFFFD'));
    assert.equal(warnings.length, 5);
    assert.ok(warnings.some((w) => /sample\.js:1200-1500.*3 行/.test(w)));
    assert.ok(warnings.some((w) => /empty\.js:1-10.*0 行/.test(w)));
    assert.ok(warnings.some((w) => /wide\.txt:1-3/.test(w)));
    assert.ok(warnings.some((w) => /wide\.txt:tail:3/.test(w)));
    assert.ok(warnings.some((w) => /sym\.js#bigFn/.test(w)));
});

test('q.search glob without a slash matches file names in every directory', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'top.js', 'alpha top\n');
    await writeFile(root, 'src/nested.js', 'alpha nested\n');
    await writeFile(root, 'src/deep/deeper.js', 'alpha deeper\n');
    await writeFile(root, 'src/notes.txt', 'alpha notes\n');
    const q = await createPrimitives({ root, indexer: makeIndexer() });

    const byName = await q.search('alpha', { glob: '*.js' });
    assert.deepEqual(byName.map((hit) => hit.path), ['src/deep/deeper.js', 'src/nested.js', 'top.js']);
    // 含斜杠的模式仍按完整相对路径匹配，不会越层；反斜杠写法等价。
    const byPath = await q.search('alpha', { glob: 'src/*.js' });
    assert.deepEqual(byPath.map((hit) => hit.path), ['src/nested.js']);
    const byBackslash = await q.search('alpha', { glob: 'src\\*.js' });
    assert.deepEqual(byBackslash.map((hit) => hit.path), ['src/nested.js']);
    const mixed = await q.search('alpha', { glob: '*.txt,src/**/*.js' });
    assert.deepEqual(mixed.map((hit) => hit.path), ['src/deep/deeper.js', 'src/nested.js', 'src/notes.txt']);
});

test('q.search reports the scanned-file cap as a non-fatal warning', async (t) => {
    const root = await makeWorkspace(t);
    for (let i = 0; i < 10; i += 1) {
        await writeFile(root, `n${String(i).padStart(2, '0')}.txt`, 'target\n');
    }
    const warnings = [];
    const q = await createPrimitives({
        root,
        indexer: makeIndexer(),
        limits: { maxSearchFiles: 3 },
        onWarning: (message) => warnings.push(message),
    });
    assert.deepEqual((await q.search('target')).map((hit) => hit.path), ['n00.txt', 'n01.txt', 'n02.txt']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /扫描文件数达到上限 \(3 个\)），已返回当前捕获的 3 条命中/);
});

test('q.graph accepts both a glob string and { glob } on the host and through the worker', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'src/a.js', 'module.exports = 1;\n');
    await writeFile(root, 'lib/b.js', 'module.exports = 2;\n');
    const indexer = makeIndexer({
        facts: {
            files: [{ path: 'src/a.js', kind: 'js' }, { path: 'lib/b.js', kind: 'js' }],
            scanned: 2,
            parsed: 2,
            truncated: false,
        },
    });

    const q = await createPrimitives({ root, indexer });
    assert.deepEqual((await q.graph('src/*.js')).files, ['src/a.js']);
    assert.deepEqual((await q.graph({ glob: 'src/*.js' })).files, ['src/a.js']);
    assert.deepEqual((await q.graph()).files, ['lib/b.js', 'src/a.js']);
    await assert.rejects(q.graph(42), /q\.graph: expected a glob string or \{ glob \}/);
    await assert.rejects(q.graph({ glob: 42 }), /q\.graph: expected a glob string or \{ glob \}/);

    const value = await runQuery({
        root,
        indexer,
        code: `
            const byString = await q.graph("src/*.js");
            const byObject = await q.graph({ glob: "lib/*.js" });
            return {
                byString: byString.files(),
                byObject: byObject.files(),
                edges: byObject.depsOf("lib/b.js"),
            };
        `,
    });
    assert.deepEqual(value.byString, ['src/a.js']);
    assert.deepEqual(value.byObject, ['lib/b.js']);
    assert.deepEqual(value.edges, []);
});

test('path records forward string methods to path and unpack as primitive targets', async (t) => {
    const root = await makeWorkspace(t);
    const body = 'const a = 1;\nconst b = 2;\n';
    await writeFile(root, 'src/a.js', body);
    await writeFile(root, 'src/b.js', 'const c = 3;\n');
    await writeFile(root, 'notes.txt', 'plain\n');
    const indexer = makeIndexer({
        symbols: [{ name: 'doThing', qualified: 'doThing', kind: 'function', start: 1, end: 1 }],
        hits: [{ path: 'src/a.js', name: 'doThing', qualified: 'doThing', kind: 'function', start: 1, end: 1 }],
    });

    const value = await runQuery({
        root,
        indexer,
        code: `
            const files = await q.files();
            const jsFiles = files.filter((item) => item.endsWith(".js"));
            const first = jsFiles[0];
            const symbols = await q.symbols({ name: "doThing" });
            const hits = await q.search("const c");
            return {
                jsPaths: jsFiles.map((item) => item.path),
                template: \`\${first}:1\`,
                startsWith: first.startsWith("src/"),
                ownKeys: Object.keys(first),
                serialized: JSON.stringify(first),
                plainSpread: { ...first },
                outlined: (await q.outline(first)).map((item) => item.name),
                direct: await q.read(first),
                symbolSlice: await q.read(symbols[0]),
                hitPath: hits[0].path,
                hitEndsWith: hits[0].endsWith(".js"),
                sizeType: typeof first.size,
                stillObject: typeof first === "object",
            };
        `,
    });
    assert.deepEqual(value.jsPaths, ['src/a.js', 'src/b.js']);
    assert.equal(value.template, 'src/a.js:1');
    assert.equal(value.startsWith, true);
    assert.deepEqual(value.ownKeys, ['path', 'size']);
    assert.deepEqual(JSON.parse(value.serialized), { path: 'src/a.js', size: Buffer.byteLength(body, 'utf8') });
    assert.deepEqual(value.plainSpread, { path: 'src/a.js', size: Buffer.byteLength(body, 'utf8') });
    assert.deepEqual(value.outlined, ['doThing']);
    assert.equal(value.direct, body);
    assert.equal(value.symbolSlice, 'const a = 1;');
    assert.equal(value.hitPath, 'src/b.js');
    assert.equal(value.hitEndsWith, true);
    assert.equal(value.sizeType, 'number');
    assert.equal(value.stillObject, true);
});

test('runQuery truncation keeps every top-level key, nested records and oversized first elements', async (t) => {
    const root = await makeWorkspace(t);
    const indexer = makeIndexer();

    // 两个同等大小的大字段：旧截断器会把先处理的那个清空成 []。
    const twin = await runQuery({
        root,
        indexer,
        code: 'return { a: ["x".repeat(9000)], b: ["y".repeat(9000)] };',
        limits: { maxOutputBytes: 4096 },
    });
    assert.equal(twin._truncated, true);
    assert.equal(twin.a.length, 1);
    assert.equal(twin.b.length, 1);
    assert.ok(twin.a[0].length > 1500 && twin.b[0].length > 1500);
    assert.ok(Math.abs(twin.a[0].length - twin.b[0].length) < 32);
    assert.equal(Buffer.byteLength(JSON.stringify(twin), 'utf8'), twin.shownBytes);

    // 二级普通对象：旧截断器只处理顶层数组/字符串，会整包坍缩成 shownItems: 0。
    const nested = await runQuery({
        root,
        indexer,
        code: 'return { left: { keep: "ok", blob: "z".repeat(9000) }, right: { keep: "fine", blob: "w".repeat(9000) } };',
        limits: { maxOutputBytes: 4096 },
    });
    assert.equal(nested._truncated, true);
    assert.equal(nested.left.keep, 'ok');
    assert.equal(nested.right.keep, 'fine');
    assert.ok(nested.left.blob.length > 1000 && nested.right.blob.length > 1000);

    const surrogate = await runQuery({
        root,
        indexer,
        code: 'return "\u{1F600}".repeat(5000);',
        limits: { maxOutputBytes: 2048 },
    });
    assert.equal(surrogate._truncated, true);
    // 不劈碎代理对：预览里每个字符都是完整的 4 字节 Emoji。
    assert.equal(surrogate.preview.length % 2, 0);
    assert.equal(Buffer.byteLength(surrogate.preview, 'utf8'), (surrogate.preview.length / 2) * 4);

    // 单个数组的首元素超限时缩水保留 [first]，而不是清空。
    const firstKept = await runQuery({
        root,
        indexer,
        code: 'return [{ text: "q".repeat(9000), tag: "keep" }];',
        limits: { maxOutputBytes: 2048 },
    });
    assert.equal(firstKept._truncated, true);
    assert.equal(firstKept.items.length, 1);
    assert.equal(firstKept.items[0].tag, 'keep');
    assert.ok(firstKept.items[0].text.length > 1000);

    const { softTruncateJson } = require('../VCPDistributedServer/Plugin/ProjectForge/queryWorker.cjs');
    const direct = softTruncateJson(JSON.stringify({ a: ['1'.repeat(9000)], b: ['2'.repeat(9000)] }), 4096);
    assert.equal(direct.truncated, true);
    assert.equal(direct.value.a.length, 1);
    assert.equal(direct.value.b.length, 1);
});

test('default query budgets expose canonical read and search scan budgets', () => {
    assert.equal(DEFAULT_LIMITS.maxPrimitiveSteps, 256);
    assert.equal(DEFAULT_LIMITS.maxFileBytes, 512 * 1024);
    assert.equal(DEFAULT_LIMITS.maxTotalBytes, 24 * 1024 * 1024);
    assert.equal(DEFAULT_LIMITS.maxSearchScanBytes, 24 * 1024 * 1024);
    assert.equal(DEFAULT_LIMITS.maxSearchFiles, 5000);
    assert.equal(DEFAULT_LIMITS.searchBudgetMs, 8000);
    assert.equal(LIMITS.maxPrimitiveSteps, 256);
    assert.equal(LIMITS.maxFileBytes, 512 * 1024);
    assert.equal(LIMITS.maxTotalBytes, 24 * 1024 * 1024);
    assert.equal(LIMITS.maxSearchScanBytes, 24 * 1024 * 1024);
    assert.equal(LIMITS.searchBudgetMs, 8000);
    const overridden = normalizeLimits({ maxSearchScanBytes: 7, maxSearchFiles: 8, searchBudgetMs: 9 });
    assert.equal(overridden.maxSearchScanBytes, 7);
    assert.equal(overridden.maxSearchFiles, 8);
    assert.equal(overridden.searchBudgetMs, 9);
});

test('glob braces: nested groups, a wrapped whole list and starred alternatives all compile and match', async (t) => {
    const root = await makeWorkspace(t);
    await writeFile(root, 'server.js', 'root');
    await writeFile(root, 'modules/a/index.js', 'm');
    await writeFile(root, 'routes/b/c.js', 'r');
    await writeFile(root, 'AdminPanel-Vue/src/views/a.vue', 'v');
    await writeFile(root, 'AdminPanel-Vue/src/b.ts', 't');
    await writeFile(root, 'AdminPanel-Vue/src/c.py', 'p');
    const q = await createPrimitives({ root, indexer: makeIndexer() });
    const list = async glob => (await q.files(glob)).map(entry => entry.path).sort();

    // 整包逗号列表外面包一层花括号，内部还有一层 {js,ts,vue}：与不包花括号等价。
    const wrapped = '{server.js,adminServer.js,Plugin.js,modules/**/*.js,routes/**/*.js,AdminPanel-Vue/src/**/*.{js,ts,vue}}';
    const expected = [
        'AdminPanel-Vue/src/b.ts',
        'AdminPanel-Vue/src/views/a.vue',
        'modules/a/index.js',
        'routes/b/c.js',
        'server.js',
    ];
    assert.deepEqual(await list(wrapped), expected);
    assert.deepEqual(await list(wrapped.slice(1, -1)), expected);

    // 备选项里的 * 与 ? 按 glob 编译，而不是原样落进正则。
    assert.deepEqual(await list('AdminPanel-Vue/src/{*.ts,*.py}'), ['AdminPanel-Vue/src/b.ts', 'AdminPanel-Vue/src/c.py']);
    assert.deepEqual(await list('AdminPanel-Vue/src/{*.?s,views/*.vue}'), ['AdminPanel-Vue/src/b.ts', 'AdminPanel-Vue/src/views/a.vue']);

    // 未闭合的花括号按字面量处理，不抛语法错。
    assert.deepEqual(await list('{server.js'), []);
    assert.deepEqual(await list('{{server.js}'), []);

    // 连续 `**/**/` 等价于 `**/`，合并后不会因组合回溯变慢。
    assert.deepEqual(await list('AdminPanel-Vue/src/**/**/**/*.{ts,py}'), ['AdminPanel-Vue/src/b.ts', 'AdminPanel-Vue/src/c.py']);

    // 单模式星号超限快速报错，并点名原始 glob。
    await assert.rejects(q.files('*'.repeat(40) + 'a.js'), new RegExp('invalid glob .*too many wildcards'));

    // 搜索侧走同一个转换器。
    assert.deepEqual((await q.search('v', { glob: wrapped })).map(hit => hit.path), ['AdminPanel-Vue/src/views/a.vue']);
});

test('multi-slot persistent query pool reuses 4 workers concurrently, isolates contexts and recycles failed workers', async t => {
    const root = await makeWorkspace(t);
    const { disposeWarmWorker, getWarmPoolStats } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner.js');
    disposeWarmWorker();
    t.after(disposeWarmWorker);

    const wave1 = await Promise.all([
        runQuery({ root, code: 'globalThis.__leaked = 1; return 1;' }),
        runQuery({ root, code: 'globalThis.__leaked = 2; return 2;' }),
        runQuery({ root, code: 'globalThis.__leaked = 3; return 3;' }),
        runQuery({ root, code: 'globalThis.__leaked = 4; return 4;' }),
    ]);
    assert.deepEqual(wave1, [1, 2, 3, 4]);
    const afterWave1 = getWarmPoolStats();
    assert.equal(afterWave1.idle, true);
    assert.equal(afterWave1.idleCount, 4);

    const wave2 = await Promise.all([
        runQuery({ root, code: 'return typeof globalThis.__leaked;' }),
        runQuery({ root, code: 'return typeof globalThis.__leaked;' }),
        runQuery({ root, code: 'return typeof globalThis.__leaked;' }),
        runQuery({ root, code: 'return typeof globalThis.__leaked;' }),
    ]);
    assert.deepEqual(wave2, ['undefined', 'undefined', 'undefined', 'undefined']);
    const afterWave2 = getWarmPoolStats();
    assert.equal(afterWave2.hits, afterWave1.hits + 4);
    assert.equal(afterWave2.spawned, afterWave1.spawned);

    await assert.rejects(
        runQuery({ root, code: 'throw new Error("boom");' }),
        error => error && error.code === 'QUERY_EXEC_ERROR',
    );
    assert.equal(await runQuery({ root, code: 'return "recovered";' }), 'recovered');
});

test('q.files ignores .forge directory by default', async t => {
    const root = await makeWorkspace(t);
    await writeFile(root, '.forge/pr-worktrees/demo/shadow.js', 'module.exports = 1;\n');
    await writeFile(root, 'keep.js', 'module.exports = 2;\n');
    const files = await runQuery({ root, code: 'return (await q.files()).map(f => f.path);' });
    assert.deepEqual(files, ['keep.js']);
});

test('q.files({ hash: true }) returns exact sha256 without altering default entry shape', async t => {
    const crypto = require('node:crypto');
    const root = await makeWorkspace(t);
    const bodyA = 'const alpha = "鲸鱼";\n';
    const bodyB = 'export const beta = 42;\n';
    await writeFile(root, 'src/a.js', bodyA);
    await writeFile(root, 'src/b.js', bodyB);
    const expectedA = crypto.createHash('sha256').update(bodyA).digest('hex');
    const expectedB = crypto.createHash('sha256').update(bodyB).digest('hex');

    const res = await runQuery({
        root,
        code: `
            const plain = await q.files('src/*.js');
            const hashed = await q.files('src/*.js', { hash: true });
            const objStyle = await q.files({ glob: 'src/*.js', hash: true });
            return {
                plainKeys: plain.map(f => Object.keys(f).sort()),
                hashed: hashed.map(f => ({ path: f.path, size: f.size, sha256: f.sha256, endsJs: f.endsWith('.js') })),
                objHashes: objStyle.map(f => f.sha256),
            };
        `,
    });
    assert.deepEqual(res.plainKeys, [['path', 'size'], ['path', 'size']]);
    assert.deepEqual(res.hashed, [
        { path: 'src/a.js', size: Buffer.byteLength(bodyA), sha256: expectedA, endsJs: true },
        { path: 'src/b.js', size: Buffer.byteLength(bodyB), sha256: expectedB, endsJs: true },
    ]);
    assert.deepEqual(res.objHashes, [expectedA, expectedB]);

    await assert.rejects(
        runQuery({ root, code: 'return await q.files("src/*.js", { hash: "yes" });' }),
        /options\.hash must be a boolean/,
    );
});

test('q.read(targets[]) reads >256 files in a single step while enforcing shared byte budget', async t => {
    const root = await makeWorkspace(t);
    const total = 280;
    const writes = [];
    for (let i = 0; i < total; i += 1) {
        const name = `batch/f_${String(i).padStart(3, '0')}.txt`;
        writes.push(writeFile(root, name, `line1-${i}\nline2-${i}\n`));
    }
    await Promise.all(writes);

    const out = await runQuery({
        root,
        code: `
            const files = await q.files('batch/*.txt');
            const bodies = await q.read(files);
            const sliced = await q.read([
                'batch/f_000.txt:2-2',
                { path: 'batch/f_001.txt', startLine: 1, endLine: 1 },
            ]);
            const empty = await q.read([]);
            return {
                count: bodies.length,
                first: bodies[0],
                last: bodies[bodies.length - 1],
                sliced,
                empty,
            };
        `,
    });
    assert.equal(out.count, total);
    assert.equal(out.first, 'line1-0\nline2-0\n');
    assert.equal(out.last, `line1-${total - 1}\nline2-${total - 1}\n`);
    assert.deepEqual(out.sliced, ['line2-0', 'line1-1']);
    assert.deepEqual(out.empty, []);

    await assert.rejects(
        runQuery({ root, code: 'return await q.read(["batch/f_000.txt"], { startLine: 1, endLine: 1 });' }),
        /batch read does not accept range options/,
    );
    await assert.rejects(
        runQuery({
            root,
            limits: { maxTotalBytes: 256 },
            code: 'const files = await q.files("batch/*.txt"); return await q.read(files);',
        }),
        /QUERY_READ_BUDGET_EXCEEDED/,
    );
});

test('sandbox exposes pure in-realm UTF-8 TextEncoder and TextDecoder without host escape', async t => {
    const root = await makeWorkspace(t);
    const res = await runQuery({
        root,
        code: `
            const enc = new TextEncoder();
            const dec = new TextDecoder();
            const sample = 'Hello 溟月 🐳!';
            const bytes = enc.encode(sample);
            const roundTrip = dec.decode(bytes);
            const dest = new Uint8Array(9);
            const into = enc.encodeInto('A溟🐳', dest);
            const bomDecoded = new TextDecoder().decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]));
            const bomKept = new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]));
            let fatalThrew = false;
            try {
                new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array([0xff, 0xfe]));
            } catch (e) {
                fatalThrew = e instanceof TypeError;
            }
            const hostEscape = enc.constructor.constructor('return typeof process')();
            return {
                encoding: [enc.encoding, dec.encoding],
                byteLen: bytes.length,
                roundTrip,
                into,
                bomDecoded,
                bomKeptCode: bomKept.charCodeAt(0),
                fatalThrew,
                hostEscape,
            };
        `,
    });
    assert.deepEqual(res.encoding, ['utf-8', 'utf-8']);
    assert.equal(res.byteLen, Buffer.byteLength('Hello 溟月 🐳!', 'utf8'));
    assert.equal(res.roundTrip, 'Hello 溟月 🐳!');
    assert.deepEqual(res.into, { read: 4, written: 8 });
    assert.equal(res.bomDecoded, 'ok');
    assert.equal(res.bomKeptCode, 0xfeff);
    assert.equal(res.fatalThrew, true);
    assert.equal(res.hostEscape, 'undefined');
    const malformed = [[0xe2, 65], [0xf0, 0x90, 66], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x8f, 0xbf, 0xbf]];
    const result = await runQuery({root, code: 'return ' + JSON.stringify(malformed) + '.map(a => new TextDecoder().decode(Uint8Array.from(a)))'});
    assert.deepEqual(result, malformed.map(a => new TextDecoder().decode(Uint8Array.from(a))));
});

test('fusion III: AST input is shared, payloads charged, drift and cancellation never silently reuse', async t=>{
    const root=await makeWorkspace(t), text='function same(){}';
    const abs=await writeFile(root,'m.js',text);
    const indexer={codeUnit: async ()=>({calls:[]}),fieldSlice: async ()=>({coordinates:'raw-utf8',versions:{'m.js':'0'.repeat(64)}})};
    const ac=new AbortController();
    const q=await createPrimitives({root,indexer,signal:ac.signal});
    const orig=fs.readFile;
    let reads=0;
    t.mock.method(fs,'readFile',async (...args)=>{if(path.basename(args[0])==='m.js') reads++; return orig(...args);});
    const [a,b]=await Promise.all([q.unit('m.js'),q.unit('m.js')]);
    assert.equal(a.version,b.version);
    const size=Buffer.byteLength(JSON.stringify(a));
    assert.equal(q.getDiagnostics().totalBytesUsed,text.length+2*size);
    assert.equal(await q.read('m.js'),text);
    assert.equal(reads,1);
    const span={sourceSpan:{path:'m.js',version:a.version,start:9,end:13}};
    assert.equal(await q.read(span),'same');
    assert.equal(reads,1);
    assert.equal((await q.slice({entry:'m.js',line:1,files:{'m.js':'x.y'}})).virtual,true);
    await assert.rejects(q.slice('m.js:1'),/stale snapshot/);
    const tight=await createPrimitives({root,indexer,limits:{maxTotalBytes:text.length+size}});
    await tight.unit('m.js');
    await assert.rejects(tight.unit('m.js'),/cumulative read budget/);
    tight.dispose();
    await fs.writeFile(abs,text.replace('same','next'));
    await fs.utimes(abs,new Date(),new Date(100000));
    await assert.rejects(q.unit('m.js'),/stale snapshot/);
    await assert.rejects(q.read(span),/stale snapshot/);
    q.dispose();
    const fresh=await createPrimitives({root,indexer,signal:ac.signal});
    assert.notEqual((await fresh.unit('m.js')).version,a.version);
    ac.abort();
    await assert.rejects(fresh.unit('m.js'),{code:'QUERY_ABORTED'});
    fresh.dispose();
});
