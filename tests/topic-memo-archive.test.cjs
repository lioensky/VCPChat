'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { executeTopicMemo } = require('../VCPDistributedServer/Plugin/TopicMemo/TopicMemo');

test('TopicMemo resolves archived IDs for reading, never for another explicit owner or active enumeration', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-topic-memo-archive-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (file, value) => {
        const target = path.join(root, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, JSON.stringify(value));
    };
    await write('Agents/owner/config.json', { name: 'Owner', topics: [], archivedTopics: [{ id: 'archived', name: 'Archived' }] });
    await write('AgentGroups/other/config.json', { name: 'Other', topics: [] });
    await write('UserData/owner/archived-topics/archived/history.json', [{ role: 'user', content: 'original archived message' }]);
    const run = args => executeTopicMemo(args, { vchatDataDir: root });
    assert.match(await run({ command: 'GetTopicContent', topic_id: 'archived' }), /original archived message/);
    assert.match(await run({ command: 'GetTopicContent', topic_id: 'archived', maid: 'OtherCallerMaid' }), /original archived message/);
    assert.match(await run({ command: 'ListTopics', maid: 'Owner' }), /暂无任何话题/);
    await assert.rejects(run({ command: 'GetTopicContent', topic_id: 'archived', group: 'Other' }), /不属于指定归属/);
    await write('AgentGroups/owner/config.json', { name: 'Collision', topics: [] });
    await assert.rejects(run({ command: 'GetTopicContent', topic_id: 'archived' }), /路径归属冲突/);
});
