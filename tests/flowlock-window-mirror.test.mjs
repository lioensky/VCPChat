// 心流锁在窗口里的一面（Flowlockmodules/flowlock.js）：只照主进程给的现状显示、把启停发过去。
// 主进程一侧见 tests/flowlock-service.test.cjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const source = fs.readFileSync(new URL('../Flowlockmodules/flowlock.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const session = (agentId, topicId, extra = {}) => ({ agentId, topicId, status: 'active', round: 0, activeMessageId: null, ...extra });

/** 一次窗口载入：main 是“主进程”，窗口刷新就是在同一个 main 上再 load 一次。 */
function load(t, main) {
    const { window } = new JSDOM(
        '<h3 id="currentChatAgentName"></h3><ul id="agentList"><li data-item-id="a1" data-item-type="agent"><span class="avatar-wrapper"></span></li></ul>',
        { runScripts: 'outside-only', url: 'http://localhost/' });
    t.after(() => window.close());
    window.console.log = () => {};
    window.console.error = () => {};
    const toasts = [];
    let listener = null;
    let selected = { selectedItem: { id: 'a1', type: 'agent' }, topicId: 't1' };
    let reloads = 0;
    window.VCPMainChatState = { snapshot: () => selected };
    window.topicListManager = { loadTopicList: () => { reloads += 1; } };
    window.eval(source);
    const manager = window.flowlockManager;
    manager.initialize({
        electronAPI: {
            flowlockState: () => main.state(),
            flowlockControl: (command, payload) => main.control(command, payload),
            onFlowlockEvent: callback => { listener = callback; return () => { listener = null; }; },
        },
        uiHelper: { showToastNotification: (message, level) => toasts.push([message, level]) },
    });
    return {
        window, manager, toasts,
        event: value => listener(value),
        select: value => { selected = value; },
        get reloads() { return reloads; },
        get subscribed() { return Boolean(listener); },
        glow: () => window.document.getElementById('currentChatAgentName').className,
    };
}

function fakeMain() {
    const sessions = [];
    const commands = [];
    return {
        sessions, commands,
        state: async () => structuredClone(sessions),
        control: async (command, payload) => {
            commands.push([command, structuredClone(payload)]);
            if (command === 'start') sessions.push(session(payload.agentId, payload.topicId));
            if (command === 'stop') sessions.splice(sessions.findIndex(item => item.agentId === payload.agentId), 1);
            if (command === 'stop-all') sessions.length = 0;
            if (command === 'suspend') return { success: true, lease: { token: 7 }, sessions: structuredClone(sessions) };
            return { success: true, sessions: structuredClone(sessions) };
        },
    };
}

test('启停只是把意图发给主进程；答复带回现状，同步查询随即是新的', async t => {
    const main = fakeMain();
    const w = load(t, main);
    await w.manager.ready;
    assert.equal(w.manager.isAgentLocked('a1'), false);

    await w.manager.start('a1', 't1', { startImmediately: true });
    assert.deepEqual(main.commands, [['start', { agentId: 'a1', topicId: 't1', options: { startImmediately: true } }]]);
    assert.equal(w.manager.isAgentLocked('a1'), true);
    assert.equal(w.manager.isTopicLocked('a1', 't1'), true);
    assert.equal(w.manager.isTopicLocked('a1', 'other'), false);
    assert.equal(w.manager.getLockedTopicId('a1'), 't1');
    assert.deepEqual(Array.from(w.manager.getActiveAgents(), item => item.agentId ?? item), ['a1']);
    assert.match(w.glow(), /flowlock/, 'the header shows the lock for the visible agent');

    // 旧接口：第三个参数是布尔值
    await w.manager.start('a2', 't2', true);
    assert.deepEqual(main.commands.at(-1), ['start', { agentId: 'a2', topicId: 't2', options: { startImmediately: true } }]);

    // 不给 agentId：停当前看着的那位
    await w.manager.stop();
    assert.deepEqual(main.commands.at(-1), ['stop', { agentId: 'a1', options: {} }]);
    assert.equal(w.manager.isAgentLocked('a1'), false);
    assert.doesNotMatch(w.glow(), /flowlock/);
    // 没在运行的不打扰主进程
    const before = main.commands.length;
    assert.equal((await w.manager.stop('a1')).success, false);
    assert.equal(main.commands.length, before);
    await w.manager.stopAll();
    assert.equal(w.manager.getActiveAgents().length, 0);
});

test('窗口重新载入：新页面取到现状并显示，之后的事件照常更新；窗口自己没有定时', async t => {
    const main = fakeMain();
    const first = load(t, main);
    await first.manager.start('a1', 't1');
    first.manager.cleanup();
    assert.equal(first.subscribed, false);

    // 没有窗口的这段时间主进程照常推进
    main.sessions[0].round = 3;
    main.sessions[0].activeMessageId = 'reply_3';

    const second = load(t, main);
    await second.manager.ready;
    assert.equal(second.manager.isTopicLocked('a1', 't1'), true);
    assert.equal(second.manager.getSession('a1').round, 3);
    assert.match(second.glow(), /flowlock/);
    assert.equal(second.window.document.querySelector('.avatar-wrapper').className, 'avatar-wrapper flowlock-active-ring');

    second.event({ type: 'heartbeat', agentId: 'a1' });
    second.event({ type: 'toast', message: 'Agent "A" 已退出心流锁', level: 'info' });
    second.event({ type: 'topics', agentId: 'a1' });
    second.event({ type: 'topics', agentId: 'a2' });
    assert.deepEqual(second.toasts, [['Agent "A" 已退出心流锁', 'info']]);
    assert.equal(second.reloads, 1, 'only the visible agent reloads its topic list');
    second.event({ type: 'state', sessions: [] });
    assert.equal(second.manager.isAgentLocked('a1'), false);
    assert.doesNotMatch(second.glow(), /flowlock/);

    assert.doesNotMatch(source, /chatCoreCommand|claimPendingFlowlockTopic|pendingTimer|triggerRound|scheduleNext/, 'no heartbeat decision is left in the window');
});

test('首次读取迟到时不盖掉更新的事件', async t => {
    let release;
    const main = fakeMain();
    main.state = () => new Promise(resolve => { release = resolve; });
    const w = load(t, main);
    w.event({ type: 'state', sessions: [session('a2', 't2')] });
    release([]);
    await w.manager.ready;
    assert.equal(w.manager.isAgentLocked('a2'), true);
});

test('压缩时让心跳让路：凭据来自主进程，存好后凭它恢复，结束时交还', async t => {
    const main = fakeMain();
    const w = load(t, main);
    await w.manager.ready;
    const lease = w.manager.suspendForContextCompaction('a1', 't1');
    assert.deepEqual([lease.agentId, lease.topicId], ['a1', 't1']);
    assert.equal((await lease.granted).token, 7);
    await w.manager.resumeAfterContextCompaction(lease);
    await w.manager.endContextCompaction(lease);
    await tick();
    assert.deepEqual(main.commands, [
        ['suspend', { agentId: 'a1', topicId: 't1' }],
        ['resume', { lease: { token: 7 } }],
        ['compaction-ended', { lease: { token: 7 } }],
    ]);
    assert.equal(w.manager.resumeAfterContextCompaction(null), false);
});

test('切到有待认领请求的话题：已经锁着就不问，否则请主进程按话题认领', async t => {
    const main = fakeMain();
    const w = load(t, main);
    await w.manager.start('a1', 't1');
    assert.equal((await w.manager.claimPendingTopicForSelection('a1', 't1')).alreadyLocked, true);
    assert.equal(main.commands.length, 1);
    await w.manager.claimPendingTopicForSelection('a1', 't2');
    assert.deepEqual(main.commands.at(-1), ['claim-selection', { agentId: 'a1', topicId: 't2' }]);
    assert.equal((await w.manager.claimPendingTopicForSelection('a1', '')).code, 'INVALID_ARGS');
});
