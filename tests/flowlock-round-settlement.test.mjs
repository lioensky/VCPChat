import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL(`../Flowlockmodules/${name}`, import.meta.url), 'utf8');

/** 真实的心流状态机；deliver 决定一轮失败时，出错事件和抛出的错误谁先到。 */
function setup(t, { eventFirst }) {
    const toasts = [], rounds = [];
    const window = { VCPMainChatState: { snapshot: () => ({ selectedItem: null, topicId: null }) } };
    const context = vm.createContext({
        console: { log() {}, warn() {}, error() {} }, window, setTimeout, clearTimeout,
        document: { getElementById: () => null, querySelector: () => null }, CSS: { escape: s => s },
    });
    vm.runInContext(read('flowlock-protocol.js'), context);
    vm.runInContext(read('flowlock.js'), context);
    const manager = window.flowlockManager;
    // 流式请求被拒时，主进程既发出出错事件，又在返回值里报告失败，续写函数随后抛出
    const failedEvent = messageId => manager.handleFinalizedMessage({
        type: 'error', messageId, context: { agentId: 'a', topicId: 't' }, content: '', finishReason: 'error', error: 'HTTP 503',
    });
    manager.initialize({
        electronAPI: {},
        uiHelper: { showToastNotification: (message, type) => toasts.push({ message, type }) },
        continueWritingForContext: async ({ messageId }) => {
            rounds.push(messageId);
            if (eventFirst) await failedEvent(messageId);
            else setTimeout(() => failedEvent(messageId), 1);
            throw new Error('流式启动失败: HTTP 503');
        },
    });
    t.after(() => manager.stopAll());
    return { manager, rounds, toasts };
}

for (const eventFirst of [true, false]) {
    test(`a rejected request counts as one failed round when the ${eventFirst ? 'event' : 'thrown error'} arrives first`, async t => {
        const { manager, rounds } = setup(t, { eventFirst });
        await manager.start('a', 't', { agentName: 'A', delaySeconds: 0.03 });
        await manager.triggerRound('a');
        await new Promise(resolve => setTimeout(resolve, 8));
        assert.equal(manager.getSession('a')?.retryCount, 1);
        const deadline = Date.now() + 2000;
        while (manager.isAgentLocked('a') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(manager.isAgentLocked('a'), false);
        assert.equal(rounds.length, 3, 'all three attempts are made before giving up');
    });
}

test('a heartbeat round is settled by the reply id the chat core chose', async t => {
    const window = { VCPMainChatState: { snapshot: () => ({ selectedItem: null, topicId: null }) } };
    const context = vm.createContext({
        console: { log() {}, warn() {}, error() {} }, window, setTimeout, clearTimeout,
        document: { getElementById: () => null, querySelector: () => null }, CSS: { escape: s => s },
    });
    vm.runInContext(read('flowlock-protocol.js'), context);
    vm.runInContext(read('flowlock.js'), context);
    const manager = window.flowlockManager;
    const done = (messageId, topicId = 't') => manager.handleFinalizedMessage({
        type: 'end', messageId, context: { agentId: 'a', topicId }, content: 'ok', finishReason: 'completed',
    });
    manager.initialize({
        electronAPI: {}, uiHelper: {},
        continueWritingForContext: async ({ onSubmit }) => {
            await done('earlier'); // 提交前结束的别的回复不算本轮
            assert.equal(manager.getSession('a').activeMessageId.startsWith('flowlock_'), true);
            onSubmit();
        },
    });
    t.after(() => manager.stopAll());
    await manager.start('a', 't', { agentName: 'A', delaySeconds: 30 });
    await manager.triggerRound('a');
    const session = manager.sessions.get('a');
    await done('other-topic', 'x');
    assert.ok(session.activeMessageId);
    await done('core-reply');
    assert.equal(session.activeMessageId, null);
    assert.equal(session.settledMessageId, 'core-reply');
    assert.ok(session.pendingTimer);
});
