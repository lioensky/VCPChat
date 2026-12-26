import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import queueModule from '../modules/services/historyMutationQueue.js';
import { mountSideChatSurface } from '../modules/renderer/sideChatSurfaceOwner.js';

import { waitFor } from './helpers/wait-for.mjs';
import { coreStub } from './helpers/side-chat-core-stub.mjs';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-side-retry-'));
    const queue = new queueModule.HistoryMutationQueue({ userDataDir: root });
    const target = { itemId: 'agent', itemType: 'agent', topicId: 'child' };
    const dom = new JSDOM('<div id="mount"></div>');
    const doc = dom.window.document;
    let history = [], renderer, failNextSave = false, writeStarted = false, holdNext = null;
    const saves = [];
    const repository = {
        getHistory: () => queue.read(target),
        saveHistory: async (_item, _type, _topic, next, options) => {
            saves.push({ next, options });
            if (holdNext) {
                const held = holdNext;
                holdNext = null;
                writeStarted = true;
                await held;
            }
            if (failNextSave) {
                failNextSave = false;
                throw new Error('controlled disk write failure');
            }
            return queue.replace(target, next, { expectedHistory: options?.expectedHistory });
        },
    };
    const capabilities = {
        repository,
        createRenderer({ root: list, conversation }) {
            const renderHistory = async messages => {
                list.querySelectorAll('.message-item').forEach(item => item.remove());
                for (const message of messages) {
                    const item = doc.createElement('div');
                    item.className = `message-item ${message.role}`;
                    item.dataset.messageId = message.id;
                    const content = doc.createElement('div');
                    content.className = 'md-content';
                    content.textContent = message.content;
                    item.append(content); list.append(item);
                }
            };
            renderer = {
                renderHistory,
                updateMessageContent(id, text) { list.querySelector(`[data-message-id="${id}"] .md-content`).textContent = text; },
                async removeMessageById(id, persist) {
                    history = history.filter(message => message.id !== id);
                    if (persist) await repository.saveHistory('agent', 'agent', 'child', history);
                    list.querySelector(`[data-message-id="${id}"]`)?.remove();
                },
            };
            return { renderer, conversation: {
                selectedItemRef: { get: () => conversation.selectedItem },
                topicIdRef: { get: () => conversation.topicId },
                historyRef: { get: () => history, set: next => { history = next; } },
                replaceHistory: next => { history = next; },
            }, dispose() {} };
        },
        ...coreStub().capabilities,
    };
    // 回复由聊天核心存好；这里从一段已经在磁盘上的问答开始
    await queue.replace(target, [{ id: 'question', role: 'user', content: 'question' },
        { id: 'answer', role: 'assistant', content: 'generated answer' }]);
    const handle = await mountSideChatSurface(doc.getElementById('mount'), {
        descriptor: { id: 'side', title: 'Side retry', model: 'fixture-model', contextMode: 'references-only',
            parent: { itemId: 'agent', topicId: 'parent' }, child: { itemId: 'agent', topicId: 'child' } },
        chatCapabilities: capabilities,
    });
    t.after(async () => { await handle.dispose(); dom.window.close(); await queue.dispose(); await fs.rm(root, { recursive: true, force: true }); });
    await waitFor(() => !doc.querySelector('.side-chat-send-btn').disabled);
    const action = (id, name) => {
        doc.querySelector(`[data-message-id="${id}"] .md-content`).dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        const button = doc.querySelector(`[data-side-chat-action="${name}"]`);
        assert.ok(button, `User must be able to ${name} after generation ends`);
        button.click();
    };
    return { doc, handle, action, saves, read: () => queue.read(target), failSave() { failNextSave = true; },
        // 聊天核心在窗口不知情时把一条回复存进了子话题
        coreSaves: message => queue.mutate(target, stored => [...stored, message]),
        shown: () => history,
        get writeStarted() { return writeStarted; },
        // 卡住下一次仓库写入，模拟删除正在落盘
        holdNextWrite() {
            let release;
            holdNext = new Promise(resolve => { release = resolve; });
            t.after(() => release());
            return release;
        },
    };
}

test('a pending edit retains the editor and next draft until the real history write settles', async t => {
    const f = await fixture(t);
    const release = f.holdNextWrite();
    f.action('answer', 'edit');
    const editor = f.doc.querySelector('.message-edit-textarea');
    editor.value = 'my pending revision';
    f.doc.querySelector('[data-side-chat-edit="save"]').click();
    await waitFor(() => f.writeStarted);
    f.handle.setDraft('my next question');
    assert.equal(f.doc.querySelector('.side-chat-send-btn').disabled, true);
    assert.equal(editor.disabled, true);
    assert.equal(f.doc.querySelector('[data-side-chat-edit="cancel"]').disabled, true);
    f.doc.querySelector('form').requestSubmit();
    editor.dispatchEvent(new f.doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(editor.isConnected, true);
    assert.equal(f.handle.getDraft(), 'my next question');
    assert.deepEqual(await f.handle.requestClose(), { closed: false, reason: 'EDIT_SAVE_PENDING' });
    f.doc.querySelector('[data-message-id="question"] .md-content').dispatchEvent(
        new f.doc.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    assert.equal(f.doc.querySelector('[data-side-chat-action="edit"]'), null);
    assert.equal(f.doc.querySelector('[data-side-chat-action="delete"]'), null);
    release();
    await waitFor(() => !editor.isConnected);
    assert.equal(f.doc.querySelector('.side-chat-send-btn').disabled, false);
    assert.equal((await f.read())[1].content, 'my pending revision');
    assert.equal(f.handle.getDraft(), 'my next question');
});

test('a failed edit keeps its text and restores controls for a successful retry', async t => {
    const f = await fixture(t);
    f.action('answer', 'edit');
    const editor = f.doc.querySelector('.message-edit-textarea');
    editor.value = 'keep this unsaved revision';
    f.failSave();
    f.doc.querySelector('[data-side-chat-edit="save"]').click();
    await waitFor(() => !editor.disabled);
    assert.equal(editor.isConnected, true);
    assert.equal(editor.value, 'keep this unsaved revision');
    assert.equal(f.doc.querySelector('.side-chat-send-btn').disabled, false);
    assert.equal(f.doc.querySelector('[data-message-id="answer"] .md-content').textContent, 'generated answer');
    assert.equal((await f.read())[1].content, 'generated answer', 'a failed edit leaves the stored answer alone');
    f.doc.querySelector('[data-side-chat-edit="save"]').click();
    await waitFor(() => !editor.isConnected);
    assert.equal((await f.read())[1].content, 'keep this unsaved revision');
});

test('编辑时窗口手里的历史已经过期：只改这一条，核心其间存下的回复还在', async t => {
    const f = await fixture(t);
    const reply = { id: 'late-reply', role: 'assistant', content: '核心刚存下的回复' };
    await f.coreSaves(reply);
    assert.equal(f.shown().some(message => message.id === 'late-reply'), false, '窗口还没同步到这条回复');
    f.action('question', 'edit');
    const editor = f.doc.querySelector('.message-edit-textarea');
    editor.value = 'edited question';
    f.doc.querySelector('[data-side-chat-edit="save"]').click();
    await waitFor(() => !editor.isConnected);
    assert.deepEqual(await f.read(), [
        { id: 'question', role: 'user', content: 'edited question' },
        { id: 'answer', role: 'assistant', content: 'generated answer' },
        reply,
    ]);
    // 每次保存都带着读到的那一份作基线，不是无基线的整份替换
    assert.ok(f.saves.length >= 1);
    assert.ok(f.saves.every(save => Array.isArray(save.options?.expectedHistory)));
    assert.equal(f.shown().find(message => message.id === 'question').content, 'edited question');
});
