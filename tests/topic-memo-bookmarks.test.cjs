'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { executeTopicMemo } = require('../VCPDistributedServer/Plugin/TopicMemo/TopicMemo');

test('TopicMemo bookmarks use unique question IDs and keep effective seq', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-bookmarks-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (rel, data) => {
        const file = path.join(root, rel);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(data));
    };
    const dir = 'UserData/a/topics/t/';
    await write('Agents/a/config.json', { name: 'A', topics: [{ id: 't', name: 'T' }] });
    const colors = ['#FF647C', '#ffa34d', '#ffd34d', '#42d6a4', '#55aaff', '#bb91ff'];
    const rows = colors.map((color, i) => ({ id: `q${i}`, role: 'user', content: `text${i}` }));
    const duplicate = { role: 'user', id: 'dup', content: 'wrong' };
    await write(dir + 'history.json', [
        { role: 'user', isThinking: true, content: 'pending' },
        { role: 'assistant', id: 'ans', content: 'reply' },
        { role: 'user', content: '<!-- VCP_TOOL_PAYLOAD -->hidden' },
        ...rows, duplicate, duplicate,
    ]);
    const run = (bookmarks, opts = {}) => executeTopicMemo({
        topic_id: 't', command: 'OutlineTopic', bookmarks, ...opts,
    }, { vchatDataDir: root });
    assert.match(await run('all'), /命中 0 条/);
    const marks = Object.fromEntries(colors.map((color, i) => [`q${i}`, { color }]));
    marks.q2.note = 'decision';
    marks.dup = marks.ans = marks.missing = marks.q0;
    const file = dir + 'bookmarks.json';
    await write(file, { version: 1, marks });
    const before = await fs.readFile(path.join(root, file), 'utf8');
    const list = await run('all');
    assert.match(list, /命中 6 条/);
    assert.match(list, /3 个书签无法唯一定位/);
    assert.doesNotMatch(list, /wrong|reply|hidden/);
    for (const [i, name] of [...'红橙金绿蓝紫'].entries()) {
        const one = await run(name);
        assert.match(one, /命中 1 条/);
        assert.ok(one.includes(`#${i + 2} | ${name}`));
    }
    assert.match(await run('金'), /说明：decision/);
    assert.match(await run('全部', { limit: 2 }), /续查同色：startSeq=4/);
    assert.match(await run('all', { startSeq: 4, endSeq: 4 }), /命中 1 条/);
    const body = await run('#FFD34D', { command: 'GetTopicContent' });
    assert.match(body, /\[#4\] .*\ntext2/);
    assert.doesNotMatch(body, /text[01]|text[3-5]/);
    await assert.rejects(run('未知'), /bookmarks/);
    assert.equal(await fs.readFile(path.join(root, file), 'utf8'), before);
    await write(file, { version: 2, marks });
    await assert.rejects(run('all'), /书签格式/);
    assert.match(await run(undefined), /话题大纲/);
    assert.match(await run(undefined, { command: 'GetTopicContent', startSeq: 4, endSeq: 4 }), /\[#4\] .*\ntext2/);
});
