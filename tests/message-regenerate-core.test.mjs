import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMessageContextMenu } from '../modules/renderer/messageContextMenu.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

// 主窗口单聊的“重新回复”只向聊天核心提交一条意图；历史由核心改，这里只管预览。
function fixture(t, { ids = ['question', 'reply'], submit, settings = {}, confirm = async () => true, settled } = {}) {
    const dom = new JSDOM('<!doctype html><div class="chat-messages-container"><div id="chat"></div></div>');
    const doc = dom.window.document;
    const chat = doc.getElementById('chat');
    const bubble = (id, kind = '') => {
        const item = doc.createElement('article');
        item.className = `message-item ${kind}`.trim();
        item.dataset.messageId = id;
        return chat.appendChild(item);
    };
    const state = {
        history: ids.map((id, index) => ({ id, role: index % 2 ? 'assistant' : 'user', content: id, timestamp: index })),
        topicId: 'topic-1',
        commands: [],
        notices: [],
        confirms: [],
        writes: 0,
    };
    state.history.forEach(message => bubble(message.id));
    const menu = createMessageContextMenu();
    t.after(() => { menu.dispose(); dom.window.close(); });
    const forbidden = name => () => assert.fail(`重新回复不应调用 ${name}`);
    menu.initializeContextMenu({
        chatMessagesDiv: chat,
        electronAPI: {
            chatCoreCommand: async (name, body) => {
                state.commands.push([name, body]);
                return submit ? submit(state) : { success: true, id: 'entry-1' };
            },
            getChatHistory: forbidden('getChatHistory'),
            getAgentConfig: forbidden('getAgentConfig'),
            sendToVCP: forbidden('sendToVCP'),
            topicAdmissionAcquire: forbidden('topicAdmissionAcquire'),
            topicAdmissionRelease: forbidden('topicAdmissionRelease'),
        },
        uiHelper: {
            showToastNotification: message => state.notices.push(message),
            showConfirmDialog: async text => { state.confirms.push([text, hidden()]); return confirm(state); },
            scrollToBottom() {},
        },
        currentChatHistoryRef: { get: () => state.history, set: () => { state.writes += 1; } },
        currentSelectedItemRef: { get: () => ({ id: 'agent-1', type: 'agent', name: 'Nova', config: {} }) },
        currentTopicIdRef: { get: () => state.topicId },
        globalSettingsRef: { get: () => settings },
        historyMutationAuthority: {
            mutate: forbidden('historyMutationAuthority.mutate'),
            ...(settled ? { settled } : {}),
        },
    }, {
        renderMessage: async message => bubble(message.id, message.isThinking ? 'thinking' : ''),
        removeMessageById: forbidden('removeMessageById'),
        startStreamingMessage: forbidden('startStreamingMessage'),
    });
    const hidden = () => [...chat.children].filter(node => node.classList.contains('regenerate-hidden')).map(node => node.dataset.messageId);
    const shown = () => [...chat.children].filter(node => !node.classList.contains('regenerate-hidden')).map(node => node.dataset.messageId);
    const thinking = () => chat.querySelectorAll('.thinking').length;
    return { dom, chat, bubble, menu, state, hidden, shown, thinking, regenerate: id => menu.handleRegenerateResponse(state.history.find(message => message.id === id)) };
}

test('重新回复只提交一条意图，旧回复当场收起，核心的气泡出现时占位让位', async t => {
    const f = fixture(t);
    const pending = f.regenerate('reply');
    // 同一次点击内：旧回复收起、出现“思考中”，历史没有动
    assert.deepEqual(f.hidden(), ['reply']);
    assert.equal(f.thinking(), 1);
    await pending;
    assert.deepEqual(f.state.commands, [['submit', {
        topic: { ownerType: 'agent', ownerId: 'agent-1', topicId: 'topic-1' },
        removeFrom: 'reply', trigger: 'reply', immediate: true,
    }]]);
    assert.equal(f.state.writes, 0, '窗口不改历史');
    assert.deepEqual(f.state.history.map(message => message.id), ['question', 'reply']);
    assert.deepEqual(f.hidden(), ['reply'], '核心收下后旧回复保持收起');
    assert.equal(f.thinking(), 1);

    // 核心的 removeFrom 经历史同步移除旧气泡，随后它的回复气泡出现
    f.chat.querySelector('[data-message-id="reply"]').remove();
    await tick();
    assert.equal(f.thinking(), 1, '旧气泡移除不影响占位');
    f.bubble('reply_core', 'thinking streaming');
    await tick();
    assert.deepEqual([...f.chat.children].map(node => node.dataset.messageId), ['question', 'reply_core']);
});

test('视图帧比提交的答复先到时，占位同样只留一个', async t => {
    let release;
    const f = fixture(t, { submit: () => new Promise(resolve => { release = resolve; }) });
    const pending = f.regenerate('reply');
    await tick();
    f.chat.querySelector('[data-message-id="reply"]').remove();
    f.bubble('reply_core', 'thinking streaming');
    await tick();
    assert.deepEqual([...f.chat.children].map(node => node.dataset.messageId), ['question', 'reply_core']);
    release({ success: true });
    await pending;
    assert.deepEqual([...f.chat.children].map(node => node.dataset.messageId), ['question', 'reply_core']);
    assert.deepEqual(f.state.notices, []);
});

test('话题忙时核心拒绝：提示，并把旧回复原样放回', async t => {
    const f = fixture(t, { submit: () => ({ success: false, error: '话题正在回复或有待处理的消息' }) });
    const before = [...f.chat.children];
    await f.regenerate('reply');
    assert.deepEqual([...f.chat.children], before);
    assert.deepEqual(f.hidden(), []);
    assert.equal(f.thinking(), 0);
    assert.match(f.state.notices.at(-1), /话题暂不可重新回复：话题正在回复或有待处理的消息/);
    assert.equal(f.state.writes, 0);
});

test('提交抛错与编辑未存盘都不留下预览', async t => {
    const thrown = fixture(t, { submit: () => { throw new Error('聊天核心未启动'); } });
    await thrown.regenerate('reply');
    assert.deepEqual(thrown.shown(), ['question', 'reply']);
    assert.match(thrown.state.notices.at(-1), /聊天核心未启动/);

    const unsaved = fixture(t, { settled: async () => false });
    await unsaved.regenerate('reply');
    assert.deepEqual(unsaved.shown(), ['question', 'reply']);
    assert.deepEqual(unsaved.state.commands, []);
    assert.match(unsaved.state.notices.at(-1), /没有保存成功/);
});

test('后面还有对话时先确认再收起；取消不提交，关闭确认设置则直接提交', async t => {
    const ids = ['question', 'reply', 'later'];
    const cancelled = fixture(t, { ids, confirm: async () => false });
    await cancelled.regenerate('reply');
    assert.equal(cancelled.state.confirms.length, 1);
    assert.match(cancelled.state.confirms[0][0], /还有 1 条对话记录/);
    assert.deepEqual(cancelled.state.confirms[0][1], [], '确认框出现时旧回复还在');
    assert.deepEqual(cancelled.state.commands, []);
    assert.deepEqual(cancelled.shown(), ids);

    const confirmed = fixture(t, { ids });
    await confirmed.regenerate('reply');
    assert.deepEqual(confirmed.hidden(), ['reply', 'later']);
    assert.equal(confirmed.state.commands[0][1].removeFrom, 'reply');

    const silent = fixture(t, { ids, settings: { enableRegenerateConfirmation: false } });
    await silent.regenerate('reply');
    assert.equal(silent.state.confirms.length, 0);
    assert.equal(silent.state.commands.length, 1);
});

test('确认期间切走话题不提交；提交未答复时再点一次不会重复', async t => {
    const away = fixture(t, { ids: ['question', 'reply', 'later'], confirm: async state => { state.topicId = 'topic-2'; return true; } });
    await away.regenerate('reply');
    assert.deepEqual(away.state.commands, []);
    assert.deepEqual(away.hidden(), []);

    let release;
    const twice = fixture(t, { submit: () => new Promise(resolve => { release = resolve; }) });
    const first = twice.regenerate('reply');
    await tick();
    await twice.regenerate('reply');
    assert.equal(twice.state.commands.length, 1);
    assert.equal(twice.thinking(), 1);
    release({ success: true });
    await first;
});

test('核心收下后迟迟没有回复气泡：撤掉预览，按历史原样显示', async t => {
    const f = fixture(t);
    // 占位与等待用的是窗口的计时器
    const timers = [];
    f.dom.window.setTimeout = (fn, ms) => { timers.push([fn, ms]); return timers.length; };
    f.dom.window.clearTimeout = () => {};
    await f.regenerate('reply');
    assert.deepEqual(f.hidden(), ['reply']);
    assert.equal(timers.length, 1);
    timers[0][0]();
    assert.deepEqual(f.shown(), ['question', 'reply']);
    assert.equal(f.thinking(), 0);
});

test('不是当前 Agent 话题里的助手消息时不提交', async t => {
    const f = fixture(t);
    await f.menu.handleRegenerateResponse(f.state.history[0]);
    assert.deepEqual(f.state.commands, []);
    assert.match(f.state.notices.at(-1), /只能为 Agent 的回复/);
});

test('语音、划词窗口的重新回复带上本窗口的组装参数', async t => {
    const f = fixture(t);
    const options = { stream: true, systemPromptAppend: '语音模式' };
    f.menu.setContextMenuDependencies({ coreSubmitOptions: () => options });
    await f.regenerate('reply');
    assert.deepEqual(f.state.commands, [['submit', {
        topic: { ownerType: 'agent', ownerId: 'agent-1', topicId: 'topic-1' },
        removeFrom: 'reply', trigger: 'reply', immediate: true, options,
    }]]);
    assert.deepEqual(f.state.notices, []);
});

// 右键“中止回复”：单聊带上被点的那条回复的标识，停止到达核心时它若已经结束，不会误停话题里的下一条回复。
test('右键中止回复：单聊与群聊的停止都带这条回复的标识', async t => {
    const f = fixture(t);
    const stop = async message => {
        const item = f.bubble(message.id, 'streaming');
        f.menu.showContextMenu({ preventDefault() {}, clientX: 0, clientY: 0, pageX: 0, pageY: 0 }, item, message);
        const option = [...f.dom.window.document.querySelectorAll('#chatContextMenu .context-menu-item')]
            .find(node => /中止回复/.test(node.textContent));
        assert.ok(option, '进行中的回复有“中止回复”');
        option.click();
        await tick();
        return f.state.commands.at(-1);
    };
    assert.deepEqual(await stop({ id: 'reply-live', role: 'assistant', isThinking: true }), ['stop', {
        topic: { ownerType: 'agent', ownerId: 'agent-1', topicId: 'topic-1' }, reply: 'reply-live',
    }]);
    assert.deepEqual(await stop({ id: 'member-live', role: 'assistant', isThinking: true, isGroupMessage: true, groupId: 'g1' }), ['stop', {
        topic: { ownerType: 'group', ownerId: 'g1', topicId: 'topic-1' }, reply: 'member-live',
    }]);
});

// 群聊的重做只有一条路（右键菜单与中键都调 handleGroupRedo）：先等刚才的编辑存完，后面还有发言时先确认，再向核心提交一项意图。
test('群聊重做：一条意图交给核心；编辑没存成不提交；后面还有发言先确认，取消或换了话题就不提交', async t => {
    const dom = new JSDOM('<!doctype html><div class="chat-messages-container"><div id="chat"></div></div>');
    const menu = createMessageContextMenu();
    t.after(() => { menu.dispose(); dom.window.close(); });
    const state = {
        history: [
            { id: 'u1', role: 'user', content: '问' },
            { id: 'm1', role: 'assistant', content: '甲答', isGroupMessage: true, agentId: 'a1' },
            { id: 'm2', role: 'assistant', content: '乙答', isGroupMessage: true, agentId: 'a2' },
        ],
        topicId: 'gt', commands: [], notices: [], confirms: 0, confirm: true, settled: true,
    };
    menu.initializeContextMenu({
        chatMessagesDiv: dom.window.document.getElementById('chat'),
        electronAPI: { chatCoreCommand: async (name, body) => { state.commands.push([name, body]); return { success: true }; } },
        uiHelper: {
            showToastNotification: message => state.notices.push(message),
            showConfirmDialog: async () => { state.confirms += 1; return typeof state.confirm === 'function' ? state.confirm() : state.confirm; },
        },
        currentChatHistoryRef: { get: () => state.history },
        currentSelectedItemRef: { get: () => ({ id: 'g1', type: 'group' }) },
        currentTopicIdRef: { get: () => state.topicId },
        globalSettingsRef: { get: () => ({}) },
        historyMutationAuthority: { settled: async () => state.settled },
    }, {});
    const redo = id => menu.handleGroupRedo(state.history.find(message => message.id === id));
    const intent = (id, agentId) => ['submit', {
        topic: { ownerType: 'group', ownerId: 'g1', topicId: 'gt' }, trigger: 'reply', remove: id, speakers: [agentId],
    }];

    await redo('m2'); // 最后一条：不用确认
    assert.deepEqual(state.commands, [intent('m2', 'a2')]);
    assert.equal(state.confirms, 0);

    await redo('m1'); // 后面还有发言：确认后提交
    assert.equal(state.confirms, 1);
    assert.deepEqual(state.commands.at(-1), intent('m1', 'a1'));

    state.confirm = false;
    await redo('m1');
    state.confirm = () => { state.topicId = 'other'; return true; };
    await redo('m1');
    state.topicId = 'gt';
    state.confirm = true;
    state.settled = false;
    await redo('m2');
    assert.equal(state.commands.length, 2, '取消、换了话题、编辑没存成：都不提交');
    assert.deepEqual(state.notices, ['刚才的编辑没有保存成功，未重新回复']);
});
