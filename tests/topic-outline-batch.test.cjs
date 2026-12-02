'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { inspect } = require('../modules/services/topicOutline');
const { createTopicOutlineBatch } = require('../modules/services/topicOutlineBatch');

async function until(batch, predicate) {
    for (let i = 0; i < 400; i++) {
        const status = await batch.status();
        if (predicate(status)) return status;
        await delay(5);
    }
    throw new Error('Batch timeout');
}

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-outline-batch-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const statePath = path.join(root, 'state.json');
    const historyQueue = new HistoryMutationQueue({ userDataDir: root });
    const scope = { itemType: 'agent', itemId: 'agent1' };
    const history = topicId => historyQueue.getHistoryPath(scope.itemId, topicId);
    const write = async (topicId, text = JSON.stringify([{ role: 'user', content: 'Hello' }])) => {
        await fs.mkdir(path.dirname(history(topicId)), { recursive: true });
        await fs.writeFile(history(topicId), text);
    };
    const make = (validateTopic = async () => {}) => createTopicOutlineBatch({ statePath, historyQueue, validateTopic });
    return { history, write, make, statePath, scope };
}

test('batch generates missing only and retry touches only failures', async t => {
    const { history, write, make, scope } = await fixture(t);
    await write('ok'); await write('bad', 'broken');
    const batch = make();
    const { id } = await batch.start({ ...scope, topicIds: ['ok', 'ok', 'bad', 'gone'] });
    const first = await until(batch, job => job.state === 'finished');
    assert.deepEqual(first.counts, { pending: 0, done: 1, skipped: 1, failed: 1 });
    assert.equal((await inspect(history('ok'))).status, 'ready');
    await fs.rm(history('ok'));
    await write('bad');
    await batch.control({ id, action: 'retry' });
    const final = await until(batch, job => job.state === 'finished');
    assert.deepEqual(final.counts, { pending: 0, done: 2, skipped: 1, failed: 0 });
    assert.equal((await inspect(history('bad'))).status, 'ready');
    await assert.rejects(fs.stat(path.dirname(history('gone'))), { code: 'ENOENT' });
});

test('cancel prevents the next item; restart offers resume without automatic writes', async t => {
    const { history, write, make, statePath, scope } = await fixture(t);
    await write('one'); await write('two');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const batch = make(() => gate);
    const { id } = await batch.start({ ...scope, topicIds: ['one', 'two'] });
    try {
        await assert.rejects(batch.control({ id, action: 'acknowledge' }), /只能确认已完成/);
        await batch.control({ id, action: 'cancel' });
    } finally { release(); }
    const canceled = await until(batch, job => job.state === 'canceled' && job.counts.done === 1);
    assert.equal(canceled.counts.skipped, 1);
    assert.equal((await inspect(history('two'))).status, 'missing');
    // Separate journal models a crash after persisting a pending item.
    await fs.writeFile(statePath + '.restart', JSON.stringify({ version: 1, job: {
        id: 'interrupted', state: 'running', scope, items: [{ topicId: 'two', state: 'pending' }],
    } }));
    const queue = new HistoryMutationQueue({ userDataDir: path.dirname(statePath) });
    const reopened = createTopicOutlineBatch({ statePath: statePath + '.restart', historyQueue: queue, validateTopic: async () => {} });
    assert.equal((await reopened.status()).state, 'paused');
    await assert.rejects(reopened.control({ id: 'interrupted', action: 'acknowledge' }), /只能确认已完成/);
    assert.equal((await inspect(history('two'))).status, 'missing');
    await reopened.control({ id: 'interrupted', action: 'resume' });
    assert.equal((await until(reopened, job => job.state === 'finished')).counts.done, 1);
});


test('classification-style cancellation releases activity only after workers drain', async t => {
    const { statePath, scope } = await fixture(t);
    let release, enter, settled;
    const gate = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { enter = resolve; });
    const stopped = new Promise(resolve => { settled = resolve; });
    const events = [];
    const committed = [];
    const batch = createTopicOutlineBatch({ statePath, checkpointEvery: 1,
        onActivityChange: (target, active) => { events.push([target, active]); if (!active) settled(); },
        execute: async ({ topicId }, _item, _job, signal) => {
            if (topicId === 'in-flight') { enter(); await gate; }
            signal.throwIfAborted();
            committed.push(topicId);
            return 'done';
        }
    });
    const { id } = await batch.start({ ...scope, topicIds: ['saved', 'in-flight', 'never-started'] });
    try {
        await entered;
        const canceled = await batch.control({ id, action: 'cancel' });
        assert.equal(canceled.state, 'canceled');
        assert.deepEqual(canceled.counts, { pending: 0, done: 1, skipped: 2, failed: 0 });
        assert.deepEqual(events, [[{ ...scope, id }, true]]);
    } finally { release(); }
    await stopped;
    assert.deepEqual(committed, ['saved']);
    assert.deepEqual(events, [[{ ...scope, id }, true], [{ ...scope, id }, false]]);
});
