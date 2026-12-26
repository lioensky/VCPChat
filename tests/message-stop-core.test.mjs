import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMessageContextMenu } from '../modules/renderer/messageContextMenu.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

// 消息右键菜单里的两种停止：都指明停的是哪一条回复、哪一轮，迟到的停止不会落到后来的回复或后来的一轮上。
function fixture(t, { selected, message, round = null }) {
    const dom = new JSDOM('<!doctype html><div class="chat-messages-container"><div id="chat"></div></div>');
    const doc = dom.window.document;
    const chat = doc.getElementById('chat');
    const item = chat.appendChild(doc.createElement('article'));
    item.className = 'message-item assistant streaming';
    item.dataset.messageId = message.id;
    const commands = [];
    const asked = [];
    dom.window.chatCoreClient = { roundOf: scope => { asked.push(scope); return round; } };
    const menu = createMessageContextMenu();
    t.after(() => { menu.dispose(); dom.window.close(); });
    menu.initializeContextMenu({
        chatMessagesDiv: chat,
        electronAPI: { chatCoreCommand: async (name, body) => { commands.push([name, body]); return { success: true }; } },
        uiHelper: { showToastNotification() {}, scrollToBottom() {} },
        currentChatHistoryRef: { get: () => [message], set() {} },
        currentSelectedItemRef: { get: () => selected },
        currentTopicIdRef: { get: () => 'topic-1' },
        globalSettingsRef: { get: () => ({}) },
    }, {});
    const open = () => menu.showContextMenu({ clientX: 1, clientY: 1, preventDefault() {}, stopPropagation() {} }, item, message);
    const click = async label => {
        open();
        const option = [...doc.querySelectorAll('#chatContextMenu .context-menu-item')].find(node => node.textContent.trim() === label);
        assert.ok(option, `菜单里没有“${label}”`);
        option.click();
        await tick();
    };
    return { commands, asked, click };
}

test('单聊“中止回复”带上这条回复的标识', async t => {
    const f = fixture(t, {
        selected: { id: 'agent-1', type: 'agent', name: 'Nova', config: {} },
        message: { id: 'reply_1', role: 'assistant', content: '', isThinking: true },
    });
    await f.click('中止回复');
    assert.deepEqual(f.commands, [['stop', { topic: { ownerType: 'agent', ownerId: 'agent-1', topicId: 'topic-1' }, reply: 'reply_1' }]]);
});

test('群聊“中止回复”指明是这位成员的这一条；“中止群聊”指明是窗口看着的这一轮', async t => {
    const topic = { ownerType: 'group', ownerId: 'group-1', topicId: 'topic-1' };
    const message = { id: 'reply_g', role: 'assistant', content: '', isThinking: true, isGroupMessage: true, groupId: 'group-1' };
    const f = fixture(t, {
        selected: { id: 'group-1', type: 'group', name: '群' }, message,
        round: { id: 'round_3', mode: 'sequential', speaking: 'a1', plan: ['a2'], deciding: false, closing: false },
    });
    await f.click('中止回复');
    await f.click('中止群聊');
    assert.deepEqual(f.commands, [
        ['stop', { topic, reply: 'reply_g' }],
        ['stop', { topic, scope: 'round', round: 'round_3' }],
    ]);
    assert.deepEqual(f.asked, [{ itemType: 'group', itemId: 'group-1', topicId: 'topic-1' }]);

    // 窗口还不知道是哪一轮：照旧只带话题与范围
    const unknown = fixture(t, { selected: { id: 'group-1', type: 'group', name: '群' }, message });
    await unknown.click('中止群聊');
    assert.deepEqual(unknown.commands, [['stop', { topic, scope: 'round' }]]);
});
