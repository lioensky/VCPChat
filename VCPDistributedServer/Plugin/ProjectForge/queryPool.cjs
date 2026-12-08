'use strict';

const { fork } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');

const worker = path.join(__dirname, 'queryWorker.cjs');
const truncation = path.join(__dirname, 'queryTruncation.cjs');
const IDLE_MS = 30_000;
const MAX_POOL_SIZE = 4;
const DEFAULT_WARM_SLOTS = 2;
const MAX_USES_PER_WORKER = 64;
const HEAP_RECYCLE_RATIO = 0.65;

const pool = [];
const inFlightWorkers = new Set();
const workerMeta = new WeakMap();
const stats = { spawned: 0, hits: 0, misses: 0, released: 0, recycled: 0 };

function spawn(maxHeapMiB, env) {
    const child = fork(worker, [], {
        execPath: process.execPath,
        execArgv: ['--permission', `--allow-fs-read=${worker}`, `--allow-fs-read=${truncation}`, `--max-old-space-size=${maxHeapMiB}`],
        cwd: os.tmpdir(), env, silent: true, windowsHide: true,
    });
    child.stdout?.resume();
    workerMeta.set(child, { maxHeapMiB, uses: 0 });
    stats.spawned++;
    return child;
}

function killWorker(child) {
    if (!child) return;
    try {
        child.on('error', () => {});
        if (child.connected) child.disconnect();
    } catch { /* already disconnected */ }
    try {
        child.kill('SIGKILL');
    } catch { /* already exited */ }
}

function detachPoolEntry(entry) {
    clearTimeout(entry.timer);
    entry.child.removeListener('error', entry.retire);
    entry.child.removeListener('exit', entry.retire);
}

function unrefWorker(child) {
    child.unref();
    child.channel?.unref();
    child.stdin?.unref();
    child.stdout?.unref();
    child.stderr?.unref();
}

function refWorker(child) {
    child.ref();
    child.channel?.ref();
    child.stdin?.ref();
    child.stdout?.ref();
    child.stderr?.ref();
}

function isWorkerHealthy(child) {
    return Boolean(child && child.connected && child.exitCode === null && child.signalCode === null);
}

function enqueueIdle(child, maxHeapMiB) {
    const entry = { child, maxHeapMiB };
    entry.retire = () => {
        const idx = pool.indexOf(entry);
        if (idx !== -1) {
            pool.splice(idx, 1);
            detachPoolEntry(entry);
            killWorker(entry.child);
        }
    };
    pool.push(entry);
    child.once('error', entry.retire);
    child.once('exit', entry.retire);
    entry.timer = setTimeout(entry.retire, IDLE_MS).unref();
    unrefWorker(child);
}

function disposeWarmWorker() {
    while (pool.length > 0) {
        const entry = pool.pop();
        detachPoolEntry(entry);
        killWorker(entry.child);
    }
}

function trackInFlight(child) {
    if (!child || inFlightWorkers.has(child)) return;
    inFlightWorkers.add(child);
    child.once('exit', () => inFlightWorkers.delete(child));
}

function replenishWarmWorker({ maxHeapMiB, env, targetSlots = DEFAULT_WARM_SLOTS }) {
    const cap = Math.min(MAX_POOL_SIZE, Math.max(1, Math.floor(Number(targetSlots) || DEFAULT_WARM_SLOTS)));
    while (pool.length < cap && (pool.length + inFlightWorkers.size) < MAX_POOL_SIZE) {
        const child = spawn(maxHeapMiB, env);
        enqueueIdle(child, maxHeapMiB);
    }
}

function acquireQueryWorker({ maxHeapMiB, env, allowPrewarm }) {
    if (allowPrewarm) {
        for (let i = pool.length - 1; i >= 0; i -= 1) {
            const entry = pool[i];
            if (entry.maxHeapMiB !== maxHeapMiB) continue;
            pool.splice(i, 1);
            detachPoolEntry(entry);
            if (isWorkerHealthy(entry.child)) {
                stats.hits++;
                refWorker(entry.child);
                trackInFlight(entry.child);
                return entry.child;
            }
            killWorker(entry.child);
        }
    }
    stats.misses++;
    const child = spawn(maxHeapMiB, env);
    if (allowPrewarm) trackInFlight(child);
    return child;
}

function releaseQueryWorker(child, { maxHeapMiB, heapUsedBytes } = {}) {
    if (!child) return false;
    inFlightWorkers.delete(child);
    const meta = workerMeta.get(child) || { maxHeapMiB, uses: 0 };
    meta.uses += 1;
    workerMeta.set(child, meta);
    const effectiveMaxHeapMiB = Number(maxHeapMiB || meta.maxHeapMiB || 128);
    const heapLimitBytes = effectiveMaxHeapMiB * 1024 * 1024 * HEAP_RECYCLE_RATIO;
    const overHeap = typeof heapUsedBytes === 'number' && Number.isFinite(heapUsedBytes) && heapUsedBytes > heapLimitBytes;
    const overUses = meta.uses >= MAX_USES_PER_WORKER;
    if (!isWorkerHealthy(child) || overHeap || overUses || pool.length >= MAX_POOL_SIZE) {
        stats.recycled++;
        killWorker(child);
        return false;
    }
    stats.released++;
    enqueueIdle(child, effectiveMaxHeapMiB);
    return true;
}

function getWarmPoolStats() {
    const first = pool[0];
    return {
        ...stats,
        idle: pool.length > 0,
        idleCount: pool.length,
        maxPoolSize: MAX_POOL_SIZE,
        maxHeapMiB: first ? first.maxHeapMiB : null,
    };
}

module.exports = {
    acquireQueryWorker,
    releaseQueryWorker,
    replenishWarmWorker,
    disposeWarmWorker,
    getWarmPoolStats,
    MAX_POOL_SIZE,
    DEFAULT_WARM_SLOTS,
    MAX_USES_PER_WORKER,
    HEAP_RECYCLE_RATIO,
};