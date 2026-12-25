'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const AgentConfigManager = require('../modules/utils/agentConfigManager');

test('badge clear preserves bookmarks, skips empty writes and respects queued unread updates', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-badge-'));
    t.after(() => fs.remove(root));
    // 本测试不涉及流式回复，也没有保存队列。
    await fs.writeJson(path.join(root, 'settings.json'), { mainChatStreamHost: false, sideChatStreamHost: false, assistantStreamHost: false, voiceStreamHost: false });
    const manager = new AgentConfigManager(root);
    const handlers = new Map();
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), on() {} };
    const Module = require('node:module');
    const load = Module._load;
    try {
        Module._load = function (id, ...args) {
            return id === 'electron' ? { ipcMain, app: { getPath: () => root } } : load.call(this, id, ...args);
        };
        require('../modules/ipc/chatHandlers').initialize(null, {
            AGENT_DIR: root, USER_DATA_DIR: root, APP_DATA_ROOT_IN_PROJECT: root, agentConfigManager: manager,
        });
    } finally {
        Module._load = load;
    }

    const api = require('../preloads/core/registry').describeApis().find(a => a.name === 'clearAgentAutoUnread');
    assert.deepEqual(api.roles, ['chat']);
    const clear = id => handlers.get(api.channel)({}, id);
    const manual = { id: 'm', unread: true, unreadSource: 'manual' };
    const config = { topics: [manual, { id: 'p', name: 'keep', unread: true, unreadSource: 'plugin' }] };
    const file = id => path.join(root, id, 'config.json');
    for (const id of ['a', 'b']) await fs.outputJson(file(id), config);
    const write = t.mock.method(manager, 'writeAgentConfig');
    assert.equal((await clear('../a')).success, false);
    assert.deepEqual(await clear('a'), { success: true, clearedIds: ['p'], hasManual: true });
    assert.deepEqual((await clear('a')).clearedIds, []);
    assert.equal(write.mock.callCount(), 1);
    assert.deepEqual((await fs.readJson(file('a'))).topics, [manual, { id: 'p', name: 'keep', unread: false }]);
    assert.deepEqual(await fs.readJson(file('b')), config);

    await Promise.all([clear('b'), handlers.get('set-topic-unread')({}, 'b', 'p', true, 'plugin')]);
    assert.deepEqual((await fs.readJson(file('b'))).topics, config.topics);
    await manager.runAgentOperation('b', () => {});
});

test('drag uses release distance, keeps the original owner and leaves manual dots alone', async t => {
    const { window } = new JSDOM('<ul id="agentList"><li data-item-id="a" data-item-type="agent"><div class="avatar-wrapper"></div></li></ul>', {
        runScripts: 'outside-only', url: 'http://localhost/',
    });
    t.after(() => window.close());
    window.eval(await fs.readFile(require.resolve('../modules/itemListManager.js'), 'utf8'));
    const ul = window.document.querySelector('ul');
    ul.setPointerCapture = () => {};
    window.matchMedia = () => ({ matches: true });
    const calls = [];
    let resolve, refreshes = 0;
    let selected = { type: 'agent', id: 'a' };
    const manager = window.itemListManager;
    manager.init({
        elements: { itemListUl: ul }, refs: { currentSelectedItemRef: { get: () => selected } },
        mainRendererFunctions: { selectItem: assert.fail }, uiHelper: {},
        electronAPI: {
            loadSettings: async () => ({}),
            clearAgentAutoUnread: id => { calls.push(id); return new Promise(done => { resolve = done; }); },
            getUnreadTopicCounts: async () => { refreshes++; return { success: true, counts: { a: 0 } }; },
        },
    });
    manager.updateUnreadBadges({ a: 4 });
    const badge = ul.querySelector('.unread-badge');
    const fire = (type, x) => badge.dispatchEvent(new window.MouseEvent(type, {
        bubbles: true, buttons: type === 'pointerup' ? 0 : 1, clientX: x,
    }));
    const drag = x => {
        const down = new window.MouseEvent('pointerdown', { bubbles: true });
        Object.assign(down, { pointerType: 'mouse', isPrimary: true });
        badge.dispatchEvent(down);
        fire('pointermove', 90);
        fire('pointerup', x);
    };
    drag(64);
    assert.deepEqual(calls, []);
    drag(65);
    selected = { type: 'agent', id: 'b', topics: [{ id: 'p', unread: true }] };
    resolve({ success: true, clearedIds: ['p'], hasManual: true });
    await new Promise(setImmediate);
    assert.equal(selected.topics[0].unread, true);
    assert.ok(badge.classList.contains('unread-badge-dot-only'));
    drag(90);
    resolve({ success: true, clearedIds: [], hasManual: true });
    await new Promise(setImmediate);
    assert.deepEqual(calls, ['a', 'a']);
    assert.equal(refreshes, 1);
    assert.equal(badge.style.visibility, '');
    assert.equal(window.document.querySelector('body > svg'), null);
});