import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMessageContextMenu } from '../modules/renderer/messageContextMenu.js';
import { createCopyButtonFeedbackManager } from '../modules/renderer/toolPayloadViewerCore.js';
import { createCodeViewerSideProvider } from '../modules/ui-system/side-pane/codeViewerSideProvider.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

function windowWithClipboard(t, html, writeText) {
    const { window: win } = new JSDOM(html);
    Object.defineProperty(win.navigator, 'clipboard', { configurable: true, value: writeText && { writeText } });
    t.after(() => win.close());
    return win;
}

for (const [name, write, type] of [
    ['reports success only after the clipboard accepted the text', async () => {}, 'success'],
    ['reports a failure when the clipboard refuses the text', async () => { throw new Error('denied'); }, 'error'],
]) {
    test(`message menu copy ${name}`, async t => {
        const win = windowWithClipboard(t, '<main id="chatMessages"><article><div class="md-content">正文</div></article></main>', write);
        const doc = win.document, notices = [];
        const originals = ['window', 'document', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
        for (const [key] of originals) Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
        const menu = createMessageContextMenu();
        t.after(() => {
            menu.dispose();
            for (const [key, descriptor] of originals) {
                if (descriptor) Object.defineProperty(globalThis, key, descriptor);
                else delete globalThis[key];
            }
        });
        const message = { id: 'm', role: 'assistant', content: '正文' };
        menu.initializeContextMenu({
            chatMessagesDiv: doc.getElementById('chatMessages'),
            currentChatHistoryRef: { get: () => [message] },
            currentSelectedItemRef: { get: () => ({ type: 'agent', id: 'a' }) },
            currentTopicIdRef: { get: () => 't' },
            uiHelper: { showToastNotification: (text, kind) => notices.push(kind) },
        }, {});
        menu.showContextMenu({ clientX: 1, clientY: 1, target: doc.querySelector('.md-content') }, doc.querySelector('article'), message);
        [...doc.querySelectorAll('.context-menu-item')].find(item => item.textContent.trim() === '复制文本').click();
        await tick();
        assert.deepEqual(notices, [type]);
        assert.equal(doc.getElementById('chatContextMenu'), null);
    });
}

test('tool viewer copy buttons show a failure instead of staying silent or claiming success', async t => {
    for (const write of [async () => { throw new Error('denied'); }, null]) {
        const win = windowWithClipboard(t, '<button><span>复制</span></button>', write);
        const button = win.document.querySelector('button');
        const feedback = createCopyButtonFeedbackManager({ labelSelector: 'span', durationMs: 20 });
        assert.equal(await feedback.trigger(button, 'x', { getWin: () => win }), false);
        assert.equal(button.textContent, '复制失败');
        assert.equal(button.classList.contains('is-copied'), false);
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(button.textContent, '复制');
    }
});

async function openViewer(t, payload, writeText) {
    const win = windowWithClipboard(t, '<main></main>', writeText);
    const notices = [];
    const provider = createCodeViewerSideProvider({
        document: win.document, api: null, uiHelper: { showToastNotification: (text, kind) => notices.push(kind) },
    });
    const handle = await provider.mountTab({ title: 'a.js', payload }, win.document.querySelector('main'));
    t.after(() => handle.dispose());
    return { notices, copy: async () => { win.document.querySelector('[data-action="copy-code"]').click(); await tick(); } };
}

test('copying a diff that emptied the file never copies the deleted code', async t => {
    const writes = [];
    const viewer = await openViewer(t, { mode: 'diff', code: 'old', oldCode: 'old', newCode: '' }, async text => { writes.push(text); });
    await viewer.copy();
    assert.deepEqual(writes, []);
    assert.deepEqual(viewer.notices, ['info']);
});

test('copying code without a usable clipboard reports a failure', async t => {
    const viewer = await openViewer(t, { code: 'x' }, null);
    await viewer.copy();
    assert.deepEqual(viewer.notices, ['error']);
});
