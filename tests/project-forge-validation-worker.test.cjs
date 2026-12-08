'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { review } = require('../VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs');
const worker = path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs');
function request(filePath, before, after) {
    const hash = text => crypto.createHash('sha256').update(text).digest('hex');
    return { protocolVersion: 1, filePath, before, after, beforeHash: hash(before), afterHash: hash(after) };
}
test('validation worker is bound to exact text and distinguishes unsupported', async () => {
    const input = request('a.json', '{"x":1}', '{"x":');
    const result = await review(input);
    assert.equal(result.state, 'completed');
    assert.equal(result.afterHash, input.afterHash);
    assert.ok(result.introduced.some(d => d.fatal));
    assert.equal((await review(request('a.txt', 'a', 'b'))).state, 'unsupported');
    await assert.rejects(review({ ...input, after: '{}' }), /hash mismatch/);
    await assert.rejects(review(request('a.json', '{}\r\n', '{}')), /normalized/);
});
test('one-shot child protocol reports invalid input as failure, not empty diagnostics', () => {
    const good = spawnSync(process.execPath, [worker], {
        input: JSON.stringify(request('a.json', '{}', '{"a":2}')),
        encoding: 'utf8', timeout: 10000, maxBuffer: 3 * 1024 * 1024,
    });
    assert.equal(good.status, 0, good.stderr);
    assert.equal(JSON.parse(good.stdout).result.state, 'completed');
    const bad = spawnSync(process.execPath, [worker], {
        input: '{invalid', encoding: 'utf8', timeout: 10000,
    });
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).error.code, 'VALIDATION_FAILED');
});
test('real ESLint validates a supported JS path instead of silently skipping it', () => {
    const run = spawnSync(process.execPath, [worker], {
        input: JSON.stringify(request('native-validation-fixture.cjs',
            'module.exports = 1;\n', 'module.exports = ;\n')),
        encoding: 'utf8', timeout: 10000, maxBuffer: 3 * 1024 * 1024,
        cwd: path.resolve(__dirname, '..'),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const response = JSON.parse(run.stdout);
    assert.equal(response.result.state, 'completed');
    assert.ok(response.result.introduced.some(d => d.fatal));
});

test('persistent NDJSON mode completes handshake, reuses LRU cache, recovers from errors and exits cleanly on EOF', async () => {
    const { spawn } = require('node:child_process');
    const readline = require('node:readline');
    const child = spawn(process.execPath, [worker, '--persistent'], {
        cwd: path.resolve(__dirname, '..'),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const rl = readline.createInterface({ input: child.stdout });
    const nextLine = () => new Promise((resolve, reject) => {
        const onLine = line => { cleanup(); resolve(JSON.parse(line)); };
        const onClose = () => { cleanup(); reject(new Error('stdout closed early')); };
        const cleanup = () => { rl.removeListener('line', onLine); rl.removeListener('close', onClose); };
        rl.once('line', onLine);
        rl.once('close', onClose);
    });

    const ready = await nextLine();
    assert.deepEqual(ready, { type: 'ready', protocolVersion: 1, mode: 'persistent' });

    const send = frame => child.stdin.write(frame + '\n');

    const r1 = { id: 1, ...request('native-validation-fixture.cjs', 'module.exports = 1;\n', 'module.exports = 2;\n') };
    send(JSON.stringify(r1));
    const res1 = await nextLine();
    assert.equal(res1.id, 1);
    assert.equal(res1.ok, true);
    assert.equal(res1.result.state, 'completed');
    assert.equal(res1.result.introduced.length, 0);

    const r2 = { id: 2, ...request('native-validation-fixture.cjs', 'module.exports = 2;\n', 'module.exports = ;\n') };
    send(JSON.stringify(r2));
    const res2 = await nextLine();
    assert.equal(res2.id, 2);
    assert.equal(res2.ok, true);
    assert.equal(res2.result.state, 'completed');
    assert.ok(res2.result.introduced.some(d => d.fatal));

    send('{broken-json');
    const resErr1 = await nextLine();
    assert.equal(resErr1.id, null);
    assert.equal(resErr1.ok, false);
    assert.equal(resErr1.error.code, 'VALIDATION_FAILED');

    send(JSON.stringify({ id: 4, ...request('a.json', '{}', '{}'), after: '{"x":1}' }));
    const resErr2 = await nextLine();
    assert.equal(resErr2.id, 4);
    assert.equal(resErr2.ok, false);
    assert.equal(resErr2.error.code, 'VALIDATION_FAILED');

    send(JSON.stringify({ id: 5, ...request('a.json', '{}', '{"ok":true}') }));
    const res5 = await nextLine();
    assert.equal(res5.id, 5);
    assert.equal(res5.ok, true);
    assert.equal(res5.result.state, 'completed');

    const exitCode = new Promise(resolve => child.once('exit', code => resolve(code)));
    child.stdin.end();
    assert.equal(await exitCode, 0);
    rl.close();
});

test('diagnostic LRU cache hits on repeated filePath+contentHash and evicts oldest entry', async () => {
    const { createDiagnosticCache } = require('../VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs');
    const cache = createDiagnosticCache(2);
    const r1 = await review(request('a.json', '{"a":1}', '{"a":2}'), { cache });
    assert.equal(r1.state, 'completed');
    assert.equal(cache.getStats().misses, 2);
    assert.equal(cache.getStats().hits, 0);
    assert.equal(cache.getStats().size, 2);

    const r2 = await review(request('a.json', '{"a":2}', '{"a":3}'), { cache });
    assert.equal(r2.state, 'completed');
    assert.equal(cache.getStats().hits, 1);
    assert.equal(cache.getStats().evictions, 1);
    assert.equal(cache.getStats().size, 2);
});