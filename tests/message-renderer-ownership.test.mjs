import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createLazyToolRegistry } from '../modules/renderer/lazyToolRegistry.js';
import { createRenderTemplateCache } from '../modules/renderer/renderTemplateCache.js';
import { createMessageVisibilityTransaction } from '../modules/renderer/messageVisibilityTransaction.js';

test('cached descriptors never share writable raw content across projections', () => {
    const registry = createLazyToolRegistry({ surfaceId: 'isolated' });
    const template = {
        html: '<div data-vcp-lazy-tool-id="original"></div>',
        tools: [Object.freeze({ id: 'original', type: 'result', raw: 'immutable' })],
    };
    const cache = createRenderTemplateCache({}, () => ({}));
    cache.setRenderHtmlCache('key', template);
    const first = registry.hydrateRenderTemplate(cache.getRenderHtmlCache('key'));
    const second = registry.hydrateRenderTemplate(cache.getRenderHtmlCache('key'));
    const [a, b] = registry.lazyToolContents.values();
    assert.notEqual(first, second);
    assert.notEqual(a, b);
    a.raw = 'hidden';
    assert.equal(b.raw, 'immutable');
    assert.equal(cache.getRenderHtmlCache('key').tools[0].raw, 'immutable');
    registry.releaseUnMountedHtml(first);
    assert.equal(registry.lazyToolContents.size, 1);
    registry.releaseUnMountedHtml(second);
    assert.equal(registry.lazyToolContents.size, 0);
    cache.clearTemplates();
    assert.equal(cache.getRenderHtmlCacheStats().entries, 0);
    assert.equal(cache.getRenderHtmlCacheStats().bytes, 0);
});

test('attachment left click cannot fall back to delete; cleanup is idempotent', async () => {
    const dom = new JSDOM();
    const doc = dom.window.document;
    const item = doc.createElement('div');
    item.className = 'message-item user';
    item.dataset.messageId = 'attachment';
    const content = doc.createElement('div');
    content.className = 'md-content';
    item.append(content);
    doc.body.append(item);
    const message = {
        id: 'attachment',
        role: 'user',
        content: '',
        attachments: [{ name: 'note.txt', type: 'text/plain', src: 'file:///note.txt' }],
    };
    const warnings = [];
    let deleted = 0;
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    try {
        globalThis.window = dom.window;
        globalThis.document = doc;
        const { renderAttachments, cleanupAttachmentResources } = await import('../modules/renderer/messageAttachmentRenderer.js');
        await renderAttachments(message, content, {
            surfaceId: 'attachment-test',
            mainRendererReferences: {
                electronAPI: {},
                currentChatHistoryRef: { get: () => [message] },
                messageCommands: { removeAttachmentFromMessage() { deleted++; } },
                uiHelper: { showToastNotification: text => warnings.push(text) },
            },
        });
        const button = content.querySelector('.message-attachment-eye-btn');
        assert.ok(button);
        button.click();
        assert.equal(deleted, 0);
        assert.equal(warnings.length, 1);
        button.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true }));
        assert.equal(deleted, 1);
        const host = content.querySelector('.message-attachments');
        const original = host._vcpAttachmentCleanup;
        let released = 0;
        host._vcpAttachmentCleanup = () => { released++; original(); };
        cleanupAttachmentResources(content);
        cleanupAttachmentResources(content);
        button.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true }));
        assert.equal(released, 1);
        assert.equal(deleted, 1);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        dom.window.close();
    }
});

function visibilityFixture() {
    let history = [{ id: 'shared', content: 'visible', name: 'previous' }];
    let topic = 'first';
    const notifications = [];
    const saves = [];
    const refs = {
        currentSelectedItemRef: { get: () => ({ id: 'agent', type: 'agent' }) },
        currentTopicIdRef: { get: () => topic },
        currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
        historyMutationAuthority: {
            mutate(scope, patch) {
                return new Promise((resolve, reject) => saves.push({ scope, patch, resolve, reject }));
            },
        },
        uiHelper: { showToastNotification: (text, type) => notifications.push(type) },
    };
    const transaction = createMessageVisibilityTransaction({
        getReferences: () => refs,
        isDisposed: () => false,
        refreshSignature() {},
        updateMessageUI() {},
    });
    return {
        notifications, saves,
        get: () => history[0],
        update(fields) { history = [{ ...history[0], ...fields }]; },
        switchTopic() { topic = 'branch'; },
        set(content) {
            return transaction.commit({
                messageItem: { isConnected: true },
                previousMessage: history[0],
                updatedMessage: { ...history[0], content },
                category: content === 'hidden' ? 'tool-result-hide' : 'tool-result-show',
                project() {},
                successText: 'saved',
            });
        },
    };
}

test('visibility rollback preserves unrelated concurrent edits', async () => {
    const fixture = visibilityFixture();
    const saving = fixture.set('hidden');
    assert.equal(fixture.get().content, 'hidden');
    assert.deepEqual(fixture.notifications, []);
    fixture.update({ name: 'concurrent' });
    fixture.saves[0].reject(new Error('write failed'));
    assert.equal((await saving).success, false);
    assert.deepEqual(fixture.get(), { id: 'shared', content: 'visible', name: 'concurrent' });
    assert.deepEqual(fixture.notifications, ['error']);
});

test('visibility failure cannot overwrite newer content or a branch with same message ID', async () => {
    for (const branch of [false, true]) {
        const fixture = visibilityFixture();
        const saving = fixture.set('hidden');
        if (branch) fixture.switchTopic();
        fixture.update({ content: branch ? 'hidden' : 'new edit' });
        fixture.saves[0].reject(new Error('write failed'));
        assert.equal((await saving).success, false);
        assert.equal(fixture.get().content, branch ? 'hidden' : 'new edit');
        assert.deepEqual(fixture.notifications, branch ? [] : ['error']);
    }
});

test('rapid visibility clicks roll back to the last successful commit', async () => {
    const fixture = visibilityFixture();
    const first = fixture.set('hidden');
    const second = fixture.set('visible');
    assert.equal(fixture.get().content, 'visible');
    fixture.saves[0].resolve();
    await first;
    assert.deepEqual(fixture.notifications, []);
    fixture.saves[1].reject(new Error('restore failed'));
    assert.equal((await second).success, false);
    assert.equal(fixture.get().content, 'hidden');
    assert.deepEqual(fixture.notifications, ['error']);
});