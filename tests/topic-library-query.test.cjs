'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTopicLibraryQuery, cardRows } = require('../modules/services/topicLibraryQuery');

const row = (role, index, text = `floor ${index}`) => ({ role, index, text });

test('card is a continuous effective prefix with at most two rounds and four rows', () => {
    assert.deepEqual(cardRows([row('user', 0, ''), ...Array.from({ length: 6 }, (_, i) => row('assistant', i + 1))]).map(r => r.index), [1, 2, 3, 4]);
    assert.deepEqual(cardRows([row('user', 0), row('user', 1), row('user', 2)]).map(r => r.index), [0, 1]);
    assert.deepEqual(cardRows([row('user', 0), row('assistant', 1), row('user', 2), row('assistant', 3), row('user', 4)]).map(r => r.index), [0, 1, 2, 3]);
});

test('inventory validates ownership, sorts before filtering, and reads only the current page by default', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-library-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'Groups');
    async function config(base, id, data) {
        const dir = path.join(base, id);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(data));
    }
    await config(agentDir, 'owner', { topics: [...Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, name: i % 2 ? 'odd' : 'even', createdAt: i })), { id: 'sidechat_12_a' }] });
    await config(groupDir, 'game', { mode: 'game', topics: [] });
    const historyQueue = {
        getHistoryPath: (owner, id) => path.join(root, 'history', owner, id, 'history.json'),
        getActivityTimes: async (_owner, ids) => ids.map(id => [id, id === 't4' ? 1000 : 0]),
    };
    let reads = 0, active = 0, peak = 0;
    const service = createTopicLibraryQuery({ agentDir, groupDir, historyQueue, inspect: async () => {
        reads++; peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return { status: 'missing', doc: null };
    } });
    const scope = { itemType: 'agent', itemId: 'owner' };
    const filtered = await service.query({ ...scope, pageSize: 25, search: 'odd', pins: [['t1', 1]] });
    assert.deepEqual(filtered.items.slice(0, 3).map(item => item.id), ['t1', 't49', 't47']);
    assert.equal(reads, 25);
    const last = await service.query({ ...scope, page: 3, pageSize: 25 });
    assert.deepEqual(last.items.map(item => item.id), ['t0']);
    assert.equal(reads, 26);
    assert.equal((await service.query({ ...scope, sortMode: 'activity', pageSize: 25 })).items[0].id, 't4');
    const missing = await service.query({ ...scope, page: 10, pageSize: 25, status: 'missing' });
    assert.deepEqual([missing.page, missing.total, missing.items[0].id], [3, 51, 't0']);
    assert.ok(peak <= 4);
    await assert.rejects(service.preview({ ...scope, topicId: 'sidechat_12_a' }), /不属于/);
    await assert.rejects(service.query({ itemType: 'group', itemId: 'game' }), /游戏/);
    await assert.rejects(service.query({ ...scope, itemId: '../owner' }), /Invalid/);
    await config(groupDir, 'owner', { topics: [] });
    await assert.rejects(service.query(scope), /归属冲突/);
});

test('archive queries sort by archivedAt, filter categories as OR and preview only the archived path', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-library-archive-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'AgentGroups');
    const userDataDir = path.join(root, 'UserData');
    const scope = { itemType: 'agent', itemId: 'owner' };
    const configDir = path.join(agentDir, scope.itemId);
    const archivedTopics = [
        { id: 'old', name: 'match one', archivedAt: 1, categoryId: 'a' },
        { id: 'new', name: 'match two', archivedAt: 2, categoryId: 'b' },
        { id: 'other', name: 'no', archivedAt: 3, categoryId: 'a' },
        { id: 'unclassified', name: 'match three', archivedAt: 4 },
    ];
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify({ topics: [{ id: 'active' }], archivedTopics }));
    const archive = path.join(userDataDir, scope.itemId, 'archived-topics');
    for (const topic of archivedTopics) await fs.mkdir(path.join(archive, topic.id), { recursive: true });
    await fs.writeFile(path.join(archive, 'other', 'history.json'), JSON.stringify([{ content: [{ text: 'Embedded Needle' }] }]));
    await fs.writeFile(path.join(archive, 'unclassified', 'history.json'), JSON.stringify([{ content: 'Embedded Needle' }]));
    const paths = [];
    const service = createTopicLibraryQuery({ agentDir, groupDir, historyQueue: { userDataDir }, inspect: async file => {
        paths.push(file);
        return { status: 'ready', doc: { rows: [row('user', 0)] } };
    } });
    const request = { ...scope, location: 'archive', search: 'match', categoryIds: ['a', 'b'] };
    assert.deepEqual(await service.select(request), ['new', 'old']);
    assert.deepEqual(await service.select({ ...request, fromTime: 1, untilTime: 2 }), ['old']);
    assert.deepEqual((await service.query({ ...request, fromTime: 2, untilTime: 3 })).items.map(row => row.id), ['new']);
    paths.length = 0;
    await assert.rejects(service.select({ ...request, fromTime: 2, untilTime: 2 }), /时间范围/);
    assert.deepEqual(paths, []);
    assert.deepEqual(await service.select({ ...request, search: 'embedded needle' }), []);
    assert.deepEqual(await service.select({ ...request, search: 'embedded needle', historySearch: true }), ['other']);
    assert.deepEqual(paths, []);
    assert.deepEqual((await service.query(request)).items.map(topic => topic.id), ['new', 'old']);
    assert.deepEqual(new Set(paths), new Set(['new', 'old'].map(id => path.join(archive, id, 'history.json'))));
    const target = { ...scope, topicId: 'new', location: 'archive' };
    assert.equal((await service.preview(target)).rows[0].text, 'floor 0');
    await assert.rejects(service.validateTopic(target), /不属于/);
    await assert.rejects(service.query({ ...scope, location: 'unknown' }), /范围/);
});

test('a thousand topics keep default outline I/O page-bound; body search scans only its explicit pool', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-library-scale-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'AgentGroups');
    const configDir = path.join(agentDir, 'scale');
    await fs.mkdir(configDir, { recursive: true });
    const topics = Array.from({ length: 1000 }, (_, i) => ({ id: `t${i}`, name: `topic ${i}`, createdAt: i,
        categoryId: i < 100 ? 'sample' : null }));
    await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify({ topics }));
    const body = ['[{"role":"user","content":"needle"}]', '[{"role":"user","content":"other"}]'];
    await Promise.all(body.map((data, i) => fs.writeFile(path.join(root, `fixture${i}.json`), data)));
    let pathCalls = 0, outlineCalls = 0, inflight = 0, peak = 0;
    const service = createTopicLibraryQuery({ agentDir, groupDir, historyQueue: {
        getHistoryPath: (_owner, id) => { pathCalls++; return path.join(root, `fixture${Number(id.slice(1)) % 2}.json`); },
    }, inspect: async () => {
        outlineCalls++; peak = Math.max(peak, ++inflight);
        await new Promise(resolve => setImmediate(resolve));
        inflight--;
        return { status: 'missing' };
    } });
    const scope = { itemType: 'agent', itemId: 'scale', pageSize: 25 };
    assert.equal((await service.query({ ...scope, page: 20 })).total, 1000);
    assert.equal((await service.select(scope)).length, 1000);
    assert.equal(pathCalls, 25);
    assert.equal(outlineCalls, 25);
    const request = { ...scope, categoryIds: ['sample'], search: 'needle', historySearch: true };
    const started = performance.now();
    const first = await service.query(request);
    const second = await service.query({ ...request, page: 2 });
    assert.equal(first.total, 50);
    assert.equal(second.total, 50);
    assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 50);
    assert.equal(pathCalls, 25 + 2 * (100 + 25));
    assert.equal(outlineCalls, 75);
    assert.ok(peak <= 4);
    t.diagnostic(`body search across two pages: 200 history reads + 50 outline inspections in ${(performance.now() - started).toFixed(1)} ms, peak outline concurrency ${peak}`);
});

test('query projects jevUnmatched only for unclassified topics carrying a JEV categoryJobId', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-library-jev-badge-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'AgentGroups');
    await fs.mkdir(path.join(agentDir, 'owner'), { recursive: true });
    await fs.writeFile(path.join(agentDir, 'owner', 'config.json'), JSON.stringify({
        topicCategories: [{ id: 'c1', name: '工程', color: '#123456' }],
        topics: [
            { id: 'matched', name: '已归类', createdAt: 3, categoryId: 'c1', categoryJobId: 'job-1' },
            { id: 'unmatched', name: '无匹配', createdAt: 2, categoryId: null, categoryJobId: 'job-1' },
            { id: 'untouched', name: '未触碰', createdAt: 1, categoryId: null },
        ],
    }));
    const service = createTopicLibraryQuery({
        agentDir,
        groupDir,
        historyQueue: { getHistoryPath: (_o, id) => path.join(root, id, 'history.json') },
        inspect: async () => ({ status: 'ready', doc: { rows: [row('user', 0)] } }),
    });
    const res = await service.query({ itemType: 'agent', itemId: 'owner', pageSize: 25 });
    assert.deepEqual(
        res.items.map(item => [item.id, item.categoryId, item.jevUnmatched]),
        [['matched', 'c1', false], ['unmatched', null, true], ['untouched', null, false]],
    );
});
