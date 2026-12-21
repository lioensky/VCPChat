'use strict';
// 施工台工作计划：插件侧 getHome / updateHome / 列表摘要，以及 projectforge-plan.js 的阅读和按节修改。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { JSDOM } = require('jsdom');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const homes = require('../VCPDistributedServer/Plugin/ProjectForge/projectHomeStore');

test('施工台读写首页，沿用工程写队列，按节更新成功后才通知', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-gui-home-'));
    const dbPath = path.join(dir, 'pf.db');
    const topics = [{ topic_id: 'one' }, { topic_id: 'two' }];
    const project = { id: 'work', name: '对照', root: dir, created_by: '溟月', work_topics: topics };
    const changes = [];
    const changed = payload => changes.push(payload);
    t.after(async () => {
        forge.events.off('changed', changed);
        await forge._test.resetForTests();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    // 只替换原生服务进程的查询；服务调度、变更通知和临时目录里的文件读写都走正式代码。
    const runtime = forge.initialize({
        dbPath,
        serviceClientFactory: () => ({
            async request(method, args) {
                switch (method) {
                    case 'store.info': return { serviceSchemaVersion: 5 };
                    case 'store.getProject': return args.projectId === project.id ? project : null;
                    case 'store.listWorkTopics': return topics;
                    case 'store.listProjectSummaries': return { items: [project], total: 1 };
                    case 'store.listTodos': return [{ seq: 1, title: '画图', status: 'done' }, { seq: 2, title: '核对', status: 'doing', note: '明天' }];
                    default: throw new Error(method);
                }
            },
        }),
    });
    forge.events.on('changed', changed);
    const gui = forge.gui;
    assert.equal(await gui.getHome('work'), null);
    homes.writeHome(dbPath, 'work', { content: '原目标\n\n## 当前阶段\n- 绘图。明天核对。\n\n## 已否定\n复制' });
    homes.writeMain(dbPath, 'one', 'work');
    homes.writeMain(dbPath, 'two', 'other');
    const home = await gui.getHome('work');
    assert.equal(home.sections['目标'], '原目标');
    assert.deepEqual(home.mainTopicIds, ['one']);
    const [row] = await gui.listProjects({ includeHome: true });
    assert.deepEqual(row.home, { current: '绘图。', mainTopicIds: ['one'] });
    const [plain] = await gui.listProjects({});
    assert.equal(plain.home, undefined, '不要求摘要时不读首页');
    const update = gui.updateHome('work', '当前工作', '核对');
    assert.ok(runtime.lanes.has('work'), '和同工程的其他写操作排在同一队列');
    await update;
    assert.equal((await gui.getHome('work')).sections['当前工作'], '核对');
    assert.equal(homes.readHome(dbPath, 'work'), '原目标\n\n## 当前阶段\n核对\n\n## 已否定\n复制\n', '旧标题保留原样');
    await assert.rejects(gui.getHome('../work'), /不合法/);
    await assert.rejects(gui.updateHome('../work', '目标', '错'), /不合法/);
    await assert.rejects(gui.updateHome('unknown', '目标', '错'), /不存在/);
    await assert.rejects(gui.updateHome('work', '', '错'), /分节/);
    await assert.rejects(gui.updateHome('work', '目标', '  '), /不能为空/);
    await assert.rejects(gui.updateHome('work', '目标', '错\n## 暂缓\n错'), /二级标题/);
    assert.deepEqual(changes.map(e => [e.action, e.projectId, e.section]), [['gui:updateHome', 'work', '当前工作']]);
    await gui.updateHome('work', '目标', '新目标');
    assert.doesNotMatch(homes.readHome(dbPath, 'work'), /原目标/);
    assert.equal(homes.readMain(dbPath, 'two').projectId, 'other');
    // 对话请求带给后端的首页：只给话题的主工作，待办只带未完成的。
    assert.deepEqual(await forge.topicHome('one'), {
        projectId: 'work', name: '对照', content: homes.readHome(dbPath, 'work'),
        todos: [{ seq: 2, title: '核对', status: 'doing', note: '明天' }],
    });
    assert.equal(await forge.topicHome('two'), null, '主工作不在库里时不带');
    assert.equal(await forge.topicHome('default'), null);
    assert.equal(await forge.topicHome('none'), null);
});

test('对话请求读首页时不为此启动原生服务', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-topic-home-'));
    const dbPath = path.join(dir, 'pf.db');
    let started = 0;
    t.after(async () => {
        await forge._test.resetForTests();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    assert.equal(await forge.topicHome('one'), null, 'Forge 未初始化时不带');
    forge.initialize({ dbPath, serviceClientFactory: () => { started++; return { async request() { return {}; } }; } });
    homes.writeHome(dbPath, 'work', { content: '目标' });
    homes.writeMain(dbPath, 'one', 'work');
    assert.deepEqual(await forge.topicHome('one'), { projectId: 'work', name: '', content: homes.readHome(dbPath, 'work'), todos: [] });
    assert.equal(started, 0);
});

function mountPlan(t, { home, update }) {
    const dom = new JSDOM('<div class="tab-body"><div class="tab-pane active"><div id="pf-plan" hidden></div></div></div>', {
        url: 'https://localhost/', runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const win = dom.window;
    const reloads = [];
    win.eval(`
        var state = { currentId: 'first', detail: null };
        var $ = id => document.getElementById(id);
        var escapeHtml = value => String(value).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
        var call = async promise => { const r = await promise; if (!r.success) throw new Error(r.error); return r.data; };
    `);
    win.api = {
        projectForgeGetHome: async () => ({ success: true, data: home }),
        projectForgeUpdateHome: update,
    };
    win.selectProject = async (id, options) => reloads.push(['select', id, options]);
    win.loadProjects = async () => reloads.push(['list']);
    win.eval(fs.readFileSync(path.join(__dirname, '../ProjectForgemodules/projectforge-plan.js'), 'utf8'));
    return { win, reloads, plan: win.forgePlan, find: selector => win.document.querySelector(selector) };
}

test('工作计划：主要分节常显，可选分节有内容才显示；列表摘要标出主工作', async t => {
    const sections = { 目标: '绘图', 当前工作: '- 制作对照\n- 看 `src/a.js`', 暂缓: '建模' };
    const { win, plan, find } = mountPlan(t, { home: { sections, mainTopicIds: [] }, update: async () => ({}) });
    const detail = { project: { id: 'first', name: '测试' }, home: await plan.read('first') };
    win.state.detail = detail;
    plan.render(detail);
    const visible = [...win.document.querySelectorAll('.pf-plan-row')].filter(row => !row.hidden);
    assert.deepEqual(visible.map(row => row.querySelector('h3').textContent),
        ['工作目标', '当前工作', '已定要求', '尚未处理', '待用户回应', '暂缓']);
    assert.equal(find('[data-key="当前工作"] code').textContent, 'src/a.js', '行内代码按文字显示');
    assert.equal(find('[data-key="已定要求"] .pf-plan-content').textContent, '暂无记录');
    assert.equal(plan.summary({ created_by: '溟月', home: { current: '制作对照', mainTopicIds: ['one'] } })
        .replace(/<[^>]+>/g, ''), '主工作 溟月 · 制作对照');
    assert.equal(plan.summary({ name: '无首页' }), '');
});

test('工作计划：修改中刷新保留输入；保存失败保留草稿；成功后刷新工程和列表', async t => {
    const sections = { 目标: '绘图', 当前工作: '制作对照' };
    const saved = [];
    const { win, plan, find, reloads } = mountPlan(t, {
        home: { sections, mainTopicIds: [] },
        update: async (id, key, value) => {
            if (!value) return { success: false, error: '内容不能为空' };
            saved.push([id, key, value]);
            return { success: true, data: { sections: { ...sections, [key]: value } } };
        },
    });
    const detail = { project: { id: 'first', name: '测试' }, home: { sections, mainTopicIds: [] } };
    win.state.detail = detail;
    plan.render(detail);
    find('.pf-plan-mode').click();
    assert.equal(find('#pf-plan').dataset.manage, 'true');
    const row = find('[data-key="当前工作"]');
    const click = text => [...row.querySelectorAll('button')].find(el => el.textContent === text).click();
    click('修改');
    const input = row.querySelector('textarea');
    input.value = '草稿';
    plan.render({ ...detail });
    assert.equal(row.querySelector('textarea'), input, '自动刷新不替换正在编辑的输入框');
    assert.equal(input.value, '草稿');
    input.value = '';
    click('保存');
    await new Promise(resolve => setImmediate(resolve));
    assert.match(row.textContent, /内容不能为空/);
    assert.equal(input.readOnly, false);
    input.value = '核对文字';
    click('保存');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(saved, [['first', '当前工作', '核对文字']]);
    assert.match(row.textContent, /核对文字[\s\S]*已保存/);
    assert.deepEqual(reloads.map(r => r[0]), ['select', 'list']);
    click('修改');
    click('取消');
    assert.equal(row.querySelector('textarea'), null);
    plan.render({ project: { id: 'second', name: '其他' }, home: null });
    assert.equal(find('#pf-plan').hidden, true, '没有首页的工程不显示计划');
});
