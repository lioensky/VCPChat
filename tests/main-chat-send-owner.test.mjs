import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createMainChatSendOwner } from '../modules/renderer/mainChatSendOwner.js';
import { createVcpStreamBridge } from '../modules/chat/vcpStreamBridge.js';
import { prepareTopicAdmissionSingleChat } from '../modules/chat/topicAdmissionSingleChat.js';
import topicMessageAdmission from '../modules/services/topicMessageAdmission.js';

const { TopicMessageAdmission } = topicMessageAdmission;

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
        onLocalStreamStop: (...args) => calls.push(['sidebar-stop', ...args]),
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
    // 先在本地收尾，再通知后台、不等它；还没开始流的占位直接撤掉，不弹“已发送中止信号”
    assert.deepEqual(calls, [
        ['cancel', 'message-a', 'user-stop'],
        ['sidebar-stop', 'message-a', 'agent-a', 'topic-a'],
        ['agent-interrupt', 'message-a'],
        ['discard', 'message-a'],
        ['remove', 'message-a', false],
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
    resolveInterrupt?.({ success: true });
    assert.equal(await pending, false);
    // 本地收尾在按下时同步发起；释放后的迟到结果不再提示
    assert.deepEqual(calls, ['cancel']);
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

test('user Stop freezes the active scope, finishes locally first and never waits for the backend', async () => {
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
        ['local', 'active'],
        ['interrupt', 'active'],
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

// （管理员：按下去就停，不等后台确认；发出后马上按停止就是发错了，撤回到输入框)
test('Stop lights stopping-mode at once, dedupes clicks, and clears after the local finish without waiting for the backend', async () => {
    const calls = [];
    let currentMsg = { id: 'msg-a', role: 'assistant', isThinking: true };
    const sendButton = button();
    let finishLocal;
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
        // 后台通知永远不回：停止不能卡在这里
        interruptHandler: { interrupt: (id, options) => { calls.push(['interrupt', id, options]); return new Promise(() => {}); } },
        getAdapter: () => ({ cancelStream: (id, reason) => {
            calls.push(['cancel', id, reason]);
            return new Promise(resolve => { finishLocal = () => { currentMsg = null; resolve({ kind: 'cancelled' }); }; });
        } }),
        getChatManager: () => null,
        messageRenderer: { removeMessageById: (id, p) => calls.push(['remove', id, p]) },
        notify: (msg, type) => calls.push(['notify', msg, type]),
    });

    owner.update();
    assert.equal(sendButton.dataset.stopping, 'false');
    const first = owner.interrupt();
    assert.equal(sendButton.dataset.stopping, 'true');
    assert.equal(sendButton.classList.contains('stopping-mode'), true);
    assert.equal(sendButton.attributes['aria-label'], '正在中止回复');
    await owner.interrupt();
    assert.equal(calls.filter(c => c[0] === 'cancel').length, 1);
    assert.deepEqual(calls.find(c => c[0] === 'interrupt'), ['interrupt', 'msg-a', { closeLocal: true }]);

    finishLocal();
    assert.equal(await first, true);
    assert.equal(sendButton.dataset.stopping, 'false');
    assert.equal(sendButton.dataset.mode, 'send');
    assert.equal(calls.some(c => c[0] === 'notify'), false);
    owner.dispose();
});

test('DOM-fallback thinking placeholder is removed at once when there is no stream to finish', async () => {
    const domMsg = { id: 'msg-dom-only', role: 'assistant', isThinking: true };
    const history = ref([domMsg]);
    const sendButton = button();
    const domItem = { isConnected: true, classList: { contains: () => false }, dataset: { messageId: 'msg-dom-only' } };
    const removed = [];
    const owner = createMainChatSendOwner({
        button: sendButton,
        messagesRoot: { querySelector: () => (history.get().length ? domItem : null) },
        historyRef: history,
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
        topicIdRef: ref('topic-a'),
        streamProjection: { getActiveStreamingMessageId: () => null, getActiveStreamingContext: () => null, isMessageActive: () => false },
        chatAPI: {},
        interruptHandler: { interrupt: () => new Promise(() => {}) },
        getAdapter: () => null,
        getChatManager: () => null,
        messageRenderer: { removeMessageById: (id, p) => removed.push([id, p]) },
        notify: () => {},
    });
    owner.update();
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(history.get(), []);
    assert.deepEqual(removed, [['msg-dom-only', false]]);
    assert.equal(sendButton.dataset.stopping, 'false');
    owner.dispose();
});

function retractHarness({ sentAgoMs, replyTo = true, windowMs = 3000, dropped = [], onCancel = () => {}, topic = ref('topic-a'), hosted = null }) {
    const clock = 1_000_000;
    const user = { id: 'u1', role: 'user', content: '发错了的话', timestamp: clock - sentAgoMs };
    const reply = { id: 'r1', role: 'assistant', isThinking: true, agentId: 'agent-a', topicId: 'topic-a',
        context: { agentId: 'agent-a', topicId: 'topic-a' }, ...(replyTo ? { replyToMessageId: 'u1' } : {}), ...(hosted ? { admissionToken: 'lease-1' } : {}) };
    const history = ref([{ id: 'old', role: 'assistant', content: '更早' }, user, reply]);
    const calls = [];
    const restored = [];
    const owner = createMainChatSendOwner({
        button: button(),
        messagesRoot: { querySelector: () => null },
        historyRef: history,
        selectedItemRef: ref({ id: 'agent-a', type: 'agent' }),
        topicIdRef: topic,
        streamProjection: {
            getActiveStreamingMessageId: () => (history.get().some(m => m.id === 'r1' && m.isThinking) ? 'r1' : null),
            getActiveStreamingContext: () => ({ agentId: 'agent-a', topicId: 'topic-a' }),
            isMessageActive: () => false,
        },
        chatAPI: { topicAdmissionCancelPending: async () => ({ success: true, dropped }),
            ...(hosted ? { retractStreamReply: async (...args) => { calls.push(['retract', ...args]); return hosted; } } : {}) },
        interruptHandler: { interrupt: async () => ({ success: true, matched: Boolean(hosted) }) },
        getAdapter: () => ({ takeStoppedBeforeStart: id => calls.push(['settled', id]), cancelStream: async id => {
            calls.push(['cancel', id]);
            onCancel();
            history.set(history.get().map(m => (m.id === id ? { ...m, isThinking: false, content: '回了一半' } : m)));
            return { kind: 'cancelled' };
        } }),
        getChatManager: () => ({
            getSentDraft: id => (id === 'u1' ? { content: '发错了的话', attachedFiles: [], sentAt: clock - sentAgoMs } : null),
            restoreSentDrafts: messages => { restored.push(messages.map(m => m.id)); calls.push(['restore']); },
        }),
        messageRenderer: { removeMessageById: (id, persist) => {
            calls.push(['remove', id, persist]);
            history.set(history.get().filter(m => m.id !== id));
        } },
        notify: (msg, type) => calls.push(['notify', msg, type]),
        getRetractWindowMs: () => windowMs,
        now: () => clock,
    });
    return { owner, history, calls, restored };
}

test('Stop within the retract window removes the question and the reply and puts the draft back', async () => {
    const { owner, history, calls, restored } = retractHarness({ sentAgoMs: 1200 });
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(history.get().map(m => m.id), ['old']);
    assert.deepEqual(calls, [
        ['cancel', 'r1'],
        ['restore'],
        ['remove', 'r1', true],
        ['remove', 'u1', true],
    ]);
    assert.deepEqual(restored, [['u1']]);
    owner.dispose();
});

test('Stop after the retract window keeps both messages (the partial reply stays)', async () => {
    const { owner, history, calls, restored } = retractHarness({ sentAgoMs: 3500 });
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(history.get().map(m => m.id), ['old', 'u1', 'r1']);
    assert.equal(history.get().at(-1).content, '回了一半');
    assert.equal(calls.some(c => c[0] === 'remove'), false);
    assert.deepEqual(restored, []);
    owner.dispose();
});

test('retract of a host-owned reply is deleted by the host; the window only updates itself', async () => {
    for (const outcome of [{ success: true }, { success: false, error: '磁盘已满' }]) {
        const { owner, history, calls, restored } = retractHarness({ sentAgoMs: 1200, hosted: outcome });
        assert.equal(await owner.interrupt(), true);
        assert.deepEqual(calls.filter(([name]) => name === 'retract'),
            [['retract', { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' }, 'lease-1', { messageId: 'r1', userMessageId: 'u1' }]]);
        assert.deepEqual(calls.filter(([name]) => name === 'settled'), [['settled', 'r1']], '请求已被 Main 停下，不必再等迟到的首包');
        assert.equal(calls.some(([name, , persist]) => name === 'remove' && persist === true), false);
        assert.equal(history.get().length, outcome.success ? 1 : 3);
        assert.equal(restored.length, outcome.success ? 1 : 0);
        assert.equal(calls.filter(([name]) => name === 'notify').length, outcome.success ? 0 : 1);
        owner.dispose();
    }
});

test('retract only follows an explicit reply link; window is configurable', async () => {
    // 没有 replyToMessageId（重新生成、续写）：不动前面那条提问
    const unlinked = retractHarness({ sentAgoMs: 500, replyTo: false });
    await unlinked.owner.interrupt();
    assert.deepEqual(unlinked.restored, []);
    assert.deepEqual(unlinked.history.get().map(m => m.id), ['old', 'u1', 'r1']);
    unlinked.owner.dispose();
    // 窗口设为 0：不撤回
    const off = retractHarness({ sentAgoMs: 500, windowMs: 0 });
    await off.owner.interrupt();
    assert.deepEqual(off.restored, []);
    off.owner.dispose();
});

test('queued messages cancelled by Stop are left to the returned-message receiver, not restored twice', async () => {
    const queued = [{ id: 'q1', role: 'user', content: '排队的话' }];
    const { owner, restored } = retractHarness({ sentAgoMs: 9000, dropped: queued });
    await owner.interrupt();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(restored, []);
    owner.dispose();
});

test('switching topics while the stopped reply is being saved leaves both topics alone', async () => {
    const topic = ref('topic-a');
    const { owner, history, calls, restored } = retractHarness({
        sentAgoMs: 500, topic, onCancel: () => topic.set('topic-b'),
    });
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(history.get().map(m => m.id), ['old', 'u1', 'r1']);
    assert.equal(calls.some(c => c[0] === 'remove'), false);
    assert.deepEqual(restored, []);
    owner.dispose();
});

// 首个数据到达前停止：用真实的准入服务和流桥接，确认话题占用归还、下一条消息能入场
for (const phase of ['before response headers', 'after streamingStarted, before the first chunk']) {
    test(`Stop ${phase} releases the topic so the next message is admitted`, async () => {
        const scope = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
        const until = async (check, label) => {
            for (let i = 0; i < 200; i++) {
                if (check()) return;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            assert.fail(`timed out: ${label}`);
        };
        const history = ref([]);
        const advanced = [];
        let streaming = null;
        let closeRequest = () => {};
        let saved = [];
        const admission = new TopicMessageAdmission({
            store: { load: async () => saved, save: async entries => { saved = structuredClone(entries); } },
            validate: async () => {},
            commit: async (_scope, messages) => { history.set([...history.get(), ...[messages].flat()]); },
            logger: { warn() {}, error() {} },
            advance: async request => {
                advanced.push(request.messageId);
                const operation = await prepareTopicAdmissionSingleChat({
                    request,
                    settings: { vcpServerUrl: 'https://test.invalid/v1/chat/completions' },
                    api: {
                        getAgentConfig: async () => ({ name: 'A', model: 'test', streamOutput: true, systemPrompt: '' }),
                        getChatHistory: async () => history.get(),
                        tavernGetRules: async () => ({ success: true, store: { rules: [] } }),
                        sendToVCP: () => (phase === 'before response headers'
                            ? new Promise(resolve => { closeRequest = () => resolve({ streamError: true, error: 'aborted', aborted: true }); })
                            : Promise.resolve({ streamingStarted: true })),
                    },
                    onStarting: async ({ message }) => {
                        history.set([...history.get(), message]);
                        streaming = message;
                    },
                });
                await operation.start();
            },
        });
        await admission.initialize();
        const bridge = createVcpStreamBridge({ createConsumer: () => ({}) });
        const owner = createMainChatSendOwner({
            button: button(), messagesRoot: { querySelector: () => null },
            historyRef: history, selectedItemRef: ref({ id: 'agent-a', type: 'agent' }), topicIdRef: ref('topic-a'),
            streamProjection: {
                getActiveStreamingMessageId: () => streaming?.id || null,
                getActiveStreamingContext: () => streaming?.context || null,
                discardStreamingMessage: () => { streaming = null; },
            },
            chatAPI: {
                topicAdmissionCancelPending: target => admission.cancelPending(target),
                topicAdmissionRelease: (target, token, outcome) => admission.release(target, token, outcome),
            },
            interruptHandler: { interrupt: async () => { closeRequest(); return { success: true }; } },
            getAdapter: () => ({ cancelStream: (id, reason) => bridge.cancelOperation(id, reason) }),
            getChatManager: () => null,
            messageRenderer: { removeMessageById: id => history.set(history.get().filter(m => m.id !== id)) },
            notify: message => assert.fail(message),
        });
        const send = id => admission.submit({
            scope, message: { id, role: 'user', content: id, timestamp: 1 }, triggerPolicy: 'reply',
        });
        await send('u1');
        await until(() => streaming, 'first reply placeholder');
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(await owner.interrupt(), true);
        await until(() => admission.leases.size === 0, 'lease release');
        await send('u2');
        await until(() => advanced.length === 2, 'next message admitted');
        assert.deepEqual(advanced, ['u1', 'u2']);
        owner.dispose();
        await bridge.dispose();
        await admission.dispose();
    });
}

test('Stop does not release a non-streaming reply, whose sender still settles it', async () => {
    const released = [];
    const message = { id: 'r1', role: 'assistant', isThinking: true, admissionToken: 'lease-1',
        agentId: 'agent-a', topicId: 'topic-a', context: { agentId: 'agent-a', topicId: 'topic-a' } };
    const owner = createMainChatSendOwner({
        button: button(), messagesRoot: { querySelector: () => ({ isConnected: true, classList: { contains: () => false } }) },
        historyRef: ref([message]), selectedItemRef: ref({ id: 'agent-a', type: 'agent' }), topicIdRef: ref('topic-a'),
        streamProjection: {}, chatAPI: { topicAdmissionRelease: async (...args) => { released.push(args); return { success: true }; } },
        interruptHandler: { interrupt: async () => ({ success: true }) },
        getAdapter: () => ({ cancelStream: async () => null }), getChatManager: () => null,
        messageRenderer: {}, notify: () => {},
    });
    assert.equal(await owner.interrupt(), true);
    assert.deepEqual(released, []);
    owner.dispose();
});
