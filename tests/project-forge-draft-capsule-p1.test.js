'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const editCapsule = require('../VCPDistributedServer/Plugin/ProjectForge/editCapsule');
const draftPatch = require('../VCPDistributedServer/Plugin/ProjectForge/draftPatch');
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

async function createIsolatedForge(prefix = 'pf-draft-p1-') {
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

    const call = (args, executionContext = { sessionId: 'sess-p1', maid: '溟月' }) =>
        forge.processToolCall(args, executionContext);

    const created = await call({ command: 'CreateProject', name: 'draft-p1-test', workspace: 'w1', maid: '溟月' });
    const projectId = created.details.project.id;

    return {
        tmp,
        wsRoot,
        projectId,
        call,
        cleanup: async () => {
            await forge._test.resetForTests();
            fs.rmSync(tmp, { recursive: true, force: true });
        },
    };
}

test('P0 边界加固：editCapsule 剥离授权/控制键、revision 乐观锁与未知态冻结（允许只读、禁止重放）', async () => {
    const store = editCapsule.createCapsuleStore();
    const issued = store.issueDraft({
        command: 'CreateFile',
        projectId: 'p1',
        ownerKey: 'sess:alpha',
        rawArgs: {
            path: 'demo.js',
            content: 'const x = 1;\n'.repeat(20),
            overwrite: true,
            force: true,
            revertOnSyntaxError: false,
            draftEdits: [{ start: 1, end: 1, content: 'x' }],
            draftRevision: 1,
            tool_password: 'secret',
        },
    });
    assert.equal(issued.revision, 1);
    const entry = store.get(issued.capsuleId);
    assert.equal(entry.rawArgs.overwrite, undefined);
    assert.equal(entry.rawArgs.force, undefined);
    assert.equal(entry.rawArgs.revertOnSyntaxError, undefined);
    assert.equal(entry.rawArgs.draftEdits, undefined);
    assert.equal(entry.rawArgs.draftRevision, undefined);
    assert.equal(entry.rawArgs.tool_password, undefined);

    // 原地更新递增 revision
    const updated = store.updateDraft(issued.capsuleId, { rawArgs: { path: 'demo.js', content: 'const y = 2;\n'.repeat(20) } });
    assert.equal(updated.revision, 2);

    // 旧 revision 被乐观锁拒绝
    await assert.rejects(
        () => store.consume(issued.capsuleId, { projectId: 'p1', ownerKey: 'sess:alpha', expectedRevision: 1, execute: async () => ({}) }),
        /版本已更新/,
    );

    // 未知态冻结后：禁止重放，但仍允许同身份只读 inspectDraft
    store.freezeDraft(issued.capsuleId, '模拟原生超时');
    await assert.rejects(
        () => store.consume(issued.capsuleId, { projectId: 'p1', ownerKey: 'sess:alpha', execute: async () => ({}) }),
        /已冻结/,
    );
    const inspected = store.inspectDraft(issued.capsuleId, { projectId: 'p1', ownerKey: 'sess:alpha' });
    assert.equal(inspected.frozen, true);
    assert.throws(
        () => store.inspectDraft(issued.capsuleId, { projectId: 'p1', ownerKey: 'sess:beta' }),
        /绑定于其他调用身份/,
    );
});

test('P1-A draftPatch 内存内核：行替换/target/首尾锚定/insert/delete 与重叠冲突整组零污染', () => {
    const rawArgs = {
        path: 'app.js',
        content: [
            'const a = 1;',
            'function calc(x) {',
            '    const tmp = x + 1;',
            '    return tmp;',
            '}',
            'const b = 2;',
        ].join('\n'),
    };

    // 1. 多步同快照组合：target 首尾锚定 + insert after end + delete
    const patched = draftPatch.applyDraftEdits('CreateFile', rawArgs, [
        { target: 'function calc(x) {\n...\n}', replace: 'function calc(x) {\n    return x * 2;\n}' },
        { op: 'delete', start: 1, end: 1, expect: 'const a = 1;' },
        { op: 'insert', after: 'end', content: 'module.exports = { calc };' },
    ]);
    assert.equal(patched.rawArgs.content, [
        'function calc(x) {',
        '    return x * 2;',
        '}',
        'const b = 2;',
        'module.exports = { calc };',
    ].join('\n'));
    // 纯函数不修改原对象
    assert.match(rawArgs.content, /const a = 1;/);

    // 2. 重叠冲突整组拒绝
    assert.throws(
        () => draftPatch.applyDraftEdits('CreateFile', rawArgs, [
            { start: 2, end: 4, content: 'x' },
            { start: 3, end: 5, content: 'y' },
        ]),
        /重叠或冲突区间/,
    );
});

test('P1-A/B E2E：CreateFile 语法错误自动附带局部源码 → draftEdits 局部修补一次落盘', async () => {
    const env = await createIsolatedForge();
    try {
        const badCode = [
            'function alpha(a, b) {',
            '    const x = a + b;',
            '    const y = x * 2;',
            '    const z = y + 3;',
            '    const obj = {',
            '        name: "demo",',
            '        value: z,',
            '    );', // 故意写错闭合括号
            '    return obj;',
            '}',
            'module.exports = { alpha };',
        ].join('\n');

        const res1 = await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            path: 'newModule.js',
            content: badCode,
            revertOnSyntaxError: true,
            reason: '新建模块',
            maid: '溟月',
        });
        const cid = res1.details?.draftCapsuleId;
        assert.ok(cid && cid.startsWith('cap_d_'), `应签发 Draft 胶囊，实际：${textOf(res1)}`);
        assert.equal(res1.details?.draftSourceMap?.mapped, true);
        assert.equal(res1.details?.draftSourceMap?.draftLine, 8);
        assert.match(textOf(res1), /Source Map/);
        assert.match(textOf(res1), /→\s*8 \|/);
        assert.equal(fs.existsSync(path.join(env.wsRoot, 'newModule.js')), false);

        // 下一轮仅传 draftEdits 修第 8 行，无需重发全文
        const res2 = await env.call({
            command: 'CreateFile',
            projectId: env.projectId,
            capsuleId: cid,
            draftRevision: 1,
            draftEdits: [{ start: 8, end: 8, expect: '    );', content: '    };' }],
            reason: '修复括号语法错误',
            maid: '溟月',
        });
        assert.equal(res2.details?.status, 'ok', textOf(res2));
        const disk = fs.readFileSync(path.join(env.wsRoot, 'newModule.js'), 'utf8');
        assert.match(disk, /value: z,\r?\n {4}\};/);
    } finally {
        await env.cleanup();
    }
});

test('P1-B E2E：EditCode 替换大文件中间函数报语法错 → Source Map 精准反算草稿行号 → draftEdits 修补落盘', async () => {
    const env = await createIsolatedForge();
    try {
        const prefixLines = Array.from({ length: 30 }, (_, i) => `const pad_${i + 1} = ${i + 1};`);
        const diskInit = [
            ...prefixLines,
            'function targetFn(n) {',
            '    return n + 1;',
            '}',
            'module.exports = { targetFn };',
        ].join('\n');
        fs.writeFileSync(path.join(env.wsRoot, 'big.js'), diskInit, 'utf8');

        // 替换 L31-33 为 10 行新函数，其中草稿第 6 行（候选文件第 36 行）有语法错误
        const badReplacement = [
            'function targetFn(n) {',
            '    const a = n + 10;',
            '    const b = a * 2;',
            '    const c = b - 5;',
            '    const cfg = {',
            '        val: c,',
            '    ];', // 草稿第 7 行 = 磁盘候选第 37 行
            '    return cfg.val;',
            '}',
        ].join('\n');

        const res1 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            path: 'big.js',
            target: 'function targetFn(n) {\n    return n + 1;\n}',
            replace: badReplacement,
            revertOnSyntaxError: true,
            reason: '重构 targetFn',
            maid: '溟月',
        });
        const cid = res1.details?.draftCapsuleId;
        assert.ok(cid, textOf(res1));
        assert.equal(res1.details?.draftSourceMap?.mapped, true);
        assert.equal(res1.details?.draftSourceMap?.slot, 1);
        assert.equal(res1.details?.draftSourceMap?.candidateLine, 37);
        assert.equal(res1.details?.draftSourceMap?.draftLine, 7);
        assert.match(textOf(res1), /big\.js:37.*@1:L7/);

        // 用 draftEdits 修草稿第 7 行（非候选 37 行！）并一次提交
        const res2 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cid,
            draftEdits: [{ start: 7, end: 7, expect: '    ];', content: '    };' }],
            reason: '修复 targetFn 语法错误',
            maid: '溟月',
        });
        assert.equal(res2.details?.status, 'ok', textOf(res2));
        const after = fs.readFileSync(path.join(env.wsRoot, 'big.js'), 'utf8');
        assert.match(after, /val: c,\r?\n {4}\};/);
    } finally {
        await env.cleanup();
    }
});

test('P1-B 降级验证：语法错误因未闭合大括号下移到草稿外部时诚实降级不乱指行号', async () => {
    const env = await createIsolatedForge();
    try {
        const diskInit = [
            'function first() { return 1; }',
            'function tailA() { return 2; }',
            'function tailB() { return 3; }',
            'module.exports = { first, tailA, tailB };',
        ].join('\n');
        fs.writeFileSync(path.join(env.wsRoot, 'unclosed.js'), diskInit, 'utf8');

        // 故意少一个闭合 }，让解析器在文件末尾报错（落在草稿区间外）
        const unclosed = [
            'function first() {',
            '    const a = 100;',
            '    const b = 200;',
            '    const c = a + b;',
            '    return c;',
        ].join('\n');

        const res1 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            path: 'unclosed.js',
            target: 'function first() { return 1; }',
            replace: unclosed,
            revertOnSyntaxError: true,
            reason: '修改 first',
            maid: '溟月',
        });
        const cid = res1.details?.draftCapsuleId;
        assert.ok(cid, textOf(res1));
        assert.equal(res1.details?.draftSourceMap?.mapped, false);
        assert.match(textOf(res1), /未能精确映射到草稿单行/);
        assert.match(textOf(res1), /ReadCode/);
    } finally {
        await env.cleanup();
    }
});

test('P1-A 正交组合：单次调用同时校准外层 target 锚点与内层 draftEdits 正文', async () => {
    const env = await createIsolatedForge();
    try {
        fs.writeFileSync(path.join(env.wsRoot, 'ortho.js'), 'async function renderMsg(msg) {\n    return msg.text;\n}\n', 'utf8');

        const longNew = [
            'async function renderMsg(msg) {',
            '    const prefix = "[OK]";',
            '    const body = String(msg.contnet || "");', // 故意拼错属性名
            '    const suffix = "!";',
            '    return prefix + body + suffix;',
            '}',
        ].join('\n');

        // 第一次外层 target 漏了 async，锚点未匹配
        const res1 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            path: 'ortho.js',
            target: 'function renderMsgWrong(msg) {\n    return msg.text;\n}',
            replace: longNew,
            reason: '更新 renderMsg',
            maid: '溟月',
        });
        const cid = res1.details?.draftCapsuleId;
        assert.ok(cid, textOf(res1));

        // 第二次同时修正外层 target + 内层 draftEdits 的 contnet -> content
        const res2 = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cid,
            target: 'async function renderMsg(msg) {\n    return msg.text;\n}',
            draftEdits: [{ target: 'msg.contnet', replace: 'msg.content' }],
            reason: '同时校准锚点与变量拼写',
            maid: '溟月',
        });
        assert.equal(res2.details?.status, 'ok', textOf(res2));
        const after = fs.readFileSync(path.join(env.wsRoot, 'ortho.js'), 'utf8');
        assert.match(after, /msg\.content/);
        assert.doesNotMatch(after, /contnet/);
    } finally {
        await env.cleanup();
    }
});

test('P1-A/B E2E：多文件 files 稳定 @slot 编号、ReadCode(capsuleId) 按需查阅与跨槽位同时修补', async () => {
    const env = await createIsolatedForge();
    try {
        fs.writeFileSync(path.join(env.wsRoot, 'm1.js'), 'function f1() { return 1; }\n', 'utf8');
        fs.writeFileSync(path.join(env.wsRoot, 'm2.js'), 'function f2() { return 2; }\n', 'utf8');

        const body1 = ['function f1() {', '    const a = 10;', '    const b = 20;', '    return a + b;', '}'].join('\n');
        const body2 = ['function f2() {', '    const x = 30;', '    const y = (40;', '    return x + y;', '}'].join('\n'); // 缺右括号

        // 故意缺 reason，先签发草稿（且 @2 内有语法错误）
        let cid = null;
        await assert.rejects(async () => {
            await env.call({
                command: 'EditCode',
                projectId: env.projectId,
                files: [
                    { path: 'm1.js', target: 'function f1() { return 1; }', replace: body1 },
                    { path: 'm2.js', target: 'function f2() { return 2; }', replace: body2 },
                ],
                maid: '溟月',
            });
        }, err => {
            cid = err.capsuleId;
            return /已自动暂存施工草稿胶囊/.test(err.message) && /@1/.test(err.message) && /@2/.test(err.message);
        });
        assert.ok(cid);

        // 1. ReadCode(capsuleId) 多槽位默认返回目录总览
        const idxView = await env.call({ command: 'ReadCode', projectId: env.projectId, capsuleId: cid, maid: '溟月' });
        assert.equal(idxView.details?.mode, 'draft_index');
        assert.match(textOf(idxView), /@1.*m1\.js/);
        assert.match(textOf(idxView), /@2.*m2\.js/);

        // 2. ReadCode(capsuleId, slot=2, lines="2-4") 精确切片
        const sliceView = await env.call({ command: 'ReadCode', projectId: env.projectId, capsuleId: cid, slot: 2, lines: '2-4', maid: '溟月' });
        assert.equal(sliceView.details?.mode, 'draft_slice');
        assert.match(textOf(sliceView), /3 \|\s+const y = \(40;/);

        // 3. ReadCode(capsuleId, find="const y") 跨槽位检索
        const findView = await env.call({ command: 'ReadCode', projectId: env.projectId, capsuleId: cid, find: 'const y', maid: '溟月' });
        assert.equal(findView.details?.mode, 'draft_find');
        assert.equal(findView.details?.totalHits, 1);

        // 4. 跨会话不可偷看草稿
        await assert.rejects(
            () => env.call({ command: 'ReadCode', projectId: env.projectId, capsuleId: cid, maid: '溟月' }, { sessionId: 'sess-other' }),
            /绑定于其他调用身份/,
        );

        // 5. 同时修补 @1 和 @2 并补 reason 一次原子提交
        const res = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cid,
            draftEdits: [
                { slot: 1, target: 'const b = 20;', replace: 'const b = 25;' },
                { slot: 2, target: 'const y = (40;', replace: 'const y = 40;' },
            ],
            reason: '同步修正两份草稿正文',
            maid: '溟月',
        });
        assert.equal(res.details?.status, 'ok', textOf(res));
        assert.match(fs.readFileSync(path.join(env.wsRoot, 'm1.js'), 'utf8'), /const b = 25;/);
        assert.match(fs.readFileSync(path.join(env.wsRoot, 'm2.js'), 'utf8'), /const y = 40;/);
    } finally {
        await env.cleanup();
    }
});

test('P1-C E2E：损坏的 files 原始 JSON 字符串自动入槽 @1 → draftEdits 补闭合括号后重解析落盘', async () => {
    const env = await createIsolatedForge();
    try {
        fs.writeFileSync(path.join(env.wsRoot, 'j1.js'), 'const v = 1;\n', 'utf8');
        const longReplacement = [
            'const v = 2;',
            'const extra1 = "alpha";',
            'const extra2 = "beta";',
            'const extra3 = "gamma";',
            'module.exports = { v, extra1, extra2, extra3 };',
        ].join('\n');

        const validJson = JSON.stringify([
            { path: 'j1.js', target: 'const v = 1;', replace: longReplacement },
        ], null, 2);
        // 故意砍掉末尾的 ]
        const brokenJson = validJson.replace(/\]\s*$/, '');

        let cid = null;
        await assert.rejects(async () => {
            await env.call({
                command: 'EditCode',
                projectId: env.projectId,
                files: brokenJson,
                reason: '更新 j1',
                maid: '溟月',
            });
        }, err => {
            cid = err.capsuleId;
            return /草稿原始 JSON 修补引导/.test(err.message) && /@1/.test(err.message);
        });
        assert.ok(cid);

        // 下一轮只需在末尾补上 ]，无需重发整段 JSON
        const res = await env.call({
            command: 'EditCode',
            projectId: env.projectId,
            capsuleId: cid,
            draftEdits: [{ op: 'insert', after: 'end', content: ']' }],
            reason: '补齐 files JSON 闭合括号',
            maid: '溟月',
        });
        assert.equal(res.details?.status, 'ok', textOf(res));
        const disk = fs.readFileSync(path.join(env.wsRoot, 'j1.js'), 'utf8');
        assert.match(disk, /const v = 2;/);
        assert.match(disk, /extra3 = "gamma"/);
    } finally {
        await env.cleanup();
    }
});
