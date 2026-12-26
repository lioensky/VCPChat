'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatCoreHost } = require('../modules/services/chatCoreHost.js');

const tick = () => new Promise(resolve => setImmediate(resolve));

/** 假窗口：webContents 带自己的顶层框架，和 Electron 一样销毁后不再可用。 */
function fakeWindow() {
    const mainFrame = {};
    const sent = [];
    const win = {
        destroyed: false,
        sent,
        isDestroyed: () => win.destroyed,
        webContents: { mainFrame, isDestroyed: () => win.destroyed, send: (channel, payload) => sent.push([channel, payload]) },
    };
    win.event = (frame = mainFrame) => ({ sender: win.webContents, senderFrame: frame });
    return win;
}

function harness(t) {
    const handlers = new Map();
    const commands = [];
    const streams = [];
    const main = fakeWindow();
    const voice = fakeWindow();
    const assistant = fakeWindow();
    const aux = [voice, assistant];
    const host = createChatCoreHost({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getService: () => ({
            client: {
                async chat(name, body) { commands.push([name, body]); return { ok: true }; },
                async *chatHostFrames({ signal }) {
                    const queue = [];
                    let wake = () => {};
                    streams.push({ send(frame) { queue.push(frame); wake(); } });
                    signal.addEventListener('abort', () => { queue.push(null); wake(); });
                    for (;;) {
                        while (!queue.length) await new Promise(resolve => { wake = resolve; });
                        const frame = queue.shift();
                        if (!frame) return;
                        yield frame;
                    }
                },
            },
            lifecycle: { handshake: { port: 4321, viewToken: 'view-token' }, start: async () => true },
        }),
        getWindow: () => main,
        getAuxWindows: () => aux,
        logger: { warn() {}, error() {} },
    });
    t.after(() => host.stop());
    return { host, handlers, commands, streams, main, voice, assistant, aux };
}

const topic = { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic_1' };

test('语音与划词窗口可以提交意图、订阅视图', async t => {
    const h = harness(t);
    for (const win of [h.voice, h.assistant]) {
        for (const name of ['submit', 'stop', 'withdraw', 'resume', 'confirm-returned']) {
            assert.equal((await h.handlers.get('chat-core:command')(win.event(), name, { topic })).success, true, name);
        }
        assert.deepEqual(await h.handlers.get('chat-core:view')(win.event()), {
            success: true, url: 'http://127.0.0.1:4321/v1/chat/view', token: 'view-token',
        });
    }
    assert.equal(h.commands.length, 10);
    assert.deepEqual(h.commands[0], ['submit', { topic, receipt: h.commands[0][1].receipt }]);
});

test('辅助窗口不能改历史、读排队全文，也不能答复或查询请求组装', async t => {
    const h = harness(t);
    const event = h.voice.event();
    for (const name of ['history', 'waiting', 'prepared', 'discard']) {
        assert.deepEqual(await h.handlers.get('chat-core:command')(event, name, { topic }), { success: false, error: '未知命令' }, name);
    }
    for (const channel of ['chat-core:prepare-failed', 'chat-core:compacted', 'chat-core:waiting']) {
        assert.deepEqual(await h.handlers.get(channel)(event, topic, 'r1', 'x'), { success: false, error: '仅主窗口可用' }, channel);
    }
    assert.equal(h.commands.length, 0);
    // 主窗口照旧
    assert.equal((await h.handlers.get('chat-core:command')(h.main.event(), 'history', { topic })).success, true);
});

test('按窗口对象认调用方：子框架、别的窗口、已销毁或已不在名单里的窗口都拒绝', async t => {
    const h = harness(t);
    const refused = { success: false, error: '仅聊天窗口可用' };
    const command = event => h.handlers.get('chat-core:command')(event, 'submit', { topic });
    // 页面里嵌的框架，主窗口也不例外
    assert.deepEqual(await command(h.voice.event({})), refused);
    assert.deepEqual(await command(h.main.event({})), refused);
    assert.deepEqual(await command(h.voice.event(null)), refused);
    assert.deepEqual(await h.handlers.get('chat-core:view')(h.assistant.event({})), refused);
    // 不相干的窗口，哪怕页面自称是语音窗口
    const stranger = fakeWindow();
    assert.deepEqual(await h.handlers.get('chat-core:command')(stranger.event(), 'submit', { topic, window: 'voicechat' }), refused);
    // 关掉以后
    h.voice.destroyed = true;
    assert.deepEqual(await command(h.voice.event()), refused);
    h.aux.length = 0;
    assert.deepEqual(await command(h.assistant.event()), refused);
    assert.equal(h.commands.length, 0);
});

test('辅助窗口话题的 prepare 仍只交给主窗口，并留在 waiting 里等它取', async t => {
    const h = harness(t);
    for (let i = 0; i < 200 && !h.streams.length; i++) await tick();
    const request = { id: 'r1', topic, options: { stream: true, systemPromptAppend: '语音' } };
    h.streams[0].send({ reset: true, prepare: [request] });
    for (let i = 0; i < 200 && !h.main.sent.length; i++) await tick();
    assert.deepEqual(h.main.sent, [['chat-core:prepare', request]]);
    assert.deepEqual(h.voice.sent, []);
    assert.deepEqual(h.assistant.sent, []);
    // 主窗口刷新后重新取
    assert.deepEqual(await h.handlers.get('chat-core:waiting')(h.main.event()), [request]);
});
