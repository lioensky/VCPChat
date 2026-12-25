// 桌宠停止按钮：归聊天核心的回复让核心停这个话题，其余仍走旧的中止接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDeskPetBridge } from '../DeskPetmodules/mainWindow/bridge.js';

test('桌宠停止：核心回复发 stop，别的请求发中止接口', async t => {
    const calls = [];
    const topic = { ownerType: 'agent', ownerId: 'a', topicId: 'other' };
    const original = { window: globalThis.window, document: globalThis.document };
    globalThis.window = new EventTarget();
    globalThis.document = { querySelectorAll: () => [] };
    t.after(() => Object.assign(globalThis, original));
    window.chatCoreClient = {
        topicOf: id => (id === 'reply_1' ? topic : null),
        command: async (name, body) => { calls.push([name, body]); return { success: true }; },
    };
    let interrupt;
    installDeskPetBridge({
        chatAPI: {
            onDeskPetInterrupt: callback => { interrupt = callback; },
            interruptVcpRequest: async body => { calls.push(['interrupt', body]); },
        },
        refs: {}, sendMessageBtn: { dataset: { mode: 'send' } },
    });
    await interrupt({ messageId: 'reply_1' });
    await interrupt({ messageId: 'group_1' });
    assert.deepEqual(calls, [['stop', { topic }], ['interrupt', { messageId: 'group_1' }]]);
});
