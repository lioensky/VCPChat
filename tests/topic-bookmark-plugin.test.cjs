'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const manager = require('../VCPDistributedServer/Plugin');
const manifest = require('../VCPDistributedServer/Plugin/TopicBookmark/plugin-manifest.json');
const plugin = require('../VCPDistributedServer/Plugin/TopicBookmark/TopicBookmark');
const { executeTopicMemo } = require('../VCPDistributedServer/Plugin/TopicMemo/TopicMemo');
const { createTopicConversationResolver } = require('../modules/services/topicConversationResolver');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTurnBookmarks } = require('../modules/services/turnBookmarks');

async function fixture(t, itemType = 'agent') {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-bookmark-'));
    const agentDir = path.join(root, 'Agents'), groupDir = path.join(root, 'AgentGroups');
    const userDataDir = path.join(root, 'UserData');
    const resolver = createTopicConversationResolver({ agentDir, groupDir, userDataDir });
    const queue = new HistoryMutationQueue({ userDataDir });
    const scope = { itemType, itemId: 'owner', topicId: 't' };
    const events = [];
    t.after(async () => {
        plugin.cleanup();
        manager.serviceModules.delete(manifest.name);
        manager.plugins.delete(manifest.name);
        await queue.dispose();
        await fs.rm(root, { recursive: true, force: true });
    });
    const configDir = path.join(itemType === 'agent' ? agentDir : groupDir, 'owner');
    const config = path.join(configDir, 'config.json');
    const history = queue.getHistoryPath('owner', 't');
    const dir = path.dirname(history);
    const file = path.join(dir, 'bookmarks.json');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(config, JSON.stringify({ name: 'A', topics: [{ id: 't', name: 'T' }] }));
    const original = JSON.stringify([
        { role: 'assistant', id: 'a', content: 'intro' },
        { role: 'user', id: 'dup', content: 'ambiguous' },
        { role: 'assistant', id: 'dup', isThinking: true, content: 'pending' },
        { role: 'user', id: 'q1', content: '问题🐟' },
        { role: 'user', id: 'tool', content: '<!-- VCP_TOOL_PAYLOAD -->ignored' },
        { role: 'assistant', id: 'reply', content: 'answer' },
        { role: 'user', id: 'q2', content: 'next' }
    ]);
    await fs.writeFile(history, original);
    manager.plugins.set(manifest.name, { ...manifest, basePath: path.resolve(__dirname, '../VCPDistributedServer/Plugin/TopicBookmark') });
    await manager.initializeServices({}, null, root, {
        updateTurnBookmarks: (target, ops) => plugin.updateBookmarks(target, ops, resolver, queue, s => events.push(s))
    });
    const call = (command, args = {}) => manager.processToolCall(manifest.name, { topic_id: 't', command, ...args });
    return { root, config, scope, call, history, file, original, events, store: createTurnBookmarks(queue) };
}

test('reply maps to TopicMemo question, recolor preserves notes, retries do not notify', async t => {
    const { root, call, history, file, original, events, scope } = await fixture(t);
    const first = await call('Mark', { seq: '4' });
    assert.deepEqual(first.rows, [{ seq: 3, message_id: 'q1', previous: null, color: '#ffd34d' }]);
    assert.equal((await call('Mark', { seq: 3 })).changed, false);
    assert.deepEqual(events, [scope]);
    const doc = JSON.parse(await fs.readFile(file, 'utf8'));
    doc.marks.q1.note = 'keep';
    await fs.writeFile(file, JSON.stringify(doc));
    await call('Mark', { seq: 3, color: '紫' });
    const list = await executeTopicMemo({ command: 'OutlineTopic', topic_id: 't', bookmarks: '紫' }, { vchatDataDir: root });
    assert.match(list, /命中 1 条/);
    assert.match(list, /#3\b/);
    assert.match(list, /keep/);
    await call('Unmark', { seq: 4 });
    assert.equal((await call('Unmark', { seq: 3 })).changed, false);
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    assert.equal(await fs.readFile(history, 'utf8'), original);
});

test('group batches share the manual write queue and fail without partial writes', async t => {
    const { call, file, store, scope, events } = await fixture(t, 'group');
    await Promise.all([
        call('Mark', { seq: 'latest', color: '#19ABCD', item_id: 'owner', item_type: 'group' }),
        store.set(scope, 'q1', '#ff647c')
    ]);
    assert.deepEqual(await store.read(scope), { q1: '#ff647c', q2: '#19abcd' });
    const before = await fs.readFile(file, 'utf8');
    for (const item of [{seq: 4}, {seq: 1}, {seq: 2}, {seq: 99}, {seq: 5, color: null}, {seq: [5]}]) {
        await assert.rejects(call('Batch', { items: [{ seq: 3 }, item] }));
        assert.equal(await fs.readFile(file, 'utf8'), before);
    }
    await call('Batch', { items: JSON.stringify([{ seq: 3, color: '蓝' }, { seq: 'latest', command: 'Unmark' }]) });
    assert.deepEqual(await store.read(scope), { q1: '#55aaff' });
    assert.equal(events.length, 2);
});

test('rejects malformed requests, missing ownership and archived topics', async t => {
    const { call, config, history, file } = await fixture(t);
    for (const args of [{}, {seq: 0}, {seq: 3, topic_id: '../t'}, {seq: 3, item_id: 'owner'}, {seq: 3, color: 'all'}]) {
        await assert.rejects(call('Mark', args));
    }
    await assert.rejects(call('Batch', { items: '[' }), /JSON/);
    await assert.rejects(call('Batch', { items: Array(101).fill({seq: 3}) }), /100/);
    const archive = path.resolve(path.dirname(history), '../../archived-topics');
    await fs.mkdir(archive);
    await fs.rename(path.dirname(history), path.join(archive, 't'));
    await fs.writeFile(config, JSON.stringify({ name: 'A', topics: [], archivedTopics: [{ id: 't' }] }));
    await assert.rejects(call('Mark', {seq: 3}), {code: 'TOPIC_ARCHIVED'});
    await assert.rejects(fs.stat(file), {code: 'ENOENT'});
    assert.deepEqual(await fs.readdir(path.join(archive, 't')), ['history.json']);
});