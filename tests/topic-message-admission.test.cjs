'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TopicMessageAdmission } = require('../modules/services/topicMessageAdmission');

const scope = { itemType: 'agent', itemId: 'agent_a', topicId: 'topic_a' };
const other = { ...scope, topicId: 'topic_b' };
const msg = (id, role = 'assistant') => ({ id, role, name: role, content: id });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(options = {}) {
    let disk = options.saved || [];
    const history = [];
    const advances = [];
    const service = new TopicMessageAdmission({
        store: {
            load: async () => structuredClone(disk),
            save: async next => { disk = structuredClone(next); },
        },
        validate: async () => {},
        commit: async (target, message) => {
            if (!history.some(item => item.message.id === message.id)) {
                history.push({ target, message });
            }
        },
        advance: async request => { advances.push(request); },
        logger: { warn() {}, error() {} },
        ...options,
    });
    await service.initialize();
    return { service, history, advances, disk: () => disk };
}

test('busy topic holds messages; withdrawal wins before release', async () => {
    const { service, history } = await fixture();
    assert.equal((await service.acquire(scope, 'round-1')).success, true);
    const submitted = await service.submit({ scope, message: msg('a') });
    assert.equal(history.length, 0);
    assert.equal((await service.withdraw(scope, submitted.entryId)).success, true);
    await service.release(scope, 'round-1');
    await tick();
    assert.equal(history.length, 0);
    assert.deepEqual(service.snapshot(), []);
});

test('topic isolation and stale/unsaved terminal guards', async () => {
    const { service, history } = await fixture();
    await service.acquire(scope, 'round-1');
    await service.submit({ scope, message: msg('a') });
    await service.submit({ scope: other, message: msg('b') });
    await tick();
    assert.deepEqual(history.map(item => item.message.id), ['b']);
    assert.equal((await service.release(scope, 'old')).code, 'STALE_LEASE');
    assert.equal((await service.release(scope, 'round-1', { saved: false })).code, 'UNSAVED_TERMINAL');
    await tick();
    assert.equal(history.length, 1);
    await service.release(scope, 'round-1');
    await tick();
    assert.deepEqual(history.map(item => item.message.id), ['b', 'a']);
});

test('human message starts one round and keeps later messages pending', async () => {
    const { service, history, advances } = await fixture();
    await service.acquire(scope, 'round-1');
    await service.submit({ scope, message: msg('a'), triggerPolicy: 'reply' });
    await service.submit({ scope, message: msg('human', 'user'), triggerPolicy: 'reply' });
    await service.submit({ scope, message: msg('later') });
    await service.release(scope, 'round-1');
    await tick();
    assert.deepEqual(history.map(item => item.message.id), ['a', 'human']);
    assert.equal(advances.length, 1);
    assert.equal(advances[0].automatic, false);
    assert.deepEqual(service.snapshot(scope).filter(entry => !entry.committed).map(entry => entry.message.id), ['later']);
    assert.deepEqual(service.snapshot(scope).filter(entry => entry.committed).map(entry => entry.message.id), ['a', 'human']);
    assert.equal((await service.resume(scope)).code, 'TOPIC_BUSY');
    const committed = service.snapshot(scope).find(entry => entry.message.id === 'human');
    assert.equal((await service.withdraw(scope, committed.entryId)).code, 'ALREADY_COMMITTED');
    await service.release(scope, advances[0].token);
    await tick();
    assert.deepEqual(history.map(item => item.message.id), ['a', 'human', 'later']);
});

test('consecutive assistant triggers coalesce; advance may call admission without deadlock', async () => {
    let service;
    const calls = [];
    ({ service } = await fixture({
        advance: async request => {
            calls.push(request);
            await service.submit({ scope: other, message: msg('callback') });
        },
    }));
    await service.acquire(scope, 'round-1');
    await service.submit({ scope, message: msg('a'), triggerPolicy: 'reply' });
    await service.submit({ scope, message: msg('b'), triggerPolicy: 'reply' });
    await service.release(scope, 'round-1');
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].messageId, 'b');
});

test('restart pauses pending messages until explicit resume', async () => {
    const { service: first, disk } = await fixture();
    await first.acquire(scope, 'round-1');
    await first.submit({ scope, message: msg('a'), triggerPolicy: 'reply' });
    const { service, history, advances } = await fixture({ saved: disk() });
    await tick();
    assert.equal(service.snapshot(scope)[0].state, 'recovered');
    assert.equal(history.length, 0);
    assert.equal(advances.length, 0);
    await service.resume(scope);
    await tick();
    assert.equal(history.length, 1);
    assert.equal(advances.length, 1);
});

test('uncertain commit stays visible and requires idempotent retry rather than withdrawal', async () => {
    const { service } = await fixture({ commit: async () => { throw new Error('disk full'); } });
    const entry = await service.submit({ scope, message: msg('a') });
    await tick();
    assert.equal(service.snapshot()[0].state, 'failed');
    assert.equal(service.snapshot()[0].error, 'disk full');
    assert.equal((await service.withdraw(scope, entry.entryId)).code, 'ALREADY_COMMITTED');
});

test('wrong topic cannot withdraw an entry; duplicate pending request is idempotent', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'round-1');
    const a = await service.submit({ scope, message: msg('a'), requestId: 'req' });
    const b = await service.submit({ scope, message: msg('b'), requestId: 'req' });
    assert.equal(a.entryId, b.entryId);
    assert.equal((await service.withdraw(other, a.entryId)).code, 'NOT_PENDING');
    assert.equal(service.snapshot().length, 1);
});

test('automatic consecutive rounds stop at local budget', async () => {
    const { service, advances, history } = await fixture({ maxAutoRounds: 1 });
    await service.submit({ scope, message: msg('a'), triggerPolicy: 'reply' });
    await tick();
    assert.equal(advances.length, 1);
    await service.submit({ scope, message: msg('b'), triggerPolicy: 'reply' });
    await service.release(scope, advances[0].token);
    await tick();
    assert.equal(history.length, 2);
    assert.equal(advances.length, 1);
});

test('interrupted committed batch is discarded on restart without replay', async () => {
    const first = await fixture();
    await first.service.submit({ scope, message: msg('persisted'), triggerPolicy: 'reply' });
    await tick();
    const recovered = await fixture({ saved: first.disk() });
    assert.deepEqual(recovered.service.snapshot(scope), []);
    assert.equal(recovered.history.length, 0);
    assert.equal(recovered.advances.length, 0);
    assert.equal((await recovered.service.acquire(scope, 'retry')).success, true);
});

test('没发出去的一轮保留：说明原因，继续时重新推进且不重复入场，也可以放弃', async () => {
    for (const giveUp of [false, true]) {
        const advances = [];
        const { service, history, disk } = await fixture({
            advance: async request => { advances.push(request); if (advances.length === 1) throw new Error('renderer unavailable'); },
        });
        await service.acquire(scope, 'round-1');
        await service.submit({ scope, message: msg('a'), triggerPolicy: 'reply' });
        await service.submit({ scope, message: msg('b', 'user'), triggerPolicy: 'reply' });
        await service.release(scope, 'round-1');
        await tick();
        assert.deepEqual(service.snapshot().map(entry => [entry.message.id, entry.state, entry.error]),
            [['a', 'failed', 'renderer unavailable'], ['b', 'failed', 'renderer unavailable']]);
        assert.equal(service.leases.size, 0);
        assert.equal(advances.length, 1, '不自动重放');
        if (giveUp) {
            for (const { entryId } of service.snapshot()) assert.equal((await service.withdraw(scope, entryId)).success, true);
            assert.equal((await service.acquire(scope, 'retry')).success, true);
        } else {
            const restarted = await fixture({ saved: disk() });
            assert.deepEqual(restarted.service.snapshot().map(entry => entry.state), ['recovered', 'recovered'], '重启后仍可继续');
            await service.resume(scope);
            await tick();
            assert.deepEqual(advances.map(request => request.messageId), ['b', 'b']);
        }
        assert.deepEqual(history.map(item => item.message.id), ['a', 'b']);
    }
});

test('explicit failure ends the round; stale failure cannot revoke a new round', async () => {
    const { service, advances } = await fixture();
    await service.submit({ scope, message: msg('a'), triggerPolicy: 'reply' });
    await tick();
    const oldToken = advances[0].token;
    assert.equal((await service.fail(scope, oldToken, 'startup failed')).cleared, true);
    assert.deepEqual(service.snapshot(), []);
    await service.submit({ scope, message: msg('later'), triggerPolicy: 'reply' });
    await tick();
    const newToken = advances[1].token;
    assert.notEqual(newToken, oldToken);
    assert.equal((await service.fail(scope, oldToken, 'late failure')).code, 'STALE_LEASE');
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    await service.release(scope, newToken);
    assert.deepEqual(service.snapshot(), []);
});

test('active self-post cannot self-wake without a source footer; visitor can advance', async () => {
    const { service, advances, history } = await fixture();
    await service.acquire(scope, 'own-round');
    await service.submit({
        scope, message: { ...msg('self'), agentId: scope.itemId }, triggerPolicy: 'reply',
    });
    assert.equal(service.snapshot()[0].triggerPolicy, 'none');
    await service.release(scope, 'own-round');
    await tick();
    assert.equal(history.length, 1);
    assert.equal(advances.length, 0);
    await service.acquire(scope, 'next-round');
    await service.submit({
        scope, message: { ...msg('visitor'), agentId: 'another-agent' }, triggerPolicy: 'reply',
    });
    await service.release(scope, 'next-round');
    await tick();
    assert.equal(advances.length, 1);
});
test('waiting speaker yields to pending commits without holding the serial lock', async () => {
    const { service, history } = await fixture();
    await service.acquire(scope, 'first');
    await service.submit({ scope, message: msg('pending') });
    const next = service.acquireWhenIdle(scope, 'next');
    await tick();
    assert.equal(service.waiters.size, 1);
    await service.release(scope, 'first');
    assert.equal((await next).success, true);
    assert.deepEqual(history.map(item => item.message.id), ['pending']);
    assert.equal(service.waiters.size, 0);
    await service.release(scope, 'next');
});

test('waiting speaker cannot overtake a pending human generation', async () => {
    const { service, advances } = await fixture();
    await service.acquire(scope, 'first');
    await service.submit({ scope, message: msg('human', 'user'), triggerPolicy: 'reply' });
    let acquired = false;
    const next = service.acquireWhenIdle(scope, 'next').then(value => { acquired = true; return value; });
    await service.release(scope, 'first');
    await tick();
    assert.equal(advances.length, 1);
    assert.equal(acquired, false);
    await service.release(scope, advances[0].token);
    assert.equal((await next).success, true);
    await service.release(scope, 'next');
});

test('lease wait cancellation removes listener without disturbing current owner', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'first');
    const controller = new AbortController();
    const next = service.acquireWhenIdle(scope, 'next', { signal: controller.signal });
    const rejected = assert.rejects(next, error => error.code === 'ABORT_ERR');
    await tick();
    controller.abort();
    await rejected;
    assert.equal(service.waiters.size, 0);
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    await service.release(scope, 'first');
});

test('lease wait timeout and disposal clean up their waiters', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'first');
    await assert.rejects(service.acquireWhenIdle(scope, 'timeout', { timeoutMs: 10 }),
        error => error.code === 'ADMISSION_TIMEOUT');
    assert.equal(service.waiters.size, 0);
    const waiting = service.acquireWhenIdle(scope, 'disposed');
    const rejected = assert.rejects(waiting, /Admission disposed/);
    await tick();
    await service.dispose();
    await rejected;
    assert.equal(service.waiters.size, 0);
});

test('recovered queue rejects waiting generation rather than silently resuming', async () => {
    const first = await fixture();
    await first.service.acquire(scope, 'first');
    await first.service.submit({ scope, message: msg('pending') });
    const { service, history } = await fixture({ saved: first.disk() });
    await assert.rejects(service.acquireWhenIdle(scope, 'next'),
        error => error.code === 'ADMISSION_PAUSED');
    assert.equal(history.length, 0);
    assert.equal(service.waiters.size, 0);
});
test('atomic transfer wakes an already waiting speaker without exposing an idle topic', async () => {
    const { service, advances } = await fixture();
    await service.submit({ scope, message: msg('visitor'), triggerPolicy: 'reply' });
    await tick();
    const oldToken = advances[0].token;
    const waiting = service.acquireWhenIdle(scope, 'waiting-speaker');
    await tick();
    assert.equal(service.waiters.size, 1);
    assert.equal((await service.transfer(other, oldToken, 'wrong-topic')).code, 'STALE_LEASE');
    assert.equal((await service.transfer(scope, oldToken, 'waiting-speaker')).success, true);
    assert.equal((await waiting).success, true);
    assert.equal(service.snapshot(scope)[0].leaseToken, 'waiting-speaker');
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    assert.equal((await service.release(scope, oldToken)).code, 'STALE_LEASE');
    assert.equal((await service.fail(scope, oldToken, 'late failure')).code, 'STALE_LEASE');
    await service.release(scope, 'waiting-speaker');
    assert.deepEqual(service.snapshot(scope), []);
});

test('failed transfer journal keeps previous lease and batch ownership', async () => {
    let rejectSave = false;
    let disk = [];
    const { service, advances } = await fixture({
        store: {
            load: async () => disk,
            save: async next => {
                if (rejectSave) throw new Error('transfer disk failure');
                disk = structuredClone(next);
            },
        },
    });
    await service.submit({ scope, message: msg('visitor'), triggerPolicy: 'reply' });
    await tick();
    const token = advances[0].token;
    rejectSave = true;
    await assert.rejects(service.transfer(scope, token, 'next'), /transfer disk failure/);
    assert.equal(service.snapshot(scope)[0].leaseToken, token);
    assert.equal(disk[0].leaseToken, token);
    assert.equal((await service.acquire(scope, 'next')).code, 'TOPIC_BUSY');
    rejectSave = false;
    await service.release(scope, token);
});
test('handoff candidates are scoped, opt-in and removed on cancellation', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'current');
    const plainController = new AbortController();
    const groupController = new AbortController();
    const plain = service.acquireWhenIdle(scope, 'ordinary', { signal: plainController.signal });
    const member = service.acquireWhenIdle(scope, 'member', {
        signal: groupController.signal, handoffOwner: 'group-run-1',
    });
    const plainRejected = assert.rejects(plain, error => error.code === 'ABORT_ERR');
    const memberRejected = assert.rejects(member, error => error.code === 'ABORT_ERR');
    await tick();
    assert.deepEqual(service.findWaitingHandoff(scope, 'group-run-1'), { token: 'member' });
    assert.equal(service.findWaitingHandoff(other, 'group-run-1'), null);
    assert.equal(service.findWaitingHandoff(scope, 'different-run'), null);
    groupController.abort();
    await memberRejected;
    assert.equal(service.findWaitingHandoff(scope, 'group-run-1'), null);
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    plainController.abort();
    await plainRejected;
    assert.equal(service.waiters.size, 0);
    await service.release(scope, 'current');
});
test('late advance rejection cannot fail a batch already transferred to its speaker', async () => {
    let rejectAdvance;
    let request;
    const { service } = await fixture({
        advance: value => {
            request = value;
            return new Promise((_resolve, reject) => { rejectAdvance = reject; });
        },
    });
    await service.submit({ scope, message: msg('visitor'), triggerPolicy: 'reply' });
    await tick();
    assert.ok(request);
    await service.transfer(scope, request.token, 'speaker');
    rejectAdvance(new Error('old dispatcher failed late'));
    await tick();
    await service.tail;
    assert.equal(service.snapshot(scope)[0].state, 'advancing');
    assert.equal(service.snapshot(scope)[0].leaseToken, 'speaker');
    assert.equal(service.snapshot(scope)[0].error, null);
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    await service.release(scope, 'speaker');
    assert.deepEqual(service.snapshot(scope), []);
});
test('transferToWaiting selects only the explicitly owned waiting speaker', async () => {
    const { service, advances } = await fixture();
    await service.submit({ scope, message: msg('visitor'), triggerPolicy: 'reply' });
    await tick();
    const token = advances[0].token;
    const waiting = service.acquireWhenIdle(scope, 'member', { handoffOwner: 'run' });
    await tick();
    assert.equal((await service.transferToWaiting(scope, token, 'wrong-run')).code, 'NO_WAITING_SPEAKER');
    assert.deepEqual(await service.transferToWaiting(scope, token, 'run'),
        { success: true, token: 'member' });
    await waiting;
    assert.equal(service.snapshot(scope)[0].leaseToken, 'member');
    await service.release(scope, 'member');
});

test('cancellation during handoff journal restores original durable ownership', async () => {
    let disk = [];
    let cancelOnSave = false;
    const controller = new AbortController();
    const { service, advances } = await fixture({
        store: {
            load: async () => disk,
            save: async next => {
                disk = structuredClone(next);
                if (cancelOnSave) {
                    cancelOnSave = false;
                    controller.abort();
                }
            },
        },
    });
    await service.submit({ scope, message: msg('visitor'), triggerPolicy: 'reply' });
    await tick();
    const token = advances[0].token;
    const waiting = service.acquireWhenIdle(scope, 'departed', {
        signal: controller.signal, handoffOwner: 'run',
    });
    const rejected = assert.rejects(waiting, error => error.code === 'ABORT_ERR');
    await tick();
    cancelOnSave = true;
    assert.equal((await service.transferToWaiting(scope, token, 'run')).code, 'HANDOFF_CANCELLED');
    await rejected;
    assert.equal(service.snapshot(scope)[0].leaseToken, token);
    assert.equal(disk[0].leaseToken, token);
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    assert.equal(service.waiters.size, 0);
    await service.release(scope, token);
});
test('failed handoff restoration stays occupied and restarts paused', async () => {
    let disk = [];
    let phase = 'normal';
    const controller = new AbortController();
    const { service, advances } = await fixture({
        store: {
            load: async () => structuredClone(disk),
            save: async next => {
                if (phase === 'restore-fails') throw new Error('restore journal failed');
                disk = structuredClone(next);
                if (phase === 'cancel') {
                    phase = 'restore-fails';
                    controller.abort();
                }
            },
        },
    });
    await service.submit({ scope, message: msg('visitor'), triggerPolicy: 'reply' });
    await tick();
    const token = advances[0].token;
    const waiting = service.acquireWhenIdle(scope, 'departed', {
        signal: controller.signal, handoffOwner: 'run',
    });
    const rejected = assert.rejects(waiting, error => error.code === 'ABORT_ERR');
    await tick();
    phase = 'cancel';
    await assert.rejects(service.transferToWaiting(scope, token, 'run'), /restore journal failed/);
    await rejected;
    assert.equal(service.snapshot(scope)[0].leaseToken, token);
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    const recovered = await fixture({ saved: disk });
    assert.deepEqual(recovered.service.snapshot(scope), []);
    assert.equal(recovered.advances.length, 0);
    assert.equal((await recovered.service.acquireWhenIdle(scope, 'restart')).success, true);
    phase = 'normal';
    await service.release(scope, token);
});
test('failure keeps the topic queue paused for resume and isolates other ownership', async () => {
    const { service, history, advances, disk } = await fixture();
    await service.acquire(scope, 'failed');
    await service.acquire(other, 'healthy');
    await service.submit({ scope, message: msg('waiting-human', 'user'), triggerPolicy: 'reply' });
    await service.submit({ scope, message: msg('waiting-letter') });
    await service.submit({ scope: other, message: msg('other-letter') });
    const waiting = service.acquireWhenIdle(scope, 'waiting-speaker');
    const rejected = assert.rejects(waiting, error => error.code === 'ADMISSION_FAILED');
    await tick();
    assert.equal((await service.reportUncertain(scope, 'failed', 'terminated')).cleared, true);
    await rejected;
    await tick();
    for (const kept of [service.snapshot(scope), disk().filter(entry => entry.scope.topicId === scope.topicId)]) {
        assert.deepEqual(kept.map(({ message, state, error }) => [message.id, state, error]), [
            ['waiting-human', 'recovered', '上一轮未完成：terminated'],
            ['waiting-letter', 'recovered', '上一轮未完成：terminated'],
        ]);
    }
    assert.equal(history.length, 0);
    assert.equal(advances.length, 0);
    assert.equal((await service.acquire(other, 'intruder')).code, 'TOPIC_BUSY');
    assert.equal(service.snapshot(other).length, 1);
    await service.resume(scope);
    await tick();
    assert.equal(advances[0].messageId, 'waiting-human');
    assert.equal((await service.reportUncertain(scope, 'failed', 'late')).code, 'STALE_LEASE');
    assert.equal((await service.acquire(scope, 'intruder')).code, 'TOPIC_BUSY');
    await service.release(scope, advances[0].token);
    await tick();
    assert.deepEqual(history.map(item => item.message.id), ['waiting-human', 'waiting-letter']);
});

test('late failure cannot alter a transferred batch', async () => {
    const { service, advances } = await fixture();
    await service.submit({ scope, message: msg('human', 'user'), triggerPolicy: 'reply' });
    await tick();
    const token = advances[0].token;
    await service.transfer(scope, token, 'next-owner');
    assert.equal((await service.reportUncertain(scope, token, 'late')).code, 'STALE_LEASE');
    assert.equal(service.snapshot(scope)[0].leaseToken, 'next-owner');
});

for (const state of ['advancing', 'uncertain', 'failed']) {
    test(`startup ends the interrupted ${state} round and keeps queued messages paused`, async () => {
        const entry = { entryId: 'old', scope, message: msg('old'), state,
            committed: true, leaseToken: 'old-token' };
        const queued = { entryId: 'queued', scope, message: msg('queued'), state: 'queued' };
        const untouched = { entryId: 'other', scope: other, message: msg('other'), state: 'queued' };
        const recovered = await fixture({ saved: [entry, queued, untouched] });
        assert.equal(recovered.disk().length, 2);
        const again = await fixture({ saved: recovered.disk() });
        for (const { service } of [recovered, again]) {
            assert.deepEqual(service.snapshot(scope).map(entry => [entry.entryId, entry.state]), [['queued', 'recovered']]);
            assert.equal(service.snapshot(other)[0].state, 'recovered');
        }
        assert.equal(recovered.history.length, 0);
        assert.equal(recovered.advances.length, 0);
        await recovered.service.resume(scope);
        await tick();
        assert.deepEqual(recovered.history.map(item => item.message.id), ['queued']);
    });
}

test('failed cleanup journal still ends runtime ownership, keeps the queue and rejects waiters', async () => {
    let disk = [];
    let rejectSave = false;
    const { service } = await fixture({ store: {
        load: async () => [],
        save: async next => {
            if (rejectSave) throw new Error('disk offline');
            disk = structuredClone(next);
        },
    } });
    await service.acquire(scope, 'failed');
    await service.submit({ scope, message: msg('pending') });
    const waiting = service.acquireWhenIdle(scope, 'waiting');
    const rejected = assert.rejects(waiting, error => error.code === 'ADMISSION_FAILED');
    await tick();
    rejectSave = true;
    await assert.rejects(service.reportUncertain(scope, 'failed', 'terminated'), /disk offline/);
    await rejected;
    assert.deepEqual(service.snapshot(scope).map(entry => entry.state), ['recovered']);
    assert.equal(service.leases.size, 0);
    rejectSave = false;
    await service.resume(scope);
    await tick();
    assert.equal(disk.length, 0);
    assert.equal((await service.acquire(scope, 'retry')).success, true);
});

test('准入日志写不进去时推进停在原地，写成功后自己接着推进', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // 入场要写四次：接收、开始提交、已提交、交出推进；后三次各失败两轮
    for (const at of [2, 3, 4]) {
        let writes = 0, faults = 0;
        const { service, history, advances } = await fixture({ store: { load: async () => [], save: async () => {
            if (++writes >= at && faults < 2) { faults++; throw new Error('日志写入失败'); }
        } } });
        await service.submit({ scope, message: msg('q', 'user'), triggerPolicy: 'reply' });
        await tick();
        assert.equal(advances.length, 0, `第 ${at} 次`);
        assert.equal(service.snapshot(scope).length, 1, '排队保留');
        t.mock.timers.tick(1000);
        await tick();
        t.mock.timers.tick(2000);
        await tick();
        assert.deepEqual(advances.map(request => request.messageId), ['q'], `第 ${at} 次`);
        assert.equal(history.length, 1);
        await service.dispose();
    }
});

test('入场失败又记不进日志：日志恢复后标为失败，可以手动继续', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let broken = false, commits = 0;
    const { service } = await fixture({
        store: { load: async () => [], save: async () => { if (broken) throw new Error('日志写入失败'); } },
        commit: async () => { broken = ++commits === 1; throw new Error('历史写入失败'); },
    });
    await service.submit({ scope, message: msg('q', 'user'), triggerPolicy: 'reply' });
    await tick();
    broken = false;
    t.mock.timers.tick(1000);
    await tick();
    assert.deepEqual(service.snapshot(scope).map(entry => [entry.state, entry.error]), [['failed', '历史写入失败']]);
});

test('工具返回后的交接：占用已交出、推进写不进日志时，排队保留并自动接着推进', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let faults = 0;
    const { service, advances } = await fixture({ store: { load: async () => [], save: async () => {
        if (faults && !--faults) throw new Error('日志写入失败');
    } } });
    await service.acquire(scope, 'round-1');
    faults = 2; // 交出占用写成，写“推进中”失败
    assert.equal((await service.relay(scope, 'round-1', { saved: true })).success, true);
    faults = 1;
    t.mock.timers.tick(1000);
    await tick();
    t.mock.timers.tick(2000);
    await tick();
    assert.deepEqual(advances.map(request => [request.continuation, request.relayFrom]), [[true, 'round-1']]);
});

test('停止恰好碰上推进，或准入日志写失败：没入场的用户消息都记账交还', async () => {
    for (const mode of ['draining', 'journal']) {
        let hold = null, fail = false;
        const f = await fixture({ store: { load: async () => [], save: async () => {
            if (fail) { fail = false; throw new Error('日志写入失败'); }
            await hold;
        } } });
        await f.service.acquire(scope, 'round-1');
        await f.service.submit({ scope, message: msg('q', 'user'), triggerPolicy: 'reply' });
        if (mode === 'draining') {
            await f.service.release(scope, 'round-1');
            let open;
            hold = new Promise(resolve => { open = resolve; });
            await tick(); // 正在写“开始提交”
            const stopping = f.service.cancelPending(scope);
            open();
            await stopping;
        } else {
            fail = true;
            await f.service.cancelPending(scope);
            await f.service.release(scope, 'round-1');
        }
        await tick();
        assert.deepEqual(f.service.returnedMessages().map(entry => [entry.scope, entry.message.id]), [[scope, 'q']], mode);
        assert.deepEqual([f.history, f.service.snapshot(scope)], [[], []], mode);
    }
});

test('停止时别处来的信照常写进历史，只是不再触发回复', async () => {
    for (const idle of [false, true]) {
        const { service, history, advances } = await fixture();
        await service.acquire(scope, 'round-1');
        await service.submit({ scope, message: msg('letter'), triggerPolicy: 'reply' });
        await service.submit({ scope, message: msg('human', 'user'), triggerPolicy: 'reply' });
        if (idle) await service.fail(scope, 'round-1', '生成失败'); // 停着等继续时停止，也不能卡在队里
        await service.cancelPending(scope);
        if (!idle) await service.release(scope, 'round-1');
        await tick();
        assert.deepEqual(history.map(item => item.message.id), ['letter']);
        assert.deepEqual([advances, service.snapshot(scope)], [[], []]);
        assert.deepEqual(service.returnedMessages().map(entry => entry.message.id), ['human']);
        assert.equal((await service.acquire(scope, 'next')).success, true);
    }
});

test('停止碰上工具返回后的交接：排队的用户消息记账交还，来信照常入场', async () => {
    for (const at of [0, 1, 2]) { // 停在交接开始前，或第几次写日志途中
        let writes = -Infinity, reached, open;
        const waiting = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { open = resolve; });
        const { service, history, advances } = await fixture({ store: { load: async () => [], save: async () => {
            if (at && ++writes === at) { reached(); await gate; }
        } } });
        await service.acquire(scope, 'round-1');
        await service.submit({ scope, message: msg('letter'), triggerPolicy: 'reply' });
        await service.submit({ scope, message: msg('human', 'user'), triggerPolicy: 'reply' });
        writes = 0;
        const relay = service.relay(scope, 'round-1', { saved: true });
        if (at) await waiting;
        const stopping = service.cancelPending(scope);
        open();
        await Promise.all([relay, stopping]);
        await tick();
        assert.deepEqual(service.returnedMessages().map(entry => entry.message.id), ['human'], `第 ${at} 次`);
        assert.deepEqual(history.map(item => item.message.id), ['letter'], `第 ${at} 次`);
        assert.deepEqual([advances, service.snapshot(scope), service.leases.size], [[], [], 0], `第 ${at} 次`);
    }
});

test('交接发言权时，派工回执不从日志里消失', async () => {
    const saves = [];
    const { service } = await fixture({ store: { load: async () => [],
        save: async (_entries, _leases, receipts) => { saves.push(structuredClone(receipts)); } } });
    const key = 'a'.repeat(64);
    await service.submit({ scope: other, message: msg('job') }, { key, fingerprint: 'b'.repeat(64) });
    await tick();
    await service.acquire(scope, 'speaker-1');
    const controller = new AbortController();
    const waiting = service.acquireWhenIdle(scope, 'speaker-2', { handoffOwner: 'group', signal: controller.signal });
    await tick();
    assert.equal((await service.transferToWaiting(scope, 'speaker-1', 'group')).success, true);
    await waiting;
    assert.deepEqual(saves.at(-1)?.map(receipt => receipt.key), [key]);
});

test('还没拿到受理回执就按停止：停止前交来的都停下，用户消息交还，来信照常入场', async () => {
    for (const itemType of ['agent', 'group']) {
        const target = { ...scope, itemType };
        const { service, history, advances } = await fixture();
        await service.acquire(target, 'round-1');
        const sending = [service.submit({ scope: target, message: msg('human', 'user'), triggerPolicy: 'reply' }),
            service.submit({ scope: target, message: msg('letter'), triggerPolicy: 'reply' })];
        const stopping = service.cancelPending(target);
        const later = service.submit({ scope: target, message: msg('later', 'user'), triggerPolicy: 'reply' });
        assert.ok((await Promise.all([...sending, later])).every(receipt => receipt.success));
        await stopping;
        await service.release(target, 'round-1');
        await tick();
        assert.deepEqual(service.returnedMessages().map(entry => entry.message.id), ['human']);
        assert.deepEqual(history.map(item => item.message.id), ['letter', 'later']);
        assert.deepEqual(advances.map(request => request.messageId), ['later'], '停止之后发的照常回复');
    }
});

test('拒绝操作时给出中文说明，界面不显示内部代码', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'busy');
    const other = await service.submit({ scope, message: msg('waiting', 'user'), triggerPolicy: 'reply' });
    const refused = [await service.acquire(scope, 'second'), await service.resume(scope),
        await service.reconcile(scope, other.entryId), await service.withdraw(scope, 'missing'),
        await service.release(scope, 'old'), await service.release(scope, 'busy', { saved: false }),
        await service.fail(scope, 'old'), await service.relay(scope, 'old', { saved: true }),
        service.cancelRelay(scope, 'old'), await service.transferToWaiting(scope, 'busy', 'nobody')];
    for (const receipt of refused) {
        assert.equal(receipt.success, false);
        assert.match(receipt.error, /[一-龥]/, receipt.code);
    }
});

test('终稿写不进历史时，单聊和群聊后面的排队都保留并可继续', async () => {
    const { withTopicGenerationLease } = require('../modules/services/topicGenerationLease');
    for (const itemType of ['agent', 'group']) {
        const target = { ...scope, itemType };
        const { service, advances } = await fixture();
        await assert.rejects(withTopicGenerationLease({ admission: service, scope: target, token: 'round-1',
            operation: async lease => {
                await service.submit({ scope: target, message: msg('waiting', 'user'), triggerPolicy: 'reply' });
                await service.submit({ scope: target, message: msg('letter'), triggerPolicy: 'reply' });
                lease.dispatched();
                throw new Error('历史写入失败');
            } }), /历史写入失败/);
        await tick();
        assert.deepEqual(service.queuePreview(target).map(entry => [entry.message.id, entry.state]),
            [['waiting', 'recovered'], ['letter', 'recovered']]);
        assert.equal(advances.length, 0);
        assert.equal((await service.resume(target)).success, true);
        await tick();
        assert.deepEqual(advances.map(request => request.messageId), ['waiting']);
    }
});

test('admission records real deferral separately from durable acceptance', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'active-round');
    await service.submit({ scope, message: msg('blocked', 'user') });
    assert.equal(service.snapshot(scope).find(entry => entry.message.id === 'blocked').deferred, true);
    await service.submit({ scope: other, message: msg('idle', 'user') });
    assert.equal(service.snapshot(other).find(entry => entry.message.id === 'idle').deferred, false);
});

test('the idle topic barrier refuses busy and staged topics, and serializes new admission', async () => {
    let archived = false;
    const { service } = await fixture({ validate: async () => {
        if (archived) throw Object.assign(new Error('archived'), { code: 'TOPIC_ARCHIVED' });
    } });
    assert.equal((await service.acquire(scope, 'lease')).success, true);
    await assert.rejects(service.withIdleTopic(scope, () => assert.fail('moved busy topic')), { code: 'TOPIC_BUSY' });
    const queued = await service.submit({ scope, message: msg('staged') });
    await assert.rejects(service.withIdleTopic(scope, () => assert.fail('moved staged topic')), { code: 'TOPIC_BUSY' });
    await service.withdraw(scope, queued.entryId);
    await service.release(scope, 'lease');
    let finish;
    const move = service.withIdleTopic(scope, async () => {
        await new Promise(resolve => { finish = resolve; });
        archived = true;
    });
    await tick();
    let settled = false;
    const late = service.acquire(scope, 'late').finally(() => { settled = true; });
    const rejected = assert.rejects(late, { code: 'TOPIC_ARCHIVED' });
    await tick();
    assert.equal(settled, false);
    finish();
    await move;
    await rejected;
});

test('withdraw returns only the selected user draft, durably until receipt', async () => {
    const { service, disk } = await fixture();
    await service.acquire(scope, 'busy');
    const message = { ...msg('draft', 'user'), attachments: [{ name: 'x' }] };
    const { entryId } = await service.submit({ scope, message });
    const ai = await service.submit({ scope, message: msg('letter') });
    await service.submit({ scope, message: msg('keep', 'user') });
    await service.withdraw(scope, ai.entryId);
    assert.deepEqual(service.returnedMessages(), []);
    assert.equal((await service.withdraw(scope, entryId)).success, true);
    assert.deepEqual(service.snapshot().map(e => e.message.id), ['keep']);
    assert.equal((await service.withdraw(scope, entryId)).code, 'NOT_PENDING');
    const expected = [{ entryId, scope, message }];
    assert.deepEqual(service.returnedMessages(), expected);
    const restarted = await fixture({ saved: disk() });
    assert.deepEqual(restarted.service.returnedMessages(), expected);
    await restarted.service.confirmReturned([entryId]);
    assert.deepEqual(restarted.service.returnedMessages(), []);
});

test('failed withdrawal save does not publish a duplicate draft', async () => {
    const { service } = await fixture();
    await service.acquire(scope, 'busy');
    const { entryId } = await service.submit({ scope, message: msg('keep', 'user') });
    service.store.save = async () => { throw new Error('disk full'); };
    await assert.rejects(service.withdraw(scope, entryId), /disk full/);
    assert.deepEqual(service.returnedMessages(), []);
    assert.equal(service.snapshot()[0].entryId, entryId);
});