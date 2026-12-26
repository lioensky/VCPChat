'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// 主窗口单聊的终稿由聊天核心保存；按标识单写一条的旧入口（topic-admission:persist-assistant）已删除。
test('side-chat children retain their separate persistence contract instead of ordinary topic validation', async () => {
    const { createChatHistoryPersistence } = await import('../modules/chat/chatHistoryPersistence.js');
    let saved;
    const provider = createChatHistoryPersistence({
        getHistory: async () => [{ id: 'human', role: 'user', content: 'question' }],
        saveHistory: async (_id, _type, _topic, history) => { saved = history; return { success: true }; },
    });
    await provider.commit({
        messageId: 'reply', context: { agentId: 'a', topicId: 'sidechat_1700000000000_abc123' },
        history: [{ id: 'reply', role: 'assistant', content: 'answer' }],
    });
    assert.deepEqual(saved.map(message => message.id).sort(), ['human', 'reply']);
});