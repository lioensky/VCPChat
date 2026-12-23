import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

import { createMainChatAttachmentOwner } from '../modules/renderer/mainChatAttachmentOwner.js';

test('pending attachment removal updates immutable owner state and reprojects preview', () => {
    const projections = [];
    const owner = createMainChatAttachmentOwner({
        renderPreview(files, removeAttachmentAt) {
            projections.push({ files, removeAttachmentAt });
        },
    });

    const first = { originalName: 'first.txt' };
    const second = { originalName: 'second.txt' };
    owner.ref.append(first);
    owner.ref.append(second);
    owner.syncPreview();

    assert.equal(Object.isFrozen(owner.get()), true);
    assert.deepEqual(owner.get(), [first, second]);
    assert.equal(projections.length, 1);
    assert.equal(typeof projections[0].removeAttachmentAt, 'function');

    assert.equal(projections[0].removeAttachmentAt(0), true);
    assert.deepEqual(owner.get(), [second]);
    assert.equal(Object.isFrozen(owner.get()), true);
    assert.equal(projections.length, 2);
    assert.deepEqual(projections[1].files, [second]);

    assert.equal(owner.removeAt(9), false);
    assert.deepEqual(owner.get(), [second]);
    assert.equal(projections.length, 2);
});

test('attachment preview remove button delegates to owner without submitting its form', () => {
    const dom = new JSDOM(`<!doctype html><html><body>
        <form id="composer"><div id="attachmentPreviewArea"></div></form>
    </body></html>`, {
        runScripts: 'outside-only',
        url: 'https://vcpchat.local/',
    });
    const { window } = dom;
    window.eval(fs.readFileSync('modules/ui-helpers.js', 'utf8'));

    const preview = window.document.getElementById('attachmentPreviewArea');
    let submitCount = 0;
    window.document.getElementById('composer').addEventListener('submit', event => {
        event.preventDefault();
        submitCount += 1;
    });

    const owner = createMainChatAttachmentOwner({
        renderPreview(files, removeAttachmentAt) {
            window.uiHelperFunctions.updateAttachmentPreview(files, preview, removeAttachmentAt);
        },
    });
    owner.ref.set([
        {
            file: { name: 'remove-me.txt', type: 'text/plain', size: 9 },
            originalName: 'remove-me.txt',
            localPath: 'file:///tmp/remove-me.txt',
        },
    ]);
    owner.syncPreview();

    const removeButton = preview.querySelector('.file-preview-remove-btn');
    assert.equal(removeButton.type, 'button');
    assert.doesNotThrow(() => removeButton.click());
    assert.deepEqual(owner.get(), []);
    assert.equal(preview.querySelector('.attachment-preview-item'), null);
    assert.equal(preview.style.display, 'none');
    assert.equal(submitCount, 0);

    dom.window.close();
});

test('处理中的附件先占位，完成后换成附件；期间切走话题的放回原话题草稿', async () => {
    const previews = [];
    const parked = [];
    let topicId = 'topic-1';
    const owner = createMainChatAttachmentOwner({
        renderPreview: (files, _remove, _options, pending) => previews.push([files.map(f => f.originalName), pending.map(f => f.name)]),
        getScope: () => ({ itemId: 'a', itemType: 'agent', topicId }),
        addToInactiveDraft: (scope, files) => { parked.push([scope.topicId, files]); return true; },
    });
    const scope = { itemId: 'a', itemType: 'agent', topicId: 'topic-1' };
    const finish = owner.ref.begin([{ name: 'a.pdf' }]);
    assert.deepEqual(previews.at(-1), [[], ['a.pdf']]);
    assert.equal(owner.get().length, 0); // 占位不算附件，不会进草稿或发出去
    const [done] = owner.ref.processingIn(scope);
    finish([{ originalName: 'a.pdf' }]);
    finish([], { failed: true }); // 只认第一次
    assert.equal(await done, true);
    assert.deepEqual(previews.at(-1), [['a.pdf'], []]);
    assert.deepEqual(owner.ref.processingIn(scope), []);

    const finishLate = owner.ref.begin([{ name: 'b.pdf' }]);
    topicId = 'topic-2';
    owner.ref.set([]);
    owner.syncPreview();
    assert.deepEqual(previews.at(-1), [[], []]);
    const late = { originalName: 'b.pdf' };
    finishLate([late]);
    assert.deepEqual(parked, [['topic-1', [late]]]);
    assert.equal(owner.get().length, 0);
});

test('处理中的附件块显示名称，没有移除按钮，也不参与拖拽排序', () => {
    const dom = new JSDOM('<!doctype html><div id="area"></div>', { runScripts: 'outside-only' });
    dom.window.eval(fs.readFileSync(new URL('../modules/ui-helpers.js', import.meta.url), 'utf8'));
    const area = dom.window.document.getElementById('area');
    dom.window.uiHelperFunctions.updateAttachmentPreview([], area, null, { pendingFiles: [{ name: '报告.pdf', type: '' }] });
    const chip = area.querySelector('.attachment-preview-item[aria-busy="true"]');
    assert.equal(area.style.display, 'flex');
    assert.equal(chip.querySelector('.file-preview-name').textContent, '报告.pdf');
    assert.equal(chip.querySelector('.file-preview-remove-btn'), null);
    dom.window.close();
});
