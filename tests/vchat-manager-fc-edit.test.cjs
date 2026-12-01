const test = require('node:test');
const assert = require('node:assert/strict');
const { replaceCallArray } = require('../VchatManager/fc-edit.cjs');

const call = id => ({ id, type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"DailyNote"}' } });
const receipt = { content: 'receipt and role delimiters', receipt: true };
const message = { id: 'm', role: 'assistant', content: 'before' + receipt.content, assistantSegments: [
    { content: 'before' }, { tool_calls: [call('a'), call('b')] }, receipt, { tool_calls: [call('c')] },
] };

test('FC editor replaces only the selected call array in submitted order', () => {
    const calls = [call('b'), { ...call('a'), extra: true, function: { name: 'vcptools', arguments: '{"command":"update"}' } }];
    const next = replaceCallArray(message, 1, JSON.stringify(calls));
    assert.deepEqual(next.assistantSegments[1].tool_calls, calls);
    assert.equal(next.assistantSegments[2], receipt);
    assert.equal(next.assistantSegments[3], message.assistantSegments[3]);
    assert.equal(next.content, message.content);
    assert.equal(message.assistantSegments[1].tool_calls[0].id, 'a');
});

test('empty array drops only the now-empty call segment', () => {
    const next = replaceCallArray(message, 1, '[]');
    assert.deepEqual(next.assistantSegments, [message.assistantSegments[0], receipt, message.assistantSegments[3]]);
    const mixed = { ...message, assistantSegments: [{ content: 'before', tool_calls: [call('a')] }, receipt] };
    assert.deepEqual(replaceCallArray(mixed, 0, '[]').assistantSegments, [{ content: 'before' }, receipt]);
});

test('rejects non-array, structurally invalid calls, duplicate IDs and wrong segment', () => {
    for (const source of ['{', '{}', '[null]', JSON.stringify([call('c')]), JSON.stringify([call('a'), call('a')]),
        JSON.stringify([{ ...call('a'), function: { name: 'vcptools', arguments: {} } }])]) {
        assert.throws(() => replaceCallArray(message, 1, source));
    }
    assert.throws(() => replaceCallArray(message, 2, '[]'));
});

test('Manager history IPC changes one array on disk and rejects a stale snapshot', async t => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const { tmpdir } = require('node:os');
    const { runInNewContext } = require('node:vm');
    const root = await fs.mkdtemp(path.join(tmpdir(), 'vchat-fc-edit-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const relative = 'AppData/UserData/agent/topics/topic/history.json';
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const neighbor = { id: 'other', role: 'user', content: 'untouched' };
    await fs.writeFile(file, JSON.stringify([message, neighbor]));
    const handlers = new Map();
    const main = await fs.readFile(path.join(__dirname, '../VchatManager/main.js'), 'utf8');
    runInNewContext(main, {
        __dirname: path.join(root, 'VchatManager'),
        require: name => name === 'electron'
            ? { app: { whenReady: () => ({ then() {} }), on() {} }, ipcMain: { handle: (key, fn) => handlers.set(key, fn) } }
            : name === './fc-edit.cjs' ? { replaceCallArray } : require(name),
    });
    const edit = handlers.get('history:edit-fc');
    const snapshot = JSON.stringify(message);
    const result = await edit(null, relative, message.id, snapshot, 1, '[]');
    assert.equal(result.success, true, result.error);
    const saved = await fs.readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(saved), [replaceCallArray(message, 1, '[]'), neighbor]);
    const stale = await edit(null, relative, message.id, snapshot, 1, '[]');
    assert.equal(stale.success, false);
    assert.match(stale.error, /changed on disk/);
    assert.equal(await fs.readFile(file, 'utf8'), saved);
    assert.deepEqual(await fs.readdir(path.dirname(file)), ['history.json']);
});
