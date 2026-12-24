const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

let compactionDependencies;
test.before(async () => {
    compactionDependencies = {
        ...await import('../modules/chat/contextCompactionService.js'),
        ...await import('../modules/chat/contextCompactionState.js'),
        ...await import('../modules/chat/chatHistoryMutationAuthority.js'),
        ...await import('../modules/chat/historyJsonEquality.js'),
        ...await import('../modules/renderer/attachmentSortable.js'),
    };
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

function createFixture(options = {}) {
    const dom = new JSDOM(`<!doctype html><html data-ui-mode="next"><body>
        <main class="main-content"><div class="chat-messages-container"><div id="chatMessages"></div></div>
            <div id="nextUiEmptyState" aria-hidden="true"></div>
        </main>
        <h3 id="currentChatAgentName"></h3>
        <button id="currentItemAction"></button>
        <textarea id="messageInput"></textarea>
        <button id="sendMessageBtn"></button>
        <button id="attachFileBtn"></button>
        <ul class="topic-list" id="topicList"></ul>
    </body></html>`, { runScripts: 'outside-only', url: 'https://vcpchat.local/' });
    const { window } = dom;
    window.buildDefaultMessageContent = async ({ message }) => [{
        type: 'text',
        text: typeof message?.content === 'string' ? message.content : '',
    }];
    window.updateFirstTextPart = (content, transform) => {
        const parts = Array.isArray(content) ? content.map(part => ({ ...part })) : [];
        const index = parts.findIndex(part => part?.type === 'text');
        if (index >= 0) parts[index].text = transform(parts[index].text || '');
        return parts;
    };
    Object.assign(window, compactionDependencies);
    if (options.compactionService) window.createContextCompactionService = () => options.compactionService;
    const chatManagerSource = fs.readFileSync('modules/chatManager.js', 'utf8')
        .replace(/import\s*\{\s*equalHistoryJson\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\/chat\/contextCompaction(?:Service|State)\.js['"];\s*/g, '')
        .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"]\.\/chat\/singleChatRequestOrchestrator\.js['"];\s*/, '')
        .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"]\.\/renderer\/attachmentSortable\.js['"];\s*/, '')
        .replace(/import\s*\{\s*publishConversationSelection\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/\bexport\s+(?=const\s+chatManager\b)/, '');
    // 切换完成时发出去的会话，记下来给断言用
    window.__publishedSelections = [];
    window.eval(`const publishConversationSelection = selection => window.__publishedSelections.push(selection);\n${chatManagerSource}\nwindow.__testChatManager = chatManager;`);
    window.chatManager = window.__testChatManager;

    let selected = Object.freeze({ id: null, type: null, name: null, avatarUrl: null, config: null });
    let topicId = null;
    let history = [];
    let attachedFiles = [];
    const attachmentRef = {
        get: () => attachedFiles,
        set: value => { attachedFiles = value; },
        append: value => { attachedFiles = [...attachedFiles, value]; return attachedFiles; },
    };
    let nextHistorySaveGate = null;
    let nextHistoryReadGate = null;
    let nextHistorySaveError = null;
    let nextWatcherStartError = null;
    let nextVcpError = null;
    let nextVcpGate = null;
    let nextSettingsSaveGate = null;
    let historySaveCount = 0;
    const unreadMarks = [];
    let unreadRefreshes = 0;
    const savedSettings = [];
    const sentRequests = [];
    const topicRequests = new Map();
    const createTopicRequests = new Map();
    const watcherRequests = new Map();
    const histories = new Map([
        ['agent-a:topic-a', [{ id: 'a-message', role: 'assistant', content: 'A', timestamp: 1 }]],
        ['agent-b:topic-b', [{ id: 'b-message', role: 'assistant', content: 'B', timestamp: 2 }]],
        ['agent-b:topic-b-2', [{ id: 'b2-message', role: 'assistant', content: 'B2', timestamp: 3 }]],
        ['group-jev:topic-jev', [{ id: 'jev-existing', role: 'assistant', content: 'JEV', timestamp: 4 }]],
    ]);
    const configs = {
        'agent-a': { id: 'agent-a', name: 'Agent A', agentDataPath: '/tmp/a', topics: [{ id: 'topic-a', createdAt: 1 }] },
        'agent-b': { id: 'agent-b', name: 'Agent B', agentDataPath: '/tmp/b', topics: [{ id: 'topic-b', createdAt: 2 }, { id: 'topic-b-2', createdAt: 3 }] },
        'group-jev': { id: 'group-jev', name: 'JEV Group', mode: 'jev', agentDataPath: '/tmp/group-jev', topics: [{ id: 'topic-jev', createdAt: 4 }] },
    };
    const pendingGroupMessageIds = options.pendingGroupMessageIds || new Set();
    const groupRenderer = options.groupRenderer || {
        isPendingUserMessage: messageId => pendingGroupMessageIds.has(messageId),
        acknowledgePendingUserMessage: messageId => pendingGroupMessageIds.delete(messageId),
    };
    const chatMessages = window.document.getElementById('chatMessages');
    let canvasContentListener = null;
    let canvasClosedListener = null;
    let canvasDisposals = 0;
    const messageRenderer = {
        setCurrentSelectedItem() {}, setCurrentTopicId() {}, setCurrentItemAvatar() {}, setCurrentItemAvatarColor() {},
        clearChat() { chatMessages.textContent = ''; },
        async renderMessage(message) {
            const element = window.document.createElement('div');
            element.className = `message-item${message.isThinking ? ' streaming' : ''}`;
            element.dataset.messageId = message.id || `system-${Date.now()}`;
            chatMessages.append(element);
            return element;
        },
        removeMessageById(id) { chatMessages.querySelector(`[data-message-id="${id}"]`)?.remove(); },
        async renderHistory(messages) {
            for (const message of messages) {
                const element = window.document.createElement('div');
                element.className = 'message-item';
                element.dataset.messageId = message.id;
                chatMessages.append(element);
            }
        },
        async startStreamingMessage(_message, element) {
            element?.classList.add('streaming');
            return element;
        },
    };
    const electronAPI = {
        onCanvasContentUpdate(listener) {
            if (options.failCanvasRegistration) throw new Error('controlled canvas listener failure');
            canvasContentListener = listener;
            return () => { canvasDisposals += 1; };
        },
        onCanvasWindowClosed(listener) {
            canvasClosedListener = listener;
            return () => { canvasDisposals += 1; };
        },
        watcherStop: async () => {},
        watcherStart: async (_path, itemId, requestedTopicId) => {
            if (nextWatcherStartError) {
                const error = nextWatcherStartError;
                nextWatcherStartError = null;
                throw error;
            }
            const pending = watcherRequests.get(`${itemId}:${requestedTopicId}`);
            if (pending) await pending.promise;
        },
        getAgentTopics: itemId => {
            const pending = deferred();
            topicRequests.set(itemId, pending);
            return pending.promise;
        },
        getGroupTopics: itemId => {
            const pending = deferred();
            topicRequests.set(itemId, pending);
            return pending.promise;
        },
        getChatHistory: async (itemId, requestedTopicId) => {
            const gate = nextHistoryReadGate;
            if (gate) {
                nextHistoryReadGate = null;
                gate.started.resolve();
                await gate.release.promise;
            }
            return histories.get(`${itemId}:${requestedTopicId}`) || [];
        },
        getAgentConfig: async itemId => configs[itemId],
        getAgentGroupConfig: async itemId => configs[itemId],
        createNewTopicForAgent: itemId => {
            const pending = deferred();
            const requests = createTopicRequests.get(itemId) || [];
            requests.push(pending);
            createTopicRequests.set(itemId, requests);
            return pending.promise;
        },
        saveChatHistory: async (itemId, requestedTopicId, messages) => {
            historySaveCount += 1;
            const gate = nextHistorySaveGate;
            if (gate) {
                nextHistorySaveGate = null;
                gate.started.resolve();
                await gate.release.promise;
            }
            if (nextHistorySaveError) {
                const error = nextHistorySaveError;
                nextHistorySaveError = null;
                throw error;
            }
            histories.set(`${itemId}:${requestedTopicId}`, JSON.parse(JSON.stringify(messages)));
            return { success: true };
        },
        setTopicUnread: async (...args) => { unreadMarks.push(args); return { success: true }; },
        sendToVCP: async (...args) => {
            sentRequests.push(args);
            const gate = nextVcpGate;
            if (gate) {
                nextVcpGate = null;
                gate.started.resolve();
                await gate.release.promise;
            }
            if (nextVcpError) {
                const error = nextVcpError;
                nextVcpError = null;
                throw error;
            }
            return { streamingStarted: true };
        },
        saveSettings: async settings => {
            const gate = nextSettingsSaveGate;
            if (gate) {
                nextSettingsSaveGate = null;
                gate.started.resolve();
                await gate.release.promise;
            }
            savedSettings.push(JSON.parse(JSON.stringify(settings)));
            return { success: true };
        },
    };
    if (options.topicAdmissionSubmit) electronAPI.topicAdmissionSubmit = options.topicAdmissionSubmit;
    const singleChatRequestOrchestrator = {
        async buildRequest({ settings, agentConfig, history, messageId, context }) {
            return {
                messages: history
                    .filter(message => message?.isThinking !== true)
                    .map(message => ({ role: message.role, content: message.content })),
                modelConfig: {
                    model: agentConfig.model || 'fixture-model',
                    stream: true,
                },
                messageId,
                context,
                settings,
            };
        },
        async sendPrepared(request, settings) {
            return electronAPI.sendToVCP(
                settings.vcpServerUrl,
                settings.vcpApiKey,
                request.messages,
                request.modelConfig,
                request.messageId,
                false,
                request.context,
            );
        },
    };
    let initError = null;
    try {
        window.chatManager.init({
        singleChatRequestOrchestrator,
        historyMutationAuthority: compactionDependencies.createChatHistoryMutationAuthority({
            repository: {
                getHistory: (id, _type, topic) => electronAPI.getChatHistory(id, topic),
                saveHistory: (id, _type, topic, messages, ...rest) => electronAPI.saveChatHistory(id, topic, messages, ...rest),
            },
        }),
        ...options.initOverrides,
        chatRepository: {
            getHistory: (itemId, _itemType, requestedTopicId) => electronAPI.getChatHistory(itemId, requestedTopicId),
            saveHistory: (itemId, _itemType, requestedTopicId, messages) => electronAPI.saveChatHistory(itemId, requestedTopicId, messages),
        },
        electronAPI,
        flowlockManager: options.flowlockManager,
        uiHelper: { showToastNotification: options.showToastNotification || (() => {}), autoResizeTextarea() {}, openModal() {} },
        modules: {
            messageRenderer,
            streamManager: options.streamProjection || null,
            interruptHandler: options.interruptHandler || null,
            itemListManager: {
                highlightActiveItem() {},
                refreshUnreadCounts() { unreadRefreshes += 1; },
                findItemById(itemId, itemType) {
                    const item = configs[itemId];
                    return item && itemType === 'agent' ? { ...item, type: 'agent' } : null;
                },
            },
            topicListManager: { loadTopicList: () => options.topicListProjection?.promise },
            groupRenderer,
        },
        refs: {
            currentSelectedItemRef: { get: () => selected, set: value => { selected = Object.freeze({ ...value }); } },
            currentTopicIdRef: { get: () => topicId, set: value => { topicId = value; } },
            currentChatHistoryRef: { get: () => history, set: value => { history = value; } },
            attachedFilesRef: attachmentRef,
            globalSettingsRef: { get: () => ({ assistantEnabled: false, vcpServerUrl: 'http://fixture.local/v1/chat', vcpApiKey: 'test', ...options.settings }) },
        },
        elements: {
            chatMessagesDiv: chatMessages,
            currentChatNameH3: window.document.getElementById('currentChatAgentName'),
            currentItemActionBtn: window.document.getElementById('currentItemAction'),
            messageInput: window.document.getElementById('messageInput'),
            sendMessageBtn: window.document.getElementById('sendMessageBtn'),
            attachFileBtn: window.document.getElementById('attachFileBtn'),
        },
        mainRendererFunctions: { displaySettingsForItem() {}, updateAttachmentPreview() {}, ...options.mainRendererFunctions },
        });
    } catch (error) {
        initError = error;
    }
    return {
        dom,
        window,
        chatManager: window.chatManager,
        messageRenderer,
        electronAPI,
        singleChatRequestOrchestrator,
        publishedSelections: window.__publishedSelections,
        initError,
        topicRequests,
        createTopicRequests,
        watcherRequests,
        sentRequests,
        attachmentRef,
        configs,
        // 设置页删掉当前助手时直接改这两个 ref，再调 displayNoItemSelected
        clearSelectionRefs() {
            selected = Object.freeze({ id: null, type: null, name: null, avatarUrl: null, config: null });
            topicId = null;
        },
        holdNextHistorySave() {
            const gate = { started: deferred(), release: deferred() };
            nextHistorySaveGate = gate;
            return gate;
        },
        holdNextHistoryRead() {
            const gate = { started: deferred(), release: deferred() };
            nextHistoryReadGate = gate;
            return gate;
        },
        failNextHistorySave(message = 'controlled save failure') {
            nextHistorySaveError = new Error(message);
        },
        failNextWatcherStart(message = 'controlled watcher failure') {
            nextWatcherStartError = new Error(message);
        },
        failNextVcpRequest(message = 'controlled VCP failure') {
            nextVcpError = new Error(message);
        },
        holdNextVcpRequest() {
            const gate = { started: deferred(), release: deferred() };
            nextVcpGate = gate;
            return gate;
        },
        holdNextSettingsSave() {
            const gate = { started: deferred(), release: deferred() };
            nextSettingsSaveGate = gate;
            return gate;
        },
        savedSettings,
        historySaveCount: () => historySaveCount,
        unreadMarks,
        unreadRefreshes: () => unreadRefreshes,
        canvas: {
            emitContent: value => canvasContentListener?.(value),
            emitClosed: () => canvasClosedListener?.(),
            disposalCount: () => canvasDisposals,
        },
        persistedHistory(itemId, requestedTopicId) {
            return JSON.parse(JSON.stringify(histories.get(`${itemId}:${requestedTopicId}`) || []));
        },
        setPersistedHistory(itemId, requestedTopicId, messages) {
            histories.set(`${itemId}:${requestedTopicId}`, JSON.parse(JSON.stringify(messages)));
        },
        setCurrentHistory(messages) {
            history = messages;
        },
        state: () => ({
            selected,
            topicId,
            rememberedTopicId: selected.id
                ? window.localStorage.getItem(`lastActiveTopic_${selected.id}_${selected.type}`)
                : null,
            history: [...history],
            attachedFiles: [...attachedFiles],
            visibleMessageIds: [...chatMessages.querySelectorAll('.message-item:not(.topic-timestamp-bubble)')]
                .map(element => element.dataset.messageId),
        }),
    };
}

test('ChatManager publishes readiness only after synchronous listener setup completes', () => {
    const fixture = createFixture({ failCanvasRegistration: true });
    assert.match(fixture.initError?.message || '', /controlled canvas listener failure/);
    assert.equal(fixture.chatManager.isReady(), false);
});

test('a late assistant selection cannot overwrite the newer assistant topic and history', async () => {
    const fixture = createFixture();
    const selectA = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    const selectB = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selectB;
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selectA;

    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-b');
    assert.equal(state.topicId, 'topic-b');
    assert.equal(state.rememberedTopicId, 'topic-b');
    assert.deepEqual(state.history.map(message => message.id), ['b-message']);
    assert.deepEqual(state.visibleMessageIds.filter(id => id?.endsWith('-message')), ['b-message']);
    // 对外发布的当前会话也停在后选的那个
    assert.deepEqual({ ...fixture.publishedSelections.at(-1) }, { itemId: 'agent-b', itemType: 'agent', topicId: 'topic-b' });
    fixture.dom.window.close();
});

test('startup restoration selects the last durable assistant and topic', async () => {
    const fixture = createFixture();
    const restoring = fixture.chatManager.restoreLastOpenState({
        lastOpenItemId: 'agent-b',
        lastOpenItemType: 'agent',
        lastOpenTopicId: 'topic-b-2',
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);

    assert.equal(await restoring, true);
    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-b');
    assert.equal(state.topicId, 'topic-b-2');
    assert.deepEqual(state.history.map(message => message.id), ['b2-message']);
    fixture.dom.window.close();
});

test('startup restoration waits for the topic projection consumer', async () => {
    const topicListProjection = deferred();
    const fixture = createFixture({ topicListProjection });
    let restored = false;
    const restoring = fixture.chatManager.restoreLastOpenState({
        lastOpenItemId: 'agent-b',
        lastOpenItemType: 'agent',
        lastOpenTopicId: 'topic-b-2',
    }).then(result => {
        restored = result;
        return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(restored, false, 'restoration resolved before the topic projection completed');
    topicListProjection.resolve();
    assert.equal(await restoring, true);
    fixture.dom.window.close();
});

test('an explicit selection supersedes an unfinished startup restoration', async () => {
    const fixture = createFixture();
    const restoring = fixture.chatManager.restoreLastOpenState({
        lastOpenItemId: 'agent-a',
        lastOpenItemType: 'agent',
        lastOpenTopicId: 'topic-a',
    });
    await new Promise(resolve => setImmediate(resolve));

    const selecting = fixture.chatManager.selectItem(
        'agent-b',
        'agent',
        'Agent B',
        null,
        fixture.configs['agent-b']
    );
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selecting;
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    assert.equal(await restoring, false);

    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-b');
    assert.equal(state.topicId, 'topic-b');
    assert.deepEqual(state.history.map(message => message.id), ['b-message']);
    fixture.dom.window.close();
});

test('startup restoration ignores a deleted item', async () => {
    const fixture = createFixture();
    assert.equal(await fixture.chatManager.restoreLastOpenState({
        lastOpenItemId: 'deleted-agent',
        lastOpenItemType: 'agent',
        lastOpenTopicId: 'deleted-topic',
    }), false);
    assert.equal(fixture.state().selected.id, null);
    fixture.dom.window.close();
});

test('last-open persistence is ordered and awaited across rapid topic selections', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selected;

    const firstSave = fixture.holdNextSettingsSave();
    const first = fixture.chatManager.selectTopic('topic-b-2');
    await firstSave.started.promise;
    const second = fixture.chatManager.selectTopic('topic-b');
    let firstSettled = false;
    first.then(() => { firstSettled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(firstSettled, false, 'selection resolved before its durable state was committed');

    firstSave.release.resolve();
    await Promise.all([first, second]);
    const lastSave = fixture.savedSettings.at(-1);
    const savedTopic = lastSave.lastOpenTopicId
        ?? lastSave.__vcpSettingsOps?.find(operation => operation.path?.join('.') === 'lastOpenTopicId')?.value;
    assert.equal(savedTopic, 'topic-b');
    assert.equal(fixture.state().topicId, 'topic-b');
    fixture.dom.window.close();
});

test('history watcher startup failure does not block assistant navigation', async () => {
    const fixture = createFixture();
    fixture.failNextWatcherStart();
    const selection = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selection;

    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-a');
    assert.equal(state.topicId, 'topic-a');
    assert.deepEqual(state.history.map(message => message.id), ['a-message']);
    assert.deepEqual(state.visibleMessageIds.filter(id => id?.endsWith('-message')), ['a-message']);
    fixture.dom.window.close();
});

test('a send delayed before VCP dispatch cannot mutate the newly selected topic', async () => {
    const fixture = createFixture();
    const selectedA = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selectedA;

    const saveGate = fixture.holdNextHistorySave();
    fixture.window.document.getElementById('messageInput').value = 'message for A';
    const sending = fixture.chatManager.handleSendMessage();
    await saveGate.started.promise;

    const selectedB = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selectedB;
    fixture.window.document.getElementById('messageInput').value = 'draft for B';

    saveGate.release.resolve();
    await sending;

    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-b');
    assert.equal(state.topicId, 'topic-b');
    assert.equal(fixture.window.document.getElementById('messageInput').value, 'draft for B');
    assert.deepEqual(state.history.map(message => message.id), ['b-message']);
    assert.deepEqual(state.visibleMessageIds.filter(Boolean), ['b-message']);
    assert.equal(fixture.sentRequests.length, 1);
    assert.equal(fixture.sentRequests[0][6].agentId, 'agent-a');
    assert.equal(fixture.sentRequests[0][6].topicId, 'topic-a');
    fixture.dom.window.close();
});

test('a failed durable save preserves the draft and retracts the optimistic message', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    fixture.failNextHistorySave();
    fixture.window.document.getElementById('messageInput').value = 'retry this draft';
    await fixture.chatManager.handleSendMessage();

    const state = fixture.state();
    assert.equal(fixture.window.document.getElementById('messageInput').value, 'retry this draft');
    assert.deepEqual(state.history.map(message => message.id), ['a-message']);
    assert.deepEqual(state.visibleMessageIds.filter(Boolean), ['a-message']);
    assert.equal(fixture.sentRequests.length, 0);
    fixture.dom.window.close();
});

test('a programmatic quick-action string sends its own content without consuming the composer draft', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    const pendingAttachment = {
        file: { name: 'draft.txt', type: 'text/plain', size: 5 },
        originalName: 'draft.txt',
        localPath: '/tmp/draft.txt',
    };
    fixture.attachmentRef.append(pendingAttachment);
    const input = fixture.window.document.getElementById('messageInput');
    input.value = '保留在输入框中的草稿';

    await fixture.chatManager.handleSendMessage('[[点击按钮:继续]]');

    const durableUsers = fixture.persistedHistory('agent-a', 'topic-a')
        .filter(message => message.role === 'user');
    assert.equal(durableUsers.length, 1);
    assert.equal(durableUsers[0].content, '[[点击按钮:继续]]');
    assert.deepEqual(durableUsers[0].attachments, []);
    assert.equal(input.value, '保留在输入框中的草稿');
    assert.deepEqual(fixture.state().attachedFiles, [pendingAttachment]);
    assert.equal(fixture.sentRequests.length, 1);
    assert.equal(fixture.sentRequests[0][2].at(-1).content, '[[点击按钮:继续]]');
    fixture.dom.window.close();
});

test('an attachment added while the outgoing message is persisting remains in the draft', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    const firstAttachment = {
        file: { name: 'sent.txt', type: 'text/plain', size: 4 },
        originalName: 'sent.txt',
        localPath: '/tmp/sent.txt',
    };
    fixture.attachmentRef.append(firstAttachment);
    fixture.window.document.getElementById('messageInput').value = 'send with attachment';
    const saveGate = fixture.holdNextHistorySave();
    const sending = fixture.chatManager.handleSendMessage();
    await saveGate.started.promise;

    const lateAttachment = {
        file: { name: 'next.txt', type: 'text/plain', size: 4 },
        originalName: 'next.txt',
        localPath: '/tmp/next.txt',
    };
    fixture.attachmentRef.append(lateAttachment);
    saveGate.release.resolve();
    await sending;

    assert.deepEqual(fixture.state().attachedFiles, [firstAttachment, lateAttachment]);
    assert.equal(fixture.window.document.getElementById('messageInput').value, 'send with attachment');
    fixture.dom.window.close();
});

test('stream ownership is published before upstream startup resolves', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    const vcpGate = fixture.holdNextVcpRequest();
    fixture.window.document.getElementById('messageInput').value = 'wait for upstream';
    const sending = fixture.chatManager.handleSendMessage();
    await vcpGate.started.promise;

    const stateWhileConnecting = fixture.state();
    const pendingAssistant = stateWhileConnecting.history.find(message => message.role === 'assistant' && message.isThinking);
    assert.ok(pendingAssistant, 'the source history must own the pending assistant before upstream acknowledgement');
    assert.ok(
        fixture.window.document
            .querySelector(`[data-message-id="${pendingAssistant.id}"]`)
            ?.classList.contains('streaming'),
        'the pending assistant must expose active stream styling during upstream startup'
    );

    vcpGate.release.resolve();
    await sending;
    fixture.dom.window.close();
});

test('failed VCP startup does not rewrite history to remove an unpersisted thinking message', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    fixture.failNextVcpRequest();
    fixture.window.document.getElementById('messageInput').value = 'request that fails before streaming';
    await fixture.chatManager.handleSendMessage();

    assert.equal(fixture.historySaveCount(), 1);
    const durable = fixture.persistedHistory('agent-a', 'topic-a');
    assert.deepEqual(durable.map(message => message.role), ['assistant', 'user']);
    assert.equal(durable.some(message => message.isThinking), false);
    fixture.dom.window.close();
});

test('a second send cannot enter the same topic while the first is starting', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    const firstSave = fixture.holdNextHistorySave();
    const input = fixture.window.document.getElementById('messageInput');
    input.value = 'first concurrent message';
    const firstSend = fixture.chatManager.handleSendMessage();
    await firstSave.started.promise;

    input.value = 'second concurrent message';
    const secondSend = fixture.chatManager.handleSendMessage();
    firstSave.release.resolve();
    await Promise.all([firstSend, secondSend]);

    const durableUsers = fixture.persistedHistory('agent-a', 'topic-a')
        .filter(message => message.role === 'user')
        .map(message => message.content);
    assert.deepEqual(durableUsers, ['first concurrent message']);
    assert.equal(fixture.sentRequests.length, 1);
    assert.equal(input.value, 'second concurrent message');
    fixture.dom.window.close();
});

test('a late topic watcher cannot replace a newer topic history', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selected;

    const slowWatcher = deferred();
    fixture.watcherRequests.set('agent-b:topic-b-2', slowWatcher);
    const first = fixture.chatManager.selectTopic('topic-b-2');
    await new Promise(resolve => setImmediate(resolve));
    const second = fixture.chatManager.selectTopic('topic-b');
    await second;
    slowWatcher.resolve();
    await first;

    const state = fixture.state();
    assert.equal(state.topicId, 'topic-b');
    assert.equal(state.rememberedTopicId, 'topic-b');
    assert.deepEqual(state.history.map(message => message.id), ['b-message']);
    assert.deepEqual(state.visibleMessageIds.filter(id => id?.endsWith('-message')), ['b-message']);
    fixture.dom.window.close();
});

test('a topic created for an old assistant cannot switch the new assistant view', async () => {
    const fixture = createFixture();
    const selectedA = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selectedA;

    const creating = fixture.chatManager.createNewTopicForItem('agent-a', 'agent');
    await new Promise(resolve => setImmediate(resolve));
    const selectedB = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selectedB;

    fixture.createTopicRequests.get('agent-a')[0].resolve({ success: true, topicId: 'topic-a-new', topicName: 'New A' });
    await creating;

    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-b');
    assert.equal(state.topicId, 'topic-b');
    assert.deepEqual(state.history.map(message => message.id), ['b-message']);
    assert.deepEqual(state.visibleMessageIds.filter(Boolean), ['b-message']);
    fixture.dom.window.close();
});

async function selectAgentA(fixture) {
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;
}

test('点新建话题立即清成空白页，连点只建一个；空白页上打的字和按下的发送归新话题', async () => {
    const requests = [];
    const fixture = createFixture({
        topicAdmissionSubmit: async request => { requests.push(request); return { success: true, queued: true }; },
    });
    await selectAgentA(fixture);
    const input = fixture.window.document.getElementById('messageInput');
    const creating = fixture.chatManager.createNewTopicForItem('agent-a', 'agent');
    assert.equal(fixture.state().topicId, null);
    assert.deepEqual(fixture.state().history, []);
    assert.deepEqual(fixture.state().visibleMessageIds.filter(Boolean), []);

    await fixture.chatManager.createNewTopicForItem('agent-a', 'agent');
    assert.equal(fixture.createTopicRequests.get('agent-a').length, 1);

    input.value = '新话题的第一句';
    const sending = fixture.chatManager.handleSendMessage();
    const pressedAgain = fixture.chatManager.handleSendMessage();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 0);
    fixture.createTopicRequests.get('agent-a')[0].resolve({ success: true, topicId: 'topic-a-new', topicName: 'New' });
    await Promise.all([creating, sending, pressedAgain]);
    assert.equal(fixture.state().topicId, 'topic-a-new');
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0]), /topic-a-new/);
    assert.deepEqual(fixture.state().history.map(message => message.content), ['新话题的第一句']);
    fixture.dom.window.close();
});

test('新建话题失败时回到原话题，空白页上打的字保留，等着的发送不发出', async () => {
    const requests = [];
    const notices = [];
    const fixture = createFixture({
        showToastNotification: (...args) => notices.push(args),
        topicAdmissionSubmit: async request => { requests.push(request); return { success: true, queued: true }; },
    });
    await selectAgentA(fixture);
    const before = fixture.state();
    const creating = fixture.chatManager.createNewTopicForItem('agent-a', 'agent');
    const input = fixture.window.document.getElementById('messageInput');
    input.value = '还没发出的话';
    const sending = fixture.chatManager.handleSendMessage();
    fixture.createTopicRequests.get('agent-a')[0].resolve({ success: false, error: '磁盘已满' });
    await Promise.all([creating, sending]);
    assert.equal(fixture.state().topicId, before.topicId);
    assert.deepEqual(fixture.state().history.map(message => message.id), before.history.map(message => message.id));
    assert.equal(input.value, '还没发出的话');
    assert.equal(requests.length, 0);
    assert.ok(notices.some(([message]) => message === '创建新话题失败: 磁盘已满'));
    fixture.dom.window.close();
});

test('a deletion completed for an old assistant cannot rewrite the new assistant', async () => {
    const fixture = createFixture();
    const selectedB = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selectedB;

    const applied = await fixture.chatManager.handleTopicDeletion(
        [{ id: 'topic-a-new', createdAt: 4 }],
        { id: 'agent-a', type: 'agent' }
    );

    const state = fixture.state();
    assert.equal(applied, false);
    assert.equal(state.selected.id, 'agent-b');
    assert.equal(state.topicId, 'topic-b');
    assert.deepEqual(state.history.map(message => message.id), ['b-message']);
    fixture.dom.window.close();
});

test('archiving the last topic clears selection, and revisiting its owner does not create a default', async t => {
    const f = createFixture();
    t.after(() => f.dom.window.close());
    const config = f.configs['agent-a'];
    const select = () => f.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, config);
    const first = select();
    await new Promise(resolve => setImmediate(resolve));
    f.topicRequests.get('agent-a').resolve(config.topics);
    await first;
    assert.equal(f.state().topicId, 'topic-a');
    config.topicLibraryIntentionalEmpty = true;
    config.topics = [];
    await f.chatManager.handleTopicDeletion([], { id: 'agent-a', type: 'agent', topicId: 'topic-a', archived: true });
    assert.equal(f.state().topicId, null);
    assert.equal(f.state().history.length, 0);
    assert.equal(f.savedSettings.at(-1).__vcpSettingsOps.find(op => op.path[0] === 'lastOpenTopicId').value, null);
    const revisit = select();
    await new Promise(resolve => setImmediate(resolve));
    f.topicRequests.get('agent-a').resolve([]);
    await revisit;
    assert.equal(f.state().topicId, null);
    assert.equal(f.createTopicRequests.has('agent-a'), false);
});

test('ChatManager dispose retracts Canvas subscriptions and ignores late Canvas events', async () => {
    const fixture = createFixture();
    const input = fixture.window.document.getElementById('messageInput');
    fixture.canvas.emitContent({ content: 'before-dispose' });
    assert.match(input.value, /VCPChatCanvas/);
    input.value = 'stable';

    await fixture.chatManager.dispose();
    await fixture.chatManager.dispose();
    fixture.canvas.emitContent({ content: 'late' });
    fixture.canvas.emitClosed();

    assert.equal(fixture.canvas.disposalCount(), 2);
    assert.equal(input.value, 'stable');
    assert.equal(fixture.chatManager.isReady(), false);
    fixture.dom.window.close();
});

async function selectAgentB(fixture) {
    const selected = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selected;
}

test('history sync looks up mounted bubbles once instead of once per history entry', async t => {
    const fixture = createFixture();
    t.after(() => fixture.dom.window.close());
    await selectAgentB(fixture);

    const rows = Array.from({ length: 200 }, (_, index) => ({
        id: 'row-' + index, role: 'user', content: 'text', timestamp: index + 1,
        attachments: [{ name: 'a.txt' }, { name: 'b.txt' }],
    }));
    fixture.setPersistedHistory('agent-b', 'topic-b', rows);
    fixture.setCurrentHistory(rows);
    fixture.messageRenderer.clearChat();
    await fixture.messageRenderer.renderHistory(rows.slice(-4));
    const root = fixture.window.document.getElementById('chatMessages');
    root.querySelector('[data-message-id="row-199"]').dataset.vcpAttachmentSorting = 'true';
    let lookups = 0;
    for (const key of ['querySelector', 'querySelectorAll']) {
        const query = root[key];
        root[key] = function (selector, ...args) {
            if (selector.includes('data-message-id')) lookups++;
            return query.call(this, selector, ...args);
        };
    }
    await fixture.chatManager.syncHistoryFromFile('agent-b', 'agent', 'topic-b');
    assert.ok(lookups <= 2, 'attachment-sorting check and final ordering used ' + lookups + ' queries');
    const state = fixture.state();
    assert.equal(state.history.length, 200);
    assert.equal(state.history.at(-1).attachments, rows.at(-1).attachments);
    assert.deepEqual(state.visibleMessageIds, rows.slice(-4).map(row => row.id));
});

test('history sync rechecks attachment drags after an awaited bubble update', async t => {
    const fixture = createFixture();
    t.after(() => fixture.dom.window.close());
    await selectAgentB(fixture);

    const rows = ['active', 'replace', 'started', 'ended'].map((id, index) => ({
        id, role: 'user', content: 'text', timestamp: index + 1,
        attachments: [{ name: 'a.txt' }, { name: 'b.txt' }],
    }));
    fixture.setCurrentHistory(rows);
    fixture.setPersistedHistory('agent-b', 'topic-b', rows.map(row => ({
        ...row, attachments: [...row.attachments].reverse(), revision: 2,
    })));
    fixture.messageRenderer.clearChat();
    await fixture.messageRenderer.renderHistory(rows);
    const root = fixture.window.document.getElementById('chatMessages');
    const [active, , started, ended] = root.querySelectorAll('.message-item[data-message-id]');
    active.dataset.vcpAttachmentSorting = 'true';
    ended.dataset.vcpAttachmentSorting = 'true';
    const updated = [];
    fixture.messageRenderer.updateMessageUI = async id => {
        updated.push(id);
        if (id !== 'replace') return;
        await new Promise(resolve => setImmediate(resolve));
        const replacement = started.cloneNode(true);
        replacement.dataset.vcpAttachmentSorting = 'true';
        started.replaceWith(replacement);
        delete ended.dataset.vcpAttachmentSorting;
    };

    await fixture.chatManager.syncHistoryFromFile('agent-b', 'agent', 'topic-b');
    assert.deepEqual(updated, ['replace', 'ended']);
    const { history } = fixture.state();
    assert.deepEqual(history.map(row => row.attachments[0].name), ['a.txt', 'b.txt', 'a.txt', 'b.txt']);
    assert.ok(history.every(row => row.revision === 2));
});

test('a history-file sync resolving after selection changes cannot mutate the new conversation', async () => {
    const fixture = createFixture();
    const selectedB = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selectedB;

    fixture.setPersistedHistory('agent-b', 'topic-b', [
        { id: 'late-b-message', role: 'assistant', content: 'Late B', timestamp: 4 },
    ]);
    const historyRead = fixture.holdNextHistoryRead();
    const sync = fixture.chatManager.syncHistoryFromFile('agent-b', 'agent', 'topic-b');
    await historyRead.started.promise;

    const selectedA = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selectedA;
    historyRead.release.resolve();
    await sync;

    const state = fixture.state();
    assert.equal(state.selected.id, 'agent-a');
    assert.equal(state.topicId, 'topic-a');
    assert.deepEqual(state.history.map(message => message.id), ['a-message']);
    assert.deepEqual(state.visibleMessageIds.filter(Boolean), ['a-message']);
    fixture.dom.window.close();
});

test('a history-file sync resolving after dispose cannot mutate history or the DOM', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selected;

    fixture.setPersistedHistory('agent-b', 'topic-b', [
        { id: 'late-b-message', role: 'assistant', content: 'Late B', timestamp: 4 },
    ]);
    const historyRead = fixture.holdNextHistoryRead();
    const sync = fixture.chatManager.syncHistoryFromFile('agent-b', 'agent', 'topic-b');
    await historyRead.started.promise;
    const beforeDispose = fixture.state();
    const disposal = fixture.chatManager.dispose();
    historyRead.release.resolve();
    await Promise.all([sync, disposal]);

    const state = fixture.state();
    assert.deepEqual(state.history, beforeDispose.history);
    assert.deepEqual(state.visibleMessageIds, beforeDispose.visibleMessageIds);
    fixture.dom.window.close();
});

test('history projection keeps an active stream in the newest batch and final floor', async () => {
    const pendingMessage = {
        id: 'pending-stream-floor',
        role: 'assistant',
        content: '',
        isThinking: true,
        timestamp: 100,
    };
    const fixture = createFixture({
        streamProjection: {
            snapshotConversation: () => [{
                messageId: pendingMessage.id,
                message: pendingMessage,
                context: {
                    agentId: 'agent-a',
                    topicId: 'topic-a',
                    isGroupMessage: false,
                },
                accumulatedText: '',
                streamOperationId: 'pending-operation',
            }],
            async reconcileConversation() {
                return [];
            },
        },
    });
    fixture.setPersistedHistory('agent-a', 'topic-a', Array.from({ length: 24 }, (_, index) => ({
        id: `history-floor-${index}`,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `history ${index}`,
        timestamp: index + 1,
    })));

    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    const state = fixture.state();
    assert.equal(state.history.at(-1)?.id, pendingMessage.id);
    assert.equal(state.visibleMessageIds.at(-1), pendingMessage.id);
    assert.equal(
        state.visibleMessageIds.filter(messageId => messageId === pendingMessage.id).length,
        1,
        'progressive history projection must not duplicate the active stream floor'
    );
    fixture.dom.window.close();
});

test('history load reconciles an active stream after replacing the Surface projection', async () => {
    let reconcileCalls = [];
    const fixture = createFixture({
        streamProjection: {
            async reconcileConversation(identity) {
                reconcileCalls.push(identity);
                return [];
            },
        },
    });
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    assert.equal(reconcileCalls.length, 1);
    assert.equal(reconcileCalls[0].itemType, 'agent');
    assert.equal(reconcileCalls[0].itemId, 'agent-a');
    assert.equal(reconcileCalls[0].topicId, 'topic-a');
    fixture.dom.window.close();
});

test('history sync does not delete a terminal message that commits while the file read is in flight', async () => {
    let active = true;
    const fixture = createFixture({
        streamProjection: {
            getActiveStreamingMessageId: () => active ? 'tool-terminal' : null,
        },
    });
    const selected = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selected;

    fixture.setPersistedHistory('agent-a', 'topic-a', [
        { id: 'a-message', role: 'assistant', content: 'A', timestamp: 1 },
    ]);
    const historyRead = fixture.holdNextHistoryRead();
    const sync = fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
    await historyRead.started.promise;

    // Simulate the terminal commit arriving after the file read began.
    active = false;
    fixture.setCurrentHistory([
        ...fixture.state().history,
        { id: 'tool-terminal', role: 'assistant', content: 'tool result', timestamp: 2 },
    ]);
    historyRead.release.resolve();
    await sync;

    assert.ok(fixture.state().history.some(message => message.id === 'tool-terminal'));
    fixture.dom.window.close();
});

test('JEV history sync cannot delete a pending user bubble from a pre-commit file snapshot', async () => {
    const pendingGroupMessageIds = new Set();
    const fixture = createFixture({ pendingGroupMessageIds });
    const selected = fixture.chatManager.selectItem(
        'group-jev',
        'group',
        'JEV Group',
        null,
        fixture.configs['group-jev']
    );
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('group-jev').resolve(fixture.configs['group-jev'].topics);
    await selected;

    const optimisticUser = {
        id: 'jev-pending-user',
        role: 'user',
        content: '@Nova 请回答',
        timestamp: 5,
    };
    pendingGroupMessageIds.add(optimisticUser.id);
    fixture.setCurrentHistory([...fixture.state().history, optimisticUser]);
    await fixture.window.document.defaultView.Promise.resolve();
    const bubble = fixture.window.document.createElement('div');
    bubble.className = 'message-item user';
    bubble.dataset.messageId = optimisticUser.id;
    fixture.window.document.getElementById('chatMessages').append(bubble);

    // JEV 编排刚启动时，监听器读到了用户消息落盘前的旧快照。
    await fixture.chatManager.syncHistoryFromFile('group-jev', 'group', 'topic-jev');
    assert.ok(fixture.state().history.some(message => message.id === optimisticUser.id));
    assert.ok(fixture.window.document.querySelector('[data-message-id="jev-pending-user"]'));

    // 后续快照包含该消息，发送事务得到确认并释放保护。
    fixture.setPersistedHistory('group-jev', 'topic-jev', [
        { id: 'jev-existing', role: 'assistant', content: 'JEV', timestamp: 4 },
        optimisticUser,
    ]);
    await fixture.chatManager.syncHistoryFromFile('group-jev', 'group', 'topic-jev');
    assert.equal(pendingGroupMessageIds.has(optimisticUser.id), false);

    // 确认后的真实文件删除仍应正常同步。
    fixture.setPersistedHistory('group-jev', 'topic-jev', [
        { id: 'jev-existing', role: 'assistant', content: 'JEV', timestamp: 4 },
    ]);
    await fixture.chatManager.syncHistoryFromFile('group-jev', 'group', 'topic-jev');
    assert.equal(fixture.state().history.some(message => message.id === optimisticUser.id), false);
    assert.equal(fixture.window.document.querySelector('[data-message-id="jev-pending-user"]'), null);
    fixture.dom.window.close();
});

test('creating a topic commits a selection event after the empty history identity changes', async () => {
 const fixture=createFixture();
 const selecting=fixture.chatManager.selectItem('agent-a','agent','Agent A',null,fixture.configs['agent-a']);
 await new Promise(resolve => setImmediate(resolve));
 fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);await selecting;
 const events=[];const unsubscribe=fixture.chatManager.onSelectionChange(event=>events.push({topicId:event.topicId,history:fixture.state().history}));
 const creating=fixture.chatManager.createNewTopicForItem('agent-a','agent');
 fixture.createTopicRequests.get('agent-a')[0].resolve({success:true,topicId:'topic-a-created',topicName:'Created'});
 await creating;assert.deepEqual(events,[{topicId:'topic-a-created',history:[]}]);unsubscribe();fixture.dom.window.close();
});

test('selection intent reaches followers as soon as a topic is picked, before its history has loaded', async () => {
    const fixture = createFixture();
    const selected = fixture.chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await selected;

    const intents = [];
    const commits = [];
    const unbindIntent = fixture.chatManager.onSelectionIntent(event => intents.push(event.topicId));
    const unbindCommit = fixture.chatManager.onSelectionChange(event => commits.push(event.topicId));
    const save = fixture.holdNextSettingsSave();
    const selecting = fixture.chatManager.selectTopic('topic-b-2');
    await save.started.promise;
    assert.deepEqual(intents, ['topic-b-2'], 'the side pane can follow while history is still loading');
    assert.deepEqual(commits, []);

    save.release.resolve();
    await selecting;
    assert.deepEqual(commits, ['topic-b-2']);
    unbindIntent();
    unbindCommit();
    fixture.dom.window.close();
});

test('deleting the current assistant tells selection followers that nothing is selected', async () => {
    const fixture = createFixture();
    const selecting = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selecting;
    const events = [];
    const unsubscribe = fixture.chatManager.onSelectionChange(event => events.push({ itemId: event.item?.id ?? null, topicId: event.topicId }));

    fixture.clearSelectionRefs();
    assert.equal(fixture.chatManager.displayNoItemSelected(), true);
    assert.deepEqual(events, [{ itemId: null, topicId: null }]);
    assert.deepEqual({ ...fixture.publishedSelections.at(-1) }, { itemId: null, itemType: null, topicId: null });
    unsubscribe();
    fixture.dom.window.close();
});

test('a side conversation send leaves the main topic unread state and item list alone', async () => {
    const fixture = createFixture();
    const selectedA = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selectedA;

    let sideHistory = [];
    const sideInput = fixture.window.document.createElement('textarea');
    await fixture.chatManager.handleSendMessage({
        content: 'side question',
        attachments: [],
        input: sideInput,
        conversation: {
            selectedItemRef: { get: () => ({ ...fixture.configs['agent-a'], type: 'agent', config: fixture.configs['agent-a'] }) },
            topicIdRef: { get: () => 'topic-side' },
            historyRef: { get: () => sideHistory, set: value => { sideHistory = value; } },
        },
    });
    assert.equal(fixture.sentRequests.length, 1, 'the side message was sent');
    assert.deepEqual(fixture.unreadMarks, []);
    assert.equal(fixture.unreadRefreshes(), 0);

    fixture.window.document.getElementById('messageInput').value = 'main question';
    await fixture.chatManager.handleSendMessage();
    assert.equal(fixture.sentRequests.length, 2);
    assert.deepEqual(fixture.unreadMarks, [['agent-a', 'topic-a', false]]);
    assert.equal(fixture.unreadRefreshes(), 1);
});


test('上一条回复正在后台补存时接着提问：历史变了就重读再存，不盖掉那条回复', async () => {
    for (const keepConcurrentReply of [true, false]) {
        const fixture = createFixture();
        const selectedA = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
        await new Promise(resolve => setImmediate(resolve));
        fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
        await selectedA;
        fixture.setPersistedHistory('agent-a', 'topic-side', [{ id: 'q1', role: 'user', content: '问' }]);
        const received = [], save = fixture.electronAPI.saveChatHistory;
        fixture.electronAPI.saveChatHistory = async (itemId, topicId, messages, options) => {
            received.push(options);
            if (received.length === 1 && keepConcurrentReply) {
                fixture.setPersistedHistory(itemId, topicId, [...fixture.persistedHistory(itemId, topicId), { id: 'a1', role: 'assistant', content: '答' }]);
            }
            if (options?.expectedHistory && JSON.stringify(options.expectedHistory) !== JSON.stringify(fixture.persistedHistory(itemId, topicId))) {
                throw Object.assign(new Error('历史已被其他操作修改'), { code: 'HISTORY_CONFLICT' });
            }
            return save(itemId, topicId, messages);
        };
        let history = [{ id: 'q1', role: 'user', content: '问' }];
        await fixture.chatManager.handleSendMessage({
            content: '再问', attachments: [], input: fixture.window.document.createElement('textarea'), keepConcurrentReply,
            conversation: {
                selectedItemRef: { get: () => ({ ...fixture.configs['agent-a'], type: 'agent', config: fixture.configs['agent-a'] }) },
                topicIdRef: { get: () => 'topic-side' },
                historyRef: { get: () => history, set: value => { history = value; } },
            },
        });
        assert.deepEqual(fixture.persistedHistory('agent-a', 'topic-side').map(m => m.content),
            keepConcurrentReply ? ['问', '答', '再问'] : ['问', '再问']);
        assert.equal(fixture.sentRequests.length, 1);
        if (!keepConcurrentReply) assert.deepEqual(received, [undefined], '平时的保存方式不变');
        fixture.dom.window.close();
    }
});

test('stream budget overflow invokes normal interrupt before terminal or interrupt acknowledgement', async () => {
    const acknowledgement = deferred();
    const events = [];
    const fixture = createFixture({
        settings: { enableContextCompaction: true },
        interruptHandler: { interrupt(id) { events.push(`interrupt:${id}`); return acknowledgement.promise; } },
        flowlockManager: { suspendForContextCompaction() { events.push('suspend'); } },
    });
    fixture.configs['agent-a'].contextTokenLimit = 100;
    const selecting = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
    await selecting;
    const scope = { itemId: 'agent-a', itemType: 'agent', topicId: 'topic-a' };
    const context = { agentId: 'agent-a', topicId: 'topic-a' };
    const checking = fixture.chatManager.checkStreamContextBudget({
        messageId: 'live', context, text: '结果'.repeat(100),
    });
    assert.deepEqual(events, ['suspend', 'interrupt:live']);
    assert.equal(fixture.chatManager.isContextCompacting(scope), true);
    await fixture.chatManager.checkStreamContextBudget({
        messageId: 'live', context, text: '更多结果'.repeat(100),
    });
    assert.equal(events.length, 2, 'only one interrupt per response');
    acknowledgement.resolve({ success: true });
    await checking;
    fixture.chatManager.abandonStreamContextCompaction({
        messageId: 'live',
        event: { outcome: { persistence: { error: new Error('disk unavailable') } } },
    });
    assert.equal(fixture.chatManager.isContextCompacting(scope), false);
    assert.deepEqual(events, ['suspend', 'interrupt:live'], 'failed save must not resume heartbeat');
    await fixture.chatManager.dispose();
    fixture.dom.window.close();
});


for (const mode of ['manual', 'before-send', 'stream', 'stream-flowlock']) {
    test(`compaction reply ownership: ${mode}`, async () => {
        const { createCheckpointMessage } = await import('../modules/chat/contextCompactionPrompts.js');
        const checkpoint = createCheckpointMessage(
            { diaries: [], warnings: [], sourceCount: 1 },
            '<context_checkpoint>fixture state</context_checkpoint>',
            {}, { id: 'saved-checkpoint', timestamp: 100 }
        );
        let fixture;
        let compactions = 0;
        const service = {
            isBusy: () => false,
            dispose() {},
            async compact({ history, onCommitted }) {
                compactions++;
                const next = [...history, checkpoint];
                fixture.setPersistedHistory('agent-a', 'topic-a', next);
                await onCommitted?.(next, checkpoint);
                return { history: next, message: checkpoint };
            },
        };
        fixture = createFixture({
            compactionService: service,
            settings: { enableContextCompaction: true },
            interruptHandler: { interrupt: async () => ({ success: true }) },
            flowlockManager: { isAgentLocked: () => mode === 'stream-flowlock' },
        });
        try {
            fixture.configs['agent-a'].contextTokenLimit = mode === 'before-send' ? 500 : 100;
            if (mode === 'before-send') {
                fixture.setPersistedHistory('agent-a', 'topic-a', [
                    { id: 'a-message', role: 'assistant', content: '旧'.repeat(660), timestamp: 1 },
                ]);
            }
            const selecting = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
            await new Promise(resolve => setImmediate(resolve));
            fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
            await selecting;
            const input = fixture.window.document.getElementById('messageInput');
            input.value = '保留草稿';
            if (mode === 'manual') {
                await fixture.chatManager.compactContext();
            } else if (mode === 'before-send') {
                input.value = '新问题';
                await fixture.chatManager.handleSendMessage();
            } else {
                await fixture.chatManager.checkStreamContextBudget({
                    messageId: 'overflow', context: { agentId: 'agent-a', topicId: 'topic-a' },
                    text: '工具结果'.repeat(100),
                });
                await fixture.chatManager.finishStreamContextCompaction({ messageId: 'overflow' });
            }
            assert.equal(compactions, 1);
            assert.equal(fixture.sentRequests.length, mode === 'manual' || mode === 'stream-flowlock' ? 0 : 1);
            assert.equal(fixture.persistedHistory('agent-a', 'topic-a')
                .filter(message => message.id === checkpoint.id).length, 1);
            if (mode !== 'before-send') assert.equal(input.value, '保留草稿');
            if (mode === 'stream') {
                assert.equal(fixture.sentRequests[0][2].at(-1).content, checkpoint.content);
                assert.equal(fixture.state().visibleMessageIds.filter(id => id === checkpoint.id).length, 1);
            }
        } finally {
            await fixture.chatManager.dispose();
            fixture.dom.window.close();
        }
    });
}


test('cancelling queued stream compaction prevents compression after partial reply commits', async () => {
    let compactions = 0;
    const fixture = createFixture({
        settings: { enableContextCompaction: true },
        compactionService: {
            isBusy: () => false, cancel: () => false, dispose() {},
            compact() { compactions++; throw new Error('must not run after cancellation'); },
        },
        interruptHandler: { interrupt: async () => ({ success: true }) },
    });
    try {
        fixture.configs['agent-a'].contextTokenLimit = 100;
        const selecting = fixture.chatManager.selectItem('agent-a', 'agent', 'Agent A', null, fixture.configs['agent-a']);
        await new Promise(resolve => setImmediate(resolve));
        fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
        await selecting;
        await fixture.chatManager.checkStreamContextBudget({
            messageId: 'cancel-queued', context: { agentId: 'agent-a', topicId: 'topic-a' },
            text: '工具返回'.repeat(100),
        });
        assert.equal(fixture.chatManager.isContextCompacting(), true);
        assert.equal(fixture.chatManager.cancelContextCompaction(), true);
        assert.equal(fixture.chatManager.isContextCompacting(), false);
        fixture.setPersistedHistory('agent-a', 'topic-a', [
            ...fixture.persistedHistory('agent-a', 'topic-a'),
            { id: 'cancel-queued', role: 'assistant', content: '中止前已接收内容', timestamp: 10 },
        ]);
        await fixture.chatManager.finishStreamContextCompaction({ messageId: 'cancel-queued' });
        assert.equal(compactions, 0);
        assert.equal(fixture.sentRequests.length, 0);
        assert.equal(fixture.persistedHistory('agent-a', 'topic-a').at(-1).content, '中止前已接收内容');
    } finally {
        await fixture.chatManager.dispose();
        fixture.dom.window.close();
    }
});

async function selectAdmissionFixture(fixture, id = 'agent-a') {
    const selecting = fixture.chatManager.selectItem(id, 'agent', id, null, fixture.configs[id]);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get(id).resolve(fixture.configs[id].topics);
    await selecting;
}

test('admission send consumes accepted draft without writing history or starting model', async () => {
    const requests = [];
    const fixture = createFixture({
        topicAdmissionSubmit: async request => {
            requests.push(structuredClone(request));
            return { success: true, queued: true, entryId: 'entry' };
        },
    });
    try {
        await selectAdmissionFixture(fixture);
        const input = fixture.window.document.getElementById('messageInput');
        input.value = 'queue this';
        fixture.attachmentRef.append({
            file: { type: 'text/plain', size: 3 }, originalName: 'note.txt',
            localPath: '/tmp/note.txt', _fileManagerData: { extractedText: 'abc' },
        });
        const before = fixture.historySaveCount();
        await fixture.chatManager.handleSendMessage();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].scope.topicId, 'topic-a');
        assert.equal(requests[0].message.attachments[0]._fileManagerData.extractedText, 'abc');
        assert.equal(requests[0].triggerPolicy, 'reply');
        assert.equal(input.value, '');
        assert.equal(fixture.state().attachedFiles.length, 0);
        assert.equal(fixture.historySaveCount(), before);
        assert.equal(fixture.sentRequests.length, 0);
        // 气泡先出，存盘仍只由主进程做
        assert.deepEqual(fixture.state().history.map(message => message.id), ['a-message', requests[0].message.id]);
    } finally { fixture.dom.window.close(); }
});

test('发送先出气泡：点下即清空输入框，存盘后同一条原地转正，不重读历史', async () => {
    const entered = deferred();
    const gate = deferred();
    const requests = [];
    const fixture = createFixture({
        topicAdmissionSubmit: async request => {
            requests.push(structuredClone(request));
            entered.resolve();
            await gate.promise;
            return { success: true, queued: true };
        },
    });
    try {
        await selectAdmissionFixture(fixture);
        const input = fixture.window.document.getElementById('messageInput');
        input.value = '第一句';
        const sending = fixture.chatManager.handleSendMessage();
        // 同一次点击内就生效，此时还没有任何存盘请求
        assert.equal(requests.length, 0);
        assert.equal(input.value, '');
        const sent = fixture.state().history.at(-1);
        assert.equal(sent.content, '第一句');
        assert.equal(fixture.state().visibleMessageIds.at(-1), sent.id);
        await fixture.chatManager.handleSendMessage(); // 连点第二下：输入框已空
        await entered.promise;
        input.value = '接着写的';
        gate.resolve();
        await sending;
        assert.equal(requests.length, 1);
        assert.equal(input.value, '接着写的');

        // 已受理、还没写进历史时，文件同步不能把气泡当成已删除
        await fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
        assert.equal(fixture.state().history.at(-1).id, sent.id);

        const scope = { itemId: 'agent-a', itemType: 'agent', topicId: 'topic-a' };
        assert.equal(fixture.chatManager.confirmOptimisticSend(scope, { ...sent, timestamp: 42 }), true);
        assert.equal(fixture.state().history.at(-1).timestamp, 42);
        assert.equal(fixture.state().visibleMessageIds.filter(id => id === sent.id).length, 1);
        assert.equal(fixture.chatManager.confirmOptimisticSend(scope, sent), false);
    } finally { fixture.dom.window.close(); }
});

test('发送没成功：撤回气泡，草稿和附件放回，期间写的新字也留着', async () => {
    const outcomes = {
        rejected: async () => ({ success: false, error: 'journal unavailable' }),
        thrown: async () => { throw new Error('ipc closed'); },
        preflight: async () => { throw new Error('预检没过，不应提交'); },
    };
    for (const [scenario, submit] of Object.entries(outcomes)) {
        const notices = [];
        const fixture = createFixture({
            showToastNotification: (...args) => notices.push(args),
            settings: scenario === 'preflight' ? { enableContextCompaction: true } : {},
            topicAdmissionSubmit: submit,
        });
        try {
            fixture.configs['agent-a'].contextTokenLimit = 500;
            await selectAdmissionFixture(fixture);
            const input = fixture.window.document.getElementById('messageInput');
            const text = scenario === 'preflight' ? '长'.repeat(2000) : '第一句';
            input.value = text;
            const attachment = { file: { type: 'text/plain', size: 1 }, originalName: 'a', localPath: '/tmp/a' };
            fixture.attachmentRef.append(attachment);
            const sending = fixture.chatManager.handleSendMessage();
            assert.equal(input.value, '', scenario);
            assert.equal(fixture.state().attachedFiles.length, 0, scenario);
            input.value = '第二句';
            await sending;
            assert.equal(input.value, `${text}\n\n第二句`, scenario);
            assert.equal(fixture.state().attachedFiles[0], attachment, scenario);
            assert.deepEqual(fixture.state().history.map(message => message.id), ['a-message'], scenario);
            assert.equal(fixture.state().visibleMessageIds.length, 1, scenario);
            assert.match(notices.at(-1)[0], /发送失败，草稿已保留/, scenario);
        } finally { fixture.dom.window.close(); }
    }
});

test('发出后立刻切走话题：照常发出；没成功时放回原话题的草稿，不动当前输入框', async () => {
    for (const success of [true, false]) {
        const requests = [];
        const restored = [];
        const fixture = createFixture({
            settings: { enableContextCompaction: true },
            topicAdmissionSubmit: async request => {
                requests.push(structuredClone(request));
                return success ? { success: true, queued: true } : { success: false, error: 'journal unavailable' };
            },
            mainRendererFunctions: {
                updateInactiveDraft: (scope, update) => {
                    restored.push({ scope: { ...scope }, ...update({ text: '回来后写的', attachments: [] }) });
                    return true;
                },
            },
        });
        try {
            await selectAdmissionFixture(fixture);
            const input = fixture.window.document.getElementById('messageInput');
            input.value = 'for A';
            const sending = fixture.chatManager.handleSendMessage();
            // 点下后不等任何检查就切走
            const switching = selectAdmissionFixture(fixture, 'agent-b');
            input.value = 'for B';
            await Promise.all([sending, switching]);
            assert.equal(requests.length, 1);
            assert.equal(requests[0].scope.topicId, 'topic-a');
            assert.equal(requests[0].message.content, 'for A');
            assert.equal(input.value, 'for B');
            assert.deepEqual(fixture.state().history.map(message => message.id), ['b-message']);
            assert.ok(!fixture.state().visibleMessageIds.includes(requests[0].message.id));
            // 迟到的存盘通知也不能写进别的话题
            assert.equal(fixture.chatManager.confirmOptimisticSend({ ...requests[0].scope }, requests[0].message), false);
            assert.deepEqual(JSON.parse(JSON.stringify(restored)), success ? [] : [{
                scope: { itemId: 'agent-a', itemType: 'agent', topicId: 'topic-a' },
                text: 'for A\n\n回来后写的', attachments: [],
            }]);
        } finally { fixture.dom.window.close(); }
    }
});

test('发送先等刚才的编辑存完；编辑没存成就不发，草稿放回', async () => {
    for (const saved of [true, false]) {
        const editing = deferred();
        const requests = [];
        const notices = [];
        const fixture = createFixture({
            showToastNotification: (...args) => notices.push(args),
            topicAdmissionSubmit: async request => { requests.push(request); return { success: true, queued: true }; },
            initOverrides: { historyMutationAuthority: { settled: () => editing.promise } },
        });
        try {
            await selectAdmissionFixture(fixture);
            const input = fixture.window.document.getElementById('messageInput');
            input.value = '接着问';
            const sending = fixture.chatManager.handleSendMessage();
            assert.equal(fixture.state().history.at(-1).content, '接着问');
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.equal(requests.length, 0);
            editing.resolve(saved);
            await sending;
            assert.equal(requests.length, saved ? 1 : 0);
            assert.equal(input.value, saved ? '' : '接着问');
            assert.equal(fixture.state().history.length, saved ? 2 : 1);
            if (!saved) assert.match(notices.at(-1)[0], /编辑没有保存成功，消息未发送/);
        } finally { fixture.dom.window.close(); }
    }
});

test('附件还在处理时按发送：处理完再发一次；处理失败、切走话题或草稿有改动就不发', async () => {
    for (const kind of ['done', 'failed', 'switched', 'edited']) {
        const processing = deferred();
        const requests = [];
        const notices = [];
        const fixture = createFixture({
            showToastNotification: (...args) => notices.push(args),
            topicAdmissionSubmit: async request => { requests.push(request); return { success: true, queued: true }; },
        });
        try {
            await selectAdmissionFixture(fixture);
            let pending = [processing.promise];
            fixture.attachmentRef.processingIn = () => pending;
            const input = fixture.window.document.getElementById('messageInput');
            input.value = '看看这个文件';
            const sending = Promise.all([fixture.chatManager.handleSendMessage(), fixture.chatManager.handleSendMessage()]);
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(requests.length, 0);
            if (kind === 'edited') input.value = '看看这个文件，还有';
            if (kind === 'switched') await fixture.chatManager.selectTopic('topic-b-2');
            pending = [];
            processing.resolve(kind !== 'failed');
            await sending;
            assert.equal(requests.length, kind === 'done' ? 1 : 0, kind);
            if (kind !== 'done') assert.match(notices.at(-1)[0], /消息未发送，草稿已保留/);
        } finally { fixture.dom.window.close(); }
    }
});

test('没能马上入场的消息改由暂挂队列显示；按停止交回时撤掉气泡并放回输入框', async () => {
    const fixture = createFixture({ topicAdmissionSubmit: async () => ({ success: true, queued: true }) });
    try {
        await selectAdmissionFixture(fixture);
        const input = fixture.window.document.getElementById('messageInput');
        const send = async text => {
            input.value = text;
            await fixture.chatManager.handleSendMessage();
            return fixture.state().history.at(-1);
        };
        const queued = await send('排队');
        const entry = { message: { id: queued.id }, state: 'queued', deferred: false };
        fixture.chatManager.reconcileOptimisticSends([entry]);
        assert.equal(fixture.state().history.at(-1).id, queued.id);
        fixture.chatManager.reconcileOptimisticSends([{ ...entry, deferred: true }]);
        assert.deepEqual(fixture.state().history.map(message => message.id), ['a-message']);
        assert.equal(input.value, ''); // 已受理，草稿由队列条目负责

        const stopped = await send('按停止');
        fixture.chatManager.restoreSentDrafts([stopped]);
        assert.equal(input.value, '按停止');
        // 刷新过窗口、没有草稿留底：文字和附件都从消息里取回
        fixture.chatManager.restoreSentDrafts([{ id: 'reloaded', content: '刷新前', attachments: [
            { type: 'text/plain', src: '/tmp/a', name: 'a.txt', size: 1, _fileManagerData: { hash: 'h' } }] }]);
        assert.equal(input.value, '刷新前\n\n按停止');
        assert.deepEqual(JSON.parse(JSON.stringify(fixture.state().attachedFiles)), [{ originalName: 'a.txt', localPath: '/tmp/a',
            file: { name: 'a.txt', type: 'text/plain', size: 1 }, _fileManagerData: { hash: 'h' } }]);
        assert.deepEqual(fixture.state().history.map(message => message.id), ['a-message']);
        assert.equal(fixture.state().visibleMessageIds.length, 1);
    } finally { fixture.dom.window.close(); }
});

test('admission rejection preserves draft and attachments without optimistic history', async () => {
    const fixture = createFixture({
        topicAdmissionSubmit: async () => ({ success: false, error: 'journal unavailable' }),
    });
    try {
        await selectAdmissionFixture(fixture);
        const input = fixture.window.document.getElementById('messageInput');
        input.value = 'retain';
        const attachment = { file: { type: 'text/plain', size: 1 }, originalName: 'a', localPath: '/tmp/a' };
        fixture.attachmentRef.append(attachment);
        await fixture.chatManager.handleSendMessage();
        assert.equal(input.value, 'retain');
        assert.equal(fixture.state().attachedFiles.length, 1);
        assert.deepEqual(fixture.state().history.map(message => message.id), ['a-message']);
        assert.equal(fixture.sentRequests.length, 0);
    } finally { fixture.dom.window.close(); }
});

test('late admission acceptance cannot consume another topic draft', async () => {
    const gate = deferred();
    const entered = deferred();
    const requests = [];
    const fixture = createFixture({
        topicAdmissionSubmit: async request => {
            requests.push(structuredClone(request));
            entered.resolve();
            await gate.promise;
            return { success: true, queued: true };
        },
    });
    try {
        await selectAdmissionFixture(fixture);
        const input = fixture.window.document.getElementById('messageInput');
        input.value = 'for A';
        const sending = fixture.chatManager.handleSendMessage();
        await entered.promise;
        await selectAdmissionFixture(fixture, 'agent-b');
        input.value = 'for B';
        gate.resolve();
        await sending;
        assert.equal(requests[0].scope.itemId, 'agent-a');
        assert.equal(requests[0].message.content, 'for A');
        assert.equal(input.value, 'for B');
        assert.equal(fixture.state().selected.id, 'agent-b');
        assert.deepEqual(fixture.state().history.map(message => message.id), ['b-message']);
        assert.equal(fixture.sentRequests.length, 0);
    } finally { fixture.dom.window.close(); }
});


test('file sync protects every active stream and non-streaming local thinking placeholder', async () => {
    const fixture = createFixture({
        streamProjection: {
            snapshotConversation: () => ['live-1', 'live-2'].map(messageId => ({ messageId })),
        },
    });
    try {
        await selectAdmissionFixture(fixture);
        const local = [
            { id: 'live-1', role: 'assistant', content: 'one', timestamp: 10 },
            { id: 'live-2', role: 'assistant', content: 'two', timestamp: 20 },
            { id: 'non-stream-thinking', role: 'assistant', content: 'thinking', isThinking: true, timestamp: 30 },
        ];
        fixture.setCurrentHistory([...fixture.state().history.filter(m => !m.id.startsWith('live-')), ...local]);
        fixture.setPersistedHistory('agent-a', 'topic-a', [{ id: 'a-message', role: 'assistant', content: 'A', timestamp: 1 }]);
        await fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
        for (const message of local) assert.ok(fixture.state().history.some(m => m.id === message.id));
        assert.deepEqual(fixture.state().history.filter(m => m.id.startsWith('live-')).map(m => m.id), ['live-1', 'live-2']);
    } finally { fixture.dom.window.close(); }
});

test('a file notification skipped during send is replayed after the send transaction', async () => {
    const fixture = createFixture();
    try {
        await selectAdmissionFixture(fixture);
        const gate = fixture.holdNextVcpRequest();
        const sending = fixture.chatManager.handleSendMessage({ content: 'send', attachments: [] });
        await gate.started.promise;
        const external = { id: 'external-during-send', role: 'assistant', content: 'external', timestamp: 100 };
        fixture.setPersistedHistory('agent-a', 'topic-a', [...fixture.persistedHistory('agent-a', 'topic-a'), external]);
        await fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
        assert.equal(fixture.state().history.some(m => m.id === external.id), false);
        gate.release.resolve();
        await sending;
        assert.ok(fixture.state().history.some(m => m.id === external.id));
        assert.ok(fixture.state().history.some(m => m.isThinking), 'local thinking placeholder must survive compensation');
    } finally { fixture.dom.window.close(); }
});

test('watcher starts after projection and compensates changes made before startup', async () => {
    const fixture = createFixture();
    const entered = deferred();
    const gate = deferred();
    const events = [];
    const render = fixture.messageRenderer.renderHistory;
    fixture.messageRenderer.renderHistory = async messages => {
        events.push('render');
        entered.resolve();
        await gate.promise;
        await render(messages);
        events.push('rendered');
    };
    fixture.electronAPI.watcherStart = async () => { events.push('watcher'); };
    try {
        const selecting = fixture.chatManager.selectItem('agent-a', 'agent', 'A', null, fixture.configs['agent-a']);
        await new Promise(resolve => setImmediate(resolve));
        fixture.topicRequests.get('agent-a').resolve(fixture.configs['agent-a'].topics);
        await entered.promise;
        fixture.setPersistedHistory('agent-a', 'topic-a', [
            ...fixture.persistedHistory('agent-a', 'topic-a'),
            { id: 'before-watcher', role: 'assistant', content: 'external', timestamp: 2 },
        ]);
        await fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
        assert.deepEqual(events, ['render']);
        gate.resolve();
        await selecting;
        assert.deepEqual(events, ['render', 'rendered', 'watcher']);
        assert.ok(fixture.state().history.some(m => m.id === 'before-watcher'));
        assert.equal(fixture.state().visibleMessageIds.filter(id => id === 'before-watcher').length, 1);
    } finally { fixture.dom.window.close(); }
});

test('normal compaction consumption wakes boundary wait without timeout cancellation', async () => {
    const interruptEntered = deferred();
    const compactGate = deferred();
    const cancellations = [];
    const fixture = createFixture({
        settings: { enableContextCompaction: true },
        interruptHandler: { interrupt: async () => { interruptEntered.resolve(); return { success: true }; } },
        compactionService: {
            isBusy: () => false, dispose() {},
            compact: () => compactGate.promise,
        },
    });
    try {
        fixture.configs['agent-a'].contextTokenLimit = 10;
        await selectAdmissionFixture(fixture);
        const checking = fixture.chatManager.checkStreamContextBudget({
            messageId: 'settled', context: { agentId: 'agent-a', topicId: 'topic-a' },
            text: 'tool result'.repeat(100), cancelStream: (...args) => cancellations.push(args),
        });
        await interruptEntered.promise;
        const finishing = fixture.chatManager.finishStreamContextCompaction({ messageId: 'settled' });
        await checking;
        assert.deepEqual(cancellations, [], 'normal wakeup is not a timeout even while intent remains owned');
        compactGate.resolve(null);
        await finishing;
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});


test('late budget IPC cannot acquire a lease after stream finalization', async () => {
    let active = true;
    let suspensions = 0;
    const gate = deferred();
    const fixture = createFixture({
        streamProjection: { isMessageActive: () => active },
        flowlockManager: { suspendForContextCompaction() { suspensions++; } },
    });
    try {
        fixture.electronAPI.topicAdmissionList = () => gate.promise;
        fixture.electronAPI.topicAdmissionRelay = async () => ({ success: true });
        const checking = fixture.chatManager.checkStreamContextBudget({
            messageId: 'late', context: { agentId: 'agent-a', topicId: 'topic-a', admissionToken: 'token' },
            text: 'result',
        });
        active = false;
        fixture.chatManager.abandonStreamContextCompaction({ messageId: 'late' });
        gate.resolve({ success: true, entries: [{
            scope: { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' }, state: 'queued',
        }] });
        await checking;
        assert.equal(suspensions, 0);
        assert.equal(fixture.chatManager.hasStreamAdmissionRelay('late'), false);
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});

for (const mode of ['cancel', 'error', 'handoff', 'settled-before-interrupt']) {
    test(`stream relay lease ownership: ${mode}`, async () => {
        const lease = {};
        const resumed = [];
        const interrupt = deferred();
        const fixture = createFixture({
            interruptHandler: { interrupt: () => interrupt.promise },
            flowlockManager: {
                suspendForContextCompaction: () => lease,
                resumeAfterContextCompaction: value => resumed.push(value),
            },
        });
        try {
            fixture.electronAPI.topicAdmissionList = async () => ({
                success: true, entries: [{
                    scope: { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' }, state: 'queued',
                }],
            });
            fixture.electronAPI.topicAdmissionRelay = async () => {
                if (mode === 'error') throw new Error('relay unavailable');
                return { success: true };
            };
            fixture.electronAPI.topicAdmissionRelease = async () => ({ success: true });
            fixture.electronAPI.topicAdmissionUncertain = async () => ({ success: true });
            const context = { agentId: 'agent-a', topicId: 'topic-a', admissionToken: 'token' };
            const checking = fixture.chatManager.checkStreamContextBudget({ messageId: 'relay', context, text: 'result' });
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(fixture.chatManager.hasStreamAdmissionRelay('relay'), true);
            if (mode === 'settled-before-interrupt') {
                fixture.chatManager.abandonStreamContextCompaction({ messageId: 'relay' });
            } else {
                if (mode === 'cancel') fixture.chatManager.cancelStreamAdmissionRelay('relay');
                const finishing = fixture.chatManager.finishStreamAdmissionRelay({ messageId: 'relay', context });
                if (mode === 'error') await assert.rejects(finishing, /relay unavailable/);
                else await finishing;
            }
            interrupt.resolve({ success: true });
            await checking;
            fixture.chatManager.abandonStreamContextCompaction({ messageId: 'relay' });
            assert.equal(resumed.length, mode === 'handoff' ? 0 : 1);
            if (resumed.length) assert.equal(resumed[0], lease);
            assert.equal(fixture.chatManager.hasStreamAdmissionRelay('relay'), false);
        } finally { interrupt.resolve({ success: true }); await fixture.chatManager.dispose(); fixture.dom.window.close(); }
    });
}


test('attachment upload preserves concurrent durable replies and local placeholders', async () => {
    const fixture = createFixture();
    try {
        await selectAdmissionFixture(fixture);
        const gate = deferred();
        fixture.electronAPI.handleFileDrop = () => gate.promise;
        fixture.setCurrentHistory([...fixture.state().history,
            { id: 'thinking', role: 'assistant', content: '', isThinking: true }]);
        const adding = fixture.chatManager.addAttachmentsToMessage('a-message', []);
        fixture.setPersistedHistory('agent-a', 'topic-a', [...fixture.persistedHistory('agent-a', 'topic-a'),
            { id: 'finished-reply', role: 'assistant', content: 'saved concurrently' }]);
        gate.resolve([{ success: true, name: 'note.txt', attachment: { internalPath: '/note.txt' } }]);
        await adding;
        const durable = fixture.persistedHistory('agent-a', 'topic-a');
        assert.ok(durable.some(message => message.id === 'finished-reply'));
        assert.equal(durable.some(message => message.isThinking), false);
        assert.equal(durable[0].attachments[0].name, 'note.txt');
        assert.ok(fixture.state().history.some(message => message.id === 'thinking'));
        await fixture.chatManager.removeAttachmentFromMessage('a-message', 0);
        assert.equal(fixture.persistedHistory('agent-a', 'topic-a')[0].attachments.length, 0);
        assert.ok(fixture.persistedHistory('agent-a', 'topic-a').some(message => message.id === 'finished-reply'));
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});

test('late branch creation persists its source history without stealing a newer topic', async () => {
    const fixture = createFixture();
    try {
        await selectAdmissionFixture(fixture, 'agent-b');
        const creating = fixture.chatManager.handleCreateBranch(fixture.state().history[0]);
        await new Promise(resolve => setImmediate(resolve));
        await fixture.chatManager.selectTopic('topic-b-2');
        fixture.createTopicRequests.get('agent-b')[0].resolve({ success: true, topicId: 'branch-b' });
        await creating;
        assert.equal(fixture.state().topicId, 'topic-b-2');
        assert.equal(fixture.persistedHistory('agent-b', 'branch-b')[0].id, 'b-message');
        assert.deepEqual(fixture.state().history.map(message => message.id), ['b2-message']);
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});


test('floor compaction passes its boundary and immediately projects checkpoint in durable order', async () => {
    const { createCheckpointMessage } = await import('../modules/chat/contextCompactionPrompts.js');
    const checkpoint = createCheckpointMessage({ diaries: [], warnings: [], sourceCount: 1 }, 'floor report');
    let receivedBoundary;
    let fixture;
    fixture = createFixture({
        compactionService: {
            isBusy: () => false, dispose() {},
            async compact({ history, throughMessageId, onCommitted }) {
                receivedBoundary = throughMessageId;
                const next = [history[0], checkpoint, ...history.slice(1)];
                fixture.setPersistedHistory('agent-a', 'topic-a', next);
                await onCommitted(next, checkpoint);
                return { history: next, message: checkpoint };
            },
        },
    });
    try {
        fixture.setPersistedHistory('agent-a', 'topic-a', [
            { id: 'a-message', role: 'user', content: 'A', timestamp: 1 },
            { id: 'tail', role: 'assistant', content: 'B', timestamp: 2 },
        ]);
        await selectAdmissionFixture(fixture);
        const originalBubble = fixture.window.document.querySelector('[data-message-id="tail"]');
        await fixture.chatManager.compactContext({ throughMessageId: 'a-message' });
        assert.equal(receivedBoundary, 'a-message');
        const expected = ['a-message', checkpoint.id, 'tail'];
        assert.deepEqual(fixture.state().history.map(message => message.id), expected);
        assert.deepEqual(fixture.state().visibleMessageIds, expected);
        assert.equal(fixture.window.document.querySelector('[data-message-id="tail"]'), originalBubble);
        await fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
        assert.deepEqual(fixture.state().history.map(message => message.id), expected);
        assert.deepEqual(fixture.state().visibleMessageIds, expected);
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});

test('file sync inserts an external newer-created checkpoint at its durable floor', async () => {
    const { createCheckpointMessage } = await import('../modules/chat/contextCompactionPrompts.js');
    const checkpoint = createCheckpointMessage({ diaries: [], warnings: [], sourceCount: 1 }, 'external report');
    const fixture = createFixture();
    try {
        const first = { id: 'a-message', role: 'user', content: 'A', timestamp: 1 };
        const tail = { id: 'tail', role: 'assistant', content: 'B', timestamp: 2 };
        fixture.setPersistedHistory('agent-a', 'topic-a', [first, tail]);
        await selectAdmissionFixture(fixture);
        fixture.setPersistedHistory('agent-a', 'topic-a', [first, checkpoint, tail]);
        await fixture.chatManager.syncHistoryFromFile('agent-a', 'agent', 'topic-a');
        const expected = ['a-message', checkpoint.id, 'tail'];
        assert.deepEqual(fixture.state().history.map(message => message.id), expected);
        assert.deepEqual(fixture.state().visibleMessageIds, expected);
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});

test('a stale context-menu scope cannot compress the newly selected topic', async () => {
    let calls = 0;
    const fixture = createFixture({
        compactionService: {
            isBusy: () => false, dispose() {},
            compact() { calls++; },
        },
    });
    try {
        await selectAdmissionFixture(fixture, 'agent-b');
        await assert.rejects(fixture.chatManager.compactContext({
            scope: { itemId: 'agent-a', itemType: 'agent', topicId: 'topic-a' },
            throughMessageId: 'a-message',
        }), /话题已切换/);
        assert.equal(calls, 0);
    } finally { await fixture.chatManager.dispose(); fixture.dom.window.close(); }
});

test('ordinary send preflight counts expanded text before compaction or admission (#361)', async () => {
    for (const scenario of ['oversized', 'fits-after-compaction', 'still-oversized']) {
        const oversized = scenario === 'oversized';
        const notices = [];
        const compacted = [];
        const submitted = [];
        let fixture;
        const oldMessage = {
            id: 'a-message', role: 'assistant', content: '旧'.repeat(oversized ? 100 : 375), timestamp: 1,
        };
        fixture = createFixture({
            settings: { enableContextCompaction: true },
            showToastNotification: (...args) => notices.push(args),
            topicAdmissionSubmit: async request => {
                submitted.push(request);
                return { success: true, queued: true };
            },
            compactionService: {
                isBusy: () => false, cancel: () => false, dispose() {},
                async compact({ history, onCommitted }) {
                    compacted.push(Array.from(history, message => message.id));
                    const checkpoint = {
                        id: 'checkpoint', role: 'user',
                        content: scenario === 'still-oversized' ? '摘'.repeat(600) : '旧话题摘要',
                        contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: '旧话题摘要' },
                    };
                    await onCommitted([oldMessage, checkpoint], checkpoint);
                    return { success: true };
                },
            },
        });
        try {
            fixture.configs['agent-a'].contextTokenLimit = 500;
            fixture.setPersistedHistory('agent-a', 'topic-a', [oldMessage]);
            await selectAdmissionFixture(fixture);
            const input = fixture.window.document.getElementById('messageInput');
            input.value = '请阅读';
            const extractedText = '文'.repeat(oversized ? 1000 : 300);
            const attachment = {
                file: { type: 'text/plain', size: extractedText.length }, originalName: 'note.txt',
                localPath: '/tmp/note.txt', _fileManagerData: { extractedText },
            };
            const originalAttachments = fixture.attachmentRef.append(attachment);

            await fixture.chatManager.handleSendMessage();

            assert.equal(fixture.historySaveCount(), 0);
            assert.equal(fixture.sentRequests.length, 0);
            if (oversized) {
                assert.deepEqual(compacted, []);
                assert.deepEqual(submitted, []);
                assert.match(notices.at(-1)?.[0], /草稿已保留.*展开附件.*超过上限 500/);
                assert.equal(input.value, '请阅读');
                assert.deepEqual([...fixture.attachmentRef.get()], [...originalAttachments]);
                assert.deepEqual(Array.from(fixture.state().history, message => message.id), ['a-message']);
            } else {
                assert.deepEqual(compacted, [['a-message']]);
                if (scenario === 'still-oversized') {
                    assert.deepEqual(submitted, []);
                    assert.match(notices.at(-1)?.[0], /草稿已保留.*压缩后的请求.*超过上限 500/);
                    assert.equal(input.value, '请阅读');
                    assert.deepEqual([...fixture.attachmentRef.get()], [...originalAttachments]);
                    continue;
                }
                assert.equal(submitted.length, 1);
                assert.equal(submitted[0].message.content, '请阅读');
                assert.equal(submitted[0].message.attachments[0]._fileManagerData.extractedText, extractedText);
                assert.equal(input.value, '');
                // 压缩快照补进历史后，刚发的气泡仍在最后
                assert.deepEqual(Array.from(fixture.state().history, message => message.id), ['a-message', 'checkpoint', submitted[0].message.id]);
                assert.deepEqual(fixture.state().visibleMessageIds, ['a-message', 'checkpoint', submitted[0].message.id]);
            }
        } finally {
            fixture.dom.window.close();
        }
    }
});

test('admission send re-populates {{VCPChatCanvas}} placeholder, dispatches input event, and deduplicates stop-retract drafts while Canvas is open', async () => {
    const requests = [];
    const fixture = createFixture({
        topicAdmissionSubmit: async request => {
            requests.push(structuredClone(request));
            return { success: true, queued: true, entryId: `entry-${requests.length}` };
        },
    });
    try {
        await selectAdmissionFixture(fixture);
        const input = fixture.window.document.getElementById('messageInput');
        let inputEvents = 0;
        input.addEventListener('input', () => { inputEvents += 1; });

        // 1) Canvas 独立视窗存在且开启自动填入：带占位符发送后自动补位并触发 input 事件
        fixture.canvas.emitContent({ path: 'canvas.md', autoFillPlaceholder: true });
        assert.equal(fixture.chatManager.isCanvasAutoFillActive(), true);
        assert.equal(input.value, '{{VCPChatCanvas}}');
        inputEvents = 0;

        input.value = '帮我重构这个函数 {{VCPChatCanvas}}';
        await fixture.chatManager.handleSendMessage();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].message.content, '帮我重构这个函数 {{VCPChatCanvas}}');
        assert.equal(input.value, '{{VCPChatCanvas}}');
        assert.equal(inputEvents, 1);

        // 2) 发出后 3 秒内按停止撤回：若当前框内仅是自动补位的 {{VCPChatCanvas}} 且原稿已含占位符，不重复叠出两份占位符
        fixture.chatManager.restoreSentDrafts([requests[0].message]);
        assert.equal(input.value, '帮我重构这个函数 {{VCPChatCanvas}}');

        // 3) 用户手动删掉占位符只发纯文本：发送后依然在新一轮空对话框自动补位 {{VCPChatCanvas}}
        input.value = '这轮不带画布正文';
        inputEvents = 0;
        await fixture.chatManager.handleSendMessage();
        assert.equal(requests.length, 2);
        assert.equal(requests[1].message.content, '这轮不带画布正文');
        assert.equal(input.value, '{{VCPChatCanvas}}');
        assert.equal(inputEvents, 1);

        // 4) Canvas 关闭自动填入或关闭窗口后，发送不再补位
        fixture.canvas.emitContent({ path: 'canvas.md', autoFillPlaceholder: false });
        assert.equal(fixture.chatManager.isCanvasAutoFillActive(), false);
        assert.equal(input.value, '');
        input.value = '关闭自动填入后的消息';
        await fixture.chatManager.handleSendMessage();
        assert.equal(input.value, '');

        fixture.canvas.emitContent({ path: 'canvas.md', autoFillPlaceholder: true });
        fixture.canvas.emitClosed();
        assert.equal(fixture.chatManager.isCanvasAutoFillActive(), false);
        input.value = '关窗后的消息';
        await fixture.chatManager.handleSendMessage();
        assert.equal(input.value, '');
    } finally {
        fixture.dom.window.close();
    }
});

test('group send awaits groupRenderer admission outcome before re-populating {{VCPChatCanvas}} and preserves draft on failure', async () => {
    let shouldSucceed = false;
    let fixture;
    fixture = createFixture({
        groupRenderer: {
            isPendingUserMessage: () => false,
            acknowledgePendingUserMessage: () => {},
            loadGroupChatHistory: async () => {},
            handleSendGroupMessage: async () => {
                if (!shouldSucceed) return { success: false, error: 'queue rejected' };
                const input = fixture.window.document.getElementById('messageInput');
                input.value = '';
                fixture.attachmentRef.set([]);
                return { success: true, queued: true };
            },
        },
    });
    try {
        const selecting = fixture.chatManager.selectItem('group-jev', 'group', 'JEV Group', null, fixture.configs['group-jev']);
        await new Promise(resolve => setImmediate(resolve));
        fixture.topicRequests.get('group-jev').resolve(fixture.configs['group-jev'].topics);
        await selecting;

        const input = fixture.window.document.getElementById('messageInput');
        fixture.canvas.emitContent({ path: 'group-canvas.md', autoFillPlaceholder: true });

        // 群聊入队失败：保留原草稿，不被提前清空或覆盖为裸占位符
        input.value = '群聊失败保留草稿 {{VCPChatCanvas}}';
        await fixture.chatManager.handleSendMessage();
        assert.equal(input.value, '群聊失败保留草稿 {{VCPChatCanvas}}');

        // 群聊入队成功：清空后自动补位 {{VCPChatCanvas}} 并触发冒泡 input 事件
        shouldSucceed = true;
        let inputEvents = 0;
        input.addEventListener('input', () => { inputEvents += 1; });
        await fixture.chatManager.handleSendMessage();
        assert.equal(input.value, '{{VCPChatCanvas}}');
        assert.equal(inputEvents, 1);
    } finally {
        fixture.dom.window.close();
    }
});

test('switching topics reads history while the selection is still being saved', async () => {
    const fixture = createFixture();
    const { chatManager } = fixture;
    const opening = chatManager.selectItem('agent-b', 'agent', 'Agent B', null, fixture.configs['agent-b']);
    await new Promise(resolve => setImmediate(resolve));
    fixture.topicRequests.get('agent-b').resolve(fixture.configs['agent-b'].topics);
    await opening;
    try {
        const saving = fixture.holdNextSettingsSave();
        const reading = fixture.holdNextHistoryRead();
        const selecting = chatManager.selectTopic('topic-b-2');
        await saving.started.promise;
        await Promise.race([
            reading.started.promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('history read waited for the settings save')), 200)),
        ]);
        reading.release.resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(fixture.window.document.querySelector('[data-message-id="b2-message"]'), null, '保存完成前不画');
        saving.release.resolve();
        await selecting;
        assert.ok(fixture.window.document.querySelector('[data-message-id="b2-message"]'));
    } finally {
        fixture.dom.window.close();
    }
});
