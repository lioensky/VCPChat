import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
    mountSideChatSurface,
    createSideChatSurfaceOwner
} from '../modules/renderer/sideChatSurfaceOwner.js';
import { installMainComposer } from './helpers/main-composer.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const loaded = container => waitFor(() => !container.querySelector('.side-chat-send-btn').disabled, { message: 'side chat history did not load' });

function createMockChatCapabilities() {
    let sentRequest = null;
    let cancelCalled = false;
    let currentHistory = [];

    const mockRepository = {
        async getHistory(itemId, itemType, topicId) {
            return currentHistory;
        },
        async saveHistory() {
            return { success: true };
        }
    };

    const mockCreateRenderer = ({ root, mode, conversation, handleSendMessage }) => {
        let rendererDisposed = false;
        return {
            renderer: {
                async renderHistory(history) {
                    currentHistory = history;
                },
                async dispose() {
                    rendererDisposed = true;
                }
            },
            conversation: {
                selectedItemRef: { get: () => conversation.selectedItem },
                topicIdRef: { get: () => conversation.topicId },
                historyRef: { get: () => currentHistory, set: (h) => { currentHistory = h; } },
                replaceHistory: (h) => { currentHistory = h; },
                dispose: () => {}
            },
            dispose: async () => {
                rendererDisposed = true;
            }
        };
    };

    const mockManager = {
        async sendMessage(request) {
            sentRequest = request;
            let cancelled = false;
            const op = {
                cancel: async (reason) => {
                    cancelled = true;
                    cancelCalled = true;
                    return true;
                }
            };
            request.onOperation?.(op);
            // Simulate short completion
            if (cancelled) {
                return { terminal: { event: { type: 'cancelled' } } };
            }
            return { terminal: { event: { type: 'completed' } } };
        }
    };

    return {
        repository: mockRepository,
        createRenderer: mockCreateRenderer,
        manager: mockManager,
        getSentRequest: () => sentRequest,
        wasCancelCalled: () => cancelCalled,
        setHistory: (h) => { currentHistory = h; }
    };
}

test('mountSideChatSurface builds shell, loads history, and transitions to ready', async () => {
    const dom = new JSDOM('<div id="sideContainer"></div>');
    const container = dom.window.document.getElementById('sideContainer');
    const caps = createMockChatCapabilities();

    const descriptor = {
        id: 'chat-test-1',
        title: '测试侧边聊天',
        parent: { itemId: 'agent-1', topicId: 'topic-parent', name: 'Agent One' },
        child: { itemId: 'agent-1', topicId: 'topic-child-1' },
        contextMode: 'references-only',
        model: 'test-model'
    };

    const handle = await mountSideChatSurface(container, {
        descriptor,
        chatCapabilities: caps
    });

    assert.ok(handle);
    assert.equal(handle.descriptor.id, 'chat-test-1');

    // Check DOM elements
    const titleEl = container.querySelector('.side-chat-topic-title');
    assert.equal(titleEl.textContent, '测试侧边聊天');

    const textarea = container.querySelector('.side-chat-textarea');
    assert.ok(textarea);

    const sendBtn = container.querySelector('.side-chat-send-btn');
    assert.ok(sendBtn);

    await loaded(container);

    const statusText = container.querySelector('.side-chat-status-text');
    assert.equal(statusText.textContent, '', 'no always-on status text');
    assert.equal(textarea.disabled, false);

    await handle.dispose();
    dom.window.close();
});

test('submitting side chat formats reference cards and dispatches message', async () => {
    const dom = new JSDOM('<div id="sideContainer"></div>');
    const container = dom.window.document.getElementById('sideContainer');
    const caps = createMockChatCapabilities();

    const descriptor = {
        id: 'chat-test-2',
        title: '侧聊引用测试',
        parent: { itemId: 'agent-1', topicId: 'topic-parent', name: 'Agent One' },
        child: { itemId: 'agent-1', topicId: 'topic-child-2' },
        contextMode: 'references-only',
        model: 'test-model'
    };

    const handle = await mountSideChatSurface(container, {
        descriptor,
        chatCapabilities: caps
    });

    await loaded(container);

    // Add reference
    handle.addReference({ id: 'ref-1', text: 'function calculate() { return 42; }', sourceMessageId: 'm1' });
    assert.equal(handle.getReferences().length, 1);

    const refCard = container.querySelector('.side-chat-reference-box');
    assert.ok(refCard);
    assert.ok(refCard.textContent.includes('function calculate()'));

    // Input text and submit
    const textarea = container.querySelector('.side-chat-textarea');
    textarea.value = '解释这段代码';
    const form = container.querySelector('form');
    form.requestSubmit();

    const sent = await waitFor(() => caps.getSentRequest());
    await waitFor(() => !form.hasAttribute('aria-busy'));
    assert.ok(sent.content.includes('function calculate()'));
    assert.ok(sent.content.includes('解释这段代码'));

    // References cleared after successful submission
    assert.equal(handle.getReferences().length, 0);

    await handle.dispose();
    dom.window.close();
});

test('createSideChatSurfaceOwner wraps mountTab provider contract', async () => {
    const dom = new JSDOM('<div id="tabContainer"></div>');
    const container = dom.window.document.getElementById('tabContainer');
    const caps = createMockChatCapabilities();

    const owner = createSideChatSurfaceOwner({ chatCapabilities: caps });
    assert.equal(typeof owner.mountTab, 'function');

    const descriptor = {
        id: 'chat-test-3',
        title: 'Provider Test',
        parent: { itemId: 'agent-1', topicId: 'topic-p' },
        child: { itemId: 'agent-1', topicId: 'topic-c' },
        contextMode: 'references-only',
        model: 'test-model'
    };

    const handle = await owner.mountTab(descriptor, container);
    assert.ok(handle);
    const closeRes = await handle.requestClose();
    assert.equal(closeRes.closed, true);

    await handle.dispose();
    assert.equal(container.children.length, 0);
    dom.window.close();
});

test('mountSideChatSurface keeps a minimal composer and offers send-to-main on assistant messages', async () => {
    let autoResized = false;
    const dom = new JSDOM(`
        <div>
            <textarea id="messageInput"></textarea>
            <div id="sideContainer"></div>
        </div>
    `);
    const doc = dom.window.document;
    const container = doc.getElementById('sideContainer');
    const mainInput = doc.getElementById('messageInput');

    const toasts = [];
    const uiHelper = {
        showToastNotification: (msg, type) => { toasts.push({ msg, type }); },
        autoResizeTextarea: (el) => { if (el === mainInput) autoResized = true; }
    };
    const caps = { ...createMockChatCapabilities(), uiHelper };
    installMainComposer(dom.window, { uiHelper, selectedItem: () => ({ id: 'agent-1' }), topicId: () => 'topic-parent' });

    const parentSnapshot = [
        { id: 'p1', role: 'user', content: 'What is Python?' },
        { id: 'p2', role: 'assistant', content: 'Python is a high-level programming language.' }
    ];

    const descriptor = {
        id: 'chat-test-p1',
        title: 'P1 Context Side Chat',
        parent: { itemId: 'agent-1', topicId: 'topic-parent', name: 'Master Agent' },
        child: { itemId: 'agent-1', topicId: 'topic-child-p1' },
        contextMode: 'parent-snapshot',
        model: 'test-model',
        parentSnapshot
    };

    const handle = await mountSideChatSurface(container, {
        descriptor,
        chatCapabilities: caps
    });

    // 1. The composer offers the main composer's tools, each with an accessible name
    assert.ok(container.querySelector('.side-chat-model-picker-btn'));
    assert.ok(container.querySelector('.side-chat-send-btn').getAttribute('aria-label'));
    assert.ok(container.querySelector('.side-chat-attach-btn').getAttribute('aria-label'));
    assert.ok(container.querySelector('.side-chat-emoticon-btn').getAttribute('aria-label'));

    // 2. The inherited snapshot still feeds the model
    assert.equal(handle.descriptor.parentSnapshot.length, 2);

    // 3. Check send-to-main action on assistant message
    const msgContainer = container.querySelector('.side-chat-messages-container');
    const assistantMsg = doc.createElement('div');
    assistantMsg.className = 'message-item assistant';
    const contentDiv = doc.createElement('div');
    contentDiv.className = 'md-content';
    contentDiv.textContent = 'Here is the recommended algorithm solution.';
    assistantMsg.appendChild(contentDiv);
    msgContainer.appendChild(assistantMsg);
    await loaded(container);

    contentDiv.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    const sendBtn = doc.querySelector('#chatContextMenu [data-side-chat-action="send-to-main"]');
    assert.ok(sendBtn, 'Assistant context menu should offer send-to-main');

    sendBtn.click();
    assert.equal(doc.getElementById('chatContextMenu'), null, 'Menu closes after an action');
    assert.equal(mainInput.value, 'Here is the recommended algorithm solution.');
    assert.equal(autoResized, true, 'autoResizeTextarea should be called on mainInput');
    assert.equal(toasts.at(-1)?.type, 'success');

    await handle.dispose();
    dom.window.close();
});

test('side chat attaches picked files to the next send and clears them', async () => {
    const dom = new JSDOM('<div id="sideContainer"></div>');
    const container = dom.window.document.getElementById('sideContainer');
    const picks = [];
    let previewed = null;
    const caps = {
        ...createMockChatCapabilities(),
        electronAPI: {
            async selectFilesToSend(agentId, topicId) {
                picks.push([agentId, topicId]);
                return {
                    success: true,
                    attachments: [
                        { name: 'a.txt', type: 'text/plain', size: 3, internalPath: 'file:///a.txt' },
                        { name: 'bad.bin', error: 'too large' }
                    ]
                };
            }
        },
        uiHelper: {
            showToastNotification() {},
            updateAttachmentPreview(files) { previewed = files.map(f => f.originalName); }
        }
    };
    const descriptor = {
        id: 'chat-attach',
        title: 'Attach',
        parent: { itemId: 'agent-1', topicId: 'topic-parent', name: 'Agent' },
        child: { itemId: 'agent-1', topicId: 'topic-child-attach' },
        contextMode: 'references-only',
        model: 'test-model'
    };
    const handle = await mountSideChatSurface(container, { descriptor, chatCapabilities: caps });
    const attachBtn = container.querySelector('.side-chat-attach-btn');
    await waitFor(() => !attachBtn.disabled, { message: 'enabled once history is loaded' });
    assert.equal(handle.isBusy(), false, 'an idle side chat may sleep');
    attachBtn.click();
    await waitFor(() => previewed, { message: 'picked files are previewed' });
    assert.equal(handle.isBusy(), true, 'picked files are not saved anywhere, so the view must not sleep with them');
    assert.deepEqual(picks, [['agent-1', 'topic-child-attach']]);
    assert.deepEqual(previewed, ['a.txt']);
    assert.equal(container.querySelector('.side-chat-attachment-preview').hidden, false);

    // A file alone is enough to send
    container.querySelector('.side-chat-composer').requestSubmit();
    const sent = await waitFor(() => caps.getSentRequest());
    await waitFor(() => previewed?.length === 0);
    assert.equal(sent.attachments.length, 1);
    assert.equal(sent.attachments[0].localPath, 'file:///a.txt');
    assert.deepEqual(previewed, []);
    assert.equal(container.querySelector('.side-chat-attachment-preview').hidden, true);

    await handle.dispose();
    dom.window.close();
});

test('side chat takes pasted and dropped files as attachments and leaves text paste alone', async () => {
    const dom = new JSDOM('<div id="sideContainer"></div>');
    const container = dom.window.document.getElementById('sideContainer');
    const drops = [];
    let previewed = null;
    const caps = {
        ...createMockChatCapabilities(),
        electronAPI: {
            async handleFileDrop(agentId, topicId, files) {
                drops.push([agentId, topicId, files.map(f => [f.name, f.type, f.data.length])]);
                return files.map(f => ({ success: true, attachment: { name: f.name, type: f.type, size: f.size, internalPath: `file:///${f.name}` } }));
            }
        },
        uiHelper: {
            showToastNotification() {},
            updateAttachmentPreview(files) { previewed = files.map(f => f.originalName); }
        }
    };
    const descriptor = {
        id: 'chat-paste',
        title: 'Paste',
        parent: { itemId: 'agent-1', topicId: 'topic-parent', name: 'Agent' },
        child: { itemId: 'agent-1', topicId: 'topic-child-paste' },
        contextMode: 'references-only',
        model: 'test-model'
    };
    const handle = await mountSideChatSurface(container, { descriptor, chatCapabilities: caps });
    await waitFor(() => !container.querySelector('.side-chat-attach-btn').disabled, { message: 'enabled once history is loaded' });
    const file = (name, type) => ({ name, type, size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer });
    const fire = (target, type, key, data) => {
        const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, key, { value: data });
        target.dispatchEvent(event);
        return event;
    };

    // a screenshot in the clipboard becomes an attachment of the side topic
    const textarea = container.querySelector('.side-chat-textarea');
    const pasted = fire(textarea, 'paste', 'clipboardData', { items: [{ kind: 'file', getAsFile: () => file('image.png', 'image/png') }] });
    assert.equal(pasted.defaultPrevented, true);
    await waitFor(() => previewed?.length === 1, { message: 'pasted image is previewed' });
    assert.deepEqual(drops, [['agent-1', 'topic-child-paste', [['image.png', 'image/png', 2]]]]);

    // plain text keeps the browser's own paste
    const text = fire(textarea, 'paste', 'clipboardData', { items: [{ kind: 'string', type: 'text/plain' }] });
    assert.equal(text.defaultPrevented, false);

    // a file dropped anywhere on the side chat is attached too
    const area = container.querySelector('.side-chat-messages-container') || container.firstElementChild;
    const transfer = { types: ['Files'], files: [file('notes.txt', 'text/plain')], dropEffect: 'none' };
    assert.equal(fire(area, 'dragover', 'dataTransfer', transfer).defaultPrevented, true);
    assert.equal(fire(area, 'drop', 'dataTransfer', transfer).defaultPrevented, true);
    await waitFor(() => previewed?.length === 2, { message: 'dropped file is previewed' });
    assert.deepEqual(previewed, ['image.png', 'notes.txt']);

    container.querySelector('.side-chat-composer').requestSubmit();
    const sent = await waitFor(() => caps.getSentRequest());
    assert.deepEqual(sent.attachments.map(a => a.localPath), ['file:///image.png', 'file:///notes.txt']);

    await handle.dispose();
    dom.window.close();
});

test('side chat message context menu offers per-role actions and deletes through the side renderer', async () => {
    const dom = new JSDOM('<div id="sideContainer"></div>');
    const doc = dom.window.document;
    const container = doc.getElementById('sideContainer');
    const removed = [];
    let writes = 0;
    const base = createMockChatCapabilities();
    base.setHistory([
        { id: 'u1', role: 'user', content: 'raw question' },
        { id: 'a1', role: 'assistant', content: 'raw answer' }
    ]);
    const caps = {
        ...base,
        repository: { ...base.repository, async saveHistory() { writes += 1; return { success: true }; } },
        createRenderer(options) {
            const owned = base.createRenderer(options);
            owned.renderer.removeMessageById = (id, save) => removed.push([id, save]);
            return owned;
        },
        uiHelper: {
            showToastNotification() {},
            showConfirmDialog: async () => true
        }
    };
    const descriptor = {
        id: 'chat-menu',
        title: 'Menu',
        parent: { itemId: 'agent-1', topicId: 'topic-parent' },
        child: { itemId: 'agent-1', topicId: 'topic-child-menu' },
        contextMode: 'blank',
        model: 'test-model'
    };
    const handle = await mountSideChatSurface(container, { descriptor, chatCapabilities: caps });
    await loaded(container);

    const list = container.querySelector('.side-chat-messages-container');
    list.insertAdjacentHTML('beforeend',
        '<div class="message-item user" data-message-id="u1"><div class="md-content">rendered question</div></div>'
        + '<div class="message-item assistant" data-message-id="a1"><div class="md-content">rendered answer</div></div>');
    const openMenu = (sel) => {
        list.querySelector(`${sel} .md-content`).dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
        return [...doc.querySelectorAll('#chatContextMenu [data-side-chat-action]')].map(el => el.dataset.sideChatAction);
    };

    const userActions = openMenu('.message-item.user');
    assert.ok(userActions.includes('copy') && userActions.includes('edit-again') && userActions.includes('delete'));
    assert.ok(!userActions.includes('send-to-main'), 'Questions are not filled into the main chat');
    doc.querySelector('[data-side-chat-action="edit-again"]').click();
    assert.equal(container.querySelector('.side-chat-textarea').value, 'raw question', 'Edit-again uses the raw text');

    const assistantActions = openMenu('.message-item.assistant');
    assert.ok(assistantActions.includes('send-to-main') && assistantActions.includes('delete'));
    assert.ok(!assistantActions.includes('edit-again'));
    doc.querySelector('[data-side-chat-action="delete"]').click();
    await waitFor(() => removed.length === 1);
    assert.deepEqual(removed, [['a1', false]], 'the side action saves first; renderer removal must not start another save');
    assert.equal(writes, 1, 'one save per deletion');

    openMenu('.message-item.assistant');
    await handle.dispose();
    assert.equal(doc.getElementById('chatContextMenu'), null, 'Dispose closes an open side menu');
    dom.window.close();
});

test('side chat edits a message in place and regenerates an answer with the side model', async () => {
    const dom = new JSDOM('<div id="sideContainer"></div>');
    const doc = dom.window.document;
    const container = doc.getElementById('sideContainer');
    const removed = [];
    const saved = [];
    const rerendered = [];
    const base = createMockChatCapabilities();
    base.setHistory([
        { id: 'u1', role: 'user', content: 'first question', attachments: [{ name: 'a.txt', type: 'text/plain', size: 3, src: 'file:///a.txt' }] },
        { id: 'a1', role: 'assistant', content: 'first answer' }
    ]);
    const caps = {
        ...base,
        repository: {
            getHistory: async () => [
                { id: 'u1', role: 'user', content: 'first question', attachments: [{ name: 'a.txt', type: 'text/plain', size: 3, src: 'file:///a.txt' }] },
                { id: 'a1', role: 'assistant', content: 'first answer' }
            ],
            async saveHistory(itemId, itemType, topicId, history) {
                saved.push([topicId, history.map(m => m.id)]);
                return { success: true };
            }
        },
        createRenderer(options) {
            const owned = base.createRenderer(options);
            owned.renderer.removeMessageById = (id, save) => removed.push([id, save]);
            owned.renderer.updateMessageContent = (id, text) => rerendered.push([id, text]);
            return owned;
        },
        uiHelper: { showToastNotification() {} }
    };
    const descriptor = {
        id: 'chat-edit',
        title: 'Edit',
        parent: { itemId: 'agent-1', topicId: 'topic-parent' },
        child: { itemId: 'agent-1', topicId: 'topic-child-edit' },
        contextMode: 'blank',
        model: 'test-model'
    };
    const handle = await mountSideChatSurface(container, { descriptor, chatCapabilities: caps });
    await loaded(container);

    const list = container.querySelector('.side-chat-messages-container');
    list.insertAdjacentHTML('beforeend',
        '<div class="message-item user" data-message-id="u1"><div class="details-and-bubble-wrapper"><div class="md-content">first question</div></div></div>'
        + '<div class="message-item assistant" data-message-id="a1"><div class="details-and-bubble-wrapper"><div class="md-content">first answer</div></div></div>');
    const menuAction = (sel, action) => {
        list.querySelector(`${sel} .md-content`).dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
        return doc.querySelector(`#chatContextMenu [data-side-chat-action="${action}"]`);
    };

    // Edit: textarea replaces the bubble, Escape cancels, save writes the side topic and re-renders
    menuAction('.message-item.assistant', 'edit').click();
    const item = list.querySelector('.message-item.assistant');
    let input = item.querySelector('.message-edit-textarea');
    assert.ok(input, 'an editor opens in place');
    assert.equal(input.value, 'first answer');
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(item.querySelector('.message-edit-textarea'), null);
    assert.equal(saved.length, 0, 'Cancel does not save');

    menuAction('.message-item.assistant', 'edit').click();
    input = item.querySelector('.message-edit-textarea');
    input.value = 'edited answer';
    item.querySelector('[data-side-chat-edit="save"]').click();
    await waitFor(() => rerendered.length === 1);
    assert.deepEqual(saved.at(-1), ['topic-child-edit', ['u1', 'a1']]);
    assert.deepEqual(rerendered, [['a1', 'edited answer']]);
    assert.equal(item.querySelector('.message-edit-textarea'), null, 'the editor closes after saving');

    // Regenerate: drops the question and answer, then resends the question with its attachments
    assert.equal(menuAction('.message-item.user', 'regenerate'), null, 'Questions have no regenerate');
    menuAction('.message-item.assistant', 'regenerate').click();
    const sent = await waitFor(() => caps.getSentRequest());
    // 旧问答由新提问落盘时一并换掉，在那之前不写磁盘
    assert.equal(saved.length, 1);
    assert.deepEqual(sent.replacedMessageIds, ['u1', 'a1']);
    assert.deepEqual(removed, [['u1', false], ['a1', false]], 'renderer removal must not save');
    assert.equal(sent.content, 'first question');
    assert.equal(sent.attachments.length, 1);
    assert.equal(sent.attachments[0].localPath, 'file:///a.txt');

    await handle.dispose();
    dom.window.close();
});

test('the side chat surface hangs under the view scope the controller passes and is torn down with it', async () => {
    const { createSidePaneRootScope } = await import('../modules/ui-system/side-pane/side-pane-occurrence.js');
    const { defineChatTabType } = await import('../modules/ui-system/side-pane/tab-types/chat.js');
    const dom = new JSDOM('<div id="tabContainer"></div>');
    const container = dom.window.document.getElementById('tabContainer');
    const caps = createMockChatCapabilities();
    let rendererDisposed = 0;
    const createRenderer = caps.createRenderer;
    caps.createRenderer = options => {
        const owned = createRenderer(options);
        return { ...owned, dispose: async () => { rendererDisposed += 1; await owned.dispose(); } };
    };
    const owner = createSideChatSurfaceOwner({ chatCapabilities: caps });
    // 标签类型把控制器给的挂载上下文原样交给 provider
    const tabType = defineChatTabType({ provider: owner });
    const view = createSidePaneRootScope(null, 'test-view');
    const descriptor = {
        id: 'chat-scope-1',
        title: 'Scope Test',
        parent: { itemId: 'agent-1', topicId: 'topic-p' },
        child: { itemId: 'agent-1', topicId: 'topic-scope' },
        contextMode: 'references-only',
        model: 'test-model'
    };
    const handle = await tabType.provider.mountTab({ descriptor }, container, { scope: view });
    assert.ok(container.children.length > 0);

    // 控制器只释放 view scope：对话面板一样被拆掉
    await view.dispose('dormant');
    assert.equal(container.children.length, 0);
    assert.equal(rendererDisposed, 1);

    // 之后再调 dispose 不会重复拆
    await handle.dispose();
    assert.equal(rendererDisposed, 1);
    dom.window.close();
});

// 刷新后重开：上一条回复仍由应用收着，界面只看状态。
function pendingRunCaps(controls = []) {
    const caps = createMockChatCapabilities(), calls = [];
    let packet = null, loads = 0, seq = controls.length;
    const getHistory = caps.repository.getHistory;
    caps.repository.getHistory = async (...args) => { loads++; calls.push('load'); return getHistory(...args); };
    caps.electronAPI = {
        async subscribeChatStream(target, level) {
            calls.push(['subscribe', target, level]);
            return { type: 'snapshot', subscriptionId: 's1', operationId: 'op', messageId: 'r1', generation: 1, revision: 1, baseRevision: 0, control: controls.length, at: 0, text: '', preview: null, level, controls };
        },
        onChatStreamPacket(callback) { packet = callback; return () => { packet = null; }; },
        ackChatStream() {}, unsubscribeChatStream: id => calls.push(['unsubscribe', id]),
        interruptVcpRequest: async data => { calls.push(['interrupt', data]); return { success: true }; },
    };
    return { caps, calls, loads: () => loads, control: event => packet({ type: 'control', subscriptionId: 's1', operationId: 'op', generation: 1,
        events: [{ seq: ++seq, revision: seq + 1, at: 0, event }] }) };
}
const pendingDescriptor = { id: 'tab_pending', title: '续', model: 'gpt-4o', contextMode: 'references-only',
    parent: { itemId: 'agent_1', topicId: 'topic_p', name: '甲' }, child: { itemId: 'agent_1', topicId: 'sidechat_1_ab' } };

test('刷新后上一条回复仍在生成：显示停止、拦住发送，存上后重读历史', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const f = pendingRunCaps();
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        const form = container.querySelector('form'), stop = container.querySelector('.side-chat-stop-btn');
        await waitFor(() => form.hasAttribute('aria-busy'));
        assert.deepEqual(f.calls[0], ['subscribe', { itemType: 'agent', itemId: 'agent_1', topicId: 'sidechat_1_ab' }, 1], '先登记观察，再读历史');
        await waitFor(() => f.loads() === 1);
        assert.equal(stop.hidden, false);
        assert.equal(handle.isBusy(), true);
        stop.click();
        await waitFor(() => f.calls.some(([name]) => name === 'interrupt'));
        assert.deepEqual(f.calls.find(([name]) => name === 'interrupt')[1], { messageId: 'r1', closeLocal: true });
        f.control({ type: 'committed' });
        await waitFor(() => f.loads() === 2);
        assert.equal(form.hasAttribute('aria-busy'), false);
        assert.equal(stop.hidden, true);
        assert.ok(f.calls.some(([name]) => name === 'unsubscribe'));
    } finally { await handle.dispose(); dom.window.close(); }
});

test('上一条回复存上后先重读完历史再放开输入，期间提交不会冲掉提问', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const f = pendingRunCaps();
    let release = null, sent = 0;
    const send = f.caps.manager.sendMessage;
    f.caps.manager.sendMessage = request => { sent++; return send(request); };
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        const form = container.querySelector('form'), input = container.querySelector('textarea');
        const submit = () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => form.hasAttribute('aria-busy') && f.loads() === 1);
        const read = f.caps.repository.getHistory;
        f.caps.repository.getHistory = async (...args) => { await new Promise(resolve => { release = resolve; }); return read(...args); };
        input.value = '下一句';
        f.control({ type: 'committed' });
        await waitFor(() => release);
        submit();
        assert.deepEqual([sent, input.value, form.hasAttribute('aria-busy')], [0, '下一句', true]);
        release();
        await waitFor(() => !form.hasAttribute('aria-busy'));
        submit();
        await waitFor(() => sent === 1);
    } finally { release?.(); await handle.dispose(); dom.window.close(); }
});

test('刷新后上一条回复仍在生成时，消息按钮不把文字塞进输入框，也不能开分支', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const f = pendingRunCaps(), toasts = [];
    let click = null, forked = 0;
    const createRenderer = f.caps.createRenderer;
    f.caps.createRenderer = options => { click = options.handleSendMessage; return createRenderer(options); };
    f.caps.uiHelper = { showToastNotification: message => toasts.push(message) };
    f.caps.branchApi = { forkBranch: async () => { forked++; } };
    f.caps.setHistory([{ id: 'u1', role: 'user', content: '问' }]);
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        await waitFor(() => container.querySelector('form').hasAttribute('aria-busy') && f.loads() === 1);
        click('按钮文字');
        assert.equal(container.querySelector('textarea').value, '');
        assert.match(toasts[0], /正在处理上一条消息/);
        const list = container.querySelector('.side-chat-messages-container');
        list.insertAdjacentHTML('beforeend', '<div class="message-item user" data-message-id="u1"><div class="md-content">问</div></div>');
        list.querySelector('.md-content').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        dom.window.document.querySelector('[data-side-chat-action="fork-branch"]').click();
        await waitFor(() => toasts.length === 2);
        assert.match(toasts[1], /再开分支/);
        assert.equal(forked, 0);
    } finally { await handle.dispose(); dom.window.close(); }
});

test('还没查清上一条回复是否在生成时先不能发送，查清后放开', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const f = pendingRunCaps();
    let answer = null;
    f.caps.electronAPI.subscribeChatStream = () => new Promise(resolve => { answer = resolve; });
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        const form = container.querySelector('form');
        await waitFor(() => f.loads() === 1 && form.hasAttribute('aria-busy'));
        answer(null);
        await waitFor(() => !form.hasAttribute('aria-busy'));
        assert.equal(f.loads(), 2, '等待期间可能已经存上，重读一次');
    } finally { await handle.dispose(); dom.window.close(); }
});

// 内存与磁盘分开的仓储，保存带 expectedHistory 时按真实规则核对。
function diskCaps(initial) {
    const f = pendingRunCaps(), disk = { history: structuredClone(initial), beforeSave: null };
    let live = null;
    const createRenderer = f.caps.createRenderer;
    f.caps.createRenderer = options => {
        const owned = createRenderer(options);
        live = owned.conversation.historyRef;
        owned.renderer.updateMessageContent = () => {};
        owned.renderer.removeMessageById = id => live.set(live.get().filter(m => m.id !== id));
        return owned;
    };
    f.caps.repository.getHistory = async () => structuredClone(disk.history);
    f.caps.repository.saveHistory = async (_item, _type, _topic, history, options) => {
        disk.beforeSave?.();
        if (options?.expectedHistory && JSON.stringify(options.expectedHistory) !== JSON.stringify(disk.history)) {
            throw Object.assign(new Error('冲突'), { code: 'HISTORY_CONFLICT' });
        }
        disk.history = structuredClone(history);
        return { success: true };
    };
    f.caps.uiHelper = { showToastNotification() {}, showConfirmDialog: async () => true };
    return { ...f, disk, live: () => live.get().map(m => m.id) };
}
const q1 = { id: 'q1', role: 'user', content: '问' }, a1 = { id: 'r1', role: 'assistant', content: '答' };

test('上一条回复没存上时删除旧消息，不会抹掉随后补存的回复；补存后显示在原位置', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const old = { id: 'q0', role: 'user', content: '旧' };
    const f = diskCaps([old, q1]);
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        const form = container.querySelector('form');
        await waitFor(() => form.hasAttribute('aria-busy') && f.live().length === 2);
        f.control({ type: 'persist_failed', error: '磁盘已满' });
        await waitFor(() => !form.hasAttribute('aria-busy'));
        assert.equal(handle.hasActiveOperation(), true, '还没存上，退出前要提醒');
        // 恰好在删除保存的途中补存成功
        f.disk.beforeSave = () => { f.disk.beforeSave = null; f.disk.history.push(a1); };
        const list = container.querySelector('.side-chat-messages-container');
        list.insertAdjacentHTML('beforeend', '<div class="message-item user" data-message-id="q0"><div class="md-content">旧</div></div>');
        list.querySelector('.md-content').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        dom.window.document.querySelector('[data-side-chat-action="delete"]').click();
        await waitFor(() => !f.disk.history.some(m => m.id === 'q0'));
        assert.deepEqual(f.disk.history.map(m => m.id), ['q1', 'r1']);
        f.control({ type: 'committed' });
        await waitFor(() => f.live().includes('r1'));
        assert.deepEqual(f.live(), ['q1', 'r1']);
        await waitFor(() => !handle.hasActiveOperation());
    } finally { await handle.dispose(); dom.window.close(); }
});

test('没存上时接着提问：补存成功后等这一轮结束再并入，不打断、不丢未保存的内容', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const f = diskCaps([q1]);
    let finish = null, request = null, historyRef = null;
    const createRenderer = f.caps.createRenderer;
    f.caps.createRenderer = options => { const owned = createRenderer(options); historyRef = owned.conversation.historyRef; return owned; };
    f.caps.manager.sendMessage = async value => {
        request = value;
        historyRef.set([...historyRef.get(), { id: 'q2', role: 'user', content: value.content }, { id: 'a2', role: 'assistant', content: '二' }]);
        f.disk.history.push({ id: 'q2', role: 'user', content: value.content });
        await new Promise(resolve => { finish = resolve; });
        return { terminal: { event: { type: 'failed', outcome: { persistence: { error: new Error('磁盘已满') } } } } };
    };
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        const form = container.querySelector('form'), input = container.querySelector('textarea');
        await waitFor(() => form.hasAttribute('aria-busy') && f.live().length === 1);
        f.control({ type: 'persist_failed', error: '磁盘已满' });
        await waitFor(() => !form.hasAttribute('aria-busy'));
        input.value = '再问';
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => finish);
        assert.equal(request.keepConcurrentReply, true);
        f.disk.history = [q1, a1, f.disk.history[1]];
        f.control({ type: 'committed' });
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.deepEqual(f.live(), ['q1', 'q2', 'a2'], '生成期间不动画面');
        finish();
        await waitFor(() => f.live().includes('r1'));
        assert.deepEqual(f.live(), ['q1', 'r1', 'q2', 'a2']);
        assert.equal(handle.getUnsavedStatus().hasUnsavedChanges, true);
        assert.equal((await handle.retryPersistence()).ok, true);
        assert.deepEqual(f.disk.history.map(m => m.id), ['q1', 'r1', 'q2', 'a2']);
    } finally { finish?.(); await handle.dispose(); dom.window.close(); }
});

test('连续两条都没存上：编辑和删除不盖掉更早那条，它晚于后一条补存时也保得住', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const old = { id: 'q0', role: 'user', content: '旧' }, q2 = { id: 'q2', role: 'user', content: '再问' }, a2 = { id: 'r2', role: 'assistant', content: '二' };
    const f = diskCaps([old, q1, q2]), listeners = new Set();
    f.caps.electronAPI.onChatStreamPacket = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    f.caps.electronAPI.subscribeChatStream = async target => {
        const messageId = typeof target === 'string' ? target : 'r2';
        return { type: 'snapshot', subscriptionId: 'sub-' + messageId, operationId: 'op', messageId, generation: 1, revision: 1, baseRevision: 0, control: 1, at: 0,
            text: '', preview: null, level: 1, controls: [{ seq: 1, revision: 1, at: 0, event: { type: 'persist_failed' } }], ...(messageId === 'r2' ? { earlier: ['r1'] } : {}) };
    };
    const saved = id => [...listeners].forEach(listener => listener({ type: 'control', subscriptionId: 'sub-' + id, operationId: 'op', generation: 1,
        events: [{ seq: 2, revision: 2, at: 0, event: { type: 'committed' } }] }));
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        const form = container.querySelector('form'), list = container.querySelector('.side-chat-messages-container');
        const remove = async id => {
            list.insertAdjacentHTML('beforeend', `<div class="message-item user" data-message-id="${id}"><div class="md-content">x</div></div>`);
            list.querySelector(`[data-message-id="${id}"] .md-content`).dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            dom.window.document.querySelector('[data-side-chat-action="delete"]').click();
            await waitFor(() => !f.disk.history.some(m => m.id === id));
        };
        await waitFor(() => !form.hasAttribute('aria-busy') && f.live().length === 3);
        f.disk.history = [old, q1, q2, a2];
        saved('r2');
        await waitFor(() => f.live().includes('r2') && !form.hasAttribute('aria-busy'));
        assert.equal(handle.hasActiveOperation(), true, '更早那条还没存上');
        f.disk.beforeSave = () => { f.disk.beforeSave = null; f.disk.history = [old, q1, a1, q2, a2]; };
        await remove('q0');
        assert.deepEqual(f.disk.history.map(m => m.id), ['q1', 'r1', 'q2', 'r2']);
        saved('r1');
        await waitFor(() => f.live().includes('r1'));
        assert.deepEqual(f.live(), ['q1', 'r1', 'q2', 'r2']);
        await waitFor(() => !handle.hasActiveOperation());
        assert.equal(listeners.size, 0);
    } finally { await handle.dispose(); dom.window.close(); }
});

// 归宿主的侧聊：终稿由主进程写，界面的旧历史里可能没有它，或只有半截。
test('归宿主时删除、编辑、改附件都以磁盘为准，不抹掉主进程写的终稿，随后显示出来', async () => {
    const q0 = { id: 'q0', role: 'user', content: '旧', attachments: [{ id: 'f', src: 'a.txt', name: 'a.txt', hash: 'h' }] };
    const commits = [];
    globalThis.VCPAttachmentEditHelper = { registerActiveTopicsProvider: () => () => {}, subscribeEditCommitted: fn => { commits.push(fn); return () => {}; } };
    const scope = { itemId: 'agent_1', topicId: 'sidechat_1_ab' }, updatedAttachment = { id: 'g', src: 'b.txt', name: 'b.txt', hash: 'k' };
    const menu = (dom, list, action) => {
        list.insertAdjacentHTML('beforeend', '<div class="message-item user" data-message-id="q0"><div class="md-content">旧</div></div>');
        list.querySelector('.md-content').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        dom.window.document.querySelector(`[data-side-chat-action="${action}"]`).click();
    };
    const changes = {
        删除: (dom, list) => menu(dom, list, 'delete'),
        编辑: (dom, list) => {
            menu(dom, list, 'edit');
            list.querySelector('.message-edit-textarea').value = '改过';
            list.querySelector('[data-side-chat-edit="save"]').click();
        },
        消息附件: () => commits.at(-1)({ target: { targetKind: 'message', scope, messageId: 'q0', attachmentId: 'f' }, updatedAttachment }),
        输入框附件: () => commits.at(-1)({ target: { targetKind: 'side-composer', scope, src: 'a.txt' }, updatedAttachment }),
        同源附件: () => commits.at(-1)({ mode: 'cow-cascade', oldHash: 'h', updatedAttachment }),
    };
    const full = { id: 'r1', role: 'assistant', content: '全文', finishReason: 'completed' };
    try {
        for (const [name, change] of Object.entries(changes)) for (const [when, stale] of [['存之前已写入', null], ['存的途中写入', null], ['界面还只有半截', { id: 'r1', role: 'assistant', content: '全', isPendingStream: true }]]) {
            const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
            const f = diskCaps([q0, q1, ...(stale ? [stale] : [])]);
            f.caps.electronAPI.subscribeChatStream = async () => null;
            f.caps.electronAPI.getChatStreamHosts = async () => ({ side: true });
            const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
            try {
                const label = `${name}，${when}`;
                await loaded(container);
                const write = () => { f.disk.history = [...f.disk.history.filter(m => m.id !== 'r1'), full]; };
                if (when === '存的途中写入') f.disk.beforeSave = () => { f.disk.beforeSave = null; write(); };
                else write();
                await change(dom, container.querySelector('.side-chat-messages-container'));
                const changed = () => { const m = f.disk.history.find(item => item.id === 'q0'); return !m || m.content === '改过' || m.attachments[0].name === 'b.txt'; };
                await waitFor(changed);
                assert.deepEqual(f.disk.history.map(m => m.id), name === '删除' ? ['q1', 'r1'] : ['q0', 'q1', 'r1'], label);
                assert.equal(f.disk.history.at(-1).content, '全文', label);
                if (!stale) await waitFor(() => f.live().includes('r1'), { message: label });
                assert.deepEqual(f.live(), f.disk.history.map(m => m.id), label);
                await waitFor(() => !handle.hasActiveOperation(), { message: label });
            } finally { await handle.dispose(); dom.window.close(); }
        }
    } finally { delete globalThis.VCPAttachmentEditHelper; }
});

test('归宿主的侧聊正在生成时改附件：不把界面里的半截写进历史', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const q0 = { id: 'q0', role: 'user', content: '旧', attachments: [{ id: 'f', src: 'a.txt', name: 'a.txt', hash: 'h' }] };
    const f = diskCaps([q0]);
    let commit, finish, request, ref;
    globalThis.VCPAttachmentEditHelper = { registerActiveTopicsProvider: () => () => {}, subscribeEditCommitted: fn => { commit = fn; return () => {}; } };
    f.caps.electronAPI.subscribeChatStream = async () => null;
    f.caps.electronAPI.getChatStreamHosts = async () => ({ side: true });
    const createRenderer = f.caps.createRenderer;
    f.caps.createRenderer = options => { const owned = createRenderer(options); ref = owned.conversation.historyRef; return owned; };
    f.caps.manager.sendMessage = async value => {
        request = value;
        const q2 = { id: 'q2', role: 'user', content: value.content };
        f.disk.history.push(q2);
        ref.set([...ref.get(), q2, { id: 'r2', role: 'assistant', content: '半' }]);
        await new Promise(resolve => { finish = resolve; });
        return { terminal: { event: { type: 'completed' } } };
    };
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        await loaded(container);
        const form = container.querySelector('form');
        container.querySelector('textarea').value = '再问';
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        await waitFor(() => finish);
        assert.equal(request.keepConcurrentReply, true, '主进程可能同时在写上一条');
        await commit({ mode: 'cow-cascade', oldHash: 'h', updatedAttachment: { id: 'g', src: 'b.txt', name: 'b.txt', hash: 'k' } });
        assert.equal(f.disk.history[0].attachments[0].name, 'b.txt');
        assert.deepEqual(f.disk.history.map(m => m.id), ['q0', 'q2']);
        assert.deepEqual(f.live(), ['q0', 'q2', 'r2']);
    } finally { finish?.(); delete globalThis.VCPAttachmentEditHelper; await handle.dispose(); dom.window.close(); }
});

test('刷新后上一条回复没有生成：放开输入并说明原因', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    const f = pendingRunCaps();
    const handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    try {
        await waitFor(() => container.querySelector('form').hasAttribute('aria-busy') && f.loads() === 1);
        f.control({ type: 'withdrawn', error: '断线' });
        await waitFor(() => !container.querySelector('form').hasAttribute('aria-busy'));
        assert.match(container.querySelector('.side-chat-status-text').textContent, /没有生成：断线/);
    } finally { await handle.dispose(); dom.window.close(); }
});

test('上一条回复没存上：报错并放开输入；关闭标签页会停掉仍在生成的回复', async () => {
    const dom = new JSDOM('<div id="c"></div>'), container = dom.window.document.querySelector('#c');
    let f = pendingRunCaps();
    let handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    await waitFor(() => container.querySelector('form').hasAttribute('aria-busy') && f.loads() === 1);
    f.control({ type: 'persist_failed', error: '磁盘已满' });
    await waitFor(() => !container.querySelector('form').hasAttribute('aria-busy'));
    assert.match(container.querySelector('.side-chat-status-text').textContent, /还没存上/);
    await handle.dispose();
    f = pendingRunCaps();
    handle = await mountSideChatSurface(container, { descriptor: pendingDescriptor, chatCapabilities: f.caps });
    await waitFor(() => container.querySelector('form').hasAttribute('aria-busy'));
    assert.deepEqual(await handle.requestClose(), { closed: true });
    assert.ok(f.calls.some(([name]) => name === 'interrupt'));
    await handle.dispose();
    dom.window.close();
});
