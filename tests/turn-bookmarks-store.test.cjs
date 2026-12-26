const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTurnBookmarks } = require('../modules/services/turnBookmarks');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'bookmarks-'));
    const queue = new HistoryMutationQueue({ userDataDir: root });
    t.after(async () => {
        await queue.dispose();
        await fs.rm(root, { recursive: true, force: true });
    });
    const scope = { itemId: 'owner', itemType: 'agent', topicId: 'one' };
    const dir = path.dirname(queue.getHistoryPath(scope.itemId, scope.topicId));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'history.json'), '[]');
    return { queue, store: createTurnBookmarks(queue), scope, dir, file: path.join(dir, 'bookmarks.json') };
}

test('lazy file, concurrent marks, isolated reads and last removal', async t => {
    const { store, scope, dir, file } = await fixture(t);
    assert.deepEqual(await store.read(scope), {});
    await store.set(scope, 'a', null);
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    await Promise.all([store.set(scope, 'a', '#ff647c'), store.set(scope, 'b', '#ffd34d')]);
    assert.deepEqual(await store.read(scope), { a: '#ff647c', b: '#ffd34d' });
    assert.deepEqual(await store.read({ ...scope, topicId: 'two' }), {});
    await store.set(scope, 'a', null);
    await store.set(scope, 'b', null);
    assert.deepEqual(await fs.readdir(dir), ['history.json']);
    assert.equal(await fs.readFile(path.join(dir, 'history.json'), 'utf8'), '[]');
});

test('group bookmarks preserve unknown fields and reject corrupt or newer files', async t => {
    const { store, scope, file } = await fixture(t);
    scope.itemType = 'group';
    await fs.writeFile(file, JSON.stringify({ version: 1, marks: { a: { color: '#ff647c', note: 'keep' } } }));
    await store.set(scope, 'a', '#ffd34d');
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).marks.a, { color: '#ffd34d', note: 'keep' });
    for (const content of ['{', '{"version":2,"marks":{}}']) {
        await fs.writeFile(file, content);
        await assert.rejects(store.set(scope, 'a', null));
        assert.equal(await fs.readFile(file, 'utf8'), content);
    }
});

test('late writes cannot recreate deleted topics or escape their scope', async t => {
    const { store, scope, dir, queue } = await fixture(t);
    await assert.rejects(store.set({ ...scope, topicId: '..' }, 'a', '#ffd34d'));
    await assert.rejects(store.set(scope, 'a', 'invalid'));
    const deletion = queue.run(scope, () => fs.rm(dir, { recursive: true }));
    await assert.rejects(store.set(scope, 'a', '#ffd34d'), { code: 'ENOENT' });
    await deletion;
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
});