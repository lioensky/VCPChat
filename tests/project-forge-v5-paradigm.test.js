'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { formatWriteImpactHint, clearWriteImpactCooldowns } = require('../VCPDistributedServer/Plugin/ProjectForge/writeImpact');
const { parseTruthReceipt, probeLiveBinaryDrift, formatTruthReceiptHint } = require('../VCPDistributedServer/Plugin/ProjectForge/truthReceipt');
const { runQuery } = require('../VCPDistributedServer/Plugin/ProjectForge/queryRunner');

test('Route 1 & 2: formatWriteImpactHint renders contract mismatches & cross-repo impacts with zero noise when clean', () => {
    clearWriteImpactCooldowns();
    assert.equal(formatWriteImpactHint({ brokenExports: [], affectedTests: [] }), '');

    const contractHint = formatWriteImpactHint({
        brokenExports: [],
        affectedTests: [],
        contractMismatches: [{
            targetPath: 'store.js',
            symbol: 'listSpans',
            kind: 'missing_return_key',
            message: '`store.js#listSpans` 返回对象缺少 `.items`（实际键：total, spans）',
        }],
    });
    assert.match(contractHint, /契约错位/);
    assert.match(contractHint, /listSpans/);

    const crossHint = formatWriteImpactHint({
        brokenExports: [],
        affectedTests: [],
        crossRepoImpacts: [{
            protocol: 'http',
            endpoint: '/v1/chat/completions',
            sourceAlias: '@self',
            sourcePath: 'routes/chat.js',
            sourceSide: 'register',
            sourceLine: 18,
            peers: [{
                alias: '@chat',
                path: 'modules/api.js',
                side: 'call',
                line: 42,
            }],
        }],
    });
    assert.match(crossHint, /跨仓协议波及/);
    assert.match(crossHint, /@chat\/modules\/api\.js:42/);
    assert.doesNotMatch(crossHint, /@@/);
    assert.doesNotMatch(crossHint, /undefined/);
});

test('Route 3A: Query sandbox q.stageEdit compiles pure-memory edit capsule without touching disk', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-v5-capsule-'));
    try {
        const samplePath = path.join(tmp, 'demo.js');
        fs.writeFileSync(samplePath, 'const x = 1;\nmodule.exports = { x };\n', 'utf8');

        const capsule = await runQuery({
            root: tmp,
            code: `
                const text = await q.read('demo.js');
                if (text.includes('const x = 1;')) {
                    q.stageEdit('demo.js', { target: 'const x = 1;', replace: 'const x = 2;', reason: 'bump x' });
                    q.stageEdit('demo.js', { symbol: 'demo', target: 'x', content: 'y' });
                }
                return q.stagedEdits();
            `,
        });
        assert.equal(capsule.kind, 'pf.editCapsule.v1');
        assert.equal(capsule.count, 2);
        assert.deepEqual(capsule.files, ['demo.js']);
        assert.equal(capsule.edits[0].op, 'target');
        assert.equal(capsule.edits[0].replace, 'const x = 2;');
        assert.equal(capsule.edits[1].op, 'symbol_target');
        assert.equal(capsule.edits[1].symbol, 'demo');
        assert.equal(capsule.edits[1].replace, 'y');
        assert.equal(capsule.plan.length, 1);
        assert.equal(capsule.plan[0].path, 'demo.js');
        assert.equal(capsule.plan[0].edits.length, 2);
        await assert.rejects(() => runQuery({
            root: tmp,
            code: `q.stageEdit('demo.js', { start: 5, end: 2, content: 'bad' });`,
        }), /start >= 1 && end >= start/);
        // 确认沙箱零落盘
        assert.equal(fs.readFileSync(samplePath, 'utf8'), 'const x = 1;\nmodule.exports = { x };\n');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Route 3B: parseTruthReceipt detects PASS, FAIL, FAKE_GREEN (0 passed / skipped) and stays silent on non-test commands', () => {
    const passCargo = parseTruthReceipt({
        cmd: 'cargo test',
        exitCode: 0,
        stdout: 'test result: ok. 185 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.12s',
    });
    assert.equal(passCargo.verdict, 'PASS');
    assert.equal(passCargo.passed, 185);
    assert.equal(passCargo.ignored, 1);
    assert.match(formatTruthReceiptHint(passCargo), /1 ignored/);

    const zeroCargo = parseTruthReceipt({
        cmd: 'cargo test nonexistent',
        exitCode: 0,
        stdout: 'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 184 filtered out; finished in 0.00s',
    });
    assert.equal(zeroCargo.verdict, 'FAKE_GREEN');
    assert.ok(zeroCargo.fakeGreenReasons.includes('ZERO_TESTS_PASSED'));
    assert.match(formatTruthReceiptHint(zeroCargo), /FAKE_GREEN/);

    const skippedNode = parseTruthReceipt({
        cmd: 'node --test',
        exitCode: 0,
        stdout: 'ℹ tests 5\nℹ pass 4\nℹ fail 0\nℹ skipped 1',
    });
    assert.equal(skippedNode.verdict, 'FAKE_GREEN');
    assert.ok(skippedNode.fakeGreenReasons.includes('SKIPPED_1'));

    const failPytest = parseTruthReceipt({
        cmd: 'pytest',
        exitCode: 1,
        stdout: '=== 3 passed, 1 failed in 0.42s ===',
    });
    assert.equal(failPytest.verdict, 'FAIL');
    assert.equal(failPytest.failed, 1);

    const nonTest = parseTruthReceipt({ cmd: 'echo hello', exitCode: 0, stdout: 'hello\n' });
    assert.equal(nonTest, null);
    assert.equal(formatTruthReceiptHint(nonTest), '');
});

test('Route 3B: probeLiveBinaryDrift detects stale binary vs newer Rust source', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-v5-drift-'));
    try {
        const srcDir = path.join(tmp, 'rust_projectforge_indexer', 'src');
        fs.mkdirSync(srcDir, { recursive: true });
        const rsFile = path.join(srcDir, 'main.rs');
        const binFile = path.join(tmp, 'projectforge_indexer.exe');
        fs.writeFileSync(binFile, 'bin');
        fs.writeFileSync(rsFile, 'fn main() {}');

        const oldTime = new Date(Date.now() - 60_000);
        const newTime = new Date(Date.now());
        fs.utimesSync(binFile, oldTime, oldTime);
        fs.utimesSync(rsFile, newTime, newTime);

        const drifted = probeLiveBinaryDrift({ root: tmp, binaryPath: binFile });
        assert.equal(drifted.drifted, true);
        assert.equal(drifted.newestSrcPath, 'rust_projectforge_indexer/src/main.rs');

        fs.utimesSync(binFile, newTime, newTime);
        fs.utimesSync(rsFile, oldTime, oldTime);
        const fresh = probeLiveBinaryDrift({ root: tmp, binaryPath: binFile });
        assert.equal(fresh.drifted, false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('serviceClient: transient stdin backpressure waits for drain instead of failing BUSY', async () => {
    const { EventEmitter } = require('events');
    const { PassThrough, Writable } = require('stream');
    const { ProjectServiceClient } = require('../VCPDistributedServer/Plugin/ProjectForge/serviceClient');
    let releaseDrain = null;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => queueMicrotask(() => child.emit('exit', 1, null));
    child.stdin = new Writable({
        highWaterMark: 1,
        write(chunk, _enc, cb) {
            const req = JSON.parse(chunk.toString());
            if (req.method === 'slow_write') {
                releaseDrain = () => {
                    cb();
                    child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: 1 } }) + '\n');
                };
                return;
            }
            cb();
            if (req.method === 'shutdown') {
                child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { bye: true } }) + '\n');
                setImmediate(() => child.emit('exit', 0, null));
            } else {
                child.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { echo: req.method } }) + '\n');
            }
        },
    });
    const spawnProcess = () => {
        queueMicrotask(() => child.stdout.write(JSON.stringify({
            type: 'ready', service: 'projectforge-storage', protocolVersion: 1,
            maxFrameBytes: 64 * 1024 * 1024, capabilities: ['operationStatus'],
        }) + '\n'));
        return child;
    };
    const client = new ProjectServiceClient({ dbPath: path.resolve('unused-backpressure.db'), spawnProcess });
    try {
        await client.start();
        const p1 = client.request('slow_write', {}, { timeoutMs: 2000 });
        await new Promise(r => setTimeout(r, 10));
        assert.equal(client.blocked, true);
        const p2 = client.request('ping', {}, { timeoutMs: 2000 });
        setTimeout(() => releaseDrain && releaseDrain(), 20);
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.deepEqual(r1, { ok: 1 });
        assert.deepEqual(r2, { echo: 'ping' });
    } finally {
        await client.close().catch(() => {});
    }
});

test('Route 3C: Query(q.stageEdit) dryRun issues capsuleId and EditCode(capsuleId) commits atomically with drift & replay guards', async () => {
    const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
    const binName = process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer';
    const deployedBinary = resolveDefaultBinaryPath();
    const releaseBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/release', binName);
    const debugBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/debug', binName);
    const binaryPath = process.env.PF_SERVICE_BINARY
        || (fs.existsSync(deployedBinary) ? deployedBinary : (fs.existsSync(releaseBinary) ? releaseBinary : debugBinary));
    assert.ok(fs.existsSync(binaryPath), `Rust binary missing: ${binaryPath}`);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-v5-capsule-e2e-'));
    const dbPath = path.join(dir, 'pf.db');
    const workspace = { id: 'cap-ws', alias: 'cap', path: dir, enabled: true };
    const workspaceService = { list: () => [workspace], getActiveWorkspaceId: () => workspace.id };
    const fileA = path.join(dir, 'a.js');
    const fileB = path.join(dir, 'b.js');
    fs.writeFileSync(fileA, 'const alpha = 1;\nmodule.exports = { alpha };\n', 'utf8');
    fs.writeFileSync(fileB, 'const beta = 10;\nmodule.exports = { beta };\n', 'utf8');

    try {
        await forge._test.resetForTests();
        forge.initialize({ dbPath, serviceBinaryPath: binaryPath, workspaceService });
        const created = await forge.processToolCall({
            command: 'CreateProject',
            name: 'capsule e2e',
            workspace: 'cap',
            maid: 'tester',
        });
        const projectId = created.details.project.id;

        // 1. Query(q.stageEdit) 预检签发 capsuleId，且不落盘
        const qRes = await forge.processToolCall({
            command: 'Query',
            projectId,
            maid: 'tester',
            code: `
                q.stageEdit('a.js', { target: 'const alpha = 1;', replace: 'const alpha = 2;', reason: 'bump alpha' });
                q.stageEdit('b.js', { target: 'const beta = 10;', replace: 'const beta = 20;' });
                return { staged: q.stagedEdits().count };
            `,
        });
        assert.equal(qRes.details.value.staged, 2);
        assert.ok(qRes.details.capsule, 'expected capsule details from dryRun preflight');
        const capsuleId = qRes.details.capsule.capsuleId;
        assert.match(capsuleId, /^cap_[a-f0-9]{12}$/);
        assert.equal(qRes.details.capsule.fileCount, 2);
        assert.equal(qRes.details.capsule.stepCount, 2);
        assert.match(qRes.content[0].text, /施工胶囊已预检签发/);
        assert.equal(fs.readFileSync(fileA, 'utf8'), 'const alpha = 1;\nmodule.exports = { alpha };\n');
        assert.equal(fs.readFileSync(fileB, 'utf8'), 'const beta = 10;\nmodule.exports = { beta };\n');

        // 2. capsuleId 禁止与 path/files/edits 混用
        await assert.rejects(() => forge.processToolCall({
            command: 'EditCode',
            projectId,
            capsuleId,
            path: 'a.js',
            reason: 'invalid mix',
        }), /不能与文件\/编辑步骤参数/);

        // 3. EditCode(capsuleId) 零正文搬运原子落盘
        const commitRes = await forge.processToolCall({
            command: 'EditCode',
            projectId,
            capsuleId,
            reason: 'commit staged capsule',
            maid: 'tester',
        });
        assert.equal(commitRes.details.capsuleId, capsuleId);
        assert.equal(fs.readFileSync(fileA, 'utf8'), 'const alpha = 2;\nmodule.exports = { alpha };\n');
        assert.equal(fs.readFileSync(fileB, 'utf8'), 'const beta = 20;\nmodule.exports = { beta };\n');

        // 4. 一次性消费：重复提交被拒绝
        await assert.rejects(() => forge.processToolCall({
            command: 'EditCode',
            projectId,
            capsuleId,
            reason: 'replay capsule',
        }), /不存在|已过期|已消费/);

        // 5. 外部文件漂移拦截（expectedHash 校验保护外部修改不被覆盖）
        const qDrift = await forge.processToolCall({
            command: 'Query',
            projectId,
            code: `
                q.stageEdit('a.js', { target: 'const alpha = 2;', replace: 'const alpha = 3;' });
                return { ok: true };
            `,
        });
        const driftCapsuleId = qDrift.details.capsule.capsuleId;
        fs.writeFileSync(fileA, 'const alpha = 2;\n// external drift\nmodule.exports = { alpha };\n', 'utf8');
        let driftResult = null;
        let driftErr = null;
        try {
            driftResult = await forge.processToolCall({
                command: 'EditCode',
                projectId,
                capsuleId: driftCapsuleId,
                reason: 'commit after external drift',
            });
        } catch (err) {
            driftErr = err;
        }
        assert.ok(
            driftErr || (driftResult && !['ok', 'unchanged'].includes(driftResult.details?.status)),
            'expected external drift to block capsule commit',
        );
        assert.ok(fs.readFileSync(fileA, 'utf8').includes('// external drift'));

        // 6. 预检失败时不签发 capsuleId
        const qFail = await forge.processToolCall({
            command: 'Query',
            projectId,
            code: `
                q.stageEdit('a.js', { target: 'NON_EXISTENT_ANCHOR_XYZ', replace: 'nope' });
                return { ok: true };
            `,
        });
        assert.equal(qFail.details.capsule, undefined);
        assert.ok(qFail.details.capsuleError);
        assert.match(qFail.content[0].text, /施工胶囊预检未通过/);
    } finally {
        await forge._test.resetForTests().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('Route 3B: an exit-zero wrapper must not mask a failed Node or pytest run', () => {
    const good = 'TAP version 13\n1..1\nok 1 - control\n# tests 1\n# pass 1\n# fail 0\n';
    const bad = 'TAP version 13\nnot ok 1 - negative\n1..1\n# tests 1\n# pass 0\n# fail 1\n';
    const py = '=== 2 passed in 0.02s ===\n';
    const report = (stdout, opts = {}) => parseTruthReceipt({ cmd: 'node --test; pytest -q; echo done', exitCode: 0, stdout, ...opts });
    for (const [stdout, stderr, pass, fail] of [
        [good + bad, '', 1, 1], [bad + good, '', 1, 1], [good, bad, 1, 1],
        [py + '=== 1 failed, 1 error in 0.01s ===', '', 2, 2],
        [good + py + '1 failed in 0.10s', '', 3, 1],
    ]) {
        const r = report(stdout, { stderr });
        assert.equal(r.verdict, 'FAIL');
        assert.equal(r.maskedExitZero, true);
        assert.deepEqual([r.passed, r.failed], [pass, fail]);
        assert.match(formatTruthReceiptHint(r), /exit 0/);
    }
    assert.equal(report(good + good).passed, 2);
    assert.equal(report(good + py).verdict, 'PASS');
    assert.equal(report('ℹ tests 1\r\nℹ pass 1\r\nℹ fail 0').verdict, 'PASS');
    assert.equal(report(good, { exitCode: 1 }).verdict, 'FAIL');
    assert.equal(report(good + 'TAP version 13\nnot ok 1 - broken').verdict, 'FAIL');
    for (const r of [report(good, { exitCode: null }), report(good, { truncated: true }),
        report(good + 'TAP version 13\n# tests 1\n# pass 1'), report(good + '# tests 2\n# pass 1\n# fail 0'),
        report(py + '=== no tests ran in 0.1s ===')]) assert.equal(r.verdict, 'FAKE_GREEN');
    assert.equal(parseTruthReceipt({ cmd: 'echo text', stdout: 'FAIL is a word', exitCode: 0 }), null);
});

test('Route 1: distinguish unattempted files from failed contract checks', () => {
    const hint = formatWriteImpactHint({ contractCheckTruncated: { total: 19, attempted: 16, checked: 14 } });
    assert.match(hint, /14\/19.*未抽检 3.*未完成 2/);
});
