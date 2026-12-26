'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTopicClassificationBatch } = require('../modules/services/topicClassificationBatch');

const answer = choice => ({ answers: { topic_classification: { choice } } });
async function fixture(t, decide, configured = true) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-jev-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const scope = { itemType: 'agent', itemId: 'a' };
    const historyQueue = new HistoryMutationQueue({ userDataDir: root });
    const history = historyQueue.getHistoryPath('a', 't');
    await fs.mkdir(path.dirname(history), { recursive: true });
    await fs.writeFile(history, JSON.stringify([{ role: 'user', content: '楼层正文' }]));
    const config = { topics: [{ id: 't', name: '保密标题' }], topicCategories: [{ id: 'private-id', name: '工程', color: '#123456' }] };
    const statePath = path.join(root, 'job.json');
    const createJob = (provider = decide) => createTopicClassificationBatch({ statePath, historyQueue,
        loadOwnerConfig: async () => config,
        mutateOwner: async (_scope, change) => Object.assign(config, await change(config)),
        jev: { getStatus: async () => ({ configured }), decide: provider } });
    const job = createJob();
    const request = { ...scope, topicIds: ['t'] };
    async function start() {
        const preview = await job.preview(request);
        await job.start({ ...request, token: preview.token, mode: 'fill' });
    }
    return { request, job, start, config, history, statePath, createJob };
}
async function finished(job) {
    for (let i = 0; i < 150; i++) {
        const status = await job.status();
        if (status?.state === 'finished') return status;
        await wait(10);
    }
    assert.fail('classification did not settle');
}

test('preview is read-only, fill uses the real outline and none is a successful distinct outcome', async t => {
    let calls = 0;
    const f = await fixture(t, async (state, questions) => {
        calls++;
        const wire = JSON.stringify({ state, questions });
        assert.match(wire, /楼层正文/);
        assert.doesNotMatch(wire, /保密标题|private-id|123456|topicId/);
        return answer('none_of_the_above');
    });
    const preview = await f.job.preview(f.request);
    assert.equal(preview.counts.needsOutline, 1);
    assert.deepEqual(preview.options, ['工程']);
    await assert.rejects(fs.stat(path.join(path.dirname(f.history), 'outline.json')), { code: 'ENOENT' });
    await assert.rejects(f.job.start({ ...f.request, mode: 'ready', token: preview.token }), /没有符合/);
    await f.start();
    const settled = await finished(f.job);
    assert.equal(settled.counts.done, 1);
    assert.equal(settled.counts.classified, 0);
    assert.equal(settled.counts.unmatched, 1);
    assert.equal(f.config.topics[0].categoryId, null);
    assert.ok(f.config.topics[0].categoryJobId);
    assert.equal((await f.job.preview(f.request)).previouslyUnmatched, 1);
    assert.equal(calls, 1);
});

test('a late answer cannot overwrite manual changes and stale history cannot start', async t => {
    let f;
    f = await fixture(t, async () => {
        Object.assign(f.config.topics[0], { categoryRevision: 'human-change' });
        return answer('category_1');
    });
    const preview = await f.job.preview(f.request);
    await fs.appendFile(f.history, ' ');
    await assert.rejects(f.job.start({ ...f.request, mode: 'fill', token: preview.token }), /重新預覽|重新预览/);
    await f.start();
    assert.equal((await finished(f.job)).counts.failed, 1);
    assert.equal(f.config.topics[0].categoryRevision, 'human-change');
    assert.equal(f.config.topics[0].categoryJobId, undefined);
});

test('disabled classification and canceled in-flight classification never persist a result', async t => {
    const f = await fixture(t, () => assert.fail('disabled provider was called'), false);
    await assert.rejects(f.job.preview(f.request), /JEV 未启用/);
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    let aborted;
    const stopped = new Promise(resolve => { aborted = resolve; });
    const enabled = await fixture(t, async (_state, _questions, { signal }) => {
        entered();
        return new Promise(resolve => signal.addEventListener('abort', () => { aborted(); resolve(answer('category_1')); }, { once: true }));
    });
    await enabled.start();
    await started;
    const { id } = await enabled.job.status();
    assert.equal((await enabled.job.control({ id, action: 'cancel' })).state, 'canceled');
    await stopped;
    assert.equal(enabled.config.topics[0].categoryId, undefined);
});

test('renaming a candidate during JEV rejects the late answer; a fresh unclassified run can succeed', async t => {
    let f, calls = 0;
    f = await fixture(t, async () => {
        if (++calls === 1) f.config.topicCategories[0].name = '新分类';
        return answer('category_1');
    });
    await f.start();
    assert.equal((await finished(f.job)).counts.failed, 1);
    assert.equal(f.config.topics[0].categoryId, undefined);
    assert.deepEqual((await f.job.preview(f.request)).options, ['新分类']);
    await f.start();
    assert.equal((await finished(f.job)).counts.done, 1);
    assert.equal(f.config.topics[0].categoryId, 'private-id');
    assert.equal((await f.job.preview(f.request)).counts.classified, 1);
});

test('restart pauses a running journal and does not resend an already committed classification', async t => {
    const f = await fixture(t, async () => answer('category_1'));
    await f.start();
    const { id } = await finished(f.job);
    const checkpoint = JSON.parse(await fs.readFile(f.statePath, 'utf8'));
    // Crash window: owner commit survived, but the queue had not checkpointed the item.
    checkpoint.job.state = 'running';
    checkpoint.job.items[0].state = 'pending';
    await fs.writeFile(f.statePath, JSON.stringify(checkpoint));
    const restarted = f.createJob(() => assert.fail('must not repeat a committed JEV request'));
    assert.equal((await restarted.status()).state, 'paused');
    await restarted.control({ id, action: 'resume' });
    assert.equal((await finished(restarted)).counts.done, 1);
    assert.equal(f.config.topics[0].categoryJobId, id);
});

test('classification bounds in-flight requests and validates the persisted task limit', async t => {
    let active = 0, peak = 0;
    const f = await fixture(t, async () => {
        peak = Math.max(peak, ++active);
        await wait(25);
        active--;
        return answer('category_1');
    });
    const ids = ['t', 't2', 't3', 't4', 't5'];
    for (const id of ids.slice(1)) {
        f.config.topics.push({ id });
        const dir = path.join(path.dirname(path.dirname(f.history)), id);
        await fs.mkdir(dir);
        await fs.copyFile(f.history, path.join(dir, 'history.json'));
    }
    // Provider pressure is independent from serialized owner commits in production.
    f.config.topicCategories[0].name = '测试并发';
    const request = { ...f.request, topicIds: ids };
    const { token } = await f.job.preview(request);
    await assert.rejects(f.job.start({ ...request, token, mode: 'fill', concurrency: 251 }), /1–250/);
    const started = await f.job.start({ ...request, token, mode: 'fill', concurrency: 2 });
    assert.equal(started.concurrency, 2);
    assert.equal((await finished(f.job)).counts.done, 5);
    assert.equal(peak, 2);
});

test('acknowledging a finished classification removes only its job record and survives restart', async t => {
    const f = await fixture(t, async () => answer('category_1'));
    await f.start();
    const { id } = await finished(f.job);
    assert.equal(f.config.topics[0].categoryId, 'private-id');
    const outlinePath = path.join(path.dirname(f.history), 'outline.json');
    const outline = await fs.readFile(outlinePath);
    const config = structuredClone(f.config);
    await assert.rejects(f.job.control({ id: 'stale-job', action: 'acknowledge' }), /已变更/);
    assert.equal((await f.job.status()).id, id);
    assert.equal(await f.job.control({ id, action: 'acknowledge' }), null);
    assert.equal(await f.job.status(), null);
    await assert.rejects(fs.stat(f.statePath), { code: 'ENOENT' });
    assert.equal(await f.createJob().status(), null);
    assert.deepEqual(f.config, config);
    assert.deepEqual(await fs.readFile(outlinePath), outline);
});

test('mixed decisions split classified and unmatched counts and backfill legacy journals without matched flags', async t => {
    let call = 0;
    const choices = ['category_1', 'none_of_the_above', 'none_of_the_above'];
    const f = await fixture(t, async () => answer(choices[call++]));
    for (const id of ['t2', 't3']) {
        f.config.topics.push({ id });
        const dir = path.join(path.dirname(path.dirname(f.history)), id);
        await fs.mkdir(dir);
        await fs.copyFile(f.history, path.join(dir, 'history.json'));
    }
    const request = { ...f.request, topicIds: ['t', 't2', 't3'] };
    const { token, previouslyUnmatched } = await f.job.preview(request);
    assert.equal(previouslyUnmatched, 0);
    await f.job.start({ ...request, token, mode: 'fill', concurrency: 1 });
    const result = await finished(f.job);
    assert.deepEqual(result.counts, { pending: 0, done: 3, skipped: 0, failed: 0, classified: 1, unmatched: 2 });

    // Simulate legacy classification-batch.json written before item.matched existed.
    const raw = JSON.parse(await fs.readFile(f.statePath, 'utf8'));
    for (const item of raw.job.items) delete item.matched;
    await fs.writeFile(f.statePath, JSON.stringify(raw));
    const reloaded = await f.createJob().status();
    assert.deepEqual(reloaded.counts, { pending: 0, done: 3, skipped: 0, failed: 0, classified: 1, unmatched: 2 });
});
