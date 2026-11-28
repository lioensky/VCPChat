const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { getGroupchatCast } = require('../modules/services/groupchatCast');

test('groupchat cast ranks distinct Agents by latest nonempty history mtime and returns only identity', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'groupchat-cast-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agents = ['Kerr', 'Nova', 'A', 'B', 'C', 'D', 'E'].map(name => ({
        id: name.toLowerCase(), name, avatarUrl: `file:///${name}.png`, config: { private: true }
    }));
    async function history(id, topic, time, content = '[{"role":"user"}]') {
        const dir = path.join(root, id, 'topics', topic);
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, 'history.json');
        await fs.writeFile(file, content);
        await fs.utimes(file, time, time);
        return file;
    }
    await history('a', 'old', 300);
    await history('a', 'new', 600);
    await history('b', 'older', 200);
    const renamed = await history('b', 'fresh', 500);
    await history('e', 'other', 100);
    await history('c', 'other', 400);
    await history('d', 'other', 300);
    await history('kerr', 'created-empty', 800, '[]\r\n');
    await history('not-an-agent', 'other', 900);
    const snapshot = await getGroupchatCast(agents, root);
    assert.deepEqual(snapshot.recent.map(m => m.id), ['a', 'b', 'c', 'd']);
    assert.deepEqual(snapshot.defaults.map(m => m.name), ['Kerr', 'Nova']);
    assert.deepEqual(snapshot.recent[0], { id: 'a', name: 'A', avatarUrl: 'file:///A.png' });
    await fs.utimes(renamed, 700, 700);
    assert.deepEqual((await getGroupchatCast(agents, root)).recent.map(m => m.id), ['b', 'a', 'c', 'd']);
});
