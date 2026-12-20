'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const A = require('../VCPDistributedServer/Plugin/ProjectForge/args');
const editCapsule = require('../VCPDistributedServer/Plugin/ProjectForge/editCapsule');
const draftCalibration = require('../VCPDistributedServer/Plugin/ProjectForge/draftCalibration');
const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');

const BINARY = resolveDefaultBinaryPath() || path.resolve(
    __dirname,
    '..',
    'rust_projectforge_indexer',
    'target',
    'release',
    process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer',
);

const textOf = res => res?.content?.[0]?.text || '';

function longBlock(tag, lines = 8) {
    const out = [`function ${tag}(input) {`];
    for (let i = 1; i <= lines; i++) {
        out.push(`    const step_${i} = (${JSON.stringify(tag)} + "_" + ${i} + ":" + String(input || ""));`);
    }
    out.push('    return step_1;');
    out.push('}');
    return out.join('\n');
}

async function createIsolatedForge(prefix = 'pf-draft-') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const wsRoot = path.join(tmp, 'ws');
    fs.mkdirSync(wsRoot, { recursive: true });
    const dbPath = path.join(tmp, 'pf.db');
    const ws = { id: 'w1', alias: 'w1', path: wsRoot, enabled: true };

    if (!fs.existsSync(BINARY)) {
        throw new Error(`Missing Rust native service binary: ${BINARY}`);
    }
    await forge._test.resetForTests();
    forge.initialize({
        dbPath,
        serviceBinaryPath: BINARY,
        workspaceService: {
            list: () => [ws],
            getActiveWorkspaceId: () => ws.id,
        },
        indexer: { usable: false },
        astIndexEnabled: false,
        bashEnabled: false,
    });

    const call = (args, executionContext = { sessionId: 'sess-alpha', maid: '溟月' }) =>
        forge.processToolCall(args, executionContext);

    const created = await call({ command: 'CreateProject', name: 'draft-test', workspace: 'w1', maid: '溟月' });
    const projectId = created.details.project.id;

    return {
        tmp,
        wsRoot,
        projectId,
        call,
        runtime: forge,
        async cleanup() {
            await forge._test.resetForTests().catch(() => {});
            fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
        },
    };
}

test('P0 防误删与空覆盖拦截：拼错字段或传 null 时绝不退化为空替换/空文件', async () => {
    assert.throws(
        () => A.parseEditSteps({ target: 'foo()', replcae: 'bar()' }),
        /不认识参数 replcae.*replace/,
    );
    assert.throws(
        () => A.parseEditSteps({ target: 'foo()', body: longBlock('safeBody', 4) }),
        /不认识参数 body.*replace/,
    );
    assert.throws(
        () => A.parseEditSteps({ start: 2, end: 4, body: longBlock('lineBody', 4) }),
        /按行替换需要 content.*未消费参数 body/,
    );
    assert.throws(
        () => A.parseEditSteps({ after: 1, replace: 'inserted()' }),
        /插入步骤不认识正文参数 replace.*content/,
    );
    assert.throws(
        () => A.parseEditSteps({ symbol: 'fn', new_content: 'function fn() {}' }),
        /按符号替换不认识参数 new_content.*content/,
    );
    assert.throws(
        () => A.parseEditSteps({ traget: 'oldCode', replace: 'newCode' }),
        /不认识参数 traget.*target.*replace/,
    );

    const env = await createIsolatedForge('pf-draft-guard-');
    try {
        const initCode = longBlock('keepMe', 6) + '\n';
        await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            path: 'src/guard.js',
            content: initCode,
            reason: 'init guard file',
        });

        await assert.rejects(
            env.call({
                command: 'EditCode',
                projectId: env.projectId,
                path: 'src/guard.js',
                target: initCode.trim(),
                replcae: longBlock('replacedByTypo', 6),
                reason: 'should reject typo',
            }),
            /replcae/,
        );
        assert.equal(
            fs.readFileSync(path.join(env.wsRoot, 'src/guard.js'), 'utf8').replace(/\r\n/g, '\n'),
            initCode,
        );

        await assert.rejects(
            env.call({
                command: 'CreateFile',
                projectId: env.projectId,
                path: 'src/new_bad.js',
                replacement: longBlock('newBadFile', 6),
                reason: 'should reject replacement',
            }),
            /不认识正文参数 replacement/,
        );
        assert.equal(fs.existsSync(path.join(env.wsRoot, 'src/new_bad.js')), false);

        await assert.rejects(
            env.call({
                command: 'CreateFile',
                projectId: env.projectId,
                path: 'src/new_null.js',
                content: null,
                reason: 'should reject null',
            }),
            /content 不能为 null/,
        );
        assert.equal(fs.existsSync(path.join(env.wsRoot, 'src/new_null.js')), false);

        const emptyOk = await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            path: 'src/empty.txt',
            content: '',
            reason: 'explicit empty file',
        });
        assert.equal(emptyOk.details.status, 'ok');
        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/empty.txt'), 'utf8'), '');
    } finally {
        await env.cleanup();
    }
});

test('editCapsule 二态薄壳：Draft 字节/数量/每身份预算、TTL 不过度续期与跨身份/跨工程隔离', async () => {
    let now = 10_000;
    const store = editCapsule.createCapsuleStore({
        ttlMs: 1000,
        maxCapsules: 4,
        maxDraftBytes: 500,
        maxTotalDraftBytes: 700,
        maxDraftsPerOwner: 2,
        now: () => now,
    });

    const tooBig = store.issueDraft({
        command: 'EditCode',
        projectId: 'p1',
        ownerKey: 'sess:u1',
        rawArgs: { content: 'x'.repeat(600), tool_password: 'secret' },
    });
    assert.equal(tooBig, null);

    const d1 = store.issueDraft({
        command: 'EditCode',
        projectId: 'p1',
        ownerKey: 'sess:u1',
        rawArgs: { path: 'a.js', target: 'a', content: 'x'.repeat(260), tool_password: 'secret', operationId: 'op-1', expectedHash: '0'.repeat(64) },
    });
    assert.ok(d1 && d1.capsuleId.startsWith('cap_d_'));
    const entry1 = store.get(d1.capsuleId);
    assert.equal(entry1.rawArgs.tool_password, undefined);
    assert.equal(entry1.rawArgs.operationid, undefined);
    assert.equal(entry1.rawArgs.expectedhash, undefined);

    // rename="new_content:replace" 差量改名能精准替换键名且保留长正文
    const renamed = draftCalibration.applyDraftCalibration(
        { command: 'EditCode', rawArgs: { path: 'a.js', target: 'a', new_content: 'z'.repeat(200) }, diagnostics: [] },
        { rename: 'new_content:replace', reason: 'rename test' },
    );
    assert.equal(renamed.replace, 'z'.repeat(200));
    assert.equal(renamed.new_content, undefined);

    const originalExp = entry1.expiresAt;
    now += 400;
    store.updateDraft(d1.capsuleId, { rawArgs: { path: 'a.js', target: 'a', content: 'y'.repeat(260) } });
    assert.equal(store.get(d1.capsuleId).expiresAt, originalExp);
    assert.equal(store.get(d1.capsuleId).calibrationCount, 1);

    await assert.rejects(
        store.consume(d1.capsuleId, { projectId: 'p1', ownerKey: 'sess:u2', execute: async () => ({}) }),
        /绑定于其他调用身份/,
    );
    await assert.rejects(
        store.consume(d1.capsuleId, { projectId: 'p2', ownerKey: 'sess:u1', execute: async () => ({}) }),
        /属于工程 p1，不能在工程 p2/,
    );

    const d2 = store.issueDraft({ command: 'EditCode', projectId: 'p1', ownerKey: 'sess:u1', rawArgs: { content: 'a'.repeat(240) } });
    const d3 = store.issueDraft({ command: 'EditCode', projectId: 'p1', ownerKey: 'sess:u1', rawArgs: { content: 'b'.repeat(240) } });
    assert.ok(d2 && d3);
    assert.equal(store.get(d1.capsuleId), undefined);

    now += 700;
    assert.ok(store.get(d3.capsuleId));
    now += 400;
    await assert.rejects(
        store.consume(d3.capsuleId, { projectId: 'p1', ownerKey: 'sess:u1', execute: async () => ({}) }),
        /不存在、已过期或已消费/,
    );
});

test('端到端 E2E：EditCode 漏 reason / 漏 projectId / 字段误名(acceptFix) / 锚点未匹配，零重发落盘', async () => {
    const env = await createIsolatedForge('pf-draft-e2e-');
    try {
        const originalFn = longBlock('renderWidget', 8) + '\n';
        const updatedFn = longBlock('renderWidget', 9).replace('return step_1;', 'return step_1 + "_v2";');
        await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            path: 'src/widget.js',
            content: originalFn,
            reason: 'init widget',
        });

        let err1;
        await assert.rejects(
            env.call({
                command: 'EditCode',
                projectId: env.projectId,
                path: 'src/widget.js',
                target: originalFn.trim(),
                new_content: updatedFn,
            }),
            (err) => { err1 = err; return true; },
        );
        const capMatch1 = err1.message.match(/cap_d_[a-f0-9]+/);
        assert.ok(capMatch1, `Expected cap_d_* in: ${err1.message}`);
        assert.match(err1.message, /acceptFix=true|acceptFix/);
        const cap1 = capMatch1[0];

        await assert.rejects(
            env.call({
                command: 'EditCode',
                projectId: env.projectId,
                capsuleId: cap1,
                acceptFix: true,
                reason: 'hijack attempt',
            }, { sessionId: 'sess-intruder', maid: '陌生人' }),
            /绑定于其他调用身份/,
        );

        const fixed1 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cap1,
            acceptFix: true,
            reason: '校准 new_content 为 replace 并补齐 reason',
        });
        assert.equal(fixed1.details.status, 'ok', textOf(fixed1));
        assert.equal(
            fs.readFileSync(path.join(env.wsRoot, 'src/widget.js'), 'utf8').replace(/\r\n/g, '\n').trim(),
            updatedFn.trim(),
        );
        await assert.rejects(
            env.call({ command: 'EditCode', projectId: env.projectId, capsuleId: cap1, reason: 'replay' }),
            /不存在、已过期或已消费/,
        );

        const v3Fn = longBlock('renderWidget', 9).replace('return step_1;', 'return step_1 + "_v3";');
        let err2;
        await assert.rejects(
            env.call({
                command: 'EditCode',
                path: 'src/widget.js',
                target: updatedFn.trim().replace('function renderWidget', 'async function renderWidget'),
                replace: v3Fn,
                reason: '升级 v3',
            }),
            (err) => { err2 = err; return true; },
        );
        const cap2 = err2.message.match(/cap_d_[a-f0-9]+/)?.[0];
        assert.ok(cap2, err2.message);

        const rej2 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cap2,
            reason: '补齐 projectId 但 target 还未改对',
        });
        assert.equal(rej2.details.status, 'error');
        assert.equal(rej2.details.draftCapsuleId, cap2);
        assert.match(textOf(rej2), new RegExp(cap2));

        const ok2 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cap2,
            target: updatedFn.trim(),
            reason: '校准 target 锚点完成 v3',
        });
        assert.equal(ok2.details.status, 'ok', textOf(ok2));
        assert.equal(
            fs.readFileSync(path.join(env.wsRoot, 'src/widget.js'), 'utf8').replace(/\r\n/g, '\n').trim(),
            v3Fn.trim(),
        );
    } finally {
        await env.cleanup();
    }
});

test('端到端 E2E：CreateFile 漏参/误名/撞已存在文件禁止自动 overwrite，仅授权后校准提交', async () => {
    const env = await createIsolatedForge('pf-draft-create-');
    try {
        const fileBody = longBlock('createTarget', 8) + '\n';

        let err1;
        await assert.rejects(
            env.call({
                command: 'CreateFile',
                projectId: env.projectId,
                path: 'src/created.js',
                replacement: fileBody,
            }),
            (err) => { err1 = err; return true; },
        );
        const cap1 = err1.message.match(/cap_d_[a-f0-9]+/)?.[0];
        assert.ok(cap1, err1.message);

        const res1 = await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            capsuleId: cap1,
            acceptFix: true,
            reason: '校准 replacement 为 content 并创建文件',
        });
        assert.equal(res1.details.status, 'ok', textOf(res1));
        assert.equal(
            fs.readFileSync(path.join(env.wsRoot, 'src/created.js'), 'utf8').replace(/\r\n/g, '\n'),
            fileBody,
        );

        const overwriteBody = longBlock('overwrittenTarget', 9) + '\n';
        let err2;
        await assert.rejects(
            env.call({
                command: 'CreateFile',
                projectId: env.projectId,
                path: 'src/created.js',
                content: overwriteBody,
                reason: '尝试覆盖已有文件',
            }),
            (err) => { err2 = err; return true; },
        );
        const cap2 = err2.message.match(/cap_d_[a-f0-9]+/)?.[0];
        assert.ok(cap2, err2.message);
        assert.match(err2.message, /overwrite=true/);

        await assert.rejects(
            env.call({
                command: 'CreateFile',
                projectId: env.projectId,
                capsuleId: cap2,
                reason: '依然不带 overwrite',
            }),
            /already exists/,
        );

        const res2 = await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            capsuleId: cap2,
            overwrite: true,
            reason: '确认覆盖已有文件',
        });
        assert.equal(res2.details.status, 'ok', textOf(res2));
        assert.equal(
            fs.readFileSync(path.join(env.wsRoot, 'src/created.js'), 'utf8').replace(/\r\n/g, '\n'),
            overwriteBody,
        );
    } finally {
        await env.cleanup();
    }
});

test('端到端 E2E：跨文件 files 事务局部拼写错误 + 锚点未匹配，用 fix1/fix2 零重发原子提交', async () => {
    const env = await createIsolatedForge('pf-draft-batch-');
    try {
        const aOrig = longBlock('alphaFn', 6) + '\n';
        const bOrig = longBlock('betaFn', 6) + '\n';
        const cOrig = longBlock('gammaFn', 6) + '\n';
        const aNext = longBlock('alphaFn', 7).replace('return step_1;', 'return "A2";');
        const bNext = longBlock('betaFn', 7).replace('return step_1;', 'return "B2";');
        const cNext = longBlock('gammaFn', 7).replace('return step_1;', 'return "C2";');

        for (const [p, c] of [['src/a.js', aOrig], ['src/b.js', bOrig], ['src/c.js', cOrig]]) {
            await env.call({ command: 'CreateFile', projectId: env.projectId, path: p, content: c, reason: `init ${p}` });
        }

        let errBatch;
        await assert.rejects(
            env.call({
                command: 'EditCode',
                projectId: env.projectId,
                reason: '三文件原子重构',
                files: [
                    { path: 'src/a.js', target: aOrig.trim(), replace: aNext },
                    { path: 'src/b.js', edits: [{ target: bOrig.trim(), new_content: bNext }] },
                    { path: 'src/c.js', target: cOrig.trim().replace('function gammaFn', 'async function gammaFn'), replace: cNext },
                ],
            }),
            (err) => { errBatch = err; return true; },
        );
        const capId = errBatch.message.match(/cap_d_[a-f0-9]+/)?.[0];
        assert.ok(capId, errBatch.message);
        assert.match(errBatch.message, /acceptFix=true/);

        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/a.js'), 'utf8').replace(/\r\n/g, '\n'), aOrig);

        const rejBatch = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: capId,
            fix1: 'accept',
            reason: '接受字段改名校准',
        });
        assert.equal(rejBatch.details.status, 'error');
        assert.equal(rejBatch.details.draftCapsuleId, capId);
        assert.match(textOf(rejBatch), /fix1=/);
        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/a.js'), 'utf8').replace(/\r\n/g, '\n'), aOrig);

        const okBatch = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: capId,
            fix1: cOrig.trim(),
            reason: '修正第 3 个文件 target 完成三文件原子提交',
        });
        assert.equal(okBatch.details.status, 'ok', textOf(okBatch));
        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/a.js'), 'utf8').replace(/\r\n/g, '\n').trim(), aNext.trim());
        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/b.js'), 'utf8').replace(/\r\n/g, '\n').trim(), bNext.trim());
        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/c.js'), 'utf8').replace(/\r\n/g, '\n').trim(), cNext.trim());
    } finally {
        await env.cleanup();
    }
});

test('边界护栏：短正文不盲建 Draft、歧义 ticketId 不叠加 Draft、bestEffort 禁止整批签发', async () => {
    const env = await createIsolatedForge('pf-draft-boundary-');
    try {
        let errShort;
        await assert.rejects(
            env.call({
                command: 'EditCode',
                projectId: env.projectId,
                path: 'src/short.js',
                target: 'a',
                replace: 'b',
            }),
            (err) => { errShort = err; return true; },
        );
        assert.doesNotMatch(errShort.message, /cap_d_/);

        const ambBlock = 'function dup() { return 1; }\n';
        const bigTail = '\n' + longBlock('pad', 5) + '\n';
        await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            path: 'src/amb.js',
            content: ambBlock + ambBlock + bigTail,
            reason: 'init amb',
        });
        const ambRes = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            path: 'src/amb.js',
            target: 'function dup() { return 1; }',
            replace: longBlock('dupReplaced', 6),
            reason: 'ambiguous edit',
        });
        assert.equal(ambRes.details.status, 'ambiguous');
        assert.ok(ambRes.details.ticketId);
        assert.equal(ambRes.details.draftCapsuleId, undefined);
        assert.doesNotMatch(textOf(ambRes), /cap_d_/);

        const beRes = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            path: 'src/amb.js',
            mode: 'bestEffort',
            edits: [
                { target: 'function pad(', replace: 'function pad(' },
                { target: 'nonExistentTarget()', replace: longBlock('nope', 6) },
            ],
            reason: 'bestEffort partial',
        });
        assert.equal(beRes.details.draftCapsuleId, undefined);
        assert.doesNotMatch(textOf(beRes), /cap_d_/);
    } finally {
        await env.cleanup();
    }
});

test('processToolCall E2E：漏传 command 时从写载荷推断并签发 Draft 胶囊，下轮凭 capsuleId 直接回放落盘', async () => {
    const env = await createIsolatedForge('pf-draft-nocmd-');
    try {
        const body = longBlock('noCmdCreate', 8);
        let err;
        try {
            await env.call({
                projectId: env.projectId,
                path: 'src/no-cmd.js',
                content: body,
                reason: 'missing command field',
            });
        } catch (e) {
            err = e;
        }
        assert.ok(err && err.capsuleId, '漏传 command 且含长正文应自动签发 Draft 胶囊');
        assert.match(err.message, /不支持的 command/);
        assert.match(err.message, /cap_d_/);

        // 下轮只传 capsuleId（无需重发正文，甚至省略 command 也能按胶囊还原）即可落盘
        const committed = await env.call({
            projectId: env.projectId,
            capsuleId: err.capsuleId,
            reason: 'replay without resending body',
        });
        assert.equal(committed.details.status, 'ok');
        assert.equal(fs.readFileSync(path.join(env.wsRoot, 'src/no-cmd.js'), 'utf8'), body);
    } finally {
        await env.cleanup();
    }
});
