'use strict';

// 终端池调度（terminalPool.js）。不起 PTY，用假的创建/销毁函数和可控时钟。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalPool } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/terminalPool');

function fixture(options = {}) {
    let clock = 1000;
    const timers = new Map();
    let timerSeq = 0;
    const created = [];
    const destroyed = [];
    const pool = createTerminalPool({
        maxAgentTerminals: 2,
        queueLimit: 2,
        queueWaitMs: 5000,
        idleReclaimMs: 60000,
        sweepIntervalMs: 0,
        now: () => clock,
        setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, at: clock + ms }); return id; },
        clearTimeout: id => timers.delete(id),
        createTerminal: terminal => created.push(terminal.id),
        destroyTerminal: (terminal, reason) => destroyed.push([terminal.id, reason]),
        ...options,
    });
    return {
        pool, created, destroyed,
        advance(ms) {
            clock += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at <= clock) {
                    timers.delete(id);
                    timer.fn();
                }
            }
        },
    };
}

test('calls without a terminal id share free terminals and open new ones up to the cap', async () => {
    const { pool, created } = fixture();
    const a = await pool.acquire();
    const b = await pool.acquire();
    assert.deepEqual([a.terminal.id, b.terminal.id], ['t1', 't2'], 'two busy terminals: the second call opens t2');
    a.release();
    const c = await pool.acquire();
    assert.equal(c.terminal.id, 't1', 'a freed terminal is reused before opening another');
    assert.deepEqual(created, ['t1', 't2']);
});

test('at the cap, an unbound call waits for whichever terminal frees first', async () => {
    const { pool } = fixture();
    const a = await pool.acquire();
    const b = await pool.acquire();
    let served = null;
    const waiting = pool.acquire().then(lease => { served = lease; });
    await Promise.resolve();
    assert.equal(served, null);
    b.release();
    await waiting;
    assert.equal(served.terminal.id, 't2');
    a.release();
});

test('a bound call queues only behind its own terminal; other terminals run at once', async () => {
    const { pool } = fixture();
    const first = await pool.acquire();
    const order = [];
    const queued = pool.acquire({ terminalId: 't1' }).then(lease => { order.push('t1-second'); return lease; });
    const other = await pool.acquire();
    order.push(`other-${other.terminal.id}`);
    assert.deepEqual(order, ['other-t2'], 'the unbound call does not wait behind t1');
    first.release();
    const second = await queued;
    assert.equal(second.terminal.id, 't1');
    assert.deepEqual(order, ['other-t2', 't1-second']);
});

test('queue timeout and cancellation remove only the caller', async () => {
    const h = fixture();
    const busy = await h.pool.acquire();
    const controller = new AbortController();
    const cancelled = h.pool.acquire({ terminalId: 't1', signal: controller.signal });
    const patient = h.pool.acquire({ terminalId: 't1' });
    controller.abort();
    await assert.rejects(cancelled, error => error.code === 'CANCELLED');
    assert.equal(h.pool.get('t1').queue.length, 1, 'the other waiter is still queued');
    h.advance(5000);
    await assert.rejects(patient, error => error.code === 'QUEUE_TIMEOUT' && /只|其他/.test(error.message));
    assert.equal(h.pool.get('t1').lease, busy, 'the running call keeps its terminal');
    const neighbour = await h.pool.acquire();
    assert.equal(neighbour.terminal.id, 't2', 'other terminals are unaffected');
});

test('a full per-terminal queue rejects new bound calls without touching the queued ones', async () => {
    const { pool } = fixture();
    await pool.acquire();
    const queued = [pool.acquire({ terminalId: 't1' }), pool.acquire({ terminalId: 't1' })];
    await assert.rejects(pool.acquire({ terminalId: 't1' }), error => error.code === 'QUEUE_FULL');
    assert.equal(pool.get('t1').queue.length, 2);
    queued.forEach(promise => promise.catch(() => {}));
});

test('a terminal held by a background task rejects bound calls at once and releases its queue', async () => {
    const { pool } = fixture();
    const lease = await pool.acquire();
    const waiting = pool.acquire({ terminalId: 't1' });
    pool.markBackground(lease, 'moved to background');
    await assert.rejects(waiting, /moved to background/);
    await assert.rejects(pool.acquire({ terminalId: 't1' }), error => error.code === 'BLOCKED');
    const other = await pool.acquire();
    assert.equal(other.terminal.id, 't2');
    lease.release();
    const again = await pool.acquire({ terminalId: 't1' });
    assert.equal(again.terminal.id, 't1', 'once the task ends the terminal is usable again');
});

test('the user terminal is never handed out to unbound calls and is not counted in the cap', async () => {
    const { pool } = fixture();
    const user = pool.ensureUserTerminal();
    const a = await pool.acquire();
    const b = await pool.acquire();
    assert.notEqual(a.terminal, user);
    assert.notEqual(b.terminal, user);
    const explicit = await pool.acquire({ terminalId: 'user' });
    assert.equal(explicit.terminal, user, 'a call may still name the user terminal');
});

test('unknown terminal ids fail with a hint instead of opening a different terminal', async () => {
    const { pool } = fixture();
    await assert.rejects(pool.acquire({ terminalId: 't9' }), error => error.code === 'NOT_FOUND' && /不带 terminalId/.test(error.message));
});

test('idle sweep reclaims idle agent terminals only, and freed capacity serves a waiting call', async () => {
    const h = fixture();
    const a = await h.pool.acquire();
    const b = await h.pool.acquire();
    h.pool.ensureUserTerminal();
    a.release();
    h.pool.setInteractive(b.terminal, true);
    b.release();
    h.advance(60000);
    h.pool.sweepIdle();
    assert.deepEqual(h.destroyed, [['t1', 'idle']], 'the interactive terminal and the user terminal stay');
    assert.equal(h.pool.get('user').kind, 'user');
    const next = await h.pool.acquire();
    assert.equal(next.terminal.id, 't3', 'ids are not reused, so a stale id never reaches another terminal');
});

test('a broken terminal blocks bound calls until reset, then serves its queue', async () => {
    const { pool } = fixture();
    const lease = await pool.acquire();
    pool.setBroken(lease.terminal, true);
    await assert.rejects(pool.acquire({ terminalId: 't1' }), /newSession/);
    pool.resetTerminal(lease.terminal);
    const again = await pool.acquire({ terminalId: 't1' });
    assert.equal(again.terminal.id, 't1');
    lease.release();
    assert.equal(lease.terminal.lease, again, 'a stale release does not free the new holder');
});

test('a terminal the user took over is not handed out or reclaimed until released', async () => {
    const { pool, destroyed, advance } = fixture({ maxAgentTerminals: 1 });
    const a = await pool.acquire();
    a.release();
    pool.setHeld(a.terminal, true);
    assert.equal(pool.snapshot(a.terminal).state, 'held');
    advance(120000);
    pool.sweepIdle();
    assert.deepEqual(destroyed, [], 'a held terminal is not reclaimed when idle');
    let served = null;
    const waiting = pool.acquire().then(lease => { served = lease; });
    await Promise.resolve();
    assert.equal(served, null, 'a held terminal is not given to an unbound call');
    pool.setHeld(a.terminal, false);
    await waiting.catch(() => {});
    assert.equal(served?.terminal.id, 't1', 'released: the waiting call gets it');
});

test('a broken terminal nobody uses is reclaimed after the idle period, freeing its slot', async () => {
    const { pool, destroyed, advance } = fixture();
    const a = await pool.acquire();
    pool.setBroken(a.terminal, true);
    advance(120000);
    pool.sweepIdle();
    assert.deepEqual(destroyed, [['t1', 'idle']]);
});
