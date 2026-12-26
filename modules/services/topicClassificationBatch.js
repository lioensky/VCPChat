'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { createTopicOutlineBatch } = require('./topicOutlineBatch');
const { getTopicCategories } = require('./topicCategories');
const { buildTopicClassification } = require('./topicClassificationProjection');
const { conversationKey } = require('./historyMutationQueue');
const { inspect, readOutline, stat } = require('./topicOutline');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const candidates = config => getTopicCategories(config).map(({ id, name }) => ({ id, name }));
const revision = row => [row.categoryId ?? null, row.categoryRevision ?? null];
const locate = (config, id) => config.topics.find(row => row?.id === id && !id.startsWith('sidechat_'));
const mismatch = message => Object.assign(new Error(message), { code: 'TOPIC_CLASSIFICATION_CHANGED' });

function createTopicClassificationBatch({ statePath, historyQueue, loadOwnerConfig, mutateOwner, jev, onActivityChange }) {
    const file = ({ itemId, topicId }) => historyQueue.getHistoryPath(itemId, topicId);
    async function enabled() {
        if (!(await jev?.getStatus())?.configured) throw new Error('JEV 未启用或配置不完整；本地摘要与人工分类不受影响');
    }
    async function plan(scope, topicIds, overwrite) {
        await enabled();
        const config = await loadOwnerConfig(scope);
        const options = candidates(config);
        if (!options.length) throw new Error('请先为当前归属创建分类');
        const byId = new Map(config.topics.map(row => [row?.id, row]));
        const counts = { ready: 0, needsOutline: 0, empty: 0, classified: 0, missing: 0 };
        let previouslyUnmatched = 0;
        const samples = [];
        const items = [];
        for (const topicId of topicIds) {
            conversationKey({ ...scope, topicId });
            const row = byId.get(topicId);
            if (!row || topicId.startsWith('sidechat_')) throw mismatch('选中的话题已不属于当前活跃列表，请刷新');
            if (row.categoryId != null && !overwrite) { counts.classified++; continue; }
            const current = await inspect(file({ ...scope, topicId }));
            if (current.status === 'history-missing') { counts.missing++; continue; }
            if (current.status === 'empty') { counts.empty++; continue; }
            if (row.categoryId == null && typeof row.categoryJobId === 'string' && row.categoryJobId) previouslyUnmatched++;
            const ready = current.status === 'ready';
            const source = ready ? current.doc.source : await stat(file({ ...scope, topicId }));
            const summary = ready ? buildTopicClassification(current.doc.rows, options).state.summary : null;
            items.push({ topicId, revision: revision(row), state: 'pending', ready, source, summaryHash: summary === null ? null : hash(summary) });
            counts[ready ? 'ready' : 'needsOutline']++;
            if (ready && samples.length < 3) samples.push(summary);
        }
        return { options, counts, previouslyUnmatched, items, samples, token: hash([scope, !!overwrite, options, items, counts]) };
    }
    async function preview(request) {
        const { itemType, itemId, topicIds, overwrite } = request ?? {};
        if (!Array.isArray(topicIds) || !topicIds.length || topicIds.length > 20000) throw new TypeError('无效的分类任务范围（最多 20000 项）');
        const { options, counts, previouslyUnmatched, samples, token } = await plan({ itemType, itemId }, [...new Set(topicIds)], overwrite === true);
        return { options: options.map(row => row.name), counts, previouslyUnmatched, samples, token };
    }
    async function prepare(scope, ids, request) {
        if (ids.length > 20000 || !['ready', 'fill'].includes(request.mode)) throw new TypeError('无效的分类任务参数');
        const concurrency = request.concurrency ?? 10;
        if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 250) throw new TypeError('JEV 并发须为 1–250 的整数');
        const result = await plan(scope, ids, request.overwrite === true);
        if (result.token !== request.token) throw mismatch('候选、已选话题或摘要已变更，请重新预览');
        const items = request.mode === 'ready' ? result.items.filter(row => row.ready) : result.items;
        if (!items.length) throw new Error('没有符合所选模式的话题');
        return { options: result.options, mode: request.mode, items, concurrency };
    }
    async function execute(scope, item, job, signal) {
        const config = await loadOwnerConfig(scope);
        const row = locate(config, scope.topicId);
        if (row?.categoryJobId === job.id) {
            item.matched = row.categoryId != null;
            return 'done';
        }
        const check = (current, topic) => {
            if (!topic || hash(revision(topic)) !== hash(item.revision) || hash(candidates(current)) !== hash(job.options)) {
                throw mismatch('归属、候选或人工分类已变更，未写入');
            }
            signal.throwIfAborted();
            if (job.state !== 'running') throw mismatch('分类任务已停止');
        };
        check(config, row);
        const history = file(scope);
        const doc = await historyQueue.run(scope, async () => {
            await loadOwnerConfig(scope).then(latest => check(latest, locate(latest, scope.topicId)));
            if (await stat(history) !== item.source) throw mismatch('历史已改变，请重新预览');
            if (!item.ready) return readOutline(history);
            const current = await inspect(history);
            if (current.status !== 'ready') throw mismatch('已预览的摘要不再可用');
            return current.doc;
        });
        if (doc.source !== item.source) throw mismatch('摘要生成期间历史已改变，请重新预览');
        if (!doc.rows.some(entry => entry.text.trim())) return 'skipped';
        signal.throwIfAborted();
        const input = buildTopicClassification(doc.rows, job.options);
        if (item.ready && hash(input.state.summary) !== item.summaryHash) throw mismatch('摘要内容已改变，请重新预览');
        const categoryId = input.resolve(await jev.decide(input.state, input.questions, { signal }));
        await mutateOwner(scope, async current => {
            const latest = locate(current, scope.topicId);
            check(current, latest);
            if (await stat(history) !== doc.source) throw mismatch('JEV 返回期间历史已改变，未写入');
            signal.throwIfAborted();
            if (job.state !== 'running') throw mismatch('分类任务已停止');
            return { topics: current.topics.map(topic => topic === latest
                ? { ...topic, categoryId, categoryRevision: randomUUID(), categoryJobId: job.id } : topic) };
        }, 'classification');
        item.matched = categoryId !== null;
        return 'done';
    }
    async function onLoad(job) {
        if (!job?.scope || !job.items.some(item => item.state === 'done' && typeof item.matched !== 'boolean')) return;
        const config = await loadOwnerConfig(job.scope).catch(() => null);
        const byId = new Map((config?.topics ?? []).map(row => [row?.id, row]));
        for (const item of job.items) {
            if (item.state === 'done' && typeof item.matched !== 'boolean') {
                item.matched = byId.get(item.topicId)?.categoryId != null;
            }
        }
    }
    function extraCounts(items) {
        let classified = 0, unmatched = 0;
        for (const item of items) {
            if (item.state !== 'done') continue;
            if (item.matched) classified++;
            else unmatched++;
        }
        return { classified, unmatched };
    }
    return { ...createTopicOutlineBatch({ statePath, prepare, execute, checkpointEvery: 1, onActivityChange, onLoad, extraCounts,
        workersFor: job => Number.isInteger(job.concurrency) && job.concurrency >= 1 && job.concurrency <= 250 ? job.concurrency : 10 }), preview };
}
module.exports = { createTopicClassificationBatch };
