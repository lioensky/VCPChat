import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { installMainComposer } from './helpers/main-composer.mjs';
import { registerComposerCommands } from '../modules/renderer/composerCommands.js';

function setup(value = '', options = {}) {
    const dom = new JSDOM('<textarea id="messageInput"></textarea>');
    const input = dom.window.document.getElementById('messageInput');
    input.value = value;
    let inputs = 0;
    input.addEventListener('input', () => inputs++);
    const composer = installMainComposer(dom.window, options);
    const insert = (text, opts) => composer.commands.execute('composer.insert-text', text, opts);
    return { dom, input, composer, insert, inputs: () => inputs };
}

test('composer.insert-text appends on a new line or as a new paragraph', () => {
    const { dom, input, insert, inputs } = setup('draft');
    assert.deepEqual(insert('one'), { inserted: true });
    assert.equal(input.value, 'draft\none');
    input.value = 'ends with newline\n';
    insert('two');
    assert.equal(input.value, 'ends with newline\ntwo');

    input.value = 'draft  \n';
    insert('para', { gap: 'paragraph' });
    assert.equal(input.value, 'draft\n\npara');
    input.value = '';
    insert('first', { gap: 'paragraph' });
    assert.equal(input.value, 'first');
    assert.equal(inputs(), 4);
    assert.equal(dom.window.document.activeElement, input);
    dom.window.close();
});

test('composer.insert-text refuses when the main chat moved to another conversation', () => {
    let item = { id: 'agent-b' };
    let topic = 't1';
    const { dom, input, insert, inputs } = setup('keep', { selectedItem: () => item, topicId: () => topic });
    const expect = { itemId: 'agent-a', topicId: 't1' };
    assert.deepEqual(insert('x', { expect }), { inserted: false, reason: 'item-mismatch' });
    item = { id: 'agent-a' };
    topic = 't2';
    assert.deepEqual(insert('x', { expect }), { inserted: false, reason: 'topic-mismatch' });
    assert.equal(input.value, 'keep');
    assert.equal(inputs(), 0);
    topic = 't1';
    assert.deepEqual(insert('x', { expect }), { inserted: true });
    dom.window.close();
});

test('composer.insert-text reports a missing or disabled composer and empty text', async () => {
    const { dom, input, insert, composer } = setup();
    assert.deepEqual(insert(''), { inserted: false, reason: 'empty' });
    input.disabled = true;
    assert.deepEqual(insert('x'), { inserted: false, reason: 'no-composer' });
    input.disabled = false;
    input.remove();
    assert.deepEqual(insert('x'), { inserted: false, reason: 'no-composer' });

    // 主输入框的主人卸载后命令随之注销
    await composer.dispose();
    assert.equal(composer.commands.get('composer.insert-text'), null);
    dom.window.close();
});

test('composer.insert-text refuses while the main chat is between two topics', () => {
    let topic = null;
    let item = { id: 'agent-a' };
    const { dom, input, insert } = setup('keep', { selectedItem: () => item, topicId: () => topic });
    const expect = { itemId: 'agent-a', topicId: 't1' };
    assert.deepEqual(insert('x', { expect }), { inserted: false, reason: 'topic-mismatch' });
    item = null;
    topic = 't1';
    assert.deepEqual(insert('x', { expect }), { inserted: false, reason: 'item-mismatch' });
    assert.equal(input.value, 'keep');
    dom.window.close();
});

for (const step of ['resolving the links', 'choosing how to add oversize files']) {
    test(`files are not added to another topic opened while ${step}`, async t => {
        const { dom, composer: unused } = setup();
        await unused.dispose();
        t.after(() => dom.window.close());
        let topic = 't1';
        const files = [];
        const file = { name: 'a.js', type: 'text/javascript', size: 1, internalPath: 'D:/a.js' };
        const helper = globalThis.VCPSourceLinkHelper;
        t.after(() => { globalThis.VCPSourceLinkHelper = helper; });
        const oversize = step.startsWith('choosing');
        globalThis.VCPSourceLinkHelper = {
            ...helper,
            resolveOversizeBatch: async () => { topic = 't2'; return { cancelled: false, attachments: [file], errors: [] }; },
        };
        const commands = new globalThis.VCPContributions.CommandRegistry();
        const registration = registerComposerCommands({
            win: dom.window, commands,
            messageInput: dom.window.document.getElementById('messageInput'),
            selectedItemRef: { get: () => ({ id: 'agent-a', type: 'agent', name: 'A' }) },
            topicIdRef: { get: () => topic },
            attachedFilesRef: { get: () => files, append: item => files.push(item) },
            chatAPI: { resolveSourceLinks: async () => {
                if (oversize) return { attachments: [], oversizeCandidates: [{ path: 'D:/a.js' }] };
                topic = 't2';
                return { attachments: [file] };
            } },
        });
        t.after(() => registration.dispose());
        const result = await commands.execute('composer.accept-code-context', { kind: 'file-live-ref', items: [{ absPath: 'D:/a.js' }] });
        assert.equal(result.ok, false);
        assert.equal(result.code, 'TARGET_CHANGED');
        assert.deepEqual(files, []);
    });
}
