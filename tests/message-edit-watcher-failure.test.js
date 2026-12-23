'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

const moduleFile = path.resolve(__dirname, '../modules/renderer/messageContextMenu.js');
const source = fs.readFileSync(moduleFile, 'utf8');

async function setupContextMenuDom(html) {
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://vcpchat.local/' });
    const importRegex = /^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?\s*$/gm;
    for (const match of source.matchAll(importRegex)) {
        const imported = await import(pathToFileURL(path.resolve(path.dirname(moduleFile), match[2])).href);
        for (const rawSpec of match[1].split(',')) {
            const spec = rawSpec.trim();
            if (!spec) continue;
            const [exportedName, localName] = spec.split(/\s+as\s+/).map(part => part.trim());
            dom.window[localName || exportedName] = imported[exportedName];
        }
    }
    const executableSource = source
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace('export function createMessageContextMenu()', 'function createMessageContextMenu()')
        .concat('\nwindow.__messageEditTestApi = createMessageContextMenu();\n');
    dom.window.eval(executableSource);
    return dom;
}

test('a watcher restart failure cannot roll back a durably saved message edit', async () => {
    const dom = await setupContextMenuDom(`<!doctype html><div class="message-item">
        <div class="md-content">old content</div>
    </div>`);

    let history = [{ id: 'message-1', role: 'assistant', content: 'old content' }];
    const message = history[0];
    const durableWrites = [];
    const toasts = [];
    let watcherRestarts = 0;
    let renderedContent = null;
    dom.window.__messageEditTestApi.initializeContextMenu({
        electronAPI: {
            watcherBegin: async () => ({ success: true, token: 'edit-lease' }),
            watcherStart: async () => {
                watcherRestarts += 1;
                throw new Error('controlled watcher restart failure');
            },
        },
        chatRepository: {
            saveHistory: async (_itemId, _type, _topicId, nextHistory) => {
                durableWrites.push(JSON.parse(JSON.stringify(nextHistory)));
                return { success: true };
            },
        },
        historyMutationAuthority: {
            mutate: async (_target, mutator) => {
                const nextHistory = mutator(history);
                history = nextHistory;
                durableWrites.push(JSON.parse(JSON.stringify(nextHistory)));
                return {
                    history: nextHistory,
                    mutatedMessage: nextHistory.find(m => m.id === message.id)
                };
            }
        },
        markedInstance: { parse: value => value },
        uiHelper: {
            autoResizeTextarea() {},
            showToastNotification(messageText, type) {
                toasts.push({ message: messageText, type });
            },
        },
        currentChatHistoryRef: {
            get: () => history,
            set: next => { history = [...next]; },
        },
        currentSelectedItemRef: {
            get: () => ({ id: 'group-1', type: 'group', config: { agentDataPath: 'C:\\dummy' } }),
        },
        currentTopicIdRef: { get: () => 'topic-1' },
    }, {
        updateMessageContent: (id, text) => {
            renderedContent = text;
        },
    });

    const messageItem = dom.window.document.querySelector('.message-item');
    dom.window.__messageEditTestApi.toggleEditMode(messageItem, message);
    assert.equal(messageItem.classList.contains('message-item-editing'), true);

    const textarea = messageItem.querySelector('.message-edit-textarea');
    textarea.value = 'new durable content';

    const saveButton = messageItem.querySelector('.message-edit-controls button');
    await saveButton.onclick();

    assert.equal(watcherRestarts, 1);
    assert.equal(durableWrites.length, 1);
    assert.equal(durableWrites[0][0].content, 'new durable content');
    assert.equal(history[0].content, 'new durable content');
    assert.equal(message.content, 'new durable content');
    assert.equal(renderedContent, 'new durable content');
    assert.equal(messageItem.classList.contains('message-item-editing'), false);
    assert.ok(toasts.some(toast => toast.type === 'success'));
    assert.equal(toasts.some(toast => toast.type === 'error'), false);
    dom.window.close();
});

test('editing survives deletion of another message and replacement of the history array', async () => {
    const dom = await setupContextMenuDom(`<!doctype html><div class="message-item">
        <div class="md-content">target content</div>
    </div>`);

    let history = [
        { id: 'deleted-before-save', role: 'assistant', content: 'remove me' },
        { id: 'edit-target', role: 'user', content: 'target content' },
    ];
    const staleMenuMessage = history[1];
    const durableWrites = [];
    const toasts = [];
    let renderedContent = null;

    dom.window.__messageEditTestApi.initializeContextMenu({
        electronAPI: {},
        markedInstance: { parse: value => value },
        uiHelper: {
            autoResizeTextarea() {},
            showToastNotification(messageText, type) { toasts.push({ message: messageText, type }); },
        },
        historyMutationAuthority: {
            mutate: async (_target, mutator) => {
                const nextHistory = mutator(history);
                history = nextHistory;
                durableWrites.push(JSON.parse(JSON.stringify(nextHistory)));
                return {
                    history: nextHistory,
                    mutatedMessage: nextHistory.find(m => m.id === staleMenuMessage.id)
                };
            }
        },
        currentChatHistoryRef: {
            get: () => history,
            set: next => { history = [...next]; },
        },
        currentSelectedItemRef: {
            get: () => ({ id: 'group-1', type: 'group', config: {} }),
        },
        currentTopicIdRef: { get: () => 'topic-1' },
        chatRepository: {
            saveHistory: async (_itemId, _type, _topicId, nextHistory) => {
                durableWrites.push(JSON.parse(JSON.stringify(nextHistory)));
                return { success: true };
            },
        },
    }, {
        updateMessageContent: (id, text) => {
            renderedContent = text;
        },
    });

    const messageItem = dom.window.document.querySelector('.message-item');
    dom.window.__messageEditTestApi.toggleEditMode(messageItem, staleMenuMessage);

    // Simulate an external action (like a stream deletion or sync) replacing the history array
    history = [
        { id: 'edit-target', role: 'user', content: 'target content' },
    ];

    const textarea = messageItem.querySelector('.message-edit-textarea');
    textarea.value = 'updated target content';

    const saveButton = messageItem.querySelector('.message-edit-controls button');
    await saveButton.onclick();

    assert.equal(durableWrites.length, 1);
    assert.equal(durableWrites[0].length, 1);
    assert.equal(durableWrites[0][0].id, 'edit-target');
    assert.equal(durableWrites[0][0].content, 'updated target content');
    assert.equal(history[0].content, 'updated target content');
    assert.equal(staleMenuMessage.content, 'updated target content');
    assert.equal(renderedContent, 'updated target content');
    assert.equal(messageItem.classList.contains('message-item-editing'), false);
    assert.ok(toasts.some(toast => toast.type === 'success'));
    assert.equal(toasts.some(toast => toast.type === 'error' || toast.type === 'warning'), false);
    dom.window.close();
});

test('a visible edited bubble is restored when a concurrent history snapshot temporarily omits it', async () => {
    const dom = await setupContextMenuDom(`<!doctype html><div id="chatMessages">
        <div class="message-item" data-message-id="before"><div class="md-content">before</div></div>
        <div class="message-item" data-message-id="edit-target"><div class="md-content">target content</div></div>
        <div class="message-item" data-message-id="after"><div class="md-content">after</div></div>
    </div>`);

    const staleBubbleMessage = {
        id: 'edit-target',
        role: 'user',
        content: 'target content',
        timestamp: 2,
    };
    let history = [
        { id: 'before', role: 'assistant', content: 'before', timestamp: 1 },
        { id: 'after', role: 'assistant', content: 'after', timestamp: 3 },
    ];
    let committedHistory = null;
    const toasts = [];
    const chatMessagesDiv = dom.window.document.getElementById('chatMessages');

    dom.window.__messageEditTestApi.initializeContextMenu({
        chatMessagesDiv,
        electronAPI: {},
        markedInstance: { parse: value => value },
        uiHelper: {
            autoResizeTextarea() {},
            showToastNotification(messageText, type) { toasts.push({ message: messageText, type }); },
        },
        historyMutationAuthority: {
            mutate: async (_target, mutator) => {
                const nextHistory = mutator(history);
                history = nextHistory;
                committedHistory = JSON.parse(JSON.stringify(nextHistory));
                return {
                    history: nextHistory,
                    mutatedMessage: nextHistory.find(m => m.id === staleBubbleMessage.id)
                };
            }
        },
        currentChatHistoryRef: {
            get: () => history,
            set: next => { history = [...next]; },
        },
        currentSelectedItemRef: {
            get: () => ({ id: 'group-1', type: 'group', config: {} }),
        },
        currentTopicIdRef: { get: () => 'topic-1' },
        chatRepository: {
            saveHistory: async (_itemId, _type, _topicId, nextHistory) => {
                committedHistory = JSON.parse(JSON.stringify(nextHistory));
                return { success: true };
            },
        },
    }, {
        updateMessageContent: (id, text) => {
            const contentDiv = dom.window.document.querySelector('.message-item[data-message-id="edit-target"] .md-content');
            if (contentDiv) contentDiv.textContent = text;
        },
    });

    const targetItem = dom.window.document.querySelector('.message-item[data-message-id="edit-target"]');
    dom.window.__messageEditTestApi.toggleEditMode(targetItem, staleBubbleMessage);

    const textarea = targetItem.querySelector('.message-edit-textarea');
    textarea.value = 'restored concurrent target content';

    const saveButton = targetItem.querySelector('.message-edit-controls button');
    await saveButton.onclick();

    assert.ok(committedHistory, 'history must be saved');
    assert.equal(committedHistory.length, 3);
    assert.deepEqual(committedHistory.map(entry => entry.id), ['before', 'edit-target', 'after']);
    assert.equal(committedHistory[1].content, 'restored concurrent target content');
    assert.equal(history.length, 3);
    assert.deepEqual(history.map(entry => entry.id), ['before', 'edit-target', 'after']);
    assert.equal(history[1].content, 'restored concurrent target content');

    const editedBubble = dom.window.document.querySelector('.message-item[data-message-id="edit-target"]');
    assert.ok(editedBubble, 'edited bubble must be present in DOM');
    assert.equal(editedBubble.classList.contains('message-item-editing'), false);
    assert.equal(editedBubble.querySelector('.md-content').textContent, 'restored concurrent target content');
    assert.ok(toasts.some(toast => toast.type === 'success'));
    assert.equal(toasts.some(toast => toast.type === 'error' || toast.type === 'warning'), false);
    dom.window.close();
});

// 用真实的历史事务权威：提交后的历史是冻结的，和正式运行一致
async function setupDurableEdit(durable, { save = async () => {} } = {}) {
    const { createChatHistoryMutationAuthority } = await import('../modules/chat/chatHistoryMutationAuthority.js');
    const dom = await setupContextMenuDom(`<!doctype html><div id="chatMessages">${durable.map(message =>
        `<div class="message-item" data-message-id="${message.id}"><div class="md-content">${message.content}</div></div>`).join('')}</div>`);
    const { document } = dom.window;
    const authority = createChatHistoryMutationAuthority({ repository: {
        getHistory: async () => structuredClone(durable),
        saveHistory: async (_itemId, _type, _topicId, next) => {
            await save();
            durable = structuredClone(next);
            return { success: true };
        },
    } });
    let history = structuredClone(durable);
    let topicId = 'topic-1';
    let lease = { success: true, token: 'lease' };
    const toasts = [];
    const copied = [];
    Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text); } } });
    const api = dom.window.__messageEditTestApi;
    api.initializeContextMenu({
        chatMessagesDiv: document.getElementById('chatMessages'),
        electronAPI: { watcherBegin: async () => lease, watcherStart: async () => ({ success: true }) },
        markedInstance: { parse: value => value },
        uiHelper: { autoResizeTextarea() {}, showToastNotification(message, type) { toasts.push({ message, type }); } },
        historyMutationAuthority: authority,
        currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
        currentSelectedItemRef: { get: () => ({ id: 'agent-1', type: 'agent', config: { agentDataPath: 'C:\\dummy' } }) },
        currentTopicIdRef: { get: () => topicId },
    }, {
        updateMessageContent(id, text) {
            const bubble = document.querySelector(`[data-message-id="${id}"] .md-content`);
            if (bubble) bubble.textContent = text;
        },
    });
    const item = document.querySelector('.message-item');
    return {
        dom, authority, item, toasts, copied,
        scope: { itemId: 'agent-1', itemType: 'agent', topicId: 'topic-1' },
        text: () => item.querySelector('.md-content').textContent,
        editor: () => item.querySelector('.message-edit-textarea'),
        history: () => history,
        setHistory: next => { history = next; },
        durable: () => durable,
        switchTopic: id => { topicId = id; },
        setLease: value => { lease = value; },
        // 和右键菜单一样，每次从当前历史取消息
        edit(text) {
            api.toggleEditMode(item, history.find(message => message.id === item.dataset.messageId));
            this.editor().value = text;
            return item.querySelector('.message-edit-controls button').onclick();
        },
    };
}

test('编辑保存点下即生效，存盘在后；同一条可以连续编辑，后面的操作能等到全部存完', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const fixture = await setupDurableEdit([{ id: 'm1', role: 'user', content: '原文' }], { save: () => gate });
    const first = fixture.edit('第一次');
    assert.equal(fixture.editor(), null);
    assert.equal(fixture.text(), '第一次');
    assert.equal(fixture.history()[0].content, '第一次');
    assert.equal(fixture.durable()[0].content, '原文');

    const second = fixture.edit('第二次');
    assert.equal(fixture.text(), '第二次');
    let settled = null;
    const waiting = fixture.authority.settled(fixture.scope).then(value => { settled = value; });
    fixture.setHistory([...fixture.history(), { id: 'm2', role: 'user', content: '刚发的' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, null);
    release();
    await Promise.all([first, second, waiting]);
    assert.equal(settled, true);
    assert.equal(fixture.durable()[0].content, '第二次');
    // 只换这一条，不能把存盘期间新增的消息冲掉
    assert.deepEqual(fixture.history().map(message => message.content), ['第二次', '刚发的']);

    // 历史已换成冻结的提交结果，再编辑一次也要成功
    assert.equal(Object.isFrozen(fixture.history()[0]), true);
    assert.equal(await fixture.edit('第三次'), true);
    assert.equal(fixture.durable()[0].content, '第三次');
    assert.equal(fixture.editor(), null);
    assert.equal(fixture.toasts.some(toast => toast.type === 'error'), false);
    fixture.dom.window.close();
});

test('编辑没存成：恢复原内容，带着改过的文字重新打开编辑框；已切走话题时交给剪贴板', async () => {
    const fixture = await setupDurableEdit([{ id: 'm1', role: 'user', content: '原文' }], {
        save: async () => { throw new Error('磁盘已满'); },
    });
    const saving = fixture.edit('改过的');
    assert.equal(fixture.text(), '改过的');
    assert.equal(await fixture.authority.settled(fixture.scope), false);
    assert.equal(await saving, false);
    assert.equal(fixture.editor().value, '改过的');
    assert.equal(fixture.history()[0].content, '原文');
    assert.match(fixture.toasts.at(-1).message, /编辑保存失败: 磁盘已满/);
    fixture.item.querySelectorAll('.message-edit-controls button')[1].onclick(); // 取消
    assert.equal(fixture.text(), '原文');

    const leaving = fixture.edit('切走前改的');
    fixture.switchTopic('topic-2');
    fixture.setHistory([{ id: 'other', role: 'user', content: '别的话题' }]);
    fixture.item.remove();
    assert.equal(await leaving, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.copied, ['切走前改的']);
    assert.deepEqual(fixture.history().map(message => message.id), ['other']);
    fixture.dom.window.close();
});

test('编辑保存后立刻切走话题仍存进原话题；期间重读到旧内容也会换成新的', async () => {
    const fixture = await setupDurableEdit([{ id: 'm1', role: 'user', content: '原文' }]);
    fixture.setLease({ success: false, stale: true }); // 监听已被新话题接管
    const leaving = fixture.edit('切走前改的');
    fixture.switchTopic('topic-2');
    const other = [{ id: 'other', role: 'user', content: '别的话题' }];
    fixture.setHistory(other);
    assert.equal(await leaving, true);
    assert.equal(fixture.durable()[0].content, '切走前改的');
    assert.equal(fixture.history(), other);

    fixture.switchTopic('topic-1');
    fixture.setHistory(structuredClone(fixture.durable()));
    const saving = fixture.edit('再改一次');
    fixture.setHistory(structuredClone(fixture.durable())); // 存盘前的文件同步
    fixture.item.querySelector('.md-content').textContent = '切走前改的';
    await saving;
    assert.equal(fixture.history()[0].content, '再改一次');
    assert.equal(fixture.text(), '再改一次');
    fixture.dom.window.close();
});
