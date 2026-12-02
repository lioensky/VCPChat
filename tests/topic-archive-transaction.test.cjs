'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTopicArchiveTransaction } = require('../modules/services/topicArchiveTransaction');
const { topicPaths } = require('../modules/services/topicArchiveLocation');

const scope = { itemType: 'agent', itemId: 'a', topicId: 'b' };
async function fixture(t) {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-archive-transaction-'));
    t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
    const dirs = topicPaths(userDataDir, scope);
    const ownerDir = path.join(userDataDir, 'a');
    const journal = path.join(ownerDir, 'topic-archive-intents', 'b.json');
    const configPath = path.join(ownerDir, 'test-config.json');
    const topic = { id: 'b', createdAt: 12, categoryId: 'c', marker: { note: 'keep', deleteProtected: true } };
    const config = () => fs.readFile(configPath, 'utf8').then(JSON.parse);
    const save = value => fs.writeFile(configPath, JSON.stringify(value));
    await fs.mkdir(dirs.active, { recursive: true });
    await fs.writeFile(path.join(dirs.active, 'history.json'), '[{"role":"assistant","id":"m"}]');
    await fs.writeFile(path.join(dirs.active, 'outline.json'), '{"version":1}');
    await save({ topics: [{ id: 'a' }, topic, { id: 'c' }] });
    const service = ({ commitHook, gate = (scope, operation) => operation() } = {}) => createTopicArchiveTransaction({
        userDataDir, now: () => 42,
        withOwnerConfig: async (_scope, operation) => operation(await config(), async patch => {
            await commitHook?.('before');
            await save({ ...await config(), ...patch });
            await commitHook?.('after');
        }),
        runHistoryOwner: (_id, operation) => operation(),
        withArchiveGate: gate,
    });
    return { service, dirs, journal, config, save, topic };
}

const absent = file => assert.rejects(fs.stat(file), { code: 'ENOENT' });

test('archive and restore move the full directory; metadata, ID and surviving manual anchors persist', async t => {
    const f = await fixture(t);
    const tx = f.service();
    assert.deepEqual(await tx.move(scope, 'archive'), { topicId: 'b', location: 'archive' });
    let config = await f.config();
    assert.deepEqual(config.topics.map(row => row.id), ['a', 'c']);
    assert.equal(config.archivedTopics[0].archivedAt, 42);
    assert.deepEqual(config.archivedTopics[0].marker, f.topic.marker);
    await absent(f.dirs.active);
    assert.equal(await fs.readFile(path.join(f.dirs.archive, 'outline.json'), 'utf8'), '{"version":1}');
    config.topics = [{ id: 'late' }, config.topics[1]];
    await f.save(config);
    await tx.move(scope, 'restore');
    config = await f.config();
    assert.deepEqual(config.topics.map(row => row.id), ['late', 'b', 'c']);
    assert.deepEqual(config.archivedTopics, []);
    assert.deepEqual({ ...config.topics[1], archiveTransitionId: undefined }, { ...f.topic, archiveTransitionId: undefined });
    assert.equal(await fs.readFile(path.join(f.dirs.active, 'history.json'), 'utf8'), '[{"role":"assistant","id":"m"}]');
    await absent(f.journal);
    await absent(f.dirs.archive);
});

for (const phase of ['before', 'after']) {
    test(`restart recovers a move interrupted ${phase} config commit using its journal`, async t => {
        const f = await fixture(t);
        const failed = f.service({ commitHook: step => { if (step === phase) throw new Error('simulated interruption'); } });
        await assert.rejects(failed.move(scope, 'archive'), /simulated interruption/);
        await absent(f.dirs.active);
        assert.ok(await fs.stat(f.journal));
        const restarted = f.service();
        await assert.rejects(restarted.move(scope, 'archive'), { code: 'TOPIC_ARCHIVE_PENDING' });
        assert.equal((await restarted.recover(scope)).location, 'archive');
        assert.equal((await f.config()).archivedTopics[0].id, 'b');
        assert.equal(await restarted.recover(scope), null);
        await absent(f.journal);
    });
}

test('lost sync exclusion fails before journal or directory changes; conflict never overwrites either side', async t => {
    const f = await fixture(t);
    const unsafe = f.service({ gate: () => { throw new Error('legacy coordinator still active'); } });
    await assert.rejects(unsafe.move(scope, 'archive'), /legacy coordinator/);
    await absent(f.journal);
    await absent(f.dirs.archive);
    await fs.mkdir(f.dirs.archive, { recursive: true });
    await fs.writeFile(path.join(f.dirs.archive, 'history.json'), '["other"]');
    await assert.rejects(f.service().move(scope, 'archive'), { code: 'TOPIC_LOCATION_CONFLICT' });
    assert.equal(await fs.readFile(path.join(f.dirs.archive, 'history.json'), 'utf8'), '["other"]');
    assert.ok(await fs.stat(f.dirs.active));
});

test('moving the last ordinary topic records intentional emptiness until explicit restore', async t => {
    const f = await fixture(t);
    await f.save({ topics: [f.topic] });
    const tx = f.service();
    await tx.move(scope, 'archive');
    assert.deepEqual((await f.config()).topics, []);
    assert.equal((await f.config()).topicLibraryIntentionalEmpty, true);
    await tx.move(scope, 'restore');
    assert.equal((await f.config()).topics[0].id, scope.topicId);
    assert.equal((await f.config()).topicLibraryIntentionalEmpty, false);
});

for (const phase of ['before', 'after']) {
    test(`permanent deletion resumes ${phase} config commit and never recreates history`, async t => {
        const f = await fixture(t);
        const tx = f.service();
        await assert.rejects(tx.move(scope, 'purge'), { code: 'TOPIC_LOCATION_CONFLICT' });
        await tx.move(scope, 'archive');
        await assert.rejects(tx.move(scope, 'purge'), { code: 'TOPIC_DELETE_PROTECTED' });
        await absent(f.journal);
        const config = await f.config();
        config.archivedTopics[0].marker.deleteProtected = false;
        await f.save(config);
        const broken = f.service({ commitHook: step => { if (step === phase) throw new Error('purge interrupted'); } });
        await assert.rejects(broken.move(scope, 'purge'), /purge interrupted/);
        await absent(f.dirs.archive);
        assert.equal((await tx.recover(scope)).location, 'deleted');
        assert.deepEqual((await f.config()).archivedTopics, []);
        await absent(f.journal);
        const userDataDir = path.dirname(path.dirname(path.dirname(f.dirs.active)));
        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
        const queue = new HistoryMutationQueue({ userDataDir });
        await assert.rejects(queue.replace(scope, []), { code: 'HISTORY_DELETED' });
        await absent(f.dirs.active);
    });
}
