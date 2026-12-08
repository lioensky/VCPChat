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

function silentLogger() {
    return { warn() {}, error() {}, info() {}, debug() {} };
}

function createFakeServiceSpawn(respond, { capabilities = ['operationStatus', 'unifiedIndex'] } = {}) {
    const requests = [];
    let spawns = 0;
    let killed = 0;
    const spawnProcess = () => {
        spawns += 1;
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        let buffer = '';
        const reply = (payload) => child.stdout.write(`${JSON.stringify(payload)}\n`);
        child.kill = () => {
            killed += 1;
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
    return { spawnProcess, requests, get spawns() { return spawns; }, get killed() { return killed; } };
}

function createFakeStandaloneIndexerSpawn(respond) {
    const requests = [];
    let spawns = 0;
    let shutdowns = 0;
    const spawnProcess = () => {
        spawns += 1;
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
                        shutdowns += 1;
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
        }));
        return child;
    };
    return { spawnProcess, requests, get spawns() { return spawns; }, get shutdowns() { return shutdowns; } };
}

test('IndexerClient delegated mode routes all methods to index.* without spawning a child and preserves LRU/error/stop semantics', async () => {
    let spawnCalls = 0;
    let externalClosed = false;
    const calls = [];
    let failNext = false;
    const delegate = async (method, params, timeoutMs) => {
        calls.push({ method, params, timeoutMs });
        if (failNext) {
            failNext = false;
            throw new Error('simulated rpc error');
        }
        if (method === 'index.outline') return { lang: params.lang, hasError: false, lineCount: 1, symbols: [{ name: 'foo' }] };
        if (method === 'index.findSymbols') return { hits: [{ name: params.name }], total: 1, scanned: 1, parsed: 1, truncated: false };
        if (method === 'index.facts') return { files: [], scanned: 0, parsed: 0, truncated: false };
        if (method === 'index.clearCache') return { cleared: true };
        if (method === 'index.ping') return { pong: true };
        if (method === 'index.stats') return { cachedFiles: 3 };
        throw new Error(`unexpected method ${method}`);
    };

    const indexer = new IndexerClient({
        binaryPath: __filename,
        logger: silentLogger(),
        delegate,
        spawnProcess: () => {
            spawnCalls += 1;
            throw new Error('must not spawn standalone child in delegated mode');
        },
    });

    assert.equal(indexer.status().delegated, true);
    assert.equal(indexer.status().running, true);
    assert.equal(indexer.usable, true);

    // outline + local SHA-256 LRU cache hit
    const o1 = await indexer.outline('function foo() {}', 'demo.js');
    const o2 = await indexer.outline('function foo() {}', 'demo.js');
    assert.deepEqual(o1, o2);
    assert.equal(calls.filter(c => c.method === 'index.outline').length, 1);
    assert.equal(calls[0].timeoutMs, OUTLINE_TIMEOUT_MS);

    // findSymbols / facts propagate SEARCH_TIMEOUT_MS
    const sym = await indexer.findSymbols('/repo', { name: 'foo', limit: 5 });
    assert.equal(sym.total, 1);
    assert.equal(calls.at(-1).method, 'index.findSymbols');
    assert.equal(calls.at(-1).timeoutMs, SEARCH_TIMEOUT_MS);

    const facts = await indexer.facts('/repo', { ignoreDirs: ['.forge'] });
    assert.deepEqual(facts.files, []);
    assert.equal(calls.at(-1).method, 'index.facts');
    assert.equal(calls.at(-1).timeoutMs, SEARCH_TIMEOUT_MS);

    // ping / stats / clearCache propagate OUTLINE_TIMEOUT_MS
    assert.deepEqual(await indexer.ping(), { pong: true });
    assert.equal(calls.at(-1).method, 'index.ping');
    assert.equal(calls.at(-1).timeoutMs, OUTLINE_TIMEOUT_MS);

    assert.deepEqual(await indexer.stats('/repo'), { cachedFiles: 3 });
    assert.equal(calls.at(-1).method, 'index.stats');
    assert.deepEqual(calls.at(-1).params, { root: '/repo' });
    assert.equal(calls.at(-1).timeoutMs, OUTLINE_TIMEOUT_MS);

    assert.deepEqual(await indexer.clearCache('/repo'), { cleared: true });
    assert.equal(calls.at(-1).method, 'index.clearCache');
    assert.deepEqual(calls.at(-1).params, { root: '/repo' });
    // clearCache also clears local outline LRU
    await indexer.outline('function foo() {}', 'demo.js');
    assert.equal(calls.filter(c => c.method === 'index.outline').length, 2);

    // Error fallback returns null without tripping circuit
    failNext = true;
    assert.equal(await indexer.ping(), null);
    assert.equal(indexer.usable, true);
    assert.equal(indexer.status().circuit, null);

    // stop() in delegated mode only clears delegate and does not close external client
    await indexer.stop();
    assert.equal(indexer.status().delegated, false);
    assert.equal(indexer.status().running, false);
    assert.equal(externalClosed, false);
    assert.equal(spawnCalls, 0);
});

test('IndexerClient setDelegate stops running standalone child and clearDelegate restores standalone safely', async () => {
    const fakeStandalone = createFakeStandaloneIndexerSpawn((req, reply) => {
        if (req.method === 'ping') reply({ id: req.id, ok: true, result: { source: 'standalone' } });
        else reply({ id: req.id, ok: true, result: { lang: 'javascript', hasError: false, lineCount: 1, symbols: [] } });
    });
    const indexer = new IndexerClient({
        binaryPath: __filename,
        logger: silentLogger(),
        spawnProcess: fakeStandalone.spawnProcess,
    });
    try {
        // Start standalone first
        const p1 = await indexer.ping();
        assert.deepEqual(p1, { source: 'standalone' });
        assert.equal(fakeStandalone.spawns, 1);
        assert.equal(indexer.status().delegated, false);

        // Switch to delegate -> standalone child gracefully shuts down
        const delegateCalls = [];
        await indexer.setDelegate(async (method, params, timeoutMs) => {
            delegateCalls.push({ method, params, timeoutMs });
            return { source: 'delegated' };
        });
        assert.equal(fakeStandalone.shutdowns, 1);
        assert.equal(indexer.status().delegated, true);
        assert.equal(indexer.child, null);

        const p2 = await indexer.ping();
        assert.deepEqual(p2, { source: 'delegated' });
        assert.equal(delegateCalls.length, 1);
        assert.equal(fakeStandalone.spawns, 1);

        // Clear delegate -> safely returns to standalone mode
        indexer.clearDelegate();
        assert.equal(indexer.status().delegated, false);
        const p3 = await indexer.ping();
        assert.deepEqual(p3, { source: 'standalone' });
        assert.equal(fakeStandalone.spawns, 2);
    } finally {
        await indexer.stop();
    }
});

test('ProjectServiceClient.request honors per-call timeoutMs override for read-only index.* methods', async () => {
    const fake = createFakeServiceSpawn((req, reply) => {
        if (req.method === 'index.findSymbols') {
            const delay = req.params.delayMs || 0;
            setTimeout(() => reply({ id: req.id, ok: true, result: { hits: [], total: 0 } }), delay);
        } else {
            reply({ id: req.id, ok: true, result: {} });
        }
    });
    const client = new ProjectServiceClient({
        dbPath: path.resolve('unused-unified-timeout.db'),
        timeoutMs: 25,
        spawnProcess: fake.spawnProcess,
    });
    try {
        // Exceeds default 25ms timeout, succeeds because per-call timeoutMs=400 overrides it
        const ok = await client.request('index.findSymbols', { delayMs: 70 }, { timeoutMs: 400 });
        assert.deepEqual(ok, { hits: [], total: 0 });

        // Per-call timeout exceeded -> TIMEOUT (not OUTCOME_UNKNOWN), service stays alive
        await assert.rejects(
            client.request('index.findSymbols', { delayMs: 200 }, { timeoutMs: 20 }),
            err => err.code === 'TIMEOUT'
        );
        assert.equal(fake.killed, 0);
    } finally {
        await client.close();
    }
});

test('ProjectForgeService wires IndexerClient delegate when unifiedIndex capability is present', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-unified-on-'));
    const dbPath = path.join(tmpDir, 'pf.db');
    const serviceCalls = [];
    const fakeService = createFakeServiceSpawn((req, reply) => {
        serviceCalls.push(req);
        if (req.method === 'store.info') {
            reply({ id: req.id, ok: true, result: { serviceSchemaVersion: 5, capabilities: ['operationStatus', 'unifiedIndex'] } });
        } else if (req.method === 'store.listProjects') {
            reply({ id: req.id, ok: true, result: [] });
        } else if (req.method === 'store.listProjectSummaries') {
            reply({ id: req.id, ok: true, result: { items: [], total: 0 } });
        } else if (req.method === 'index.findSymbols') {
            reply({ id: req.id, ok: true, result: { hits: [{ name: 'unifiedHit' }], total: 1, scanned: 1, parsed: 1, truncated: false } });
        } else if (req.method === 'index.stats') {
            reply({ id: req.id, ok: true, result: { files: 42 } });
        } else {
            reply({ id: req.id, ok: true, result: {} });
        }
    }, { capabilities: ['operationStatus', 'unifiedIndex'] });

    let standaloneSpawns = 0;
    try {
        ProjectForgeService.initialize({
            dbPath,
            logger: silentLogger(),
            indexerBinaryPath: __filename,
            indexerSpawnProcess: () => {
                standaloneSpawns += 1;
                throw new Error('must not spawn standalone indexer when unifiedIndex is supported');
            },
            serviceClientFactory: (opts) => new ProjectServiceClient({
                ...opts,
                spawnProcess: fakeService.spawnProcess,
            }),
        });
        await ProjectForgeService.processToolCall({ command: 'ListProjects' });
        const rt = ProjectForgeService._test.getRuntime();
        assert.equal(rt.indexer.status().delegated, true);
        assert.equal(standaloneSpawns, 0);

        const sym = await rt.indexer.findSymbols(tmpDir, { name: 'unifiedHit' });
        assert.equal(sym.hits[0].name, 'unifiedHit');
        const st = await rt.indexer.stats(tmpDir);
        assert.equal(st.files, 42);
        assert.equal(serviceCalls.some(r => r.method === 'index.findSymbols'), true);
        assert.equal(serviceCalls.some(r => r.method === 'index.stats'), true);
        assert.equal(standaloneSpawns, 0);
    } finally {
        await ProjectForgeService.cleanup();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('ProjectForgeService falls back to standalone sidecar when unifiedIndex capability is absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-unified-off-'));
    const dbPath = path.join(tmpDir, 'pf.db');
    const fakeService = createFakeServiceSpawn((req, reply) => {
        if (req.method === 'store.info') {
            reply({ id: req.id, ok: true, result: { serviceSchemaVersion: 5, capabilities: ['operationStatus'] } });
        } else if (req.method === 'store.listProjects') {
            reply({ id: req.id, ok: true, result: [] });
        } else if (req.method === 'store.listProjectSummaries') {
            reply({ id: req.id, ok: true, result: { items: [], total: 0 } });
        } else {
            reply({ id: req.id, ok: true, result: {} });
        }
    }, { capabilities: ['operationStatus'] });
    const fakeStandalone = createFakeStandaloneIndexerSpawn((req, reply) => {
        if (req.method === 'ping') reply({ id: req.id, ok: true, result: { pong: 'legacy-sidecar' } });
        else reply({ id: req.id, ok: true, result: {} });
    });

    try {
        ProjectForgeService.initialize({
            dbPath,
            logger: silentLogger(),
            indexerBinaryPath: __filename,
            indexerSpawnProcess: fakeStandalone.spawnProcess,
            serviceClientFactory: (opts) => new ProjectServiceClient({
                ...opts,
                spawnProcess: fakeService.spawnProcess,
            }),
        });
        await ProjectForgeService.processToolCall({ command: 'ListProjects' });
        const rt = ProjectForgeService._test.getRuntime();
        assert.equal(rt.indexer.status().delegated, false);

        const res = await rt.indexer.ping();
        assert.deepEqual(res, { pong: 'legacy-sidecar' });
        assert.equal(fakeStandalone.spawns, 1);
        assert.equal(fakeService.requests.some(r => r.method.startsWith('index.')), false);
    } finally {
        await ProjectForgeService.cleanup();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
