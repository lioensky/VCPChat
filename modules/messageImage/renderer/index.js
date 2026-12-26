// 消息图片在主窗口这一侧（feature.json 的 renderer，由 modules/renderer/appFeatures.js 载入）。
// 右键消息“复制为图片”“多选”：两项登记在上游的命令表里（window.VCPContributions.commands，id 以 message-menu. 开头），
// 消息右键菜单按这个前缀列出来。多选时每条消息左边一个勾选框（控件库的 .message-image-chk），点消息任意处勾上或取消，
// 选中的整块提亮一档；输入框换成操作条。点“生成预览”时在主窗口静态提取消息 DOM 与生效样式，
// 交给主进程原生离屏窗口（../captureEngine.js）光栅化并竖着拼成一张 PNG，复制到剪贴板或存成文件。

import { THOUGHT_BLOCKS, TIMESTAMP_SELECTOR, TOOL_BLOCKS, collectMessages, contentWidth, exportCards, withSettings } from './layout.js';
import { SLICE, normalizeScale } from './exportMath.js';
import { mountLive } from './livePreview.js';

const STYLESHEET = new URL('./shareImage.css', import.meta.url).href;

const GAP = 8; // 消息之间
const ITEMS = ':scope > .message-item[data-message-id]';

let chatAPI = null;
let messageRenderer = null;
let refs = null;
let picking = null;
let requestSeq = 0;

const toast = (text, type) => window.uiHelperFunctions?.showToastNotification?.(text, type);
const topicKey = () => `${refs?.currentSelectedItem?.get?.()?.id || ''}|${refs?.currentTopicId?.get?.() || ''}`;

// ---- 画图 ----

// 计算样式里的颜色可能是 rgb()、color(srgb r g b) 等任何写法，画到 1×1 的画布上读回来最稳。
function rgbaOf(color) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a };
}

// 图的底色：从对话列表往外找第一层不透明的底色。
function backgroundOf(element) {
    for (let node = element; node; node = node.parentElement) {
        const color = getComputedStyle(node).backgroundColor;
        if (!color || color === 'transparent') continue;
        const rgba = rgbaOf(color);
        if (rgba.a > 200) return rgba;
    }
    return { r: 20, g: 17, b: 14, a: 255 };
}

function createAbortError() {
    const error = new Error('已取消生成消息图片');
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw createAbortError();
}

function awaitAbortable(promise, signal) {
    throwIfAborted(signal);
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(createAbortError());
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
            (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
            (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
        );
    });
}

let sliceLimit = SLICE; // 测试可调小，验证分段接缝

// 消息快照：只在“消息内容”的开关变化时重新收集，预览和成图用同一份。
function createSnapshot(items, cardKeys = () => undefined) {
    let last = null;
    return async (settings, signal) => {
        throwIfAborted(signal);
        const key = [settings.tools, settings.thoughts, settings.timestamps, Boolean(settings.floorNumbers)].join();
        if (last?.key === key) return last.payload;
        const background = backgroundOf(document.getElementById('chatMessages'));
        const release = await holdItems(items, signal);
        try {
            throwIfAborted(signal);
            checkCards(items, cardKeys());
            last = { key, payload: collectMessages(items, settings, { background, gap: GAP, sliceLimit }) };
            return last.payload;
        } finally {
            release();
        }
    };
}

async function renderPreview(items, settings, { signal } = {}, snapshot = createSnapshot(items)) {
    const payload = withSettings(await snapshot(settings, signal), settings);
    throwIfAborted(signal);
    const requestId = `msgimg-${++requestSeq}`;
    const onAbort = () => {
        Promise.resolve(chatAPI?.messageImageAbort?.(requestId)).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
        return await awaitAbortable(chatAPI.messageImageRender({ ...payload, requestId }), signal);
    } finally {
        signal?.removeEventListener('abort', onAbort);
    }
}

// 消息离开视口太远时，正文会被回收（offscreenDomWindow），公式、图表也要滚到附近才补画。
// 面板列出冷消息卡片和实际序列化时分别短暂持有，用完即释放。
async function holdItems(items, signal) {
    throwIfAborted(signal);
    const holdPromise = Promise.resolve(messageRenderer?.holdMessagesForCapture?.(items)).then((rel) => {
        const fn = typeof rel === 'function' ? rel : () => {};
        if (signal?.aborted) fn();
        return fn;
    });
    const release = await awaitAbortable(holdPromise, signal);
    if (signal?.aborted) {
        release();
        throw createAbortError();
    }
    if (items.some((item) => item.dataset.vcpDomEvicted === 'true')) {
        release();
        throw new Error('有消息的正文尚未载入，请滚动到该消息附近后重试。');
    }
    return release;
}

// 所选消息里有没有工具调用、思考过程：没有的开关在面板里不可用；未唤醒的冷消息先保守放开开关，点生成后再精准过滤。
function contentKinds(items) {
    const hasEvicted = items.some((item) => item.dataset?.vcpDomEvicted === 'true');
    const hasVisibleFloor = items.some((item) => {
        const sender = item.querySelector(':scope > .details-and-bubble-wrapper > .name-time-block > .sender-name[data-vcp-message-floor]');
        if (!sender) return false;
        const metaBlock = sender.parentElement;
        if (!metaBlock) return false;
        try {
            return getComputedStyle(metaBlock).display !== 'none';
        } catch {
            return true;
        }
    });
    return {
        tools: hasEvicted || items.some((item) => item.querySelector(TOOL_BLOCKS.join(','))),
        thoughts: hasEvicted || items.some((item) => item.querySelector(THOUGHT_BLOCKS.join(','))),
        timestamps: hasEvicted || items.some((item) => item.querySelector(TIMESTAMP_SELECTOR)),
        floorNumbers: hasEvicted || hasVisibleFloor,
    };
}

// 回收重建后节点引用会失效。面板只保存顺序和内容，生成时在持有期间重新定位。
const cardKey = ({ label, node }) => [label, node.localName, node.textContent, node.querySelector('img')?.getAttribute('src')].join('\0');

function checkCards(items, keys) {
    if (!keys) return;
    const cards = exportCards(items);
    if (cards.length !== keys.length || cards.some((card, i) => cardKey(card) !== keys[i])) {
        throw new Error('消息内容已变化，请关闭并重新打开预览。');
    }
}

let previewActive = false;
async function exportItems(items, how) {
    if (previewActive) return { canceled: true };
    if (!chatAPI?.messageImageRender || !chatAPI?.messageImageOutput) throw new Error('请完整退出并重新打开 Chat 以加载预览接口。');
    const topic = topicKey();
    previewActive = true;
    try {
        const { openPreview } = await import('./preview.js');
        let cardKeys;
        const snapshot = createSnapshot(items, () => cardKeys);
        return await openPreview({
            initialWidth: Math.max(...items.map(contentWidth)),
            initialScale: normalizeScale(window.devicePixelRatio || 1),
            primaryAction: how,
            count: items.length,
            available: contentKinds(items),
            autoPreview: false,
            loadCards: async (signal) => {
                const cold = items.some((item) => item.dataset.vcpDomEvicted === 'true');
                const release = cold ? await holdItems(items, signal) : null;
                try {
                    const cards = exportCards(items);
                    cardKeys = cards.map(cardKey);
                    return cards.map((card) => card.label);
                } finally {
                    release?.();
                }
            },
            live: async (settings, stage, { signal } = {}) => mountLive(await snapshot(settings, signal), stage, signal),
            render: (settings, ctx) => renderPreview(items, settings, ctx, snapshot),
            output: (action, bytes) => chatAPI.messageImageOutput(action, bytes),
            isCurrent: () => topic === topicKey() && items.every((node) => node.isConnected),
        });
    } finally {
        previewActive = false;
    }
}

async function copyOne(messageItem) {
    const id = messageItem?.dataset?.messageId;
    const item = messageItem?.isConnected ? messageItem
        : [...(document.getElementById('chatMessages')?.querySelectorAll(ITEMS) || [])].find((node) => node.dataset.messageId === id);
    if (!item) return;
    try {
        const result = await exportItems([item], 'copy');
        if (result.ok) toast(result.action === 'save' ? `已保存：${result.filePath}` : '已复制为图片', 'success');
    } catch (error) {
        toast(`复制为图片没成功：${error.message}`, 'error');
    }
}

// ---- 多选 ----

function addBox(item) {
    if (item.querySelector(':scope > .message-image-pick-box')) return;
    const box = document.createElement('span');
    box.className = 'message-image-chk message-image-pick-box';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', 'false');
    box.innerHTML = '<span class="box" aria-hidden="true">✓</span>';
    item.prepend(box);
}

function mark(item) {
    const on = picking.picked.has(item.dataset.messageId);
    if (on) item.dataset.messageImagePicked = '';
    else delete item.dataset.messageImagePicked;
    item.querySelector(':scope > .message-image-pick-box')?.setAttribute('aria-checked', String(on));
}

const pickedItems = () => [...picking.list.querySelectorAll(ITEMS)].filter((item) => picking.picked.has(item.dataset.messageId));

function update() {
    if (!picking) return;
    const count = pickedItems().length;
    picking.bar.querySelector('.message-image-pickbar-count b').textContent = String(count);
    for (const button of picking.bar.querySelectorAll('[data-act="copy"], [data-act="save"]')) button.disabled = picking.busy || !count;
    picking.bar.querySelector('[data-act="cancel"]').disabled = picking.busy;
}

const say = (text) => { if (picking) picking.bar.querySelector('.message-image-pickbar-say').textContent = text; };

function toggle(item) {
    const id = item?.dataset?.messageId;
    if (!picking || !id) return;
    if (picking.picked.has(id)) picking.picked.delete(id);
    else picking.picked.add(id);
    mark(item);
    update();
}

// 消息重画、流式追加、切话题都会动列表：补上勾选框；换了话题就退出多选。
function refresh() {
    if (!picking) return;
    picking.frame = 0;
    if (topicKey() !== picking.topic || !picking.list.isConnected) {
        stopPicking();
        return;
    }
    for (const item of picking.list.querySelectorAll(ITEMS)) {
        addBox(item);
        mark(item);
    }
    update();
}

function onClick(event) {
    const item = event.target.closest?.('.message-item');
    if (!picking || !item || item.parentElement !== picking.list) return;
    event.preventDefault();
    event.stopPropagation();
    if (!picking.busy) toggle(item);
}

function onKey(event) {
    if (!picking || previewActive || event.key !== 'Escape') return;
    event.preventDefault(); // 不然 Esc 还会打开 ESC 菜单
    event.stopPropagation();
    if (!picking.busy) stopPicking();
}

async function runPicked(how) {
    const items = pickedItems();
    if (!picking || picking.busy || !items.length) return;
    picking.busy = true;
    say('正在生成图片');
    update();
    try {
        const result = await exportItems(items, how);
        if (result.canceled) {
            say('');
            return;
        }
        stopPicking();
        toast(result.action === 'save' ? `已保存：${result.filePath}` : `已复制 ${items.length} 条消息的图片`, 'success');
    } catch (error) {
        say(error.message);
    } finally {
        if (picking) {
            picking.busy = false;
            update();
        }
    }
}

function buildBar() {
    const bar = document.createElement('div');
    bar.className = 'message-image-pickbar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '多选消息');
    bar.innerHTML = '<span class="message-image-pickbar-count">已选 <b>0</b> 条</span><span class="message-image-pickbar-say" aria-live="polite"></span>'
        + '<button type="button" class="message-image-btn ghost small" data-act="cancel">取消</button>'
        + '<button type="button" class="message-image-btn ghost small" data-act="save">保存为图片</button>'
        + '<button type="button" class="message-image-btn primary small" data-act="copy">复制为图片</button>';
    bar.addEventListener('click', (event) => {
        const act = event.target.closest('[data-act]')?.dataset.act;
        if (act === 'cancel') stopPicking();
        else if (act) void runPicked(act);
    });
    return bar;
}

function startPicking(first) {
    if (picking) {
        if (first) toggle(first);
        return;
    }
    const list = document.getElementById('chatMessages');
    const card = document.querySelector('.chat-input-area .chat-input-card');
    if (!list || !card) return;
    picking = { list, card, bar: buildBar(), picked: new Set(), busy: false, topic: topicKey(), observer: null, frame: 0 };
    list.classList.add('message-image-picking');
    card.classList.add('message-image-picking');
    card.append(picking.bar);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
    // 定时器而不是 requestAnimationFrame：窗口藏着时（托盘、最小化）动画帧不来，切话题也要能退出。
    picking.observer = new MutationObserver(() => {
        if (picking && !picking.frame) picking.frame = setTimeout(refresh, 50);
    });
    picking.observer.observe(list, { childList: true, subtree: true });
    if (first?.dataset?.messageId) picking.picked.add(first.dataset.messageId);
    refresh();
}

function stopPicking() {
    if (!picking) return;
    const { list, card, bar, observer, frame } = picking;
    picking = null;
    observer.disconnect();
    if (frame) clearTimeout(frame);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKey, true);
    list.classList.remove('message-image-picking');
    list.querySelectorAll('.message-image-pick-box').forEach((box) => box.remove());
    list.querySelectorAll('[data-message-image-picked]').forEach((item) => delete item.dataset.messageImagePicked);
    card.classList.remove('message-image-picking');
    bar.remove();
}

// ---- 入口 ----

function registerCommands() {
    const commands = window.VCPContributions?.commands;
    if (!commands) {
        window.addEventListener('vcp-contributions-ready', registerCommands, { once: true });
        return;
    }
    if (commands.get('message-menu.message-image-copy-image')) return;
    const owner = { ownerId: 'MessageImage' };
    commands.register({ id: 'message-menu.message-image-copy-image', label: '复制为图片', icon: 'fas fa-image', handler: ({ messageItem } = {}) => copyOne(messageItem) }, owner);
    commands.register({ id: 'message-menu.message-image-pick', label: '多选', icon: 'fas fa-check-double', handler: ({ messageItem } = {}) => startPicking(messageItem) }, owner);
}

export function install(context = {}) {
    chatAPI = context.chatAPI || window.chatAPI || null;
    messageRenderer = context.messageRenderer || null;
    refs = context.refs || null;
    if (![...document.querySelectorAll('link[rel="stylesheet"]')].some((link) => link.href === STYLESHEET)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = STYLESHEET;
        document.head.append(link);
    }
    registerCommands();
}

// 测试用
export const _test = { exportCards, setSliceLimit: (value) => { sliceLimit = value || SLICE; }, startPicking, stopPicking, exportItems, renderPreview, holdItems, contentKinds, createSnapshot, pickedItems: () => (picking ? pickedItems() : []), isPicking: () => Boolean(picking) };
