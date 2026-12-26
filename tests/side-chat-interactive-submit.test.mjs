// 消息里的交互按钮（renderer 的 handleSendMessage）和输入框走同一个提交入口：上一次提交还没被核心收下时不另起一次，
// 回复进行中的交给核心排队，也不能吞掉输入框里的草稿
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountSideChatSurface } from '../modules/renderer/sideChatSurfaceOwner.js';
import { waitFor } from './helpers/wait-for.mjs';
import { coreStub } from './helpers/side-chat-core-stub.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const ready = doc => waitFor(() => !doc.querySelector('.side-chat-send-btn').disabled, { message: 'side chat did not load' });

async function fixture() {
    const dom = new JSDOM('<div id="mount"></div>');
    const doc = dom.window.document;
    let history = [];
    let sendFromMessage = null;
    let release = null;
    let hold = false;
    // hold 为真时核心迟迟不答复这次提交
    const core = coreStub({ onCommand: async name => {
        if (name === 'submit' && hold) await new Promise(resolve => { release = resolve; });
        return null;
    } });
    const toasts = [];
    const handle = await mountSideChatSurface(doc.getElementById('mount'), {
        descriptor: {
            id: 'side', title: '侧聊', model: 'model', contextMode: 'references-only',
            parent: { itemId: 'agent', topicId: 'parent' }, child: { itemId: 'agent', topicId: 'child' }
        },
        chatCapabilities: {
            repository: { getHistory: async () => history, saveHistory: async () => ({ success: true }) },
            uiHelper: { showToastNotification: (message, type) => toasts.push({ message, type }) },
            ...core.capabilities,
            createRenderer({ conversation, handleSendMessage }) {
                sendFromMessage = handleSendMessage;
                return {
                    renderer: { renderHistory: async () => {} },
                    conversation: {
                        selectedItemRef: { get: () => conversation.selectedItem },
                        topicIdRef: { get: () => conversation.topicId },
                        historyRef: { get: () => history, set: next => { history = next; } },
                        replaceHistory: next => { history = next; }
                    },
                    dispose: async () => {}
                };
            }
        }
    });
    await ready(doc);
    const textarea = doc.querySelector('.side-chat-textarea');
    const stopBtn = doc.querySelector('.side-chat-stop-btn');
    return {
        dom, handle, textarea, stopBtn, toasts, core,
        get sends() { return core.submitted(); },
        holdSubmits(value) { hold = value; },
        clickMessageButton: text => sendFromMessage(text),
        typeAndSend(text) { textarea.value = text; doc.querySelector('form').requestSubmit(); },
        finish: () => release?.(),
        async cleanup() { release?.(); await handle.dispose(); dom.window.close(); }
    };
}

test('a message button clicked before the core has taken the previous submit does not start a second one', async () => {
    const f = await fixture();
    try {
        f.holdSubmits(true);
        f.typeAndSend('first question');
        await waitFor(() => f.sends.length === 1);

        f.clickMessageButton('option A');
        await waitFor(() => f.toasts.length > 0);
        await tick();
        assert.equal(f.sends.length, 1, 'no second submit while the first one is still being handed over');
        assert.ok(f.toasts.some(t => t.type === 'warning'));
    } finally { await f.cleanup(); }
});

test('a message button clicked while a reply streams is handed to the core, which queues it', async () => {
    const f = await fixture();
    try {
        f.typeAndSend('first question');
        await waitFor(() => f.sends.length === 1);
        f.core.turn('start');
        assert.equal(f.stopBtn.hidden, false);

        f.clickMessageButton('option A');
        await waitFor(() => f.sends.length === 2);
        assert.equal(f.sends[1].message.content, 'option A');
        assert.equal(f.stopBtn.hidden, false, 'the running reply can still be stopped');
    } finally { await f.cleanup(); }
});

test('a message button does not overwrite or send a typed draft', async () => {
    const f = await fixture();
    try {
        f.textarea.value = 'half-written thought';
        f.clickMessageButton('option A');
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(f.sends.length, 0);
        assert.equal(f.textarea.value, 'half-written thought');

        f.textarea.value = '';
        f.clickMessageButton('option A');
        await waitFor(() => f.sends.length === 1);
    } finally { await f.cleanup(); }
});

test('a failed send puts the draft and references back even when the same words were sent successfully before', async () => {
    const dom = new JSDOM('<div id="mount"></div>');
    const doc = dom.window.document;
    let history = [
        { id: 'u-old', role: 'user', content: '继续' },
        { id: 'a-old', role: 'assistant', content: '好的' }
    ];
    const statuses = [];
    const handle = await mountSideChatSurface(doc.getElementById('mount'), {
        descriptor: {
            id: 'side', title: '侧聊', model: 'model', contextMode: 'references-only',
            parent: { itemId: 'agent', topicId: 'parent' }, child: { itemId: 'agent', topicId: 'child' }
        },
        onStatusChange: status => statuses.push(status),
        chatCapabilities: {
            repository: { getHistory: async () => history, saveHistory: async () => ({ success: true }) },
            uiHelper: { showToastNotification() {} },
            // 核心没收下这次提交：历史里只有以前那条同样的「继续」
            ...coreStub({ onCommand: name => (name === 'submit' ? { success: false, error: 'network down' } : null) }).capabilities,
            createRenderer({ conversation }) {
                return {
                    renderer: { renderHistory: async () => {} },
                    conversation: {
                        selectedItemRef: { get: () => conversation.selectedItem },
                        topicIdRef: { get: () => conversation.topicId },
                        historyRef: { get: () => history, set: next => { history = next; } },
                        replaceHistory: next => { history = next; }
                    },
                    dispose: async () => {}
                };
            }
        }
    });
    try {
        await ready(doc);
        const textarea = doc.querySelector('.side-chat-textarea');
        handle.addReference({ id: 'ref', text: 'essential quoted context' });
        textarea.value = '继续';
        doc.querySelector('form').requestSubmit();
        await waitFor(() => !doc.querySelector('form').hasAttribute('aria-busy') && statuses.at(-1)?.type === 'error');
        assert.equal(textarea.value, '继续', 'the draft that failed to send is back in the composer');
        assert.deepEqual(handle.getReferences().map(ref => ref.id), ['ref'], 'the references that failed to send are back');
        assert.equal((await handle.requestClose()).closed, true, 'a refused submit does not block closing');
    } finally {
        await handle.dispose();
        dom.window.close();
    }
});
