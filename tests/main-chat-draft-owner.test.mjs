import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import draftStoreModule from '../modules/services/composerDraftStore.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
                patchComposerDrafts: patch => {
                    syncedSnapshots.push(patch);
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
        assert.deepEqual(syncedSnapshots.at(-1), { 'agent:nova:topic_a': { text: 'Edited A' } });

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
        assert.deepEqual(syncedSnapshots.at(-1), { 'group:grp_1:topic_g': null });
        assert.deepEqual(dom.window.__vcpFlushComposerDrafts(), {});

        // Flush hook on window works and dispose cleans it up.
        assert.equal(typeof dom.window.__vcpFlushComposerDrafts, 'function');
        draftOwner.dispose();
        assert.equal(dom.window.__vcpFlushComposerDrafts, undefined);
    } finally {
        dom.window.close();
    }
});

test('draft patches carry only changed fields; exit persists intact attachments and final text', async t => {
    const root = mkdtempSync(join(tmpdir(), 'vcp-draft-patch-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pdf = join(root, 'scan.pdf');
    writeFileSync(pdf, 'fixture');
    const store = draftStoreModule.createComposerDraftStore({ appDataRoot: root });
    const input = { value: '' };
    const attachmentOwner = createMainChatAttachmentOwner();
    const item = { id: 'a', type: 'agent' };
    const topicIdRef = ref('other');
    const key = 'agent:a:scan';
    const other = 'agent:a:other';
    const patches = [];
    const owner = createMainChatDraftOwner({ inputElement: input, attachmentOwner, selectedItemRef: ref(item),
        topicIdRef, windowRef: null, syncDebounceMs: 5, chatAPI: {
            patchComposerDrafts: patch => { patches.push(patch); store.applyPatch(patch); },
        } });
    t.after(() => owner.dispose());
    input.value = 'other topic';
    owner.onInput();
    topicIdRef.set('scan');
    owner.syncScope();
    const imageFrames = ['A'.repeat(512 * 1024)];
    attachmentOwner.ref.append({ localPath: pdf, originalName: 'scan.pdf', _fileManagerData: { imageFrames } });
    owner.onAttachmentsChanged();
    assert.deepEqual(patches.at(-1)[key].attachments[0]._fileManagerData.imageFrames, imageFrames);
    input.value = 'typed';
    owner.onInput();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(patches.at(-1), { [key]: { text: 'typed' } });
    assert.equal(store.getSnapshot()[other].text, 'other topic');
    input.value = 'last character';
    const snapshot = owner.flushSnapshot();
    assert.deepEqual(patches.at(-1), { [key]: { text: 'last character' } });
    assert.deepEqual(snapshot[key].attachments[0]._fileManagerData.imageFrames, imageFrames);
    assert.equal(store.persistOnExitSync().wrote, true);
    const restored = draftStoreModule.createComposerDraftStore({ appDataRoot: root }).takePersisted().drafts;
    assert.deepEqual(restored, snapshot);

    input.value = '';
    attachmentOwner.clear();
    owner.onInput();
    input.value = 'recreated before flush';
    owner.onInput();
    owner.flushChanges();
    assert.deepEqual(patches.at(-1), { [key]: { text: input.value, attachments: [] } });
    assert.deepEqual(store.getSnapshot()[key], { text: input.value, attachments: [] });
});

test('late hydration does not overwrite a changed draft or resurrect a deleted item', async () => {
    let resolveDrafts;
    const read = new Promise(resolve => { resolveDrafts = resolve; });
    const input = { value: '' };
    const attachmentOwner = createMainChatAttachmentOwner();
    const patches = [];
    const owner = createMainChatDraftOwner({ inputElement: input, attachmentOwner, windowRef: null,
        selectedItemRef: ref({ id: 'a', type: 'agent' }), topicIdRef: ref('topic'), chatAPI: {
            takeComposerDrafts: () => read,
            patchComposerDrafts: patch => patches.push(patch),
        } });
    try {
        const hydration = owner.hydrate();
        input.value = 'local edit';
        owner.onInput();
        owner.deleteItem({ itemId: 'removed', itemType: 'agent' });
        owner.flushChanges();
        assert.deepEqual(patches, []);
        resolveDrafts({ drafts: {
            'agent:a:topic': { text: 'stale', attachments: [{ localPath: '/tmp/stale.pdf' }] },
            'agent:removed:t': { text: 'deleted', attachments: [] },
            'group:g:t': { text: 'keep', attachments: [] },
        } });
        await hydration;
        assert.deepEqual(patches, [{
            'agent:a:topic': { text: 'local edit', attachments: [] },
            'agent:removed:t': null,
        }]);
        assert.equal(owner.size(), 2);
        assert.equal(input.value, 'local edit');
        assert.deepEqual(attachmentOwner.get(), []);
    } finally { owner.dispose(); }
});

test('getDefaultEmptyText treats ambient {{VCPChatCanvas}} placeholder as empty draft on send/switch and projects it to empty topics while active', async () => {
    const input = { value: '' };
    const attachmentOwner = createMainChatAttachmentOwner();
    const selectedItemRef = ref({ id: 'nova', type: 'agent' });
    const topicIdRef = ref('topic_a');
    let canvasAutoFill = true;
    const patches = [];

    const owner = createMainChatDraftOwner({
        inputElement: input,
        attachmentOwner,
        selectedItemRef,
        topicIdRef,
        getDefaultEmptyText: () => (canvasAutoFill ? '{{VCPChatCanvas}}' : ''),
        syncDebounceMs: 5,
        windowRef: null,
        chatAPI: {
            patchComposerDrafts: patch => patches.push(patch),
        },
    });
    try {
        // 1) 用户在话题 A 打字后暂存了草稿，随后发送成功并自动补位为纯 {{VCPChatCanvas}}：必须删除旧草稿，不持久化环境占位符
        input.value = '待发送正文 {{VCPChatCanvas}}';
        owner.onInput();
        owner.flushChanges();
        assert.equal(owner.getDraft({ id: 'nova', type: 'agent' }, 'topic_a')?.text, '待发送正文 {{VCPChatCanvas}}');

        input.value = '{{VCPChatCanvas}}';
        owner.onInput();
        owner.flushChanges();
        assert.equal(owner.getDraft({ id: 'nova', type: 'agent' }, 'topic_a'), null);
        assert.deepEqual(patches.at(-1), { 'agent:nova:topic_a': null });

        // 2) Canvas 开启期间切换到无草稿的新话题 B，输入框自动投影 {{VCPChatCanvas}}；在话题 B 写下真实草稿则正常保存
        topicIdRef.set('topic_b');
        owner.syncScope();
        assert.equal(input.value, '{{VCPChatCanvas}}');

        input.value = '话题 B 手写草稿';
        owner.onInput();

        // 3) 切回空话题 A 仍投影 {{VCPChatCanvas}}；关闭 Canvas 后切到空话题 C 则为空字符串，切回话题 B 原样恢复手写草稿
        topicIdRef.set('topic_a');
        owner.syncScope();
        assert.equal(input.value, '{{VCPChatCanvas}}');

        canvasAutoFill = false;
        topicIdRef.set('topic_c');
        owner.syncScope();
        assert.equal(input.value, '');

        topicIdRef.set('topic_b');
        owner.syncScope();
        assert.equal(input.value, '话题 B 手写草稿');
    } finally {
        owner.dispose();
    }
});

test('发送失败时放回不在前台的话题草稿，正显示在输入框的话题由调用方处理', () => {
    const dom = new JSDOM('<textarea id="input"></textarea>');
    try {
        const input = dom.window.document.getElementById('input');
        const patches = [];
        const topicIdRef = ref('topic_a');
        const draftOwner = createMainChatDraftOwner({
            inputElement: input,
            attachmentOwner: createMainChatAttachmentOwner({ renderPreview: () => {} }),
            selectedItemRef: ref({ id: 'nova', type: 'agent' }),
            topicIdRef,
            windowRef: dom.window,
            chatAPI: { patchComposerDrafts: patch => patches.push(patch) },
        });
        const scope = { itemType: 'agent', itemId: 'nova', topicId: 'topic_a' };
        const attachment = { originalName: 'a.txt', localPath: 'file:///tmp/a.txt', file: { name: 'a.txt', type: 'text/plain', size: 1 } };
        const prepend = draft => ({ text: ['发出去的', draft.text].filter(Boolean).join('\n\n'), attachments: [attachment, ...draft.attachments] });
        assert.equal(draftOwner.updateInactiveDraft(scope, prepend), false);

        input.value = '后来写的';
        draftOwner.onInput();
        topicIdRef.set('topic_b');
        draftOwner.syncScope();
        input.value = 'B 的草稿';
        assert.equal(draftOwner.updateInactiveDraft(scope, prepend), true);
        assert.equal(input.value, 'B 的草稿');
        assert.equal(patches.at(-1)['agent:nova:topic_a'].text, '发出去的\n\n后来写的');

        topicIdRef.set('topic_a');
        draftOwner.syncScope();
        assert.equal(input.value, '发出去的\n\n后来写的');
        assert.equal(draftOwner.getDraft({ id: 'nova', type: 'agent' }, 'topic_a').attachments[0].originalName, 'a.txt');
        draftOwner.dispose();
    } finally { dom.window.close(); }
});

test('saveChanges 等主进程把草稿写到磁盘才完成；取回旧草稿之前不送；写不成时抛出，下次再存', async () => {
    let resolveDrafts;
    const read = new Promise(resolve => { resolveDrafts = resolve; });
    const input = { value: '' };
    const memory = {}; // 主进程内存里的草稿
    const disk = []; // 每次落盘时的内容
    let answer = () => ({ success: true });
    const owner = createMainChatDraftOwner({ inputElement: input, attachmentOwner: createMainChatAttachmentOwner(), windowRef: null,
        selectedItemRef: ref({ id: 'a', type: 'agent' }), topicIdRef: ref('topic'), chatAPI: {
            takeComposerDrafts: () => read,
            patchComposerDrafts: patch => { Object.assign(memory, patch); },
            saveComposerDrafts: async patch => {
                Object.assign(memory, patch);
                const result = answer();
                if (result.success) disk.push(structuredClone(memory));
                return result;
            },
        } });
    try {
        const hydration = owner.hydrate();
        input.value = '核心退回的提问';
        let saved = false;
        const saving = owner.saveChanges().then(() => { saved = true; });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepEqual([memory, disk, saved], [{}, [], false], '旧草稿还没取回：不送、不算存好');
        resolveDrafts({ drafts: {} });
        await hydration;
        await saving;
        assert.equal(disk.at(-1)['agent:a:topic'].text, '核心退回的提问');

        // 写不成：抛出；之后再存一次就落盘
        answer = () => ({ success: false, error: '磁盘已满' });
        input.value = '第二次退回';
        await assert.rejects(owner.saveChanges(), /磁盘已满/);
        assert.equal(disk.at(-1)['agent:a:topic'].text, '核心退回的提问');
        answer = () => ({ success: true });
        await owner.saveChanges();
        assert.equal(disk.at(-1)['agent:a:topic'].text, '第二次退回');
    } finally {
        owner.dispose();
    }
});

test('草稿被清空时告知调用方：那份草稿带着的“没等到答复的提交”记录不再用', () => {
    const dom = new JSDOM('<textarea id="input"></textarea>');
    try {
        const input = dom.window.document.getElementById('input');
        const cleared = [];
        const owner = createMainChatDraftOwner({
            inputElement: input,
            attachmentOwner: { get: () => [], set() {} },
            selectedItemRef: ref({ id: 'nova', type: 'agent' }),
            topicIdRef: ref('topic_a'),
            windowRef: dom.window,
            onDraftCleared: scope => cleared.push(scope),
        });
        input.value = '在吗';
        owner.onInput();
        assert.deepEqual(cleared, []);
        input.value = '';
        owner.onInput();
        assert.deepEqual(cleared, [{ itemType: 'agent', itemId: 'nova', topicId: 'topic_a' }]);
        input.value = '';
        owner.onInput();
        assert.equal(cleared.length, 1, '本来就空的不算');
        owner.dispose?.();
    } finally { dom.window.close(); }
});
