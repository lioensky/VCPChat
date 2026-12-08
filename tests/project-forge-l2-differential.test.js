'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    IndexerClient,
    PROTOCOL_VERSION,
    OUTLINE_TIMEOUT_MS,
    SEARCH_TIMEOUT_MS,
} = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const { ProjectServiceClient, MAX_FRAME_BYTES } = require('../VCPDistributedServer/Plugin/ProjectForge/serviceClient');
const ProjectForgeService = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const { findReferences } = require('../VCPDistributedServer/Plugin/ProjectForge/references');
const { createPrimitives } = require('../VCPDistributedServer/Plugin/ProjectForge/queryPrimitives');
const { createNativeService } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeService');
const LG = require('../VCPDistributedServer/Plugin/ProjectForge/linkGraph');
const { clearWriteImpactCooldowns } = require('../VCPDistributedServer/Plugin/ProjectForge/writeImpact');

function silentLogger() {
    return { warn() {}, error() {}, info() {}, debug() {} };
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeServiceSpawn(respond, { capabilities = ['operationStatus', 'unifiedIndex', 'nativeL2'] } = {}) {
    const requests = [];
    const spawnProcess = () => {
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        let buffer = '';
        const reply = (payload) => child.stdout.write(`${JSON.stringify(payload)}\n`);
        child.kill = () => {
            if (child.exitCode === null) {
                child.exitCode = 0;
                setImmediate(() => child.emit('exit', 0, null));
            }
        };
        child.stdin = new Writable({
            write(chunk, _enc, cb) {
                buffer += chunk.toString('utf8');
                let nl;
                while ((nl = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, nl).trim();
                    buffer = buffer.slice(nl + 1);
                    if (!line) continue;
                    const req = JSON.parse(line);
                    requests.push(req);
                    if (req.method === 'shutdown') {
                        reply({ id: req.id, ok: true, result: { ok: true } });
                        child.exitCode = 0;
                        setImmediate(() => child.emit('exit', 0, null));
                    } else {
                        respond(req, reply);
                    }
                }
                cb();
            },
        });
        setImmediate(() => reply({
            type: 'ready',
            service: 'projectforge-storage',
            protocolVersion: 1,
            maxFrameBytes: MAX_FRAME_BYTES,
            capabilities,
        }));
        return child;
    };
    return { spawnProcess, requests };
}

function createFakeStandaloneIndexerSpawn(respond, { capabilities } = {}) {
    const requests = [];
    const spawnProcess = () => {
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        let buffer = '';
        const reply = (payload) => child.stdout.write(`${JSON.stringify(payload)}\n`);
        child.kill = () => {
            if (child.exitCode === null) {
                child.exitCode = 0;
                setImmediate(() => child.emit('exit', 0, null));
            }
        };
        child.stdin = new Writable({
            write(chunk, _enc, cb) {
                buffer += chunk.toString('utf8');
                let nl;
                while ((nl = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, nl).trim();
                    buffer = buffer.slice(nl + 1);
                    if (!line) continue;
                    const req = JSON.parse(line);
                    requests.push(req);
                    if (req.method === 'shutdown') {
                        child.exitCode = 0;
                        setImmediate(() => child.emit('exit', 0, null));
                    } else {
                        respond(req, reply);
                    }
                }
                cb();
            },
        });
        setImmediate(() => reply({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            languages: ['javascript', 'rust'],
            ...(capabilities !== undefined ? { capabilities } : {}),
        }));
        return child;
    };
    return { spawnProcess, requests };
}

test('IndexerClient tracks nativeL2 capability in delegated mode, routes 4 L2 methods, and returns null when unsupported', async () => {
    const calls = [];
    const delegate = async (method, params, timeoutMs) => {
        calls.push({ method, params, timeoutMs });
        if (method === 'index.listFiles') return { files: [{ path: 'a.js', size: 12 }], totalFiles: 1, truncated: false };
        if (method === 'index.searchText') return { hits: [{ path: 'a.js', line: 1, text: 'hello' }], totalFiles: 1, scannedFiles: 1, candidateFiles: 1, truncated: false, fallbackRegex: false };
        if (method === 'index.references') return { name: params.name, root: params.root, declarations: [], imports: [], usages: [], folded: [], counts: { 'import-bound': 0, 'code-lexical': 0, 'dispatch-key': 0, 'non-code': 0 } };
        if (method === 'index.writeImpact') return { brokenExports: [], affectedTests: ['tests/a.test.js'] };
        throw new Error(`unexpected ${method}`);
    };

    const client = new IndexerClient({ binaryPath: __filename, logger: silentLogger() });
    await client.setDelegate(delegate, { capabilities: ['unifiedIndex', 'nativeL2'] });
    assert.equal(client.hasCapability('nativeL2'), true);
    assert.deepEqual(client.status().capabilities, ['unifiedIndex', 'nativeL2']);

    const filesRes = await client.listFiles('/repo', { glob: '*.js', maxFiles: 100 });
    const searchRes = await client.searchText('/repo', { query: 'hello' });
    const refsRes = await client.references('/repo', { name: 'foo' });
    const impactRes = await client.writeImpact('/repo', { changedPaths: ['a.js'] });

    assert.equal(filesRes.files.length, 1);
    assert.equal(searchRes.hits.length, 1);
    assert.equal(refsRes.name, 'foo');
    assert.deepEqual(impactRes.affectedTests, ['tests/a.test.js']);
    assert.deepEqual(calls.map(c => [c.method, c.timeoutMs]), [
        ['index.listFiles', SEARCH_TIMEOUT_MS],
        ['index.searchText', SEARCH_TIMEOUT_MS],
        ['index.references', SEARCH_TIMEOUT_MS],
        ['index.writeImpact', OUTLINE_TIMEOUT_MS],
    ]);

    // Legacy daemon without nativeL2 short-circuits to null without invoking delegate
    calls.length = 0;
    await client.setDelegate(delegate, { capabilities: ['unifiedIndex'] });
    assert.equal(client.hasCapability('nativeL2'), false);
    assert.equal(await client.listFiles('/repo'), null);
    assert.equal(await client.searchText('/repo', { query: 'hello' }), null);
    assert.equal(await client.references('/repo', { name: 'foo' }), null);
    assert.equal(await client.writeImpact('/repo', { changedPaths: ['a.js'] }), null);
    assert.equal(calls.length, 0);

    // Auto-probe when delegate is set without explicit capabilities
    let probeCalls = 0;
    await client.setDelegate(async () => {
        probeCalls += 1;
        const err = new Error('unknown method index.listFiles');
        err.code = 'UNKNOWN_METHOD';
        throw err;
    });
    assert.equal(await client.listFiles('/repo'), null);
    assert.equal(await client.searchText('/repo', { query: 'x' }), null);
    assert.equal(probeCalls, 1, 'UNKNOWN_METHOD should cache nativeL2 unsupported');

    await client.stop();
});

test('IndexerClient standalone mode reads ready.capabilities for nativeL2 and skips RPC on legacy binary', async () => {
    const modern = createFakeStandaloneIndexerSpawn((req, reply) => {
        if (req.method === 'listFiles') {
            reply({ id: req.id, ok: true, result: { files: [{ path: 'src/index.js', size: 42 }], totalFiles: 1, truncated: false } });
        } else if (req.method === 'writeImpact') {
            reply({ id: req.id, ok: true, result: { brokenExports: [], affectedTests: [] } });
        }
    }, { capabilities: ['nativeL2'] });
    const modernClient = new IndexerClient({ binaryPath: __filename, logger: silentLogger(), spawnProcess: modern.spawnProcess });
    const listRes = await modernClient.listFiles('/repo');
    assert.equal(modernClient.hasCapability('nativeL2'), true);
    assert.equal(listRes.files[0].path, 'src/index.js');
    assert.ok(await modernClient.writeImpact('/repo', { changedPaths: ['src/index.js'] }));
    assert.deepEqual(modern.requests.map(r => r.method), ['listFiles', 'writeImpact']);
    await modernClient.stop();

    const legacy = createFakeStandaloneIndexerSpawn((req, reply) => {
        reply({ id: req.id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `unknown ${req.method}` } });
    });
    const legacyClient = new IndexerClient({ binaryPath: __filename, logger: silentLogger(), spawnProcess: legacy.spawnProcess });
    assert.equal(await legacyClient.listFiles('/repo'), null);
    assert.equal(legacyClient.hasCapability('nativeL2'), false);
    assert.equal(legacy.requests.length, 0, 'legacy standalone binary should not receive L2 RPC');
    await legacyClient.stop();
});

test('ProjectForgeService ready() forwards service capabilities (including nativeL2) to IndexerClient', async () => {
    const tmp = makeTempDir('pf-l2-svc-');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, 'forge.db');
    const fake = createFakeServiceSpawn((req, reply) => {
        if (req.method === 'store.info') {
            reply({ id: req.id, ok: true, result: { serviceSchemaVersion: 5, capabilities: ['operationStatus', 'unifiedIndex', 'nativeL2'] } });
        } else if (req.method === 'store.listProjects') {
            reply({ id: req.id, ok: true, result: [] });
        } else if (req.method === 'store.listProjectSummaries') {
            reply({ id: req.id, ok: true, result: { items: [], total: 0 } });
        } else {
            reply({ id: req.id, ok: true, result: {} });
        }
    }, { capabilities: ['operationStatus', 'unifiedIndex', 'nativeL2'] });
    try {
        ProjectForgeService.initialize({
            dbPath,
            serviceBinaryPath: __filename,
            indexerBinaryPath: __filename,
            logger: silentLogger(),
            config: { ALLOWED_DIRECTORIES: ws },
            serviceClientFactory: ({ dbPath: d, configPath: c, binaryPath: b }) => new ProjectServiceClient({
                dbPath: d,
                configPath: c,
                binaryPath: b,
                spawnProcess: fake.spawnProcess,
            }),
        });
        await ProjectForgeService.processToolCall({ command: 'ListProjects' });
        const rt = ProjectForgeService._test.getRuntime();
        assert.equal(rt.indexer.hasCapability('nativeL2'), true);
        assert.equal(rt.indexer.status().delegated, true);
    } finally {
        await ProjectForgeService.cleanup();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('findReferences differential equivalence: native path vs JS fallback, fileFilter bypass, and path boundary guard', async () => {
    const tmp = makeTempDir('pf-l2-refs-');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'calc.js'), 'function computeSum(a, b) { return a + b; }\nmodule.exports = { computeSum };\n');
    fs.writeFileSync(path.join(tmp, 'src', 'main.js'), "const { computeSum } = require('./calc');\n// computeSum in comment\nconst res = computeSum(1, 2);\nconst map = { computeSum: 1 };\n");
    fs.writeFileSync(path.join(tmp, 'tests', 'calc.test.js'), "const { computeSum } = require('../src/calc');\ncomputeSum(2, 3);\n");

    const mockOutline = async (text, file) => ({
        lang: 'javascript',
        hasError: false,
        lineCount: text.split('\n').length,
        symbols: file.endsWith('calc.js') ? [{ name: 'computeSum', qualified: 'computeSum', kind: 'function', start: 1, end: 1 }] : [],
    });

    try {
        // Baseline JS fallback (indexer.references returns null)
        const fallbackCalls = [];
        const jsResult = await findReferences({
            root: tmp,
            name: 'computeSum',
            indexer: {
                outline: mockOutline,
                async references(root, opts) {
                    fallbackCalls.push({ root, opts });
                    return null;
                },
            },
        });
        assert.equal(fallbackCalls.length, 1);
        assert.equal(jsResult.declarations.length, 1);
        assert.equal(jsResult.declarations[0].file, 'src/calc.js');
        assert.equal(jsResult.counts['non-code'], 1);
        assert.equal(jsResult.counts['dispatch-key'], 1);
        assert.ok(jsResult.counts['import-bound'] >= 2);

        // Native path returns isomorphic payload
        let outlineCalled = 0;
        const nativeResult = await findReferences({
            root: tmp,
            name: 'computeSum',
            indexer: {
                async outline() { outlineCalled += 1; return null; },
                async references() { return structuredClone(jsResult); },
            },
        });
        assert.equal(outlineCalled, 0, 'native references should bypass JS file/outline scan');
        assert.deepEqual(nativeResult.declarations, jsResult.declarations);
        assert.deepEqual(nativeResult.usages, jsResult.usages);
        assert.deepEqual(nativeResult.imports, jsResult.imports);
        assert.deepEqual(nativeResult.counts, jsResult.counts);

        // Custom fileFilter bypasses native references
        let nativeCalledWithFilter = 0;
        const filtered = await findReferences({
            root: tmp,
            name: 'computeSum',
            fileFilter: (rel) => rel === 'src/calc.js',
            indexer: {
                outline: mockOutline,
                async references() { nativeCalledWithFilter += 1; return jsResult; },
            },
        });
        assert.equal(nativeCalledWithFilter, 0);
        assert.equal(filtered.totalFiles, 1);

        // Path escape rejected before calling native references
        let nativeCalledOnEscape = 0;
        await assert.rejects(() => findReferences({
            root: tmp,
            name: 'computeSum',
            path: '../outside',
            indexer: {
                outline: mockOutline,
                async references() { nativeCalledOnEscape += 1; return jsResult; },
            },
        }), /Access denied/);
        assert.equal(nativeCalledOnEscape, 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('q.files native listFiles breaks 5,000 cap, decorates entries, filters escapes, and falls back to JS on null', async () => {
    const tmp = makeTempDir('pf-l2-files-');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(tmp, 'src', 'b.js'), 'const b = 22;\n');

    try {
        let receivedMaxFiles = null;
        const fakeFiles = Array.from({ length: 5200 }, (_, i) => ({
            path: `gen/file_${String(i).padStart(4, '0')}.js`,
            size: i + 1,
        }));
        fakeFiles.push({ path: '../escape.js', size: 99 });
        const nativePrim = await createPrimitives({
            root: tmp,
            indexer: {
                usable: true,
                async listFiles(_root, opts) {
                    receivedMaxFiles = opts.maxFiles;
                    return { files: fakeFiles, totalFiles: 5200, truncated: false };
                },
            },
        });
        const nativeList = await nativePrim.files();
        assert.equal(receivedMaxFiles, 50000);
        assert.equal(nativeList.length, 5200, 'should exceed 5000 cap and drop escaped path');
        assert.equal(nativeList[0].endsWith('.js'), true, 'entry must be decorated with String methods');
        assert.equal(String(nativeList[0]), 'gen/file_0000.js');
        assert.equal(nativePrim.getDiagnostics().workspaceTotalFiles, 5200);

        // Fallback to JS when listFiles returns null
        const fallbackPrim = await createPrimitives({
            root: tmp,
            indexer: {
                usable: true,
                async listFiles() { return null; },
            },
        });
        const jsList = await fallbackPrim.files();
        assert.deepEqual(jsList.map(f => ({ path: f.path, size: f.size })), [
            { path: 'src/a.js', size: Buffer.byteLength('const a = 1;\n') },
            { path: 'src/b.js', size: Buffer.byteLength('const b = 22;\n') },
        ]);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('q.search supports native direct hits, fallbackRegex candidate narrowing, and full JS fallback', async () => {
    const tmp = makeTempDir('pf-l2-search-');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    const longLine = `${'x'.repeat(120)}needleToken${'y'.repeat(120)}`;
    fs.writeFileSync(path.join(tmp, 'src', 'a.js'), `line1\n${longLine}\nline3\n`);
    fs.writeFileSync(path.join(tmp, 'src', 'b.js'), 'other\nneedleToken here\nend\n');

    try {
        // 1. Full JS fallback
        const jsPrim = await createPrimitives({
            root: tmp,
            limits: { maxSearchLineChars: 60 },
            indexer: { usable: true, async searchText() { return null; } },
        });
        const jsHits = await jsPrim.search('needleToken', { contextLines: 1 });
        assert.equal(jsHits.length, 2);

        // 2. Native direct hits (fallbackRegex: false)
        const warnings = [];
        const nativePrim = await createPrimitives({
            root: tmp,
            limits: { maxSearchLineChars: 60 },
            onWarning: (w) => warnings.push(w),
            indexer: {
                usable: true,
                async searchText() {
                    return {
                        fallbackRegex: false,
                        totalFiles: 2,
                        scannedFiles: 2,
                        candidateFiles: 2,
                        truncated: false,
                        hits: [
                            { path: 'src/a.js', line: 2, text: longLine, before: ['line1'], after: ['line3'] },
                            { path: 'src/b.js', line: 2, text: 'needleToken here', before: ['other'], after: ['end'] },
                            { path: '../secret.js', line: 1, text: 'needleToken' },
                        ],
                    };
                },
            },
        });
        const nativeHits = await nativePrim.search('needleToken', { contextLines: 1 });
        assert.deepEqual(nativeHits, jsHits, 'native direct hits should be structurally identical to JS fallback');
        assert.equal(warnings.length, 0);
        assert.equal(nativePrim.getDiagnostics().searches[0].native, true);

        // 3. Native fallbackRegex: true with narrowed candidateFiles (only src/b.js)
        const narrowedPrim = await createPrimitives({
            root: tmp,
            limits: { maxSearchLineChars: 60 },
            indexer: {
                usable: true,
                async searchText() {
                    return {
                        fallbackRegex: true,
                        candidateFiles: ['src/b.js'],
                        totalFiles: 2,
                        truncated: false,
                    };
                },
            },
        });
        const narrowedHits = await narrowedPrim.search('needle(?=Token)', { isRegex: true, contextLines: 1 });
        assert.equal(narrowedHits.length, 1);
        assert.equal(narrowedHits[0].path, 'src/b.js');
        assert.deepEqual(narrowedHits[0].context, ['1: other', '3: end']);
        assert.equal(narrowedPrim.getDiagnostics().searches[0].candidateFiles, 1);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('appendWriteImpact prefers native writeImpact with serialized beforeExports and falls back to linkGraph on null', async () => {
    const tmp = makeTempDir('pf-l2-impact-');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'math.js'), 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
    fs.writeFileSync(path.join(tmp, 'src', 'app.js'), "const { add } = require('./math');\nconsole.log(add(1, 2));\n");
    fs.writeFileSync(path.join(tmp, 'tests', 'math.test.js'), "const { add } = require('../src/math');\nadd(2, 3);\n");

    const project = { id: 'p1', name: 'impact-demo', root_path: tmp, workspace_alias: 'demo', subdir: '', status: 'active' };
    const makeFakeService = (indexer) => createNativeService({
        logger: silentLogger(),
        indexer,
        resolver: {
            projectRoot: () => ({ root: tmp, label: 'demo', writable: true }),
            resolveInProject: (rootInfo, input) => ({
                abs: path.resolve(rootInfo.root, input),
                rel: String(input).replace(/\\/g, '/'),
            }),
            isWritable: () => true,
            allowedRoots: () => [tmp],
        },
        store: {
            getProject: async () => project,
            getNode: async () => null,
            listTodos: async () => [],
            getBatchNodes: async () => [],
            getNodeDiff: async () => ({ entries: [] }),
            client: {
                request: async (method) => {
                    if (method === 'edit.execute') {
                        fs.writeFileSync(path.join(tmp, 'src', 'math.js'), 'function sum(a, b) { return a + b; }\nmodule.exports = { sum };\n');
                        return {
                            status: 'ok',
                            path: 'src/math.js',
                            batchId: 1,
                            nodeId: 1,
                            added: 2,
                            removed: 2,
                            summary: 'rename add to sum',
                        };
                    }
                    return {};
                },
            },
        },
    });

    try {
        clearWriteImpactCooldowns();
        LG.defaultGraphCache.clear();

        // Native path: works even with cold linkGraph cache
        const nativeCalls = [];
        const nativeSvc = makeFakeService({
            usable: true,
            async writeImpact(root, opts) {
                nativeCalls.push({ root, opts });
                return {
                    brokenExports: [{
                        path: 'src/math.js',
                        symbol: 'add',
                        callers: [{ path: 'src/app.js', line: 1, exact: true }],
                    }],
                    affectedTests: ['tests/math.test.js'],
                };
            },
        });
        const nativeRes = await nativeSvc.processToolCall({
            command: 'EditCode',
            projectId: 'p1',
            path: 'src/math.js',
            target: 'add',
            replace: 'sum',
            reason: 'test native writeImpact',
            maid: 'tester',
        });
        assert.equal(nativeCalls.length, 1);
        assert.deepEqual(nativeCalls[0].opts.changedPaths, ['src/math.js']);
        assert.match(nativeRes.content[0].text, /导出变更波及/);
        assert.match(nativeRes.content[0].text, /波及测试/);
        assert.deepEqual(nativeRes.details.writeImpact.affectedTests, ['tests/math.test.js']);

        // Fallback path: warm linkGraph + native writeImpact returns null
        clearWriteImpactCooldowns();
        fs.writeFileSync(path.join(tmp, 'src', 'math.js'), 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
        const factsIndexer = {
            usable: true,
            async facts(root) {
                const mathText = fs.readFileSync(path.join(root, 'src', 'math.js'), 'utf8');
                const exports = mathText.includes('add') ? [{ name: 'add', kind: 'cjs' }] : [{ name: 'sum', kind: 'cjs' }];
                return {
                    scanned: 3,
                    parsed: 3,
                    truncated: false,
                    files: [
                        { path: 'src/math.js', hasError: false, exports, imports: [] },
                        { path: 'src/app.js', hasError: false, exports: [], imports: [{ spec: './math', line: 1, bindings: ['add'] }] },
                        { path: 'tests/math.test.js', hasError: false, exports: [], imports: [{ spec: '../src/math', line: 1, bindings: ['add'] }] },
                    ],
                };
            },
            async writeImpact(_root, opts) {
                // Verify beforeExports from warm graph was serialized as plain object
                assert.deepEqual(opts.beforeExports, { 'src/math.js': ['add'] });
                return null;
            },
        };
        await LG.defaultGraphCache.getGraph(tmp, { indexer: factsIndexer, traceMode: 'static' });
        const fallbackSvc = makeFakeService(factsIndexer);
        const fallbackRes = await fallbackSvc.processToolCall({
            command: 'EditCode',
            projectId: 'p1',
            path: 'src/math.js',
            target: 'add',
            replace: 'sum',
            reason: 'test fallback writeImpact',
            maid: 'tester',
        });
        assert.match(fallbackRes.content[0].text, /导出变更波及/);
        assert.match(fallbackRes.content[0].text, /波及测试/);
        assert.equal(fallbackRes.details.writeImpact.brokenExports[0].symbol, 'add');
        assert.deepEqual(fallbackRes.details.writeImpact.affectedTests, ['tests/math.test.js']);
    } finally {
        LG.defaultGraphCache.clear();
        clearWriteImpactCooldowns();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('L2 differential: runQuery passes 50000 default maxFiles to native searchText and avoids false file-list truncation warning on hit cap', async () => {
    const { runQuery } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner.js');
    const tmp = makeTempDir('pf-l2-runquery-');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'needle one\nneedle two\n', 'utf8');
    try {
        const observedMaxFiles = [];
        const warnings = [];
        const indexer = {
            usable: true,
            async searchText(_root, opts) {
                observedMaxFiles.push(opts.maxFiles);
                const hits = Array.from({ length: opts.maxResults }, (_, idx) => ({
                    path: 'src/a.js',
                    line: idx + 1,
                    text: 'needle',
                }));
                // 模拟现役二进制：命中触顶导致 truncated=true，但 totalFiles 远小于 maxFiles 且无 filesTruncated 字段
                return {
                    fallbackRegex: false,
                    totalFiles: 3266,
                    scannedFiles: 12,
                    candidateFiles: 12,
                    truncated: true,
                    hits,
                };
            },
        };
        let diag1 = null;
        await runQuery({
            root: tmp,
            indexer,
            code: 'return await q.search("needle", { maxResults: 5 });',
            onDiagnostics: (d) => {
                diag1 = d;
            },
            onWarning: (w) => {
                warnings.push(w);
            },
        });
        assert.equal(observedMaxFiles[0], 50000, 'default runQuery should allow native searchText to use 50000 file cap');
        assert.equal(diag1?.workspaceScanTruncated, false, 'hit-cap truncation must not mark workspaceScanTruncated');
        assert.equal(warnings.length, 0);

        const explicitWarnings = [];
        await runQuery({
            root: tmp,
            indexer,
            limits: { maxSearchFiles: 12 },
            code: 'return await q.search("needle", { maxResults: 5 });',
            onWarning: (w) => {
                explicitWarnings.push(w);
            },
        });
        assert.equal(observedMaxFiles[1], 12, 'explicit limits.maxSearchFiles must still be honored');
        assert.ok(explicitWarnings.some((w) => w.includes('上限 12 个文件')), 'genuine file-cap truncation (totalFiles >= maxFiles) should warn');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
