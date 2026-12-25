'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

const moduleFile = path.resolve(__dirname, '../modules/renderer/messageContextMenu.js');
const source = fs.readFileSync(moduleFile, 'utf8');

for (const scenario of ['agent-prompt', 'tavern-only', 'all-workspaces', 'conflict', 'busy', 'nonstream', 'stopped-while-preparing']) {
test(`streaming regeneration expands workspace before transport: ${scenario}`, async () => {
    const dom = new JSDOM(
        '<!doctype html><div id="chat"></div>',
        { runScripts: 'outside-only', url: 'https://vcpchat.local/' }
    );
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
    dom.window.structuredClone = structuredClone;
    const executableSource = source
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(
            'export function createMessageContextMenu()',
            'function createMessageContextMenu()'
        )
        .concat('\nwindow.__messageRegenerationTestApi = createMessageContextMenu();\n');
    dom.window.eval(executableSource);

    const history = [
        {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            timestamp: 100,
        },
        {
            id: 'assistant-1',
            role: 'assistant',
            content: 'old response',
            timestamp: 200,
        },
    ];
    // Deliberately different from the visible projection: reproduce the reported bug.
    const durableHistory = structuredClone(history);
    durableHistory[1].admissionTerminal = true;
    const selectedItem = {
        id: 'agent-1',
        type: 'agent',
        name: 'Nova',
        avatarUrl: 'nova.png',
        config: {},
    };
    dom.window.TavernRulesEngine = require('../modules/tavernRulesEngine');
    const snapshot = {
        success: true,
        activeWorkspaceId: scenario === 'all-workspaces' ? null : 'workspace-agent-1',
        rules: [{
            id: 'workspace', type: 'system_suffix', enabled: true, scope: 'agent',
            wrap: false, content: 'TAVERN {{VCPChatWorkSpace}}',
        }],
    };
    let sentMessages = null;
    const callOrder = [];
    let renderedPlaceholder = null;
    let startedMessage = null;
    let startedItem = null;

    const refs = {
        chatMessagesDiv: dom.window.document.getElementById('chat'),
        electronAPI: {
            getChatHistory: async () => structuredClone(durableHistory),
            topicAdmissionAcquire: async () => {
                callOrder.push('acquire');
                return { success: scenario !== 'busy', code: 'TOPIC_BUSY' };
            },
            topicAdmissionRelease: async () => { callOrder.push('release'); return { success: true }; },
            topicAdmissionUncertain: async () => { callOrder.push('uncertain'); return { success: true }; },
            topicAdmissionPersistAssistant: async (_scope, message) => {
                callOrder.push('persist');
                assert.ok(message.admissionToken);
                return { success: true, history: [durableHistory[0], message] };
            },
            getAgentConfig: async () => ({
                id: 'agent-1',
                name: 'Nova',
                model: 'fixture-model',
                streamOutput: scenario !== 'nonstream',
                systemPrompt: scenario === 'tavern-only' ? '' : 'PERSONA {{VCPChatWorkSpace}}',
            }),
            resolveConversationContext: async owner => {
                assert.equal(owner.type, 'agent');
                assert.equal(owner.id, 'agent-1');
                return snapshot;
            },
            expandWorkspacePlaceholders: async (text, receivedSnapshot) => {
                assert.equal(receivedSnapshot, snapshot);
                assert.match(text, /TAVERN \{\{VCPChatWorkSpace\}\}/);
                callOrder.push('expand');
                // 准备期间按停止：发送按钮已把占位从历史里撤掉
                if (scenario === 'stopped-while-preparing') history.splice(1);
                return {
                    success: true,
                    text: text.replaceAll('{{VCPChatWorkSpace}}',
                        snapshot.activeWorkspaceId ? 'TREE_AGENT_1' : '尚未选择工作区'),
                };
            },
            sendToVCP: async (_url, _key, messages, _model, _id, _isGroup, context) => {
                // 默认由主进程写终稿：署名和头像要随请求带上
                assert.equal(context.agentName, 'Nova');
                assert.equal(context.avatarUrl, 'nova.png');
                sentMessages = messages;
                callOrder.push('transport');
                return scenario === 'nonstream'
                    ? { response: { choices: [{ message: { content: 'new reply' } }] } }
                    : { streamingStarted: true };
            },
        },
        uiHelper: {
            showToastNotification() {},
            scrollToBottom() {},
        },
        currentChatHistoryRef: {
            get: () => history,
            set: next => history.splice(0, history.length, ...next),
        },
        currentSelectedItemRef: { get: () => selectedItem },
        currentTopicIdRef: { get: () => 'topic-1' },
        globalSettingsRef: {
            get: () => ({
                vcpServerUrl: 'http://fixture.local/v1/chat',
                vcpApiKey: 'secret',
            }),
        },
        historyMutationAuthority: {
            mutate: async (_descriptor, transform) => ({
                history: await transform(scenario === 'conflict'
                    ? [...structuredClone(durableHistory), { id: 'new', role: 'user', content: 'late arrival' }]
                    : structuredClone(durableHistory)),
                result: { success: true },
            }),
        },
        messageCommands: { updateSendButtonState() {} },
    };

    const dependencies = {
        async renderMessage(message) {
            // 真实渲染按消息 id 复用已挂载的气泡
            const mounted = dom.window.document.querySelector(`[data-message-id="${message.id}"]`);
            if (mounted) return mounted;
            const item = dom.window.document.createElement('article');
            item.className = 'message-item thinking assistant';
            item.dataset.messageId = message.id;
            item.innerHTML =
                '<div class="md-content"><span class="thinking-indicator">思考中' +
                '<span class="thinking-indicator-dots">...</span></span></div>';
            dom.window.document.getElementById('chat').appendChild(item);
            renderedPlaceholder = item;
            return item;
        },
        async startStreamingMessage(message, messageItem) {
            callOrder.push('projection');
            startedMessage = message;
            startedItem = messageItem;
            messageItem.classList.add('streaming', 'thinking');
            return messageItem;
        },
        removeMessageById() {},
    };

    dom.window.__messageRegenerationTestApi.initializeContextMenu(refs, dependencies);
    const chat = refs.chatMessagesDiv;
    for (const message of history) {
        const item = dom.window.document.createElement('article');
        item.className = `message-item ${message.role}`;
        item.dataset.messageId = message.id;
        chat.appendChild(item);
    }
    const [question, oldReply] = chat.children;
    const regenerating = dom.window.__messageRegenerationTestApi.handleRegenerateResponse(history[1]);
    // 同一次点击内旧回复收起、思考中出现，历史还没有动
    assert.equal(oldReply.classList.contains('regenerate-hidden'), true);
    assert.equal(question.classList.contains('regenerate-hidden'), false);
    assert.equal(chat.querySelectorAll('.thinking').length, 1);
    assert.equal(history[1].id, 'assistant-1');
    await regenerating;

    if (scenario === 'busy' || scenario === 'conflict') {
        assert.equal(oldReply.classList.contains('regenerate-hidden'), false);
        assert.deepEqual([...chat.children], [question, oldReply]);
        assert.deepEqual(callOrder, scenario === 'busy' ? ['acquire'] : ['acquire', 'release']);
        assert.equal(sentMessages, null, 'busy/conflict must not dispatch');
        assert.equal(history.length, 2, 'conflict must not truncate visible history');
        dom.window.__messageRegenerationTestApi.dispose();
        dom.window.close();
        return;
    }
    if (scenario === 'stopped-while-preparing') {
        assert.deepEqual(callOrder, ['acquire', 'expand', 'release']);
        assert.equal(sentMessages, null, 'a reply stopped while preparing must not dispatch');
        dom.window.__messageRegenerationTestApi.dispose();
        dom.window.close();
        return;
    }
    if (scenario === 'nonstream') {
        assert.deepEqual(callOrder, ['acquire', 'expand', 'transport', 'persist', 'release']);
        assert.equal(history.at(-1).content, 'new reply');
        dom.window.__messageRegenerationTestApi.dispose();
        dom.window.close();
        return;
    }
    assert.deepEqual(callOrder, ['acquire', 'expand', 'projection', 'transport']);
    assert.ok(startedMessage.context.admissionToken, 'stream persistence owns lease release');
    const system = sentMessages.find(message => message.role === 'system').content;
    assert.doesNotMatch(system, /\{\{VCPChatWorkSpace/);
    assert.match(system, scenario === 'all-workspaces' ? /尚未选择工作区/ : /TREE_AGENT_1/);
    assert.match(system, /TAVERN/);
    assert.equal(history.some(message => JSON.stringify(message).includes('TREE_AGENT_1')), false);
    assert.equal(startedItem, renderedPlaceholder);
    assert.equal(startedMessage.id, renderedPlaceholder.dataset.messageId);
    assert.equal(startedMessage.content, '');
    assert.equal(startedMessage.isThinking, true);
    assert.equal(startedMessage.context.agentId, 'agent-1');
    assert.equal(startedMessage.context.topicId, 'topic-1');
    assert.equal(renderedPlaceholder.classList.contains('streaming'), true);
    assert.equal(renderedPlaceholder.classList.contains('thinking'), true);
    assert.ok(
        renderedPlaceholder.querySelector(
            '.thinking-indicator .thinking-indicator-dots'
        )
    );

    dom.window.__messageRegenerationTestApi.dispose();
    dom.window.close();
});
}

for (const mode of ['aborted-retired', 'rejected-retired', 'aborted-already-persisted']) {
test(`streaming regeneration recovers lease when bridge rejects late error: ${mode}`, async () => {
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { runScripts: 'outside-only', url: 'https://vcpchat.local/' });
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
    dom.window.structuredClone = structuredClone;
    const executableSource = source
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace('export function createMessageContextMenu()', 'function createMessageContextMenu()')
        .concat('\nwindow.__messageRegenerationTestApi = createMessageContextMenu();\n');
    dom.window.eval(executableSource);

    const history = [
        { id: 'user-1', role: 'user', content: 'hello', timestamp: 100 },
        { id: 'assistant-1', role: 'assistant', content: 'old response', timestamp: 200 },
    ];
    const selectedItem = { id: 'agent-1', type: 'agent', name: 'Nova', avatarUrl: 'nova.png', config: {} };
    const callOrder = [];
    const notices = [];
    let placeholderMessageId = null;

    const refs = {
        electronAPI: {
            getChatHistory: async () => structuredClone(history),
            topicAdmissionAcquire: async () => { callOrder.push('acquire'); return { success: true }; },
            topicAdmissionRelease: async () => { callOrder.push('release'); return { success: true }; },
            topicAdmissionUncertain: async () => { callOrder.push('uncertain'); return { success: true }; },
            getAgentConfig: async () => ({ id: 'agent-1', name: 'Nova', model: 'fixture-model', streamOutput: true }),
            sendToVCP: async () => {
                callOrder.push('transport');
                if (mode === 'aborted-already-persisted' && placeholderMessageId) {
                    const idx = history.findIndex(m => m.id === placeholderMessageId);
                    const persisted = { id: placeholderMessageId, role: 'assistant', content: 'partial saved', isThinking: false, finishReason: 'cancelled', timestamp: 300 };
                    if (idx >= 0) history[idx] = persisted;
                    else history.push(persisted);
                }
                return mode === 'rejected-retired'
                    ? { streamError: true, aborted: false, error: 'offline' }
                    : { streamError: true, aborted: true, error: '请求已取消' };
            },
        },
        uiHelper: { showToastNotification() {}, scrollToBottom() {} },
        currentChatHistoryRef: { get: () => history, set: next => history.splice(0, history.length, ...next) },
        currentSelectedItemRef: { get: () => selectedItem },
        currentTopicIdRef: { get: () => 'topic-1' },
        globalSettingsRef: { get: () => ({ vcpServerUrl: 'http://fixture.local/v1/chat', vcpApiKey: 'secret' }) },
        historyMutationAuthority: { mutate: async (_d, transform) => ({ history: await transform(structuredClone(history)), result: { success: true } }) },
        messageCommands: { updateSendButtonState() {} },
    };

    const dependencies = {
        async renderMessage(message) {
            if (message.notice) { notices.push(message); return null; }
            const item = dom.window.document.createElement('article');
            item.dataset.messageId = message.id;
            dom.window.document.getElementById('chat').appendChild(item);
            return item;
        },
        async startStream(message) {
            placeholderMessageId = message.id;
            assert.ok(message.admissionToken);
            assert.equal(message.context.admissionToken, message.admissionToken);
            callOrder.push('projection');
        },
        acceptStreamEvent() {
            callOrder.push('bridge-rejected');
            return false;
        },
        removeMessageById(id) {
            callOrder.push(`remove:${id.startsWith('msg_') ? 'placeholder' : id}`);
        },
    };

    dom.window.__messageRegenerationTestApi.initializeContextMenu(refs, dependencies);
    await dom.window.__messageRegenerationTestApi.handleRegenerateResponse(history[1]);

    if (mode === 'aborted-already-persisted') {
        assert.deepEqual(callOrder, [
            'acquire',
            'remove:assistant-1',
            'projection',
            'transport',
            'bridge-rejected',
        ]);
        assert.equal(history.length, 2);
        assert.equal(history[1].content, 'partial saved');
    } else {
        assert.deepEqual(callOrder, [
            'acquire',
            'remove:assistant-1',
            'projection',
            'transport',
            'bridge-rejected',
            'remove:placeholder',
            mode === 'aborted-retired' ? 'release' : 'uncertain',
        ]);
        assert.equal(history.length, 1);
    }
    assert.equal(notices.length, mode === 'rejected-retired' ? 1 : 0);

    dom.window.__messageRegenerationTestApi.dispose();
    dom.window.close();
});
}

test('重新回复：后面还有对话时先确认再收起；存盘失败原样放回，不写回任何消息', async () => {
    const dom = new JSDOM('<!doctype html><div id="chat"></div>', { runScripts: 'outside-only', url: 'https://vcpchat.local/' });
    for (const match of source.matchAll(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?\s*$/gm)) {
        const imported = await import(pathToFileURL(path.resolve(path.dirname(moduleFile), match[2])).href);
        for (const spec of match[1].split(',').map(part => part.trim()).filter(Boolean)) {
            const [exportedName, localName] = spec.split(/\s+as\s+/).map(part => part.trim());
            dom.window[localName || exportedName] = imported[exportedName];
        }
    }
    dom.window.structuredClone = structuredClone;
    dom.window.eval(source
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace('export function createMessageContextMenu()', 'function createMessageContextMenu()')
        .concat('\nwindow.menuApi = createMessageContextMenu();\n'));
    const chat = dom.window.document.getElementById('chat');
    let history = ['question', 'reply', 'later'].map((id, index) => ({ id, role: index === 1 ? 'assistant' : 'user', content: id, timestamp: index }));
    const bubble = id => {
        const item = dom.window.document.createElement('article');
        item.className = 'message-item';
        item.dataset.messageId = id;
        return chat.appendChild(item);
    };
    history.forEach(message => bubble(message.id));
    const hidden = () => [...chat.children].filter(node => node.classList.contains('regenerate-hidden')).map(node => node.dataset.messageId);
    let answer = false;
    let hiddenAtSave = null;
    let saves = 0;
    let topicId = 'topic-1';
    const notices = [];
    dom.window.menuApi.initializeContextMenu({
        chatMessagesDiv: chat,
        electronAPI: {
            getChatHistory: async () => structuredClone(history),
            topicAdmissionAcquire: async () => ({ success: true }),
            topicAdmissionRelease: async () => ({ success: true }),
        },
        uiHelper: {
            showToastNotification: message => notices.push(message),
            showConfirmDialog: async () => { assert.deepEqual(hidden(), []); return answer; },
            scrollToBottom() {},
        },
        currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
        currentSelectedItemRef: { get: () => ({ id: 'agent-1', type: 'agent', name: 'Nova', config: {} }) },
        currentTopicIdRef: { get: () => topicId },
        globalSettingsRef: { get: () => ({}) },
        historyMutationAuthority: {
            mutate: async () => { saves += 1; hiddenAtSave = hidden(); throw new Error('磁盘已满'); },
        },
    }, { renderMessage: async message => bubble(message.id), removeMessageById() { assert.fail('没截断成功不应移除旧回复'); } });
    const before = [...chat.children];

    await dom.window.menuApi.handleRegenerateResponse(history[1]); // 取消
    assert.equal(saves, 0);
    answer = true;
    await dom.window.menuApi.handleRegenerateResponse(history[1]);
    assert.deepEqual(hiddenAtSave, ['reply', 'later']);
    assert.equal(saves, 1, '失败后不能再写一次历史');
    assert.deepEqual(hidden(), []);
    assert.deepEqual([...chat.children], before);
    assert.deepEqual(history.map(message => message.id), ['question', 'reply', 'later']);
    assert.match(notices.at(-1), /重新生成未启动：磁盘已满/);

    // 点下后立刻切走话题：不启动，也不留下占位
    history = history.slice(0, 2);
    before.pop().remove();
    const regenerating = dom.window.menuApi.handleRegenerateResponse(history[1]);
    assert.deepEqual(hidden(), ['reply']);
    topicId = 'topic-2';
    await regenerating;
    assert.equal(saves, 1);
    assert.deepEqual([...chat.children], before);
    dom.window.menuApi.dispose();
    dom.window.close();
});
