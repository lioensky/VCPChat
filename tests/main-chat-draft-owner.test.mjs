import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMainChatAttachmentOwner } from '../modules/renderer/mainChatAttachmentOwner.js';
import { createMainChatDraftOwner } from '../modules/renderer/mainChatDraftOwner.js';

function ref(initial = null) {
    let value = initial;
    return { get: () => value, set: next => (value = next) };
}

test('mainChatDraftOwner isolates text and attachments per topic and across agents/new topics/deletions', async () => {
    const dom = new JSDOM('<textarea id="input"></textarea><div id="preview"></div>');
    try {
        const input = dom.window.document.getElementById('input');
        const selectedItemRef = ref({ id: 'nova', type: 'agent' });
        const topicIdRef = ref('topic_a');
        const syncedSnapshots = [];
        let resizeCount = 0;
        let sendStateCount = 0;
        let optSyncCount = 0;

        let draftOwner;
        const attachmentOwner = createMainChatAttachmentOwner({
            renderPreview: () => {
                draftOwner?.onAttachmentsChanged?.();
            },
        });

        draftOwner = createMainChatDraftOwner({
            inputElement: input,
            attachmentOwner,
            selectedItemRef,
            topicIdRef,
            autoResize: () => { resizeCount++; },
            notifySendStateChanged: () => { sendStateCount++; },
            syncInputOptimization: () => { optSyncCount++; },
            syncDebounceMs: 10,
            windowRef: dom.window,
            chatAPI: {
                takeComposerDrafts: async () => ({
                    success: true,
                    drafts: {
                        'agent:nova:topic_a': {
                            text: 'Persisted A',
                            attachments: [
                                {
                                    originalName: 'a.png',
                                    localPath: 'file:///tmp/a.png',
                                    file: { name: 'a.png', type: 'image/png', size: 100 },
                                    _fileManagerData: { filePath: '/tmp/a.png' },
                                },
                            ],
                        },
                        'group:grp_1:topic_g': {
                            text: 'Group draft',
                            attachments: [],
                        },
                    },
                }),
                syncComposerDrafts: snapshot => {
                    syncedSnapshots.push(snapshot);
                },
            },
        });

        await draftOwner.hydrate();
        assert.equal(input.value, 'Persisted A');
        assert.equal(attachmentOwner.get().length, 1);
        assert.equal(attachmentOwner.get()[0].originalName, 'a.png');
        assert.ok(resizeCount > 0 && sendStateCount > 0 && optSyncCount > 0);

        // Edit Topic A text and switch to Topic B (empty new topic).
        input.value = 'Edited A';
        draftOwner.onInput();

        selectedItemRef.set({ id: 'nova', type: 'agent' });
        topicIdRef.set('topic_b');
        draftOwner.syncScope();

        assert.equal(input.value, '');
        assert.equal(attachmentOwner.get().length, 0);

        // Type in Topic B and switch to Group chat (restores persisted group draft).
        input.value = 'Draft B';
        draftOwner.onInput();
        selectedItemRef.set({ id: 'grp_1', type: 'group' });
        topicIdRef.set('topic_g');
        draftOwner.syncScope();

        assert.equal(input.value, 'Group draft');
        assert.equal(attachmentOwner.get().length, 0);

        // Switch back to Topic A: both edited text and attachment return.
        selectedItemRef.set({ id: 'nova', type: 'agent' });
        topicIdRef.set('topic_a');
        draftOwner.syncScope();

        assert.equal(input.value, 'Edited A');
        assert.equal(attachmentOwner.get().length, 1);

        // Simulate sending Topic A (clears input + attachments + calls syncPreview).
        input.value = '';
        attachmentOwner.clear();
        attachmentOwner.syncPreview();
        assert.equal(draftOwner.getDraft({ id: 'nova', type: 'agent' }, 'topic_a'), null);

        // Deleting Topic B drops its draft.
        assert.ok(draftOwner.getDraft({ id: 'nova', type: 'agent' }, 'topic_b'));
        draftOwner.deleteTopics({ itemId: 'nova', itemType: 'agent', topicIds: ['topic_b'] });
        assert.equal(draftOwner.getDraft({ id: 'nova', type: 'agent' }, 'topic_b'), null);

        // Deleting group item clears active group draft from DOM and Map.
        selectedItemRef.set({ id: 'grp_1', type: 'group' });
        topicIdRef.set('topic_g');
        draftOwner.syncScope();
        assert.equal(input.value, 'Group draft');
        draftOwner.deleteItem({ itemId: 'grp_1', itemType: 'group' });
        assert.equal(input.value, '');
        assert.equal(draftOwner.size(), 0);
        assert.deepEqual(syncedSnapshots.at(-1), {});

        // Flush hook on window works and dispose cleans it up.
        assert.equal(typeof dom.window.__vcpFlushComposerDrafts, 'function');
        draftOwner.dispose();
        assert.equal(dom.window.__vcpFlushComposerDrafts, undefined);
    } finally {
        dom.window.close();
    }
});
