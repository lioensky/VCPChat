'use strict';

// 插件发来的心流锁命令：启停、提示词、状态在主进程直接做（不需要窗口）；读写输入框的才转给窗口。
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

function load() {
    const original = Module._load;
    Module._load = function (request, ...rest) {
        if (request === 'electron') return { ipcMain: { on() {}, handle() {} } };
        return original.call(this, request, ...rest);
    };
    try {
        delete require.cache[require.resolve('../modules/ipc/desktopRemoteHandlers')];
        return require('../modules/ipc/desktopRemoteHandlers');
    } finally {
        Module._load = original;
    }
}

function fakeFlowlock() {
    const calls = [];
    const sessions = new Map();
    return {
        calls, sessions,
        start: async (agentId, topicId, options) => { calls.push(['start', agentId, topicId, options]); sessions.set(agentId, { agentId, topicId, status: 'active', activeMessageId: 'm', round: 2 }); },
        stop: async agentId => { calls.push(['stop', agentId]); sessions.delete(agentId); },
        setCustomPrompt: (agentId, prompt) => calls.push(['prompt', agentId, prompt]),
        getSession: agentId => sessions.get(agentId) || null,
        snapshot: () => [...sessions.values()],
    };
}

test('启停、提示词、状态不需要窗口；没带 agentId 时用主窗口正在看的助手', async () => {
    const handlers = load();
    const flowlock = fakeFlowlock();
    let viewing = null;
    handlers.useFlowlock(flowlock, () => viewing);
    const quiet = console.log; const quietError = console.error;
    console.log = () => {}; console.error = () => {};
    try {
        // 没有窗口、也没说是谁：明确失败，不猜
        const unknown = await handlers.handleFlowlockControl({ command: 'start', topicId: 't1' });
        assert.deepEqual(unknown, { status: 'error', message: 'Missing agentId or topicId for start command' });

        const started = await handlers.handleFlowlockControl({ command: 'start', agentId: 'a1', topicId: 't1' });
        assert.equal(started.status, 'success');
        assert.deepEqual(flowlock.calls, [['start', 'a1', 't1', { startImmediately: false }]]);

        const status = await handlers.handleFlowlockControl({ command: 'status', agentId: 'a1' });
        assert.equal(status.flowlockStatus.isActive, true);
        assert.equal(status.flowlockStatus.isProcessing, true);
        assert.deepEqual(status.flowlockStatus.activeAgents.map(item => [item.agentId, item.topicId, item.round]), [['a1', 't1', 2]]);
        assert.equal((await handlers.handleFlowlockControl({ command: 'status' })).flowlockStatus.isActive, false);

        viewing = { ownerType: 'agent', ownerId: 'a1', topicId: 't1' };
        await handlers.handleFlowlockControl({ command: 'promptee', prompt: '接着查' });
        await handlers.handleFlowlockControl({ command: 'stop' });
        assert.deepEqual(flowlock.calls.slice(1), [['prompt', 'a1', '接着查'], ['stop', 'a1']]);
        // 正在看群聊时不拿群当助手
        viewing = { ownerType: 'group', ownerId: 'g1', topicId: 't' };
        assert.equal((await handlers.handleFlowlockControl({ command: 'stop' })).status, 'error');

        // 读写输入框的命令仍然要窗口
        assert.deepEqual(await handlers.handleFlowlockControl({ command: 'clear' }), { status: 'error', message: 'Main window is not available.' });
    } finally {
        console.log = quiet; console.error = quietError;
    }
});
