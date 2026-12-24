// 侧栏辅助对话的完整挂载夹具：真实的 chatManager、流式桥和历史持久化，仓库、发送和保存结果由测试注入
import { JSDOM } from 'jsdom';
const R = '../../modules';
const { mountSideChatSurface } = await import(`${R}/renderer/sideChatSurfaceOwner.js`);
const { createSurfaceConversation } = await import(`${R}/chat/surfaceConversation.js`);
const { createStreamConsumerRegistry } = await import(`${R}/chat/streamConsumerRegistry.js`);
const { createVcpStreamBridge } = await import(`${R}/chat/vcpStreamBridge.js`);
const { createMainChatStreamConsumer } = await import(`${R}/renderer/mainChatStreamConsumer.js`);
const { createMainChatSurfaceAdapter } = await import(`${R}/renderer/mainChatSurfaceAdapter.js`);
const { createSidePaneController } = await import(`${R}/ui-system/side-pane/side-pane-controller.js`);
const { defineChatTabType } = await import(`${R}/ui-system/side-pane/tab-types/chat.js`);
const { createSideChatSurfaceOwner } = await import(`${R}/renderer/sideChatSurfaceOwner.js`);
const { createChatHistoryPersistence } = await import(`${R}/chat/chatHistoryPersistence.js`);

export const tick = () => new Promise(resolve => setImmediate(resolve));
let fixtureId = 0;

/** app：按应用里的装配挂载——主聊适配器接窗口卸载，副屏控制器管标签；值是 electronAPI 里供侧聊用的部分。 */
export async function fixture(t, { app = null, stream = false, seed = [], onSave = null, onSend = null, model = 'fixture', toasts = [], interrupt = null, showConfirmDialog = undefined } = {}) {
    const dom = new JSDOM('<div id="main"><div id="chat"></div></div><aside id="pane"><div class="tabs"></div><div class="content"></div></aside><div id="mount"></div>', { pretendToBeVisual: true, url: 'http://localhost/' });
    const oldWindow = globalThis.window;
    globalThis.window = dom.window;
    const { chatManager } = await import(`${R}/chatManager.js?probe=${++fixtureId}`);
    const doc = dom.window.document;
    let history = structuredClone(seed), handle, renderer, conversation;
    const requests = [], statuses = [], saves = [];
    const repository = {
        async getHistory() { return structuredClone(history); },
        async saveHistory(_id, _type, topic, messages) {
            saves.push({ topic, messages: structuredClone(messages) });
            const r = onSave ? await onSave(messages, saves.length) : null;
            if (r) return r;
            history = structuredClone(messages);
            return { success: true };
        },
    };
    const descriptor = { id: 'side', model, contextMode: 'references-only',
        parent: { itemId: 'agent', topicId: 'parent' }, child: { itemId: 'agent', topicId: 'child', config: { model, streamOutput: stream } } };
    const bridgeHolder = {};
    const chatCapabilities = { repository, electronAPI: app ?? undefined, manager: chatManager, listModels: async () => ({ ids: ['gpt-x'], favorites: new Set() }),
            uiHelper: { showToastNotification: (m, ty) => toasts.push([m, ty]), showConfirmDialog },
            createRenderer(options) {
                const root = options.root;
                renderer = {
                    async renderHistory(messages) { root.querySelectorAll('.message-item').forEach(n => n.remove()); for (const m of messages) await renderer.renderMessage(m); },
                    async renderMessage(message) {
                        const node = doc.createElement('div'); node.className = 'message-item'; node.dataset.messageId = message.id;
                        node.textContent = message.content; root.append(node); return node;
                    },
                    removeMessageById(id) { root.querySelector(`[data-message-id="${id}"]`)?.remove(); },
                    startStreamingMessage() {},
                    appendStreamChunk() {},
                    async projectStreamTerminal(id, finishReason, context, payload) {
                        const messages = conversation.historyRef.get().map(m => m.id === id
                            ? { ...m, content: payload.fullResponse, finishReason, isThinking: false } : m);
                        conversation.historyRef.set(messages);
                        await renderer.renderHistory(messages);
                        return { messageId: id, context, history: messages, content: payload.fullResponse, finishReason };
                    },
                };
                conversation = createSurfaceConversation(options.conversation);
                return { renderer, conversation, dispose() { conversation.dispose(); } };
            },
    };
    let pane = null;
    if (app) {
        const root = doc.getElementById('pane');
        pane = createSidePaneController({ root, tabListElement: root.querySelector('.tabs'), contentContainer: root.querySelector('.content') });
        pane.registerTabType(defineChatTabType({ provider: createSideChatSurfaceOwner({ chatCapabilities, document: doc }) }));
        await pane.openTab({ kind: 'chat', descriptor });
        handle = { dispose: () => pane.dispose() };
    } else handle = await mountSideChatSurface(doc.getElementById('mount'), { descriptor, onStatusChange: s => statuses.push(s), chatCapabilities });
    const routes = createStreamConsumerRegistry(), persistence = createChatHistoryPersistence(repository);
    const mainRenderer = { initializeMessageRenderer() {}, renderHistory() {}, renderMessage() {} };
    const bridge = app ? adapterBridge() : createVcpStreamBridge({ createConsumer: event => createMainChatStreamConsumer(event, {
        resolveProjection: id => routes.claim(id), persistTerminal: projected => persistence.commit(projected),
    }) });
    // 与 renderer.js 的装配一致：beforeunload → 适配器 dispose → onDispose 依次释放副屏和 chatManager。
    function adapterBridge() {
        const adapter = createMainChatSurfaceAdapter({ root: doc.getElementById('chat'), renderer: mainRenderer, repository,
            operations: { dispose: async () => {} }, renderDependencies: {}, ownerWindow: dom.window,
            streamServices: { streamProjection: { startStreamingMessage() {}, appendStreamChunk() {}, projectStreamTerminal() {} },
                historyPersistence: persistence, messageRenderer: mainRenderer, getSelection: () => null, getTopicId: () => null },
            disposeRenderer: async () => {}, onDispose: async () => { await pane.dispose(); await chatManager.dispose(); } });
        return { accept: event => adapter.acceptStreamEvent(event), cancelOperation: (...args) => adapter.cancelStream(...args),
            dispose: () => adapter.dispose(), register: (id, route) => adapter.streamRoutes.register(id, route) };
    }
    bridgeHolder.bridge = bridge;
    chatManager.init({ chatRepository: repository,
        streamConsumerRegistry: { register(id, route) {
            if (app) return bridge.register(id, route);
            const release = routes.register(id, route);
            release.cancel = reason => bridge.cancelOperation(id, reason);
            return release;
        } },
        electronAPI: {
            async getLatestCanvasContent() { return { content: '' }; },
            async sendToVCP(...args) {
                requests.push(args);
                if (onSend) { const r = await onSend(args, bridge); if (r) return r; }
                if (stream) { bridge.accept({ type: 'data', messageId: args[4], context: args[6], chunk: 'partial' }); return { streamingStarted: true }; }
                return { choices: [{ message: { content: 'answer' } }] };
            },
        },
        uiHelper: { showToastNotification: (m, ty) => toasts.push([m, ty]), autoResizeTextarea() {} },
        modules: { messageRenderer: renderer, ...(interrupt ? { interruptHandler: interrupt } : {}) },
        refs: { currentSelectedItemRef: { get: () => null }, currentTopicIdRef: { get: () => null }, currentChatHistoryRef: { get: () => [], set() {} },
            attachedFilesRef: { get: () => [] }, globalSettingsRef: { get: () => ({ vcpServerUrl: 'http://fixture.invalid/v1/chat/completions' }) } },
        elements: {}, mainRendererFunctions: {},
    });
    t.after(async () => { try { await handle.dispose(); } catch {} await chatManager.dispose(); await bridge.dispose(); routes.dispose(); dom.window.close(); globalThis.window = oldWindow; });
    for (let i = 0; i < 5; i++) await tick();
    const textarea = doc.querySelector('.side-chat-textarea'), form = doc.querySelector('form');
    const untilIdle = async () => { for (let n = 0; n < 200; n++) { await tick(); if (!form.hasAttribute('aria-busy')) return; } throw new Error('Side composer did not settle'); };
    return { dom, doc, handle, pane,
        async unload() { dom.window.dispatchEvent(new dom.window.Event('beforeunload')); for (let i = 0; i < 60; i++) await tick(); }, requests, statuses, saves, toasts, textarea, form, untilIdle, bridge, streamRoutes: routes,
        getHistory: () => history, getConversation: () => conversation,
        submit(text) { textarea.value = text; form.requestSubmit(); },
        stop() { doc.querySelector('.side-chat-stop-btn').click(); },
        badgeHidden: () => doc.querySelector('.side-chat-persistence-badge')?.hidden,
    };
}
