'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTopicArchiveHost } = require('../modules/services/topicArchiveHost');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');

const scope = { itemType: 'group', itemId: 'group-1', topicId: 'topic-1' };

test('host refuses incompatible coordinators and replays only its real owner journal', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-archive-host-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'AgentGroups');
    const userDataDir = path.join(root, 'UserData');
    const configFile = path.join(groupDir, scope.itemId, 'config.json');
    const historyRoot = path.join(userDataDir, scope.itemId);
    const active = path.join(historyRoot, 'topics', scope.topicId);
    const archive = path.join(historyRoot, 'archived-topics', scope.topicId);
    const journalDir = path.join(historyRoot, 'topic-archive-intents');
    const journal = path.join(journalDir, `${scope.topicId}.json`);
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    await fs.mkdir(active, { recursive: true });
    await fs.writeFile(path.join(active, 'history.json'), '[]');
    const marker = { note: 'retain' };
    await fs.writeFile(configFile, JSON.stringify({ mode: 'invite_only', topics: [{ id: scope.topicId, marker }] }));
    let permitted = false;
    const order = [];
    const host = createTopicArchiveHost({ agentDir, groupDir,
        runGroupConfigOperation: async (id, run) => { assert.equal(id, scope.itemId); order.push('config'); return run(); },
        agentConfigManager: { runAgentOperation: () => assert.fail('wrong owner'), writeAgentConfig: () => assert.fail('wrong owner') },
        historyQueue: new HistoryMutationQueue({ userDataDir }),
        admission: { withIdleTopic: async (_scope, run) => { order.push('admission'); return run(); } },
        withExclusiveSync: async (_scope, run) => {
            order.push('sync');
            if (!permitted) throw Object.assign(new Error('incompatible coordinator'), { code: 'TOPIC_ARCHIVE_UNAVAILABLE' });
            return run();
        },
    });
    await assert.rejects(host.move(scope, 'archive'), { code: 'TOPIC_ARCHIVE_UNAVAILABLE' });
    assert.deepEqual(order, ['sync']);
    assert.equal(await fs.readFile(path.join(active, 'history.json'), 'utf8'), '[]');
    permitted = true;
    await fs.mkdir(journalDir, { recursive: true });
    await fs.mkdir(path.dirname(archive), { recursive: true });
    await fs.writeFile(journal, JSON.stringify({ version: 1, id: 'saved', action: 'archive', scope,
        from: 'active', to: 'archive', time: 10, neighbors: {} }));
    await fs.rename(active, archive);
    await fs.writeFile(path.join(journalDir, 'wrong.json'), JSON.stringify({ scope }));
    const { recovered, failures } = await host.recoverPending();
    assert.deepEqual(recovered, [{ ...scope, location: 'archive' }]);
    assert.equal(failures[0].code, 'TOPIC_LOCATION_CONFLICT');
    assert.deepEqual(order, ['sync', 'sync', 'admission', 'config']);
    const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
    assert.deepEqual(config.topics, []);
    assert.deepEqual(config.archivedTopics[0].marker, marker);
    await assert.rejects(fs.stat(journal), { code: 'ENOENT' });
    const colliding = path.join(agentDir, scope.itemId);
    await fs.mkdir(colliding, { recursive: true });
    await fs.writeFile(path.join(colliding, 'config.json'), '{}');
    await assert.rejects(host.move(scope, 'restore'), { code: 'TOPIC_LOCATION_CONFLICT' });
    assert.equal(await fs.readFile(path.join(archive, 'history.json'), 'utf8'), '[]');
});
