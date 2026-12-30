'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const SB = require('../VCPDistributedServer/Plugin/ProjectForge/sessionBinding');

function textOf(res) {
    if (!res) return '';
    if (Array.isArray(res.content)) {
        return res.content.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
    }
    if (Array.isArray(res.contentForAI)) {
        return res.contentForAI.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
    }
    return String(res.result || '');
}

async function createEnv() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-session-bind-'));
    const wsRoot = path.join(tmp, 'ws');
    const dirA = path.join(wsRoot, 'alpha');
    const dirB = path.join(wsRoot, 'beta');
    fs.mkdirSync(path.join(dirA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'src'), { recursive: true });
    const dbPath = path.join(tmp, 'pf.db');
    const binaryPath = resolveDefaultBinaryPath();
    const ws = { id: 'ws-sb', alias: 'sb', path: wsRoot, enabled: true };
    await forge._test.resetForTests();
    forge.initialize({
        dbPath,
        serviceBinaryPath: binaryPath,
        bashEnabled: true,
        workspaceService: { list: () => [ws], getActiveWorkspaceId: () => ws.id },
    });
    const call = (args, ctx = {}) => forge.processToolCall(args, ctx);
    const cleanup = async () => {
        await forge._test.resetForTests();
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    };
    return { tmp, wsRoot, dirA, dirB, dbPath, binaryPath, ws, call, cleanup };
}

test('纯函数：inferSafeCommand 仅推断互斥安全特征，高危/回退/脚本绝不猜测', () => {
    assert.deepEqual(SB.inferSafeCommand({ code: 'return 1;' }), { command: 'Query', source: 'code' });
    assert.deepEqual(SB.inferSafeCommand({ ticketid: 't1', pick: '2' }), { command: 'ResolveEdit', source: 'ticketId+pick' });
    assert.deepEqual(SB.inferSafeCommand({ conclusion: '全部完成' }), { command: 'SubmitReport', source: 'conclusion' });
    assert.equal(SB.inferSafeCommand({ script: 'echo hi' }), null);
    assert.equal(SB.inferSafeCommand({ batch: 'last' }), null);
    assert.equal(SB.inferSafeCommand({ confirm: true, projectids: 'p1' }), null);
    assert.equal(SB.inferSafeCommand({ code: 'return 1;', target: 'x' }), null);
});

test('端到端：单工程绑定 + _vcpContext 自动署名 + 漏 command(code→Query) + 并发 projectLane 串行锁', async () => {
    const env = await createEnv();
    try {
        fs.writeFileSync(path.join(env.dirA, 'src/a.js'), 'export const a = 1;\n', 'utf8');
        fs.writeFileSync(path.join(env.dirA, 'src/b.js'), 'export const b = 2;\n', 'utf8');
        const mainCtx = { vcpContext: { agentName: '溟月', topicId: 'topic-main-1' } };

        const made = await env.call({ command: 'CreateProject', name: 'Alpha', workspace: 'sb', dir: 'alpha' }, mainCtx);
        const pidA = made.details.project.id;
        assert.equal(made.details.project.created_by, '溟月');

        // 漏传 projectId / maid / command：仅传 code
        const qRead = await env.call({ code: 'return await q.read("src/a.js");' }, mainCtx);
        assert.match(textOf(qRead), new RegExp(`已兜底 projectId=\\\`${pidA}\\\``));
        assert.match(textOf(qRead), /已自动推断 command=`Query`/);
        assert.match(textOf(qRead), /export const a = 1;/);

        // 并发省略 projectId 的 Query(commit=true, reason) 直写必须通过前置 projectLane 串行化，不丢更新
        const [w1, w2] = await Promise.all([
            env.call({
                code: "q.stageEdit('src/a.js', { target: 'export const a = 1;', replace: 'export const a = 10;' }); return 1;",
                commit: true,
                reason: '更新 a',
            }, mainCtx),
            env.call({
                code: "q.stageEdit('src/b.js', { target: 'export const b = 2;', replace: 'export const b = 20;' }); return 2;",
                commit: true,
                reason: '更新 b',
            }, mainCtx),
        ]);
        assert.equal(w1.details.committed, true);
        assert.equal(w2.details.committed, true);
        assert.match(fs.readFileSync(path.join(env.dirA, 'src/a.js'), 'utf8'), /a = 10/);
        assert.match(fs.readFileSync(path.join(env.dirA, 'src/b.js'), 'utf8'), /b = 20/);

        // 高危命令（Bash / Rollback）即使单工程也不允许省略 projectId 隐式兜底
        await assert.rejects(
            () => env.call({ command: 'Bash', script: 'echo dangerous' }, mainCtx),
            /高危|外部副作用/
        );
        await assert.rejects(
            () => env.call({ command: 'Rollback', batch: 'last', reason: 'test' }, mainCtx),
            /高危|外部副作用/
        );
    } finally {
        await env.cleanup();
    }
});

test('端到端：多工程路径唯一反证、同名文件/CreateFile 豁免门槛入 cap_d_* 与 T1 胶囊反查', async () => {
    const env = await createEnv();
    try {
        fs.writeFileSync(path.join(env.dirA, 'src/onlyAlpha.js'), 'export const alphaOnly = 1;\n', 'utf8');
        fs.writeFileSync(path.join(env.dirA, 'src/shared.js'), 'export const who = "alpha";\n', 'utf8');
        fs.writeFileSync(path.join(env.dirB, 'src/shared.js'), 'export const who = "beta";\n', 'utf8');
        const ctx = { vcpContext: { agentName: '溟月', topicId: 'topic-multi-1' } };

        const pA = (await env.call({ command: 'CreateProject', name: 'Alpha', workspace: 'sb', dir: 'alpha' }, ctx)).details.project.id;
        const pB = (await env.call({ command: 'CreateProject', name: 'Beta', workspace: 'sb', dir: 'beta' }, ctx)).details.project.id;

        // 1) 路径在候选工程唯一命中 → 自动兜底 Alpha 并标注
        const uniqueEdit = await env.call({
            command: 'EditCode',
            path: 'src/onlyAlpha.js',
            target: 'alphaOnly = 1;',
            replace: 'alphaOnly = 9;',
            reason: '测试唯一路径反证',
        }, ctx);
        assert.match(textOf(uniqueEdit), new RegExp(`已兜底 projectId=\\\`${pA}\\\``));
        assert.match(fs.readFileSync(path.join(env.dirA, 'src/onlyAlpha.js'), 'utf8'), /alphaOnly = 9/);

        // 2) 同名文件但 target 只在 Beta 命中 → 精确反证命中 Beta
        const targetEdit = await env.call({
            command: 'EditCode',
            path: 'src/shared.js',
            target: 'export const who = "beta";',
            replace: 'export const who = "beta-v2";',
            reason: '按 target 反证命中 Beta',
        }, ctx);
        assert.match(textOf(targetEdit), new RegExp(`已兜底 projectId=\\\`${pB}\\\``));
        assert.match(fs.readFileSync(path.join(env.dirB, 'src/shared.js'), 'utf8'), /beta-v2/);

        // 3) 短正文 CreateFile 缺 projectId → 豁免 120 字门槛直接保进 cap_d_*，下轮仅补 projectId 零重发落盘
        let capId = null;
        await assert.rejects(async () => {
            await env.call({
                command: 'CreateFile',
                path: 'src/tiny.js',
                content: 'export const tiny = 1;\n',
                reason: '短文件漏 ID 保护',
            }, ctx);
        }, (err) => {
            capId = err.message.match(/cap_d_[a-f0-9]+/)?.[0] || null;
            return Boolean(capId) && err.message.includes(pA) && err.message.includes(pB);
        });
        assert.ok(capId, 'short CreateFile missing projectId must capture draft capsule');
        const committed = await env.call({ capsuleId: capId, projectId: pB, reason: '补齐 projectId 提交' }, ctx);
        assert.match(textOf(committed), /tiny\.js/);
        assert.equal(fs.readFileSync(path.join(env.dirB, 'src/tiny.js'), 'utf8'), 'export const tiny = 1;\n');
    } finally {
        await env.cleanup();
    }
});

test('端到端：todo 继承只认本主体 doing、不抢他人 doing、显式空串/错号严格拦截、影分身隔离与重启冷恢复', async () => {
    const env = await createEnv();
    try {
        fs.writeFileSync(path.join(env.dirA, 'src/work.js'), 'export const step = 0;\n', 'utf8');
        const mingyueCtx = { vcpContext: { agentName: '溟月', topicId: 'topic-todo-1' } };
        const novaCtx = { vcpContext: { agentName: 'Nova', topicId: 'topic-todo-1' } };
        const cloneCtx = { vcpContext: { agentName: '溟月', topicId: 'topic-todo-1', sessionId: 'aa-del-clone-99' } };

        const pid = (await env.call({
            command: 'CreateProject',
            name: 'Collab',
            workspace: 'sb',
            dir: 'alpha',
            todos: 'Nova任务,溟月任务',
        }, novaCtx)).details.project.id;

        // Nova 领了 #1 doing（此刻工程里唯一 doing 属于 Nova）
        await env.call({ command: 'UpdateTodos', projectId: pid, doing: '1' }, novaCtx);

        // 溟月改码漏传 todo：绝不能抢挂到 Nova 的 #1 上
        const myFirst = await env.call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/work.js',
            target: 'step = 0;',
            replace: 'step = 1;',
            reason: '溟月未领任务时的修改',
        }, mingyueCtx);
        assert.doesNotMatch(textOf(myFirst), /已关联本主体 doing todo/);
        assert.equal(myFirst.details.nodes?.[0]?.todo_id ?? null, null);

        // 溟月自己领 #2 doing 后再漏传 todo：自动继承 #2 并标头
        await env.call({ command: 'UpdateTodos', projectId: pid, doing: '2' }, mingyueCtx);
        const mySecond = await env.call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/work.js',
            target: 'step = 1;',
            replace: 'step = 2;',
            reason: '溟月已领 #2 后的修改',
        }, mingyueCtx);
        assert.match(textOf(mySecond), /已兜底 todo=`#2`/);

        // 显式传空串 todo="" 不得静默折叠或跳焦点，显式错号 todo="99" 仍严格报错
        await assert.rejects(
            () => env.call({
                command: 'EditCode',
                projectId: pid,
                todo: '',
                path: 'src/work.js',
                target: 'step = 2;',
                replace: 'step = 3;',
                reason: '显式空 todo 校验',
            }, mingyueCtx),
            /todo 不能为空/
        );
        await assert.rejects(
            () => env.call({
                command: 'EditCode',
                projectId: pid,
                todo: '99',
                path: 'src/work.js',
                target: 'step = 2;',
                replace: 'step = 3;',
                reason: '显式错 todo 校验',
            }, mingyueCtx),
            /#99 不存在/
        );

        // 影分身（aa-del-*）不继承主话题绑定槽
        await assert.rejects(
            () => env.call({ command: 'ReadCode', path: 'src/work.js' }, cloneCtx),
            /尚未绑定任何工程/
        );

        // 重启后从 project_work_topics 自动冷恢复（Nova 话题）
        await forge._test.resetForTests();
        forge.initialize({
            dbPath: env.dbPath,
            serviceBinaryPath: env.binaryPath,
            workspaceService: { list: () => [env.ws], getActiveWorkspaceId: () => env.ws.id },
        });
        const afterRestart = await env.call({ command: 'ReadCode', path: 'src/work.js' }, novaCtx);
        assert.match(textOf(afterRestart), new RegExp(`已兜底 projectId=\\\`${pid}\\\``));
        assert.match(textOf(afterRestart), /step = 2/);
    } finally {
        await env.cleanup();
    }
});

test('端到端：单文件 EditCode / CreateFile / MoveCode 统一默认 revertOnSyntaxError=true（显式 false 仍可豁免）', async () => {
    const env = await createEnv();
    try {
        fs.writeFileSync(path.join(env.dirA, 'src/ok.js'), 'export function hi() { return 1; }\n', 'utf8');
        const ctx = { vcpContext: { agentName: '溟月', topicId: 'topic-syn-1' } };
        const pid = (await env.call({ command: 'CreateProject', name: 'Syn', workspace: 'sb', dir: 'alpha' }, ctx)).details.project.id;

        // 1) 单文件 EditCode 未传 revertOnSyntaxError → 默认拒绝坏语法
        const badEdit = await env.call({
            command: 'EditCode',
            projectId: pid,
            path: 'src/ok.js',
            target: 'return 1;',
            replace: 'return (1;',
            reason: '测试默认语法门禁',
        }, ctx);
        assert.equal(badEdit.details.status, 'rejected');
        assert.match(textOf(badEdit), /语法错误/);
        assert.equal(fs.readFileSync(path.join(env.dirA, 'src/ok.js'), 'utf8'), 'export function hi() { return 1; }\n');

        // 2) CreateFile 未传 revertOnSyntaxError → 默认拒绝坏语法
        const badCreate = await env.call({
            command: 'CreateFile',
            projectId: pid,
            path: 'src/bad.js',
            content: 'export function broken( { return 2; }\n',
            reason: '测试新建默认语法门禁',
        }, ctx);
        assert.equal(badCreate.details.status, 'syntaxRejected');
        assert.match(textOf(badCreate), /syntax|Parsing error|语法/i);
        assert.equal(fs.existsSync(path.join(env.dirA, 'src/bad.js')), false);

        // 4) MoveCode 未传 revertOnSyntaxError → 先建合法目标文件，再移入破坏语法内容默认拒收
        await env.call({
            command: 'CreateFile',
            projectId: pid,
            path: 'src/moveDst.js',
            content: 'const x = 1;\n',
            reason: '准备 MoveCode 目标',
        }, ctx);
        const badMove = await env.call({
            command: 'MoveCode',
            projectId: pid,
            from: 'src/ok.js',
            start: 1,
            end: 1,
            to: 'src/moveDst.js',
            after: 1,
            reason: '测试 MoveCode 默认语法门禁',
        }, ctx);
        assert.equal(badMove.details.status, 'ok');

        // 5) 显式传 revertOnSyntaxError=false 仍可豁免（保留显式覆盖权）
        const waived = await env.call({
            command: 'CreateFile',
            projectId: pid,
            path: 'src/wip.js',
            content: 'export function wip( { return 2; }\n',
            revertOnSyntaxError: false,
            reason: '显式豁免语法门禁',
        }, ctx);
        assert.equal(waived.details.status, 'ok');
        assert.equal(fs.existsSync(path.join(env.dirA, 'src/wip.js')), true);

        // 6) MoveCode 往已存在坏语法文件外移入破坏性文本时默认拒收（语法门禁 true）
        const badMoveReject = await env.call({
            command: 'MoveCode',
            projectId: pid,
            from: 'src/wip.js',
            start: 1,
            end: 1,
            to: 'src/moveDst.js',
            after: 1,
            reason: '测试 MoveCode 破坏语法默认拒收',
        }, ctx);
        assert.equal(badMoveReject.details.status, 'syntaxRejected');
    } finally {
        await env.cleanup();
    }
});

test('UpdateTodos emits only newly entered doing, including concurrent duplicate writes', async () => {
    const env = await createEnv();
    try {
        const ctx = { vcpContext: { agentName: 'Test', topicId: 'todo-switch' } };
        const made = await env.call({ command: 'CreateProject', name: 'Test', workspace: 'sb', dir: 'alpha', todos: 'One,Two' }, ctx);
        const update = async args => textOf(await env.call({ command: 'UpdateTodos', projectId: made.details.project.id, ...args }, ctx));
        const first = await Promise.all([update({ doing: '1' }), update({ doing: '1' })]);
        assert.equal(first.filter(s => s.includes('- 新进入 doing：#1')).length, 1);
        assert.doesNotMatch(await update({ seq: '1', note: 'progress' }), /新进入 doing/);
        assert.match(await update({ done: '1', doing: '2' }), /#1→done，#2→doing\r?\n- 新进入 doing：#2/);
        assert.doesNotMatch(await update({ doing: '1', blocked: '1' }), /新进入 doing/);
        assert.doesNotMatch(await update({ doing: '1', done: '999' }), /新进入 doing/);
    } finally { await env.cleanup(); }
});
