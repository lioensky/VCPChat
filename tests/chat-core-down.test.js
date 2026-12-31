'use strict';

// 聊天核心不在运行时：主进程不留过期的“正在回复”，窗口拿到写明原因的现状，输入框上方有一行说明，发送被拦下。
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createChatCoreHost } = require('../modules/services/chatCoreHost.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what = '条件') {
    for (let i = 0; i < 500; i++) {
        if (ready()) return;
        await tick();
    }
    assert.fail(`等不到：${what}`);
}
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const topic = { ownerType: 'agent', ownerId: 'a', topicId: 't' };
const RESTARTING = { status: 'restarting', code: 'EXITED', message: '聊天核心未运行，正在重新启动', attempt: 1, retryAt: 5 };
const READY = { status: 'ready', code: null, message: '', attempt: 1, retryAt: null };

function fakeWindow() {
    const sent = [];
    const win = { sent, isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push([channel, payload]) } };
    return win;
}

function harness(t) {
    const handlers = new Map();
    const streams = [];
    const main = fakeWindow();
    const aux = fakeWindow();
    const service = {
        state: READY,
        retried: 0,
        lifecycle: { handshake: { port: 1, viewToken: 'v' }, start: async () => { throw new Error('down'); } },
        async retry() { service.retried += 1; service.state = READY; },
        client: null,
    };
    const live = {
        async chat() { return { ok: true }; },
        async *chatHostFrames({ signal }) {
            const queue = [];
            let wake = () => {};
            const stream = {
                send(frame) { queue.push({ frame }); wake(); },
                fail(error) { queue.push({ error }); wake(); },
            };
            signal.addEventListener('abort', () => stream.fail(new Error('aborted')));
            streams.push(stream);
            for (;;) {
                while (!queue.length) await new Promise(resolve => { wake = resolve; });
                const item = queue.shift();
                if (item.error) throw item.error;
                yield item.frame;
            }
        },
    };
    service.client = live;
    const host = createChatCoreHost({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getService: () => service,
        getWindow: () => main,
        getAuxWindows: () => [aux],
        logger: { warn() {}, error() {} },
    });
    t.after(() => host.stop());
    const invoke = (channel, ...args) => handlers.get(channel)({ sender: main.webContents }, ...args);
    return { host, service, live, streams, main, aux, invoke };
}

test('事件流断开：进行中的回复与排队记录全部作废，重连后的第一帧重建', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    await until(() => h.streams.length === 1, '事件流建立');
    h.streams[0].send({
        reset: true,
        activity: [{ id: 'r1', topic, phase: 'streaming' }],
        queues: [{ topic, queue: [{ id: 'q1' }], returned: [] }],
    });
    await until(() => h.host.hasActiveWork(), '回复登记');
    assert.equal(h.host.isBusy({ itemId: 'a', topicId: 't' }), true);
    assert.equal(h.host.isAgentReplying('a'), true);

    // 核心死了：流断开，之后不会再有 reset 帧来清
    h.service.client = null;
    h.streams[0].fail(new Error('socket hang up'));
    await settle();
    assert.equal(h.host.hasActiveWork(), false, '退出确认不该再以为有回复在进行');
    assert.equal(h.host.isBusy({ itemId: 'a', topicId: 't' }), false);
    assert.equal(h.host.isAgentReplying('a'), false);
    assert.deepEqual(h.host.activity(), []);

    // 核心回来：重连，照第一帧重建
    h.service.client = h.live;
    t.mock.timers.tick(1000);
    await until(() => h.streams.length === 2, '重连');
    h.streams[1].send({ reset: true, activity: [{ id: 'r2', topic, phase: 'streaming' }], queues: [] });
    await until(() => h.host.hasActiveWork(), '重建');
    assert.deepEqual(h.host.activity().map(item => item.requestId), ['r2']);
});

test('核心进程的现状变了：通知主窗口与辅助窗口；不在运行时手里的现状立即作废', async t => {
    const h = harness(t);
    await until(() => h.streams.length === 1, '事件流建立');
    h.streams[0].send({ reset: true, activity: [{ id: 'r1', topic, phase: 'streaming' }] });
    await until(() => h.host.hasActiveWork(), '回复登记');
    h.service.state = RESTARTING;
    h.host.serviceState(RESTARTING);
    assert.equal(h.host.hasActiveWork(), false);
    assert.deepEqual(h.main.sent.at(-1), ['chat-core:state', RESTARTING]);
    assert.deepEqual(h.aux.sent.at(-1), ['chat-core:state', RESTARTING]);
    assert.deepEqual(await h.invoke('chat-core:state'), RESTARTING);
});

test('核心不在运行时命令与视图以写明的原因失败；版本不符可由主窗口重试', async t => {
    const h = harness(t);
    h.service.client = null;
    h.service.state = RESTARTING;
    assert.deepEqual(await h.invoke('chat-core:command', 'submit', { topic }),
        { success: false, error: '聊天核心未运行，正在重新启动', code: 'CORE_UNAVAILABLE' });
    assert.deepEqual(await h.invoke('chat-core:view'), { success: false, error: '聊天核心未运行，正在重新启动' });
    h.service.state = { status: 'blocked', code: 'PROTOCOL_MISMATCH', message: '聊天核心程序与本应用的版本不一致，无法启动。请重新构建或更新聊天核心程序，然后重试。', attempt: 0, retryAt: null };
    assert.match((await h.invoke('chat-core:command', 'submit', { topic })).error, /版本不一致/);
    assert.deepEqual(await h.invoke('chat-core:retry'), READY);
    assert.equal(h.service.retried, 1);
});

test('窗口一端：现状变化驱动说明行；不在运行时拦下发送，恢复后放行', async () => {
    const { createChatCoreStatus, describeCoreNotice } = await import('../modules/renderer/chatCoreStatus.js');
    let push;
    const notices = [];
    const status = createChatCoreStatus({
        api: {
            getChatCoreState: async () => READY,
            onChatCoreState: listener => { push = listener; return () => { push = null; }; },
            retryChatCore: async () => READY,
        },
        onChange: state => notices.push(describeCoreNotice(state)),
    });
    await settle();
    assert.equal(status.sendRefusal(), null);
    push(RESTARTING);
    assert.equal(status.sendRefusal(), '聊天核心未运行');
    assert.deepEqual(notices.at(-1), { text: '聊天核心未运行，正在重新启动' });
    push({ status: 'blocked', code: 'PROTOCOL_MISMATCH', message: '版本不一致', attempt: 0, retryAt: null });
    assert.deepEqual(notices.at(-1), { text: '版本不一致', action: '重试' });
    await status.retry();
    assert.equal(status.sendRefusal(), null);
    assert.equal(notices.at(-1), null);
    status.dispose();
    assert.equal(push, null);
});

test('输入框上方的说明行：整句显示、没有悬停文字，带重试按钮，恢复后撤掉', async t => {
    const { createTopicAdmissionQueueView } = await import('../modules/renderer/topicAdmissionQueueView.js');
    const dom = new JSDOM('<main><textarea></textarea></main>');
    t.after(() => dom.window.close());
    const doc = dom.window.document;
    const view = createTopicAdmissionQueueView({
        parent: doc.querySelector('main'), before: doc.querySelector('textarea'), getScope: () => null, api: {},
    });
    const root = doc.querySelector('.topic-admission-queue');
    assert.equal(root.hidden, true);
    view.setNotice({ text: '聊天核心未运行，正在重新启动' });
    assert.equal(root.hidden, false);
    const row = root.querySelector('[data-core-notice]');
    assert.equal(row.textContent, '聊天核心未运行，正在重新启动');
    assert.equal(row.querySelector('button'), null);
    assert.equal(root.querySelector('[data-core-notice] [title]'), null);
    let retried = 0;
    view.setNotice({ text: '版本不一致', action: '重试', onAction: async () => { retried += 1; } });
    root.querySelector('[data-core-notice] button').click();
    await tick();
    assert.equal(retried, 1);
    view.selectionChanged(); // 切话题不影响这一行
    assert.ok(root.querySelector('[data-core-notice]'));
    view.setNotice(null);
    assert.equal(root.hidden, true);
    assert.equal(root.querySelector('[data-core-notice]'), null);
});

test('核心不在运行时：还在回复中的气泡停在原处（沿用 vcp-paused），恢复后放开；滚动优化不会提前放开它', async t => {
    const { showCorePause } = await import('../modules/renderer/chatCoreStatus.js');
    const { createVisibilityOptimizer } = await import('../modules/renderer/visibilityOptimizer.js');
    const dom = new JSDOM(`<div id="chat">
        <div class="message-item assistant" data-message-id="done"></div>
        <div class="message-item assistant streaming" data-message-id="r1"></div>
        <div class="message-item assistant thinking" data-message-id="r2"></div>
        <div class="message-item assistant vcp-paused" data-message-id="offscreen"></div>
    </div>`);
    t.after(() => dom.window.close());
    const root = dom.window.document.getElementById('chat');
    const paused = () => [...root.querySelectorAll('.vcp-paused')].map(item => item.dataset.messageId);
    showCorePause(root, true);
    assert.deepEqual(paused(), ['r1', 'r2', 'offscreen']);
    showCorePause(root, true);
    assert.deepEqual(paused(), ['r1', 'r2', 'offscreen']);
    showCorePause(root, false);
    assert.deepEqual(paused(), ['offscreen'], '只放开自己停下的，屏幕外由滚动优化停下的不动');
    assert.equal(root.querySelector('[data-vcp-core-paused]'), null);
    showCorePause(null, true); // 窗口里没有消息列表时不出错

    // 滚动优化的“回到屏幕内”不放开核心停下的气泡
    const source = require('node:fs').readFileSync(require.resolve('../modules/renderer/visibilityOptimizer.js'), 'utf8');
    assert.match(source, /vcpCorePaused !== 'true'\) messageItem\.classList\.remove\('vcp-paused'\)/);
    assert.equal(typeof createVisibilityOptimizer, 'function');
});
