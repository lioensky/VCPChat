import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { marked } = require('marked');
const fileManager = require('../modules/fileManager.js');
const referenceIndex = require('../modules/services/attachmentReferenceIndex.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { AttachmentEditSessionManager } = require('../modules/services/attachmentEditSessionManager.js');
const { EscapeDispatcher } = require('../modules/ui-system/next-shell/escape-dispatcher.js');

const {
    mountAttachmentSortable,
    ensureAttachmentClientEditUid,
    getAttachmentIdentityKey,
    reorderArrayByMove,
    reconcileAttachmentsOrder,
    seedAndReconcileMessageAttachments,
} = await import('../modules/renderer/attachmentSortable.js');
const { createMainChatAttachmentOwner } = await import('../modules/renderer/mainChatAttachmentOwner.js');
const { createMainChatDraftOwner } = await import('../modules/renderer/mainChatDraftOwner.js');
const { createSideChatAttachments } = await import('../modules/renderer/side-chat/attachments.js');
const { createSideChatMessageEditor } = await import('../modules/renderer/side-chat/message-edit.js');
const { createSideChatMessageActions } = await import('../modules/renderer/side-chat/message-actions.js');
const { buildDefaultMessageContent, buildDraftAttachmentParts } = await import('../modules/chat/chatContextPipeline.js');

function createRef(initialValue) {
    let value = initialValue;
    return {
        get: () => value,
        set: (next) => { value = next; },
    };
}

async function createTempEnv() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-att-reorder-'));
    const userDataDir = path.join(root, 'UserData');
    const agentsDir = path.join(root, 'Agents');
    await fs.mkdir(userDataDir, { recursive: true });
    await fs.mkdir(agentsDir, { recursive: true });
    await fileManager.initializeFileManager(userDataDir, agentsDir);
    return {
        root,
        userDataDir,
        agentsDir,
        async cleanup() {
            referenceIndex.closeAllIndexStores();
            await fs.rm(root, { recursive: true, force: true });
        },
    };
}

async function loadSortableForWindow(win) {
    const sortableCode = await fs.readFile(
        new URL('../vendor/Sortable.min.js', import.meta.url),
        'utf8'
    );
    win.eval(sortableCode);
    return win.Sortable;
}

async function loadUiHelpersInWindow(win) {
    const uiHelpersCode = await fs.readFile(
        new URL('../modules/ui-helpers.js', import.meta.url),
        'utf8'
    );
    win.eval(uiHelpersCode);
    return win.uiHelperFunctions;
}

function installHorizontalRects(container, selector, { width = 100, height = 40, gap = 10 } = {}) {
    const updateLayout = () => {
        const items = [...container.children].filter(el => el.matches?.(selector));
        items.forEach((el, idx) => {
            const left = idx * (width + gap);
            el.getBoundingClientRect = () => ({
                x: left,
                y: 0,
                left,
                top: 0,
                right: left + width,
                bottom: height,
                width,
                height,
                toJSON() { return this; },
            });
        });
        container.getBoundingClientRect = () => ({
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: Math.max(width, items.length * (width + gap)),
            bottom: height,
            width: Math.max(width, items.length * (width + gap)),
            height,
            toJSON() { return this; },
        });
    };
    updateLayout();
    container.ownerDocument.elementFromPoint = (x, y) => {
        updateLayout();
        const items = [...container.children].filter(el => el.matches?.(selector));
        for (const el of items) {
            const r = el.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
                return el;
            }
        }
        return container;
    };
    return updateLayout;
}

test('seedAndReconcileMessageAttachments: 兼容无 UID 历史数据、保留并发 CoW 新哈希、处理特殊字符与冻结对象', () => {
    const specialName = '透明\u200B零宽\uFEFF & [括号] "双引" \'单引\'.py';
    const frozenItem = Object.freeze({
        name: specialName,
        type: 'text/x-python',
        src: 'file:///D:/special.py',
    });
    const frozenUid = ensureAttachmentClientEditUid(frozenItem);
    assert.ok(frozenUid);
    assert.equal(getAttachmentIdentityKey(frozenItem), frozenUid);

    // 模拟前端渲染期为旧历史附件惰性补齐 UID，而磁盘侧同时完成了 A_v1 -> A_v2 CoW 写回并新增了末尾附件 D
    const memBefore = [
        { name: 'a.md', hash: 'aaaa', _clientEditUid: 'uid_a' },
        { name: 'b.md', hash: 'bbbb', _clientEditUid: 'uid_b' },
        { name: specialName, isLiveReference: true, hash: null, sourcePath: 'D:/special.py', _clientEditUid: 'uid_c' },
    ];
    const diskLatest = [
        { name: 'a.md', hash: 'aaaa_v2_new_cow', extractedText: 'FRESH_COW', _clientEditUid: 'uid_a' },
        { name: 'b.md', hash: 'bbbb' }, // 磁盘旧项尚无 UID
        { name: specialName, isLiveReference: true, hash: null, sourcePath: 'D:/special.py' },
        { name: 'concurrent_tail.txt', hash: 'dddd', _clientEditUid: 'uid_d' },
    ];

    const result = seedAndReconcileMessageAttachments(diskLatest, memBefore, {
        orderedUids: ['uid_c', 'uid_a', 'uid_b'],
        fromIndex: 2,
        toIndex: 0,
    });

    assert.equal(result.changed, true);
    assert.deepEqual(
        result.attachments.map(a => a.name),
        [specialName, 'a.md', 'b.md', 'concurrent_tail.txt']
    );
    // 绝不用旧内存快照覆盖并发写回的新哈希与新文本
    assert.equal(result.attachments[1].hash, 'aaaa_v2_new_cow');
    assert.equal(result.attachments[1].extractedText, 'FRESH_COW');
    assert.equal(result.attachments[2]._clientEditUid, 'uid_b');
    assert.equal(result.attachments[0]._clientEditUid, 'uid_c');

    assert.deepEqual(reorderArrayByMove(['x', 'y', 'z'], 0, 2), ['y', 'z', 'x']);
    assert.deepEqual(reconcileAttachmentsOrder([{ _clientEditUid: 'u1' }], ['u1']), [{ _clientEditUid: 'u1' }]);
});

test('Real SortableJS 1.15.6 + EscapeDispatcher: 真实指针拖拽、合成 click 吞没、Esc 无损取消、快闪拖拽防划词钩子死锁', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body><div id="bar">' +
        '<div class="pill" tabindex="0" data-client-edit-uid="u1"><img src="file:///1.png"><button class="rm">×</button></div>' +
        '<div class="pill" tabindex="0" data-client-edit-uid="u2"><a href="file:///2.py">2.py</a><button class="rm">×</button></div>' +
        '<div class="pill" tabindex="0" data-client-edit-uid="u3"><span>3.pdf</span><button class="rm">×</button></div>' +
        '</div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const { window } = dom;
    const { document } = window;
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = window;
    globalThis.document = document;
    try {
    const Sortable = await loadSortableForWindow(window);

    const escapeDispatcher = new EscapeDispatcher({ document });
    escapeDispatcher.mount();
    window.VCPNextShell = { escapeDispatcher };

    let resolveStatusIpc = null;
    const toggleCalls = [];
    const electronAPI = {
        getSelectionListenerStatus: () => new Promise((resolve) => {
            resolveStatusIpc = resolve;
        }),
        toggleSelectionListener: (state) => {
            toggleCalls.push(state);
        },
    };

    const bar = document.getElementById('bar');
    installHorizontalRects(bar, '.pill', { width: 100, height: 36, gap: 10 });

    const reorders = [];
    let pillClicks = 0;
    bar.addEventListener('click', (e) => {
        if (e.target.closest('.pill') && !e.target.closest('.rm')) {
            pillClicks += 1;
        }
    });

    const handle = mountAttachmentSortable({
        container: bar,
        itemSelector: '.pill',
        ignoreSelector: '.rm',
        electronAPI,
        SortableClass: Sortable,
        fallbackTolerance: 6,
        animationMs: 0,
        onReorder: (payload) => {
            reorders.push(payload);
            return { success: true };
        },
    });

    // 1. 内部 <img> 与 <a> 原生 draggable 已强制关闭，杜绝浏览器位图/URL 拖出
    assert.equal(bar.querySelector('img').draggable, false);
    assert.equal(bar.querySelector('a').draggable, false);

    // 2. 微小抖动 (< 6px) 不触发拖拽，放行正常 click 打开查看器
    const firstPill = bar.children[0];
    firstPill.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 15 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 23, clientY: 16 }));
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 23, clientY: 16 }));
    firstPill.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(reorders.length, 0);
    assert.equal(pillClicks, 1);

    // 3. 过滤选择器 (.rm 移除按钮) 按下并移动绝不起拖
    const rmBtn = firstPill.querySelector('.rm');
    rmBtn.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 90, clientY: 10 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 240, clientY: 10 }));
    await new Promise(r => window.setTimeout(r, 5));
    assert.equal(handle.isDragging(), false);
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 240, clientY: 10 }));
    assert.equal(reorders.length, 0);

    // 4. 真实拖拽 (>= 6px) 从槽位 0 拖至槽位 2，且测试「快闪拖拽先松手、IPC 后返回」绝不残留关闭划词钩子
    firstPill.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 15 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 40, clientY: 15 }));
    await new Promise(r => window.setTimeout(r, 5));
    assert.equal(handle.isDragging(), true);
    // 模拟拖过第 3 张卡片
    bar.appendChild(firstPill); // JSDOM 无真实布局引擎，结合 Sortable fallback 移动与目标落点
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 260, clientY: 15 }));
    assert.equal(handle.isDragging(), false);

    // 松手瞬间浏览器在被拖元素上合成的 click 必须被 100% 吞没！
    firstPill.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(pillClicks, 1, '拖拽松手后的合成 click 必须被捕获期拦截');

    // 此时迟到的 getSelectionListenerStatus IPC 返回 true：因为拖拽已结束，绝不能反手关掉用户的划词监听！
    resolveStatusIpc?.(true);
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(toggleCalls, [], '快闪拖拽结束后迟到的 IPC 绝不能误关划词监听');

    assert.equal(reorders.length, 1);
    assert.deepEqual(reorders[0].orderedUids, ['u2', 'u3', 'u1']);
    assert.deepEqual(
        [...bar.children].map(el => el.dataset.attachmentIndex),
        ['0', '1', '2']
    );

    // 紧接着下一次正常按下并点击（无需等 140ms 超时），必须立即放行点击！
    firstPill.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    firstPill.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(pillClicks, 2);

    // 5. 拖拽途中按 Escape：通过 EscapeDispatcher 立即复位原 DOM 顺序，且零 onReorder 调用
    let slowStatusResolve;
    electronAPI.getSelectionListenerStatus = () => new Promise(r => { slowStatusResolve = r; });
    const currentFirst = bar.children[0]; // u2
    currentFirst.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 15 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 50, clientY: 15 }));
    await new Promise(r => window.setTimeout(r, 5));
    slowStatusResolve(true);
    await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(toggleCalls, [false], '拖拽进行中正常暂停划词监听');

    // 模拟拖拽途中节点已被换到末尾
    bar.appendChild(currentFirst);
    assert.deepEqual([...bar.children].map(el => el.dataset.clientEditUid), ['u3', 'u1', 'u2']);

    // 按下 Escape 取消！
    const escEvt = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(escEvt);

    assert.equal(handle.isDragging(), false);
    assert.deepEqual(
        [...bar.children].map(el => el.dataset.clientEditUid),
        ['u2', 'u3', 'u1'],
        'Esc 取消必须立即恢复拖拽前 DOM 顺序'
    );
    assert.deepEqual(
        [...bar.children].map(el => el.dataset.attachmentIndex),
        ['0', '1', '2']
    );
    assert.equal(reorders.length, 1, 'Esc 取消绝不能触发持久化回调');
    assert.deepEqual(toggleCalls, [false, true], 'Esc 取消必须立即恢复划词监听');
    const residue = '.vcp-att-sortable-chosen, .vcp-att-sortable-ghost, .vcp-att-sortable-fallback';
    assert.equal(document.querySelectorAll(residue).length, 0, 'Esc 取消后不残留选中和占位样式');
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 260, clientY: 15 }));
    assert.equal(reorders.length, 1, 'Esc 之后迟到的松手不能提交');

    handle.destroy();
    escapeDispatcher.dispose();
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        window.close();
    }
});

test('媒体续播与阴影控件保护: 视频本体禁拖仅左上角握把可拖，insertBefore 自动暂停的音频无缝 play() 续播，失败自动回滚', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body><div id="atts">' +
        '<div class="message-attachment-wrapper" tabindex="0" data-client-edit-uid="aud_1"><audio src="file:///song.mp3"></audio><input type="range" class="vcp-audio-range"></div>' +
        '<div class="message-attachment-wrapper message-attachment-wrapper--video" tabindex="0" data-client-edit-uid="vid_1"><video src="file:///clip.mp4" controls></video><button type="button" class="message-attachment-drag-handle"></button></div>' +
        '</div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const { window } = dom;
    const { document } = window;
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = window;
    globalThis.document = document;
    try {
    const Sortable = await loadSortableForWindow(window);
    const container = document.getElementById('atts');
    installHorizontalRects(container, '.message-attachment-wrapper', { width: 160, height: 90, gap: 8 });

    // 模拟正在播放的音频，并在节点从父容器重插（insertBefore）时复现 Chromium 规范的自动 pause() 行为
    const audio = container.querySelector('audio');
    let audioPaused = false;
    let playResumeCalls = 0;
    Object.defineProperty(audio, 'paused', { get: () => audioPaused, configurable: true });
    Object.defineProperty(audio, 'ended', { get: () => false, configurable: true });
    audio.pause = () => { audioPaused = true; };
    audio.play = () => {
        audioPaused = false;
        playResumeCalls += 1;
        return Promise.resolve();
    };
    const rawInsertBefore = container.insertBefore.bind(container);
    container.insertBefore = (node, ref) => {
        if (node.contains(audio) && !audioPaused) {
            // 复现 HTML5 Media Element removing steps 自动暂停
            audioPaused = true;
        }
        return rawInsertBefore(node, ref);
    };

    let shouldFailPersist = false;
    const committedOrders = [];
    const handle = mountAttachmentSortable({
        container,
        itemSelector: '.message-attachment-wrapper',
        ignoreSelector: '.vcp-audio-range',
        shouldFilter: (_evt, itemEl, rawTarget) => {
            if (itemEl?.classList?.contains('message-attachment-wrapper--video')) {
                return !rawTarget?.closest?.('.message-attachment-drag-handle');
            }
            return false;
        },
        SortableClass: Sortable,
        fallbackTolerance: 6,
        animationMs: 0,
        onReorder: async ({ orderedUids }) => {
            if (shouldFailPersist) return { success: false, error: 'TOPIC_ARCHIVED' };
            committedOrders.push(orderedUids);
            return { success: true };
        },
    });

    // 1. 直接在 <video> 本体上按下拖动（如用户拖视频底部原生进度条）-> 必须被过滤拦截，不起拖！
    const videoEl = container.querySelector('video');
    videoEl.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 80 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 30, clientY: 80 }));
    await new Promise(r => window.setTimeout(r, 5));
    assert.equal(handle.isDragging(), false, '在 <video> 本体拖动进度条绝不能触发卡片调序');
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 80 }));

    // 2. 在音频进度条 .vcp-audio-range 上拖动 -> 必须被过滤拦截！
    const rangeEl = container.querySelector('.vcp-audio-range');
    rangeEl.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 40, clientY: 40 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 120, clientY: 40 }));
    await new Promise(r => window.setTimeout(r, 5));
    assert.equal(handle.isDragging(), false, '在音频滑块上拖动绝不能触发卡片调序');
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 40 }));

    // 3. 点击视频左上角 .message-attachment-drag-handle 拖动 -> 成功起拖，且浮影内 <video> 的 src 已剥离静音
    const videoHandle = container.querySelector('.message-attachment-drag-handle');
    const videoWrapper = container.children[1];
    videoHandle.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 175, clientY: 5 }));
    document.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 150, clientY: 5 }));
    await new Promise(r => window.setTimeout(r, 5));
    assert.equal(handle.isDragging(), true, '通过视频卡左上角握把必须顺滑起拖');
    if (Sortable.ghost) {
        const ghostVideo = Sortable.ghost.querySelector('video');
        assert.equal(ghostVideo?.hasAttribute('src'), false, '浮影克隆节点必须剥离媒体 src 杜绝双音轨');
    }
    container.insertBefore(videoWrapper, container.children[0]);
    document.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 5 }));
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(committedOrders, [['vid_1', 'aud_1']]);

    // 4. 键盘 Alt+ArrowLeft 将正在播放的音频卡从槽位 1 移回槽位 0 -> 触发 insertBefore 自动暂停后必须无缝 play() 续播！
    const audioWrapper = container.children[1];
    audioWrapper.focus();
    audioWrapper.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        bubbles: true,
        cancelable: true,
    }));
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(committedOrders.at(-1), ['aud_1', 'vid_1']);
    assert.equal(audioPaused, false, '音频在 DOM 挪移后必须保持播放态');
    assert.ok(playResumeCalls >= 1, '被浏览器 insertBefore 自动暂停的媒体必须自动调用 play() 续播');

    // 5. 持久化失败（如只读归档）时自动回滚 DOM 顺序与 dataset.attachmentIndex
    shouldFailPersist = true;
    audioWrapper.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'ArrowRight',
        altKey: true,
        bubbles: true,
        cancelable: true,
    }));
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(
        [...container.children].map(el => el.dataset.clientEditUid),
        ['aud_1', 'vid_1'],
        '持久化失败后 DOM 顺序必须自动回滚'
    );
    assert.deepEqual(
        [...container.children].map(el => el.dataset.attachmentIndex),
        ['0', '1']
    );

    handle.destroy();
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        window.close();
    }
});

test('三端暂存胶囊区 (Main/Group Composer + DraftOwner + Side-Chat): 原地调序后动态下标点击/删除零错位且草稿顺序持久化', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><body>' +
        '<textarea id="mainInput"></textarea><div id="mainPreview"></div>' +
        '<textarea id="sideInput"></textarea><div id="sidePreview"></div><button id="sideAttach"></button><button id="sideEmo"></button>' +
        '</body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        await loadSortableForWindow(dom.window);
        const uiHelper = await loadUiHelpersInWindow(dom.window);
        const mainPreview = dom.window.document.getElementById('mainPreview');
        const mainInput = dom.window.document.getElementById('mainInput');

        const openedCalls = [];
        let draftOwner = null;
        const selectedItemRef = createRef({ id: 'agent_alpha', type: 'agent' });
        const topicIdRef = createRef('topic_1');

        const attachmentOwner = createMainChatAttachmentOwner({
            renderPreview: (files, removeAt, previewOptions) => {
                if (!previewOptions?.skipDomRebuild) {
                    uiHelper.updateAttachmentPreview(files, mainPreview, removeAt, {
                        getFiles: attachmentOwner.get,
                        onOpenAttachment: (af, idx) => openedCalls.push({ name: af.originalName, idx }),
                        mountSortable: (area) => mountAttachmentSortable({
                            container: area,
                            itemSelector: '.attachment-preview-item',
                            ignoreSelector: '.file-preview-remove-btn',
                            SortableClass: dom.window.Sortable,
                            onReorder: ({ fromIndex, toIndex, orderedUids }) => attachmentOwner.reorder(
                                fromIndex,
                                toIndex,
                                { orderedUids, skipDomRebuild: true }
                            ),
                        }),
                    });
                }
                draftOwner?.onAttachmentsChanged?.();
            },
        });

        let syncedPayloads = [];
        draftOwner = createMainChatDraftOwner({
            inputElement: mainInput,
            attachmentOwner,
            selectedItemRef,
            topicIdRef,
            syncDebounceMs: 5,
            windowRef: dom.window,
            chatAPI: {
                takeComposerDrafts: async () => ({ drafts: {} }),
                syncComposerDrafts: (diff) => { syncedPayloads.push(diff); },
            },
        });
        await draftOwner.hydrate();

        attachmentOwner.ref.set([
            {
                originalName: 'first.png',
                localPath: 'file:///D:/first.png',
                file: { name: 'first.png', type: 'image/png', size: 120 },
                _fileManagerData: { internalPath: 'file:///D:/first.png', type: 'image/png', hash: '1'.repeat(64) },
            },
            {
                originalName: 'scan.pdf',
                localPath: 'file:///D:/scan.pdf',
                file: { name: 'scan.pdf', type: 'application/pdf', size: 500 },
                pdfMeta: { isScanned: true, totalPages: 2 },
                imageFrames: ['PDF_P1', 'PDF_P2'],
                _fileManagerData: {
                    internalPath: 'file:///D:/scan.pdf',
                    type: 'application/pdf',
                    pdfMeta: { isScanned: true, totalPages: 2 },
                    imageFrames: ['PDF_P1', 'PDF_P2'],
                },
            },
            {
                originalName: 'live.rs',
                localPath: 'file:///D:/ws/live.rs',
                isLiveReference: true,
                file: { name: 'live.rs', type: 'text/plain', size: 80 },
                _fileManagerData: {
                    name: 'live.rs',
                    internalPath: 'file:///D:/ws/live.rs',
                    sourcePath: 'D:/ws/live.rs',
                    isLiveReference: true,
                    extractedText: 'fn main() {}',
                },
            },
        ]);
        attachmentOwner.syncPreview();

        const initialDomNodes = [...mainPreview.children];
        assert.equal(initialDomNodes.length, 3);

        // 使用 Alt+ArrowLeft 将第 2 号槽位 (live.rs) 连续移到最前面：[live.rs, first.png, scan.pdf]
        initialDomNodes[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
        initialDomNodes[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));

        // 验证 skipDomRebuild: true 原地保活 DOM 节点（零重建闪烁！）
        assert.equal(mainPreview.children[0], initialDomNodes[2], '原地调序不得销毁重建胶囊节点');
        assert.deepEqual(
            attachmentOwner.get().map(f => f.originalName),
            ['live.rs', 'first.png', 'scan.pdf']
        );

        // 关键考验：原地调序未重建 DOM 的情况下，点击现在位于第 0 位的 live.rs 与第 1 位的 first.png，闭包绝不能读到旧下标！
        mainPreview.children[0].click();
        mainPreview.children[1].click();
        assert.deepEqual(openedCalls, [
            { name: 'live.rs', idx: 0 },
            { name: 'first.png', idx: 1 },
        ]);

        // 验证草稿快照与草稿优化器多模态组装顺序已实时联动
        const snapshot = draftOwner.flushSnapshot();
        assert.deepEqual(
            snapshot['agent:agent_alpha:topic_1'].attachments.map(a => a.originalName),
            ['live.rs', 'first.png', 'scan.pdf']
        );

        const draftParts = await buildDraftAttachmentParts(
            attachmentOwner.get(),
            {
                readLiveReference: async () => ({ success: true, status: 'live', text: 'fn live_latest() {}' }),
                getFileAsBase64: async () => ({ success: true, base64Frames: ['FIRST_IMG_B64'] }),
            },
            new AbortController().signal
        );
        // 顺序必须是: live.rs(text) -> first.png(text + 1 image_url) -> scan.pdf(text + 2 image_url)
        assert.equal(draftParts.length, 1 + 2 + 3);
        assert.match(draftParts[0].text, /live\.rs/);
        assert.match(draftParts[1].text, /first\.png/);
        assert.equal(draftParts[2].image_url.url, 'data:image/jpeg;base64,FIRST_IMG_B64');
        assert.match(draftParts[3].text, /scan\.pdf/);
        assert.equal(draftParts[4].image_url.url, 'data:image/jpeg;base64,PDF_P1');
        assert.equal(draftParts[5].image_url.url, 'data:image/jpeg;base64,PDF_P2');

        // 点击现在位于第 1 位的 first.png 的移除按钮 × -> 必须精确删掉 first.png，保留 [live.rs, scan.pdf]
        mainPreview.children[1].querySelector('.file-preview-remove-btn').click();
        assert.deepEqual(
            attachmentOwner.get().map(f => f.originalName),
            ['live.rs', 'scan.pdf']
        );

        // 验证副屏 Side-Chat 暂存区同样支持拖拽/键盘原地调序
        const sidePreview = dom.window.document.getElementById('sidePreview');
        const sideAttachments = createSideChatAttachments({
            chatCapabilities: { electronAPI: {}, uiHelper },
            descriptor: { child: { itemId: 'agent_alpha', topicId: 'sidechat_1_abcd' } },
            attachBtn: dom.window.document.getElementById('sideAttach'),
            emoticonBtn: dom.window.document.getElementById('sideEmo'),
            previewArea: sidePreview,
            textarea: dom.window.document.getElementById('sideInput'),
            dropTarget: dom.window.document.body,
            getWindow: () => dom.window,
        });
        sideAttachments.acceptStored([
            { name: 's1.txt', internalPath: 'file:///s1.txt', type: 'text/plain', size: 10 },
            { name: 's2.txt', internalPath: 'file:///s2.txt', type: 'text/plain', size: 20 },
        ]);
        sidePreview.children[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
        assert.deepEqual(sideAttachments.getFiles().map(f => f.originalName), ['s2.txt', 's1.txt']);

        sideAttachments.dispose();
        draftOwner.dispose();
        attachmentOwner.dispose();
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        dom.window.close();
    }
});

test('已发 User 消息块全链路闭环: 异构附件原地调序、同楼双胞胎 + 外部编辑中途调序写回、动态小眼睛删隐、逆向引用 #N 与上下文多模态顺序', async () => {
    const env = await createTempEnv();
    const dom = new JSDOM(
        '<!doctype html><html><body><div class="chat-messages-container"><div id="chat"></div></div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        getComputedStyle: globalThis.getComputedStyle,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.getComputedStyle = dom.window.getComputedStyle;

    let editSessionManager = null;
    let mutationQueue = null;
    let renderer = null;
    let streamProjection = null;
    let chatRoot = null;
    try {
        await loadSortableForWindow(dom.window);
        const [
            { createStreamProjection },
            { createStreamTransientHistory },
            { createMessageRenderer },
            { chatManager },
            { collectCapturePayload },
        ] = await Promise.all([
            import('../modules/renderer/streamManager.js'),
            import('../modules/chat/streamTransientHistory.js'),
            import('../modules/messageRenderer.js'),
            import('../modules/chatManager.js'),
            import('../modules/messageImage/renderer/layout.js'),
        ]);

        const agentId = 'agent_surgeon';
        const topicId = 'topic_main';
        await fs.mkdir(path.join(env.agentsDir, agentId), { recursive: true });
        await fs.writeFile(
            path.join(env.agentsDir, agentId, 'config.json'),
            JSON.stringify({ id: agentId, name: 'Surgeon', topics: [{ id: topicId, name: '主话题' }] }, null, 2)
        );

        // 存入真实附件到 CAS：一份将被同楼挂载两次作为「双胞胎」快照 (无预设 _clientEditUid 的旧版磁盘形态)
        const twinStored = await fileManager.storeFile(Buffer.from('TWIN_ORIGINAL_V1'), 'twin.md', agentId, topicId, 'text/markdown');
        const imgStored = await fileManager.storeFile(Buffer.from('PNG_BYTES'), 'diagram.png', agentId, topicId, 'image/png');

        mutationQueue = new HistoryMutationQueue({
            userDataDir: env.userDataDir,
            onHistoryWritten: (payload) => {
                referenceIndex.onHistoryWritten?.(payload);
            },
        });

        // 构造初始 history.json：故意不带 _clientEditUid，模拟存量历史消息，且同时含双胞胎、图片、隐藏文档、实时代码、视频
        const msgId = 'msg_user_hetero_1';
        const initialHistory = [
            {
                id: msgId,
                role: 'user',
                name: 'User',
                content: '请依次对比附件内容',
                timestamp: Date.now() - 500,
                attachments: [
                    {
                        id: twinStored.id,
                        name: 'twin.md',
                        type: 'text/markdown',
                        src: twinStored.internalPath,
                        internalPath: twinStored.internalPath,
                        hash: twinStored.hash,
                        extractedText: twinStored.extractedText,
                        _fileManagerData: { ...twinStored },
                    },
                    {
                        id: imgStored.id,
                        name: 'diagram.png',
                        type: 'image/png',
                        src: imgStored.internalPath,
                        internalPath: imgStored.internalPath,
                        hash: imgStored.hash,
                        _fileManagerData: { ...imgStored },
                    },
                    {
                        name: 'hidden_secret.txt',
                        type: 'text/plain',
                        src: 'file:///D:/hidden_secret.txt',
                        hiddenInContext: true,
                        extractedText: 'DO_NOT_LEAK',
                        _fileManagerData: { name: 'hidden_secret.txt', extractedText: 'DO_NOT_LEAK' },
                    },
                    {
                        name: 'live_kernel.rs',
                        type: 'text/plain',
                        src: 'file:///D:/ws/live_kernel.rs',
                        isLiveReference: true,
                        sourcePath: 'D:/ws/live_kernel.rs',
                        hash: null,
                        extractedText: 'pub fn kernel() {}',
                        _fileManagerData: {
                            name: 'live_kernel.rs',
                            internalPath: 'file:///D:/ws/live_kernel.rs',
                            sourcePath: 'D:/ws/live_kernel.rs',
                            isLiveReference: true,
                            extractedText: 'pub fn kernel() {}',
                        },
                    },
                    {
                        name: 'demo.mp4',
                        type: 'video/mp4',
                        src: 'file:///D:/demo.mp4',
                        _fileManagerData: { name: 'demo.mp4', internalPath: 'file:///D:/demo.mp4', type: 'video/mp4' },
                    },
                    {
                        id: twinStored.id,
                        name: 'twin.md',
                        type: 'text/markdown',
                        src: twinStored.internalPath,
                        internalPath: twinStored.internalPath,
                        hash: twinStored.hash,
                        extractedText: twinStored.extractedText,
                        _fileManagerData: { ...twinStored },
                    },
                ],
            },
        ];

        await mutationQueue.replace({ itemId: agentId, itemType: 'agent', topicId }, initialHistory);

        const historyRef = createRef(structuredClone(initialHistory));
        const selectedRef = createRef({
            id: agentId,
            type: 'agent',
            name: 'Surgeon',
            avatarUrl: 'assets/default_avatar.png',
            config: { agentDataPath: path.join(env.userDataDir, agentId) },
        });
        const topicRef = createRef(topicId);
        const settingsRef = createRef({
            enableSmoothStreaming: false,
            enableAiMessageButtons: false,
            userAvatarUrl: 'assets/default_user_avatar.png',
        });

        const repository = {
            async getHistory(id, _type, tId) {
                return mutationQueue.read({ itemId: id, itemType: 'agent', topicId: tId });
            },
            async saveHistory(id, _type, tId, hist) {
                return mutationQueue.replace({ itemId: id, itemType: 'agent', topicId: tId }, hist);
            },
        };
        const historyMutationAuthority = {
            mutate: (desc, transform, opts) => mutationQueue.mutate(desc, transform, opts),
            replace: (desc, hist, opts) => mutationQueue.replace(desc, hist, opts),
        };

        chatRoot = dom.window.document.getElementById('chat');
        const messageInput = dom.window.document.createElement('textarea');
        const sendMessageBtn = dom.window.document.createElement('button');
        const attachFileBtn = dom.window.document.createElement('button');
        dom.window.document.body.append(messageInput, sendMessageBtn, attachFileBtn);

        const transientStreamHistory = createStreamTransientHistory({
            repository,
            currentHistory: { get: historyRef.get, replace: historyRef.set },
        });
        streamProjection = createStreamProjection();
        renderer = createMessageRenderer({
            streamManager: streamProjection,
            enableRenderWorker: false,
            visibilityOptimizer: {
                initializeVisibilityOptimizer() {},
                observeMessage() {},
                unobserveMessage() {},
                destroyVisibilityOptimizer() {},
                isMessageInHotZone: () => true,
                recheckVisibility() {},
                recheckMessageVisibility() {},
                registerAnimeInstance() {},
                registerThreeContext() {},
                registerCanvasAnimation() {},
                isMessagePaused: () => false,
                createPausableRAF: () => cb => setTimeout(() => cb(Date.now()), 0),
                createPausableTimerAPI: () => ({ setTimeout, clearTimeout, setInterval, clearInterval }),
            },
            enableContextMenu: false,
            enableMiddleClick: false,
            exposeGlobalCommands: false,
            enableOffscreenEviction: true,
        });

        const electronAPI = {
            async getEmoticonLibrary() { return []; },
            onDesktopStatus() { return () => {}; },
            openImageViewer() {},
            showImageContextMenu() {},
            sovitsStop() {},
            async saveAvatarColor() { return { success: true }; },
            async getFileAsBase64(src) {
                if (String(src).includes(imgStored.internalFileName)) {
                    return { success: true, base64Frames: ['IMG_FRAME_B64'] };
                }
                if (String(src).includes('demo.mp4')) {
                    return { success: true, base64Frames: ['VIDEO_FRAME_B64'] };
                }
                return { success: false };
            },
            async readLiveReference() {
                return { success: true, status: 'live', text: 'pub fn kernel_v2() {}' };
            },
        };

        const uiHelper = {
            scrollToBottom() {},
            showToastNotification() {},
            autoResizeTextarea() {},
        };

        const composerOwner = createMainChatAttachmentOwner({});

        chatManager.init({
            refs: {
                currentSelectedItemRef: selectedRef,
                currentTopicIdRef: topicRef,
                currentChatHistoryRef: historyRef,
                attachedFilesRef: composerOwner.ref,
                globalSettingsRef: settingsRef,
            },
            modules: {
                messageRenderer: renderer,
                streamManager: streamProjection,
            },
            elements: {
                chatMessagesDiv: chatRoot,
                messageInput,
                sendMessageBtn,
                attachFileBtn,
            },
            electronAPI,
            uiHelper,
            chatRepository: repository,
            historyMutationAuthority,
            mainRendererFunctions: {
                updateAttachmentPreview: () => {},
            },
        });

        renderer.initializeMessageRenderer({
            chatMessagesDiv: chatRoot,
            electronAPI,
            chatRepository: repository,
            historyMutationAuthority,
            transientStreamHistory,
            markedInstance: marked,
            uiHelper,
            currentChatHistoryRef: historyRef,
            currentSelectedItemRef: selectedRef,
            currentTopicIdRef: topicRef,
            globalSettingsRef: settingsRef,
            summarizeTopicFromMessages: async () => '',
            handleCreateBranch: async () => {},
            messageCommands: {
                removeAttachmentFromMessage: (...args) => chatManager.removeAttachmentFromMessage(...args),
                toggleAttachmentVisibilityInMessage: (...args) => chatManager.toggleAttachmentVisibilityInMessage(...args),
                replaceAttachmentInMessage: (...args) => chatManager.replaceAttachmentInMessage(...args),
                reorderAttachmentsInMessage: (...args) => chatManager.reorderAttachmentsInMessage(...args),
            },
        });

        // 渲染该条含 6 个异构附件的 User 消息
        const bubbleEl = await renderer.renderMessage(historyRef.get()[0], true);
        await new Promise(r => setTimeout(r, 60));
        const attContainer = bubbleEl.querySelector('.message-attachments');
        assert.ok(attContainer);
        assert.equal(attContainer.children.length, 6);
        assert.equal(attContainer.children[0].getAttribute('tabindex'), '0', '多附件卡片自动挂载 tabindex="0" 支持键盘聚焦与 Alt+方向键调序');

        // 验证视频卡自动拥有左上角对称拖拽握把，且长图导出 collectCapturePayload 会干净剥离握把与小眼睛按钮
        assert.ok(attContainer.children[4].querySelector('.message-attachment-drag-handle'));
        const capturePayload = collectCapturePayload(
            [bubbleEl],
            { width: 640, scale: 1, pad: 16, tools: true, thoughts: true, timestamps: true }
        );
        assert.doesNotMatch(capturePayload.items[0].html, /message-attachment-drag-handle/, '长图导出必须剥离拖拽握把');
        assert.doesNotMatch(capturePayload.items[0].html, /message-attachment-eye-btn/, '长图导出必须剥离小眼睛按钮');

        // 提取首次渲染时惰性补齐的双胞胎 UID（区分 Twin #1 与 Twin #2）
        const twin1Wrapper = attContainer.children[0];
        const liveRsWrapper = attContainer.children[3];
        const videoElBefore = attContainer.children[4].querySelector('video');
        const imgElBefore = attContainer.children[1].querySelector('img');
        const twin2Wrapper = attContainer.children[5];
        const twin1Uid = twin1Wrapper.dataset.clientEditUid;
        const twin2Uid = twin2Wrapper.dataset.clientEditUid;
        assert.ok(twin1Uid && twin2Uid && twin1Uid !== twin2Uid, '同楼双胞胎必须拥有互异的稳定 _clientEditUid');

        // --- 核心并发竞态测试：先打开 Twin #1 (槽位 0) 的外部编辑会话，编辑尚未保存期间拖拽调换顺序！ ---
        let workingCopyPath = null;
        editSessionManager = new AttachmentEditSessionManager({
            userDataDir: env.userDataDir,
            appDataDir: env.root,
            agentDir: env.agentsDir,
            editRootDir: path.join(env.root, 'edits'),
            historyMutationQueue: mutationQueue,
            autoSweepStale: false,
            openFileHandler: async (filePath) => {
                workingCopyPath = filePath;
                return { success: true, opener: 'mock-editor' };
            },
        });

        const liveTwin1BeforeMove = historyRef.get()[0].attachments[0];
        const openRes = await editSessionManager.openAttachmentForEdit({
            attachment: liveTwin1BeforeMove,
            mode: 'cow-single',
            target: {
                targetKind: 'message',
                scope: { itemType: 'agent', itemId: agentId, topicId },
                messageId: msgId,
                attachmentIndex: 0,
                clientEditUid: twin1Uid,
                attachmentId: twinStored.id,
                src: twinStored.internalPath,
            },
        });
        assert.equal(openRes.success, true);
        assert.ok(workingCopyPath);

        // 现在在 UI 上连续将 Twin #1 (原槽位 0) 向右移动到槽位 4（越过 diagram.png, hidden_secret.txt, live_kernel.rs, demo.mp4）
        // 同时将 live_kernel.rs 移到首位 -> 模拟多步原地调序！
        for (let step = 0; step < 4; step++) {
            twin1Wrapper.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
                key: 'ArrowRight',
                altKey: true,
                bubbles: true,
                cancelable: true,
            }));
            await new Promise(r => setTimeout(r, 15));
        }
        // 此刻顺序应为: [diagram.png(0), hidden_secret.txt(1), live_kernel.rs(2), demo.mp4(3), Twin_1(4), Twin_2(5)]
        // 再把 live_kernel.rs(2) 移到首位 0: [live_kernel.rs(0), diagram.png(1), hidden_secret.txt(2), demo.mp4(3), Twin_1(4), Twin_2(5)]
        for (let step = 0; step < 2; step++) {
            liveRsWrapper.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
                key: 'ArrowLeft',
                altKey: true,
                bubbles: true,
                cancelable: true,
            }));
            await new Promise(r => setTimeout(r, 15));
        }

        // 1. 验证原地无损 DOM 保活：<img> 与 <video> 节点零重建！
        assert.equal(attContainer.querySelector('video').isSameNode(videoElBefore), true, '<video> 元素在多次调序后必须原地保活');
        assert.equal(attContainer.querySelector('img').isSameNode(imgElBefore), true, '<img> 元素在多次调序后必须原地保活');

        // 2. 验证磁盘 history.json 顺序、正文纯净性与逆向引用索引 attachmentIndex 实时刷新
        const diskAfterReorder = await mutationQueue.read({ itemId: agentId, itemType: 'agent', topicId });
        assert.equal(diskAfterReorder[0].content, '请依次对比附件内容', '调序严禁污染 message.content');
        assert.deepEqual(
            diskAfterReorder[0].attachments.map(a => a.name),
            ['live_kernel.rs', 'diagram.png', 'hidden_secret.txt', 'demo.mp4', 'twin.md', 'twin.md']
        );
        assert.equal(diskAfterReorder[0].attachments[4]._clientEditUid, twin1Uid);
        assert.equal(diskAfterReorder[0].attachments[5]._clientEditUid, twin2Uid);
        assert.deepEqual(
            bubbleEl._vcpMessageModel.attachments.map(a => a.name),
            ['live_kernel.rs', 'diagram.png', 'hidden_secret.txt', 'demo.mp4', 'twin.md', 'twin.md'],
            '气泡挂载的 _vcpMessageModel 必须与新顺序同步'
        );

        const refLookup = await referenceIndex.queryAttachmentReferences({
            userDataDir: env.userDataDir,
            appDataDir: env.root,
            hash: twinStored.hash,
            preferFilesystemScan: true,
        });
        const twinSlotsInIndex = refLookup.references
            .filter(r => r.messageId === msgId)
            .map(r => r.attachmentIndex)
            .sort((a, b) => a - b);
        assert.deepEqual(twinSlotsInIndex, [4, 5], '逆向引用索引必须实时反映调序后的新槽位 #5 与 #6');

        // 3. 外部编辑器此刻按下 Ctrl+S 写回 Twin #1！必须凭 _clientEditUid 精准命中第 4 号新槽位，绝不误伤第 5 号 Twin #2！
        await fs.writeFile(workingCopyPath, 'TWIN_1_EDITED_AFTER_REORDER');
        await editSessionManager._processSessionChange(editSessionManager.sessions.get(openRes.sessionId));
        await chatManager.syncHistoryFromFile(agentId, 'agent', topicId);
        await new Promise(r => setTimeout(r, 60));

        const diskAfterEdit = await mutationQueue.read({ itemId: agentId, itemType: 'agent', topicId });
        assert.equal(diskAfterEdit[0].attachments[4].extractedText, 'TWIN_1_EDITED_AFTER_REORDER', '外部编辑必须精准落入移动后的 Twin #1 新槽位');
        assert.equal(diskAfterEdit[0].attachments[5].extractedText, 'TWIN_ORIGINAL_V1', '隔壁双胞胎 Twin #2 必须毫发无损');
        assert.notEqual(diskAfterEdit[0].attachments[4].hash, twinStored.hash);
        assert.equal(diskAfterEdit[0].attachments[5].hash, twinStored.hash);

        // 4. 再在当前实时挂载的新气泡 DOM 上执行一次原地调序（将末尾 Twin #2 移到第 4 位，与已改版的 Twin #1 互换 -> skipUiRefresh 不重建 DOM），
        //    紧接着左键点击 Twin #2 小眼睛隐藏它 -> 验证动态下标闭包零错位！
        const liveBubbleAfterSync = chatRoot.querySelector(`.message-item[data-message-id="${msgId}"]`);
        assert.ok(liveBubbleAfterSync && !liveBubbleAfterSync.isSameNode(bubbleEl), '外部编辑改变哈希后 syncHistoryFromFile 应安全替换气泡并回收旧实例');
        const mountedAtts = liveBubbleAfterSync.querySelector('.message-attachments');
        const currentTwin2El = mountedAtts.children[5];
        currentTwin2El.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
            key: 'ArrowLeft',
            altKey: true,
            bubbles: true,
            cancelable: true,
        }));
        await new Promise(r => setTimeout(r, 25));

        // 此刻槽位 4 是 Twin #2 (原版)，槽位 5 是 Twin #1 (改版)。点击槽位 4 的小眼睛将其隐藏：
        const twin2EyeBtn = mountedAtts.children[4].querySelector('.message-attachment-eye-btn');
        twin2EyeBtn.click();
        await new Promise(r => setTimeout(r, 25));

        const diskAfterHide = await mutationQueue.read({ itemId: agentId, itemType: 'agent', topicId });
        assert.equal(diskAfterHide[0].attachments[4].hiddenInContext, true, '原地调序后点击小眼睛必须精准隐藏当前槽位 Twin #2');
        assert.equal(diskAfterHide[0].attachments[5].hiddenInContext, undefined, '隔壁 Twin #1 绝不能被误隐藏');

        // 5. 验证 chatContextPipeline 向大模型组装的文本与多模态序列 100% 遵循最新顺序且跳过两个隐藏附件！
        const llmParts = await buildDefaultMessageContent({
            message: diskAfterHide[0],
            electronAPI,
        });
        const promptText = llmParts[0].text;
        const posLive = promptText.indexOf('pub fn kernel_v2() {}');
        const posImg = promptText.indexOf(imgStored.internalFileName);
        const posVideo = promptText.indexOf('demo.mp4');
        const posTwin1 = promptText.indexOf('TWIN_1_EDITED_AFTER_REORDER');
        assert.ok(posLive > 0 && posImg > posLive && posVideo > posImg && posTwin1 > posVideo, '上下文注入顺序必须严格对齐拖拽后的新顺序');
        assert.doesNotMatch(promptText, /DO_NOT_LEAK/, '原先隐藏的附件调序后依然保持隐藏');
        assert.doesNotMatch(promptText, /TWIN_ORIGINAL_V1/, '刚通过动态下标隐藏的 Twin #2 不得注入上下文');
        assert.equal(llmParts[1].type, 'image_url');
        assert.equal(llmParts[1].image_url.url, 'data:image/jpeg;base64,IMG_FRAME_B64');
        assert.equal(llmParts[2].type, 'image_url');
        assert.equal(llmParts[2].image_url.url, 'data:video/mp4;base64,VIDEO_FRAME_B64');

        // 6. 验证拖拽进行中 (dataset.vcpAttachmentSorting === 'true') 文件监听 syncHistoryFromFile 绝不覆盖活跃气泡
        const currentLiveBubble = chatRoot.querySelector(`.message-item[data-message-id="${msgId}"]`);
        currentLiveBubble.dataset.vcpAttachmentSorting = 'true';
        const liveAttachmentsBeforeStaleSync = historyRef.get()[0].attachments;
        // 人为往磁盘写一个倒序旧快照并触发 syncHistoryFromFile
        const reversedOnDisk = structuredClone(diskAfterHide);
        reversedOnDisk[0].attachments.reverse();
        await mutationQueue.replace({ itemId: agentId, itemType: 'agent', topicId }, reversedOnDisk);
        await chatManager.syncHistoryFromFile(agentId, 'agent', topicId);
        assert.deepEqual(
            historyRef.get()[0].attachments.map(a => a._clientEditUid),
            liveAttachmentsBeforeStaleSync.map(a => a._clientEditUid),
            '拖拽进行中必须保护活跃气泡免受异步文件回声覆盖'
        );
        delete currentLiveBubble.dataset.vcpAttachmentSorting;

        // 7. 验证同楼双胞胎右键小眼睛精确删除：恢复磁盘为含两个同源双胞胎 [TwinA, TwinB]，右键删除第 2 个 (index 1)
        const twoTwinsMsg = {
            id: 'msg_twins_del',
            role: 'user',
            content: '双胞胎删除测试',
            timestamp: Date.now(),
            attachments: [
                { id: twinStored.id, name: 'twin.md', type: 'text/markdown', src: twinStored.internalPath, hash: twinStored.hash, marker: 'FIRST_COPY' },
                { id: twinStored.id, name: 'twin.md', type: 'text/markdown', src: twinStored.internalPath, hash: twinStored.hash, marker: 'SECOND_COPY' },
            ],
        };
        await mutationQueue.replace({ itemId: agentId, itemType: 'agent', topicId }, [twoTwinsMsg]);
        historyRef.set([structuredClone(twoTwinsMsg)]);
        const twinBubble = await renderer.renderMessage(historyRef.get()[0], true);
        await new Promise(r => setTimeout(r, 60));
        const secondEye = twinBubble.querySelectorAll('.message-attachment-eye-btn')[1];
        secondEye.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 25));
        const afterTwinDelete = await mutationQueue.read({ itemId: agentId, itemType: 'agent', topicId });
        assert.equal(afterTwinDelete[0].attachments.length, 1);
        assert.equal(afterTwinDelete[0].attachments[0].marker, 'FIRST_COPY', '右键删除第二个双胞胎绝不能误删第一个副本');
    } finally {
        await streamProjection?.dispose?.();
        if (chatRoot) await renderer?.disposeRootResources?.(chatRoot);
        renderer?.disposeRendererResources?.();
        await editSessionManager?.disposeAllSessions?.();
        Object.assign(globalThis, savedGlobals);
        dom.window.close();
        await env.cleanup();
    }
});

test('3 秒停止撤回草稿联动 & 副屏行内编辑共存: 发出后调序再撤回保持最新顺序，副屏改字保存不冲掉新顺序', async () => {
    const env = await createTempEnv();
    const dom = new JSDOM(
        '<!doctype html><html><body>' +
        '<div class="chat-messages-container"><div id="chat"></div></div>' +
        '<textarea id="msgInput"></textarea><button id="sendBtn"></button><button id="attachBtn"></button>' +
        '<div id="sideRoot"><div class="message-item user" data-message-id="side_m1"><div class="details-and-bubble-wrapper"><div class="md-content">原提问<div class="message-attachments"><button class="message-attachment-drag-handle"></button></div></div></div></div></div>' +
        '</body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Event: globalThis.Event,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Event = dom.window.Event;

    let mutationQueue = null;
    try {
        const { chatManager } = await import('../modules/chatManager.js');
        const agentId = 'agent_retract';
        const topicId = 'topic_retract';
        mutationQueue = new HistoryMutationQueue({ userDataDir: env.userDataDir });

        const historyRef = createRef([]);
        const selectedRef = createRef({ id: agentId, type: 'agent', name: 'RetractAgent', config: { model: 'gemini-2.5-pro' } });
        const topicRef = createRef(topicId);
        const settingsRef = createRef({ userName: 'User', vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions' });
        const composerOwner = createMainChatAttachmentOwner({});

        const f1 = {
            originalName: 'doc1.txt',
            localPath: 'file:///D:/doc1.txt',
            file: { name: 'doc1.txt', type: 'text/plain', size: 10 },
            _fileManagerData: { name: 'doc1.txt', internalPath: 'file:///D:/doc1.txt', type: 'text/plain' },
        };
        const f2 = {
            originalName: 'doc2.txt',
            localPath: 'file:///D:/doc2.txt',
            file: { name: 'doc2.txt', type: 'text/plain', size: 20 },
            _fileManagerData: { name: 'doc2.txt', internalPath: 'file:///D:/doc2.txt', type: 'text/plain' },
        };
        const f3 = {
            originalName: 'doc3.txt',
            localPath: 'file:///D:/doc3.txt',
            file: { name: 'doc3.txt', type: 'text/plain', size: 30 },
            _fileManagerData: { name: 'doc3.txt', internalPath: 'file:///D:/doc3.txt', type: 'text/plain' },
        };
        composerOwner.ref.set([f1, f2, f3]);

        const messageInput = dom.window.document.getElementById('msgInput');
        messageInput.value = '帮我按顺序审阅';

        let submittedUserMsg = null;
        chatManager.init({
            refs: {
                currentSelectedItemRef: selectedRef,
                currentTopicIdRef: topicRef,
                currentChatHistoryRef: historyRef,
                attachedFilesRef: composerOwner.ref,
                globalSettingsRef: settingsRef,
            },
            modules: {
                messageRenderer: {
                    renderMessage: async () => null,
                    removeMessageById() {},
                    updateMessageUI: async () => {},
                },
            },
            elements: {
                chatMessagesDiv: dom.window.document.getElementById('chat'),
                messageInput,
                sendMessageBtn: dom.window.document.getElementById('sendBtn'),
                attachFileBtn: dom.window.document.getElementById('attachBtn'),
            },
            electronAPI: {
                chatCoreCommand: async (name, { message }) => {
                    if (name === 'waiting') return { success: true, waiting: [] }; // 不在历史里的消息会先问核心
                    assert.equal(name, 'submit');
                    submittedUserMsg = structuredClone(message);
                    await mutationQueue.replace({ itemId: agentId, itemType: 'agent', topicId }, [submittedUserMsg]);
                    historyRef.set([structuredClone(submittedUserMsg)]);
                    return { success: true, entryId: 'e1' };
                },
            },
            uiHelper: {
                showToastNotification() {},
                autoResizeTextarea() {},
                openModal() {},
            },
            chatRepository: {
                getHistory: (id, _t, tId) => mutationQueue.read({ itemId: id, itemType: 'agent', topicId: tId }),
                saveHistory: (id, _t, tId, h) => mutationQueue.replace({ itemId: id, itemType: 'agent', topicId: tId }, h),
            },
            historyMutationAuthority: {
                mutate: (d, fn, o) => mutationQueue.mutate(d, fn, o),
                replace: (d, h, o) => mutationQueue.replace(d, h, o),
            },
            mainRendererFunctions: {
                updateAttachmentPreview: () => {},
            },
        });

        await chatManager.handleSendMessage();
        assert.ok(submittedUserMsg);
        assert.equal(composerOwner.get().length, 0, '发送后暂存区已清空');

        // 用户在发出后 1 秒内将已发消息块内的附件从 [doc1, doc2, doc3] 调换为 [doc3, doc1, doc2]
        const uids = submittedUserMsg.attachments.map(a => a._clientEditUid);
        const reorderRes = await chatManager.reorderAttachmentsInMessage(submittedUserMsg.id, {
            fromIndex: 2,
            toIndex: 0,
            orderedUids: [uids[2], uids[0], uids[1]],
        });
        assert.equal(reorderRes.success, true);

        // 紧接着在 3 秒撤回窗口内按「停止」触发 restoreSentDrafts -> 退回输入框的胶囊必须是新顺序 [doc3, doc1, doc2]！
        const restored = chatManager.restoreSentDrafts([historyRef.get()[0]]);
        assert.equal(restored, true);
        assert.deepEqual(
            composerOwner.get().map(f => f.originalName),
            ['doc3.txt', 'doc1.txt', 'doc2.txt'],
            '3 秒停止撤回退回输入框的附件必须保留调换后的最新顺序'
        );

        // 验证副屏行内编辑保存文字时保留最新调序后的 attachments，且纯文本提取剥离 .message-attachment-drag-handle
        let sideHistory = [
            {
                id: 'side_m1',
                role: 'user',
                content: '原提问',
                attachments: [{ name: 'old_first.md' }, { name: 'old_second.md' }],
            },
        ];
        const sideItem = dom.window.document.querySelector('[data-message-id="side_m1"]');
        const sideEditor = createSideChatMessageEditor({
            doc: dom.window.document,
            getHistory: () => sideHistory,
            setHistory: (next) => { sideHistory = next; },
            mutateHistory: async (transform) => { sideHistory = transform(sideHistory); return { success: true }; },
            rerender: () => {},
            isBusy: () => false,
        });
        sideEditor.start(sideItem, sideHistory[0]);
        // 模拟编辑框打开后历史中的附件顺序已更新为 [old_second.md, old_first.md]
        sideHistory = [
            {
                ...sideHistory[0],
                attachments: [{ name: 'old_second.md' }, { name: 'old_first.md' }],
            },
        ];
        const editTextarea = sideItem.querySelector('.message-edit-textarea');
        editTextarea.value = '修改后的提问';
        sideItem.querySelector('[data-side-chat-edit="save"]').click();
        await new Promise(r => setTimeout(r, 15));

        assert.equal(sideHistory[0].content, '修改后的提问');
        assert.deepEqual(
            sideHistory[0].attachments.map(a => a.name),
            ['old_second.md', 'old_first.md'],
            '副屏编辑保存文字不得回退附件最新顺序'
        );

        const sideActions = createSideChatMessageActions({
            store: { isDisposed: false },
            chatCapabilities: {},
            descriptor: {},
            doc: dom.window.document,
            root: dom.window.document.getElementById('sideRoot'),
        });
        const extracted = sideActions.extractTextFromContentDiv(sideItem.querySelector('.md-content'));
        assert.equal(extracted, '原提问');

        sideActions.dispose();
        sideEditor.dispose();
        await chatManager.dispose();
    } finally {
        await mutationQueue?.dispose?.();
        Object.assign(globalThis, savedGlobals);
        dom.window.close();
        await env.cleanup();
    }
});
