const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { JSDOM } = require('jsdom');

const AgentConfigManager = require('../modules/utils/agentConfigManager');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const {
    DEFAULT_TOPIC_MARKER_PRESETS,
    normalizeHexColor,
    normalizeTopicMarker,
    normalizeTopicMarkerSettings,
    createTopicMarkerStore,
} = require('../modules/services/topicMarkerStore');

const root = path.resolve(__dirname, '..');
const topicMarkerModalSource = fs.readFileSync(path.join(root, 'modules/topicMarkerModal.js'), 'utf8');
const topicListManagerSource = fs.readFileSync(path.join(root, 'modules/topicListManager.js'), 'utf8');
const uiHelpersSource = fs.readFileSync(path.join(root, 'modules/ui-helpers.js'), 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('marker modal tiles categories, applies immediately and restores the last saved choice on failure', async t => {
    const { window } = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
    t.after(() => window.close());
    window.eval(topicMarkerModalSource);
    const calls = [];
    const settings = [];
    const markers = [];
    let settle;
    const { modal } = window.topicMarkerModal.open({
        agentId: 'a1',
        topic: { id: 't1', categoryId: 'a' },
        categories: [{ id: 'a', name: '方案', color: '#f00' }, { id: 'b', name: '施工', color: '#0f0' }],
        onApplyCategory(id) {
            calls.push(id);
            return new Promise(resolve => { settle = resolve; });
        },
        electronAPI: {
            async saveTopicMarkerSettings(value) { settings.push(value); return { success: true }; },
            async saveAgentTopicMarker(agentId, topicId, value) { markers.push(value); return { success: true }; },
        },
    });
    const fieldset = modal.querySelector('.topic-marker-pane-options > fieldset');
    const global = fieldset.nextElementSibling;
    assert.equal(global.querySelectorAll('input[type="checkbox"]').length, 2);
    assert.equal(modal.querySelector('select'), null);
    const [none, a, b] = fieldset.querySelectorAll('input[type="radio"]');
    const checked = () => [...fieldset.querySelectorAll(':checked')].map(input => input.value);
    const badge = modal.querySelector('.topic-marker-preview-badge');
    const save = modal.querySelector('.topic-marker-btn-primary');
    const note = modal.querySelector('textarea');
    assert.deepEqual(checked(), ['a']);
    a.click();
    assert.deepEqual(calls, []);
    note.value = '保留草稿';
    note.dispatchEvent(new window.Event('input', { bubbles: true }));
    global.querySelector('input').click();
    b.click();
    assert.deepEqual(calls, ['b']);
    assert.equal(fieldset.disabled, true);
    assert.equal(save.disabled, true);
    none.click();
    assert.deepEqual(calls, ['b']);
    settle({ success: false, error: '分类不存在' });
    await wait(0);
    assert.deepEqual(checked(), ['a']);
    assert.equal(badge.textContent, '方案');
    assert.match(fieldset.querySelector('[role="status"]').textContent, /分类不存在/);
    b.click();
    settle({ success: true });
    await wait(0);
    assert.deepEqual(checked(), ['b']);
    assert.equal(badge.textContent, '施工');
    none.click();
    settle({ success: true });
    await wait(0);
    assert.deepEqual(calls, ['b', 'b', null]);
    assert.deepEqual(checked(), ['']);
    assert.equal(badge.hidden, true);
    assert.deepEqual(settings, []);
    assert.deepEqual(markers, []);
    save.click();
    await wait(0);
    assert.equal(settings[0].showHoverTooltip, false);
    assert.equal(markers[0].note, '保留草稿');
});
function loadChatHandlersWithMockElectron() {
    const handlers = new Map();
    const ipcMain = {
        handle(channel, fn) {
            handlers.set(channel, fn);
        },
        on() {},
    };
    const dialog = {};
    class BrowserWindow {}

    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
            return { ipcMain, dialog, BrowserWindow };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const modulePath = require.resolve('../modules/ipc/chatHandlers.js');
        delete require.cache[modulePath];
        const chatHandlers = require(modulePath);
        return { chatHandlers, handlers };
    } finally {
        Module._load = originalLoad;
    }
}

test('topicMarkerStore normalizes markers, presets, and persists atomically', async t => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-topic-marker-store-'));
    t.after(async () => {
        await fs.remove(tempDir);
    });

    assert.equal(normalizeHexColor('#AbC'), '#aabbcc');
    assert.equal(normalizeHexColor('invalid'), null);
    assert.equal(normalizeTopicMarker({ color: '', label: '   ', note: '', deleteProtected: false }), null);

    const protectedOnly = normalizeTopicMarker({ deleteProtected: true, note: '保留' });
    assert.equal(protectedOnly.color, null);
    assert.equal(protectedOnly.deleteProtected, true);
    assert.equal(protectedOnly.note, '保留');

    const store = createTopicMarkerStore({ settingsPath: path.join(tempDir, 'topic-marker-settings.json') });
    const initial = await store.readSettings();
    assert.equal(initial.presets.length, DEFAULT_TOPIC_MARKER_PRESETS.length);
    assert.equal(initial.showHoverTooltip, true);
    assert.equal(initial.confirmColoredDelete, true);

    const saved = await store.updateSettings({
        presets: [{ id: 'custom-1', color: '#123', label: '自定义语义' }],
        showHoverTooltip: false,
        confirmColoredDelete: true,
    });
    assert.deepEqual(saved.presets, [{ id: 'custom-1', color: '#112233', label: '自定义语义' }]);
    assert.equal(saved.showHoverTooltip, false);

    const reloaded = await store.readSettings({ fresh: true });
    assert.deepEqual(reloaded, saved);

    const defaulted = normalizeTopicMarkerSettings(null);
    assert.equal(defaulted.presets.length, DEFAULT_TOPIC_MARKER_PRESETS.length);
});

test('chatHandlers persists topic marker, updates global presets, and enforces delete protection', async t => {
    const appDataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-chat-handlers-marker-'));
    const agentDir = path.join(appDataRoot, 'Agents');
    const userDataDir = path.join(appDataRoot, 'UserData');
    await fs.ensureDir(agentDir);
    await fs.ensureDir(userDataDir);

    const agentConfigManager = new AgentConfigManager(agentDir);
    const historyMutationQueue = new HistoryMutationQueue({ userDataDir });
    const sentMessages = [];
    const fakeMainWindow = {
        isDestroyed: () => false,
        webContents: {
            isDestroyed: () => false,
            send(channel, payload) {
                sentMessages.push({ channel, payload });
            },
        },
    };

    await agentConfigManager.writeAgentConfig('agent-1', {
        name: 'Nova',
        topics: [
            { id: 't-protected', name: '核心路标', createdAt: 10 },
            { id: 't-normal', name: '临时草稿', createdAt: 20 },
        ],
    });
    await historyMutationQueue.replace({ itemId: 'agent-1', itemType: 'agent', topicId: 't-protected' }, []);
    await historyMutationQueue.replace({ itemId: 'agent-1', itemType: 'agent', topicId: 't-normal' }, []);

    t.after(async () => {
        await historyMutationQueue.dispose();
        await fs.remove(appDataRoot);
    });

    // 本测试不涉及流式回复，没有把保存队列交给处理器。
    await fs.writeJson(path.join(appDataRoot, 'settings.json'), { mainChatStreamHost: false, sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false });
    const { chatHandlers, handlers } = loadChatHandlersWithMockElectron();
    chatHandlers.initialize(fakeMainWindow, {
        AGENT_DIR: agentDir,
        USER_DATA_DIR: userDataDir,
        APP_DATA_ROOT_IN_PROJECT: appDataRoot,
        NOTES_AGENT_ID: '__notes__',
        getSelectionListenerStatus: () => false,
        stopSelectionListener() {},
        startSelectionListener() {},
        getMusicState: () => null,
        fileWatcher: null,
        agentConfigManager,
        settingsManager: null,
        historyMutationQueue,
    });

    const saveMarker = handlers.get('save-agent-topic-marker');
    const deleteTopic = handlers.get('delete-topic');
    const getSettings = handlers.get('get-topic-marker-settings');
    const saveSettings = handlers.get('save-topic-marker-settings');

    const markerRes = await saveMarker(null, 'agent-1', 't-protected', {
        color: '#8b5cf6',
        label: '知识路标',
        note: '重要结论，不要删除',
        deleteProtected: true,
    });
    assert.equal(markerRes.success, true);
    assert.equal(markerRes.marker.color, '#8b5cf6');
    assert.equal(markerRes.marker.deleteProtected, true);

    const blockedDelete = await deleteTopic(null, 'agent-1', 't-protected');
    assert.equal(blockedDelete.success, false);
    assert.equal(blockedDelete.code, 'TOPIC_DELETE_PROTECTED');

    const afterBlocked = await agentConfigManager.readAgentConfig('agent-1');
    assert.equal(afterBlocked.topics.some(topic => topic.id === 't-protected'), true);

    const clearMarkerRes = await saveMarker(null, 'agent-1', 't-normal', { color: '', label: '', note: '', deleteProtected: false });
    assert.equal(clearMarkerRes.success, true);
    assert.equal(clearMarkerRes.marker, null);

    const normalDelete = await deleteTopic(null, 'agent-1', 't-normal');
    assert.equal(normalDelete.success, true);
    assert.deepEqual(normalDelete.remainingTopics.map(topic => topic.id), ['t-protected']);

    const initialSettings = await getSettings();
    assert.equal(initialSettings.success, true);
    assert.equal(initialSettings.settings.presets.length, 5);

    const updatedSettings = await saveSettings(null, {
        presets: [{ id: 'p1', color: '#ec4899', label: '灵感收藏' }],
        showHoverTooltip: true,
        confirmColoredDelete: false,
    });
    assert.equal(updatedSettings.success, true);
    assert.equal(updatedSettings.settings.presets[0].label, '灵感收藏');
    assert.equal(sentMessages.some(msg => msg.channel === 'topic-marker-settings-updated'), true);
});

test('topicListManager renders marker dots/protection lock for agent only, shows tooltip, guards deletes, and auto-refreshes', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
        <aside class="sidebar active vcp-ui-scope">
            <section id="tabContentTopics" class="active">
                <div class="topics-header-container">
                    <button id="nextUiCreateTopicBtn"></button>
                    <button id="nextUiManageTopicsBtn"></button>
                    <button id="nextUiTopicSearchTrigger"></button>
                    <button id="nextUiTopicSearchClose"></button>
                    <input type="text" id="topicSearchInput">
                </div>
                <div class="next-ui-topic-manage-panel">
                    <button id="nextUiSelectAllTopicsBtn"><span class="vcp-ui-icon"></span></button>
                    <span id="nextUiTopicSelectionCount"></span>
                    <button id="nextUiDeleteTopicsBtn"></button>
                    <button id="nextUiExitTopicManageBtn"></button>
                </div>
                <ul id="topicList" class="topic-list"></ul>
            </section>
        </aside>
    </body></html>`, { url: 'https://vcpchat.local/main.html', runScripts: 'outside-only', pretendToBeVisual: true });

    const { window } = dom;
    window.requestAnimationFrame = callback => setTimeout(callback, 0);
    window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.eval(uiHelpersSource);
    window.eval(topicMarkerModalSource);
    window.eval(fs.readFileSync(path.join(root, 'modules/shared/topicOrder.js'), 'utf8'));
    window.eval(topicListManagerSource);

    let currentItem = { id: 'agent-a', type: 'agent', name: 'Nova' };
    let agentTopics = [
        {
            id: 't1',
            name: '架构底座',
            createdAt: 100,
            marker: {
                color: '#8b5cf6',
                label: '知识路标',
                note: '核心备忘 <script>alert(1)</script>',
                deleteProtected: true,
            },
        },
        {
            id: 't2',
            name: '常规项目',
            createdAt: 200,
            marker: {
                color: '#3b82f6',
                label: '工程项目',
                note: '待复查接口边界',
                deleteProtected: false,
            },
        },
    ];
    let markerSettings = {
        presets: [
            { id: 'knowledge', color: '#8b5cf6', label: '知识路标' },
            { id: 'project', color: '#3b82f6', label: '工程项目' },
        ],
        showHoverTooltip: true,
        confirmColoredDelete: true,
    };
    const toasts = [];
    const confirmCalls = [];
    const deletedCalls = [];
    let unreadRefreshCalls = 0;
    let agentTopicsChangedListener = null;

    const electronAPI = {
        getAgentConfig: async () => ({ id: 'agent-a', name: 'Nova', topics: agentTopics.map(topic => topic.id === 't1' ? { ...topic, categoryId: 'local' } : topic),
            topicCategories: [{ id: 'local', name: '知识路标', color: '#83a6ed' }] }),
        getAgentGroupConfig: async () => ({
            id: 'group-1',
            name: 'DevGroup',
            topics: [{ id: 'g1', name: '群聊话题', createdAt: 10, marker: { color: '#ef4444', deleteProtected: true } }],
        }),
        getTopicMarkerSettings: async () => ({ success: true, settings: markerSettings }),
        saveTopicMarkerSettings: async (next) => {
            markerSettings = next;
            return { success: true, settings: next };
        },
        saveAgentTopicMarker: async (_agentId, topicId, marker) => {
            agentTopics = agentTopics.map(topic => topic.id === topicId
                ? (marker ? { ...topic, marker } : (() => { const copy = { ...topic }; delete copy.marker; return copy; })())
                : topic);
            return { success: true, marker, topics: agentTopics };
        },
        deleteTopic: async (_agentId, topicId) => {
            deletedCalls.push(topicId);
            agentTopics = agentTopics.filter(topic => topic.id !== topicId);
            return { success: true, remainingTopics: agentTopics };
        },
        onAgentTopicsChanged: (cb) => {
            agentTopicsChangedListener = cb;
            return () => { agentTopicsChangedListener = null; };
        },
    };

    const uiHelper = {
        showToastNotification(msg, type) {
            toasts.push({ msg, type });
        },
        async showConfirmDialog(message, title, confirmText, cancelText, isDanger, options) {
            confirmCalls.push({ message, title, isDanger, options });
            return false;
        },
    };

    window.topicListManager.init({
        elements: { topicListContainer: window.document.getElementById('tabContentTopics') },
        electronAPI,
        chatRepository: { getHistory: async () => [] },
        refs: {
            currentSelectedItemRef: { get: () => currentItem },
            currentTopicIdRef: { get: () => 't1' },
        },
        uiHelper,
        mainRendererFunctions: {
            updateCurrentItemConfig() {},
            selectTopic() {},
            handleTopicDeletion() {},
        },
        itemListManager: {
            refreshUnreadCounts() { unreadRefreshCalls++; },
        },
        topicSelectionReadiness: { isReady: () => true, defer() {} },
    });

    await window.topicListManager.loadTopicList();
    await wait(25);

    const row1 = window.document.querySelector('.topic-item[data-topic-id="t1"]');
    const row2 = window.document.querySelector('.topic-item[data-topic-id="t2"]');
    assert.ok(row1 && row2);

    // Dot sits before title and lock sits after dot
    const children1 = [...row1.children];
    const dotIdx = children1.findIndex(el => el.classList.contains('topic-marker-dot'));
    const lockIdx = children1.findIndex(el => el.classList.contains('topic-protection-icon'));
    const titleIdx = children1.findIndex(el => el.classList.contains('topic-title-display'));
    assert.ok(dotIdx > 0 && lockIdx === dotIdx + 1 && titleIdx > lockIdx);
    assert.equal(row1.querySelector('.topic-marker-dot').style.getPropertyValue('--topic-marker-color'), '#83a6ed');
    assert.equal(row2.querySelector('.topic-marker-dot').style.getPropertyValue('--topic-marker-color'), '');
    assert.equal(row2.querySelector('.topic-protection-icon'), null);

    // Hover tooltip shows escaped note and protection badge
    row1.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: true }));
    await wait(220);
    const tooltip = window.document.getElementById('topicMarkerHoverTooltip');
    assert.ok(tooltip, 'hover tooltip must mount on body');
    assert.equal(tooltip.querySelector('script'), null, 'tooltip note must never parse HTML');
    assert.match(tooltip.textContent, /知识路标/);
    assert.match(tooltip.textContent, /防误删保护/);
    assert.match(tooltip.textContent, /核心备忘 <script>alert\(1\)<\/script>/);
    row1.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: true }));
    assert.equal(window.document.getElementById('topicMarkerHoverTooltip'), null);

    // Single-topic delete blocked by deleteProtected
    row1.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const menuItems = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')];
    assert.ok(menuItems.some(el => el.textContent.includes('颜色标记与备注')));
    const deleteOption = menuItems.find(el => el.textContent.includes('删除此话题'));
    await deleteOption.onclick();
    assert.equal(deletedCalls.length, 0);
    assert.equal(confirmCalls.length, 0);
    assert.ok(toasts.some(t => t.type === 'warning' && t.msg.includes('防误删保护')));

    // Single-topic delete on colored unprotected topic triggers warningItems
    row2.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const deleteOption2 = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')]
        .find(el => el.textContent.includes('删除此话题'));
    await deleteOption2.onclick();
    assert.equal(confirmCalls.length, 1);
    assert.equal(confirmCalls[0].options.warningItems[0].label, '');
    assert.equal(confirmCalls[0].options.warningItems[0].color, null);
    assert.equal(confirmCalls[0].options.warningItems[0].note, '待复查接口边界');

    // Batch manage mode blocks protected selection
    window.document.getElementById('nextUiManageTopicsBtn').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    row1.click();
    await window.document.getElementById('nextUiDeleteTopicsBtn').click();
    assert.equal(deletedCalls.length, 0);
    assert.ok(toasts.filter(t => t.msg.includes('防误删保护')).length >= 2);
    window.document.getElementById('nextUiExitTopicManageBtn').click();

    // Open large modal from context menu, edit preset + topic marker, save
    row2.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const markerMenuItem = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')]
        .find(el => el.textContent.includes('颜色标记与备注'));
    await markerMenuItem.onclick();
    const modalOverlay = window.document.getElementById('topicMarkerModal');
    assert.ok(modalOverlay, 'large topic marker modal should open');

    const lockCheckbox = window.document.getElementById('topicMarkerDeleteProtected');
    lockCheckbox.checked = true;
    lockCheckbox.dispatchEvent(new window.Event('change', { bubbles: true }));

    const noteInput = window.document.getElementById('topicMarkerNoteInput');
    noteInput.value = '已加锁的新备注';
    noteInput.dispatchEvent(new window.Event('input', { bubbles: true }));

    assert.equal(modalOverlay.querySelector('.topic-marker-preset-row'), null, 'no global palette editor');

    modalOverlay.querySelector('.topic-marker-btn-primary').click();
    await wait(30);
    assert.equal(window.document.getElementById('topicMarkerModal'), null, 'modal closes after save');
    assert.equal(markerSettings.presets[0].label, '知识路标');
    assert.equal(agentTopics.find(topic => topic.id === 't2').marker.color, '#3b82f6');
    const updatedRow2 = window.document.querySelector('.topic-item[data-topic-id="t2"]');
    assert.ok(updatedRow2.querySelector('.topic-protection-icon'), 'updated topic row displays lock badge');

    // Escape closes topicMarkerModal cleanly (captures on window before document EscapeDispatcher)
    updatedRow2.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const reopenItem = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')]
        .find(el => el.textContent.includes('颜色标记与备注'));
    await reopenItem.onclick();
    const reopenedModal = window.document.getElementById('topicMarkerModal');
    assert.ok(reopenedModal);
    (window.document.activeElement || reopenedModal).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(window.document.getElementById('topicMarkerModal'), null, 'Escape closes topicMarkerModal');

    // Background agent topic creation auto-refreshes the list and agent unread badges
    agentTopics = [{ id: 't3', name: '后台新话题', createdAt: 300, unread: true }, ...agentTopics];
    agentTopicsChangedListener({ itemId: 'agent-a', itemType: 'agent', topics: agentTopics });
    await wait(30);
    assert.ok(unreadRefreshCalls >= 1);
    assert.ok(window.document.querySelector('.topic-item[data-topic-id="t3"]'), 'new background topic appears immediately');

    // Group topics do not get marker dots, lock icons, or marker context menu item
    currentItem = { id: 'group-1', type: 'group', name: 'DevGroup' };
    await window.topicListManager.loadTopicList();
    await wait(25);
    const groupRow = window.document.querySelector('.topic-item[data-topic-id="g1"]');
    assert.ok(groupRow);
    assert.equal(groupRow.querySelector('.topic-marker-dot'), null);
    assert.equal(groupRow.querySelector('.topic-protection-icon'), null);
    groupRow.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const groupMenuItems = [...window.document.querySelectorAll('#topicContextMenu .context-menu-item')];
    assert.equal(groupMenuItems.some(el => el.textContent.includes('颜色标记与备注')), false);

    // Real uiHelperFunctions.showConfirmDialog renders warningItems safely
    const confirmPromise = window.uiHelperFunctions.showConfirmDialog(
        '确定删除？',
        '删除确认',
        '删除',
        '取消',
        true,
        {
            warningTitle: '警告',
            warningItems: [{ name: '测试话题', color: '#ef4444', label: '重点', note: '<img src=x>' }],
        }
    );
    const confirmOverlay = window.document.getElementById('confirm-dialog-overlay');
    assert.ok(confirmOverlay.querySelector('.confirm-dialog-warning-box'));
    assert.equal(confirmOverlay.querySelector('.confirm-dialog-warning-box img'), null);
    assert.match(confirmOverlay.textContent, /<img src=x>/);
    confirmOverlay.querySelector('.confirm-dialog-cancel').click();
    assert.equal(await confirmPromise, false);

    window.topicListManager.dispose();
    dom.window.close();
});
