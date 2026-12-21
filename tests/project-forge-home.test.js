'use strict';
// ProjectForge 工程首页：projectHomeStore.js 的分节读写，以及 CreateProject(home)、UpdateHome、GetProject、话题主工作。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const homeStore = require('../VCPDistributedServer/Plugin/ProjectForge/projectHomeStore');

function textOf(res) {
    if (!res) return '';
    if (Array.isArray(res.content)) return res.content.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
    return String(res.result || '');
}

async function createEnv(config = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-home-'));
    const wsRoot = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(wsRoot, 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, 'beta'), { recursive: true });
    const dbPath = path.join(tmp, 'pf.db');
    const ws = { id: 'ws-home', alias: 'hm', path: wsRoot, enabled: true };
    await forge._test.resetForTests();
    forge.initialize({
        dbPath,
        config,
        serviceBinaryPath: resolveDefaultBinaryPath(),
        workspaceService: { list: () => [ws], getActiveWorkspaceId: () => ws.id },
    });
    const call = (args, ctx = {}) => forge.processToolCall(args, ctx);
    const cleanup = async () => {
        await forge._test.resetForTests();
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    };
    return { tmp, dbPath, call, cleanup };
}

const ctx = { vcpContext: { agentName: '溟月', topicId: 'topic_home' } };
const mainOf = (env, topicId = 'topic_home') => homeStore.readMain(env.dbPath, topicId)?.projectId || null;

test('纯函数：按节替换只动那一节，其他节原样保留；整页替换；空内容和非法 ID 拒绝', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-home-unit-'));
    const db = path.join(dir, 'pf.db');
    try {
        homeStore.writeHome(db, 'p1', { content: '# 改版\n\n## 目标\n统一视觉\n\n## 已否定\n- 毛玻璃' });
        homeStore.writeHome(db, 'p1', { section: '尚未处理', content: '- 暗色版对照' });
        homeStore.writeHome(db, 'p1', { section: '目标', content: '## 目标\n统一视觉和字体' });
        const doc = homeStore.readHome(db, 'p1');
        assert.match(doc, /^# 改版/);
        assert.match(doc, /## 目标\n统一视觉和字体/);
        assert.match(doc, /## 已否定\n- 毛玻璃/);
        assert.match(doc, /## 尚未处理\n- 暗色版对照/);
        assert.equal(doc.match(/## 目标/g).length, 1);
        homeStore.writeHome(db, 'p1', { content: '## 目标\n重来' });
        assert.equal(homeStore.readHome(db, 'p1'), '## 目标\n重来\n');
        assert.throws(() => homeStore.writeHome(db, 'p1', { content: '  ' }), /不能为空/);
        assert.throws(() => homeStore.writeHome(db, '../x', { content: 'a' }), /不合法/);
        assert.equal(homeStore.readHome(db, 'none'), '');
        assert.equal(homeStore.planOf('## 当前阶段\n研究')['当前工作'], '研究', '旧标题按新栏位读出');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('CreateProject 带 home 直接写首页；UpdateHome 改一节；GetProject 把首页放在最前；首页不写进工程目录', async () => {
    const env = await createEnv();
    try {
        const made = await env.call({ command: 'CreateProject', name: '长期工程', workspace: 'hm', dir: 'alpha',
            home: '## 目标\n全局重设计\n\n## 路线\n1. 研究 2. 准则 3. 实施' }, ctx);
        const id = made.details.project.id;
        assert.match(textOf(made), /已写首页[\s\S]*这是本话题的主工作/);
        const updated = await env.call({ command: 'UpdateHome', projectId: id, section: '暂缓', content: '- 三维预览（用户定）' }, ctx);
        assert.match(textOf(updated), /更新「暂缓」一节/);
        const shown = textOf(await env.call({ command: 'GetProject', projectId: id }, ctx));
        assert.match(shown, /### 首页[\s\S]*全局重设计[\s\S]*三维预览[\s\S]*### 参与者/);
        assert.ok(fs.existsSync(path.join(env.tmp, 'homes', `${id}.md`)));
        assert.deepEqual(fs.readdirSync(path.join(env.tmp, 'ws', 'alpha')), [], '工程目录里不多出文件');
        await assert.rejects(env.call({ command: 'UpdateHome', projectId: id }, ctx), /需要 content/);
    } finally {
        await env.cleanup();
    }
});

test('回执提示：开关关时不出现；开时按本话题有没有主工作给不同提示', async () => {
    const off = await createEnv();
    try {
        const made = await off.call({ command: 'CreateProject', name: 'A', workspace: 'hm', dir: 'alpha' }, ctx);
        assert.doesNotMatch(textOf(made), /首页/);
    } finally {
        await off.cleanup();
    }
    const env = await createEnv({ PROJECTFORGE_HOME_HINT: 'true' });
    try {
        const first = await env.call({ command: 'CreateProject', name: 'A', workspace: 'hm', dir: 'alpha' }, ctx);
        assert.match(textOf(first), /本话题还没有工作计划/);
        const id = first.details.project.id;
        await env.call({ command: 'UpdateHome', projectId: id, content: '## 目标\n长期' }, ctx);
        const second = await env.call({ command: 'CreateProject', name: 'B', workspace: 'hm', dir: 'beta' }, ctx);
        assert.match(textOf(second), new RegExp(`本话题的主工作是 \`${id}\``));
        const other = await env.call({ command: 'CreateProject', name: 'C', workspace: 'hm', dir: 'beta' },
            { vcpContext: { agentName: '溟月', topicId: 'topic_other' } });
        assert.match(textOf(other), /本话题还没有工作计划/);
    } finally {
        await env.cleanup();
    }
});

test('主工作：第一份写首页的工程成为主工作；后写首页的不抢，main=true 才改指；只看工程不换；清除工程删首页', async () => {
    const env = await createEnv();
    try {
        const a = (await env.call({ command: 'CreateProject', name: '整体重设计', workspace: 'hm', dir: 'alpha',
            home: '## 目标\n整体重设计' }, ctx)).details.project.id;
        const b = (await env.call({ command: 'CreateProject', name: '图标样稿', workspace: 'hm', dir: 'beta' }, ctx)).details.project.id;
        const later = await env.call({ command: 'UpdateHome', projectId: b, content: '## 目标\n样稿' }, ctx);
        assert.match(textOf(later), new RegExp(`主工作仍是 \`${a}\``));
        assert.equal(later.details.main, 'other');
        await env.call({ command: 'GetProject', projectId: b }, ctx);
        assert.equal(mainOf(env), a, '只看别的工程不换主工作');
        const switched = await env.call({ command: 'UpdateHome', projectId: b, section: '目标', content: '样稿', main: 'true' }, ctx);
        assert.equal(switched.details.main, 'switched');
        assert.equal(mainOf(env), b);
        await env.call({ command: 'DeleteProjects', projectIds: b }, ctx);
        const back = await env.call({ command: 'UpdateHome', projectId: a, section: '当前工作', content: '继续' }, ctx);
        assert.equal(back.details.main, 'main', '原主工作删了，写首页的工程重新成为主工作');
        const purged = await env.call({ command: 'PurgeProjects', projectIds: b, confirm: 'true' }, ctx);
        assert.match(textOf(purged), /1 份首页/);
        assert.equal(homeStore.readHome(env.dbPath, b), '');
    } finally {
        await env.cleanup();
    }
});

test('没有可信话题时只写首页，不记主工作', async () => {
    const env = await createEnv();
    try {
        const made = await env.call({ command: 'CreateProject', name: 'A', workspace: 'hm', dir: 'alpha', maid: '溟月',
            home: '## 目标\n独立' });
        assert.equal(made.details.project.id.length > 0, true);
        assert.doesNotMatch(textOf(made), /主工作/);
        assert.equal(fs.existsSync(path.join(env.tmp, 'homes', '_main')), false);
    } finally {
        await env.cleanup();
    }
});

test('PROJECTFORGE_HOME_HINT 在 configSchema 里声明（分布式插件管理器只传声明过的配置项）', () => {
    const manifest = require('../VCPDistributedServer/Plugin/ProjectForge/plugin-manifest.json');
    assert.equal(manifest.configSchema.PROJECTFORGE_HOME_HINT.type, 'boolean');
    assert.ok(manifest.capabilities.invocationCommands.some(c => c.command === 'UpdateHome'));
});
