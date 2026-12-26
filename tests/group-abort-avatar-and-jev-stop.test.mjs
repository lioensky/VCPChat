import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { createMessageSkeleton } from '../modules/renderer/domBuilder.js';

// JEV 的停止与发送按钮在仲裁期间的状态现在由聊天核心的 round 决定：见 main-chat-send-owner.test.mjs。
test('createMessageSkeleton dynamically heals missing group member avatar and name via itemListManager', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    try {
        dom.window.itemListManager = {
            getLoadedItems: () => [
                {
                    id: 'agent-alpha',
                    type: 'agent',
                    name: 'Member Alpha',
                    avatarUrl: 'file:///avatars/member-alpha.png?v=1',
                },
            ],
        };

        const { avatarImg, senderNameDiv } = createMessageSkeleton(
            {
                id: 'msg-history-legacy',
                role: 'assistant',
                agentId: 'agent-alpha',
                isGroupMessage: true,
                content: 'Recovered partial content after topic reload',
                timestamp: 1700000000000,
            },
            {},
            { id: 'group-demo', type: 'group', avatarUrl: 'file:///avatars/group-demo.png' },
            { document: dom.window.document, window: dom.window }
        );

        assert.match(avatarImg.src, /member-alpha\.png/);
        assert.equal(senderNameDiv.textContent, 'Member Alpha');
    } finally {
        dom.window.close();
    }
});
