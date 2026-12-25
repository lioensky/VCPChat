// 侧聊归应用级宿主：真实的侧聊界面、chatManager、流式桥、preload、chatHandlers 和历史队列，只替换渲染、Electron 与网络。
// 随机交错发送、写完、停止、删除、编辑、改附件、重新回复、写盘失败、重试、刷新；每次写盘都核对丢失、复活、还原、半截、顺序。
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { fixture, sse, text, scope } from './chat-stream-host-fixture.mjs';
import { mountSideChatSurface } from '../../modules/renderer/sideChatSurfaceOwner.js';
import { createSurfaceConversation } from '../../modules/chat/surfaceConversation.js';
import { createStreamConsumerRegistry } from '../../modules/chat/streamConsumerRegistry.js';
import { createVcpStreamBridge } from '../../modules/chat/vcpStreamBridge.js';
import { createMainChatStreamConsumer } from '../../modules/renderer/mainChatStreamConsumer.js';
import { createChatHistoryPersistence } from '../../modules/chat/chatHistoryPersistence.js';
import { createChatRepository } from '../../modules/chat/chatRepository.js';
import { createStreamTransientHistory } from '../../modules/chat/streamTransientHistory.js';

const TOPIC = 'sidechat_1700000000000_ab12';
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export const body = message => message.content?.text ?? message.content;
let probe = 0;

export const oldHistory = () => [0, 1, 2].flatMap(i => [
    { id: `sq${i}`, role: 'user', content: `旧问${i}`, timestamp: 1000 + i * 10, attachments: [{ id: `f${i}`, src: `a${i}.txt`, name: `a${i}.txt`, hash: `h${i}` }] },
    { id: `sr${i}`, role: 'assistant', content: `旧答${i}`, timestamp: 1005 + i * 10 },
]);

/** 一个侧聊标签，fork 时是分支（关掉还能重开）。world.page 是当前页面；open() 相当于刷新后重新挂载，page.reopen() 是在同一页面关掉标签再打开。lag() 给出读写历史额外要等的毫秒数，模拟慢磁盘。 */
export async function createWorld({ history = oldHistory(), onWrite = null, lag = null, fork = false, core = 'rust', settings = {}, ...setup } = {}) {
    const f = await fixture({ enabled: false, settings: setup.defaults ? {} : { chatStreamCore: core, sideChatStreamHost: true, ...settings }, ...setup });
    const file = f.topicHistory(TOPIC, history);
    const streams = [];
    f.network.respond = () => { streams.push({ controller: f.network.stream, text: '', done: false, n: streams.length }); };
    if (onWrite) f.writes.push = onWrite;
    const world = { f, file, streams, sent: [], page: null, streamOutput: true, open, menu, submit, write, finish, close };

    async function open({ early = false } = {}) {
        if (world.page) { world.page.alive = false; f.reload(); }
        const dom = new JSDOM('<div id="mount"></div>', { pretendToBeVisual: true, url: 'http://localhost/' }), doc = dom.window.document;
        globalThis.window = dom.window;
        const page = { alive: true, dom, doc, attached: !early || !('attach' in f.doc) };
        globalThis.VCPAttachmentEditHelper = { registerActiveTopicsProvider: () => () => {}, subscribeEditCommitted: fn => { page.commitAttachment = fn; return () => {}; } };
        const { chatManager } = await import(`../../modules/chatManager.js?side-history=${++probe}`);
        page.raw = f.openDocument(undefined, { early });
        // 页面没了，它的调用不再有结果，也不再发出。
        const api = Object.fromEntries(Object.entries(page.raw.api).map(([name, call]) => [name, (...args) => {
            if (!page.alive) return new Promise(() => {});
            if (name === 'sendToVCP') world.sent.push(args[2]);
            let result = call(...args);
            if (typeof result?.then !== 'function') return result;
            if (lag && /History/.test(name)) result = Promise.all([result, pause(lag())]).then(([value]) => value);
            return new Promise((resolve, reject) => result.then(value => page.alive && resolve(value), error => page.alive && reject(error)));
        }]));
        const repository = createChatRepository(api);
        const chatCapabilities = {
            repository, electronAPI: api, manager: chatManager, listModels: async () => ({ ids: [], favorites: new Set() }),
            uiHelper: { showConfirmDialog: async () => true, showToastNotification() {} },
            createRenderer({ root, conversation: options }) {
                const conversation = createSurfaceConversation(options), live = conversation.historyRef;
                const list = root.querySelector('.side-chat-messages-container') || root;
                const transient = createStreamTransientHistory({ currentHistory: { get: live.get, replace: live.set }, repository });
                const node = id => list.querySelector(`[data-message-id="${id}"]`);
                page.live = () => live.get();
                const renderer = {
                    async renderHistory(messages) {
                        live.set(messages);
                        list.querySelectorAll('.message-item').forEach(item => item.remove());
                        for (const message of messages) await renderer.renderMessage(message);
                    },
                    async renderMessage(message) {
                        node(message.id)?.remove();
                        const item = doc.createElement('div');
                        item.className = `message-item ${message.role}`;
                        item.dataset.messageId = message.id;
                        item.innerHTML = '<div class="md-content">x</div>';
                        list.append(item);
                        if (!live.get().some(entry => entry.id === message.id)) live.set([...live.get(), message]);
                        return item;
                    },
                    removeMessageById(id) { node(id)?.remove(); live.set(live.get().filter(message => message.id !== id)); },
                    updateMessageContent() {}, updateMessageUI() {},
                    appendStreamChunk(id, chunk) { if (typeof chunk === 'string') node(id).dataset.text += chunk; return true; },
                    discardStreamingMessage: id => transient.discard(id),
                    async startStreamingMessage(message) {
                        await transient.prepare(message, message.context, { visible: true });
                        const item = node(message.id) || await renderer.renderMessage(message);
                        item.dataset.text = '';
                        return item;
                    },
                    async projectStreamTerminal(messageId, finishReason, context, payload) {
                        const result = await transient.finalize({ messageId, context, content: payload.fullResponse, assistantSegments: payload.assistantSegments,
                            finishReason, terminalMessage: payload.terminalMessage, visible: true });
                        return result && { messageId, context, history: result.history, content: payload.fullResponse, finishReason };
                    },
                };
                return { renderer, conversation, dispose() { transient.dispose(); conversation.dispose(); } };
            },
        };
        const routes = createStreamConsumerRegistry(), persistence = createChatHistoryPersistence(repository);
        const bridge = createVcpStreamBridge({ reportError() {}, createConsumer: event => createMainChatStreamConsumer(event, {
            resolveProjection: id => routes.claim(id), persistTerminal: projected => persistence.commit(projected) }) });
        page.raw.feed.onVCPStreamEvent(packet => { if (page.alive) bridge.accept(packet); }, () => true);
        const ref = value => ({ get: () => value, set() {} });
        chatManager.init({
            chatRepository: repository, electronAPI: { ...api, getLatestCanvasContent: async () => ({ content: '' }) },
            streamConsumerRegistry: { register(id, route) { const release = routes.register(id, route); release.cancel = reason => bridge.cancelOperation(id, reason); return release; } },
            uiHelper: { showToastNotification() {}, autoResizeTextarea() {} },
            modules: { messageRenderer: {}, interruptHandler: { interrupt: (messageId, options = {}) => api.interruptVcpRequest({ messageId, ...options }) } },
            refs: { currentSelectedItemRef: ref(null), currentTopicIdRef: ref(null), currentChatHistoryRef: ref([]), attachedFilesRef: ref([]),
                globalSettingsRef: ref({ vcpServerUrl: 'http://controlled.invalid/v1/chat/completions' }) },
            elements: {}, mainRendererFunctions: {},
        });
        world.page = page;
        page.ready = () => !doc.querySelector('.side-chat-send-btn')?.disabled;
        page.mount = async () => {
            // 标签描述符不带助手名和头像，与产品一致（side-pane/tab-types/chat.js）
            page.handle = await mountSideChatSurface(doc.getElementById('mount'), { chatCapabilities, descriptor: { id: 'side', model: 'm', contextMode: 'references-only',
                ...(fork ? { forkFromTopicId: 'sidechat_1_aa' } : {}), parent: { itemId: scope.itemId, topicId: 'parent' },
                child: { itemId: scope.itemId, topicId: TOPIC, config: { name: '甲助手', model: 'm', streamOutput: world.streamOutput } } } });
            page.form = doc.querySelector('form');
        };
        page.reopen = async () => {
            const result = await page.handle.requestClose();
            if (result.closed === false) return result;
            await page.handle.dispose('tab-closed');
            doc.getElementById('mount').replaceChildren();
            await page.mount();
            return result;
        };
        page.busy = () => page.form.hasAttribute('aria-busy');
        await page.mount();
        return page;
    }
    /** 打开这条消息的右键菜单，返回菜单项；没有这一项时返回 null。 */
    function menu(id, action) {
        const { doc, dom } = world.page;
        const target = doc.querySelector(`[data-message-id="${id}"] .md-content`);
        if (!target) return null;
        target.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        const item = doc.querySelector(`[data-side-chat-action="${action}"]`);
        if (!item) doc.querySelector('#chatContextMenu')?.remove();
        return item;
    }
    function submit(value) {
        world.page.doc.querySelector('.side-chat-textarea').value = value;
        world.page.form.requestSubmit();
    }
    function write(stream, value) {
        try { stream.controller.enqueue(sse(text(value))); stream.text += value; } catch { stream.done = stream.stopped = true; }
    }
    function finish(stream) {
        try { stream.controller.enqueue(sse('[DONE]')); } catch { stream.stopped = true; }
        stream.done = true;
    }
    async function close() {
        if (world.page) { world.page.alive = false; await Promise.race([world.page.handle.dispose(), pause(200)]).catch(() => {}); }
        delete globalThis.VCPAttachmentEditHelper;
        f.closeWindow(); // 订阅随窗口结束，不再等确认
        await Promise.race([f.close(), pause(500)]);
    }
    return world;
}

const WEIGHTS = { send: 5, chunk: 7, finish: 4, stop: 1, remove: 3, edit: 3, attach: 3, regenerate: 2, fail: 1, retry: 3, reload: 1.2, reopen: 1.5, attachMain: 2, reloadTwice: 0.2 };

export async function simulate(seed, { core = 'rust', steps = 45, trace = false, slow = 0 } = {}) {
    let state = seed * 2654435761 >>> 0;
    const random = () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = Math.imul(state ^ state >>> 15, 1 | state);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    const pick = list => list[Math.floor(random() * list.length)], chance = p => random() < p;
    const violations = [], log = [];
    const note = value => { log.push(value); if (trace) console.log(value); };
    const violate = (...parts) => { violations.push(parts.join(' ')); note(`!! ${parts.join(' ')}`); };
    const removable = new Set(), gone = new Set(), edits = new Map(), attached = new Map(), landed = new Set();
    let previous = oldHistory();
    const world = await createWorld({ onWrite: observe, fork: true, core, lag: slow ? () => (random() < 0.5 ? random() * slow : 0) : null }), { f, streams } = world;

    function observe(history) {
        const ids = history.map(message => message.id), before = previous.map(message => message.id);
        note(`   盘 ${history.map(message => body(message)).join(' / ')}`);
        if (new Set(ids).size !== ids.length) violate('重复', ids);
        for (const id of ids) if (gone.has(id)) violate('复活', id);
        for (const id of before) if (!ids.includes(id)) { if (!removable.has(id)) violate('丢失', id); gone.add(id); }
        if (before.filter(id => ids.includes(id)).join() !== ids.filter(id => before.includes(id)).join()) violate('顺序', before, '→', ids);
        for (const message of history) {
            if (message.isPendingStream || message.isThinking) violate('半截', message.id);
            landed.add(body(message));
            // 编辑和附件只能往后走，不能退回更早的样子。
            const versions = edits.get(message.id);
            if (versions) {
                const at = versions.indexOf(body(message));
                if (at < 0) violate('编辑被还原', message.id, body(message)); else versions.splice(0, at);
            } else if (message.role === 'assistant') {
                const stream = streams.find(entry => entry.text && entry.text.startsWith(body(message)));
                if (stream?.done && !stream.stopped && body(message) !== stream.text) violate('半截', message.id, body(message));
            }
            const version = Number(/^b(\d+)/.exec(message.attachments?.[0]?.name)?.[1] ?? 0);
            if (version < (attached.get(message.id) ?? 0)) violate('附件被还原', message.id, version);
            attached.set(message.id, Math.max(version, attached.get(message.id) ?? 0));
        }
        previous = structuredClone(history);
    }
    // 界面里没存上的回复，被用户换掉、删掉或随刷新消失（刷新前一直提示“保存失败”），不算丢。
    const forgive = message => { for (const stream of streams) if (stream.text && stream.text === body(message)) stream.forgiven = true; };
    const reload = async () => {
        note('刷新');
        if (world.page.handle.getUnsavedStatus().hasUnsavedChanges) world.page.live().filter(message => !landed.has(body(message))).forEach(forgive);
        await world.open({ early: chance(0.6) });
    };
    let questions = 0, version = 0;
    const actions = {
        // 刚打开的界面还在读历史，发送会被忽略：等它就绪。正在生成的不等
        async send() {
            const ready = () => world.page.ready() && !world.page.busy();
            for (let i = 0; i < 60 && !ready() && streams.every(stream => stream.done); i++) await pause(5);
            if (ready() && !world.page.doc.querySelector('.side-chat-textarea').disabled) { note(`发送 问${questions + 1}`); world.submit(`问${++questions}`); }
        },
        chunk() { const stream = pick(streams.filter(entry => !entry.done)); if (stream) world.write(stream, `[${stream.n}]${stream.text.length}；`); },
        finish() { const stream = pick(streams.filter(entry => !entry.done && entry.text)); if (stream) { note(`写完 ${stream.n}`); world.finish(stream); } },
        stop() {
            const button = world.page.doc.querySelector('.side-chat-stop-btn');
            if (button.hidden) return;
            note('停止');
            for (const stream of streams) if (!landed.has(stream.text)) stream.stopped = true;
            button.click();
        },
        remove() {
            const message = pick(world.page.live()), item = message && world.menu(message.id, 'delete');
            if (item) { note(`删 ${body(message)}`); removable.add(message.id); forgive(message); item.click(); }
        },
        edit() {
            const message = pick(world.page.live()), item = message && world.menu(message.id, 'edit');
            if (!item) return;
            item.click();
            const { doc } = world.page, input = doc.querySelector('.message-edit-textarea');
            if (!input) return;
            const value = `改${++version}`;
            note(`编辑 ${body(message)} → ${value}`);
            forgive(message);
            edits.set(message.id, [...(edits.get(message.id) ?? [body(message)]), value]);
            input.value = value;
            doc.querySelector('[data-side-chat-edit="save"]').click();
        },
        attach() {
            const message = pick(world.page.live().filter(entry => entry.attachments?.length));
            if (!message || gone.has(message.id)) return;
            const name = `b${++version}.txt`;
            note(`改附件 ${message.id} ${name}`);
            void world.page.commitAttachment({ mode: 'cow-cascade', oldHash: message.attachments[0].hash, updatedAttachment: { id: name, src: name, name, hash: `k${version}` } })?.catch?.(() => {});
        },
        regenerate() {
            const message = pick(world.page.live().filter(entry => entry.role === 'assistant'));
            const item = message && !world.page.busy() && world.menu(message.id, 'regenerate');
            if (!item) return;
            const history = world.page.live();
            const from = history.slice(0, history.indexOf(message)).findLastIndex(entry => entry.role === 'user');
            if (from < 0) return;
            note(`重新回复 ${body(message)}`);
            for (const entry of history.slice(from)) { removable.add(entry.id); forgive(entry); }
            item.click();
        },
        fail() { f.control.failWrites = 1 + Math.floor(random() * 2); note(`写盘失败×${f.control.failWrites}`); },
        retry() { const badge = world.page.doc.querySelector('.side-chat-persistence-badge'); if (!badge.hidden) { note('重试保存'); badge.click(); } },
        reload,
        // 关标签等同停止；有没存上的就不让关
        async reopen() {
            note('关掉标签再重开');
            const { page } = world;
            for (const stream of streams) if (!landed.has(stream.text) && !page.doc.querySelector('.side-chat-stop-btn').hidden) stream.stopped = true;
            const result = await page.reopen();
            if (result.closed === false) note(`   没关：${result.reason}`);
        },
        async reloadTwice() { await reload(); await reload(); },
        async attachMain() { if (!world.page.attached) { world.page.attached = true; note('主聊接回'); await world.page.raw.attach(); } },
    };
    const total = Object.values(WEIGHTS).reduce((sum, weight) => sum + weight, 0);
    try {
        await world.open();
        while (!world.page.ready()) await pause(5);
        for (let step = 0; step < steps; step++) {
            let left = random() * total;
            await actions[Object.entries(WEIGHTS).find(([, weight]) => (left -= weight) < 0)[0]]();
            if (chance(0.75)) await pause(Math.floor(random() * 14));
        }
        note('收尾：磁盘恢复，全部写完，刷新一次');
        f.control.failWrites = 0;
        const drain = () => { for (const stream of streams) if (!stream.done) { if (!stream.text) world.write(stream, `[${stream.n}]末`); world.finish(stream); } };
        for (let i = 0, idle = 0; i < 120 && idle < 5; i++) { drain(); await pause(25); idle = world.page.busy() ? 0 : idle + 1; }
        // 连续一段时间都满足才算稳定：刚打开的页面还没读历史时，界面是空的，也还不显示忙。
        const settle = async ready => { for (let i = 0, steady = 0; i < 400 && steady < 6 + slow / 25; i++) { await pause(25); steady = ready() ? steady + 1 : 0; } };
        actions.retry();
        await settle(() => !world.page.busy() && !world.page.handle.hasActiveOperation());
        await reload();
        await actions.attachMain();
        await settle(() => !world.page.busy() && world.page.live().length === world.file.read().length);
        if (world.page.busy()) violate('界面一直忙');
        const disk = world.file.read().map(message => message.id).join(), live = world.page.live().map(message => message.id).join();
        if (live !== disk) violate('界面与磁盘不同', live, '|', disk);
        const bubbles = [...world.page.doc.querySelectorAll('.message-item')].map(item => item.dataset.messageId).join();
        if (bubbles !== disk) violate('气泡与磁盘不同', bubbles, '|', disk);
        for (const stream of streams) if (stream.text && !stream.stopped && !stream.forgiven && !landed.has(stream.text)) violate('丢失', `整条 ${stream.n}`, stream.text);
    } finally { await world.close(); }
    return { violations, log, replies: streams.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const print = console.log;
    console.warn = console.error = () => {};
    const [from, to] = process.argv[2].split('-').map(Number), found = new Map(); // 种子写成 1-50 时只汇总
    const slow = Number(process.argv[3]) || 0; // 读写历史最多额外等多少毫秒
    if (to) console.log = () => {};
    let replies = 0;
    for (let seed = from; seed <= (to || from); seed++) {
        const result = await simulate(seed, { trace: !to, slow });
        replies += result.replies;
        for (const kind of new Set(result.violations.map(value => value.split(' ')[0]))) found.set(kind, [...(found.get(kind) ?? []), seed]);
    }
    for (const [kind, seeds] of found) print(`${seeds.length} 次　${kind}　种子 ${seeds.join(' ')}`);
    print(`${replies} 条回复，${found.size ? '有违例' : '无违例'}`);
    process.exit(0);
}
