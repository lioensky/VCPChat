import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fsExtra from 'fs-extra';
import trustedSenderFixture from './helpers/trusted-main-sender.cjs';
import sideChatHandlers from '../modules/ipc/sideChatHandlers.js';
import historyMutationQueueModule from '../modules/services/historyMutationQueue.js';

const { HistoryMutationQueue } = historyMutationQueueModule;
const require = createRequire(import.meta.url);

async function setupSideChatWithQueue(t, { withQueue = true } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-sidechat-activity-'));
    const events = [];
    const queue = withQueue
        ? new HistoryMutationQueue({ userDataDir: root, onActivity: e => events.push(e) })
        : null;
    t.after(async () => {
        await queue?.dispose?.();
        await fs.rm(root, { recursive: true, force: true });
    });
    const trusted = trustedSenderFixture.createTrustedMainSender();
    const handlers = new Map();
    sideChatHandlers.initialize({
        USER_DATA_DIR: root,
        historyMutationQueue: queue || undefined,
        getMainWindow: () => trusted.mainWindow,
        ipcMain: { handle: (c, h) => handlers.set(c, h), removeHandler() {} },
    });
    const call = (channel, ...args) => handlers.get(channel)(trusted.event, ...args);
    return { root, queue, events, call };
}

async function bindSideChat(call, { agentId, parentTopicId, childTopicId, forkFromTopicId = null, rootTopicId = childTopicId, depth = 0 }) {
    const res = await call('side-chat:save-metadata', {
        parent: { itemType: 'agent', itemId: agentId, topicId: parentTopicId },
        child: { itemType: 'agent', itemId: agentId, topicId: childTopicId },
        title: `branch-${childTopicId}`,
        contextMode: 'parent-snapshot',
        rootTopicId,
        forkFromTopicId,
        depth,
    });
    assert.equal(res.success, true);
}

test('deleting an active side chat rolls back parent topic activity and keeps exact IPC return shape', async t => {
    const { queue, events, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-del';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000 },
    ]);

    const sideA = await call('side-chat:create-child', agentId);
    const sideB = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: sideA.topicId });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: sideB.topicId });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideA.topicId }, [
        { role: 'assistant', timestamp: 5000 },
    ]);
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideB.topicId }, [
        { role: 'assistant', timestamp: 3000 },
    ]);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 5000 });

    // 删除最活跃的 sideA：严格保持返回值结构，并准确回退到 sideB 的 3000
    events.length = 0;
    const delA = await call('side-chat:delete-child', agentId, sideA.topicId);
    assert.deepEqual(delA, { success: true, removed: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 3000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 3000]]);

    // 再删 sideB：准确回退到主话题自己的 1000
    events.length = 0;
    const delB = await call('side-chat:delete-child', agentId, sideB.topicId);
    assert.deepEqual(delB, { success: true, removed: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1000]]);
});

test('cascading delete rolls back parent activity even when deepest fractal branch was newest', async t => {
    const { queue, events, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-cascade';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1500 },
    ]);

    const rootSide = await call('side-chat:create-child', agentId);
    const midSide = await call('side-chat:create-child', agentId);
    const leafSide = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: rootSide.topicId, depth: 0 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: midSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: rootSide.topicId, depth: 1 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: leafSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: midSide.topicId, depth: 2 });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: leafSide.topicId }, [
        { role: 'user', timestamp: 9000 },
    ]);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 9000 });

    events.length = 0;
    const res = await call('side-chat:delete-child', agentId, rootSide.topicId);
    assert.deepEqual(res, { success: true, removed: true, cascaded: 2 });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1500 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1500]]);
});

test('CASCADE_PARTIAL_FAILED after removing a hotter descendant still invalidates cache and refreshes parent activity', async t => {
    const { root, queue, events, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-partial';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000 },
    ]);

    const rootSide = await call('side-chat:create-child', agentId);
    const midSide = await call('side-chat:create-child', agentId);
    const leafSide = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: rootSide.topicId, depth: 0 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: midSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: rootSide.topicId, depth: 1 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: leafSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: midSide.topicId, depth: 2 });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: midSide.topicId }, [
        { role: 'user', timestamp: 4000 },
    ]);
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: leafSide.topicId }, [
        { role: 'user', timestamp: 9500 },
    ]);
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 9500]]);

    // 后序删除先删 leafSide（9500），再删 midSide 时注入失败
    const midDir = path.join(root, agentId, 'topics', midSide.topicId);
    const originalRm = fsExtra.promises.rm;
    let failedOnMid = false;
    fsExtra.promises.rm = async (target, options) => {
        if (!failedOnMid && path.dirname(String(target)) === midDir) {
            failedOnMid = true;
            throw new Error('INJECTED_MID_FAIL');
        }
        return originalRm(target, options);
    };

    events.length = 0;
    let partialRes;
    try {
        partialRes = await call('side-chat:delete-child', agentId, rootSide.topicId);
    } finally {
        fsExtra.promises.rm = originalRm;
    }

    assert.equal(failedOnMid, true);
    assert.equal(partialRes.success, false);
    assert.equal(partialRes.error, 'CASCADE_PARTIAL_FAILED');
    assert.equal(partialRes.cascaded, 1);
    assert.equal(partialRes.failed[0].topicId, midSide.topicId);
    // leafSide 已被删，父话题活跃时间应已回退到存活的 midSide（4000）
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 4000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 4000]]);
});

test('refreshTopicActivity failure never breaks side-chat:delete-child IPC response', async t => {
    const { queue, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-refresh-err';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);
    const side = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: side.topicId });

    queue.refreshTopicActivity = async () => {
        throw new Error('REFRESH_BOOM');
    };
    const res = await call('side-chat:delete-child', agentId, side.topicId);
    assert.deepEqual(res, { success: true, removed: true });
});

test('cascading delete-child and runOwner running concurrently across flat run() locks never deadlock', async t => {
    const { root, queue, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-owner-race';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);
    const rootSide = await call('side-chat:create-child', agentId);
    const childSide = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: rootSide.topicId, depth: 0 });
    await bindSideChat(call, {
        agentId,
        parentTopicId: parentId,
        childTopicId: childSide.topicId,
        rootTopicId: rootSide.topicId,
        forkFromTopicId: rootSide.topicId,
        depth: 1,
    });
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: childSide.topicId }, [{ role: 'user', timestamp: 3000 }]);

    // 在 childSide 上先放一个阻塞任务，保证 delete-child 的第一把扁平锁与 runOwner 真正排队交错
    let releaseBlocker;
    const blockerGate = new Promise(resolve => { releaseBlocker = resolve; });
    let blockerEntered;
    const blockerReady = new Promise(resolve => { blockerEntered = resolve; });
    const blocker = queue.run({ itemId: agentId, itemType: 'agent', topicId: childSide.topicId }, async () => {
        blockerEntered();
        await blockerGate;
    });
    await blockerReady;

    // 确定性门闩：等 delete-child 真正进入 childSide 的扁平写锁队列后，再挂上 runOwner 屏障
    const origRun = queue.run.bind(queue);
    let resolveDeleteQueued;
    const deleteQueued = new Promise(resolve => { resolveDeleteQueued = resolve; });
    queue.run = (desc, op) => {
        const result = origRun(desc, op);
        if (desc?.topicId === childSide.topicId) resolveDeleteQueued();
        return result;
    };

    const deletePromise = call('side-chat:delete-child', agentId, rootSide.topicId);
    await deleteQueued;
    queue.run = origRun;
    const ownerPromise = queue.runOwner(agentId, async () => {
        await fs.rm(path.join(root, agentId), { recursive: true, force: true });
    });
    releaseBlocker();

    const [, deleteRes] = await Promise.all([blocker, deletePromise, ownerPromise]);
    assert.equal(deleteRes.success, true);
    await assert.rejects(fs.stat(path.join(root, agentId)), { code: 'ENOENT' });
});

test('sideChatHandlers degrades cleanly without historyMutationQueue and supports manual sidechat_1 directories', async t => {
    const { root, call } = await setupSideChatWithQueue(t, { withQueue: false });
    const dir = path.join(root, 'agent-noq', 'topics', 'sidechat_1');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'history.json'), JSON.stringify([{ role: 'user', timestamp: 5000 }]));
    await fs.writeFile(path.join(dir, 'sidechat-child.json'), JSON.stringify({
        schemaVersion: 1,
        ephemeral: true,
        agentId: 'agent-noq',
        topicId: 'sidechat_1',
        parentTopicId: 'topic-parent',
    }));

    const res = await call('side-chat:delete-child', 'agent-noq', 'sidechat_1');
    assert.deepEqual(res, { success: true, removed: true });
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
});

test('chatHandlers delete-topic forwards historyMutationQueue to removeSideChatChildrenOfParent without reviving deleted parent', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-chat-del-parent-sidechat-'));
    const userDataDir = path.join(root, 'UserData');
    const agentDir = path.join(root, 'Agent');
    const events = [];
    const queue = new HistoryMutationQueue({ userDataDir, onActivity: e => events.push(e) });
    t.after(async () => {
        await queue.dispose();
        await fs.rm(root, { recursive: true, force: true });
    });

    const handlers = new Map();
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), removeHandler() {}, on() {} };
    const mainFrame = { url: pathToFileURL(path.resolve('main.html')).href, detached: false };
    const sender = { isDestroyed: () => false, mainFrame, getType: () => 'window', getURL: () => mainFrame.url };

    sideChatHandlers.initialize({
        USER_DATA_DIR: userDataDir,
        historyMutationQueue: queue,
        ipcMain,
        mainWindow: { isDestroyed: () => false, webContents: sender },
    });

    const agentId = 'agent_del_parent';
    const parentId = 'topic_parent_del';
    const keptParentId = 'topic_parent_keep';
    let agentConfig = {
        id: agentId,
        topics: [
            { id: parentId, name: 'Parent To Delete', createdAt: 1000 },
            { id: keptParentId, name: 'Kept Parent', createdAt: 2000 },
        ],
    };
    const agentConfigManager = {
        async readAgentConfig() {
            return agentConfig;
        },
        async updateAgentConfig(_id, updater, { afterWrite } = {}) {
            agentConfig = updater(agentConfig);
            if (afterWrite) await afterWrite();
            return agentConfig;
        },
    };

    const chatHandlersUrl = new URL('../modules/ipc/chatHandlers.js', import.meta.url);
    const chatRequire = createRequire(chatHandlersUrl);
    const source = await fs.readFile(chatHandlersUrl, 'utf8');
    const mod = { exports: {} };
    const overrides = new Map([
        ['electron', { ipcMain, dialog: {}, BrowserWindow: {} }],
        ['fs-extra', fsExtra],
        ['../services/attachmentDialogState', {}],
        ['../../Groupmodules/topicTitleManager', {}],
        ['../services/historyMutationQueue', { HistoryMutationQueue, conversationKey: chatRequire('../services/historyMutationQueue').conversationKey }],
        ['./workspaceHandlers', {}],
        ['./sideChatHandlers', sideChatHandlers],
    ]);
    vm.runInNewContext('(function(require,module,exports){' + source + '\n})', {
        console: { log() {}, warn() {}, error() {} },
        TextDecoder,
        URL,
        fetch,
        AbortSignal,
    })(name => (overrides.has(name) ? overrides.get(name) : chatRequire(name)), mod, mod.exports);

    mod.exports.initialize(null, {
        USER_DATA_DIR: userDataDir,
        AGENT_DIR: agentDir,
        APP_DATA_ROOT_IN_PROJECT: root,
        agentConfigManager,
        historyMutationQueue: queue,
    });

    const call = (name, ...args) => handlers.get(name)({ sender, senderFrame: mainFrame }, ...args);

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);
    const side = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: side.topicId });
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: side.topicId }, [{ role: 'assistant', timestamp: 6000 }]);

    // 预热缓存以验证删父话题后子侧聊缓存一并被清空
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 6000]]);
    assert.ok(queue.activityCache.size >= 2);

    // 验证 removeSideChatChildrenOfParent 确实拿到 historyMutationQueue 并串行等待侧聊队列
    let queueRunCount = 0;
    const origRun = queue.run.bind(queue);
    queue.run = (desc, op) => {
        if (desc.topicId === side.topicId) queueRunCount += 1;
        return origRun(desc, op);
    };

    events.length = 0;
    const delRes = await call('delete-topic', agentId, parentId);
    assert.equal(delRes.success, true);
    assert.equal(queueRunCount, 1, 'removeSideChatChildrenOfParent must serialize child removal via historyMutationQueue.run');
    assert.equal(events.length, 0, 'deleting parent topic must not emit parent activity revival events');
    await assert.rejects(fs.stat(path.join(userDataDir, agentId, 'topics', side.topicId)), { code: 'ENOENT' });
    assert.equal(queue.activityCache.size, 0, 'child and parent activityCache entries must be cleared');
});

test('missing marker.parentTopicId falls back to sidechat-metadata.json in both delete-child and removeSideChatChildrenOfParent', async t => {
    const { root, queue, events, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-meta-fallback';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);

    const createFallbackChild = async (topicId, timestamp) => {
        const dir = path.join(root, agentId, 'topics', topicId);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'sidechat-child.json'), JSON.stringify({
            schemaVersion: 1,
            ephemeral: true,
            agentId,
            topicId,
            parentTopicId: null,
            createdAt: Date.now(),
        }));
        await fs.writeFile(path.join(dir, 'sidechat-metadata.json'), JSON.stringify({
            schemaVersion: 1,
            parent: { itemType: 'agent', itemId: agentId, topicId: parentId },
            child: { itemType: 'agent', itemId: agentId, topicId },
        }));
        await fs.writeFile(path.join(dir, 'history.json'), JSON.stringify([
            { role: 'assistant', timestamp },
        ]));
        return dir;
    };

    const childAId = 'sidechat_1700000000501_fb0001';
    const childBId = 'sidechat_1700000000502_fb0002';
    const childADir = await createFallbackChild(childAId, 8000);
    const childBDir = await createFallbackChild(childBId, 4000);

    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 8000]]);

    // 1. delete-child 通过 metadata 回退识别归属，删除 childA 后准确回退父话题活跃时间到 childB (4000)
    events.length = 0;
    const delA = await call('side-chat:delete-child', agentId, childAId);
    assert.deepEqual(delA, { success: true, removed: true });
    await assert.rejects(fs.stat(childADir), { code: 'ENOENT' });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 4000 });

    // 2. removeSideChatChildrenOfParent 同样通过 metadata 回退清理 childB 并清缓存
    const cacheKeyOf = filePath => {
        const resolved = path.resolve(filePath);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const childBHistoryKey = cacheKeyOf(path.join(childBDir, 'history.json'));
    assert.equal(queue.activityCache.has(childBHistoryKey), true, 'childB history should be cached before removal');
    const removedCount = await sideChatHandlers.removeSideChatChildrenOfParent({
        USER_DATA_DIR: root,
        agentId,
        parentTopicId: parentId,
        historyMutationQueue: queue,
    });
    assert.equal(removedCount, 1);
    await assert.rejects(fs.stat(childBDir), { code: 'ENOENT' });
    assert.equal(queue.activityCache.has(childBHistoryKey), false, 'childB activityCache entry must be cleared after removal');
});

test('root delete-child half-removal error still clears cache and refreshes parent activity after create-snapshot binding', async t => {
    const { root, queue, events, call } = await setupSideChatWithQueue(t);
    const agentId = 'agent-root-half-rm';
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000 },
    ]);

    const side = await call('side-chat:create-child', agentId);
    assert.equal(side.success, true);

    // 通过 create-snapshot 原子绑定 parentTopicId，验证 marker 已落盘且无临时文件残留
    const snapRes = await call('side-chat:create-snapshot', agentId, parentId, side.topicId);
    assert.equal(snapRes.success, true);
    const sideDir = path.join(root, agentId, 'topics', side.topicId);
    const markerAfterSnap = await fsExtra.readJson(path.join(sideDir, 'sidechat-child.json'));
    assert.equal(markerAfterSnap.parentTopicId, parentId);
    const dirEntries = await fs.readdir(sideDir);
    assert.equal(dirEntries.some(name => name.endsWith('.tmp')), false);

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: side.topicId }, [
        { role: 'assistant', timestamp: 7000 },
    ]);
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 7000]]);

    const cacheKeyOf = filePath => {
        const resolved = path.resolve(filePath);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const sideHistoryKey = cacheKeyOf(path.join(sideDir, 'history.json'));
    assert.equal(queue.activityCache.has(sideHistoryKey), true);

    // 模拟根删除半删失败：history.json 已删，删到 sidechat-child.json 时抛错
    const originalRm = fsExtra.promises.rm;
    let injectedFailure = false;
    fsExtra.promises.rm = async (target, options) => {
        if (!injectedFailure && path.resolve(String(target)) === path.resolve(sideDir, 'sidechat-child.json')) {
            injectedFailure = true;
            throw new Error('INJECTED_ROOT_HALF_REMOVE');
        }
        return originalRm(target, options);
    };

    events.length = 0;
    let delRes;
    try {
        delRes = await call('side-chat:delete-child', agentId, side.topicId);
    } finally {
        fsExtra.promises.rm = originalRm;
    }

    assert.equal(injectedFailure, true);
    assert.deepEqual(delRes, { success: false, error: 'INJECTED_ROOT_HALF_REMOVE' });
    // 内层 finally 已清掉侧聊缓存，外层 finally 已刷新父话题活跃时间回退到主话题 (1000)
    assert.equal(queue.activityCache.has(sideHistoryKey), false);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1000]]);
});
