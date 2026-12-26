'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const topicUnread = require('../modules/shared/topicUnread');
const { applyAgentTopicDTO } = require('../VCPDistributedServer/Plugin/VCPMobileSync/dto/topic.dto');
const { recordLine } = require('../modules/deskpet/idleChat');
const AgentConfigManager = require('../modules/utils/agentConfigManager');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { PluginAgentOperationService } = require('../modules/services/pluginAgentOperationService');

async function waitFor(predicate, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
        const value = predicate();
        if (value) return value;
        if (Date.now() >= deadline) {
            throw new Error('Timed out waiting for condition in topic-unread-unified.test.js');
        }
        await new Promise(r => setTimeout(r, 10));
    }
}

test('topicUnread uses topic.unread === true as the single persistent authority across manual, plugin, deskpet, sync, and legacy markers', () => {
    const aiOnlyHistory = [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: 'thinking...', isThinking: true },
        { role: 'assistant', content: 'first task dispatch' },
        { role: 'assistant', content: 'completed work' },
    ];
    const participatedHistory = [
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: 'hi there' },
        { role: 'assistant', content: 'new follow-up' },
    ];

    // 1. Marked read (unread: false) MUST always return 0 even on AI-only topics (fixes "Mark as Read" bug)
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't1', unread: false }, aiOnlyHistory), 0);
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't1', unread: false, unreadSource: 'plugin' }, aiOnlyHistory), 0);
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't1' }, aiOnlyHistory), 0);

    // 2. Manual unread bookmark ALWAYS returns -1 (dot-only) regardless of history shape
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't2', unread: true, unreadSource: 'manual' }, []), -1);
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't2', unread: true, unreadSource: 'manual' }, aiOnlyHistory), -1);
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't2', unread: true, unreadSource: 'manual' }, participatedHistory), -1);
    assert.equal(topicUnread.isStaleLegacyUnreadMarker({ id: 't2', unread: true, unreadSource: 'manual' }, participatedHistory), false);

    // 3. Authoritative programmatic unread ('plugin' | 'deskpet' | 'sync')
    // - Empty history (between prepareDispatchTopic and admission commit) -> -1 dot
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't3', unread: true, unreadSource: 'plugin' }, []), -1);
    // - AI-only history -> exact numeric assistant count (ignoring system & isThinking)
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't3', unread: true, unreadSource: 'plugin' }, aiOnlyHistory), 2);
    // - Multi-turn topic with prior user participation (e.g. reused DeskPet idleChat or MobileSync) -> stays -1, NOT stale
    for (const source of ['plugin', 'deskpet', 'sync', 'auto']) {
        const topic = { id: `t_${source}`, unread: true, unreadSource: source };
        assert.equal(topicUnread.isStaleLegacyUnreadMarker(topic, participatedHistory), false, `${source} must not be treated as stale`);
        assert.equal(topicUnread.calculateTopicUnreadCount(topic, participatedHistory), -1);
    }

    // 4. Legacy marker without unreadSource: valid before user participation, stale after user participation
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't_leg', unread: true }, aiOnlyHistory), 2);
    assert.equal(topicUnread.isStaleLegacyUnreadMarker({ id: 't_leg', unread: true }, participatedHistory), true);
    assert.equal(topicUnread.calculateTopicUnreadCount({ id: 't_leg', unread: true }, participatedHistory), 0);
});

test('TopicSponsor, MobileSync, and DeskPet idleChat stamp authoritative unreadSource metadata consistently', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-unread-unified-'));
    t.after(async () => { await fs.remove(root); });

    const agentDir = path.join(root, 'Agents');
    const userDataDir = path.join(root, 'UserData');
    const manager = new AgentConfigManager(agentDir);
    const historyQueue = new HistoryMutationQueue({ userDataDir });
    t.after(async () => { await historyQueue.dispose(); });

    await manager.writeAgentConfig('hana', {
        name: 'HANNA',
        topics: [{ id: 't_init', name: '初始话题', createdAt: 100, unread: false }],
    });
    await historyQueue.replace({ itemId: 'hana', itemType: 'agent', topicId: 't_init' }, []);

    const service = new PluginAgentOperationService({
        agentDir,
        userDataDir,
        appDataRoot: root,
        agentConfigManager: manager,
        historyMutationQueue: historyQueue,
    });

    // 1. TopicSponsor CreateTopic stamps unread: true + unreadSource: 'plugin'
    const created = await service.processTopicCommand({
        command: 'CreateTopic',
        maid: 'HANNA',
        topic_name: '主动早安',
        initial_message: '早上好！',
    });
    let cfg = await manager.readAgentConfig('hana');
    const createdTopic = cfg.topics.find(row => row.id === created.topic_id);
    assert.equal(createdTopic.unread, true);
    assert.equal(createdTopic.unreadSource, 'plugin');

    // 2. TopicSponsor prepareDispatchTopic (mode="new_topic") stamps unread: true + unreadSource: 'plugin'
    const dispatched = await service.prepareDispatchTopic({
        agent: { id: 'hana', name: 'HANNA' },
        speaker: { id: 'kerr', name: 'Kerr' },
        sourceId: 't_init',
        title: '派工核验',
        key: 'abcdef1234567890abcdef1234567890',
        fingerprint: 'fp_1',
        flowlock: false,
    });
    assert.equal(dispatched.topic.unread, true);
    assert.equal(dispatched.topic.unreadSource, 'plugin');

    // 3. MobileSync applySyncedAgentTopics & applyAgentTopicDTO stamp 'sync' and clean up on false
    await service.applySyncedAgentTopics('hana', [{
        id: 't_init',
        ownerId: 'hana',
        name: '初始话题',
        createdAt: 100,
        locked: true,
        unread: true,
    }]);
    cfg = await manager.readAgentConfig('hana');
    assert.equal(cfg.topics.find(row => row.id === 't_init').unreadSource, 'sync');

    await service.applySyncedAgentTopics('hana', [{
        id: 't_init',
        ownerId: 'hana',
        name: '初始话题',
        createdAt: 100,
        locked: true,
        unread: false,
    }]);
    cfg = await manager.readAgentConfig('hana');
    assert.equal(cfg.topics.find(row => row.id === 't_init').unread, false);
    assert.equal('unreadSource' in cfg.topics.find(row => row.id === 't_init'), false);

    const dtoTarget = { id: 'dto_1', name: 'DTO', createdAt: 1, unread: false };
    applyAgentTopicDTO(dtoTarget, { id: 'dto_1', name: 'DTO', createdAt: 1, unread: true });
    assert.equal(dtoTarget.unreadSource, 'sync');
    applyAgentTopicDTO(dtoTarget, { id: 'dto_1', name: 'DTO', createdAt: 1, unread: false });
    assert.equal('unreadSource' in dtoTarget, false);

    // 4. DeskPet idleChat stamps unreadSource: 'deskpet' on creation and reuse (preserving 'manual')
    const updateConfig = (agentId, updater) => manager.updateAgentConfig(agentId, existing => updater(existing).config);
    const idleTopicId = await recordLine({
        agent: { id: 'hana', name: 'HANNA' },
        text: '今天天气不错～',
        updateConfig,
        historyQueue,
        submit: async () => ({ success: true, queued: true }),
        now: 500,
    });
    cfg = await manager.readAgentConfig('hana');
    assert.equal(cfg.topics.find(row => row.id === idleTopicId).unreadSource, 'deskpet');

    // Simulate user replying in idle topic, then DeskPet speaking again -> stays unread (-1 dot)
    await historyQueue.mutate({ itemId: 'hana', itemType: 'agent', topicId: idleTopicId }, h => [
        ...h,
        { id: 'u1', role: 'user', content: '确实不错', timestamp: 501 },
    ]);
    await recordLine({
        agent: { id: 'hana', name: 'HANNA' },
        text: '晚上喝热咖啡吗？',
        updateConfig,
        historyQueue,
        submit: async () => ({ success: true, queued: true }),
        now: 600,
    });
    cfg = await manager.readAgentConfig('hana');
    const reusedIdle = cfg.topics.find(row => row.id === idleTopicId);
    const idleHistory = await historyQueue.read({ itemId: 'hana', itemType: 'agent', topicId: idleTopicId });
    assert.equal(reusedIdle.unread, true);
    assert.equal(reusedIdle.unreadSource, 'deskpet');
    assert.equal(topicUnread.calculateTopicUnreadCount(reusedIdle, idleHistory), -1);
});

test('TopicListManager short-circuits unread filter IO, updates background dispatched topics live, and hides unread menu on groups', async () => {
    const repoRoot = path.resolve(__dirname, '..');
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <aside class="sidebar active">
            <div id="tabContentTopics" class="tab-content active">
                <div class="topics-header-container">
                    <input id="topicSearchInput" value="" />
                </div>
                <div class="sidebar-list-scroll"><ul id="topicList" class="topic-list"></ul></div>
            </div>
        </aside>
    </body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    window.requestAnimationFrame = cb => setTimeout(cb, 0);
    window.cancelAnimationFrame = clearTimeout;
    const observed = [];
    window.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; }
        observe(el) { observed.push({ el, cb: this.cb }); }
        unobserve() {}
        disconnect() {}
    };
    window.eval(await fs.readFile(path.join(repoRoot, 'modules/shared/topicOrder.js'), 'utf8'));
    window.eval(await fs.readFile(path.join(repoRoot, 'modules/shared/topicUnread.js'), 'utf8'));
    window.eval(await fs.readFile(path.join(repoRoot, 'modules/topicListManager.js'), 'utf8'));

    let activityHandler = null;
    let badgeRefreshes = 0;
    let fullItemReloads = 0;
    const unreadSetCalls = [];
    const historyReads = [];

    const agentTopics = [
        { id: 't_read', name: '已读老话题', createdAt: 100, unread: false },
        { id: 't_manual', name: '手动待办话题', createdAt: 200, unread: true, unreadSource: 'manual' },
        { id: 't_dispatch', name: '后台派工话题', createdAt: 300, unread: true, unreadSource: 'plugin' },
    ];
    const histories = {
        t_read: [{ role: 'assistant', content: 'AI only message that was marked read' }],
        t_manual: [{ role: 'user', content: 'question' }, { role: 'assistant', content: 'answer' }],
        t_dispatch: [],
    };
    const currentItem = { id: 'agent_1', type: 'agent', name: 'Nova', config: { id: 'agent_1', topics: agentTopics } };
    let activeTopicId = 't_read';

    window.topicListManager.init({
        elements: { topicListContainer: window.document.getElementById('tabContentTopics') },
        electronAPI: {
            getAgentConfig: async () => ({ id: 'agent_1', name: 'Nova', topics: agentTopics }),
            getAgentGroupConfig: async () => ({ id: 'grp_1', name: 'Group', topics: [{ id: 'g_1', name: '群话题', createdAt: 1 }] }),
            getTopicMarkerSettings: async () => ({ success: true, settings: {} }),
            onTopicActivityChanged: fn => { activityHandler = fn; return () => {}; },
            onAgentTopicsChanged: () => () => {},
            setTopicUnread: async (agentId, topicId, unread) => {
                unreadSetCalls.push([agentId, topicId, unread]);
                return { success: true, unread, unreadSource: unread ? 'manual' : null };
            },
            searchTopicsByContent: async () => ({ success: true, matchedTopicIds: [] }),
        },
        chatRepository: {
            getHistory: async (_itemId, _itemType, topicId) => {
                historyReads.push(topicId);
                return histories[topicId] || [];
            },
        },
        refs: {
            currentSelectedItemRef: { get: () => currentItem },
            currentTopicIdRef: { get: () => activeTopicId },
        },
        topicSelectionReadiness: { isReady: () => true, defer() {} },
        uiHelper: { showToastNotification() {}, showConfirmDialog: async () => false },
        mainRendererFunctions: { selectTopic: async () => {}, updateCurrentItemConfig() {} },
        itemListManager: {
            refreshUnreadCounts: () => { badgeRefreshes += 1; },
            loadItems: () => { fullItemReloads += 1; },
        },
    });

    // Search "未读话题" -> projectSidebarFacets must skip t_read & t_manual history IO and only read t_dispatch!
    window.document.getElementById('topicSearchInput').value = '未读话题';
    await window.topicListManager.loadTopicList();
    await waitFor(() => window.document.querySelector('li[data-topic-id="t_dispatch"]'));
    assert.deepEqual(historyReads, ['t_dispatch'], 'only non-manual unread topics should read history during unread facet projection');

    // Trigger IntersectionObserver for rendered rows, then simulate TopicMessageAdmission committing 2 messages to t_dispatch
    window.document.getElementById('topicSearchInput').value = '';
    await window.topicListManager.loadTopicList();
    const dispatchRow = await waitFor(() => window.document.querySelector('li[data-topic-id="t_dispatch"]'));
    for (const entry of observed.splice(0)) entry.cb([{ isIntersecting: true, target: entry.el }]);
    await waitFor(() => dispatchRow.dataset.countLoaded === 'true');
    assert.equal(dispatchRow.querySelector('.topic-unread-indicator')?.textContent, '未读');

    // Commit message #1 and #2 via topic-activity-changed (while sortMode is default 'created')
    histories.t_dispatch = [
        { id: 'm1', role: 'assistant', content: '[Kerr的发言]: 请审计架构' },
        { id: 'm2', role: 'assistant', content: '审计完毕！' },
    ];
    const prevRefreshes = badgeRefreshes;
    activityHandler({ itemId: 'agent_1', itemType: 'agent', topicId: 't_dispatch', time: 999 });
    await waitFor(() => dispatchRow.querySelector('.topic-unread-indicator')?.textContent === '未读 2');
    assert.equal(badgeRefreshes, prevRefreshes + 1, 'background topic activity on current agent refreshes unread badges');

    // Background agent activity also refreshes unread badges
    activityHandler({ itemId: 'other_agent', itemType: 'agent', topicId: 't_other', time: 1000 });
    assert.equal(badgeRefreshes, prevRefreshes + 2);

    // Context menu on agent topic uses refreshUnreadCounts (not loadItems), and group topic hides unread option
    window.topicListManager.showTopicContextMenu(
        { clientX: 10, clientY: 10 },
        dispatchRow,
        currentItem.config,
        agentTopics[2],
        'agent'
    );
    const agentMenuItems = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')];
    const markReadItem = agentMenuItems.find(el => el.textContent.includes('标记为已读'));
    assert.ok(markReadItem, 'agent topic context menu shows 标记为已读');
    await markReadItem.onclick();
    assert.deepEqual(unreadSetCalls, [['agent_1', 't_dispatch', false]]);
    assert.equal(fullItemReloads, 0, 'right-click unread toggle must use refreshUnreadCounts instead of full loadItems');

    window.topicListManager.showTopicContextMenu(
        { clientX: 10, clientY: 10 },
        dispatchRow,
        { id: 'grp_1', topics: [{ id: 'g_1', name: '群话题' }] },
        { id: 'g_1', name: '群话题' },
        'group'
    );
    const groupMenuItems = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')];
    assert.ok(groupMenuItems.length > 0, 'group context menu rendered');
    const groupMenuTexts = groupMenuItems.map(el => el.textContent);
    assert.equal(groupMenuTexts.some(t => t.includes('标记为未读') || t.includes('标记为已读')), false, 'group context menu must not expose agent-only unread toggle');

    window.topicListManager.dispose();
});

test('ChatManager auto-clears non-manual unread topics on open while preserving manual unread bookmarks at -1', async () => {
    const repoRoot = path.resolve(__dirname, '..');
    const compactionDeps = {
        ...await import('../modules/chat/contextCompactionService.js'),
        ...await import('../modules/chat/contextCompactionState.js'),
        ...await import('../modules/chat/chatHistoryMutationAuthority.js'),
        ...await import('../modules/chat/historyJsonEquality.js'),
        ...await import('../modules/chat/outgoingUserMessage.js'),
        ...await import('../modules/renderer/attachmentSortable.js'),
        ...await import('../modules/renderer/unconfirmedSubmits.js'),
    };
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
    Object.assign(window, compactionDeps);
    window.buildDefaultMessageContent = async ({ message }) => [{ type: 'text', text: message?.content || '' }];
    window.updateFirstTextPart = (content, fn) => content.map(p => (p.type === 'text' ? { ...p, text: fn(p.text || '') } : p));

    const chatManagerSource = (await fs.readFile(path.join(repoRoot, 'modules/chatManager.js'), 'utf8'))
        .replace(/import\s*\{\s*equalHistoryJson\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\/chat\/contextCompaction(?:Service|State)\.js['"];\s*/g, '')
        .replace(/import\s*\{\s*createOutgoingUserMessage\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"]\.\/renderer\/attachmentSortable\.js['"];\s*/, '')
        .replace(/import\s*\{\s*publishConversationSelection\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{\s*unconfirmedSubmits\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/\bexport\s+(?=const\s+chatManager\b)/, '');
    window.eval(`const publishConversationSelection = () => {};\n${chatManagerSource}\nwindow.__cm = chatManager;`);

    const topics = [
        { id: 't_read', name: 'Read', unread: false },
        { id: 't_plugin', name: 'Dispatched', unread: true, unreadSource: 'plugin' },
        { id: 't_manual', name: 'Bookmark', unread: true, unreadSource: 'manual' },
    ];
    const agentConfig = { id: 'agent-a', name: 'Agent A', topics };
    let selected = { id: 'agent-a', type: 'agent', name: 'Agent A', config: agentConfig };
    let currentTopicId = 't_read';
    let currentHistory = [];
    let attached = [];
    const unreadMarks = [];
    let badgeRefreshes = 0;
    const countUpdates = [];

    window.__cm.init({
        historyMutationAuthority: compactionDeps.createChatHistoryMutationAuthority({
            repository: {
                getHistory: async (_id, _type, tid) => [{ id: `m_${tid}`, role: 'assistant', content: 'hello' }],
                saveHistory: async () => ({ success: true }),
            },
        }),
        elements: {
            chatMessagesDiv: window.document.getElementById('chatMessages'),
            currentChatNameH3: window.document.getElementById('currentChatAgentName'),
            currentItemActionBtn: window.document.getElementById('currentItemAction'),
            messageInput: window.document.getElementById('messageInput'),
            sendMessageBtn: window.document.getElementById('sendMessageBtn'),
            attachFileBtn: window.document.getElementById('attachFileBtn'),
        },
        electronAPI: {
            getAgentConfig: async () => agentConfig,
            saveSettings: async () => ({ success: true }),
            loadSettings: async () => ({}),
            watcherBegin: async () => ({ success: true, token: 'lease-1' }),
            watcherStart: async () => ({ success: true }),
            watcherStop: async () => ({ success: true }),
            setTopicUnread: async (...args) => {
                unreadMarks.push(args);
                return { success: true, unread: args[2], unreadSource: args[2] ? 'manual' : null };
            },
        },
        chatRepository: {
            getHistory: async (_id, _type, tid) => [{ id: `m_${tid}`, role: 'assistant', content: 'hello' }],
            saveHistory: async () => ({ success: true }),
            onDidSaveHistory: () => () => {},
        },
        refs: {
            currentSelectedItemRef: { get: () => selected, set: v => { selected = v; } },
            currentTopicIdRef: { get: () => currentTopicId, set: v => { currentTopicId = v; } },
            currentChatHistoryRef: { get: () => currentHistory, set: v => { currentHistory = v; } },
            attachedFilesRef: { get: () => attached, set: v => { attached = v; } },
            globalSettingsRef: { get: () => ({}) },
        },
        modules: {
            messageRenderer: {
                setCurrentTopicId() {},
                clearChat() {},
                renderMessage: async () => null,
                renderHistory: async () => {},
                removeMessageById() {},
            },
            itemListManager: {
                highlightActiveItem() {},
                refreshUnreadCounts() { badgeRefreshes += 1; },
            },
            topicListManager: {
                getTopicMeta: (_id, _type, tid) => selected.config.topics.find(t => t.id === tid) || null,
                markTopicReadInMemory: () => {},
                updateTopicMessageCount: (tid, cnt, opts) => { countUpdates.push({ tid, cnt, opts }); },
            },
        },
        uiHelper: { showToastNotification() {}, autoResizeTextarea() {}, scrollToBottom() {} },
        mainRendererFunctions: {},
    });

    // 1. Opening a plugin/auto unread topic clears unread persistently and replaces selected.config.topics immutably
    await window.__cm.selectTopic('t_plugin');
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(unreadMarks, [['agent-a', 't_plugin', false]]);
    assert.equal(selected.config.topics[1].unread, false);
    assert.equal('unreadSource' in selected.config.topics[1], false);
    assert.equal(topics[1].unread, true, 'original borrowed array was NOT mutated in-place');
    assert.equal(badgeRefreshes, 1);
    assert.equal(countUpdates.at(-1).opts.unreadCount, 0);

    // 2. Opening a manual unread bookmark keeps unread: true and unreadCount: -1 without calling setTopicUnread
    await window.__cm.selectTopic('t_manual');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unreadMarks.length, 1, 'manual unread bookmark must not auto-clear on selectTopic');
    assert.equal(selected.config.topics[2].unread, true);
    assert.equal(selected.config.topics[2].unreadSource, 'manual');
    assert.equal(countUpdates.at(-1).opts.unreadCount, -1);

    // 3. Opening a read topic performs zero setTopicUnread IPC
    await window.__cm.selectTopic('t_read');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unreadMarks.length, 1);
    assert.equal(countUpdates.at(-1).opts.unreadCount, 0);
});

test('Autonomous Flowlock context compaction checkpoints (role=user) never masquerade as human participation', () => {
    const checkpointMessage = {
        id: 'checkpoint_1',
        role: 'user',
        content: '## 压缩摘要\n...',
        contextCompaction: {
            kind: 'vchat-context-checkpoint',
            version: 1,
            checkpoint: 'preserved state',
        },
    };
    const autonomousCompactedHistory = [
        { role: 'assistant', content: 'round 1' },
        { role: 'assistant', content: 'round 2' },
        checkpointMessage,
        { role: 'assistant', content: 'round 3 after compaction' },
    ];

    assert.equal(topicUnread.isContextCheckpoint(checkpointMessage), true);
    assert.equal(topicUnread.isRealUserMessage(checkpointMessage), false);
    assert.equal(topicUnread.hasUserParticipation(autonomousCompactedHistory), false);
    assert.equal(topicUnread.countAutoUnreadMessages(autonomousCompactedHistory), 3);
    assert.equal(
        topicUnread.calculateTopicUnreadCount({ id: 't_flow', unread: true, unreadSource: 'plugin' }, autonomousCompactedHistory),
        3,
        'numeric unread count must survive autonomous Flowlock context compaction'
    );
    assert.equal(
        topicUnread.isStaleLegacyUnreadMarker({ id: 't_legacy_flow', unread: true }, autonomousCompactedHistory),
        false,
        'legacy unread marker must not be misclassified as stale by a compaction checkpoint'
    );
});

test('TopicListManager coalesces in-flight count reads when concurrent TopicMessageAdmission commits arrive and syncs TopicLibrary archive events', async () => {
    const repoRoot = path.resolve(__dirname, '..');
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <aside class="sidebar active">
            <div id="tabContentTopics" class="tab-content active">
                <div class="topics-header-container"><input id="topicSearchInput" value="" /></div>
                <div class="sidebar-list-scroll"><ul id="topicList" class="topic-list"></ul></div>
            </div>
        </aside>
    </body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    window.requestAnimationFrame = cb => setTimeout(cb, 0);
    window.cancelAnimationFrame = clearTimeout;
    const observed = [];
    window.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; }
        observe(el) { observed.push({ el, cb: this.cb }); }
        unobserve() {}
        disconnect() {}
    };
    window.eval(await fs.readFile(path.join(repoRoot, 'modules/shared/topicOrder.js'), 'utf8'));
    window.eval(await fs.readFile(path.join(repoRoot, 'modules/shared/topicUnread.js'), 'utf8'));
    window.eval(await fs.readFile(path.join(repoRoot, 'modules/topicListManager.js'), 'utf8'));

    let activityHandler = null;
    let libraryOwnerHandler = null;
    let badgeRefreshes = 0;
    const agentTopics = [
        { id: 't_active', name: '当前话题', createdAt: 100, unread: false },
        { id: 't_race', name: '并发入场话题', createdAt: 200, unread: true, unreadSource: 'plugin' },
    ];
    let resolveFirstStaleRead = null;
    let raceReadCalls = 0;
    let latestRaceHistory = [];

    window.topicListManager.init({
        elements: { topicListContainer: window.document.getElementById('tabContentTopics') },
        electronAPI: {
            getAgentConfig: async () => ({ id: 'agent_1', name: 'Nova', topics: agentTopics }),
            getTopicMarkerSettings: async () => ({ success: true, settings: {} }),
            onTopicActivityChanged: fn => { activityHandler = fn; return () => {}; },
            onAgentTopicsChanged: () => () => {},
            onTopicLibraryOwnerChanged: fn => { libraryOwnerHandler = fn; return () => {}; },
            setTopicUnread: async () => ({ success: true, unread: false, unreadSource: null }),
            searchTopicsByContent: async () => ({ success: true, matchedTopicIds: [] }),
        },
        chatRepository: {
            getHistory: async (_itemId, _itemType, topicId) => {
                if (topicId !== 't_race') return [];
                raceReadCalls += 1;
                if (raceReadCalls === 1) {
                    return new Promise(resolve => { resolveFirstStaleRead = resolve; });
                }
                return latestRaceHistory;
            },
        },
        refs: {
            currentSelectedItemRef: { get: () => ({ id: 'agent_1', type: 'agent', name: 'Nova', config: { id: 'agent_1', topics: agentTopics } }) },
            currentTopicIdRef: { get: () => 't_active' },
        },
        topicSelectionReadiness: { isReady: () => true, defer() {} },
        uiHelper: { showToastNotification() {}, showConfirmDialog: async () => false },
        mainRendererFunctions: { selectTopic: async () => {}, updateCurrentItemConfig() {} },
        itemListManager: { refreshUnreadCounts: () => { badgeRefreshes += 1; } },
    });

    await window.topicListManager.loadTopicList();
    await waitFor(() => window.document.querySelector('li[data-topic-id="t_race"]'));
    for (const entry of observed.splice(0)) entry.cb([{ isIntersecting: true, target: entry.el }]);
    await waitFor(() => raceReadCalls === 1);

    // While first read is STILL in flight, TopicMessageAdmission commits 2 messages and fires onTopicActivityChanged!
    latestRaceHistory = [
        { id: 'm1', role: 'assistant', content: 'task' },
        { id: 'm2', role: 'assistant', content: 'done' },
    ];
    activityHandler({ itemId: 'agent_1', itemType: 'agent', topicId: 't_race', time: 500 });

    // Now the stale first read resolves with old [] snapshot — epoch guard must discard it and re-read latestRaceHistory!
    resolveFirstStaleRead([]);
    const raceRow = await waitFor(() => {
        const el = window.document.querySelector('li[data-topic-id="t_race"]');
        return el?.querySelector('.topic-unread-indicator')?.textContent === '未读 2' ? el : null;
    });
    assert.equal(raceReadCalls, 2, 'dirty epoch triggered exactly one coalesced follow-up read');
    assert.equal(raceRow.querySelector('.message-count')?.textContent, '2');

    // TopicLibrary archive/restore/purge notifications also refresh unread badges
    const beforeLib = badgeRefreshes;
    raceRow.dataset.beforeReload = '1';
    libraryOwnerHandler({ itemType: 'agent', itemId: 'agent_1', kind: 'archive', topicIds: ['t_race'] });
    assert.equal(badgeRefreshes, beforeLib + 1);

    // markTopicReadInMemory clears row indicator and memory immediately on the live mounted row
    const liveRaceRow = await waitFor(() => {
        const el = window.document.querySelector('li[data-topic-id="t_race"]');
        return el && el.dataset.beforeReload !== '1' ? el : null;
    });
    window.topicListManager.markTopicReadInMemory('agent_1', 'agent', 't_race');
    assert.equal(agentTopics[1].unread, false);
    assert.equal(liveRaceRow.querySelector('.topic-unread-indicator'), null);

    window.topicListManager.dispose();
});

test('ChatKernelV2 deep races: selectItem stale config sync, superseded navigation preservation, failed IPC rollback, and core submit unread clearing', async () => {
    const repoRoot = path.resolve(__dirname, '..');
    const compactionDeps = {
        ...await import('../modules/chat/contextCompactionService.js'),
        ...await import('../modules/chat/contextCompactionState.js'),
        ...await import('../modules/chat/chatHistoryMutationAuthority.js'),
        ...await import('../modules/chat/historyJsonEquality.js'),
        ...await import('../modules/chat/outgoingUserMessage.js'),
        ...await import('../modules/renderer/attachmentSortable.js'),
        ...await import('../modules/renderer/unconfirmedSubmits.js'),
    };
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
    Object.assign(window, compactionDeps);
    window.buildDefaultMessageContent = async ({ message }) => [{ type: 'text', text: message?.content || '' }];
    window.updateFirstTextPart = (content, fn) => content.map(p => (p.type === 'text' ? { ...p, text: fn(p.text || '') } : p));

    const chatManagerSource = (await fs.readFile(path.join(repoRoot, 'modules/chatManager.js'), 'utf8'))
        .replace(/import\s*\{\s*equalHistoryJson\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{[^}]*\}\s*from\s*['"]\.\/chat\/contextCompaction(?:Service|State)\.js['"];\s*/g, '')
        .replace(/import\s*\{\s*createOutgoingUserMessage\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"]\.\/renderer\/attachmentSortable\.js['"];\s*/, '')
        .replace(/import\s*\{\s*publishConversationSelection\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/import\s*\{\s*unconfirmedSubmits\s*\}\s*from\s*['"][^'"]+['"];\s*/, '')
        .replace(/\bexport\s+(?=const\s+chatManager\b)/, '');
    window.eval(`const publishConversationSelection = () => {};\n${chatManagerSource}\nwindow.__cm = chatManager;`);

    const freshDiskTopics = [
        { id: 't_fresh_dispatch', name: 'New Dispatch', createdAt: 500, unread: true, unreadSource: 'plugin' },
        { id: 't_aborted_unread', name: 'Skipped Unread', createdAt: 400, unread: true, unreadSource: 'deskpet' },
        { id: 't_fail_ipc', name: 'Fail IPC Unread', createdAt: 300, unread: true, unreadSource: 'sync' },
        { id: 't_manual_send', name: 'Manual Bookmark', createdAt: 200, unread: true, unreadSource: 'manual' },
    ];
    // Simulate stale startup config in itemListManager (missing t_fresh_dispatch!)
    const staleStartupConfig = { id: 'agent-b', name: 'Agent B', topics: [{ id: 't_manual_send', name: 'Manual Bookmark', unread: false }] };

    let selected = { id: null, type: null, name: null, config: null };
    let currentTopicId = null;
    let currentHistory = [];
    let attached = [];
    const unreadMarks = [];
    const loadedConfigUpdates = [];
    const memoryReadMarks = [];
    let failSetUnreadForTopic = null;
    let pauseRenderForTopic = null;
    let releasePausedRender = null;
    let admissionOutcome = { success: true, queued: true, entryId: 'e1' };

    window.__cm.init({
        historyMutationAuthority: compactionDeps.createChatHistoryMutationAuthority({
            repository: {
                getHistory: async (_id, _type, tid) => [{ id: `m_${tid}`, role: 'assistant', content: 'hi' }],
                saveHistory: async () => ({ success: true }),
            },
        }),
        elements: {
            chatMessagesDiv: window.document.getElementById('chatMessages'),
            currentChatNameH3: window.document.getElementById('currentChatAgentName'),
            currentItemActionBtn: window.document.getElementById('currentItemAction'),
            messageInput: window.document.getElementById('messageInput'),
            sendMessageBtn: window.document.getElementById('sendMessageBtn'),
            attachFileBtn: window.document.getElementById('attachFileBtn'),
        },
        electronAPI: {
            getAgentTopics: async () => freshDiskTopics,
            getAgentConfig: async () => ({ id: 'agent-b', name: 'Agent B', topics: freshDiskTopics }),
            saveSettings: async () => ({ success: true }),
            loadSettings: async () => ({}),
            watcherBegin: async () => ({ success: true, token: 'lease-b' }),
            watcherStart: async () => ({ success: true }),
            watcherStop: async () => ({ success: true }),
            setTopicUnread: async (aid, tid, unread) => {
                unreadMarks.push([aid, tid, unread]);
                if (tid === failSetUnreadForTopic) return { success: false, error: 'disk write error' };
                return { success: true, unread, unreadSource: unread ? 'manual' : null };
            },
            chatCoreCommand: async (name) => (name === 'submit' ? admissionOutcome : { success: true }),
        },
        chatRepository: {
            getHistory: async (_id, _type, tid) => [{ id: `m_${tid}`, role: 'assistant', content: 'hi' }],
            saveHistory: async () => ({ success: true }),
            onDidSaveHistory: () => () => {},
        },
        refs: {
            currentSelectedItemRef: { get: () => selected, set: v => { selected = v; } },
            currentTopicIdRef: { get: () => currentTopicId, set: v => { currentTopicId = v; } },
            currentChatHistoryRef: { get: () => currentHistory, set: v => { currentHistory = v; } },
            attachedFilesRef: { get: () => attached, set: v => { attached = v; } },
            globalSettingsRef: { get: () => ({ vcpServerUrl: 'http://localhost:5890/v1/chat', vcpApiKey: 'k' }) },
        },
        modules: {
            messageRenderer: {
                setCurrentSelectedItem() {},
                setCurrentItemAvatar() {},
                setCurrentItemAvatarColor() {},
                setCurrentTopicId() {},
                clearChat() {},
                renderMessage: async () => null,
                renderHistory: async () => {
                    if (currentTopicId === pauseRenderForTopic) {
                        await new Promise(resolve => { releasePausedRender = resolve; });
                    }
                },
                removeMessageById() {},
            },
            itemListManager: {
                highlightActiveItem() {},
                refreshUnreadCounts() {},
                updateLoadedItemConfig: (id, type, patch) => { loadedConfigUpdates.push([id, type, patch]); },
            },
            topicListManager: {
                // Simulate topicListManager not having loaded Agent B yet during selectItem's loadOwnedHistory!
                getTopicMeta: () => null,
                markTopicReadInMemory: (id, type, tid) => { memoryReadMarks.push([id, type, tid]); },
                updateTopicMessageCount() {},
                loadTopicList: async () => {},
            },
        },
        uiHelper: { showToastNotification() {}, autoResizeTextarea() {}, scrollToBottom() {} },
        mainRendererFunctions: { displaySettingsForItem() {}, updateAttachmentPreview() {} },
    });

    // 1. selectItem with stale startup config syncs fresh getAgentTopics and auto-clears t_fresh_dispatch immutably!
    await window.__cm.selectItem('agent-b', 'agent', 'Agent B', null, Object.freeze(staleStartupConfig));
    assert.deepEqual(unreadMarks, [['agent-b', 't_fresh_dispatch', false]], 'selectItem must auto-clear newly arrived unread topic even when topicListManager has not loaded yet');
    assert.equal(selected.config.topics[0].unread, false);
    assert.ok(loadedConfigUpdates.length >= 1, 'itemListManager.updateLoadedItemConfig wheel reused');

    // 2. Superseded navigation mid-render MUST NOT swallow unread state of skipped topic!
    pauseRenderForTopic = 't_aborted_unread';
    const abortedNav = window.__cm.selectTopic('t_aborted_unread');
    await new Promise(r => setTimeout(r, 15));
    // User immediately jumps to t_manual_send before t_aborted_unread finishes rendering
    pauseRenderForTopic = null;
    const supersedingNav = window.__cm.selectTopic('t_manual_send');
    releasePausedRender?.();
    await Promise.all([abortedNav, supersedingNav]);
    assert.equal(
        unreadMarks.some(([, tid]) => tid === 't_aborted_unread'),
        false,
        'aborted/superseded topic selection must never mark skipped topic as read'
    );
    assert.equal(selected.config.topics[1].unread, true);

    // 3. Failed setTopicUnread IPC on open MUST NOT pollute in-memory unread state!
    failSetUnreadForTopic = 't_fail_ipc';
    await window.__cm.selectTopic('t_fail_ipc');
    assert.equal(selected.config.topics[2].unread, true, 'failed disk write must leave in-memory topic.unread === true');
    assert.equal(selected.config.topics[2].unreadSource, 'sync');
    failSetUnreadForTopic = null;

    // 4. 聊天核心 submit：
    //    - Rejection leaves manual unread bookmark untouched
    //    - Accepted human send clears manual unread bookmark persistently & in memory!
    await window.__cm.selectTopic('t_manual_send');
    const marksBeforeSend = unreadMarks.length;
    const input = window.document.getElementById('messageInput');
    input.value = 'reply that fails admission';
    admissionOutcome = { success: false, error: 'queue unavailable' };
    await window.__cm.handleSendMessage();
    assert.equal(unreadMarks.length, marksBeforeSend, 'rejected admission send must not clear manual unread');
    assert.equal(selected.config.topics[3].unread, true);

    // Automatic mid-stream compaction continuation (checkpointMessageId) must NOT clear manual unread bookmark
    currentHistory = [
        ...currentHistory,
        {
            id: 'ckpt_manual_1',
            role: 'user',
            content: 'checkpoint summary',
            contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: 'summary' },
        },
    ];
    await window.__cm.handleSendMessage({
        content: 'checkpoint summary',
        attachments: [],
        checkpointMessageId: 'ckpt_manual_1',
    });
    assert.equal(unreadMarks.length, marksBeforeSend, 'automatic compaction continuation must not clear manual unread');
    assert.equal(selected.config.topics[3].unread, true);

    // Accepted human send via core submit clears manual unread immutably!
    admissionOutcome = { success: true, queued: true, entryId: 'e_ok' };
    input.value = 'real human reply';
    await window.__cm.handleSendMessage();
    assert.deepEqual(unreadMarks.at(-1), ['agent-b', 't_manual_send', false]);
    assert.equal(selected.config.topics[3].unread, false);
    assert.equal('unreadSource' in selected.config.topics[3], false);
    assert.deepEqual(memoryReadMarks.at(-1), ['agent-b', 'agent', 't_manual_send']);
});
