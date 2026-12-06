'use strict';

const { fork } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const worker = path.join(__dirname, 'queryWorker.cjs');
const truncation = path.join(__dirname, 'queryTruncation.cjs');
const IDLE_MS = 30_000;
let slot;
const stats = { spawned: 0, hits: 0, misses: 0 };

function spawn(maxHeapMiB, env) {
    const child = fork(worker, [], {
        execPath: process.execPath,
        execArgv: ['--permission', `--allow-fs-read=${worker}`, `--allow-fs-read=${truncation}`, `--max-old-space-size=${maxHeapMiB}`],
        cwd: os.tmpdir(), env, silent: true, windowsHide: true,
    });
    stats.spawned++;
    return child;
}

function take() {
    if (!slot) return;
    const entry = slot;
    slot = undefined;
    clearTimeout(entry.timer);
    entry.child.removeListener('error', entry.retire);
    entry.child.removeListener('exit', entry.retire);
    return entry.child;
}

function disposeWarmWorker() {
    const child = take();
    if (child) {
        child.on('error', () => {});
        child.kill('SIGKILL');
    }
}

function replenishWarmWorker({ maxHeapMiB, env }) {
    if (slot) return;
    const child = spawn(maxHeapMiB, env);
    const entry = { child, maxHeapMiB };
    slot = entry;
    entry.retire = () => { if (slot === entry) disposeWarmWorker(); };
    child.once('error', entry.retire);
    child.once('exit', entry.retire);
    entry.timer = setTimeout(entry.retire, IDLE_MS).unref();
    child.unref();
    child.channel?.unref();
    child.stdin?.unref();
    child.stdout?.unref();
    child.stderr?.unref();
}

function acquireQueryWorker({ maxHeapMiB, env, allowPrewarm }) {
    if (allowPrewarm && slot?.maxHeapMiB === maxHeapMiB && slot.child.connected && slot.child.exitCode === null && slot.child.signalCode === null) {
        const child = take();
        stats.hits++;
        child.ref();
        child.channel?.ref();
        child.stdin?.ref();
        child.stdout?.ref();
        child.stderr?.ref();
        return child;
    }
    stats.misses++;
    return spawn(maxHeapMiB, env);
}

function getWarmPoolStats() {
    return { ...stats, idle: Boolean(slot), maxHeapMiB: slot?.maxHeapMiB ?? null };
}

module.exports = { acquireQueryWorker, replenishWarmWorker, disposeWarmWorker, getWarmPoolStats };