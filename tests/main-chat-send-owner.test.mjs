import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMainChatSendOwner } from '../modules/renderer/mainChatSendOwner.js';

const ref = value => ({ get: () => value, set: next => (value = next) });
const button = () => {
    const classes = new Set();
    return {
        innerHTML: '<span>send</span>', dataset: {}, title: '', attributes: {},
        classList: { toggle(name, active) { active ? classes.add(name) : classes.delete(name); }, contains: name => classes.has(name) },
        setAttribute(name, value) { this.attributes[name] = value; },
    };
};

function harness({ history = [], item = { id: 'agent-a', type: 'agent' }, element = null, continueReply = undefined } = {}) {
    const sendButton = button();
    const historyRef = ref(history);
    const calls = [];
    const owner = createMainChatSendOwner({
        button: sendButton,
        messagesRoot: { querySelector: () => element },
        historyRef,
        selectedItemRef: ref(item),
        topicIdRef: ref('topic-a'),
        streamProjection: {
            getActiveStreamingMessageId: () => null,
            getActiveStreamingContext: () => null,
            discardStreamingMessage: id => calls.push(['discard', id]),
        },
        chatAPI: {
            chatCoreCommand: async (name, body) => (calls.push(['core', name, body]), { success: true }),
        },
        interruptHandler: { interrupt: async id => (calls.push(['agent-interrupt', id]), { success: true }) },
        getAdapter: () => ({ cancelStream: async (id, reason) => (calls.push(['cancel', id, reason]), null) }),
        onLocalStreamStop: (...args) => calls.push(['sidebar-stop', ...args]),
        getChatManager: () => ({ handleSendMessage: async () => calls.push(['send']) }),
        messageRenderer: { removeMessageById: (id, persist) => calls.push(['remove', id, persist]) },
        notify: (message, type) => calls.push(['notify', message, type]),
        ...(continueReply ? { continueReply: () => continueReply(calls) } : {}),
    });
    return { owner, sendButton, historyRef, calls };
}

test('send owner preserves send projection and dispatch', async () => {
    const { owner, sendButton, calls } = harness();
    assert.equal(owner.update(), true);
    assert.equal(sendButton.dataset.mode, 'send');
    assert.equal(sendButton.innerHTML, '<span>send</span>');
    assert.equal(sendButton.attributes['aria-label'], '发送消息');
    assert.equal(sendButton.attributes['aria-busy'], 'false');
    await owner.handleAction();
    assert.deepEqual(calls, [['send']]);
});

test('send owner projects interrupt mode and dispatches the matching agent request', async () => {
    const message = { id: 'message-a', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => false } };
    const { owner, sendButton, calls } = harness({ history: [message], element });
    owner.update();
    assert.equal(sendButton.dataset.mode, 'interrupt');
    assert.equal(sendButton.classList.contains('interrupt-mode'), true);
    assert.match(sendButton.innerHTML, /<svg\b[^>]*class="chat-stop-glyph"[^>]*>\s*<rect\b/);
    assert.equal(sendButton.title, '中止回复');
    assert.equal(sendButton.attributes['aria-label'], '中止回复');
    assert.equal(sendButton.attributes['aria-busy'], 'true');
    await owner.handleAction();
    // 单聊的停止只交给聊天核心，收尾与撤气泡由它的视图驱动
    assert.deepEqual(calls, [
        ['core', 'stop', { topic: { ownerType: 'agent', ownerId: 'agent-a', topicId: 'topic-a' }, reply: 'message-a', retractWithinMs: 3000 }],
    ]);
});

// 主动停下回复后，空输入框点发送接着那条回复继续；之后再点或回复已不是最后一条就照常发送。
test('after a user Stop, an empty send continues the stopped reply once', async () => {
    const message = { id: 'message-a', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => false } };
    const { owner, historyRef, calls } = harness({ history: [message], element, continueReply: c => c.push(['continue']) });
    await owner.handleAction(); // 停止
    historyRef.set([{ id: 'message-a', role: 'assistant' }]); // 停下后这条回复留在话题末尾
    calls.length = 0;
    await owner.handleAction();
    assert.deepEqual(calls, [['continue']]);
    calls.length = 0;
    await owner.handleAction();
    assert.deepEqual(calls, [['send']], '只接续一次');
});

test('an empty send does not continue when the stopped reply is no longer last (retracted or followed up)', async () => {
    const message = { id: 'message-a', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => false } };
    const { owner, historyRef, calls } = harness({ history: [message], element, continueReply: c => c.push(['continue']) });
    await owner.handleAction();
    historyRef.set([{ id: 'user-1', role: 'user' }]); // 撤回后只剩提问，或者已经发了别的
    calls.length = 0;
    await owner.handleAction();
    assert.deepEqual(calls, [['send']]);
});

function groupOwner({ history = [], element = null, round = null, command }) {
    const calls = [];
    const historyRef = ref(history);
    const sendButton = button();
    const state = { round };
    const owner = createMainChatSendOwner({
        button: sendButton, messagesRoot: { querySelector: () => element }, historyRef,
        selectedItemRef: ref({ id: 'group-a', type: 'group' }), topicIdRef: ref('topic-a'),
        streamProjection: { discardStreamingMessage: id => calls.push(['discard', id]) },
        chatAPI: { chatCoreCommand: command || (async (name, body) => (calls.push(['core', name, body]), { success: true })) },
        getChatManager: () => ({ handleSendMessage: async () => calls.push(['send']) }),
        messageRenderer: { removeMessageById: id => calls.push(['remove', id]) },
        getGroupRound: (groupId, topicId) => (calls.push(['round?', groupId, topicId]), state.round),
        notify: (text, type) => calls.push(['notify', text, type]),
    });
    const core = () => calls.filter(call => call[0] !== 'round?');
    return { owner, sendButton, historyRef, calls, core, state };
}
const groupTopic = { ownerType: 'group', ownerId: 'group-a', topicId: 'topic-a' };

test('group Stop goes to the core for the whole round and never asks for a retract', async () => {
    const message = { id: 'message-g', role: 'assistant', isThinking: true, isGroupMessage: true, groupId: 'group-a' };
    const element = { isConnected: true, classList: { contains: () => true }, dataset: { messageId: 'message-g' } };
    const { owner, historyRef, core, state } = groupOwner({
        history: [message], element,
        round: { id: 'round_a', mode: 'sequential', speaking: 'a1', plan: ['a2'], deciding: false, closing: false },
    });
    assert.equal(await owner.interrupt(), true);
    // 停的是用户看着的这一轮：停止到达核心时它若已经结束、换了一轮，核心不动后来的那一轮
    assert.deepEqual(core(), [['core', 'stop', { topic: groupTopic, round: 'round_a' }]]);
    assert.deepEqual(historyRef.get(), [message], '保留已收到的内容，由核心的终稿收尾');
    // 窗口还不知道是哪一轮（视图没到）：照旧只带话题
    state.round = null;
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(core().at(-1), ['core', 'stop', { topic: groupTopic }]);
    owner.dispose();
});

test('a group round between two speakers keeps the button on Stop and stops through the core', async () => {
    const { owner, sendButton, core, state } = groupOwner({
        round: { id: 'round_x', mode: 'jev', speaking: null, plan: [], deciding: true, closing: false },
    });
    owner.update();
    assert.equal(sendButton.dataset.mode, 'interrupt');
    assert.equal(await owner.handleAction(), true);
    assert.deepEqual(core(), [['core', 'stop', { topic: groupTopic, round: 'round_x' }]]);
    state.round = null;
    owner.update();
    assert.equal(sendButton.dataset.mode, 'send', '这一轮结束后回到发送');
    await owner.handleAction();
    assert.deepEqual(core().at(-1), ['send']);
    owner.dispose();
});

test('an unconfirmed group stop is reported and leaves the reply alone', async () => {
    const message = { id: 'message-g', role: 'assistant', isThinking: true, isGroupMessage: true };
    const element = { isConnected: true, classList: { contains: () => true } };
    const { owner, historyRef, core } = groupOwner({
        history: [message], element, command: async () => ({ success: false, error: 'offline' }),
    });
    assert.equal(await owner.interrupt(), false);
    assert.deepEqual(core(), [['notify', '中止未确认：offline', 'error']]);
    assert.deepEqual(historyRef.get(), [message]);
    owner.dispose();
});

for (const [label, command] of [
    ['rejected', async () => ({ success: false, error: 'offline' })],
    ['thrown', async () => { throw new Error('offline'); }],
]) {
    test(`an unconfirmed core stop (${label}) is reported and leaves the reply alone`, async () => {
        const message = { id: 'message-f', role: 'assistant', isThinking: true };
        const element = { isConnected: true, classList: { contains: () => true } };
        const historyRef = ref([message]);
        const calls = [];
        const owner = createMainChatSendOwner({
            button: button(), messagesRoot: { querySelector: () => element }, historyRef,
            selectedItemRef: ref({ id: 'agent-a', type: 'agent' }), topicIdRef: ref('topic-a'),
            streamProjection: { discardStreamingMessage: id => calls.push(['discard', id]) },
            chatAPI: { chatCoreCommand: command },
            messageRenderer: { removeMessageById: id => calls.push(['remove', id]) },
            getChatManager: () => null,
            notify: (text, type) => calls.push(['notify', text, type]),
        });
        assert.equal(await owner.interrupt(), false);
        assert.deepEqual(calls, [['notify', '中止未确认：offline', 'error']]);
        assert.deepEqual(historyRef.get(), [message]);
        owner.dispose();
    });
}

test('send owner suppresses a late stop result after dispose', async () => {
    let resolveStop;
    const calls = [];
    const message = { id: 'message-a', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => false } };
    const owner = createMainChatSendOwner({
        button: button(), messagesRoot: { querySelector: () => element }, historyRef: ref([message]),
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }), topicIdRef: ref('topic-a'), streamProjection: {},
        chatAPI: { chatCoreCommand: () => new Promise(resolve => { resolveStop = resolve; }) },
        getChatManager: () => null, messageRenderer: {}, notify: () => calls.push('notify'),
    });
    const pending = owner.interrupt();
    owner.dispose();
    owner.dispose();
    resolveStop({ success: false, error: 'late' });
    assert.equal(await pending, false);
    assert.deepEqual(calls, []);
    assert.equal(await owner.handleAction(), false);
});


test('spinning compaction button cancels instead of sending or interrupting another reply', async () => {
    const sendButton = button();
    let busy = true;
    let cancellations = 0;
    const manager = {
        isContextCompacting: () => busy,
        cancelContextCompaction() { cancellations++; busy = false; return true; },
        handleSendMessage() { assert.fail('must not send the draft'); },
    };
    const owner = createMainChatSendOwner({
        button: sendButton, messagesRoot: { querySelector: () => null },
        historyRef: ref([]), selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
        topicIdRef: ref('topic-a'), streamProjection: {},
        getChatManager: () => manager,
        interruptHandler: { interrupt() { assert.fail('must target compression via manager'); } },
    });
    owner.update();
    assert.equal(sendButton.disabled, false);
    assert.equal(sendButton.dataset.mode, 'compacting');
    assert.match(sendButton.innerHTML, /vcp-compaction-spinner/);
    assert.equal(sendButton.attributes['aria-label'], '中止上下文压缩');
    assert.equal(await owner.handleAction(), true);
    assert.equal(cancellations, 1);
    assert.equal(sendButton.dataset.mode, 'send');
    assert.equal(sendButton.attributes['aria-busy'], 'false');
    assert.equal(sendButton.classList.contains('context-compacting'), false);
});

test('active reply with a draft sends to admission instead of interrupting; empty draft restores stop', async () => {
    let draft = true;
    const calls = [];
    const sendButton = button();
    const owner = createMainChatSendOwner({
        button: sendButton,
        messagesRoot: { querySelector: () => ({ isConnected: true, classList: { contains: () => true } }) },
        historyRef: ref([{ id: 'active', role: 'assistant', isThinking: true }]),
        selectedItemRef: ref({ id: 'a', type: 'agent' }),
        topicIdRef: ref('topic'),
        streamProjection: {},
        chatAPI: { chatCoreCommand: async (name, body) => (calls.push([name, body.topic.topicId]), { success: true }) },
        hasDraft: () => draft,
        getChatManager: () => ({ handleSendMessage: async () => calls.push('send') }),
    });
    owner.update();
    assert.equal(sendButton.dataset.mode, 'send');
    await owner.handleAction();
    assert.deepEqual(calls, ['send']);
    draft = false;
    owner.update();
    assert.equal(sendButton.dataset.mode, 'interrupt');
    await owner.handleAction();
    assert.deepEqual(calls, ['send', ['stop', 'topic']]);
});

test('user Stop addresses the reply own topic even if the view switches right after', async () => {
    const events = [];
    const selected = ref({ id: 'a', type: 'agent' });
    const topic = ref('t');
    const message = { id: 'active', role: 'assistant', isThinking: true,
        agentId: 'a', topicId: 't', context: { agentId: 'a', topicId: 't' } };
    const owner = createMainChatSendOwner({
        button: button(),
        messagesRoot: { querySelector: () => ({ isConnected: true, classList: { contains: () => true } }) },
        historyRef: ref([message]), selectedItemRef: selected, topicIdRef: topic,
        streamProjection: {},
        chatAPI: { async chatCoreCommand(name, body) {
            selected.set({ id: 'b', type: 'agent' }); topic.set('other');
            events.push([name, body]);
            return { success: true };
        } },
        getChatManager: () => null,
        notify: () => assert.fail('confirmed stop is silent'),
    });
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(events, [['stop', { topic: { ownerType: 'agent', ownerId: 'a', topicId: 't' }, reply: 'active', retractWithinMs: 3000 }]]);
    owner.dispose();
});

test('idle long histories use one DOM fallback query, active runtime uses none', () => {
    let queries = 0;
    let active = false;
    const history = Array.from({ length: 300 }, (_, index) => ({
        id: `m-${index}`, role: index % 2 ? 'assistant' : 'user', content: 'history',
    }));
    const owner = createMainChatSendOwner({
        button: button(),
        messagesRoot: { querySelector() { queries++; return null; } },
        historyRef: ref(history),
        selectedItemRef: ref({ id: 'a', type: 'agent' }),
        topicIdRef: ref('t'),
        streamProjection: {
            getActiveStreamingMessageId: () => active ? 'm-299' : null,
            getActiveStreamingContext: () => active ? { agentId: 'a', topicId: 't' } : null,
        },
        getChatManager: () => null,
    });
    owner.update();
    assert.equal(queries, 1);
    active = true;
    owner.update();
    assert.equal(queries, 1);
    assert.equal(owner.getInterruptibleMessage().id, 'm-299');
    owner.dispose();
});
test('composer rail follows the visible stream, not drafts, stale bubbles or background terminals', () => {
    const send = button();
    const classes = new Set();
    send.closest = () => ({ classList: {
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
        remove: name => classes.delete(name),
    } });
    const topic = ref('A');
    const live = new Set(['A', 'B']);
    const owner = createMainChatSendOwner({
        button: send, topicIdRef: topic, selectedItemRef: ref({ id: 'agent', type: 'agent' }),
        historyRef: ref([{ id: 'stale', role: 'assistant', isThinking: true }]),
        messagesRoot: { querySelector: () => ({ isConnected: true, classList: { contains: () => true } }) },
        streamProjection: {
            getActiveStreamingMessageId: () => live.has(topic.get()) ? topic.get() : null,
            getActiveStreamingContext: () => ({ agentId: 'agent', topicId: topic.get() }),
        },
        hasDraft: () => true, getChatManager: () => null,
    });
    const check = expected => {
        owner.update();
        assert.equal(classes.has('has-streaming-reply'), expected);
        assert.equal(send.dataset.mode, 'send');
    };
    check(true);
    topic.set('idle'); check(false);
    topic.set('B'); check(true);
    live.delete('A'); check(true);
    topic.set('A'); check(false);
    topic.set('B'); check(true);
    owner.dispose();
    assert.equal(classes.size, 0);
});

test('focus-following switches between queue-send and interrupt while keeping draft intact and guarding direct button clicks', async () => {
    const dom = new JSDOM(`
        <div class="chat-input-card">
            <textarea id="messageInput"></textarea>
            <button id="sendMessageBtn" type="button"><span>send</span></button>
        </div>
        <div id="outside" tabindex="0"></div>
    `);
    try {
        const { document, Event, FocusEvent } = dom.window;
        const card = document.querySelector('.chat-input-card');
        const input = document.getElementById('messageInput');
        const sendButton = document.getElementById('sendMessageBtn');
        const outside = document.getElementById('outside');
        const calls = [];
        const message = { id: 'active-msg', role: 'assistant', isThinking: true };
        const messageEl = { isConnected: true, classList: { contains: () => true } };

        input.value = '下一句草稿';
        const owner = createMainChatSendOwner({
            button: sendButton,
            inputElement: input,
            messagesRoot: { querySelector: () => messageEl },
            historyRef: ref([message]),
            selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
            topicIdRef: ref('topic-a'),
            streamProjection: {
                getActiveStreamingMessageId: () => 'active-msg',
                getActiveStreamingContext: () => ({ agentId: 'agent-a', topicId: 'topic-a' }),
            },
            chatAPI: {},
            hasDraft: () => Boolean(input.value.trim()),
            getChatManager: () => ({
                handleSendMessage: async () => {
                    calls.push(['send', input.value]);
                    input.value = '';
                    owner.update();
                },
            }),
            chatAPI: { chatCoreCommand: async () => (calls.push(['interrupt', 'active-msg']), { success: true }) },
            notify: () => {},
        });

        // 1. Input unfocused at start: even with draft, button stays in interrupt mode.
        owner.update();
        assert.equal(card.classList.contains('has-streaming-reply'), true);
        assert.equal(sendButton.dataset.mode, 'interrupt');
        assert.equal(sendButton.dataset.queueSend, 'false');

        // 2. Focusing input with draft switches to queue-send mode with clock-arrow-up icon.
        input.focus();
        input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        assert.equal(sendButton.dataset.mode, 'send');
        assert.equal(sendButton.dataset.queueSend, 'true');
        assert.equal(sendButton.classList.contains('queue-send-mode'), true);
        assert.match(sendButton.innerHTML, /lucide-clock-arrow-up/);
        assert.match(sendButton.title, /加入发送队列/);

        // 3. Clicking outside blurs input -> immediately returns to interrupt mode while preserving draft.
        outside.focus();
        input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }));
        assert.equal(sendButton.dataset.mode, 'interrupt');
        assert.equal(sendButton.dataset.queueSend, 'false');
        assert.equal(sendButton.classList.contains('queue-send-mode'), false);
        assert.equal(input.value, '下一句草稿');

        // Clicking interrupt while outside-focused stops the reply and preserves the draft.
        sendButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        sendButton.focus();
        await owner.handleAction();
        assert.deepEqual(calls, [['interrupt', 'active-msg']]);
        assert.equal(input.value, '下一句草稿');

        // 4. Focus back in input -> queue-send; pressing directly on sendButton does NOT flip to interrupt.
        input.focus();
        input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        assert.equal(sendButton.dataset.mode, 'send');
        assert.equal(sendButton.dataset.queueSend, 'true');

        sendButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        sendButton.focus();
        input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: sendButton }));
        assert.equal(sendButton.dataset.mode, 'send');
        assert.equal(sendButton.dataset.queueSend, 'true');

        await owner.handleAction();
        document.dispatchEvent(new Event('pointerup', { bubbles: true }));
        await Promise.resolve();
        assert.deepEqual(calls, [['interrupt', 'active-msg'], ['send', '下一句草稿']]);
        // Draft was cleared by send -> button returns to interrupt while stream is still active.
        assert.equal(sendButton.dataset.mode, 'interrupt');
        assert.equal(sendButton.dataset.queueSend, 'false');

        // 5. Clicking/dragging inside input preserves queue-send; drag-cancelling off button reverts to interrupt.
        input.value = '另一段草稿';
        input.focus();
        input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        assert.equal(sendButton.dataset.mode, 'send');
        assert.equal(sendButton.dataset.queueSend, 'true');

        input.dispatchEvent(new Event('pointerup', { bubbles: true }));
        await Promise.resolve();
        assert.equal(sendButton.dataset.mode, 'send', 'pointerup inside input must keep queue-send mode');

        sendButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        sendButton.focus();
        input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: sendButton }));
        outside.dispatchEvent(new Event('pointerup', { bubbles: true }));
        await Promise.resolve();
        assert.equal(sendButton.dataset.mode, 'interrupt', 'drag-cancelling off sendButton must revert to interrupt');

        owner.dispose();
        assert.equal(card.classList.contains('has-streaming-reply'), false);
    } finally {
        dom.window.close();
    }
});

// （管理员：按下去就停）
test('Stop lights stopping-mode at once, dedupes clicks, and clears once the core confirms', async () => {
    const calls = [];
    let currentMsg = { id: 'msg-a', role: 'assistant', isThinking: true };
    const sendButton = button();
    let confirmStop;
    const owner = createMainChatSendOwner({
        button: sendButton,
        messagesRoot: { querySelector: () => (currentMsg ? { isConnected: true, classList: { contains: () => true } } : null) },
        historyRef: { get: () => (currentMsg ? [currentMsg] : []), set: () => {} },
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
        topicIdRef: ref('topic-a'),
        streamProjection: {
            getActiveStreamingMessageId: () => currentMsg?.id || null,
            getActiveStreamingContext: () => (currentMsg ? { agentId: 'agent-a', topicId: 'topic-a' } : null),
            isMessageActive: id => currentMsg?.id === id,
        },
        chatAPI: { chatCoreCommand: name => {
            calls.push(name);
            return new Promise(resolve => { confirmStop = () => { currentMsg = null; resolve({ success: true }); }; });
        } },
        getChatManager: () => null,
        notify: (msg, type) => calls.push(['notify', msg, type]),
    });

    owner.update();
    assert.equal(sendButton.dataset.stopping, 'false');
    const first = owner.interrupt();
    assert.equal(sendButton.dataset.stopping, 'true');
    assert.equal(sendButton.classList.contains('stopping-mode'), true);
    assert.equal(sendButton.attributes['aria-label'], '正在中止回复');
    await owner.interrupt();
    assert.deepEqual(calls, ['stop']);

    confirmStop();
    assert.equal(await first, true);
    assert.equal(sendButton.dataset.stopping, 'false');
    assert.equal(sendButton.dataset.mode, 'send');
    assert.deepEqual(calls, ['stop']);
    owner.dispose();
});
