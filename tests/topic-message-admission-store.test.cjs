'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { createTopicMessageAdmissionStore } = require('../modules/services/topicMessageAdmissionStore');

test('journal missing, roundtrip, replacement and corrupt data', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-'));
    t.after(() => fs.remove(root));
    const file = path.join(root, 'journal.json');
    const store = createTopicMessageAdmissionStore(file);
    assert.deepEqual(await store.load(), []);
    const entries = [{ entryId: 'one', message: { content: '中文\n消息' } }];
    await store.save(entries);
    assert.deepEqual(await store.load(), entries);
    await store.save([]);
    assert.deepEqual(await store.load(), []);
    assert.deepEqual(await fs.readdir(root), ['journal.json']);
    await fs.writeFile(file, '{broken');
    await assert.rejects(store.load());
    await fs.writeJson(file, { version: 4, entries: [] });
    await assert.rejects(store.load(), /corrupt/);
    // 版本 3 多出的单聊派工回执不再读写；下次写入回到版本 2
    await fs.writeJson(file, { version: 3, entries, standaloneLeases: [], dispatchReceipts: [{ key: 'k' }] });
    assert.deepEqual(await store.loadState(), { entries, standaloneLeases: [] });
    await store.save(entries);
    assert.deepEqual(await fs.readJson(file), { version: 2, entries, standaloneLeases: [] });
    await fs.writeJson(file, { version: 2, entries: [] });
    await assert.rejects(store.loadState(), /lease journal/);
});

test('journal refuses relative path', () => {
    assert.throws(() => createTopicMessageAdmissionStore('journal.json'), /absolute/);
});

test('v2 atomically preserves frozen messages and standalone leases; v1 migrates on write', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-v2-'));
    t.after(() => fs.remove(root));
    const file = path.join(root, 'journal.json');
    const store = createTopicMessageAdmissionStore(file);
    const entries = [{ entryId: 'one', message: { content: 'original' } }];
    await fs.outputJson(file, { version: 1, entries });
    assert.deepEqual(await store.loadState(), { entries, standaloneLeases: [] });
    const leases = [{
        scope: { itemType: 'group', itemId: 'g', topicId: 't' },
        token: 'exact-lease',
    }];
    const expected = structuredClone({ entries, standaloneLeases: leases });
    const saving = store.save(entries, leases);
    entries[0].message.content = 'mutated';
    leases[0].token = 'mutated';
    await saving;
    assert.deepEqual(await store.loadState(), expected);
    assert.equal((await fs.readJson(file)).version, 2);
    await assert.rejects(store.save([], [...expected.standaloneLeases, ...expected.standaloneLeases]),
        /duplicate/);
    await assert.rejects(store.save([], [{ scope: { itemId: '../bad', topicId: 't' }, token: 'x' }]),
        /identifier/);
    assert.deepEqual(await store.loadState(), expected);
    assert.deepEqual(await fs.readdir(root), ['journal.json']);
});

test('journal replacement waits out another program briefly holding the file', async t => {
    const fsp = require('node:fs/promises');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-journal-busy-'));
    t.after(() => fs.remove(root));
    const store = createTopicMessageAdmissionStore(path.join(root, 'journal.json'));
    await store.save([]);
    const rename = fsp.rename;
    let failures = ['EPERM', 'EBUSY'], permanent = false;
    t.mock.method(fsp, 'rename', async (...args) => {
        const code = permanent ? 'ENOSPC' : failures.shift();
        if (code) throw Object.assign(new Error(code), { code });
        return rename(...args);
    });
    const entry = { entryId: 'one' };
    await store.save([entry]);
    assert.deepEqual((await store.loadState()).entries, [entry]);
    permanent = true;
    await assert.rejects(store.save([]), { code: 'ENOSPC' });
    assert.deepEqual((await store.loadState()).entries, [entry]);
    assert.deepEqual(await fs.readdir(root), ['journal.json']);
});
