'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const tick = () => new Promise(resolve => setImmediate(resolve));
const row = (entryId, scope, more = {}) => ({
    entryId, core: true, scope, state: 'queued', committed: false, deferred: true,
    topic: { ownerType: scope.itemType, ownerId: scope.itemId, topicId: scope.topicId },
    message: { name: '用户', content: entryId }, ...more,
});

test('排队行只来自聊天核心：按话题显示，正文不当作 HTML，撤回发给核心', async t => {
    const { createTopicAdmissionQueueView } = await import('../modules/renderer/topicAdmissionQueueView.js');
    const dom = new JSDOM('<main><textarea></textarea></main>');
    t.after(() => dom.window.close());
    const doc = dom.window.document;
    const a = { itemType: 'agent', itemId: 'x', topicId: 'topic_1' };
    const g = { itemType: 'group', itemId: 'x', topicId: 'topic_1' };
    let scope = a;
    const calls = [];
    const view = createTopicAdmissionQueueView({
        parent: doc.querySelector('main'), before: doc.querySelector('textarea'), getScope: () => scope,
        api: { chatCoreCommand: async (...args) => { calls.push(args); return { success: true }; } },
    });
    const root = doc.querySelector('.topic-admission-queue');
    assert.equal(root.hidden, true);
    view.setCore(a, [row('one', a, { message: { name: 'Kerr', content: '<script>bad()</script>' } })]);
    // 同名的单聊与群聊话题各有各的排队
    view.setCore(g, [row('two', g, { message: { name: 'Nova', content: 'group' } })]);
    assert.equal(root.querySelectorAll('.topic-admission-row').length, 1);
    assert.equal(root.querySelector('script'), null);
    assert.ok(root.textContent.includes('<script>bad()</script>'));
    root.querySelector('[aria-label="撤回暂挂消息"]').click();
    await tick();
    assert.deepEqual(calls, [['withdraw', { topic: { ownerType: 'agent', ownerId: 'x', topicId: 'topic_1' }, id: 'one' }]]);
    scope = g;
    view.selectionChanged();
    assert.equal(root.querySelectorAll('.topic-admission-row').length, 1);
    assert.ok(root.textContent.includes('Nova'));
    root.querySelector('[aria-label="撤回暂挂消息"]').click();
    await tick();
    assert.deepEqual(calls[1], ['withdraw', { topic: { ownerType: 'group', ownerId: 'x', topicId: 'topic_1' }, id: 'two' }]);
    view.setCore(g, []);
    assert.equal(root.hidden, true);
    view.dispose();
    assert.equal(doc.querySelector('.topic-admission-queue'), null);
});

test('核心拒绝撤回时提示原因，排队行留着', async t => {
    const { createTopicAdmissionQueueView } = await import('../modules/renderer/topicAdmissionQueueView.js');
    const dom = new JSDOM('<main></main>');
    t.after(() => dom.window.close());
    const scope = { itemType: 'group', itemId: 'g', topicId: 't' };
    const warnings = [];
    let finish;
    const view = createTopicAdmissionQueueView({
        parent: dom.window.document.querySelector('main'), getScope: () => scope,
        notify: (...args) => warnings.push(args),
        api: { chatCoreCommand: () => new Promise(resolve => { finish = resolve; }) },
    });
    t.after(() => view.dispose());
    view.setCore(scope, [row('pending', scope)]);
    const root = dom.window.document.querySelector('.topic-admission-queue');
    root.querySelector('[aria-label="撤回暂挂消息"]').click();
    assert.equal(root.hidden, true, '同一次点击内先撤掉这一行');
    finish({ success: false, code: 'CONFLICT', error: '这条消息已经入场' });
    await tick();
    assert.equal(root.querySelectorAll('.topic-admission-row').length, 1);
    assert.deepEqual(warnings, [['这条消息已经入场', 'warning']]);
    assert.equal(root.querySelector('[aria-label="撤回暂挂消息"]').disabled, false);
});

test('停着的排队有“继续”；停着的一轮群聊可以继续，也可以结束这一轮', async t => {
    const { createTopicAdmissionQueueView } = await import('../modules/renderer/topicAdmissionQueueView.js');
    const dom = new JSDOM('<main></main>');
    t.after(() => dom.window.close());
    const scope = { itemType: 'group', itemId: 'g', topicId: 't' };
    const topic = { ownerType: 'group', ownerId: 'g', topicId: 't' };
    const calls = [];
    const view = createTopicAdmissionQueueView({
        parent: dom.window.document.querySelector('main'), getScope: () => scope,
        api: { chatCoreCommand: async (...args) => { calls.push(args); return { success: true }; } },
    });
    t.after(() => view.dispose());
    const root = dom.window.document.querySelector('.topic-admission-queue');
    view.setCore(scope, [row('q1', scope, { state: 'failed', error: '请求失败' })]);
    assert.match(root.textContent, /已暂停/);
    const buttons = () => [...root.querySelectorAll('button')];
    assert.deepEqual(buttons().map(button => button.textContent), ['继续', '×']);
    buttons()[0].click();
    await tick();
    view.setCore(scope, [row('paused:r1', scope, { round: true, roundId: 'r1', state: 'failed', error: '成员的请求没有组装成' })]);
    buttons()[0].click();
    await tick();
    root.querySelector('[aria-label="结束这一轮发言"]').click();
    await tick();
    // 结束的是这一行说的那一轮
    assert.deepEqual(calls, [['resume', { topic }], ['resume', { topic }], ['stop', { topic, round: 'r1' }]]);
});

test('系统接续项不显示为“用户”，失败原因直接可见且撤回文案区分续写任务', async t => {
    const { createTopicAdmissionQueueView } = await import('../modules/renderer/topicAdmissionQueueView.js');
    const dom = new JSDOM('<main></main>');
    t.after(() => dom.window.close());
    const scope = { itemType: 'agent', itemId: 'a', topicId: 't' };
    const view = createTopicAdmissionQueueView({
        parent: dom.window.document.querySelector('main'), getScope: () => scope,
        api: { chatCoreCommand: async () => ({ success: true }) },
    });
    t.after(() => view.dispose());
    const root = dom.window.document.querySelector('.topic-admission-queue');
    view.setCore(scope, [row('cont-1', scope, {
        continuation: true,
        state: 'failed',
        error: '自动压缩失败：上游 503',
        message: { content: '继续未完成的任务' },
    })]);
    assert.ok(root.textContent.includes('系统接续：继续未完成的任务'));
    assert.ok(!root.textContent.includes('用户：继续未完成的任务'));
    assert.ok(root.textContent.includes('已暂停：自动压缩失败：上游 503'));
    assert.equal(root.querySelector('[aria-label="取消续写任务"]') !== null, true);
});
