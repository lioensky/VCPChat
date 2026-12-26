import test from 'node:test';
import assert from 'node:assert/strict';
import { createMainChatFlowlockOwner } from '../modules/renderer/mainChatFlowlockOwner.js';

// 这里只剩读写输入框的命令；心流锁的启停、提示词、状态在主进程答复（tests/desktop-remote-flowlock.test.cjs）。
test('Flowlock owner handles composer commands and isolates response failures', async () => {
    let callback;
    const responses = [];
    const input = { value: 'abc abc' };
    const owner = createMainChatFlowlockOwner({
        subscriptions: { command: cb => { callback = cb; return () => {}; } },
        messageInput: input, reportError() {},
        sendResponse: (_data, result) => { responses.push(result); if (result.command === 'get') throw Error('sink'); },
    });
    owner.mount();
    await callback({ requestId: '1', command: 'remove', target: 'abc' });
    assert.equal(input.value, ' ');
    await callback({ requestId: '2', command: 'prompter', promptSource: '桌面' });
    assert.equal(input.value, '  [来自: 桌面]');
    await callback({ requestId: '3', command: 'edit', oldText: '桌面', newText: '插件' });
    await callback({ requestId: '4', command: 'get' });
    assert.deepEqual(responses.at(-1), { command: 'get', success: true, content: '  [来自: 插件]' });
    await callback({ requestId: '5', command: 'clear' });
    assert.equal(input.value, '');
    // 启停与状态不在窗口里处理：主进程不会把它们转过来，转来了也只答复不认识
    for (const command of ['start', 'stop', 'promptee', 'status', 'unknown']) {
        await callback({ requestId: `x-${command}`, command });
        assert.equal(responses.at(-1).success, false, command);
    }
});

test('Flowlock owner ignores late callbacks after dispose', async () => {
    let callback; let disposed = false; let count = 0;
    const owner = createMainChatFlowlockOwner({
        subscriptions: { command: cb => { callback = cb; return () => { disposed = true; }; } },
        sendResponse: () => { count++; },
    });
    owner.mount();
    await owner.dispose();
    await callback({ requestId: 'late', command: 'get' });
    assert.equal(disposed, true);
    assert.equal(count, 0);
});
