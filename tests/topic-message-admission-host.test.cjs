'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const os = require('node:os');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');

test('旧排队服务只剩终稿写入口：只认主窗口，只收单聊的完整 assistant 消息，排队入口都已撤掉', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-admission-host-'));
    t.after(() => fs.remove(root));
    const scope = { itemType: 'agent', itemId: 'a', topicId: 'sidechat_1_abc' }; // 辅助对话的历史不经核心
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const file = queue.getHistoryPath(scope.itemId, scope.topicId);
    await fs.outputJson(file, [{ id: 'u1', role: 'user', content: 'q' }, { id: 'a1', role: 'assistant', content: '旧', assistantSegments: [{ content: '旧' }] }]);
    const handlers = new Map();
    const contents = { id: 1, isDestroyed: () => false, send() {} };
    const validated = [];
    const host = await createTopicMessageAdmissionHost({
        historyQueue: queue, validate: async target => { validated.push(target); },
        getMainWindow: () => ({ isDestroyed: () => false, webContents: contents }),
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: channel => handlers.delete(channel) },
    });
    t.after(() => queue.dispose());
    assert.deepEqual([...handlers.keys()], ['topic-admission:persist-assistant']);
    const persist = (sender, ...args) => handlers.get('topic-admission:persist-assistant')({ sender }, ...args);
    assert.equal((await persist({}, scope, { id: 'a2', role: 'assistant', content: 'x' })).code, 'FORBIDDEN');
    for (const bad of [
        [{ ...scope, itemType: 'group' }, { id: 'a2', role: 'assistant', content: 'x' }],
        [scope, { id: 'a2', role: 'user', content: 'x' }],
        [scope, { id: 'a2', role: 'assistant', content: 'x', isThinking: true }],
    ]) assert.equal((await persist(contents, ...bad)).success, false);
    assert.equal((await persist(contents, scope, { id: 'u1', role: 'assistant', content: 'x' })).success, false, '标识撞上用户消息');
    assert.equal((await persist(contents, scope, { id: 'a1', role: 'assistant', content: '新' })).success, true);
    assert.equal((await persist(contents, scope, { id: 'a2', role: 'assistant', content: '续' })).success, true);
    assert.deepEqual(await fs.readJson(file), [
        { id: 'u1', role: 'user', content: 'q' }, { id: 'a1', role: 'assistant', content: '新' }, { id: 'a2', role: 'assistant', content: '续' },
    ]);
    assert.equal(validated.length, 3);
    // 给旧流式通道看的排队恒为空
    const seen = [];
    host.service.subscribe(list => seen.push(list))();
    assert.deepEqual([seen, host.service.queuePreview(scope)], [[[]], []]);
    await host.dispose();
    assert.equal(handlers.size, 0);
});
