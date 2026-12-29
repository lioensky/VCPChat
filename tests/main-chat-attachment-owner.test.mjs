import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainChatAttachmentOwner } from '../modules/renderer/mainChatAttachmentOwner.js';

test('attachment owner provides one stable ref and projects its current files', () => {
    const previews = [];
    const owner = createMainChatAttachmentOwner({ renderPreview: files => previews.push([...files]) });
    const ref = owner.ref;
    const files = [{ name: 'one.txt' }];

    assert.equal(owner.ref, ref);
    const stored = ref.set(files);
    assert.notEqual(stored, files);
    assert.notEqual(owner.get(), files);
    files.push({ name: 'outside.txt' });
    const first = owner.get()[0]._clientEditUid;
    assert.ok(first);
    assert.deepEqual(owner.get(), [{ name: 'one.txt', _clientEditUid: first }]);
    const appended = ref.append({ name: 'two.txt' });
    assert.notEqual(appended, stored);
    const second = owner.get()[1]._clientEditUid;
    assert.ok(second);
    assert.notEqual(first, second);
    assert.deepEqual(owner.get(), [{ name: 'one.txt', _clientEditUid: first }, { name: 'two.txt', _clientEditUid: second }]);
    assert.throws(() => owner.get().push({ name: 'bypass.txt' }), /extensible|read only/i);
    assert.equal(owner.syncPreview(), true);
    assert.deepEqual(previews, [owner.get()]);
    assert.deepEqual(owner.clear(), []);
    assert.deepEqual(owner.get(), []);
});

test('attachment owner dispose is idempotent and rejects later mutation', () => {
    const owner = createMainChatAttachmentOwner();
    owner.ref.set([{ name: 'one.txt' }]);
    owner.dispose();
    owner.dispose();

    assert.deepEqual(owner.get(), []);
    assert.equal(owner.syncPreview(), false);
    assert.throws(() => owner.ref.set([]), /disposed/);
    assert.throws(() => owner.ref.append({ name: 'late.txt' }), /disposed/);
    assert.throws(() => owner.clear(), /disposed/);
});
