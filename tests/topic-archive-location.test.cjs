'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { locateTopic, topicPaths } = require('../modules/services/topicArchiveLocation');

const scope = { itemType: 'agent', itemId: 'owner', topicId: 'topic' };
const topic = { id: 'topic' };
async function fixture(t, config) {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-archive-location-'));
    t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
    return { dirs: topicPaths(userDataDir, scope), locate: intent => locateTopic({ userDataDir, scope, config, intent }) };
}

test('an archived index resolves reads under the original ID and rejects writes', async t => {
    const { dirs, locate } = await fixture(t, { topics: [], archivedTopics: [topic] });
    await fs.mkdir(dirs.archive, { recursive: true });
    assert.deepEqual(await locate('read'), { location: 'archive', topic, historyPath: path.join(dirs.archive, 'history.json') });
    await assert.rejects(locate('write'), { code: 'TOPIC_ARCHIVED' });
    await assert.rejects(fs.stat(dirs.active), { code: 'ENOENT' });
});

test('orphan archive blocks writes before index repair', async t => {
    const { dirs, locate } = await fixture(t, { topics: [] });
    await assert.rejects(locate('read'), { code: 'TOPIC_NOT_FOUND' });
    await fs.mkdir(dirs.archive, { recursive: true });
    await assert.rejects(locate('write'), { code: 'TOPIC_ARCHIVED' });
    await assert.rejects(locate('read'), { code: 'TOPIC_LOCATION_CONFLICT' });
});

test('move in flight and duplicate directories fail closed', async t => {
    const { dirs, locate } = await fixture(t, { topics: [topic], archivedTopics: [] });
    assert.equal((await locate('write')).location, 'active');
    await fs.mkdir(dirs.archive, { recursive: true });
    await assert.rejects(locate('read'), { code: 'TOPIC_LOCATION_CONFLICT' });
    await fs.mkdir(dirs.active, { recursive: true });
    await assert.rejects(locate('write'), { code: 'TOPIC_LOCATION_CONFLICT' });
});

test('invalid segments, unknown enum and side chats are not archive scopes', () => {
    for (const invalid of [{ itemId: '..' }, { itemType: 'ghost' }, { topicId: 'sidechat_10_ab' }]) {
        assert.throws(() => topicPaths(os.tmpdir(), { ...scope, ...invalid }));
    }
});

const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTopicConversationResolver } = require('../modules/services/topicConversationResolver');

test('the desktop resolver can read archives explicitly, while delivery and late writes cannot recreate regular history', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-archive-writer-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const userDataDir = path.join(root, 'UserData');
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'AgentGroups');
    const configDir = path.join(agentDir, scope.itemId);
    const dirs = topicPaths(userDataDir, scope);
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(dirs.archive, { recursive: true });
    await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify({ topics: [], archivedTopics: [topic] }));
    await fs.writeFile(path.join(dirs.archive, 'history.json'), '[]');
    const resolver = createTopicConversationResolver({ userDataDir, agentDir, groupDir });
    const queue = new HistoryMutationQueue({ userDataDir });
    assert.equal((await resolver.resolve({ topicId: scope.topicId }, { intent: 'read' })).location, 'archive');
    await assert.rejects(resolver.resolve(scope), { code: 'TOPIC_ARCHIVED' });
    await assert.rejects(queue.replace(scope, []), { code: 'TOPIC_ARCHIVED' });
    await assert.rejects(fs.stat(dirs.active), { code: 'ENOENT' });
    const journalDir = path.join(userDataDir, scope.itemId, 'topic-archive-intents');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(path.join(journalDir, `${scope.topicId}.json`), '{}');
    await fs.rename(dirs.archive, dirs.active).catch(async error => {
        if (error.code !== 'ENOENT') throw error;
        await fs.mkdir(path.dirname(dirs.active), { recursive: true });
        await fs.rename(dirs.archive, dirs.active);
    });
    await assert.rejects(queue.replace(scope, [{ role: 'user', content: 'too early' }]), { code: 'TOPIC_ARCHIVE_PENDING' });
    assert.equal(await fs.readFile(path.join(dirs.active, 'history.json'), 'utf8'), '[]');
});
