const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-history-queue-'));
    const queue = new HistoryMutationQueue({ userDataDir: root });
    t.after(async () => {
        await queue.dispose();
        await fs.remove(root);
    });
    return queue;
}

const descriptor = () => ({ itemId: 'agent-a', itemType: 'agent', topicId: 'topic-a' });

test('concurrent mutations read latest history and retain every append', async t => {
    const queue = await fixture(t);
    await Promise.all(Array.from({ length: 30 }, (_, id) =>
        queue.mutate(descriptor(), history => [...history, { id, content: `message-${id}` }])
    ));
    const history = await queue.read(descriptor());
    assert.deepEqual(history.map(message => message.id), Array.from({ length: 30 }, (_, id) => id));
});

test('replacement freezes both target and nested payload when enqueued', async t => {
    const queue = await fixture(t);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const blocker = queue.run(descriptor(), () => gate);
    const target = descriptor();
    const history = [{ id: 'one', content: { text: 'original' } }];
    const pending = queue.replace(target, history);
    target.itemId = 'agent-b';
    history[0].content.text = 'changed';
    release();
    await blocker;
    await pending;
    assert.equal((await queue.read(descriptor()))[0].content.text, 'original');
    assert.deepEqual(await queue.read(target), []);
});

test('failed mutation does not damage persisted history or poison queue', async t => {
    const queue = await fixture(t);
    await queue.replace(descriptor(), [{ id: 'original' }]);
    await assert.rejects(queue.mutate(descriptor(), history => {
        history.length = 0;
        throw new Error('intent failed');
    }), /intent failed/);
    await queue.mutate(descriptor(), history => [...history, { id: 'next' }]);
    assert.deepEqual((await queue.read(descriptor())).map(message => message.id), ['original', 'next']);
});

test('agent and group aliases of the same physical history share a queue', async t => {
    const queue = await fixture(t);
    await Promise.all([
        queue.mutate(descriptor(), history => [...history, { id: 'agent' }]),
        queue.mutate({ ...descriptor(), itemType: 'group' }, history => [...history, { id: 'group' }])
    ]);
    assert.deepEqual((await queue.read(descriptor())).map(message => message.id), ['agent', 'group']);
});

test('invalid identifiers and item types are rejected before writing', async t => {
    const queue = await fixture(t);
    for (const itemId of ['..', '../escape', 'a\\b', 'C:drive', 'nul', 'trailing.', '']) {
        assert.throws(() => queue.replace({ ...descriptor(), itemId }, []), /Invalid/);
    }
    assert.throws(() => queue.replace({ ...descriptor(), itemType: 'unknown' }, []), /Invalid/);
    assert.throws(() => queue.replace(descriptor(), {}), /array/);
});

test('replace retains explicit deletion semantics and dispose rejects new work', async t => {
    const queue = await fixture(t);
    await queue.replace(descriptor(), [{ id: 'deleted' }]);
    await queue.replace(descriptor(), []);
    assert.deepEqual(await queue.read(descriptor()), []);
    await queue.dispose();
    await assert.rejects(queue.replace(descriptor(), []), /disposed/);
});
test('a deleted side chat child topic is not recreated by a late save', async t => {
    // 父话题被删时子目录已经删掉，流式回复被取消后还会存一次：不能把目录建回来留下孤儿
    const queue = await fixture(t);
    const child = { itemId: 'agent-a', itemType: 'agent', topicId: 'sidechat_1700000000000_abc123' };
    const childDir = path.dirname(queue.getHistoryPath(child.itemId, child.topicId));
    await assert.rejects(queue.replace(child, [{ id: 'late' }]), /SIDE_CHAT_CHILD_DELETED/);
    assert.equal(await fs.pathExists(childDir), false);

    // 还在的子话题照常保存；普通话题第一次保存照常建目录
    await fs.ensureDir(childDir);
    await queue.replace(child, [{ id: 'kept' }]);
    assert.deepEqual(await queue.read(child), [{ id: 'kept' }]);
    await queue.replace(descriptor(), [{ id: 'first' }]);
    assert.deepEqual(await queue.read(descriptor()), [{ id: 'first' }]);
});
test('existing-only mutation queued after deletion cannot resurrect the topic', async t => {
    const queue = await fixture(t);
    const scope = descriptor();
    await queue.replace(scope, [{ id: 'original' }]);
    let unblock;
    const gate = new Promise(resolve => { unblock = resolve; });
    const blocker = queue.run(scope, () => gate);
    const directory = path.dirname(queue.getHistoryPath(scope.itemId, scope.topicId));
    const deletion = queue.run(scope, () => fs.remove(directory));
    let transformed = false;
    const late = queue.mutate(scope, history => {
        transformed = true;
        return [...history, { id: 'late' }];
    }, { requireExisting: true });
    const rejected = assert.rejects(late, /HISTORY_DELETED/);
    unblock();
    await blocker;
    await deletion;
    await rejected;
    assert.equal(transformed, false);
    assert.equal(await fs.pathExists(directory), false);
    // Creation remains explicit through the existing default contract.
    await queue.replace(scope, [{ id: 'new' }]);
    await queue.mutate(scope, history => [...history, { id: 'next' }], { requireExisting: true });
    assert.deepEqual((await queue.read(scope)).map(message => message.id), ['new', 'next']);
});

test('existing-only mutation rechecks after asynchronous transform without creating directories', async t => {
    const queue = await fixture(t);
    const scope = descriptor();
    await queue.replace(scope, [{ id: 'original' }]);
    const directory = path.dirname(queue.getHistoryPath(scope.itemId, scope.topicId));
    await assert.rejects(queue.mutate(scope, async history => {
        await fs.remove(directory);
        return [...history, { id: 'late' }];
    }, { requireExisting: true }), /HISTORY_DELETED/);
    assert.equal(await fs.pathExists(directory), false);
});
test('existing-only replacement queued after deletion cannot recreate history', async t => {
    const queue = await fixture(t);
    const scope = descriptor();
    await queue.replace(scope, [{ id: 'original' }]);
    const directory = path.dirname(queue.getHistoryPath(scope.itemId, scope.topicId));
    const deletion = queue.run(scope, () => fs.remove(directory));
    const late = queue.replace(scope, [{ id: 'late terminal' }], { requireExisting: true });
    const rejected = assert.rejects(late, /HISTORY_DELETED/);
    await deletion;
    await rejected;
    assert.equal(await fs.pathExists(directory), false);
});

test('topic activity comes from persisted conversation timestamps, including old files and deletions', async t => {
    const queue = await fixture(t);
    const target = descriptor();
    const events = [];
    queue.onActivity = event => events.push(event);
    const iso = '2024-08-10T11:00:00.000Z';
    const history = [{ role: 'assistant', timestamp: iso }, { role: 'user', timestamp: 10 },
        { role: 'system', timestamp: Date.now() }, { role: 'assistant', isThinking: true, timestamp: Date.now() }];
    await fs.outputJson(queue.getHistoryPath(target.itemId, target.topicId), history);
    const read = () => queue.getActivityTimes(target.itemId, [target.topicId, 'empty']);
    assert.deepEqual(await read(), [[target.topicId, Date.parse(iso)], ['empty', 0]]);
    assert.equal(events.length, 0);
    await queue.replace(target, [{ role: 'user', timestamp: 10 }]);
    assert.equal(events.at(-1).time, 10);
    assert.deepEqual(await read(), [[target.topicId, 10], ['empty', 0]]);
    await queue.replace(target, []);
    assert.equal(events.at(-1).time, 0);
    await assert.rejects(() => queue.getActivityTimes(target.itemId, ['../invalid']));
});

async function createSideChatDir(root, agentId, topicId, {
    parentTopicId = null,
    history = [],
    metadata = null,
    markerOverride = null,
} = {}) {
    const dir = path.join(root, agentId, 'topics', topicId);
    await fs.ensureDir(dir);
    await fs.writeJson(path.join(dir, 'history.json'), history);
    const marker = markerOverride === undefined ? null : (markerOverride || {
        schemaVersion: 1,
        ephemeral: true,
        agentId,
        topicId,
        parentTopicId,
        createdAt: 1000,
    });
    if (marker !== null) {
        await fs.writeJson(path.join(dir, 'sidechat-child.json'), marker);
    }
    if (metadata !== null) {
        await fs.writeJson(path.join(dir, 'sidechat-metadata.json'), metadata);
    }
    return dir;
}

test('topic activity aggregates main topic, root side chats, fractal branches, and metadata fallback', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-history-sidechat-agg-'));
    const events = [];
    const queue = new HistoryMutationQueue({ userDataDir: root, onActivity: e => events.push(e) });
    t.after(async () => {
        await queue.dispose();
        await fs.remove(root);
    });

    const agentId = 'agent-agg';
    const parent = { itemId: agentId, itemType: 'agent', topicId: 'topic-main' };
    const otherParent = { itemId: agentId, itemType: 'agent', topicId: 'topic-other' };
    await queue.replace(parent, [{ role: 'user', timestamp: 1000 }]);
    await queue.replace(otherParent, [{ role: 'user', timestamp: 2000 }]);

    const rootSideId = 'sidechat_1700000000001_aa0001';
    const branchSideId = 'sidechat_1700000000002_bb0002';
    const fallbackSideId = 'sidechat_1'; // 手工目录名 + marker 缺 parentTopicId 回退 metadata
    await createSideChatDir(root, agentId, rootSideId, {
        parentTopicId: 'topic-main',
        history: [{ role: 'assistant', timestamp: 3000 }],
    });
    await createSideChatDir(root, agentId, branchSideId, {
        parentTopicId: 'topic-main',
        history: [{ role: 'user', timestamp: 5000 }],
        metadata: {
            schemaVersion: 1,
            parent: { itemType: 'agent', itemId: agentId, topicId: 'topic-main' },
            child: { itemType: 'agent', itemId: agentId, topicId: branchSideId },
            forkFromTopicId: rootSideId,
            depth: 1,
        },
    });
    await createSideChatDir(root, agentId, fallbackSideId, {
        parentTopicId: null,
        history: [{ role: 'assistant', timestamp: 4500 }],
        metadata: {
            schemaVersion: 1,
            parent: { itemType: 'agent', itemId: agentId, topicId: 'topic-other' },
            child: { itemType: 'agent', itemId: agentId, topicId: fallbackSideId },
        },
    });

    // 冷启动批量拉取
    const coldQueue = new HistoryMutationQueue({ userDataDir: root });
    t.after(() => coldQueue.dispose());
    assert.deepEqual(
        await coldQueue.getActivityTimes(agentId, ['topic-main', 'topic-other', 'topic-missing']),
        [['topic-main', 5000], ['topic-other', 4500], ['topic-missing', 0]]
    );

    // 侧聊写新消息：onActivity 必须归并为主话题 ID，且在 await 返回前完成结算
    events.length = 0;
    await queue.mutate({ itemId: agentId, itemType: 'agent', topicId: branchSideId }, h => [
        ...h,
        { role: 'assistant', timestamp: 7000 },
    ]);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], { itemId: agentId, itemType: 'agent', topicId: 'topic-main', time: 7000 });

    // 编辑主聊旧消息：不能把更活跃的侧聊时间覆写回主聊旧时间
    await queue.replace(parent, [{ role: 'user', timestamp: 1000, content: 'edited' }]);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: 'topic-main', time: 7000 });

    // 侧聊删消息 / 重生成截断：准确回退到次高时间（rootSideId=3000），再清空回退到主聊（1000）
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: branchSideId }, []);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: 'topic-main', time: 3000 });
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: rootSideId }, []);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: 'topic-main', time: 1000 });

    // 手工目录名侧聊写入同样归并到对应主话题
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: fallbackSideId }, [
        { role: 'user', timestamp: 8000 },
    ]);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: 'topic-other', time: 8000 });
});

test('empty, orphan, corrupted, non-array, invalid-parent, self-loop, symlink, and missing-agent edges are isolated', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-history-sidechat-edges-'));
    const warnings = [];
    const events = [];
    const queue = new HistoryMutationQueue({
        userDataDir: root,
        onActivity: e => events.push(e),
        logger: { warn: (...args) => warnings.push(args.join(' ')) },
    });
    t.after(async () => {
        await queue.dispose();
        await fs.remove(root);
    });

    // 1. 新建 Agent 尚无 topics/ 目录（ENOENT）：不抛错不报警
    assert.deepEqual(await queue.getActivityTimes('brand-new-agent', ['t1', 't2']), [['t1', 0], ['t2', 0]]);
    assert.deepEqual(await queue.getActivityTimes('brand-new-agent', []), []);
    assert.equal(warnings.length, 0);

    const agentId = 'agent-edge';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: 'parent-old' }, [
        { role: 'user', timestamp: 1000 },
    ]);
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: 'parent-empty' }, []);

    // 2. 空侧聊与仅 system/thinking 侧聊：绝不顶起老话题
    const emptySide = 'sidechat_1700000000101_empty1';
    await createSideChatDir(root, agentId, emptySide, {
        parentTopicId: 'parent-empty',
        history: [{ role: 'system', timestamp: 99999 }, { role: 'assistant', isThinking: true, timestamp: 99999 }],
    });

    // 3. 未绑定父话题的孤儿侧聊：写入静默不发射 onActivity
    const orphanSide = 'sidechat_1700000000102_orphan';
    await createSideChatDir(root, agentId, orphanSide, { parentTopicId: null, history: [] });

    // 4. 损坏 marker JSON、损坏 history JSON、非数组 history.json、非法 parentTopicId、自环
    const corruptMarkerSide = 'sidechat_1700000000103_badmk';
    await createSideChatDir(root, agentId, corruptMarkerSide, { markerOverride: undefined, history: [{ role: 'user', timestamp: 99000 }] });
    await fs.writeFile(path.join(root, agentId, 'topics', corruptMarkerSide, 'sidechat-child.json'), '{not-json');

    const corruptHistorySide = 'sidechat_1700000000104_badhs';
    await createSideChatDir(root, agentId, corruptHistorySide, { parentTopicId: 'parent-old', history: [] });
    await fs.writeFile(path.join(root, agentId, 'topics', corruptHistorySide, 'history.json'), '{broken');

    const nonArrayHistorySide = 'sidechat_1700000000105_objhs';
    await createSideChatDir(root, agentId, nonArrayHistorySide, { parentTopicId: 'parent-old', history: [] });
    await fs.writeJson(path.join(root, agentId, 'topics', nonArrayHistorySide, 'history.json'), { bad: true });

    const escapeParentSide = 'sidechat_1700000000106_escape';
    await createSideChatDir(root, agentId, escapeParentSide, {
        parentTopicId: '../escape',
        history: [{ role: 'user', timestamp: 88000 }],
    });

    const selfLoopSide = 'sidechat_1700000000107_loop01';
    await createSideChatDir(root, agentId, selfLoopSide, {
        parentTopicId: selfLoopSide,
        history: [{ role: 'user', timestamp: 77000 }],
    });

    // 5. 合法活跃侧聊仍然不受上述脏目录影响
    const healthySide = 'sidechat_1700000000108_good01';
    await createSideChatDir(root, agentId, healthySide, {
        parentTopicId: 'parent-old',
        history: [{ role: 'user', timestamp: 6000 }],
    });

    // 6. 目录软链接与侧聊内部 history.json 文件软链接必须被忽略
    const outsideDir = path.join(root, 'outside-target');
    await fs.ensureDir(outsideDir);
    await fs.writeJson(path.join(outsideDir, 'history.json'), [{ role: 'user', timestamp: 999999 }]);
    await fs.writeJson(path.join(outsideDir, 'sidechat-child.json'), {
        schemaVersion: 1,
        ephemeral: true,
        agentId,
        topicId: 'sidechat_1700000000109_link01',
        parentTopicId: 'parent-old',
    });
    const symlinkDir = path.join(root, agentId, 'topics', 'sidechat_1700000000109_link01');
    const symlinkHistorySide = 'sidechat_1700000000109_link02';
    const symlinkHistorySideDir = await createSideChatDir(root, agentId, symlinkHistorySide, {
        parentTopicId: 'parent-old',
        history: [],
    });
    try {
        await fs.symlink(outsideDir, symlinkDir, 'dir');
        await fs.remove(path.join(symlinkHistorySideDir, 'history.json'));
        await fs.symlink(path.join(outsideDir, 'history.json'), path.join(symlinkHistorySideDir, 'history.json'), 'file');
    } catch {
        // 某些受限 Windows 权限无法创建符号链接时跳过此子断言
    }

    assert.deepEqual(
        await queue.getActivityTimes(agentId, ['parent-old', 'parent-empty']),
        [['parent-old', 6000], ['parent-empty', 0]]
    );

    // 7. 合法祖先软链接（如 macOS /var -> /private/var 或 UserData / Agent 目录挂载软链接）绝不可误杀主话题与侧聊聚合
    const mountedRealRoot = path.join(root, 'real-userdata-mount');
    const mountedLinkRoot = path.join(root, 'linked-userdata-mount');
    const mountedRealAgent = path.join(root, 'real-agent-mount');
    await fs.ensureDir(mountedRealRoot);
    await fs.ensureDir(mountedRealAgent);
    let canTestMountedLink = false;
    try {
        await fs.symlink(mountedRealRoot, mountedLinkRoot, 'dir');
        await fs.symlink(mountedRealAgent, path.join(mountedRealRoot, 'agent-mounted'), 'dir');
        canTestMountedLink = true;
    } catch {}
    if (canTestMountedLink) {
        const mountedEvents = [];
        const mountedQueue = new HistoryMutationQueue({
            userDataDir: mountedLinkRoot,
            onActivity: e => mountedEvents.push(e),
        });
        t.after(() => mountedQueue.dispose());
        await mountedQueue.replace({ itemId: 'agent-mounted', itemType: 'agent', topicId: 'topic-m' }, [
            { role: 'user', timestamp: 2222 },
        ]);
        assert.deepEqual(mountedEvents.at(-1), { itemId: 'agent-mounted', itemType: 'agent', topicId: 'topic-m', time: 2222 });
        const mountedSide = 'sidechat_1700000000199_mnt001';
        await createSideChatDir(mountedLinkRoot, 'agent-mounted', mountedSide, {
            parentTopicId: 'topic-m',
            history: [{ role: 'assistant', timestamp: 4444 }],
        });
        assert.deepEqual(await mountedQueue.getActivityTimes('agent-mounted', ['topic-m']), [['topic-m', 4444]]);
        await mountedQueue.replace({ itemId: 'agent-mounted', itemType: 'agent', topicId: mountedSide }, [
            { role: 'assistant', timestamp: 5555 },
        ]);
        assert.deepEqual(mountedEvents.at(-1), { itemId: 'agent-mounted', itemType: 'agent', topicId: 'topic-m', time: 5555 });
    }

    // 8. 群聊写入行为不受影响，且 onActivity 抛异常不会毒化后续发布链
    let shouldThrow = true;
    const flakyEvents = [];
    const flakyQueue = new HistoryMutationQueue({
        userDataDir: root,
        logger: { warn() {} },
        onActivity: event => {
            if (shouldThrow) {
                shouldThrow = false;
                throw new Error('LISTENER_BOOM');
            }
            flakyEvents.push(event);
        },
    });
    t.after(() => flakyQueue.dispose());
    const groupScope = { itemId: 'group-1', itemType: 'group', topicId: 'group-topic' };
    await flakyQueue.replace(groupScope, [{ role: 'user', timestamp: 1111 }]);
    await flakyQueue.replace(groupScope, [{ role: 'assistant', timestamp: 2222 }]);
    assert.deepEqual(flakyEvents, [{ itemId: 'group-1', itemType: 'group', topicId: 'group-topic', time: 2222 }]);

    // 孤儿侧聊写入不触发任何事件
    events.length = 0;
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: orphanSide }, [
        { role: 'user', timestamp: 50000 },
    ]);
    assert.equal(events.length, 0);

    // 父话题目录已不存在时，归属其下的侧聊写入静默不发射（防误复活）
    const deletedParentSide = 'sidechat_1700000000110_ghost1';
    await createSideChatDir(root, agentId, deletedParentSide, { parentTopicId: 'parent-gone', history: [] });
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: deletedParentSide }, [
        { role: 'user', timestamp: 55000 },
    ]);
    assert.equal(events.length, 0);
});

test('parallel writes across main topic and side chats serialize parent publishes and read live disk state', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-history-sidechat-order-'));
    const events = [];
    const queue = new HistoryMutationQueue({ userDataDir: root, onActivity: e => events.push(e) });
    t.after(async () => {
        await queue.dispose();
        await fs.remove(root);
    });

    const agentId = 'agent-order';
    const parentId = 'topic-order';
    const sideA = 'sidechat_1700000000201_aaaaaa';
    const sideB = 'sidechat_1700000000202_bbbbbb';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);
    await createSideChatDir(root, agentId, sideA, { parentTopicId: parentId, history: [] });
    await createSideChatDir(root, agentId, sideB, { parentTopicId: parentId, history: [] });

    // 人为拉慢第一次发布链的盘态计算，验证并发写入不会反序用旧值覆写最新盘态
    const originalCompute = queue.computeEffectiveTopicActivity.bind(queue);
    let firstStarted;
    const firstEntered = new Promise(resolve => { firstStarted = resolve; });
    let releaseFirst;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    let callCount = 0;
    queue.computeEffectiveTopicActivity = async (...args) => {
        callCount += 1;
        if (callCount === 1) {
            firstStarted();
            await firstGate;
        }
        return originalCompute(...args);
    };

    // 确定性门闩：等 sideB 完成写盘并真正排入发布链后，再放行第一次发布链
    const originalEnqueue = queue.enqueueActivityPublish.bind(queue);
    let enqueueCount = 0;
    let resolveSecondEnqueued;
    const secondEnqueued = new Promise(resolve => { resolveSecondEnqueued = resolve; });
    queue.enqueueActivityPublish = (...args) => {
        enqueueCount += 1;
        const promise = originalEnqueue(...args);
        if (enqueueCount === 2) resolveSecondEnqueued();
        return promise;
    };

    events.length = 0;
    const slowWrite = queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideA }, [
        { role: 'user', timestamp: 2000 },
    ]);
    await firstEntered;
    const fastWrite = queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideB }, [
        { role: 'user', timestamp: 9000 },
    ]);
    await secondEnqueued;
    releaseFirst();
    await Promise.all([slowWrite, fastWrite]);

    assert.ok(events.length >= 2);
    assert.equal(events.at(-1).topicId, parentId);
    assert.equal(events.at(-1).time, 9000);
    // 整个事件序列对同一父话题单调非降（绝无 9000 后被 2000 倒写）
    for (let i = 1; i < events.length; i++) {
        assert.ok(events[i].time >= events[i - 1].time, `out-of-order activity: ${JSON.stringify(events)}`);
    }
});

test('invalidateCache, runOwner, and dispose clear activityCache and drain in-flight publishes', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-history-sidechat-cache-'));
    const events = [];
    const queue = new HistoryMutationQueue({ userDataDir: root, onActivity: e => events.push(e) });
    t.after(async () => {
        await queue.dispose();
        await fs.remove(root);
    });

    const agentId = 'agent-cache';
    const scope = { itemId: agentId, itemType: 'agent', topicId: 'topic-1' };
    await queue.replace(scope, [{ role: 'user', timestamp: 1234 }]);
    assert.deepEqual(await queue.getActivityTimes(agentId, ['topic-1']), [['topic-1', 1234]]);
    assert.ok(queue.activityCache.size >= 1);

    // 单话题 invalidateCache 必须同步清 activityCache
    queue.invalidateCache(scope);
    assert.equal(queue.activityCache.size, 0);

    // 重新填充后，整 owner invalidateCache 也必须清干净
    await queue.getActivityTimes(agentId, ['topic-1']);
    assert.ok(queue.activityCache.size >= 1);
    queue.invalidateCache({ itemId: agentId });
    assert.equal(queue.activityCache.size, 0);

    // runOwner 与写盘/发布链并发不死锁，且结束后清掉 activityCache
    await queue.getActivityTimes(agentId, ['topic-1']);
    assert.ok(queue.activityCache.size >= 1);
    const writeTask = queue.mutate(scope, h => [...h, { role: 'assistant', timestamp: 2345 }]);
    const ownerTask = queue.runOwner(agentId, async () => {
        await fs.remove(path.join(root, agentId));
    });
    await Promise.all([writeTask, ownerTask]);
    assert.equal(queue.activityCache.size, 0);

    // dispose 必须等待在途发布链排空且阻止已释放后再发射 onActivity
    const scope2 = { itemId: 'agent-dispose', itemType: 'agent', topicId: 'topic-d' };
    await queue.replace(scope2, [{ role: 'user', timestamp: 3000 }]);
    const originalCompute = queue.computeEffectiveTopicActivity.bind(queue);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseCompute;
    const gate = new Promise(resolve => { releaseCompute = resolve; });
    queue.computeEffectiveTopicActivity = async (...args) => {
        enteredResolve();
        await gate;
        return originalCompute(...args);
    };

    events.length = 0;
    const publishPromise = queue.refreshTopicActivity(scope2.itemId, scope2.topicId);
    await entered;
    let disposeDone = false;
    const disposePromise = queue.dispose().then(() => { disposeDone = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(disposeDone, false, 'dispose must wait for in-flight publish chain');
    releaseCompute();
    await Promise.all([publishPromise, disposePromise]);
    assert.equal(disposeDone, true);
    assert.equal(events.length, 0, 'dispose must suppress onActivity after disposal');
    assert.equal(queue.activityCache.size, 0);
    assert.equal(queue.activityPublishChains.size, 0);
});

test('core-owned side chat writes publish aggregated parent topic activity via published()', async t => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-hmq-core-sidechat-'));
    t.after(() => fs.remove(userDataDir));
    const events = [];
    const core = {
        async replace(_descriptor, historyPath, snapshot) {
            await fs.writeJson(historyPath, snapshot, { spaces: 2 });
        },
        async mutate(_descriptor, historyPath, transform) {
            const current = await fs.readJson(historyPath);
            const next = await transform(current);
            await fs.writeJson(historyPath, next, { spaces: 2 });
            return { history: next };
        },
    };
    const queue = new HistoryMutationQueue({
        userDataDir,
        core,
        onActivity: event => events.push(event),
        logger: { warn() {} },
    });

    const agentId = 'AgentCore';
    const parentId = 'topic_core_parent';
    const sideId = 'sidechat_1700000090001_c0ffee';
    const parentDir = path.join(userDataDir, agentId, 'topics', parentId);
    const sideDir = path.join(userDataDir, agentId, 'topics', sideId);
    await fs.ensureDir(parentDir);
    await fs.ensureDir(sideDir);
    await fs.writeJson(path.join(parentDir, 'history.json'), [{ role: 'user', timestamp: 1000 }], { spaces: 2 });
    await fs.writeJson(path.join(sideDir, 'history.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(sideDir, 'sidechat-child.json'), {
        schemaVersion: 1,
        ephemeral: true,
        agentId,
        topicId: sideId,
        parentTopicId: parentId,
        createdAt: 1000,
    }, { spaces: 2 });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideId }, [
        { role: 'assistant', timestamp: 8500 },
    ], { requireExisting: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 8500 });

    // 编辑主话题旧消息（core 写盘）不得把聚合活跃时间回退到 1000
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000, content: 'edited' },
    ], { requireExisting: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 8500 });

    await queue.dispose();
});

async function setupWatchChatCoreFixture(t) {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-hmq-watch-core-'));
    t.after(() => fs.remove(userDataDir));
    const events = [];
    const listeners = new Set();
    let unsubscribeCalls = 0;
    const chatCore = {
        onFrame(listener) {
            listeners.add(listener);
            return () => {
                unsubscribeCalls += 1;
                listeners.delete(listener);
            };
        },
        emit(frame) {
            for (const listener of [...listeners]) listener(frame);
        },
        get listenerCount() { return listeners.size; },
        get unsubscribeCalls() { return unsubscribeCalls; },
    };
    const queue = new HistoryMutationQueue({
        userDataDir,
        onActivity: event => events.push(event),
        logger: { warn() {} },
    });
    const agentId = 'AgentWatch';
    const parentId = 'topic_parent_watch';
    const sideId = 'sidechat_1700000100001_a1b2c3';
    const parentDir = path.join(userDataDir, agentId, 'topics', parentId);
    const sideDir = path.join(userDataDir, agentId, 'topics', sideId);
    await fs.ensureDir(parentDir);
    await fs.ensureDir(sideDir);
    await fs.writeJson(path.join(parentDir, 'history.json'), [{ role: 'user', timestamp: 1000 }], { spaces: 2 });
    await fs.writeJson(path.join(sideDir, 'history.json'), [], { spaces: 2 });
    await fs.writeJson(path.join(sideDir, 'sidechat-child.json'), {
        schemaVersion: 1,
        ephemeral: true,
        agentId,
        topicId: sideId,
        parentTopicId: parentId,
        createdAt: 1000,
    }, { spaces: 2 });
    const drain = async () => {
        await Promise.allSettled([...queue.pendingCoreActivity.keys()]);
        await Promise.allSettled([...queue.activityPublishChains.values()]);
    };
    return { userDataDir, events, chatCore, queue, agentId, parentId, sideId, parentDir, sideDir, drain };
}

test('watchChatCore publishes aggregated parent activity for side-chat changes, retraction, reread, and cache invalidation', async t => {
    const { events, chatCore, queue, agentId, parentId, sideId, sideDir, drain } = await setupWatchChatCoreFixture(t);
    queue.watchChatCore(chatCore);

    const sideHistoryPath = path.join(sideDir, 'history.json');
    // 1) 模拟 Rust 核心直接写盘用户消息并推送 frame.changes
    await fs.writeJson(sideHistoryPath, [{ role: 'user', timestamp: 5000 }], { spaces: 2 });
    chatCore.emit({ changes: [{ topic: { ownerType: 'agent', ownerId: agentId, topicId: sideId }, upsert: { id: 'm1' } }] });
    await drain();
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 5000 });

    // 2) 同 mtime+size 覆写（模拟粗时钟等长写盘）仍因 watchChatCore 清缓存而读出新时间 6000
    const beforeStat = await fs.stat(sideHistoryPath);
    await fs.writeJson(sideHistoryPath, [{ role: 'user', timestamp: 6000 }], { spaces: 2 });
    await fs.utimes(sideHistoryPath, beforeStat.atime, beforeStat.mtime);
    chatCore.emit({ reread: [{ ownerType: 'agent', ownerId: agentId, topicId: sideId }] });
    await drain();
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 6000 });

    // 3) 模拟撤回/删除侧聊消息后通过 frame.changes 准确回退至主话题时间 1000
    await fs.writeJson(sideHistoryPath, [], { spaces: 2 });
    chatCore.emit({ changes: [{ topic: { ownerType: 'agent', ownerId: agentId, topicId: sideId }, remove: ['m1'] }] });
    await drain();
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1000 });

    await queue.dispose();
});

test('watchChatCore deduplicates per-frame side-chat entries and isolates malformed topics', async t => {
    const { events, chatCore, queue, agentId, parentId, sideId, sideDir, userDataDir, drain } = await setupWatchChatCoreFixture(t);
    // 准备一个非标准命名且无侧聊标记的 sidechat_foo，确认不会被误当普通话题发射
    const bogusDir = path.join(userDataDir, agentId, 'topics', 'sidechat_foo');
    await fs.ensureDir(bogusDir);
    await fs.writeJson(path.join(bogusDir, 'history.json'), [{ role: 'user', timestamp: 9999 }], { spaces: 2 });
    await fs.writeJson(path.join(sideDir, 'history.json'), [{ role: 'assistant', timestamp: 7200 }], { spaces: 2 });

    queue.watchChatCore(chatCore);
    chatCore.emit({
        changes: [
            null,
            { topic: { ownerType: 'agent', ownerId: '../evil', topicId: sideId } },
            { topic: { ownerType: 'agent', ownerId: agentId, topicId: 'sidechat_foo' } },
            { topic: { ownerType: 'agent', ownerId: agentId, topicId: sideId } },
            { topic: { ownerType: 'agent', ownerId: agentId, topicId: sideId } },
        ],
        reread: [
            null,
            { ownerType: 'agent', ownerId: agentId, topicId: sideId },
        ],
    });
    await drain();

    assert.equal(events.length, 1);
    assert.deepEqual(events[0], { itemId: agentId, itemType: 'agent', topicId: parentId, time: 7200 });

    await queue.dispose();
});

test('watchChatCore ignores ordinary agent topics and group topics', async t => {
    const { events, chatCore, queue, agentId, parentId, drain } = await setupWatchChatCoreFixture(t);
    queue.watchChatCore(chatCore);

    chatCore.emit({
        changes: [
            { topic: { ownerType: 'agent', ownerId: agentId, topicId: parentId } },
            { topic: { ownerType: 'group', ownerId: 'Group1', topicId: 'sidechat_1700000100009_abcdef' } },
        ],
        reread: [
            { ownerType: 'agent', ownerId: agentId, topicId: parentId },
            { ownerType: 'group', ownerId: 'Group1', topicId: 'topic_group_1' },
        ],
    });
    await drain();

    assert.equal(events.length, 0);
    await queue.dispose();
});

test('watchChatCore handles rebinding, safe unsubscribe, and dispose draining without dangling I/O', async t => {
    const { events, chatCore, queue, agentId, sideId, sideDir } = await setupWatchChatCoreFixture(t);
    await fs.writeJson(path.join(sideDir, 'history.json'), [{ role: 'user', timestamp: 4300 }], { spaces: 2 });

    const secondListeners = new Set();
    const secondCore = {
        onFrame(listener) {
            secondListeners.add(listener);
            return () => secondListeners.delete(listener);
        },
        emit(frame) {
            for (const listener of [...secondListeners]) listener(frame);
        },
    };

    const stopFirst = queue.watchChatCore(chatCore);
    assert.equal(chatCore.listenerCount, 1);

    // 重复绑定自动退订旧 core；之后再调旧 stopFirst 幂等且不得误清现绑定
    queue.watchChatCore(secondCore);
    assert.equal(chatCore.listenerCount, 0);
    assert.equal(chatCore.unsubscribeCalls, 1);
    assert.equal(secondListeners.size, 1);
    stopFirst();
    assert.equal(chatCore.unsubscribeCalls, 1);
    assert.equal(secondListeners.size, 1);

    // 拦截 inspectSideChatDir 制造在途读盘窗口，验证 dispose() 必须等待其排空且阻止发射
    let enteredInspect;
    const inspectEntered = new Promise(resolve => { enteredInspect = resolve; });
    let releaseInspect;
    const inspectGate = new Promise(resolve => { releaseInspect = resolve; });
    const origInspect = queue.inspectSideChatDir.bind(queue);
    queue.inspectSideChatDir = async (...args) => {
        enteredInspect();
        await inspectGate;
        return origInspect(...args);
    };

    // 1) 验证 runOwner() 会等待在途 pendingCoreActivity（inspectSideChatDir 阶段）完成
    secondCore.emit({ changes: [{ topic: { ownerType: 'agent', ownerId: agentId, topicId: sideId } }] });
    await inspectEntered;
    let ownerRan = false;
    const ownerPromise = queue.runOwner(agentId, async () => { ownerRan = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ownerRan, false, 'runOwner must wait for in-flight pendingCoreActivity');
    releaseInspect();
    await ownerPromise;
    assert.equal(ownerRan, true);

    // 2) 再次拦截 inspectSideChatDir，验证 dispose() 立即退订、等待在途任务排空且阻止释放后发射
    let enteredInspect2;
    const inspectEntered2 = new Promise(resolve => { enteredInspect2 = resolve; });
    let releaseInspect2;
    const inspectGate2 = new Promise(resolve => { releaseInspect2 = resolve; });
    queue.inspectSideChatDir = async (...args) => {
        enteredInspect2();
        await inspectGate2;
        return origInspect(...args);
    };
    const countBeforeDispose = events.length;
    secondCore.emit({ changes: [{ topic: { ownerType: 'agent', ownerId: agentId, topicId: sideId } }] });
    await inspectEntered2;

    let disposedDone = false;
    const disposePromise = queue.dispose().then(() => { disposedDone = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(secondListeners.size, 0, 'dispose must unsubscribe immediately');
    assert.equal(disposedDone, false, 'dispose must wait for in-flight inspectSideChatDir');

    releaseInspect2();
    await disposePromise;
    assert.equal(disposedDone, true);
    assert.equal(events.length, countBeforeDispose, 'disposed queue must not emit activity');

    // 已 dispose 后再绑定直接忽略
    const lateListeners = new Set();
    queue.watchChatCore({ onFrame(fn) { lateListeners.add(fn); return () => lateListeners.delete(fn); } });
    assert.equal(lateListeners.size, 0);
});
