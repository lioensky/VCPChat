import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

const modalShell = require('../modules/shared/modal-shell.js');
const closeConfirmModal = require('../modules/shared/close-confirm-modal.js');
const { TopicMessageAdmission } = require('../modules/services/topicMessageAdmission.js');
const { createContextCompactionService } = await import('../modules/chat/contextCompactionService.js');

test('VCPModalShell：acquireOverlay 正常申请/释放、提前关闭迟到 resolve 不泄漏、reject 不阻断与无 topTabManager 兼容', async () => {
    const dom = new JSDOM('<!doctype html><html><body><button id="origin">Origin</button></body></html>', { url: 'https://vcpchat.local/' });
    const { window } = dom;
    const { document } = window;
    const originBtn = document.getElementById('origin');
    originBtn.focus();

    // 1. 正常 acquire / release + 焦点归还
    const events = [];
    window.topTabManager = {
        isMounted: () => true,
        acquireOverlay: async (owner) => { events.push(['acquire', owner]); },
        releaseOverlay: (owner) => { events.push(['release', owner]); },
    };

    const p1 = modalShell.openActionDialog({
        title: '测试弹窗',
        description: '描述文案',
        choices: [{ value: 'ok', title: '确认项', primary: true, dataset: { testChoice: 'ok' } }],
        document,
    });
    // 必须同步挂载，确保测试与渲染零微任务延迟
    const overlay1 = document.querySelector('[data-vcp-modal-shell="true"]');
    assert.ok(overlay1);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(events.length, 1);
    assert.equal(events[0][0], 'acquire');

    overlay1.querySelector('[data-test-choice="ok"]').click();
    assert.equal(await p1, 'ok');
    assert.equal(document.querySelector('[data-vcp-modal-shell="true"]'), null);
    assert.equal(events.length, 2);
    assert.equal(events[1][0], 'release');
    assert.equal(events[1][1], events[0][1]);
    assert.equal(document.activeElement, originBtn);

    // 2. 竞态刺客：acquireOverlay 延迟 resolve，弹窗在此前就被关闭 → resolve 时必须立刻自动补释放
    events.length = 0;
    let resolveDelayedAcquire;
    window.topTabManager = {
        isMounted: () => true,
        acquireOverlay: (owner) => new Promise(resolve => {
            events.push(['acquire-start', owner]);
            resolveDelayedAcquire = resolve;
        }),
        releaseOverlay: (owner) => { events.push(['release', owner]); },
    };
    const p2 = modalShell.openActionDialog({ title: '竞态测试', document });
    await new Promise(r => setTimeout(r, 0));
    assert.equal(events.length, 1);
    document.querySelector('.vcp-modal-shell-cancel').click();
    assert.equal(await p2, null);
    assert.equal(events.length, 2, '关闭时即释放，不等原生隐藏回执');
    resolveDelayedAcquire();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(events.length, 2, '迟到 resolve 不得二次释放');
    assert.equal(events[1][0], 'release');
    assert.equal(events[1][1], events[0][1]);

    // 3. acquireOverlay reject 与缺失 topTabManager（如独立图片查看器窗口）均不阻断弹窗
    window.topTabManager = {
        isMounted: () => true,
        acquireOverlay: async () => { throw new Error('overlay-boom'); },
        releaseOverlay: () => {},
    };
    const p3 = modalShell.openActionDialog({ title: '错误降级测试', document });
    await new Promise(r => setTimeout(r, 0));
    document.querySelector('.vcp-modal-shell-close').click();
    assert.equal(await p3, null);

    delete window.topTabManager;
    const p4 = modalShell.openActionDialog({ title: '独立窗口测试', document });
    assert.ok(document.querySelector('[data-vcp-modal-shell="true"]'));
    document.querySelector('.vcp-modal-shell-cancel').click();
    assert.equal(await p4, null);
});

test('closing the shell releases a real coordinator before hide IPC returns', async () => {
    const { OverlayCoordinator } = require('../modules/ui-system/next-shell/overlay-coordinator.js');
    const dom = new JSDOM('<!doctype html><body></body>');
    const { window } = dom;
    let resolveHide;
    const hide = new Promise(resolve => { resolveHide = resolve; });
    let reconciles = 0;
    const coordinator = new OverlayCoordinator({
        document: window.document,
        hideEmbeddedView: () => hide,
        reconcileEmbeddedView: () => { reconciles++; },
    });
    coordinator.mount();
    window.topTabManager = { acquireOverlay: owner => coordinator.acquire(owner), releaseOverlay: owner => coordinator.release(owner) };
    try {
        const result = modalShell.openActionDialog({ document: window.document });
        await Promise.resolve();
        assert.equal(coordinator.active, true);
        window.document.querySelector('.vcp-modal-shell-cancel').click();
        assert.equal(await result, null);
        assert.equal(coordinator.active, false, 'native lease must not await hide IPC');
        assert.equal(reconciles, 1);
        resolveHide();
        await Promise.resolve();
        assert.equal(coordinator.active, false);
        assert.equal(reconciles, 2, 'late hide result is reconciled by the coordinator');
    } finally {
        resolveHide();
        coordinator.dispose();
        window.close();
    }
});

test('VCPModalShell：window 捕获级 Escape 抢先于已先挂在 document 的 EscapeDispatcher，且 singletonKey 防重入', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://vcpchat.local/' });
    const { window } = dom;
    const { document } = window;

    let underlyingEscapeCalled = 0;
    // 模拟在打开弹窗之前就已绑定在 document 捕获阶段的 EscapeDispatcher
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
            underlyingEscapeCalled += 1;
        }
    }, true);

    const pA = modalShell.openActionDialog({
        title: '单例防重入',
        singletonKey: 'close-guard-test',
        document,
    });
    const pB = modalShell.openActionDialog({
        title: '重复弹窗',
        singletonKey: 'close-guard-test',
        document,
    });
    assert.equal(pA, pB, '相同 singletonKey 并发调用必须复用同一 Promise');
    assert.equal(document.querySelectorAll('[data-vcp-modal-shell="true"]').length, 1);

    // 派发 Escape 事件至 body（经 window capture → document capture → target）
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(await pA, null);
    assert.equal(underlyingEscapeCalled, 0, 'window 捕获阶段必须截断 Escape，不穿透到底层 EscapeDispatcher');
    assert.equal(document.querySelectorAll('[data-vcp-modal-shell="true"]').length, 0);

    // 关闭后应可重新打开
    const pC = modalShell.openActionDialog({
        title: '再次打开',
        singletonKey: 'close-guard-test',
        document,
    });
    assert.notEqual(pC, pA);
    document.querySelector('.vcp-modal-shell-cancel').click();
    assert.equal(await pC, null);
});

test('VCPCloseConfirmModal：支持最小化到托盘、仍要退出、取消返回及无托盘模式裁剪', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://vcpchat.local/' });
    const { document } = dom.window;

    const pTray = closeConfirmModal.promptActiveChatCloseConfirm({ document, allowMinimizeToTray: true });
    assert.ok(document.querySelector('[data-close-choice="minimize-to-tray"]'));
    assert.ok(document.querySelector('[data-close-choice="close"]'));
    document.querySelector('[data-close-choice="minimize-to-tray"]').click();
    assert.equal(await pTray, 'minimize-to-tray');

    const pClose = closeConfirmModal.promptActiveChatCloseConfirm({ document, allowMinimizeToTray: false });
    assert.equal(document.querySelector('[data-close-choice="minimize-to-tray"]'), null);
    document.querySelector('[data-close-choice="close"]').click();
    assert.equal(await pClose, 'close');

    const pCancel = closeConfirmModal.promptActiveChatCloseConfirm({ document });
    document.querySelector('.vcp-close-guard-cancel').click();
    assert.equal(await pCancel, null);
});

test('TopicMessageAdmission.hasActiveWork()：精确区分活跃租约/排队与历史暂停项（recovered/failed/uncertain）', async () => {
    const scopeA = { itemType: 'agent', itemId: 'agent_a', topicId: 'topic_1' };
    const scopeB = { itemType: 'agent', itemId: 'agent_b', topicId: 'topic_2' };
    let stored = { entries: [], standaloneLeases: [], dispatchReceipts: [] };

    const admission = new TopicMessageAdmission({
        validate: async () => true,
        commit: async () => {},
        advance: async () => {},
        store: {
            loadState: async () => structuredClone(stored),
            load: async () => structuredClone(stored.entries),
            save: async (entries, standaloneLeases = [], dispatchReceipts = []) => {
                stored = structuredClone({ entries, standaloneLeases, dispatchReceipts });
            },
        },
        logger: { warn() {}, error() {} },
    });

    assert.equal(admission.hasActiveWork(), false, '未初始化时返回 false');
    await admission.initialize();
    assert.equal(admission.hasActiveWork(), false, '空闲时返回 false');

    // 1. 独立租约（单聊流式/非流式重生成/续写/心流与群聊均持有此租约）
    const acq = await admission.acquire(scopeA, 'lease-1');
    assert.equal(acq.success, true);
    assert.equal(admission.hasActiveWork(), true, '持有租约期间为活跃');
    const rel = await admission.release(scopeA, 'lease-1', { saved: true });
    assert.equal(rel.success, true);
    assert.equal(admission.hasActiveWork(), false, '释放租约后归零');

    // 2. 静态暂停项（recovered / failed / uncertain）及同话题下被阻塞的 queued 绝不能误报活跃
    admission.entries = [
        { entryId: 'e1', scope: scopeA, state: 'recovered', message: { id: 'm1', role: 'user', content: 'old' } },
        { entryId: 'e2', scope: scopeA, state: 'queued', message: { id: 'm2', role: 'user', content: 'blocked' } },
    ];
    assert.equal(admission.hasActiveWork(), false, '暂停态话题的历史条目不误报活跃');

    // 3. 另一正常话题上的 queued 或 advancing 条目应报告活跃
    admission.entries.push({
        entryId: 'e3', scope: scopeB, state: 'queued', message: { id: 'm3', role: 'user', content: 'fresh' },
    });
    assert.equal(admission.hasActiveWork(), true, '正常话题的在途排队消息应报告活跃');

    admission.entries = [
        { entryId: 'e4', scope: scopeB, state: 'advancing', message: { id: 'm4', role: 'user', content: 'go' } },
    ];
    assert.equal(admission.hasActiveWork(), true, '推进中的条目应报告活跃');

    await admission.dispose();
    assert.equal(admission.hasActiveWork(), false, 'dispose 后返回 false');
});

test('contextCompactionService.hasAnyBusy()：跨话题感知后台压缩活跃态', async () => {
    let resolveRequest;
    const service = createContextCompactionService({
        historyMutationAuthority: {
            mutate: async (_scope, transform) => ({ history: transform([]) }),
        },
        request: () => new Promise((resolve) => { resolveRequest = resolve; }),
    });
    assert.equal(service.hasAnyBusy(), false);

    const scopeA = { itemType: 'agent', itemId: 'agent_a', topicId: 'topic_a' };
    const scopeB = { itemType: 'agent', itemId: 'agent_b', topicId: 'topic_b' };
    const compactPromise = service.compact({
        scope: scopeA,
        history: [
            { id: 'u1', role: 'user', content: 'hello' },
            { id: 'a1', role: 'assistant', content: 'world' },
        ],
        settings: {
            enableContextCompaction: true,
            contextCompactionModel: 'test-model',
            vcpServerUrl: 'http://127.0.0.1:1/v1',
        },
    });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(service.isBusy(scopeB), false, '切到其他话题时 isBusy(scopeB) 为 false');
    assert.equal(service.hasAnyBusy(), true, '但 hasAnyBusy() 能跨话题捕获后台压缩');

    service.cancel(scopeA);
    await assert.rejects(() => compactPromise, /取消/);
    resolveRequest?.('unused');
    assert.equal(service.hasAnyBusy(), false, '取消压缩后立即归零');
    service.dispose();
});

test('right-corner close atomically hides, asks, or quits in main; errors never quit', () => {
    const { describeApis } = require('../preloads/core/registry.js');
    const apiDecl = describeApis().find(api => api.name === 'requestMainWindowClose');
    assert.equal(apiDecl.channel, 'request-main-window-close');
    assert.deepEqual(apiDecl.roles, ['chat']);

    const ipc = new EventEmitter();
    const handlers = new Map();
    ipc.handle = (channel, fn) => handlers.set(channel, fn);
    let hideCount = 0;
    let quitCount = 0;
    const createWindow = () => ({ webContents: { mainFrame: {} }, isDestroyed: () => false, hide: () => { hideCount++; } });
    const mainWindow = createWindow();
    let currentWindow = mainWindow;
    const app = { getAppPath: () => ROOT, quit: () => { quitCount++; } };
    const desktopWindow = { isDestroyed: () => !desktopAlive };
    let desktopAlive = true;
    let activeWork = true;
    let throwOnProbe = false;

    const modulePath = require.resolve('../modules/ipc/windowHandlers.js');
    delete require.cache[modulePath];
    const originalLoad = Module._load;
    try {
        Module._load = function (request, parent, isMain) {
            if (request === 'electron') return {
                ipcMain: ipc, app, BrowserWindow: { getAllWindows: () => [currentWindow] }, clipboard: {}, screen: {},
            };
            if (request === '../services/windowPinService') return { setupGlobalWindowPinObserver() {} };
            if (request === './desktopHandlers') return { getDesktopWindow: () => desktopWindow };
            return originalLoad.call(this, request, parent, isMain);
        };
        require('../modules/ipc/windowHandlers.js').initialize(mainWindow, [], {
            getMainWindow: () => currentWindow,
            hasActiveMainChatWork: () => {
                if (throwOnProbe) throw new Error('probe-failed');
                return activeWork;
            },
        });
        const handle = handlers.get('request-main-window-close');
        const eventFor = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
        const event = eventFor(mainWindow);
        assert.equal(handle({ ...event, senderFrame: {} }, 'confirmed'), 'denied');
        assert.equal(handle(eventFor(createWindow()), 'confirmed'), 'denied');
        assert.equal(handle(event, 'bogus'), 'denied');
        assert.equal(handle(event, 'idle'), 'hidden');
        desktopAlive = false;
        assert.equal(hideCount, 1);
        assert.equal(quitCount, 0, 'desktop disappearing after a hide cannot upgrade the action to quit');
        assert.equal(handle(event, 'idle'), 'confirm', 'main-process activity is checked at execution');
        activeWork = false;
        assert.equal(handle(event, 'busy'), 'confirm', 'renderer-only activity also needs confirmation');
        throwOnProbe = true;
        assert.throws(() => handle(event, 'idle'), /probe-failed/);
        assert.equal(quitCount, 0);
        currentWindow = createWindow();
        assert.equal(handle(event, 'confirmed'), 'denied', 'old main window cannot close its replacement');
        assert.equal(handle(eventFor(currentWindow), 'confirmed'), 'quitting');
        assert.equal(quitCount, 1);
        app.isQuitting = false;
        throwOnProbe = false;
        assert.equal(handle(eventFor(currentWindow), 'idle'), 'quitting');
        assert.equal(quitCount, 2);
    } finally {
        Module._load = originalLoad;
        delete require.cache[modulePath];
    }
});

test('MainChatCommands.close() deduplicates and keeps the window open on guard failure', async () => {
    const source = fs.readFileSync(path.join(ROOT, 'modules/mainChatCommands.js'), 'utf8');
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
    try {
        const { window } = dom;
        let directCloses = 0;
        let notices = 0;
        window.chatAPI = { closeWindow: () => { directCloses++; } };
        window.uiHelperFunctions = { showToastNotification: () => { notices++; } };
        window.eval(source);
        assert.equal(await window.MainChatCommands.close(), false);
        let calls = 0;
        let finish;
        let guard = () => new Promise(resolve => { finish = resolve; });
        window.dispatchEvent(new window.CustomEvent('vcp-main-chat-commands-configure', {
            detail: { chatManager: { selectItem() {} }, capabilities: { closeGuard: () => { calls++; return guard(); } } },
        }));
        const a = window.MainChatCommands.close();
        assert.equal(window.MainChatCommands.close(), a);
        await Promise.resolve();
        assert.equal(calls, 1);
        finish(true);
        assert.equal(await a, true);
        guard = async () => { throw new Error('guard failed'); };
        assert.equal(await window.MainChatCommands.close(), false);
        assert.equal(directCloses, 0);
        assert.equal(notices, 2);
    } finally {
        dom.window.close();
    }
});

test('loading modal-shell twice reuses one stack; Escape follows visual priority', async () => {
    const source = fs.readFileSync(path.join(ROOT, 'modules/shared/modal-shell.js'), 'utf8');
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
    try {
        const { window } = dom;
        const { document } = window;
        window.eval(source);
        const shell = window.VCPModalShell;
        const a = shell.openActionDialog({ title: 'visually on top', zIndex: 20000 });
        const focus = document.activeElement;
        window.eval(source);
        assert.equal(window.VCPModalShell, shell);
        const b = window.VCPModalShell.openActionDialog({ title: 'opened later' });
        assert.equal(document.activeElement, focus);
        const escape = () => document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        escape();
        assert.equal(document.querySelector('.vcp-modal-shell-title')?.textContent, 'opened later');
        assert.equal(await a, null);
        escape();
        assert.equal(await b, null);
    } finally {
        dom.window.close();
    }
});

test('groupchat.hasActiveGroupWork() 与 sidePaneController.hasActiveChatWork() 精确导出且默认空闲为 false', async () => {
    const groupChat = require('../Groupmodules/groupchat.js');
    assert.equal(typeof groupChat.hasActiveGroupWork, 'function');
    assert.equal(groupChat.hasActiveGroupWork(), false);

    const { createSidePaneController } = await import('../modules/ui-system/side-pane/side-pane-controller.js');
    const dom = new JSDOM(`<!doctype html><html><body>
        <div id="root"><div id="tabs"></div><div id="content"></div></div>
    </body></html>`, { url: 'https://vcpchat.local/' });
    const doc = dom.window.document;
    let activeOp = false;
    const controller = createSidePaneController({
        root: doc.getElementById('root'),
        tabListElement: doc.getElementById('tabs'),
        contentContainer: doc.getElementById('content'),
        tabTypes: [{
            kind: 'chat',
            label: '辅助对话',
            provider: {
                async mountTab(_desc, container) {
                    const el = doc.createElement('div');
                    container.appendChild(el);
                    return {
                        isBusy: () => true, // 哪怕有草稿/附件导致 isBusy=true，也不应触发关闭守卫
                        hasActiveOperation: () => activeOp,
                        dispose: () => el.remove(),
                    };
                },
            },
        }],
    });
    await controller.openTab({ kind: 'chat', id: 'chat-1', title: '辅助对话 1', descriptor: { id: 'chat-1' } });
    assert.equal(controller.hasActiveChatWork(), false, '仅草稿/附件 isBusy=true 时不误报活跃操作');
    activeOp = true;
    assert.equal(controller.hasActiveChatWork(), true, '副屏存在在途请求/落盘时报告活跃');
    activeOp = false;
    assert.equal(controller.hasActiveChatWork(), false, '副屏请求结束后归零');
    await controller.dispose();
    assert.equal(controller.hasActiveChatWork(), false);
});

test('VCPModalShell 深水维稳：双层叠加 LIFO Escape、框内拖拽选字防误关遮罩、禁用按钮焦点跳过与亮色主题适配', async () => {
    const dom = new JSDOM('<!doctype html><html><body class="light-theme"><button id="baseBtn">Base</button></body></html>', {
        url: 'https://vcpchat.local/',
    });
    const doc = dom.window.document;
    doc.getElementById('baseBtn').focus();

    const attBundle = require('../modules/shared/attachment-edit-modal.js');

    // 1. 先打开底层附件编辑弹窗（kind=live, exists=false -> 首项 live-direct 为 disabled）
    const pBottom = attBundle.modal.promptAttachmentEditScope({
        kind: 'live',
        fileName: 'missing.ts',
        resolvedPath: 'D:\\repo\\missing.ts',
        exists: false,
        document: doc,
    });
    const bottomOverlay = doc.querySelector('.vcp-att-edit-overlay');
    assert.ok(bottomOverlay);
    // 焦点必须自动跳过 disabled 的第一项，落在第二个可用选项 cow-single 上
    assert.equal(doc.activeElement?.dataset?.editChoice, 'cow-single');
    // 亮色主题高对比度规则已注入
    const shellStyle = doc.getElementById('vcp-modal-shell-styles')?.textContent || '';
    const attStyle = doc.getElementById('vcp-attachment-edit-modal-styles')?.textContent || '';
    assert.match(shellStyle, /light-theme[\s\S]*#0e7490/);
    assert.match(attStyle, /light-theme[\s\S]*#9a3412/);

    // 框内按下鼠标选中文本并拖到遮罩外松手（mousedown on dialog -> click on overlay）绝不能误关弹窗
    const bottomDialog = bottomOverlay.querySelector('.vcp-att-edit-dialog');
    bottomDialog.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
    bottomOverlay.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.ok(doc.querySelector('.vcp-att-edit-overlay'), '框内拖拽到遮罩松手不应误关弹窗');

    // 2. 在附件弹窗未关时，点击右上角关闭叠加弹出顶层关闭确认框
    const pTop = closeConfirmModal.promptActiveChatCloseConfirm({ document: doc, allowMinimizeToTray: true });
    const topOverlay = doc.querySelector('.vcp-close-guard-overlay');
    assert.ok(topOverlay);
    assert.equal(topOverlay.style.zIndex, '100020', '关闭确认窗拥有最高层级 zIndex 防遮挡');

    // 第一次按 Escape：LIFO 栈必须严格只关闭顶层关闭确认窗，底层附件弹窗保持完好且焦点归还到底层弹窗内
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(await pTop, null);
    assert.equal(doc.querySelector('.vcp-close-guard-overlay'), null);
    assert.ok(doc.querySelector('.vcp-att-edit-overlay'), '底层附件弹窗在顶层弹窗 Esc 后必须依然存活');
    assert.equal(doc.activeElement?.dataset?.editChoice, 'cow-single', '焦点精准归还到底层弹窗原焦点按钮');

    // 第二次按 Escape：关闭底层附件弹窗并将焦点归还到页面初始按钮
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(await pBottom, null);
    assert.equal(doc.querySelector('.vcp-att-edit-overlay'), null);
    assert.equal(doc.activeElement?.id, 'baseBtn');
});

test('JEV 仲裁阶段全真链路：无任何流式气泡输出的 arbitrating 悬停期精准报忙，收敛后归零', async () => {
    const os = require('node:os');
    const fs = require('fs-extra');
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-jev-guard-'));
    const groupChatPath = require.resolve('../Groupmodules/groupchat.js');
    delete require.cache[groupChatPath];
    const groupChat = require('../Groupmodules/groupchat.js');
    const { createNonStreamingEventConsumer } = await import('../modules/renderer/nonStreamingEventConsumer.js');

    try {
        const agentGroupsDir = path.join(tmpRoot, 'AgentGroups');
        const agentDir = path.join(tmpRoot, 'Agents');
        const userDataDir = path.join(tmpRoot, 'UserData');
        const groupId = 'group_jev_1';
        const topicId = 'topic_jev_1';
        await fs.ensureDir(path.join(agentGroupsDir, groupId));
        await fs.ensureDir(path.join(agentDir, 'agent_a'));
        await fs.ensureDir(path.join(userDataDir, groupId, 'topics', topicId));
        await fs.writeJson(path.join(agentDir, 'agent_a', 'config.json'), {
            id: 'agent_a', name: 'Agent A', model: 'test-model',
        });
        await fs.writeJson(path.join(agentGroupsDir, groupId, 'config.json'), {
            id: groupId,
            name: 'JEV测试群',
            mode: 'jev',
            members: ['agent_a'],
            topics: [{ id: topicId, name: '主话题' }],
        });
        await fs.writeJson(path.join(userDataDir, groupId, 'topics', topicId, 'history.json'), [
            { id: 'u1', role: 'user', name: 'User', content: '大家好', timestamp: Date.now() },
        ]);

        let enterArbitrating;
        const arbitratingEntered = new Promise(resolve => { enterArbitrating = resolve; });
        let releaseArbitration;
        const arbitrationGate = new Promise(resolve => { releaseArbitration = resolve; });

        const conversationContext = require('../modules/services/conversationContext.js');
        conversationContext.initialize({
            load: async (owner) => fs.readJson(path.join(agentGroupsDir, owner.id, 'config.json')),
            workspace: () => ({ workspaces: [], activeWorkspaceId: null }),
            rules: async () => ({ rules: [] }),
            update: async () => ({}),
        });
        groupChat.initializePaths({
            AGENT_GROUPS_DIR: agentGroupsDir,
            AGENT_DIR: agentDir,
            USER_DATA_DIR: userDataDir,
            APP_DATA_ROOT_IN_PROJECT: tmpRoot,
        });
        groupChat.initializeRuntimeServices({
            jevService: {
                async decide() {
                    enterArbitrating();
                    await arbitrationGate;
                    return {
                        answers: {
                            speaker_routing: {
                                choice: 'end_conversation',
                                probabilities: { end_conversation: 0.96 },
                                confidence: 0.96,
                            },
                            continue_discussion: { noul: 0.05 },
                        },
                    };
                },
            },
            getAgentConfigById: async (id) => fs.readJson(path.join(agentDir, id, 'config.json')),
        });

        // 同步验证渲染端 activeGroupQueueScopes 消费者在 JEV 仲裁期同样感知活跃
        const rendererActiveScopes = new Set();
        const consumer = createNonStreamingEventConsumer({
            renderTarget: { root: {}, removeMessage: async () => {} },
            messageRenderer: { renderFullMessageProjection: async () => {} },
            viewAuthority: { isCurrent: () => false },
            onGroupQueueStateChange: ({ groupId: g, topicId: t, active }) => {
                const k = `${g}::${t}`;
                if (active) rendererActiveScopes.add(k);
                else rendererActiveScopes.delete(k);
            },
        });

        assert.equal(groupChat.hasActiveGroupWork(), false);
        const msgPromise = groupChat.handleGroupChatMessage(
            groupId,
            topicId,
            { id: 'u2', name: 'User', content: { text: '测试仲裁' }, originalUserText: '测试仲裁', attachments: [] },
            (evt) => { void consumer.consume(evt); },
            async (id) => fs.readJson(path.join(agentDir, id, 'config.json'))
        );

        await arbitratingEntered;
        assert.equal(groupChat.getJevGroupChatState(groupId, topicId).status, 'arbitrating');
        assert.equal(groupChat.hasActiveGroupWork(), true, 'JEV 纯仲裁悬停期主进程探针必须为 true');
        assert.equal(rendererActiveScopes.size > 0, true, 'JEV 纯仲裁悬停期渲染端队列集合同样为 true');

        releaseArbitration();
        await msgPromise;
        for (let i = 0; i < 20 && groupChat.hasActiveGroupWork(); i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        assert.equal(groupChat.hasActiveGroupWork(), false, 'JEV 仲裁收敛后立即归零');
        assert.equal(rendererActiveScopes.size, 0, '渲染端队列状态同步归零');
    } finally {
        delete require.cache[groupChatPath];
        await fs.remove(tmpRoot).catch(() => {});
    }
});

test('游戏阶段全真链路：斗地主 GameRuntime(AI推进 vs 等待人类出牌) 与 VTradeOrchestrator(空轮询 vs 席位应答)', async () => {
    const os = require('node:os');
    const { pathToFileURL } = require('node:url');
    const fs = require('fs-extra');
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-game-guard-'));
    const originalLoad = Module._load;
    const originalFetch = globalThis.fetch;
    const gameHandlersPath = require.resolve('../modules/ipc/gameHandlers.js');
    delete require.cache[gameHandlersPath];

    let vtradeInvites = [];
    let stopVtradeWithAuthErr = false;
    let releaseVtradeTurn = null;
    let vtradeTurnEntered = null;
    const ipcHandlers = new Map();

    class FakeVTradeClient {
        async duel(action) {
            if (stopVtradeWithAuthErr) {
                throw Object.assign(new Error('stopped'), { code: 'UNAUTHORIZED' });
            }
            if (action === 'invites') return { invites: vtradeInvites };
            if (action === 'turn') {
                vtradeTurnEntered?.();
                if (releaseVtradeTurn) await releaseVtradeTurn;
                return { turn: { decided: true, status: 'done', day: 1 } };
            }
            return {};
        }
    }

    try {
        Module._load = function patchedGameLoad(request, parent, isMain) {
            if (request === 'electron') {
                return {
                    BrowserWindow: class {},
                    ipcMain: { handle: (ch, fn) => ipcHandlers.set(ch, fn) },
                };
            }
            if (request === '../game/vtrade/client') {
                return { VTradeClient: FakeVTradeClient };
            }
            if (request === '../game/vtrade/window') {
                return { open: async () => {}, isOpen: () => false };
            }
            // 游戏决策由 groupRequest 组装后自己发一次请求：组装处推进座位，请求给一份空响应。
            if (request === '../../Groupmodules/groupRequest') {
                return {
                    buildGroupSpeakerRequest: async () => {
                        turnSeat = 1;
                        return { transport: { url: 'http://127.0.0.1:9/v1/chat/completions', apiKey: '' }, body: { stream: false }, name: 'Bot1' };
                    },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        globalThis.fetch = async () => new Response('{}');
        const gameHandlers = require('../modules/ipc/gameHandlers.js');
        gameHandlers.initialize();

        assert.equal(gameHandlers.hasActiveGameWork(), false, '未启动游戏时为 false');

        // 构造带受控门的斗地主 GameService：第一拍是 AI 座位 0，推进后切到人类座位 1
        let turnSeat = 0;
        let obsEntered;
        const obsGateEntered = new Promise(r => { obsEntered = r; });
        let releaseObs;
        const obsGate = new Promise(r => { releaseObs = r; });

        const fakeGameService = {
            async read(matchId) {
                return {
                    matchId,
                    groupId: 'g_ddz',
                    topicId: 't_ddz',
                    pendingEvents: [],
                    seats: [
                        { kind: 'agent', agentId: 'a1', name: 'Bot1' },
                        { kind: 'human', name: 'User' },
                    ],
                    state: { phase: 'playing', turn: turnSeat, revision: turnSeat + 1 },
                };
            },
            async acknowledgeEvents() {},
            async getObservation(_matchId, seat) {
                obsEntered();
                await obsGate;
                return { decisionId: `d_${seat}`, revision: 1 };
            },
        };

        const fakeGroupChat = {
            getAgentGroupConfig: async () => ({ mode: 'game', topics: [{ id: 't_ddz' }] }),
            appendGroupHistoryMessage: async () => {},
            createAgentGroup: async () => ({ success: true, agentGroup: { id: 'g_vt', topics: [{ id: 't_vt' }] } }),
        };

        const runtime = gameHandlers.configureRuntime({
            gameService: fakeGameService,
            groupChat: fakeGroupChat,
            loadAgent: async id => ({ id, name: 'Bot1', model: 'm1' }),
            listAgents: async () => [{ id: 'a1', name: 'Bot1', model: 'm1' }],
        });

        // 1. 启动斗地主对局推进：卡在 getObservation 间隙（尚未开始组装请求）
        const matchRun = runtime.continue('match_1');
        await obsGateEntered;
        assert.equal(gameHandlers.hasActiveGameWork(), true, '斗地主 AI 回合观测/同步间隙必须报忙');

        releaseObs();
        const finalState = await matchRun;
        assert.equal(finalState.status, 'waiting-human');
        assert.equal(gameHandlers.hasActiveGameWork(), false, '轮到人类玩家等待出牌时必须归零不误拦');

        // 2. 通过大厅 IPC 启动 VTrade 对决：直接检验 gameHandlers.hasActiveGameWork() 对内部 vtrade.orchestrator 的感知
        const hallUrl = pathToFileURL(path.join(ROOT, 'Gamemodules/game.html')).href;
        const mainFrame = { url: hallUrl };
        const hallEvent = {
            sender: { isDestroyed: () => false, mainFrame },
            senderFrame: mainFrame,
        };

        // 2a. 空闲轮询无待决策席位时：hasActiveGameWork() 必须保持 false
        vtradeInvites = [];
        const launchRes = await ipcHandlers.get('vcp-game:launch')(hallEvent, 'vtrade');
        assert.equal(launchRes.success, true);
        await new Promise(r => setTimeout(r, 20));
        assert.equal(gameHandlers.hasActiveGameWork(), false, 'VTrade 空轮询无待决策席位时不误拦');

        // 2b. 停掉旧轮询后装入待决策席位重新启动：拉取 turn 间隙必须精准报忙
        stopVtradeWithAuthErr = true;
        await ipcHandlers.get('vcp-game:launch')(hallEvent, 'vtrade');
        await new Promise(r => setTimeout(r, 20));
        stopVtradeWithAuthErr = false;

        vtradeInvites = [{ roundId: 'round_1234567', seatId: 's1', day: 1, agent: 'Bot1', label: 'Bot1' }];
        const turnEnteredPromise = new Promise(r => { vtradeTurnEntered = r; });
        let unblockTurn;
        releaseVtradeTurn = new Promise(r => { unblockTurn = r; });

        await ipcHandlers.get('vcp-game:launch')(hallEvent, 'vtrade');
        await turnEnteredPromise;
        assert.equal(gameHandlers.hasActiveGameWork(), true, 'VTrade 席位拉取回合与执行间隙必须报忙');

        vtradeInvites = [];
        unblockTurn();
        for (let i = 0; i < 30 && gameHandlers.hasActiveGameWork(); i++) {
            await new Promise(r => setTimeout(r, 10));
        }
        assert.equal(gameHandlers.hasActiveGameWork(), false, 'VTrade 席位应答结束后立即归零');

        // 触发 UNAUTHORIZED 自动清理内部 setInterval 定时器，保持事件循环零残留
        stopVtradeWithAuthErr = true;
        await ipcHandlers.get('vcp-game:launch')(hallEvent, 'vtrade');
        await new Promise(r => setTimeout(r, 20));
    } finally {
        Module._load = originalLoad;
        globalThis.fetch = originalFetch;
        delete require.cache[gameHandlersPath];
        await fs.remove(tmpRoot).catch(() => {});
    }
});

test('chatManager 上下文压缩全真链路：开启压缩并在话题 A 压缩时切往话题 B，hasActiveWork() 跨话题保持 true 直至落盘', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="chatMessages"></div><textarea id="messageInput"></textarea></body></html>', {
        url: 'https://vcpchat.local/',
    });
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevFetch = globalThis.fetch;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    let compactionStarted;
    const startedPromise = new Promise(r => { compactionStarted = r; });
    let releaseCompaction;
    const compactionGate = new Promise(r => { releaseCompaction = r; });

    globalThis.fetch = async () => {
        compactionStarted();
        await compactionGate;
        const sseBody = 'data: {"choices":[{"delta":{"content":"<context_checkpoint>压缩摘要完成</context_checkpoint>"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(sseBody, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        });
    };

    try {
        const { chatManager } = await import(`../modules/chatManager.js?close-guard-compact=${Date.now()}`);
        const { createChatHistoryMutationAuthority } = await import('../modules/chat/chatHistoryMutationAuthority.js');

        const histories = new Map([
            ['agent_1:topic_a', [
                { id: 'm1', role: 'user', content: '第一轮问题' },
                { id: 'm2', role: 'assistant', content: '第一轮回答' },
            ]],
            ['agent_1:topic_b', []],
        ]);
        let selectedItem = { id: 'agent_1', type: 'agent', name: 'TestAgent', config: { model: 'test-m' } };
        let currentTopicId = 'topic_a';
        let currentHistory = [...histories.get('agent_1:topic_a')];
        let settings = {
            vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions',
            vcpApiKey: 'test-key',
            enableContextCompaction: false,
            contextCompactionModel: 'compact-model',
        };

        const repo = {
            getHistory: async (id, _type, tId) => structuredClone(histories.get(`${id}:${tId}`) || []),
            saveHistory: async (id, _type, tId, msgs) => {
                histories.set(`${id}:${tId}`, structuredClone(msgs));
                return { success: true };
            },
        };

        chatManager.init({
            electronAPI: {
                getChatHistory: (id, tId) => repo.getHistory(id, 'agent', tId),
                saveChatHistory: (id, tId, msgs) => repo.saveHistory(id, 'agent', tId, msgs),
                interruptVcpRequest: async () => ({ success: true }),
            },
            chatRepository: repo,
            historyMutationAuthority: createChatHistoryMutationAuthority({ repository: repo }),
            singleChatRequestOrchestrator: { buildRequest: async () => ({}), sendPrepared: async () => ({}) },
            uiHelper: { showToastNotification() {}, autoResizeTextarea() {} },
            modules: {
                messageRenderer: { renderMessage: async () => null },
            },
            refs: {
                globalSettingsRef: { get: () => settings },
                currentSelectedItemRef: { get: () => selectedItem, set: v => { selectedItem = v; } },
                currentTopicIdRef: { get: () => currentTopicId, set: v => { currentTopicId = v; } },
                currentChatHistoryRef: { get: () => currentHistory, set: v => { currentHistory = v; } },
                attachedFilesRef: { get: () => [], set() {} },
            },
            elements: {
                chatMessagesDiv: dom.window.document.getElementById('chatMessages'),
                messageInput: dom.window.document.getElementById('messageInput'),
            },
            mainRendererFunctions: {},
            notifySendStateChanged() {},
        });

        // 未开启压缩时为空闲
        assert.equal(chatManager.hasActiveWork(), false);

        // 开启上下文压缩并在 topic_a 触发手动压缩
        settings = { ...settings, enableContextCompaction: true };
        const compactPromise = chatManager.compactContext();
        await startedPromise;
        assert.equal(chatManager.isContextCompacting(), true);
        assert.equal(chatManager.hasActiveWork(), true);

        // 用户在压缩期间切到另一个话题 topic_b：当前 scope 的 isContextCompacting() 为 false，但全局 hasActiveWork() 依然精准为 true！
        currentTopicId = 'topic_b';
        assert.equal(chatManager.isContextCompacting(), false, '切走话题后局部输入框不再显示转圈');
        assert.equal(chatManager.hasActiveWork(), true, '切走话题后全局关闭守卫探针依然精准捕获后台压缩');

        // 放行压缩流完成并持久化检查点
        releaseCompaction();
        const res = await compactPromise;
        assert.ok(res.message?.contextCompaction);
        assert.equal(chatManager.hasActiveWork(), false, '后台压缩落盘完毕立即归零');

        await chatManager.dispose();
    } finally {
        globalThis.fetch = prevFetch;
        if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
        dom.window.close();
    }
});

