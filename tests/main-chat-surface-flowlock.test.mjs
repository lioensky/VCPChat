// 回复保存失败时，心流锁也要收到这一轮的结束，否则一直停在进行中、不再安排下一轮。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMainChatSurfaceAdapter } from '../modules/renderer/mainChatSurfaceAdapter.js';

function createAdapter({ commit = projected => projected, flowlockEvents = [], admissionCalls = [] } = {}) {
    const dom = new JSDOM('<main><div id="root"></div><textarea></textarea>');
    const root = dom.window.document.getElementById('root');
    dom.window.chatAPI = {
        topicAdmissionUncertain: async (...args) => { admissionCalls.push(args); return { success: true, cleared: true }; },
        topicAdmissionRelease: async () => ({ success: true }),
    };
    const renderer = { initializeMessageRenderer() {}, renderHistory() {}, renderMessage() {} };
    const adapter = createMainChatSurfaceAdapter({
        root,
        renderer,
        repository: { getHistory: async () => [], saveHistory() {} },
        focusTarget: dom.window.document.querySelector('textarea'),
        operations: { dispose: async () => {} },
        renderDependencies: {},
        streamServices: {
            streamProjection: {
                startStreamingMessage() {},
                appendStreamChunk() {},
                projectStreamTerminal: async (messageId, finishReason, context, payload) => ({
                    messageId, finishReason, context, content: payload.fullResponse, history: [],
                }),
            },
            historyPersistence: { commit },
            messageRenderer: renderer,
            getSelection: () => ({ id: 'agent-a' }),
            getTopicId: () => 'topic-a',
            flowlockManager: { handleFinalizedMessage: async event => { flowlockEvents.push(event); } },
            notifySendStateChanged() {},
            reportError() {},
        },
        disposeRenderer: async () => {},
    });
    return { dom, adapter };
}

async function until(check, label) {
    const deadline = Date.now() + 3000;
    while (!check()) {
        assert.ok(Date.now() < deadline, label);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

const finish = (adapter, messageId, topicId) => {
    const context = { agentId: 'agent-a', topicId, admissionToken: `token-${messageId}` };
    adapter.acceptStreamEvent({ type: 'start', messageId, streamOperationId: messageId, context });
    adapter.acceptStreamEvent({ type: 'end', messageId, streamOperationId: messageId, context, fullResponse: '这一轮写完了', finish_reason: 'completed' });
};

test('a reply that cannot be saved still ends the Flowlock round as an error', async () => {
    const flowlockEvents = [];
    const admissionCalls = [];
    const commit = async () => {
        throw Object.assign(new Error("EPERM: operation not permitted, rename 'history.json.tmp' -> 'history.json'"), { code: 'EPERM' });
    };
    const { dom, adapter } = createAdapter({ commit, flowlockEvents, admissionCalls });
    finish(adapter, 'flowlock_round_1', 'topic-a');
    await until(() => flowlockEvents.length > 0, 'Flowlock never heard that the round ended');
    const [event] = flowlockEvents;
    assert.equal(event.type, 'error');
    assert.equal(event.finishReason, 'error');
    assert.equal(event.messageId, 'flowlock_round_1');
    assert.equal(event.context.topicId, 'topic-a');
    assert.match(event.error, /EPERM/);
    // 话题准入照原样按“待核实”清理。
    assert.ok(admissionCalls.length >= 1);
    assert.equal(admissionCalls[0][1], 'token-flowlock_round_1');
    await adapter.dispose();
    dom.window.close();
});

test('side chat save failures stay away from Flowlock; saved replies still end normally', async () => {
    const flowlockEvents = [];
    const commit = async projected => {
        if (projected.context.topicId.startsWith('sidechat_')) throw new Error('EPERM');
        return projected;
    };
    const { dom, adapter } = createAdapter({ commit, flowlockEvents });
    finish(adapter, 'side-1', 'sidechat_1791000000000_abc123');
    finish(adapter, 'main-1', 'topic-a');
    await until(() => flowlockEvents.length > 0, 'main reply never reached Flowlock');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(flowlockEvents.map(event => [event.messageId, event.type]), [['main-1', 'end']]);
    await adapter.dispose();
    dom.window.close();
});
