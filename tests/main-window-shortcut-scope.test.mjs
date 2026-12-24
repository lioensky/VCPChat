import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const source = fs.readFileSync(new URL('../modules/event-listeners.js', import.meta.url), 'utf8');

/** 在 JSDOM 窗口里绑定真实的主窗口事件，只跳过模块导入和应用插件启动。 */
function setup(t) {
    const { window: win } = new JSDOM(`<textarea id="messageInput">草稿</textarea>
        <div id="chatMessages" tabindex="-1"></div>
        <aside id="vcpSidePane"><textarea class="xterm-helper-textarea"></textarea></aside>
        <div class="modal" id="globalSettingsModal"><input></div>
        <div class="modal modal-floating-nonmodal" id="filterRulesModal"><input></div>
        <div id="global-search-modal" style="display:none"><input></div>
        <div class="confirm-dialog-overlay"></div>
        <input id="agentName">`, { url: 'https://vcpchat.local/', runScripts: 'outside-only' });
    t.after(() => win.close());
    const doc = win.document, actions = [];
    win.chatAPI = { topicAdmissionAcquire: async () => { actions.push('continue'); return { success: false }; } };
    win.console.error = () => {};
    const bind = win.Function('installAppFeatures',
        source.slice(source.indexOf('let eventListenersBound')).replace(/export function/g, 'function') + '\nreturn setupEventListeners;')(() => {});
    bind({
        leftSidebar: doc.createElement('aside'), currentItemActionBtn: doc.createElement('button'),
        refs: {
            globalSettings: { get: () => ({}), set() {} },
            currentSelectedItem: { get: () => ({ id: 'a', type: 'agent' }) },
            currentTopicId: { get: () => 't' },
        },
        uiHelperFunctions: { showToastNotification() {} },
        chatManager: { createNewTopicForItem() { actions.push('new'); } },
        topicListManager: { handleExportTopic() { actions.push('export'); } },
        chatMessagesDiv: doc.getElementById('chatMessages'), messageInput: doc.getElementById('messageInput'),
    });
    return {
        doc, actions,
        press(target, key, init = {}) {
            actions.length = 0;
            const event = new win.KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true, ...init });
            target.dispatchEvent(event);
            return { actions: [...actions], handled: event.defaultPrevented };
        },
    };
}

test('main window shortcuts keep working from the composer, the messages and the page', t => {
    const f = setup(t);
    for (const target of [f.doc.getElementById('messageInput'), f.doc.getElementById('chatMessages'), f.doc.body]) {
        assert.equal(f.press(target, 'd').handled, true);
        assert.deepEqual(f.press(target, 'n').actions, ['new']);
    }
});

test('Ctrl+D, Ctrl+N and Ctrl+E in the side pane belong to the side pane', t => {
    const f = setup(t);
    const terminal = f.doc.querySelector('.xterm-helper-textarea');
    for (const key of ['d', 'n', 'e']) assert.deepEqual(f.press(terminal, key), { actions: [], handled: false }, key);
});

test('Ctrl+D while editing another field does not send the main draft', t => {
    const f = setup(t);
    assert.deepEqual(f.press(f.doc.getElementById('agentName'), 'd'), { actions: [], handled: false });
});

test('an open modal keeps shortcuts away from the chat behind it, a floating window does not', t => {
    const f = setup(t);
    const blocked = () => ['d', 'n', 'e'].every(key => !f.press(f.doc.body, key).handled);
    f.doc.getElementById('globalSettingsModal').classList.add('active');
    assert.ok(blocked(), 'settings');
    f.doc.getElementById('globalSettingsModal').classList.remove('active');
    f.doc.querySelector('.confirm-dialog-overlay').classList.add('visible');
    assert.ok(blocked(), 'confirm dialog');
    f.doc.querySelector('.confirm-dialog-overlay').classList.remove('visible');
    f.doc.getElementById('global-search-modal').style.display = 'flex';
    assert.ok(blocked(), 'global search');
    f.doc.getElementById('global-search-modal').style.display = 'none';
    f.doc.getElementById('filterRulesModal').classList.add('active');
    assert.deepEqual(f.press(f.doc.body, 'n').actions, ['new'], 'floating windows leave the chat usable');
});
