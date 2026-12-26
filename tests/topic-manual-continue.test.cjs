const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture({ result = { success: true, id: 'entry' }, history, item, settings = {}, chatManager = {} } = {}) {
    const source = fs.readFileSync('modules/event-listeners.js', 'utf8');
    const start = source.indexOf("    async function handleContinueWriting(additionalPrompt = '')");
    const end = source.indexOf('    // 导出到window对象供Flowlock使用', start);
    assert.ok(start > 0 && end > start);
    const submitted = [];
    const toasts = [];
    const sandbox = {
        chatAPI: {
            chatCoreCommand: async (name, body) => {
                submitted.push([name, JSON.parse(JSON.stringify(body))]);
                return result;
            },
        },
        refs: {
            currentSelectedItem: { get: () => item || { id: 'agent-1', type: 'agent' } },
            currentTopicId: { get: () => 'topic-1' },
            globalSettings: { get: () => ({ vcpServerUrl: 'https://fixture.invalid', continueWritingPrompt: '接着写', ...settings }) },
            currentChatHistory: { get: () => history || [{ id: 'a', role: 'assistant', content: 'answer' }] },
        },
        chatManager: { isContextCompacting: () => false, ...chatManager },
        uiHelperFunctions: { showToastNotification: message => toasts.push(message), openModal() {} },
        shouldCompactContext: () => false,
        assertContextWithinLimit() {},
    };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(start, end) + '\nthis.run = handleContinueWriting;', sandbox);
    return { run: sandbox.run, submitted, toasts };
}

const request = prompt => ['submit', {
    topic: { ownerType: 'agent', ownerId: 'agent-1', topicId: 'topic-1' },
    trigger: 'reply', prompt, immediate: true,
}];

test('continue writing submits one immediate reply request and touches no history', async () => {
    const history = [{ id: 'a', role: 'assistant', content: 'answer' }];
    const before = JSON.stringify(history);
    const f = fixture({ history });
    await f.run();
    await f.run('换个角度');
    assert.deepEqual(f.submitted, [request('接着写'), request('换个角度')]);
    assert.equal(JSON.stringify(history), before);
    assert.deepEqual(f.toasts, []);
});

test('continue writing without an assistant message carries only the composer text', async () => {
    const f = fixture({ history: [{ id: 'u', role: 'user', content: 'question' }] });
    await f.run();
    assert.deepEqual(f.submitted, [request('')]);
});

test('continue writing shows a toast when the topic is busy', async () => {
    const f = fixture({ result: { success: false, code: 'CONFLICT', error: '话题正在回复或有待处理的消息' } });
    await f.run();
    assert.match(f.toasts[0], /话题暂不可续写：话题正在回复/);
});

test('continue writing is not offered to groups or while compacting', async () => {
    const group = fixture({ item: { id: 'g', type: 'group' } });
    await group.run();
    const compacting = fixture({ chatManager: { isContextCompacting: () => true } });
    await compacting.run();
    assert.equal(group.submitted.length + compacting.submitted.length, 0);
    assert.equal(group.toasts.length + compacting.toasts.length, 2);
});
