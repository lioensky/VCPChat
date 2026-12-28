// 侧栏辅助对话走聊天核心：发送、排队、停止、重新回复都是提交意图；回复、保存由核心完成，画面跟着视图走。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, settle, TOPIC } from './helpers/side-chat-core-fixture.mjs';

const user = (id, content) => ({ id, role: 'user', name: '用户', content, timestamp: 1, attachments: [] });
const answer = (id, content) => ({ id, role: 'assistant', content, finishReason: 'completed' });
const texts = f => [...f.doc.querySelectorAll('.side-chat-messages-container .message-item')].map(node => node.textContent);

test('未确认的侧栏草稿原样重发沿用回执，清空再写同一句则重新提交', async t => {
    const values = new Map();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k),
    } });
    t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : delete globalThis.localStorage);
    const receipt = { key: 'side', fingerprint: 'a' };
    const f = await fixture(t, { onCommand: () => ({ success: false, code: 'SUBMIT_UNCONFIRMED', receipt }) });
    await f.frame({ reset: true });
    await f.submit('原文');
    await f.submit('原文');
    assert.deepEqual(f.submitted()[1].receipt, receipt);
    f.textarea.value = '';
    f.textarea.dispatchEvent(new f.doc.defaultView.Event('input'));
    await f.submit('原文');
    assert.equal(f.submitted()[2].receipt, undefined);
    assert.notEqual(f.submitted()[2].message.id, f.submitted()[0].message.id);
    f.handle.setDraft('');
    await f.submit('原文');
    assert.equal(f.submitted()[3].receipt, undefined);
});

test('空闲时发送：先出气泡，提交给核心，自己不保存；回复由视图带来', async t => {
    const f = await fixture(t, { contextMode: 'parent-snapshot',
        capabilities: { refreshParentSnapshot: async () => ({ ok: true, snapshotId: 's1', messages: [{ role: 'user', content: '父话题' }] }) } });
    assert.equal(f.core.open().length, 1, '可见时只开一条视图连接');
    assert.deepEqual(f.core.open()[0].request.topics, [TOPIC]);
    await f.frame({ reset: true });

    await f.submit('你好');
    const [body] = f.submitted();
    assert.deepEqual(body.topic, TOPIC);
    assert.equal(body.trigger, 'reply');
    assert.equal(body.message.content, '你好');
    assert.equal(body.message.role, 'user');
    assert.deepEqual(body.options, { model: 'fixture', sideChat: { parentTopicId: 'parent', contextMode: 'parent-snapshot' } });
    assert.deepEqual(texts(f), ['你好'], '提问立即显示');
    assert.equal(f.textarea.value, '');
    assert.equal(f.saves.length, 0, '历史由核心写');
    assert.ok(!JSON.stringify(f.getHistory()).includes('父话题'), '父快照不进子话题的历史');

    await f.stored(body.message);
    assert.deepEqual(texts(f), ['你好'], '核心确认入场后不重复显示');

    f.core.send({ turns: [{ id: 'r1', topic: TOPIC, phase: 'streaming', append: [{ part: 0, text: '回' }] }], activity: [{ id: 'r1', topic: TOPIC }] });
    await settle();
    assert.equal(f.stopButton().hidden, false, '回复进行中显示停止');
    assert.equal(f.sendButton().hidden, true);
    assert.equal(f.form.getAttribute('aria-busy'), 'true');
    assert.equal(f.handle.hasActiveOperation(), true);

    const stored = answer('r1', '回答');
    f.setDisk([...f.getDisk(), stored]);
    await f.frame({ changes: [{ topic: TOPIC, upsert: stored, after: null }], turns: [{ id: 'r1', phase: 'completed' }], activity: [] });
    assert.deepEqual(texts(f), ['你好', '回答']);
    assert.equal(f.stopButton().hidden, true);
    assert.equal(f.form.hasAttribute('aria-busy'), false);
    assert.equal(f.handle.isBusy(), false);
    assert.equal(f.saves.length, 0);
});

test('回复进行中发送：不出气泡，由核心排队，排队那一行显示并可撤回', async t => {
    const f = await fixture(t, { seed: [user('u1', '第一问')] });
    await f.frame({ reset: true, turns: [{ id: 'r1', topic: TOPIC, phase: 'streaming', append: [{ part: 0, text: '正在' }] }], activity: [{ id: 'r1', topic: TOPIC }] });
    await f.submit('第二问');
    const body = f.submitted().at(-1);
    assert.equal(body.message.content, '第二问');
    assert.ok(!texts(f).includes('第二问'), '还没入场的提问不进对话');
    assert.equal(f.textarea.value, '');

    await f.frame({ queues: [{ topic: TOPIC, queue: [{ id: 'q1', messageId: body.message.id, preview: '第二问' }], returned: [], paused: null }] });
    assert.equal(f.queueRows().length, 1);
    assert.match(f.queueRows()[0], /第二问/);
    assert.equal(f.handle.isBusy(), true);

    f.doc.querySelector('.topic-admission-action').click();
    await settle();
    assert.deepEqual(f.core.commands.at(-1), ['withdraw', { topic: TOPIC, id: 'q1' }]);
});

test('核心没收下：气泡收回，草稿和引用放回输入框，写明原因', async t => {
    const f = await fixture(t, { onCommand: name => name === 'submit' ? { success: false, error: '聊天核心未启动' } : null });
    await f.frame({ reset: true });
    f.handle.addReference({ id: 'ref1', text: '选中的话' });
    await f.submit('问题');
    assert.deepEqual(texts(f), []);
    assert.equal(f.textarea.value, '问题');
    assert.deepEqual(f.handle.getReferences().map(ref => ref.id), ['ref1']);
    assert.match(f.status(), /发送失败：聊天核心未启动/);
    assert.equal(f.form.hasAttribute('aria-busy'), false);
});

test('停止交给核心；时限内撤回的提问从对话里拿掉并回到输入框，签收后才算完', async t => {
    const f = await fixture(t, { capabilities: { getStopRetractMs: () => 3000 } });
    await f.frame({ reset: true });
    await f.submit('发错了');
    const { message } = f.submitted()[0];
    await f.stored(message);
    await f.frame({ turns: [{ id: 'r1', topic: TOPIC, phase: 'waiting' }], activity: [{ id: 'r1', topic: TOPIC }] });
    assert.equal(f.stopButton().hidden, false);

    f.textarea.value = '下一句';
    f.stopButton().click();
    await settle();
    // 带上用户看着点停止的那条回复：迟到的停止不会误停话题里的下一条
    assert.deepEqual(f.core.commands.at(-1), ['stop', { topic: TOPIC, retractWithinMs: 3000, reply: 'r1' }]);

    f.setDisk([]);
    await f.frame({
        changes: [{ topic: TOPIC, remove: [message.id] }],
        turns: [{ id: 'r1', phase: 'retracted' }], activity: [],
        queues: [{ topic: TOPIC, queue: [], returned: [{ id: 'ret1', message }], paused: null }],
    });
    assert.deepEqual(texts(f), [], '撤回的提问与没发出的回复都不留在对话里');
    assert.equal(f.textarea.value, '发错了\n\n下一句', '退回的提问接在已写内容之前');
    assert.deepEqual(f.core.commands.at(-1), ['confirm-returned', { topic: TOPIC, ids: ['ret1'] }]);
    assert.equal(f.stopButton().hidden, true);
});

async function regenerate(f, id) {
    f.doc.querySelector(`[data-message-id="${id}"]`).dispatchEvent(new f.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    f.doc.querySelector('[data-side-chat-action="regenerate"]').click();
    await settle();
}
const seeded = () => [user('u1', '问'), answer('a1', '旧回答')];

test('重新回复：从这条回答起交给核心换掉，画面先收起，请求发出后由核心移除', async t => {
    const f = await fixture(t, { seed: seeded() });
    await f.frame({ reset: true });
    await regenerate(f, 'a1');
    assert.deepEqual(f.submitted(), [{ topic: TOPIC, removeFrom: 'a1', trigger: 'reply', immediate: true,
        options: { model: 'fixture', sideChat: { parentTopicId: 'parent', contextMode: 'references-only' } } }]);
    assert.deepEqual(texts(f), ['问'], '旧回答先收起');
    assert.equal(f.getDisk().length, 2, '请求发出前历史一个字节都不动');
    assert.equal(f.saves.length, 0);

    await f.frame({ turns: [{ id: 'r2', topic: TOPIC, replaces: ['a1'], phase: 'waiting' }], activity: [{ id: 'r2', topic: TOPIC }] });
    f.setDisk([user('u1', '问')]);
    await f.frame({ changes: [{ topic: TOPIC, remove: ['a1'] }], turns: [{ id: 'r2', phase: 'streaming', append: [{ part: 0, text: '新' }] }] });
    const stored = answer('r2', '新回答');
    f.setDisk([user('u1', '问'), stored]);
    await f.frame({ changes: [{ topic: TOPIC, upsert: stored, after: 'u1' }], turns: [{ id: 'r2', phase: 'completed' }], activity: [] });
    assert.deepEqual(texts(f), ['问', '新回答']);
});

test('重新回复没能发出请求：旧回答按磁盘放回', async t => {
    const f = await fixture(t, { seed: seeded() });
    await f.frame({ reset: true });
    await regenerate(f, 'a1');
    await f.frame({ turns: [{ id: 'r2', topic: TOPIC, replaces: ['a1'], phase: 'waiting' }], activity: [{ id: 'r2', topic: TOPIC }] });
    assert.deepEqual(texts(f), ['问', '']);
    // 等待首包期间收起侧栏再重新展开：磁盘尚未删旧回答，重连首帧凭 replaces 继续保持收起，失败后照常按磁盘放回
    f.handle.suspend();
    await settle();
    f.handle.resume();
    await settle();
    await f.frame({ reset: true, turns: [{ id: 'r2', topic: TOPIC, replaces: ['a1'], phase: 'waiting' }], activity: [{ id: 'r2', topic: TOPIC }] });
    assert.deepEqual(texts(f), ['问', ''], 'Waiting 期间切回侧栏标签不诈尸旧回答');
    await f.frame({ turns: [{ id: 'r2', phase: 'failed', error: '组装失败' }], activity: [],
        queues: [{ topic: TOPIC, queue: [{ id: 'q1', continuation: false, preview: '' }], returned: [], paused: '组装失败' }] });
    assert.deepEqual(texts(f), ['问', '旧回答'], '历史没动，旧回答回到画面');
    assert.match(f.status(), /回复未完成：组装失败/, '暂停的原因写在输入框下方');
});

test('重新回复被核心拒绝（话题忙）：旧回答放回，写明原因', async t => {
    const f = await fixture(t, { seed: seeded(), onCommand: name => name === 'submit' ? { success: false, error: '话题正在回复' } : null });
    await f.frame({ reset: true });
    await regenerate(f, 'a1');
    assert.deepEqual(texts(f), ['问', '旧回答']);
    assert.match(f.status(), /暂不可重新回复：话题正在回复/);
    assert.equal(f.form.hasAttribute('aria-busy'), false);
});

test('不可见时不占视图连接；重新可见后由第一帧带回进行中的回复', async t => {
    const f = await fixture(t, { seed: [user('u1', '问')], visible: false, isTopicReplying: () => true });
    assert.equal(f.core.connections.length, 0, '隐藏的标签不订阅');
    assert.equal(f.handle.isBusy(), true, '忙不忙改问主窗口的视图');

    f.handle.resume();
    await settle();
    assert.equal(f.core.open().length, 1);
    await f.frame({ reset: true, turns: [{ id: 'r1', topic: TOPIC, phase: 'streaming', append: [{ part: 0, text: '半句' }] }], activity: [{ id: 'r1', topic: TOPIC }] });
    assert.deepEqual(texts(f), ['问', '半句']);

    f.handle.suspend();
    await settle();
    assert.equal(f.core.open().length, 0, '隐藏即断开');
    assert.deepEqual(texts(f), ['问'], '进行中的回复先收起');
    assert.ok(!f.core.commands.some(([name]) => name === 'stop'), '隐藏不停止回复');

    // 隐藏期间回复已经存好
    f.setDisk([user('u1', '问'), answer('r1', '半句说完')]);
    f.handle.resume();
    await settle();
    await f.frame({ reset: true, activity: [] });
    assert.deepEqual(texts(f), ['问', '半句说完']);
    assert.equal(f.stopButton().hidden, true);
});

test('关标签先请核心停下回复；只是卸载视图不停止', async t => {
    const f = await fixture(t, { seed: [user('u1', '问')], showConfirmDialog: async () => true });
    await f.frame({ reset: true, turns: [{ id: 'r1', topic: TOPIC, phase: 'streaming' }], activity: [{ id: 'r1', topic: TOPIC }] });
    assert.deepEqual(await f.handle.requestClose(), { closed: true });
    assert.deepEqual(f.core.commands.at(-1), ['stop', { topic: TOPIC, reply: 'r1' }]);

    // 标签不可见时自己没有视图：那条回复的标识问主窗口的视图，停止照样指明是哪一条
    const hidden = await fixture(t, {
        seed: [user('u1', '问')], visible: false, showConfirmDialog: async () => true,
        isTopicReplying: () => true, replyOfTopic: scope => (scope.topicId === TOPIC.topicId ? 'r9' : null),
    });
    assert.deepEqual(await hidden.handle.requestClose(), { closed: true });
    assert.deepEqual(hidden.core.commands.at(-1), ['stop', { topic: TOPIC, reply: 'r9' }]);

    const g = await fixture(t, { seed: [user('u1', '问')] });
    await g.frame({ reset: true, turns: [{ id: 'r1', topic: TOPIC, phase: 'streaming' }], activity: [{ id: 'r1', topic: TOPIC }] });
    await g.handle.dispose();
    assert.deepEqual(g.core.commands, [], '事务属于核心，不随视图结束');
    assert.equal(g.core.open().length, 0);
});

test('没选模型不提交', async t => {
    const f = await fixture(t, { model: '' });
    await f.frame({ reset: true });
    await f.submit('问');
    assert.deepEqual(f.submitted(), []);
    assert.match(f.status(), /请先选择模型/);
});
