import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

function setup(t, selection) {
    const { window } = new JSDOM('<h3 id="currentChatAgentName"></h3>', { runScripts: 'outside-only', url: 'http://localhost/' });
    t.after(() => window.close());
    const started = [], toasts = [], errors = [];
    window.console.log = () => {};
    window.addEventListener('unhandledrejection', event => errors.push(event.reason));
    window.VCPMainChatState = { snapshot: () => selection };
    window.chatAPI = {};
    window.uiHelperFunctions = { showToastNotification: (message, type) => toasts.push({ message, type }) };
    window.flowlockManager = {
        initialize() {}, isAgentLocked: () => false,
        start: async (...args) => { started.push(args); },
    };
    window.eval(fs.readFileSync(new URL('../Flowlockmodules/flowlock-integration.js', import.meta.url), 'utf8'));
    window.initializeFlowlockIntegration({ chatManager: { loadChatHistory() {} }, historyMutationAuthority: { replace() {} }, settings: { get: () => ({}) } });
    const title = window.document.getElementById('currentChatAgentName');
    const actions = {
        contextmenu: () => title.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
        'middle click': () => title.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 })),
        'Ctrl+G': () => window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'g', ctrlKey: true, bubbles: true, cancelable: true })),
    };
    return { started, toasts, actions };
}

for (const [label, selection] of [
    ['nothing is selected', { selectedItem: null, topicId: null }],
    ['a group is selected', { selectedItem: { id: 'g1', type: 'group' }, topicId: 't' }],
]) {
    for (const action of ['contextmenu', 'middle click', 'Ctrl+G']) {
        test(`${action} asks for an agent when ${label}`, async t => {
            const f = setup(t, selection);
            process.once('unhandledRejection', () => {});
            f.actions[action]();
            await new Promise(resolve => setTimeout(resolve, 5));
            assert.deepEqual(f.started, []);
            assert.deepEqual(f.toasts.map(toast => toast.type), ['warning']);
        });
    }
}

test('an agent topic still starts from every entry', async t => {
    const f = setup(t, { selectedItem: { id: 'a', type: 'agent' }, topicId: 't' });
    for (const action of Object.values(f.actions)) { action(); await new Promise(resolve => setTimeout(resolve, 2)); }
    assert.equal(f.started.length, 3);
});
