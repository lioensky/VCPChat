import test from 'node:test';
import assert from 'node:assert/strict';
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

test('active reply with a draft projects queue-send mode and reveals secondary stop button without dropping draft control', async () => {
    let draft = true;
    let compacting = false;
    const calls = [];
    const sendButton = button();
    const secondaryStop = { ...button(), hidden: true, disabled: true };
    const message = { id: 'active-msg', role: 'assistant', isThinking: true };
    const element = { isConnected: true, classList: { contains: () => true } };
    const owner = createMainChatSendOwner({
        button: sendButton,
        interruptButton: secondaryStop,
        messagesRoot: { querySelector: () => element },
        historyRef: ref([message]),
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
        topicIdRef: ref('topic-a'),
        streamProjection: {},
        chatAPI: {},
        hasDraft: () => draft,
        getChatManager: () => ({
            isContextCompacting: () => compacting,
            handleSendMessage: async () => calls.push('send'),
        }),
        interruptHandler: { interrupt: async id => (calls.push(['interrupt', id]), { success: true }) },
        notify: () => {},
    });

    owner.update();
    assert.equal(sendButton.dataset.mode, 'send');
    assert.equal(sendButton.dataset.queueSend, 'true');
    assert.equal(sendButton.classList.contains('queue-send-mode'), true);
    assert.match(sendButton.innerHTML, /chat-queue-send-glyph/);
    assert.match(sendButton.title, /加入发送队列/);
    assert.equal(secondaryStop.hidden, false);
    assert.equal(secondaryStop.disabled, false);
    assert.match(secondaryStop.title, /保留草稿/);

    // Secondary stop button can abort active reply directly while draft remains.
    await owner.interrupt();
    assert.deepEqual(calls, [['interrupt', 'active-msg']]);

    // Compaction hides secondary stop and clears queue-send mode.
    compacting = true;
    owner.update();
    assert.equal(sendButton.dataset.mode, 'compacting');
    assert.equal(sendButton.classList.contains('queue-send-mode'), false);
    assert.equal(secondaryStop.hidden, true);
    assert.equal(secondaryStop.disabled, true);
    compacting = false;

    // Clearing draft restores primary stop button and hides secondary stop.
    draft = false;
    owner.update();
    assert.equal(sendButton.dataset.mode, 'interrupt');
    assert.equal(sendButton.dataset.queueSend, 'false');
    assert.equal(sendButton.classList.contains('queue-send-mode'), false);
    assert.equal(secondaryStop.hidden, true);
    assert.equal(secondaryStop.disabled, true);

    // Dispose resets secondary stop visibility.
    draft = true;
    owner.update();
    assert.equal(secondaryStop.hidden, false);
    owner.dispose();
    assert.equal(secondaryStop.hidden, true);
    assert.equal(secondaryStop.disabled, true);
});
