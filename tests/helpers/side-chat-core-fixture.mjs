// 侧栏辅助对话接在聊天核心上的挂载夹具：真实的 sideChatSurfaceOwner、core-session 与 chatCoreClient，
// 核心是假的：命令由测试答复，视图帧由测试推送，磁盘历史是一个数组。
import { JSDOM } from 'jsdom';
const R = '../../modules';
const { mountSideChatSurface } = await import(`${R}/renderer/sideChatSurfaceOwner.js`);
const { createSurfaceConversation } = await import(`${R}/chat/surfaceConversation.js`);

export const tick = () => new Promise(resolve => setImmediate(resolve));
export const settle = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await tick(); };
export const TOPIC = { ownerType: 'agent', ownerId: 'agent', topicId: 'sidechat_1_abc' };

/** 假的聊天核心：submit 等命令记下来并按 onCommand 答复；视图每次订阅一条连接。 */
export function fakeCore(t, { onCommand = null } = {}) {
    const commands = [];
    const connections = [];
    const encoder = new TextEncoder();
    const original = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        const connection = { url, request: JSON.parse(options.body), aborted: false };
        const body = new ReadableStream({
            start(controller) {
                connection.send = frame => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                options.signal.addEventListener('abort', () => {
                    connection.aborted = true;
                    try { controller.error(new DOMException('aborted', 'AbortError')); } catch {}
                });
            },
        });
        connections.push(connection);
        return { ok: true, status: 200, body };
    };
    t.after(() => { globalThis.fetch = original; });
    return {
        commands,
        connections,
        open: () => connections.filter(connection => !connection.aborted),
        send(frame) { connections.filter(connection => !connection.aborted).at(-1).send(frame); },
        api: {
            chatCoreView: async () => ({ success: true, url: 'http://127.0.0.1:1/v1/chat/view', token: 'view' }),
            async chatCoreCommand(name, body) {
                commands.push([name, structuredClone(body)]);
                return (onCommand && await onCommand(name, body)) || { success: true, replayed: false, queued: false };
            },
        },
    };
}

export async function fixture(t, {
    seed = [], model = 'fixture', contextMode = 'references-only', onCommand = null, visible = true,
    toasts = [], capabilities = {}, showConfirmDialog = undefined, isTopicReplying = undefined, replyOfTopic = undefined,
} = {}) {
    const dom = new JSDOM('<div id="mount"></div>', { pretendToBeVisual: true, url: 'http://localhost/' });
    const oldWindow = globalThis.window;
    globalThis.window = dom.window;
    const doc = dom.window.document;
    const core = fakeCore(t, { onCommand });
    let disk = structuredClone(seed);
    let renderer, conversation;
    const statuses = [], saves = [], stream = [];
    const repository = {
        async getHistory() { return structuredClone(disk); },
        async saveHistory(_id, _type, topic, messages) {
            saves.push({ topic, messages: structuredClone(messages) });
            disk = structuredClone(messages);
            return { success: true };
        },
    };
    const descriptor = { id: 'side', model, contextMode, title: '辅助对话',
        parent: { itemId: 'agent', topicId: 'parent', name: '助手' },
        child: { itemId: 'agent', topicId: TOPIC.topicId, config: { model, streamOutput: true } } };
    const handle = await mountSideChatSurface(doc.getElementById('mount'), {
        descriptor, visible, onStatusChange: status => statuses.push(status),
        chatCapabilities: {
            repository,
            electronAPI: core.api,
            listModels: async () => ({ ids: ['gpt-x'], favorites: new Set() }),
            uiHelper: { showToastNotification: (message, type) => toasts.push([message, type]), showConfirmDialog },
            getUserName: () => '用户',
            ...(isTopicReplying ? { isTopicReplying } : {}),
            ...(replyOfTopic ? { replyOfTopic } : {}),
            createRenderer(options) {
                const root = options.root;
                const find = id => root.querySelector(`[data-message-id="${id}"]`);
                const draw = message => {
                    const node = find(message.id) || doc.createElement('div');
                    node.className = 'message-item';
                    node.dataset.messageId = message.id;
                    node.textContent = typeof message.content === 'string' ? message.content : '';
                    if (!node.isConnected) root.append(node);
                    return node;
                };
                renderer = {
                    async renderHistory(messages) {
                        root.querySelectorAll('.message-item').forEach(node => node.remove());
                        for (const message of messages) draw(message);
                    },
                    async renderMessage(message) { return draw(message); },
                    async updateMessageUI(_id, message) { draw(message); },
                    updateMessageContent(id, text) { const node = find(id); if (node) node.textContent = text; },
                    removeMessageById(id) { find(id)?.remove(); },
                    // 与真实渲染器一样：开始时把占位放进历史，收尾时换成存下的那条
                    async startStreamingMessage(message) {
                        stream.push(['start', message.id]);
                        conversation.historyRef.set([...conversation.historyRef.get(), { ...message, content: '' }]);
                        draw({ ...message, content: '' });
                    },
                    appendStreamChunk(id, chunk) {
                        stream.push(['append', id, chunk]);
                        const node = find(id);
                        if (node && typeof chunk === 'string') node.textContent += chunk;
                    },
                    discardStreamingMessage(id) { stream.push(['discard', id]); },
                    async projectStreamTerminal(id, _reason, _context, payload) {
                        stream.push(['terminal', id]);
                        conversation.historyRef.set(conversation.historyRef.get().map(message => (
                            message.id === id ? payload.terminalMessage : message)));
                        draw(payload.terminalMessage);
                    },
                };
                conversation = createSurfaceConversation(options.conversation);
                return { renderer, conversation, dispose() { conversation.dispose(); } };
            },
            ...capabilities,
        },
    });
    t.after(async () => { try { await handle.dispose(); } catch {} dom.window.close(); globalThis.window = oldWindow; });
    await settle();
    const textarea = doc.querySelector('.side-chat-textarea'), form = doc.querySelector('form');
    const shown = () => [...doc.querySelectorAll('.side-chat-messages-container .message-item')].map(node => node.dataset.messageId);
    const submitted = () => core.commands.filter(([name]) => name === 'submit').map(([, body]) => body);
    return {
        dom, doc, handle, core, statuses, saves, toasts, stream, textarea, form, shown, submitted, descriptor,
        getDisk: () => disk,
        setDisk(next) { disk = structuredClone(next); },
        getHistory: () => conversation.historyRef.get(),
        async submit(text) { textarea.value = text; form.requestSubmit(); await settle(); },
        async frame(frame) { core.send(frame); await settle(); },
        /** 核心收下并写入历史的一条消息：磁盘与视图一起变。 */
        async stored(message) {
            disk = [...disk.filter(item => item.id !== message.id), message];
            core.send({ changes: [{ topic: TOPIC, upsert: message, after: null }] });
            await settle();
        },
        /** 一条回复从开始到存好。 */
        async reply(id, text) {
            core.send({ turns: [{ id, topic: TOPIC, phase: 'streaming', append: [{ part: 0, text }] }],
                activity: [{ id, topic: TOPIC }] });
            await settle();
            const message = { id, role: 'assistant', content: text, finishReason: 'completed' };
            disk = [...disk, message];
            core.send({ changes: [{ topic: TOPIC, upsert: message, after: null }],
                turns: [{ id, phase: 'completed' }], activity: [] });
            await settle();
        },
        stopButton: () => doc.querySelector('.side-chat-stop-btn'),
        sendButton: () => doc.querySelector('.side-chat-send-btn'),
        status: () => doc.querySelector('.side-chat-status-text').textContent,
        queueRows: () => [...doc.querySelectorAll('.topic-admission-row')].map(row => row.textContent),
    };
}
