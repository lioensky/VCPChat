'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { conversationKey } = require('./historyMutationQueue');
const { inspect, readOutline } = require('./topicOutline');

function createTopicOutlineBatch({ statePath, historyQueue, validateTopic, logger = console,
    prepare, execute, checkpointEvery = 16, workersFor = () => 1, onActivityChange, onLoad, extraCounts }) {
    let job;
    let serial = Promise.resolve();
    let active = false;
    let controller;
    let loaded = false;
    const serialize = fn => {
        const result = serial.then(fn);
        serial = result.catch(() => {});
        return result;
    };
    async function save() {
        const tmp = `${statePath}.${randomUUID()}.tmp`;
        await fs.mkdir(path.dirname(statePath), { recursive: true });
        try {
            await fs.writeFile(tmp, JSON.stringify({ version: 1, job }), { flag: 'wx' });
            await fs.rename(tmp, statePath);
        } finally { await fs.unlink(tmp).catch(() => {}); }
    }
    async function load() {
        if (loaded) return;
        try {
            const doc = JSON.parse(await fs.readFile(statePath, 'utf8'));
            if (doc?.version !== 1 || !doc.job || !Array.isArray(doc.job.items)) throw new Error('摘要任务记录格式无效');
            job = doc.job;
            if (job.state === 'running') job.state = 'paused';
            await onLoad?.(job);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        loaded = true;
    }
    function snapshot() {
        if (!job) return null;
        const counts = { pending: 0, done: 0, skipped: 0, failed: 0 };
        const failures = [];
        for (const item of job.items) {
            counts[item.state]++;
            if (item.state === 'failed' && failures.length < 30) failures.push({ topicId: item.topicId, error: item.error });
        }
        if (extraCounts) Object.assign(counts, extraCounts(job.items));
        return { id: job.id, state: job.state, scope: job.scope, total: job.items.length,
            counts, failures, concurrency: job.concurrency, error: job.error ?? null,
            draining: active && job.state === 'canceled' };
    }
    async function generate(scope) {
        return historyQueue.run(scope, async () => {
            await validateTopic(scope);
            const history = historyQueue.getHistoryPath(scope.itemId, scope.topicId);
            const current = await inspect(history);
            if (['ready', 'empty', 'history-missing'].includes(current.status)) return 'skipped';
            await readOutline(history);
            return 'done';
        });
    }
    function setActive(target, value) {
        active = value;
        try { onActivityChange?.({ ...target.scope, id: target.id }, value); }
        catch (error) { logger.warn('[TopicLibrary] Failed to publish batch activity:', error); }
    }
    function launch(target) {
        setActive(target, true);
        const signal = (controller = new AbortController()).signal;
        void (async () => {
            try {
                let committed = 0;
                let cursor = 0;
                let failure;
                const worker = async () => { while (!failure && target.state === 'running' && cursor < target.items.length) {
                    const item = target.items[cursor++];
                    if (item.state !== 'pending') continue;
                    let state, error;
                    try {
                        const scope = { ...target.scope, topicId: item.topicId };
                        state = await (execute ? execute(scope, item, target, signal) : generate(scope));
                    }
                    catch (cause) {
                        state = cause.code === 'ENOENT' ? 'skipped' : 'failed';
                        error = String(cause.message ?? cause).slice(0, 300);
                    }
                    await serialize(async () => {
                        if (target.state === 'canceled' && execute && state !== 'done') return;
                        Object.assign(item, { state, error });
                        if (++committed % checkpointEvery === 0) await save();
                    }).catch(cause => { failure ??= cause; controller.abort(); });
                } };
                await Promise.all(Array.from({ length: Math.min(target.items.length, workersFor(target)) }, worker));
                if (failure) throw failure;
                await serialize(async () => {
                    if (target.state === 'running') target.state = 'finished';
                    await save();
                    setActive(target, false);
                });
            } catch (error) {
                await serialize(() => {
                    target.state = 'paused';
                    target.error = `摘要任务记录写入失败：${error.message}`;
                    setActive(target, false);
                });
                logger.warn('[TopicLibrary]', target.error);
            }
        })();
    }
    const status = () => serialize(async () => { await load(); return snapshot(); });
    const start = request => serialize(async () => {
        await load();
        if (active || job?.state === 'paused') throw new Error('请先恢复或取消当前摘要任务');
        const { itemType, itemId, topicIds } = request ?? {};
        if (!Array.isArray(topicIds) || !topicIds.length || topicIds.length > 100000) throw new TypeError('无效的摘要任务范围');
        const scope = { itemType: itemType ?? '', itemId };
        const ids = [...new Set(topicIds)];
        for (const topicId of ids) conversationKey({ ...scope, topicId });
        const previous = job;
        const prepared = prepare ? await prepare(scope, ids, request) : { items: ids.map(topicId => ({ topicId, state: 'pending' })) };
        job = { ...prepared, id: randomUUID(), state: 'running', scope };
        try { await save(); } catch (error) { job = previous; throw error; }
        launch(job);
        return snapshot();
    });
    const control = ({ id, action } = {}) => serialize(async () => {
        await load();
        if (!job || job.id !== id) throw new Error('批量任务已变更');
        if (action === 'acknowledge') {
            if (active || job.state !== 'finished') throw new Error('只能确认已完成的批量任务');
            await fs.unlink(statePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
            job = undefined;
            return null;
        }
        if (action === 'cancel' && ['running', 'paused'].includes(job.state)) {
            const previous = job.state;
            job.state = 'canceled';
            const remaining = job.items.filter(item => item.state === 'pending');
            for (const item of remaining) item.state = 'skipped';
            try { await save(); } catch (error) {
                job.state = previous;
                for (const item of remaining) item.state = 'pending';
                throw error;
            }
            if (execute) controller?.abort();
        } else if (!active && ((action === 'resume' && job.state === 'paused') || (action === 'retry' && !['running', 'paused'].includes(job.state)))) {
            const previous = structuredClone(job);
            if (action === 'retry') {
                for (const item of job.items) if (item.state === 'failed') item.state = 'pending';
                if (!job.items.some(item => item.state === 'pending')) return snapshot();
            }
            job.state = 'running';
            delete job.error;
            try { await save(); } catch (error) { job = previous; throw error; }
            launch(job);
        }
        return snapshot();
    });
    return { start, status, control };
}
module.exports = { createTopicOutlineBatch };
