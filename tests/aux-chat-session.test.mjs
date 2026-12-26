import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createAuxChatSession, mountAuxChatNotice } from '../modules/renderer/auxChatSession.js';
import { createUnconfirmedSubmits } from '../modules/renderer/unconfirmedSubmits.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what = '条件') {
    for (let i = 0; i < 1000; i++) {
        if (ready()) return;
        await tick();
    }
    assert.fail(`等不到：${what}`);
}
const settle = async () => { for (let i = 0; i < 40; i++) await tick(); };

const agent = { id: 'agent-a', name: '助手甲', avatarUrl: 'a.png', avatarColor: '#123' };
const OPTIONS = { stream: true, systemPromptAppend: '语音模式' };

/**
 * 假的聊天核心：命令落在这里，视图帧由测试按核心的约定推给窗口的订阅。
 * 历史只有它写；窗口读到的就是它这一份。
 */
function fakeCore(t) {
    const core = {
        topics: [], // 新建的话题
        histories: new Map(), // topicId -> 消息
        commands: [],
        connections: [],
        titles: [],
        refuse: null, // (name, body) => 拒绝的答复
    };
    const encoder = new TextEncoder();
    const original = globalThis.fetch;
    globalThis.fetch = async (url, request) => {
        const connection = { topics: JSON.parse(request.body).topics, aborted: false };
        const body = new ReadableStream({
            start(controller) {
                connection.send = frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                connection.drop = () => { connection.aborted = true; controller.close(); };
                request.signal.addEventListener('abort', () => {
                    connection.aborted = true;
                    controller.error(new DOMException('aborted', 'AbortError'));
                });
            },
        });
        core.connections.push(connection);
        return { ok: true, status: 200, body };
    };
    t.after(() => { globalThis.fetch = original; });
    core.api = {
        chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 'view' }),
        async chatCoreCommand(name, body) {
            core.commands.push([name, body]);
            return core.refuse?.(name, body) || { success: true, id: `entry-${core.commands.length}`, replayed: false, queued: false };
        },
        async createNewTopicForAgent(agentId, title) {
            const topicId = `topic_${core.topics.length + 1}`;
            core.topics.push({ agentId, topicId, title });
            core.histories.set(topicId, []);
            return { success: true, topicId };
        },
        getChatHistory: async (agentId, topicId) => structuredClone(core.histories.get(topicId) || []),
        saveAgentTopicTitle: async (agentId, topicId, title) => { core.titles.push([agentId, topicId, title]); return { success: true }; },
    };
    /** 当前话题的订阅（最新一条没断的连接）。 */
    core.view = async topicId => {
        await until(() => core.connections.some(item => !item.aborted && item.topics[0]?.topicId === topicId), `订阅 ${topicId}`);
        return core.connections.findLast(item => !item.aborted && item.topics[0]?.topicId === topicId);
    };
    core.topic = topicId => ({ ownerType: 'agent', ownerId: agent.id, topicId });
    /** 核心把一条消息写进历史，并报给订阅者。 */
    core.admit = (view, topicId, message) => {
        core.histories.get(topicId).push(message);
        view.send({ changes: [{ topic: core.topic(topicId), upsert: message, after: null }] });
    };
    /** 一轮完整的回复：等待 → 正文 → 存好。 */
    core.reply = (view, topicId, id, text) => {
        const saved = { id, role: 'assistant', name: agent.name, content: text, timestamp: 5, finishReason: 'completed' };
        view.send({ turns: [{ id, topic: core.topic(topicId), phase: 'waiting' }] });
        view.send({ turns: [{ id, phase: 'streaming', append: [{ part: 0, text }] }] });
        core.histories.get(topicId).push(saved);
        view.send({ changes: [{ topic: core.topic(topicId), upsert: saved, after: null }], turns: [{ id, phase: 'completed' }] });
        return saved;
    };
    return core;
}

function harness(t, { summarize = null, unconfirmed = undefined } = {}) {
    const core = fakeCore(t);
    const log = [];
    const state = { history: [], shown: [], composer: [], input: '', states: [], topics: [], errors: [], agent };
    const record = (...entry) => log.push(entry);
    const session = createAuxChatSession({
        ...(unconfirmed ? { unconfirmed } : {}),
        api: core.api,
        getAgent: () => state.agent,
        topicTitle: () => '语音通话 测试',
        submitOptions: () => OPTIONS,
        stream: {
            async startStreamingMessage(message) {
                record('start', message.id);
                // 和真的投影一样：同一条已在历史里就原位换成占位，不多出一条
                const placeholder = { id: message.id, role: 'assistant', isPendingStream: true };
                state.history = state.history.some(entry => entry.id === message.id)
                    ? state.history.map(entry => (entry.id === message.id ? placeholder : entry))
                    : [...state.history, placeholder];
                if (!state.shown.includes(message.id)) state.shown.push(message.id);
            },
            appendStreamChunk: (id, chunk) => { record('append', id, chunk); },
            async projectStreamTerminal(id, reason, context, payload) { record('terminal', id, reason, payload.fullResponse); },
            discardStreamingMessage: id => {
                record('discard', id);
                state.history = state.history.filter(message => message.id !== id);
                state.shown = state.shown.filter(shown => shown !== id);
            },
        },
        speech: {
            begin: message => record('speech-begin', message.id),
            append: (id, text) => record('speech', id, text),
            finish: (id, reason) => record('speech-finish', id, reason),
            cancel: id => record('speech-cancel', id),
        },
        view: {
            getHistory: () => state.history,
            setHistory: history => { state.history = history; },
            render: async message => { state.shown.push(message.id); },
            remove: id => {
                state.shown = state.shown.filter(shown => shown !== id);
                state.history = state.history.filter(message => message.id !== id);
            },
            redraw: async history => {
                record('redraw', history.map(message => message.id));
                state.history = history;
                state.shown = history.map(message => message.id);
            },
        },
        // 输入框：放回的字只在窗口内存里，state.input 是此刻框里的内容
        composer: {
            restore: message => { state.composer.push(message.content); state.input = message.content; },
            isEmpty: () => !state.input,
        },
        onState: value => state.states.push(value),
        onTopic: topicId => state.topics.push(topicId),
        summarize,
        reportError: (...args) => state.errors.push(args),
    });
    t.after(() => session.close());
    const busy = () => state.states.at(-1)?.busy;
    const names = kind => log.filter(entry => entry[0] === kind);
    return { core, session, state, log, busy, names };
}

const user = (id, content = '你好') => ({ id, role: 'user', content, timestamp: 1 });

test('第一次发送才建话题；提问交给核心，回复由核心的视图画出、边收边读', async t => {
    const h = harness(t);
    assert.equal(h.session.topicId(), null);
    assert.equal(h.core.connections.length, 0, '没发过消息不订阅');

    await h.session.send(user('u1'));
    assert.deepEqual(h.core.topics, [{ agentId: 'agent-a', topicId: 'topic_1', title: '语音通话 测试' }]);
    assert.deepEqual(h.state.topics, ['topic_1']);
    assert.deepEqual(h.core.commands, [['submit', {
        topic: h.core.topic('topic_1'), message: user('u1'), trigger: 'reply', immediate: true, options: OPTIONS,
    }]]);
    assert.deepEqual(h.state.shown, ['u1'], '提问气泡先放出');
    assert.equal(h.busy(), true, '核心收下后、回复出现前也算在忙');
    await assert.rejects(h.session.send(user('u2')), /还在回复中/);

    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    await settle();
    h.core.admit(view, 'topic_1', user('u1'));
    const saved = h.core.reply(view, 'topic_1', 'reply_1', '你好呀。');
    await until(() => h.names('terminal').length === 1, '回复收尾');
    await settle();

    assert.deepEqual(h.names('start'), [['start', 'reply_1']]);
    assert.deepEqual(h.names('append'), [['append', 'reply_1', '你好呀。']]);
    assert.deepEqual(h.names('terminal'), [['terminal', 'reply_1', 'completed', '你好呀。']]);
    assert.deepEqual(h.log.filter(entry => entry[0].startsWith('speech')), [
        ['speech-begin', 'reply_1'], ['speech', 'reply_1', '你好呀。'], ['speech-finish', 'reply_1', 'completed'],
    ]);
    assert.equal(h.names('redraw').length, 0, '自己发的、核心回的都不必重画');
    assert.deepEqual(h.state.history, [user('u1'), saved], '画面上的历史与核心存的逐条相同');
    assert.equal(h.busy(), false);
    assert.deepEqual(h.state.errors, []);

    // 第二轮沿用同一个话题
    await h.session.send(user('u2', '再说一句'));
    assert.equal(h.core.topics.length, 1);
    assert.equal(h.core.commands.at(-1)[1].topic.topicId, 'topic_1');
});

test('核心没收下：气泡撤掉并报错，话题留着下次用', async t => {
    const h = harness(t);
    h.core.refuse = name => (name === 'submit' ? { success: false, error: '聊天核心未启动', code: 'CORE_UNAVAILABLE' } : null);
    await assert.rejects(h.session.send(user('u1')), /聊天核心未启动/);
    assert.deepEqual(h.state.shown, []);
    assert.deepEqual(h.state.history, []);
    assert.equal(h.busy(), false);
    h.core.refuse = null;
    await h.session.send(user('u1'));
    assert.equal(h.core.topics.length, 1, '不为重试再建一个话题');
    assert.deepEqual(h.state.shown, ['u1']);
});

test('投递过了期限就不交给核心', async t => {
    const h = harness(t);
    await assert.rejects(h.session.send(user('u1'), { deadline: Date.now() - 1 }), /过期/);
    assert.deepEqual(h.core.commands, []);
    assert.deepEqual(h.state.shown, []);
});

test('重新回复：提交 removeFrom，旧回复在核心换掉时移除，新回复接上', async t => {
    const h = harness(t);
    await h.session.send(user('u1'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1'));
    h.core.reply(view, 'topic_1', 'reply_1', '第一版');
    await until(() => h.names('terminal').length === 1 && h.busy() === false, '第一轮结束');

    const accepted = await h.session.regenerate('reply_1');
    assert.equal(accepted.success, true);
    assert.deepEqual(h.core.commands.at(-1), ['submit', {
        topic: h.core.topic('topic_1'), removeFrom: 'reply_1', trigger: 'reply', immediate: true, options: OPTIONS,
    }]);
    assert.equal(h.busy(), true);

    // 核心：先给出等待中的新回复（带 replaces，此刻旧回复还在历史里），请求发出时才移除旧回复
    view.send({ turns: [{ id: 'reply_2', topic: h.core.topic('topic_1'), phase: 'waiting', replaces: ['reply_1'] }] });
    await until(() => h.names('start').length === 2, '新回复气泡');
    assert.ok(h.state.shown.includes('reply_1'), '请求发出前旧回复还在');
    h.core.histories.set('topic_1', [user('u1')]);
    view.send({ changes: [{ topic: h.core.topic('topic_1'), remove: ['reply_1'] }] });
    await until(() => !h.state.shown.includes('reply_1'), '旧回复移除');
    assert.deepEqual(h.state.shown, ['u1', 'reply_2'], '新回复气泡不受影响');
    assert.equal(h.names('redraw').length, 0);

    const saved = { id: 'reply_2', role: 'assistant', content: '第二版', timestamp: 9, finishReason: 'completed' };
    view.send({ turns: [{ id: 'reply_2', phase: 'streaming', append: [{ part: 0, text: '第二版' }] }] });
    h.core.histories.get('topic_1').push(saved);
    view.send({ changes: [{ topic: h.core.topic('topic_1'), upsert: saved, after: 'u1' }], turns: [{ id: 'reply_2', phase: 'completed' }] });
    await until(() => h.names('terminal').length === 2 && h.busy() === false, '第二轮结束');
    assert.deepEqual(h.state.history, [user('u1'), saved]);
    assert.deepEqual(h.state.errors, []);
});

test('话题正忙时重新回复被核心拒绝：原样带回，不改画面', async t => {
    const h = harness(t);
    assert.equal((await h.session.regenerate('x')).success, false, '还没有话题');
    await h.session.send(user('u1'));
    h.core.refuse = () => ({ success: false, error: '话题正在回复或有待处理的消息', code: 'CONFLICT' });
    const shown = [...h.state.shown];
    assert.deepEqual(await h.session.regenerate('reply_1'), { success: false, error: '话题正在回复或有待处理的消息', code: 'CONFLICT' });
    assert.deepEqual(h.state.shown, shown);
});

test('请求没能发出：提问不丢，显示原因；继续与撤回都交给核心，撤回的提问回到输入框', async t => {
    const h = harness(t);
    await h.session.send(user('u1', '这句别丢'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    // 主窗口没能组装请求：核心把意图放回队首并暂停
    const queued = { id: 'entry-1', messageId: 'u1', preview: '这句别丢' };
    view.send({ queues: [{ topic: h.core.topic('topic_1'), queue: [queued], returned: [], paused: '请求组装超时' }] });
    await until(() => h.state.states.at(-1)?.pending, '暂停的排队');
    assert.deepEqual(h.state.states.at(-1).pending, { id: 'entry-1', reason: '请求组装超时', text: '这句别丢' });
    assert.deepEqual(h.state.shown, [], '没入场的提问由提示行显示，不留气泡');
    assert.equal(h.busy(), true);
    await assert.rejects(h.session.send(user('u2')), /请先处理/);

    await h.session.resume();
    assert.deepEqual(h.core.commands.at(-1), ['resume', { topic: h.core.topic('topic_1') }]);
    await h.session.withdraw();
    assert.deepEqual(h.core.commands.at(-1), ['withdraw', { topic: h.core.topic('topic_1'), id: 'entry-1' }]);

    view.send({ queues: [{ topic: h.core.topic('topic_1'), queue: [], returned: [{ id: 'entry-1', message: user('u1', '这句别丢') }], paused: null }] });
    await until(() => h.state.composer.length === 1, '提问退回');
    assert.deepEqual(h.state.composer, ['这句别丢']);
    assert.equal(h.busy(), false);
    // 这个窗口没有草稿文件：字只在输入框里，关窗就没了。所以先不签收，核心继续留着这条。
    await settle();
    assert.ok(!h.core.commands.some(([name]) => name === 'confirm-returned'), '字还在输入框里：不签收');
    // 同一批退回再给一遍不重复放回，也不签收
    view.send({ queues: [{ topic: h.core.topic('topic_1'), queue: [], returned: [{ id: 'entry-1', message: user('u1', '这句别丢') }], paused: null }] });
    await settle();
    assert.equal(h.state.composer.length, 1);
    assert.ok(!h.core.commands.some(([name]) => name === 'confirm-returned'));
    // 用户改了几个字：还在框里，仍不签收；清空了才签收
    h.state.input = '这句别丢了';
    h.session.composerChanged();
    await settle();
    assert.ok(!h.core.commands.some(([name]) => name === 'confirm-returned'));
    h.state.input = '';
    h.session.composerChanged();
    await until(() => h.core.commands.at(-1)[0] === 'confirm-returned', '签收');
    assert.deepEqual(h.core.commands.at(-1), ['confirm-returned', { topic: h.core.topic('topic_1'), ids: ['entry-1'] }]);
});

test('退回的提问由用户重新发出后才签收；没处理就关窗的不签收，留在核心里', async t => {
    const returned = h => ({ queues: [{ topic: h.core.topic('topic_1'), queue: [], returned: [{ id: 'entry-1', message: user('u1', '这句别丢') }], paused: null }] });
    const h = harness(t);
    await h.session.send(user('u1', '这句别丢'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], activity: [], ...returned(h) });
    await until(() => h.state.composer.length === 1, '提问退回');
    // 别处代发的一条（桌宠）不动输入框：发成了也不算用户处理过
    await h.session.send(user('pet', '桌宠的话'));
    await settle();
    assert.ok(!h.core.commands.some(([name]) => name === 'confirm-returned'));
    view.send({ queues: [{ topic: h.core.topic('topic_1'), queue: [], returned: returned(h).queues[0].returned, paused: null }], turns: [] });
    h.core.admit(view, 'topic_1', user('pet', '桌宠的话'));
    h.core.reply(view, 'topic_1', 'reply_1', '好');
    await until(() => h.busy() === false, '回复结束');
    // 用户把放回的字发出去：窗口先清空输入框再提交，核心收下后签收
    h.state.input = '';
    await h.session.send(user('u2', '这句别丢'));
    await until(() => h.core.commands.at(-1)[0] === 'confirm-returned', '签收');
    assert.deepEqual(h.core.commands.at(-1), ['confirm-returned', { topic: h.core.topic('topic_1'), ids: ['entry-1'] }]);

    const closing = harness(t);
    await closing.session.send(user('u1', '这句别丢'));
    const other = await closing.core.view('topic_1');
    other.send({ reset: true, turns: [], activity: [], ...returned(closing) });
    await until(() => closing.state.composer.length === 1, '提问退回');
    await closing.session.close();
    await settle();
    assert.ok(!closing.core.commands.some(([name]) => name === 'confirm-returned'), '关窗不签收：主窗口打开这个话题时放回它的输入框并存草稿');
});

test('停止只发命令；已收到的部分由核心收尾', async t => {
    const h = harness(t);
    assert.deepEqual(await h.session.stop(), { success: true }, '没有话题时什么都不做');
    await h.session.send(user('u1'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1'));
    view.send({ turns: [{ id: 'reply_1', topic: h.core.topic('topic_1'), phase: 'streaming', append: [{ part: 0, text: '说到一半' }] }] });
    await until(() => h.names('append').length === 1, '正文');
    await h.session.stop();
    assert.deepEqual(h.core.commands.at(-1), ['stop', { topic: h.core.topic('topic_1'), reply: 'reply_1' }], '带上正在显示的那条回复');
    const saved = { id: 'reply_1', role: 'assistant', content: '说到一半', timestamp: 5, finishReason: 'cancelled' };
    h.core.histories.get('topic_1').push(saved);
    view.send({ changes: [{ topic: h.core.topic('topic_1'), upsert: saved, after: null }], turns: [{ id: 'reply_1', phase: 'cancelled' }] });
    await until(() => h.names('terminal').length === 1 && h.busy() === false, '收尾');
    assert.deepEqual(h.names('terminal'), [['terminal', 'reply_1', 'cancelled', '说到一半']]);
    assert.deepEqual(h.names('speech-finish'), [['speech-finish', 'reply_1', 'cancelled']]);
    assert.deepEqual(h.state.history, [user('u1'), saved]);
});

test('视图重连后核心从头给全文：已经念过的不再念', async t => {
    const h = harness(t);
    await h.session.send(user('u1'));
    let view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1'));
    view.send({ turns: [{ id: 'reply_1', topic: h.core.topic('topic_1'), phase: 'streaming', append: [{ part: 0, text: '第一句。' }] }] });
    await until(() => h.names('speech').length === 1, '第一句');
    // 连接断开，窗口自己重连；新连接的第一帧带着进行中回复的全部内容
    view.drop();
    await new Promise(resolve => setTimeout(resolve, 250));
    view = await h.core.view('topic_1');
    view.send({
        reset: true, queues: [], activity: [],
        turns: [{ id: 'reply_1', topic: h.core.topic('topic_1'), phase: 'streaming', append: [{ part: 0, text: '第一句。第二句。' }] }],
    });
    await until(() => h.names('speech').length === 2, '重连后的新内容');
    assert.deepEqual(h.names('speech'), [['speech', 'reply_1', '第一句。'], ['speech', 'reply_1', '第二句。']]);
    assert.deepEqual(h.names('append').at(-1), ['append', 'reply_1', '第一句。第二句。'], '气泡照常从头画');
    view.send({ turns: [{ id: 'reply_1', phase: 'streaming', append: [{ part: 0, text: '第三句。' }] }] });
    await until(() => h.names('speech').length === 3, '后续正文');
    assert.deepEqual(h.names('speech').at(-1), ['speech', 'reply_1', '第三句。']);
    assert.equal(h.names('speech-cancel').length, 0, '朗读没有被打断');
});

test('窗口复用：停下旧话题、清空画面，下一次发送另建话题；旧话题的迟到帧不再影响画面', async t => {
    const h = harness(t);
    await h.session.send(user('u1'));
    const first = await h.core.view('topic_1');
    first.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(first, 'topic_1', user('u1'));
    first.send({ turns: [{ id: 'reply_1', topic: h.core.topic('topic_1'), phase: 'streaming', append: [{ part: 0, text: '旧话题' }] }] });
    await until(() => h.names('append').length === 1, '旧话题正文');

    await h.session.reset();
    assert.equal(h.session.topicId(), null);
    assert.deepEqual(h.core.commands.filter(([name]) => name === 'stop'), [['stop', { topic: h.core.topic('topic_1'), reply: 'reply_1' }]], '旧话题里那条回复被停下');
    assert.equal(first.aborted, true, '旧话题退订');
    assert.deepEqual(h.state.shown, []);
    assert.deepEqual(h.state.history, []);
    assert.equal(h.busy(), false);
    assert.deepEqual(h.names('discard'), [['discard', 'reply_1']]);

    h.state.agent = { ...agent, id: 'agent-b' };
    await h.session.send(user('u2'));
    assert.deepEqual(h.core.topics.map(topic => [topic.agentId, topic.topicId]), [['agent-a', 'topic_1'], ['agent-b', 'topic_2']]);
    assert.deepEqual(h.core.commands.at(-1)[1].topic, { ownerType: 'agent', ownerId: 'agent-b', topicId: 'topic_2' });
    assert.deepEqual(h.state.shown, ['u2']);
    assert.deepEqual(h.core.histories.get('topic_1'), [user('u1')], '旧会话留在它自己的话题里');
});

test('关窗：停下回复，按核心存好的历史起名；之后不再接受发送', async t => {
    const titles = [];
    const h = harness(t, { summarize: async (history, name) => { titles.push([history.map(message => message.id), name]); return '问候'; } });
    await h.session.send(user('u1'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1'));
    h.core.reply(view, 'topic_1', 'reply_1', '你好');
    await until(() => h.busy() === false && h.names('terminal').length === 1, '回复结束');

    await h.session.close();
    assert.ok(!h.core.commands.some(([name]) => name === 'stop'), '没有回复在进行：不发停止，免得停掉话题里后来的回复');
    assert.deepEqual(titles, [[['u1', 'reply_1'], '助手甲']]);
    assert.deepEqual(h.core.titles, [['agent-a', 'topic_1', '问候']]);
    assert.equal(view.aborted, true);
    assert.ok(!h.core.commands.some(([name]) => name === 'history'), '窗口不整段保存历史');
    await assert.rejects(h.session.send(user('u2')), /正在关闭/);
});

test('没发过消息就关窗：不建话题、不发命令', async t => {
    const h = harness(t, { summarize: async () => assert.fail('不应起名') });
    await h.session.close();
    assert.deepEqual(h.core.topics, []);
    assert.deepEqual(h.core.commands, []);
});

test('别处改了历史（主窗口编辑）：没有回复在显示时整页重画', async t => {
    const h = harness(t);
    await h.session.send(user('u1'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1'));
    await settle();
    const edited = user('u1', '改过的提问');
    h.core.histories.set('topic_1', [edited]);
    view.send({ changes: [{ topic: h.core.topic('topic_1'), upsert: edited, after: null }] });
    await until(() => h.names('redraw').length === 1, '重画');
    assert.deepEqual(h.state.history, [edited]);
});

test('提示行：暂停时显示原因与两个按钮，按钮各发一条命令', async t => {
    const dom = new JSDOM('<div class="chat-messages-container"><div id="chat"></div></div>');
    t.after(() => dom.window.close());
    const calls = [];
    const update = mountAuxChatNotice({
        root: dom.window.document.getElementById('chat'),
        getSession: () => ({
            resume: async () => { calls.push('resume'); return { success: true }; },
            withdraw: async () => { calls.push('withdraw'); return { success: false, error: '这条消息已不在排队中' }; },
        }),
    });
    const row = dom.window.document.querySelector('.aux-chat-notice');
    assert.equal(row.hidden, true);
    update({ busy: true, pending: { id: 'e1', reason: '请求组装超时', text: '你好' } });
    assert.equal(row.hidden, false);
    assert.equal(row.querySelector('.aux-chat-notice-text').textContent, '消息尚未发出：请求组装超时');
    const [resume, withdraw] = row.querySelectorAll('button');
    assert.deepEqual([resume.textContent, withdraw.textContent], ['继续', '撤回']);
    assert.equal(resume.title, '', '不用悬停提示');
    resume.click();
    withdraw.click();
    await settle();
    assert.deepEqual(calls, ['resume', 'withdraw']);
    assert.match(row.querySelector('.aux-chat-notice-text').textContent, /已不在排队中/);
    update({ busy: false, pending: null });
    assert.equal(row.hidden, true);
});

test('关窗时有回复在进行：带着那条回复的标识停下；刚提交、气泡还没出来的照旧停话题', async t => {
    const h = harness(t);
    await h.session.send(user('u1'));
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1'));
    view.send({ turns: [{ id: 'reply_1', topic: h.core.topic('topic_1'), phase: 'streaming', append: [{ part: 0, text: '说到一半' }] }] });
    await until(() => h.names('append').length === 1, '正文');
    await h.session.close();
    assert.deepEqual(h.core.commands.filter(([name]) => name === 'stop'), [['stop', { topic: h.core.topic('topic_1'), reply: 'reply_1' }]]);

    const early = harness(t);
    await early.session.send(user('u1'));
    await early.session.close();
    assert.deepEqual(early.core.commands.filter(([name]) => name === 'stop'), [['stop', { topic: early.core.topic('topic_1') }]]);
});

test('提交没等到答复：文字留在输入框，原样重发带着同一份回执和同一个消息标识', async t => {
    const data = new Map();
    const unconfirmed = createUnconfirmedSubmits({
        storage: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) },
    });
    const h = harness(t, { unconfirmed });
    const receipt = { key: 'host:1', fingerprint: 'f1' };
    h.core.refuse = name => (name === 'submit'
        ? { success: false, code: 'SUBMIT_UNCONFIRMED', unconfirmed: true, receipt, error: '聊天核心没有答复' } : null);
    await assert.rejects(h.session.send(user('u1', '在吗')), /没有答复/);
    assert.equal(h.core.commands.at(-1)[1].receipt, undefined, '第一次由主进程自己生成回执');
    // 用户原样再发一次：窗口给了新标识，会话换回那次的
    h.core.refuse = null;
    await h.session.send(user('u2', '在吗'));
    const [, resent] = h.core.commands.at(-1);
    assert.deepEqual(resent.receipt, receipt);
    assert.equal(resent.message.id, 'u1');
    // 有了明确答复：之后的发送是新消息
    const view = await h.core.view('topic_1');
    view.send({ reset: true, turns: [], queues: [], activity: [] });
    h.core.admit(view, 'topic_1', user('u1', '在吗'));
    h.core.reply(view, 'topic_1', 'reply_1', '在');
    await until(() => h.busy() === false, '回复结束');
    await h.session.send(user('u3', '在吗'));
    assert.equal(h.core.commands.at(-1)[1].receipt, undefined);
    assert.equal(h.core.commands.at(-1)[1].message.id, 'u3');
});

test('提示行：聊天核心不在运行时写明现状，回复中的气泡停住；恢复后撤掉', async t => {
    const dom = new JSDOM('<div class="chat-messages-container"><div id="chat"><div class="message-item assistant streaming" data-message-id="r1"></div></div></div>');
    t.after(() => dom.window.close());
    let notify = null;
    const update = mountAuxChatNotice({
        root: dom.window.document.getElementById('chat'),
        getSession: () => ({}),
        api: {
            getChatCoreState: async () => ({ status: 'ready' }),
            onChatCoreState: listener => { notify = listener; return () => {}; },
        },
    });
    const row = dom.window.document.querySelector('.aux-chat-notice');
    const bubble = dom.window.document.querySelector('.message-item');
    await settle();
    assert.equal(row.hidden, true);
    notify({ status: 'restarting', message: '聊天核心未运行，正在重新启动' });
    assert.equal(row.hidden, false);
    assert.equal(row.textContent, '聊天核心未运行，正在重新启动', '一整句，不带按钮');
    assert.equal(row.querySelector('[title]'), null, '不用悬停提示');
    assert.equal(bubble.classList.contains('vcp-paused'), true);
    // 核心停着时暂停的排队仍记着，恢复后照常显示
    update({ busy: true, pending: { id: 'e1', reason: '请求组装超时', text: '你好' } });
    assert.equal(row.textContent, '聊天核心未运行，正在重新启动');
    notify({ status: 'ready' });
    assert.equal(bubble.classList.contains('vcp-paused'), false);
    assert.equal(row.querySelector('.aux-chat-notice-text').textContent, '消息尚未发出：请求组装超时');
    assert.equal(row.querySelectorAll('button').length, 2);
    update({ busy: false, pending: null });
    assert.equal(row.hidden, true);
});
