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

function harness({ history = [], item = { id: 'agent-a', type: 'agent' }, element = null } = {}) {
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
        chatAPI: { interruptGroupRequest: async id => (calls.push(['group-interrupt', id]), { success: true }) },
        interruptHandler: { interrupt: async id => (calls.push(['agent-interrupt', id]), { success: true }) },
        getAdapter: () => ({ cancelStream: async (id, reason) => (calls.push(['cancel', id, reason]), null) }),
        getChatManager: () => ({ handleSendMessage: async () => calls.push(['send']) }),
        messageRenderer: { removeMessageById: (id, persist) => calls.push(['remove', id, persist]) },
        notify: (message, type) => calls.push(['notify', message, type]),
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
    assert.deepEqual(calls, [
        ['agent-interrupt', 'message-a'],
        ['notify', '已发送中止信号。', 'success'],
    ]);
});

test('send owner preserves failed-interrupt local cleanup', async () => {
    const message = { id: 'message-g', role: 'assistant', isThinking: true, isGroupMessage: true };
    const element = { isConnected: true, classList: { contains: () => true } };
    const { historyRef, calls } = harness({ history: [message], item: { id: 'group-a', type: 'group' }, element });
    // Replace the successful group producer with the same observable failure path used by production.
    const localOwner = createMainChatSendOwner({
        button: button(), messagesRoot: { querySelector: () => element }, historyRef,
        selectedItemRef: ref({ id: 'group-a', type: 'group' }), topicIdRef: ref('topic-a'),
        streamProjection: { discardStreamingMessage: id => calls.push(['discard', id]) },
        chatAPI: { interruptGroupRequest: async () => ({ success: false, error: 'offline' }) },
        interruptHandler: {}, getAdapter: () => ({ cancelStream: async (id, reason) => (calls.push(['cancel', id, reason]), null) }),
        getChatManager: () => null,
        messageRenderer: { removeMessageById: (id, persist) => calls.push(['remove', id, persist]) },
        notify: (messageText, type) => calls.push(['notify', messageText, type]),
    });
    await localOwner.interrupt();
    assert.deepEqual(historyRef.get(), []);
    assert.deepEqual(calls, [
        ['cancel', 'message-g', 'offline'],
        ['discard', 'message-g'],
        ['remove', 'message-g', false],
        ['notify', '中止失败：offline，已在本地停止。', 'error'],
    ]);
});

test('failed interrupt keeps a reply that finished while the interrupt was pending', async () => {
    const message = { id: 'message-f', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => true } };
    const calls = [];
    let resolveInterrupt;
    const owner = createMainChatSendOwner({
        button: button(), messagesRoot: { querySelector: () => element }, historyRef: ref([message]),
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }), topicIdRef: ref('topic-a'),
        streamProjection: { discardStreamingMessage: id => calls.push(['discard', id]) },
        chatAPI: {}, interruptHandler: { interrupt: () => new Promise(resolve => { resolveInterrupt = resolve; }) },
        getAdapter: () => ({ cancelStream: async id => (calls.push(['cancel', id]), null) }),
        getChatManager: () => null,
        messageRenderer: { removeMessageById: id => calls.push(['remove', id]) },
        notify: () => {},
    });
    const pending = owner.interrupt();
    // 回答在中止请求返回前正常结束：不再是 thinking，也不再 streaming
    message.isThinking = false;
    element.classList.contains = () => false;
    resolveInterrupt({ success: false, error: 'Unexpected token' });
    await pending;
    assert.deepEqual(calls, [['cancel', 'message-f']]);
});

test('send owner suppresses late interrupt completion after dispose', async () => {
    let resolveInterrupt;
    const calls = [];
    const message = { id: 'message-a', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => false } };
    const owner = createMainChatSendOwner({
        button: button(), messagesRoot: { querySelector: () => element }, historyRef: ref([message]),
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }), topicIdRef: ref('topic-a'), streamProjection: {}, chatAPI: {},
        interruptHandler: { interrupt: () => new Promise(resolve => { resolveInterrupt = resolve; }) },
        getAdapter: () => ({ cancelStream: () => calls.push('cancel') }), getChatManager: () => null,
        messageRenderer: {}, notify: () => calls.push('notify'),
    });
    const pending = owner.interrupt();
    owner.dispose();
    owner.dispose();
    resolveInterrupt({ success: true });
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
        chatAPI: {},
        hasDraft: () => draft,
        getChatManager: () => ({ handleSendMessage: async () => calls.push('send') }),
        interruptHandler: { interrupt: async id => { calls.push(['interrupt', id]); return { success: true }; } },
    });
    owner.update();
    assert.equal(sendButton.dataset.mode, 'send');
    await owner.handleAction();
    assert.deepEqual(calls, ['send']);
    draft = false;
    owner.update();
    assert.equal(sendButton.dataset.mode, 'interrupt');
    await owner.handleAction();
    assert.deepEqual(calls, ['send', ['interrupt', 'active']]);
});

test('user Stop freezes the active scope and never waits for cancellation disk ACK before local fallback', async () => {
    const events = [];
    let finishCancellation;
    const selected = ref({ id: 'a', type: 'agent' });
    const topic = ref('t');
    const message = { id: 'active', role: 'assistant', isThinking: true,
        agentId: 'a', topicId: 't', context: { agentId: 'a', topicId: 't' } };
    const owner = createMainChatSendOwner({
        button: button(),
        messagesRoot: { querySelector: () => ({ isConnected: true, classList: { contains: () => true } }) },
        historyRef: ref([message]), selectedItemRef: selected, topicIdRef: topic,
        streamProjection: {},
        chatAPI: { topicAdmissionCancelPending(scope) {
            events.push(['cancel-pending', scope]);
            return new Promise(resolve => { finishCancellation = resolve; });
        } },
        getChatManager: () => ({ cancelStreamAdmissionRelay: id => events.push(['cancel-relay', id]) }),
        interruptHandler: { async interrupt(id) {
            events.push(['interrupt', id]);
            selected.set({ id: 'b', type: 'agent' }); topic.set('other');
            return { success: false, error: 'offline' };
        } },
        getAdapter: () => ({ async cancelStream(id) { events.push(['local', id]); return { kind: 'cancelled' }; } }),
        notify: () => {},
    });
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(events, [
        ['cancel-relay', 'active'],
        ['cancel-pending', { itemType: 'agent', itemId: 'a', topicId: 't' }],
        ['interrupt', 'active'],
        ['local', 'active'],
    ]);
    finishCancellation({ success: true });
    await Promise.resolve();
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
            interruptHandler: { interrupt: async id => (calls.push(['interrupt', id]), { success: true }) },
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

test('Stop enters stopping-mode immediately, deduplicates in-flight clicks, and clears when reply ends or fails', async () => {
    const calls = [];
    let resolveInterrupt1;
    let resolveInterrupt2;
    let currentMsg = { id: 'msg-a', role: 'assistant', isThinking: true };
    let callCount = 0;
    const sendButton = button();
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
            discardStreamingMessage: id => calls.push(['discard', id]),
        },
        chatAPI: {},
        interruptHandler: {
            interrupt: id => {
                calls.push(['interrupt', id]);
                callCount += 1;
                return new Promise(resolve => {
                    if (callCount === 1) resolveInterrupt1 = resolve;
                    else resolveInterrupt2 = resolve;
                });
            },
        },
        getAdapter: () => ({ cancelStream: async (id, reason) => (calls.push(['cancel', id, reason]), { kind: 'cancelled' }) }),
        getChatManager: () => null,
        messageRenderer: { removeMessageById: (id, p) => calls.push(['remove', id, p]) },
        notify: (msg, type) => calls.push(['notify', msg, type]),
    });

    owner.update();
    assert.equal(sendButton.dataset.stopping, 'false');
    assert.equal(sendButton.classList.contains('stopping-mode'), false);

    // First Stop click lights up stopping-mode immediately; duplicate click while in-flight is deduplicated.
    const first = owner.interrupt();
    assert.equal(sendButton.dataset.stopping, 'true');
    assert.equal(sendButton.classList.contains('stopping-mode'), true);
    assert.equal(sendButton.title, '正在中止回复…');
    assert.equal(sendButton.attributes['aria-label'], '正在中止回复');

    await owner.interrupt();
    assert.equal(calls.filter(c => c[0] === 'interrupt').length, 1);

    // After server ACK, stays lit until stream finishes.
    resolveInterrupt1({ success: true });
    await first;
    assert.equal(sendButton.dataset.stopping, 'true');
    currentMsg = null;
    owner.update();
    assert.equal(sendButton.dataset.stopping, 'false');
    assert.equal(sendButton.classList.contains('stopping-mode'), false);

    // On failed interrupt, local fallback runs and clears stopping-mode immediately.
    calls.length = 0;
    currentMsg = { id: 'msg-b', role: 'assistant', isThinking: true };
    owner.update();
    const second = owner.interrupt();
    assert.equal(sendButton.dataset.stopping, 'true');
    resolveInterrupt2({ success: false, error: 'timeout' });
    await second;
    assert.equal(sendButton.dataset.stopping, 'false');
    assert.equal(sendButton.classList.contains('stopping-mode'), false);
    assert.equal(calls.some(c => c[0] === 'cancel' && c[1] === 'msg-b' && c[2] === 'timeout'), true);

    // Dispose clears any active stopping state cleanly.
    currentMsg = { id: 'msg-c', role: 'assistant', isThinking: true };
    owner.update();
    const third = owner.interrupt();
    assert.equal(sendButton.dataset.stopping, 'true');
    owner.dispose();
    assert.equal(sendButton.dataset.stopping, 'false');
    assert.equal(sendButton.classList.contains('stopping-mode'), false);
    resolveInterrupt2?.({ success: true });
    await third;
});

test('DOM-fallback thinking message keeps stopping-mode lit even if streamProjection.isMessageActive returns false', async () => {
    let resolveInterrupt;
    const domMsg = { id: 'msg-dom-only', role: 'assistant', isThinking: true };
    const history = ref([domMsg]);
    const sendButton = button();
    const domItem = { isConnected: true, classList: { contains: () => false }, dataset: { messageId: 'msg-dom-only' } };
    const owner = createMainChatSendOwner({
        button: sendButton,
        messagesRoot: { querySelector: () => (history.get().length ? domItem : null) },
        historyRef: history,
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
        topicIdRef: ref('topic-a'),
        streamProjection: {
            getActiveStreamingMessageId: () => null,
            getActiveStreamingContext: () => null,
            isMessageActive: () => false,
        },
        chatAPI: {},
        interruptHandler: {
            interrupt: () => new Promise(resolve => { resolveInterrupt = resolve; }),
        },
        getAdapter: () => null,
        getChatManager: () => null,
        messageRenderer: {},
        notify: () => {},
    });

    owner.update();
    const pending = owner.interrupt();
    assert.equal(sendButton.dataset.stopping, 'true');
    resolveInterrupt({ success: true });
    await pending;
    assert.equal(sendButton.dataset.stopping, 'true', 'stays lit while DOM fallback message is still active');

    history.set([]);
    owner.update();
    assert.equal(sendButton.dataset.stopping, 'false');
    owner.dispose();
});
