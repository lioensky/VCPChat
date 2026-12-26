'use strict';

// 心流锁在主进程：会话、心跳定时与下一轮的判断都不靠窗口。这里全用假件（假定时、假核心、假认领），不起 Electron。
const assert = require('node:assert/strict');
const test = require('node:test');
const { createFlowlockService, DEFAULT_CONTINUE_PROMPT } = require('../modules/services/flowlockService');
const { parse } = require('../Flowlockmodules/flowlock-protocol');

const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(overrides = {}) {
    const timers = [];
    const events = [];
    const submitted = [];
    let clock = 1000;
    const state = {
        settings: { vcpServerUrl: 'http://vcp', flowlockContinueDelay: 5 },
        history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
        submit: async () => ({ success: true, id: 'q1' }),
        pending: [],
        claim: async () => ({ success: false, code: 'NOT_FOUND' }),
        restored: [],
        confirmed: [],
        listed: [],
    };
    const service = createFlowlockService({
        submit: async (topic, prompt, receipt) => {
            submitted.push({ topic, prompt, ...(receipt ? { receipt } : {}) });
            return state.submit(topic, prompt, receipt);
        },
        claims: {
            claim: (agentId, constraints) => state.claim(agentId, constraints),
            restore: async (...args) => { state.restored.push(args); return { success: true }; },
            confirm: async (...args) => { state.confirmed.push(args); return { success: true }; },
            listPending: async options => { state.listed.push(options); return { success: true, requests: state.pending }; },
        },
        readSettings: async () => state.settings,
        readAgentConfig: async agentId => ({ name: `名字-${agentId}` }),
        readHistory: async () => state.history,
        parse,
        publish: event => events.push(event),
        logger: { error() {}, warn() {}, log() {} },
        timers: {
            setTimeout: (fn, delay) => { const handle = { fn, delay, cleared: false }; timers.push(handle); return handle; },
            clearTimeout: handle => { if (handle) handle.cleared = true; },
        },
        now: () => clock++,
        ...overrides,
    });
    const live = () => timers.filter(timer => !timer.cleared && !timer.fired);
    /** 让最近排上的那次心跳到点。 */
    const fire = async () => {
        const timer = live().at(-1);
        assert.ok(timer, 'no heartbeat is scheduled');
        timer.fired = true;
        timer.fn();
        await tick();
        return timer;
    };
    const toasts = () => events.filter(event => event.type === 'toast').map(event => event.message);
    const finished = (agentId, topicId, id, extra = {}) => service.settle({
        id, topic: { ownerType: 'agent', ownerId: agentId, topicId }, phase: 'completed',
        message: { id, role: 'assistant', content: '继续做', finishReason: 'completed' }, ...extra,
    });
    return { service, state, timers, live, fire, events, submitted, toasts, finished };
}

test('窗口不在也照常：到点提交心跳（immediate、带系统提示标记），回复结束后排下一轮', async () => {
    const h = setup();
    assert.deepEqual(await h.service.start('a1', 't1', { startImmediately: true }), { success: true, message: '心流锁已启动' });
    assert.equal(h.live().at(-1).delay, 500);
    assert.deepEqual(h.toasts(), ['Agent "名字-a1" 心流锁已启动']);

    await h.fire();
    assert.deepEqual(h.submitted, [{ topic: { ownerType: 'agent', ownerId: 'a1', topicId: 't1' }, prompt: DEFAULT_CONTINUE_PROMPT }]);
    assert.equal(h.events.filter(event => event.type === 'heartbeat').length, 1);
    assert.match(h.service.getSession('a1').activeMessageId, /^flowlock_a1_/);
    assert.equal(h.live().length, 0, 'no second heartbeat while the reply is running');

    // 回复标识由核心决定：本话题此后先结束的回复就是这一轮。
    await h.finished('a1', 't1', 'reply_1');
    assert.equal(h.service.getSession('a1').activeMessageId, null);
    assert.equal(h.live().at(-1).delay, 5000);
    await h.fire();
    assert.equal(h.submitted.length, 2);
});

test('没有回复过的话题只发标记；自定义提示词补上前缀且只用一次', async () => {
    const h = setup();
    h.state.history = [{ role: 'user', content: 'hi' }];
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    assert.equal(h.submitted[0].prompt, '[系统提示:]');

    await h.finished('a1', 't1', 'reply_1');
    h.service.setCustomPrompt('a1', '查一下进度');
    assert.equal(h.service.getSession('a1').hasCustomPrompt, true);
    await h.fire();
    assert.equal(h.submitted[1].prompt, '[系统提示:] 查一下进度');
    await h.finished('a1', 't1', 'reply_2');
    await h.fire();
    assert.equal(h.submitted[2].prompt, '[系统提示:]');
});

test('话题忙（核心拒绝 immediate）：改期，不算失败，提示词留给下一轮', async () => {
    const h = setup();
    h.state.submit = async () => ({ success: false, code: 'CONFLICT', error: 'busy' });
    await h.service.start('a1', 't1', { startImmediately: true, prompt: '[系统提示:] 干活' });
    await h.fire();
    const session = h.service.getSession('a1');
    assert.equal(session.retryCount, 0);
    assert.equal(session.round, 0);
    assert.equal(session.activeMessageId, null);
    assert.equal(h.live().at(-1).delay, 5000);
    h.state.submit = async () => ({ success: true });
    await h.fire();
    assert.equal(h.submitted.at(-1).prompt, '[系统提示:] 干活');
});

test('提交被拒按失败重试，三次后自动停止；提交之前结束的别的回复不算本轮', async () => {
    const h = setup();
    h.state.submit = async () => ({ success: false, code: 'INTERNAL', error: 'boom' });
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    assert.equal(h.service.getSession('a1').retryCount, 1);
    assert.equal(h.service.getSession('a1').lastError, '话题暂不可续写：boom');
    await h.fire();
    await h.fire();
    assert.equal(h.service.getSession('a1'), null);
    assert.equal(h.service.isAgentLocked('a1'), false);
    assert.match(h.toasts().at(-1), /心流锁续写失败次数过多，已自动停止/);

    // 核心结束的失败回复：按失败计一次并重试
    const g = setup();
    await g.service.start('a1', 't1', { startImmediately: true });
    let early;
    g.state.submit = async () => {
        early = g.service.getSession('a1').activeMessageId;
        return { success: true };
    };
    const readHistory = g.state.history;
    Object.defineProperty(g.state, 'history', { get() {
        // 提交之前（还在读历史）别的回复先结束了
        void g.finished('a1', 't1', 'earlier');
        return readHistory;
    } });
    await g.fire();
    assert.match(early, /^flowlock_/, 'the earlier reply did not take over the round');
    await g.service.settle({ id: 'reply_1', topic: { ownerType: 'agent', ownerId: 'a1', topicId: 't1' }, phase: 'failed', error: 'HTTP 503' });
    const session = g.service.getSession('a1');
    assert.equal(session.retryCount, 1);
    assert.equal(session.lastError, 'HTTP 503');
    assert.equal(g.live().at(-1).delay, 5000);
    assert.match(g.toasts().at(-1), /续写失败，正在重试 \(1\/3\)/);
});

test('回复里的控制协议：下一轮的间隔与提示词、停止；上游报错的回复中断心流且不执行指令', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    await h.finished('a1', 't1', 'reply_1', { message: {
        id: 'reply_1', content: '好\n[[Flowlock::NextHeartbeat::30]]\n[[Flowlock::NextPrompt]]\n接着查\n[[/Flowlock::NextPrompt]]', finishReason: 'completed',
    } });
    assert.equal(h.live().at(-1).delay, 30000);
    await h.fire();
    assert.equal(h.submitted.at(-1).prompt, '[系统提示:] 接着查');

    await h.finished('a1', 't1', 'reply_2', { message: { id: 'reply_2', content: '完事\n[[Flowlock::Stop]]', finishReason: 'completed' } });
    assert.equal(h.service.isAgentLocked('a1'), false);
    assert.equal(h.live().length, 0);

    // 普通回复末尾的 Start 让 AI 自己进入心流锁
    await h.finished('a1', 't1', 'reply_3', { message: { id: 'reply_3', content: '开工\n[[Flowlock::Start]]', finishReason: 'completed' } });
    assert.equal(h.service.isTopicLocked('a1', 't1'), true);

    await h.finished('a1', 't1', 'reply_4', { message: { id: 'reply_4', content: '[ERROR] upstream 502\n[[Flowlock::NextHeartbeat::1]]', finishReason: 'completed' } });
    assert.equal(h.service.isAgentLocked('a1'), false);
    assert.match(h.toasts().at(-1), /收到上游回复报错，心流锁已自动中断/);

    // 没在心流里的 Agent：报错的回复带着 Start 也不启动
    await h.finished('a2', 't9', 'reply_5', { message: { id: 'reply_5', content: '[ERROR] x\n[[Flowlock::Start]]', finishReason: 'completed' } });
    assert.equal(h.service.isAgentLocked('a2'), false);
});

test('别的话题、别的回复不触发下一轮；用户在等待期间发的消息得到的回复重排心跳', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    await h.finished('a1', 't2', 'other_topic');
    assert.equal(h.live().length, 0);
    assert.match(h.service.getSession('a1').activeMessageId, /^flowlock_/);
    await h.finished('a1', 't1', 'reply_1');
    const first = h.live().at(-1);
    // 等待下一轮期间，用户自己发了一条并得到回复：按这条回复重新计时
    await h.finished('a1', 't1', 'user_reply');
    assert.equal(first.cleared, true);
    assert.equal(h.live().length, 1);
});

test('手动停止：定时取消，迟到的结束事件不再排下一轮；重启后旧一轮的失败不影响新会话', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    assert.deepEqual(await h.service.stop('a1'), { success: true, message: '心流锁已停止' });
    assert.equal(h.toasts().at(-1), 'Agent "名字-a1" 心流锁已停止');
    await h.finished('a1', 't1', 'reply_1');
    assert.equal(h.live().length, 0);
    assert.deepEqual(await h.service.stop('a1'), { success: false, message: '心流锁未运行' });

    let reject;
    h.state.submit = () => new Promise((_resolve, fail) => { reject = fail; });
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    await h.service.stop('a1', { silent: true });
    await h.service.start('a1', 't1');
    reject(new Error('late failure'));
    await tick();
    assert.equal(h.service.getSession('a1').retryCount, 0);
    assert.equal(h.live().length, 0);
});

test('压缩期间心跳让路但不放开绑定，存好后只恢复一次；旧凭据对重启后的会话无效', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    const lease = h.service.suspendForContextCompaction('a1', 't1', 'window');
    assert.equal(h.live().length, 0);
    assert.equal(h.service.isTopicLocked('a1', 't1'), true);
    assert.equal(h.service.getSession('a1').contextCompactionSuspended, true);
    assert.equal(h.service.suspendForContextCompaction('a1', 't1', 'window'), lease, 'one lease per suspended session');

    assert.equal(h.service.resumeAfterContextCompaction(lease), true);
    assert.equal(h.live().length, 1);
    assert.equal(h.service.resumeAfterContextCompaction(lease), false);
    assert.equal(h.live().length, 1);

    const old = h.service.suspendForContextCompaction('a1', 't1', 'window');
    await h.service.stop('a1', { silent: true });
    await h.service.start('a1', 't1', { startImmediately: true });
    assert.equal(h.service.resumeAfterContextCompaction(old), false);
    assert.equal(h.live().at(-1).delay, 500, 'the new session keeps its own schedule');
});

test('挂起期间结束的回复只收掉这一轮，不执行其中的指令；压缩失败保持挂起', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    const lease = h.service.suspendForContextCompaction('a1', 't1', 'window');
    await h.finished('a1', 't1', 'reply_1', { message: { id: 'reply_1', content: '[[Flowlock::Stop]]', finishReason: 'completed' } });
    assert.equal(h.service.isAgentLocked('a1'), true);
    assert.equal(h.service.getSession('a1').activeMessageId, null);
    assert.equal(h.live().length, 0);

    h.service.endContextCompaction(lease); // 压缩失败：没有 resume
    assert.equal(h.service.getSession('a1').contextCompactionSuspended, true);
    assert.equal(h.service.resumeAfterContextCompaction(lease), true);
    assert.equal(h.live().length, 1);
});

test('发起压缩的窗口刷新或关掉：挂起的会话恢复心跳；会话之外的压缩期间不发心跳', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    h.service.suspendForContextCompaction('a1', 't1', 'window-1');
    h.service.releaseOwner('window-2');
    assert.equal(h.live().length, 0);
    h.service.releaseOwner('window-1');
    assert.equal(h.live().length, 1);
    assert.equal(h.service.getSession('a1').contextCompactionSuspended, false);

    // 压缩先开始、会话后启动：这一轮按失败计，不提交
    const g = setup();
    const lease = g.service.suspendForContextCompaction('a1', 't1', 'window');
    await g.service.start('a1', 't1', { startImmediately: true });
    await g.fire();
    assert.equal(g.submitted.length, 0);
    assert.equal(g.service.getSession('a1').lastError, '上下文压缩期间不能发送心流心跳');
    g.service.endContextCompaction(lease);
    await g.fire();
    assert.equal(g.submitted.length, 1);
});

test('窗口重新载入拿到的是现状：每次变化都发布全部会话，snapshot 随时可取', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.service.start('a2', 't2');
    await h.fire();
    const states = h.events.filter(event => event.type === 'state');
    assert.deepEqual(states.at(-1).sessions.map(session => [session.agentId, session.topicId, session.status]),
        [['a1', 't1', 'active'], ['a2', 't2', 'active']]);
    assert.deepEqual(h.service.snapshot().map(session => session.agentId), ['a1', 'a2']);
    assert.equal(h.service.snapshot()[0].round, 1);
    await h.service.stopAll();
    assert.deepEqual(h.events.filter(event => event.type === 'state').at(-1).sessions, []);
});

test('群聊回复结束时认领别的 Agent 的派工，群聊自己不进会话；出错的回复不认领', async () => {
    const h = setup();
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r1' }];
    const asked = [];
    h.state.claim = async (agentId, constraints) => {
        asked.push([agentId, constraints]);
        return { success: true, claim: { agentId, topicId: 'task', requestId: 'r1', heartbeatSeconds: 20, prompt: '做任务' } };
    };
    await h.service.settle({ id: 'g_fail', topic: { ownerType: 'group', ownerId: 'g1', topicId: 'gt' }, phase: 'failed', error: 'x' });
    assert.equal(asked.length, 0);

    await h.service.settle({ id: 'g1r', topic: { ownerType: 'group', ownerId: 'g1', topicId: 'gt' }, phase: 'completed', message: { id: 'g1r', content: 'ok' } });
    assert.deepEqual(asked, [['a1', {}]]);
    assert.equal(h.service.isTopicLocked('a1', 'task'), true);
    assert.equal(h.service.isAgentLocked('g1'), false);
    assert.equal(h.live().at(-1).delay, 20000);
    assert.equal(h.events.filter(event => event.type === 'topics').at(-1).agentId, 'a1');
    await h.fire();
    assert.equal(h.submitted[0].prompt, '[系统提示:] 做任务');

    // 辅助对话的子话题不参与
    await h.service.settle({ id: 's1', topic: { ownerType: 'agent', ownerId: 'a1', topicId: 'sidechat_1_ab' }, phase: 'completed', message: { id: 's1', content: 'x' } });
    assert.equal(asked.length, 1);
});

test('目标 Agent 的心跳还在进行时延后认领；它自己这一轮结束后把会话交接到新话题', async () => {
    const h = setup();
    await h.service.start('a1', 't1', { startImmediately: true });
    await h.fire();
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r1' }];
    const asked = [];
    h.state.claim = async (agentId, constraints) => {
        asked.push(constraints);
        return { success: true, claim: { agentId, topicId: 'task', requestId: 'r1', heartbeatSeconds: 9, prompt: '' } };
    };
    // 别人的回复结束：a1 正忙，不认领
    await h.finished('b1', 'tb', 'other');
    assert.equal(asked.length, 0);
    assert.equal(h.service.getSession('a1').topicId, 't1');

    await h.finished('a1', 't1', 'reply_1');
    assert.deepEqual(asked, [{ completingMessageId: 'reply_1', skipIdleOnly: true }]);
    const session = h.service.getSession('a1');
    assert.equal(session.topicId, 'task');
    assert.equal(session.claimRequestId, 'r1');
    assert.equal(h.live().at(-1).delay, 9000);
    assert.match(h.toasts().at(-1), /心流锁已交接到新话题/);
});

test('只在空闲时认领的派工：认领途中这位 Agent 另起了会话，请求归还', async () => {
    const h = setup();
    let resolveClaim;
    const claim = { agentId: 'a1', topicId: 'task', requestId: 'run', heartbeatSeconds: 5, idleOnly: true };
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'run', idleOnly: true }];
    h.state.claim = (_agentId, constraints) => (constraints.skipIdleOnly
        ? { success: false, code: 'NOT_FOUND' }
        : new Promise(resolve => { resolveClaim = resolve; }));
    const selecting = h.service.claimPendingTopicForSelection('a1', 'task');
    await tick();
    await h.service.start('a1', 'existing', { agentName: 'A' });
    resolveClaim({ success: true, claim });
    assert.equal((await selecting).code, 'HANDOFF_FAILED');
    assert.equal(h.state.restored[0][1], 'run');
    assert.equal(h.service.getSession('a1').topicId, 'existing');
    assert.deepEqual(await h.service.claimPendingTopicForSelection('a1', 'existing'), { success: true, alreadyLocked: true });
});

test('启动后恢复上次留下的请求：一位 Agent 只有一条时按它认领', async () => {
    const h = setup();
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r1' }];
    const asked = [];
    h.state.claim = async (agentId, constraints) => {
        asked.push(constraints);
        return { success: true, claim: { agentId, topicId: 'task', requestId: 'r1', heartbeatSeconds: 7, prompt: 'p' } };
    };
    await h.service.recoverPendingRequests();
    assert.deepEqual(asked, [{ requestId: 'r1', resume: true }]);
    assert.deepEqual(h.state.listed, [{ includeClaimed: true }], '上次认领了却没发出心跳的也要列出来');
    assert.equal(h.service.isTopicLocked('a1', 'task'), true);
    // 同一条请求不会被认领两次
    await h.service.stop('a1', { silent: true });
    await h.service.recoverPendingRequests();
    assert.equal(h.service.isAgentLocked('a1'), false);
});

// 认领 → 发出第一轮心跳 → 确认，一步一记。会话只在内存里：确认之前程序被强行结束，重启后接着做，不漏也不多发。
test('认领来的请求：第一轮心跳带回执提交，核心收下后才确认；之后的心跳不带回执、不再确认', async () => {
    const h = setup();
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r1' }];
    h.state.claim = async agentId => ({ success: true, claim: { agentId, topicId: 'task', requestId: 'r1', heartbeatSeconds: 7, prompt: 'p' } });
    await h.service.recoverPendingRequests();
    assert.deepEqual(h.state.confirmed, [], '心跳还没发出：请求停在已认领，程序此刻退出的话重启后接着做');

    await h.fire();
    assert.deepEqual(h.submitted[0].receipt, { key: 'flowlock:r1', fingerprint: 'r1' });
    assert.deepEqual(h.state.confirmed, [['a1', 'r1']]);

    await h.finished('a1', 'task', 'reply_1');
    await h.fire();
    assert.equal(h.submitted[1].receipt, undefined);
    assert.equal(h.state.confirmed.length, 1);
});

test('第一轮心跳没交出去（话题忙、出错）不确认；用户停掉这次心流算办完，重启后不再接着做', async () => {
    const h = setup();
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r1' }];
    h.state.claim = async agentId => ({ success: true, claim: { agentId, topicId: 'task', requestId: 'r1', heartbeatSeconds: 7, prompt: 'p' } });
    h.state.submit = async () => ({ success: false, code: 'CONFLICT', error: '话题忙' });
    await h.service.recoverPendingRequests();
    await h.fire();
    assert.deepEqual(h.state.confirmed, []);
    // 改期后的那一次仍是“第一轮”，仍带同一份回执
    h.state.submit = async () => ({ success: true, id: 'q1' });
    await h.fire();
    assert.deepEqual(h.submitted.map(item => item.receipt?.key), ['flowlock:r1', 'flowlock:r1']);
    assert.deepEqual(h.state.confirmed, [['a1', 'r1']]);

    const other = setup();
    other.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r2' }];
    other.state.claim = async agentId => ({ success: true, claim: { agentId, topicId: 'task', requestId: 'r2', heartbeatSeconds: 7, prompt: 'p' } });
    await other.service.recoverPendingRequests();
    await other.service.stop('a1', { silent: true });
    await tick();
    assert.deepEqual(other.state.confirmed, [['a1', 'r2']]);
    assert.equal(other.submitted.length, 0);
});

test('上次运行已经把第一轮心跳交出去、只是没来得及确认：核心认出重发（replayed），不多发一轮，按已完成排下一轮', async () => {
    const h = setup();
    h.state.pending = [{ agentId: 'a1', topicId: 'task', requestId: 'r1' }];
    h.state.claim = async agentId => ({ success: true, claim: { agentId, topicId: 'task', requestId: 'r1', heartbeatSeconds: 7, prompt: 'p' } });
    h.state.submit = async () => ({ success: true, id: 'q1', replayed: true });
    await h.service.recoverPendingRequests();
    await h.fire();
    assert.deepEqual(h.state.confirmed, [['a1', 'r1']]);
    const session = h.service.getSession('a1');
    assert.equal(session.activeMessageId, null, '不会有新的回复来收尾，不能一直等');
    assert.equal(h.live().at(-1).delay, 7000);
});
