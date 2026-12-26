import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what = '条件') {
    for (let i = 0; i < 500; i++) {
        if (ready()) return;
        await tick();
    }
    assert.fail(`等不到：${what}`);
}

const dom = new JSDOM('<!doctype html><body></body>');
globalThis.window = dom.window;
globalThis.CustomEvent = dom.window.CustomEvent;
window.VCPContributions = { apps: { register: app => ({ contribution: app }), subscribe() {}, get() {}, list: () => [], unregister() {} } };
const { mountInteractiveChat } = await import('../modules/ui-system/interactive-chat-app.js');

const topic = { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-a' };
const agent = { id: 'agent-a', type: 'agent', name: '助手甲', config: {} };

async function mount(t, { selectedItem = agent, results = {} } = {}) {
    const log = [];
    let history = [{ id: 'm0', role: 'user', content: '旧消息' }];
    let connection = null;
    const original = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                connection = {
                    request: JSON.parse(options.body),
                    send: frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`)),
                };
                options.signal.addEventListener('abort', () => {
                    connection.aborted = true;
                    controller.error(new DOMException('aborted', 'AbortError'));
                });
            },
        });
        return { ok: true, status: 200, body };
    };
    let notifyCore = null;
    window.chatAPI = {
        getChatCoreState: async () => ({ status: 'ready' }),
        onChatCoreState: listener => { notifyCore = listener; return () => { notifyCore = null; }; },
        chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 'view' }),
        chatCoreCommand: async (name, body) => {
            log.push(['command', name, body]);
            return results[name] || { success: true };
        },
    };
    const record = name => (...args) => { log.push([name, ...args]); };
    const rendererOwner = {
        conversation: { replaceHistory() {} },
        renderer: {
            renderHistory: async messages => { log.push(['history', messages.map(m => m.id)]); },
            renderMessage: async message => { log.push(['render', message.id]); },
            removeMessageById: record('remove'),
            updateMessageUI: async id => { log.push(['update', id]); },
            startStreamingMessage: async message => { log.push(['start', message.id]); },
            appendStreamChunk: record('append'),
            projectStreamTerminal: async id => { log.push(['terminal', id]); },
            discardStreamingMessage: record('discard'),
        },
        dispose: record('dispose'),
    };
    const container = window.document.body.appendChild(window.document.createElement('div'));
    const unmount = mountInteractiveChat(container, {
        chat: {
            repository: { getHistory: async () => history },
            getSnapshot: () => ({ selectedItem, topicId: 'topic-a' }),
            createRenderer: () => rendererOwner,
            settings: { get: () => ({ userName: '阿明' }) },
        },
    });
    t.after(async () => { await unmount(); container.remove(); globalThis.fetch = original; });
    const input = container.querySelector('textarea');
    const status = () => container.querySelector('[role="status"]').textContent;
    const send = async text => {
        input.value = text;
        container.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
        await tick();
    };
    const cancel = async () => {
        container.querySelector('[data-action="cancel"]').click();
        for (let i = 0; i < 10; i++) await tick();
    };
    const commands = () => log.filter(entry => entry[0] === 'command');
    return {
        log, input, status, send, cancel, commands, unmount, container,
        core: state => notifyCore?.(state),
        connection: () => connection,
        setHistory: value => { history = value; },
    };
}

const reply = extra => ({ id: 'reply-1', topic, phase: 'streaming', ...extra });
const queueFrame = (queue, returned = [], paused = null) => ({ queues: [{ topic, queue, returned, paused }] });

test('独立聊天清空草稿后再写同一句不沿用未确认回执', async t => {
    const storage = new JSDOM('', { url: 'https://test.invalid' });
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage.window.localStorage });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
        else delete globalThis.localStorage;
        storage.window.close();
    });
    const receipt = { key: 'standalone', fingerprint: 'a' };
    const app = await mount(t, { results: { submit: { success: false, code: 'SUBMIT_UNCONFIRMED', receipt } } });
    await app.send('原文');
    await app.send('原文');
    assert.deepEqual(app.commands()[1][2].receipt, receipt);
    app.input.value = '';
    app.input.dispatchEvent(new window.Event('input'));
    await app.send('原文');
    assert.equal(app.commands()[2][2].receipt, undefined);
    assert.notEqual(app.commands()[2][2].message.id, app.commands()[0][2].message.id);
});

test('提交给聊天核心，画面来自自己订阅的视图', async t => {
    const app = await mount(t);
    await until(() => app.connection(), '订阅');
    assert.deepEqual(app.connection().request.topics, [topic]);
    app.connection().send({ reset: true });
    await until(() => app.log.some(entry => entry[0] === 'history'), '读历史');

    await app.send('你好');
    const [, name, body] = app.commands()[0];
    assert.equal(name, 'submit');
    assert.deepEqual(body.topic, topic);
    assert.equal(body.trigger, 'reply');
    assert.equal(body.message.content, '你好');
    assert.equal(body.message.name, '阿明');
    assert.equal(app.input.value, '');

    const question = body.message;
    app.setHistory([{ id: 'm0', role: 'user', content: '旧消息' }, question]);
    app.connection().send({
        changes: [{ topic, upsert: question }],
        turns: [reply({ append: [{ text: '全' }] })],
    });
    await until(() => app.log.some(entry => entry[0] === 'append'), '正文');
    assert.deepEqual(app.log.filter(entry => entry[0] === 'render').map(entry => entry[1]), [question.id]);
    assert.equal(app.status(), '正在回复');

    app.connection().send({
        changes: [{ topic, upsert: { id: 'reply-1', role: 'assistant', content: '全文' } }],
        turns: [reply({ phase: 'completed' })],
    });
    await until(() => app.status() === '已发送', '完成');
    assert.ok(app.log.some(entry => entry[0] === 'terminal'));
});

test('取消正在进行的回复时停止话题，退回的消息不在这里签收', async t => {
    const app = await mount(t);
    await until(() => app.connection(), '订阅');
    await app.send('你好');
    app.connection().send({ reset: true, turns: [reply()] });
    await until(() => app.status() === '正在回复' && app.log.some(entry => entry[0] === 'start'), '回复');
    await app.cancel();
    // 带上本页看着的那条回复：迟到的停止不会误停话题里的下一条
    assert.deepEqual(app.commands().at(-1).slice(1), ['stop', { topic, reply: 'reply-1' }]);
    app.connection().send({
        ...queueFrame([], [{ id: 'e9', message: { id: 'other', content: '别处的' } }]),
        turns: [reply({ phase: 'cancelled' })],
    });
    await until(() => app.log.some(entry => entry[0] === 'discard' || entry[0] === 'terminal'), '收尾');
    assert.equal(app.status(), '已取消');
    assert.ok(!app.commands().some(entry => entry[1] === 'confirm-returned'));
});

test('自己的消息还在排队时只撤回它，原文放回输入框', async t => {
    const app = await mount(t, { results: { submit: { success: true, queued: true } } });
    await until(() => app.connection(), '订阅');
    await app.send('排队的话');
    assert.equal(app.status(), '已加入队列');
    const { id } = app.commands()[0][2].message;
    app.connection().send({ reset: true, ...queueFrame([{ id: 'e1', messageId: id, preview: '排队的话' }]), turns: [reply()] });
    await until(() => app.log.some(entry => entry[0] === 'start'), '别处的回复');
    await app.cancel();
    assert.deepEqual(app.commands().at(-1).slice(1), ['withdraw', { topic, id: 'e1' }]);
    assert.equal(app.input.value, '排队的话');
    assert.equal(app.status(), '已取消');
});

test('没有回复时取消什么都不发；提交失败保留原文', async t => {
    const app = await mount(t, { results: { submit: { success: false, error: '聊天核心未启动' } } });
    await app.cancel();
    assert.equal(app.commands().length, 0);
    await app.send('保留');
    assert.equal(app.status(), '发送失败：聊天核心未启动');
    assert.equal(app.input.value, '保留');
    assert.equal(app.input.disabled, false);
});

test('请求没发出就失败时说明原因', async t => {
    const app = await mount(t);
    await until(() => app.connection(), '订阅');
    await app.send('你好');
    app.connection().send({ reset: true, turns: [reply({ phase: 'waiting' })] });
    await until(() => app.log.some(entry => entry[0] === 'start'), '起气泡');
    app.connection().send({ turns: [reply({ phase: 'failed', error: 'VCP 服务器 URL 未配置' })] });
    await until(() => app.status() === '发送失败：VCP 服务器 URL 未配置', '失败原因');
});

test('历史改动只动有变化的气泡', async t => {
    const app = await mount(t);
    await until(() => app.connection(), '订阅');
    app.connection().send({ reset: true });
    await until(() => app.log.some(entry => entry[0] === 'history'), '读历史');
    app.setHistory([{ id: 'm0', role: 'user', content: '改过' }]);
    app.connection().send({ reread: [topic] });
    await until(() => app.log.some(entry => entry[0] === 'update'), '更新');
    app.setHistory([]);
    app.connection().send({ reread: [topic] });
    await until(() => app.log.some(entry => entry[0] === 'remove'), '删除');
    assert.deepEqual(app.log.find(entry => entry[0] === 'remove').slice(1, 3), ['m0', false]);
    assert.equal(app.log.filter(entry => entry[0] === 'history').length, 1);
});

test('群聊只读；关掉页面只退订，不停止回复', async t => {
    const group = await mount(t, { selectedItem: { id: 'group-a', type: 'group', name: '群' } });
    await until(() => group.log.some(entry => entry[0] === 'history'), '读历史');
    await group.send('你好');
    assert.equal(group.status(), '发送失败：独立群聊尚未接入');
    assert.equal(group.commands().length, 0);

    const app = await mount(t);
    await until(() => app.connection(), '订阅');
    await app.send('你好');
    await app.unmount();
    assert.equal(app.connection().aborted, true);
    assert.deepEqual(app.commands().map(entry => entry[1]), ['submit']);
});

test('聊天核心不在运行时：状态行写明现状，发送先拦下、文字留着；恢复后撤掉', async t => {
    const h = await mount(t);
    await until(() => h.connection(), '订阅');
    const bubble = h.container.querySelector('.vcp-standalone-chat__messages')
        .appendChild(window.document.createElement('div'));
    bubble.className = 'message-item assistant streaming';
    h.core({ status: 'restarting', message: '聊天核心未运行，正在重新启动' });
    assert.equal(h.status(), '聊天核心未运行，正在重新启动');
    assert.equal(bubble.classList.contains('vcp-paused'), true);
    await h.send('这句别丢');
    assert.equal(h.commands().length, 0, '不提交');
    assert.equal(h.input.value, '这句别丢');
    assert.equal(h.status(), '聊天核心未运行，正在重新启动');
    h.core({ status: 'ready' });
    assert.equal(h.status(), '');
    assert.equal(bubble.classList.contains('vcp-paused'), false);
    await h.send('这句别丢');
    assert.equal(h.commands().length, 1);
});
