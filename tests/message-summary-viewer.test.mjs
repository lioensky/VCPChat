import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { marked } = require('marked');

import { createRenderTemplateCompiler } from '../modules/renderer/renderTemplateCompiler.js';
import { createContentProcessor } from '../modules/renderer/contentProcessor.js';
import { createMessageSummaryViewer } from '../modules/renderer/messageSummaryViewer.js';

function loadHljs(win) {
    const code = fs.readFileSync(path.resolve('vendor/highlight.min.js'), 'utf8');
    const context = { window: win, globalThis: win, self: win };
    vm.runInNewContext(code, context);
    win.hljs = context.hljs || win.hljs;
    return win.hljs;
}

function createRef(initialValue) {
    let value = initialValue;
    return {
        get: () => value,
        set: nextValue => { value = nextValue; },
    };
}

function createVisibilityStub() {
    return {
        initializeVisibilityOptimizer() {},
        observeMessage() {},
        unobserveMessage() {},
        destroyVisibilityOptimizer() {},
        isMessageInHotZone: () => true,
        recheckVisibility() {},
        registerAnimeInstance() {},
        registerThreeContext() {},
        registerCanvasAnimation() {},
        isMessagePaused: () => false,
        createPausableRAF: () => callback => setTimeout(() => callback(Date.now()), 0),
        createPausableTimerAPI: () => ({
            setTimeout,
            clearTimeout,
            setInterval,
            clearInterval,
        }),
    };
}

test('renderTemplateCompiler exposes hidden data-tcr-id and avoids status false positives from tool names', () => {
    const contentProcessor = createContentProcessor();
    const compiler = createRenderTemplateCompiler({
        markedInstance: marked,
        contentProcessor,
        sanitizeHtml: html => html,
        fixEmoticonUrlsInMarkdown: text => text,
    });
    const html = compiler.renderToolCallSummaryHtml(
        'ErrorReporter 调用成功 (记录ID: tcr-secret-1)；ToolCallRecordQuery 调用成功。'
    );

    const dom = new JSDOM(`<body>${html}</body>`);
    const chips = [...dom.window.document.querySelectorAll('.vcp-tool-call-summary-chip')];
    assert.equal(chips.length, 2);

    assert.equal(chips[0].classList.contains('status-success'), true);
    assert.equal(chips[0].dataset.toolName, 'ErrorReporter');
    assert.equal(chips[0].dataset.tcrId, 'tcr-secret-1');
    assert.equal(chips[0].getAttribute('role'), 'button');
    assert.equal(chips[0].getAttribute('tabindex'), '0');

    assert.equal(chips[1].dataset.toolName, 'ToolCallRecordQuery');
    assert.equal(chips[1].hasAttribute('data-tcr-id'), false);

    // 可见 textContent 绝不泄露 tcr-... 字符串
    assert.doesNotMatch(dom.window.document.body.textContent, /tcr-secret-1/);
    assert.match(chips[0].textContent, /ErrorReporter/);
    assert.match(chips[0].textContent, /成功/);
});

test('bubble summary chips open frosted micro-card with hljs JSON input, +100 lines, full copy, cross-bubble nav, and viewMode:message modal', async () => {
    const dom = new JSDOM(
        '<!doctype html><html><head></head><body><div class="chat-messages-container"><div id="chat"></div></div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true },
    );
    const prevGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        hljs: globalThis.hljs,
    };
    dom.window.document.documentElement.dataset.uiMode = 'next';
    dom.window.VCPAppearance = {
        getCurrent: () => ({ style: 'compact', toolExpansion: 'all' }),
        normalize: x => x,
    };
    const hljs = loadHljs(dom.window);
    const copiedTexts = [];
    Object.defineProperty(dom.window.navigator, 'clipboard', {
        configurable: true,
        value: {
            writeText: text => {
                copiedTexts.push(text);
                return Promise.resolve();
            },
        },
    });

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.hljs = hljs;

    const [{ createStreamProjection }, { createStreamTransientHistory }, { createMessageRenderer }] = await Promise.all([
        import('../modules/renderer/streamManager.js'),
        import('../modules/chat/streamTransientHistory.js'),
        import('../modules/messageRenderer.js'),
    ]);

    const fetchCalls = [];
    const lines220 = Array.from({ length: 220 }, (_, i) => `line-${i + 1}: payload`).join('\n');

    const historyRef = createRef([]);
    const selectedItemRef = createRef({ id: 'Nova_1', type: 'agent', name: 'Nova', config: {} });
    const topicIdRef = createRef('topic_123');
    const settingsRef = createRef({
        appearanceProfile: { style: 'compact', toolExpansion: 'all' },
        enableSmoothStreaming: false,
        enableAiMessageButtons: false,
        userAvatarUrl: 'assets/default_user_avatar.png',
    });
    const repository = {
        async getHistory() { return historyRef.get(); },
        async saveHistory() { return { success: true }; },
    };
    const transientStreamHistory = createStreamTransientHistory({
        repository,
        currentHistory: {
            get: historyRef.get,
            replace: historyRef.set,
        },
    });
    const streamProjection = createStreamProjection();

    const renderer = createMessageRenderer({
        streamManager: streamProjection,
        visibilityOptimizer: createVisibilityStub(),
        enableContextMenu: false,
        enableMiddleClick: false,
        exposeGlobalCommands: false,
    });

    const chatDiv = dom.window.document.getElementById('chat');

    const msg = {
        id: 'msg-a-1',
        role: 'assistant',
        timestamp: Date.now(),
        content: 'dummy',
        assistantSegments: [
            { content: '第一步检查文件。' },
            {
                tool_calls: [
                    {
                        id: 'call_1',
                        type: 'function',
                        function: {
                            name: 'vcptools',
                            arguments: JSON.stringify({ tool_name: 'LinuxShellExecutor', command: 'cat styles.css' }),
                        },
                    },
                    {
                        id: 'call_2',
                        type: 'function',
                        function: {
                            name: 'vcptools',
                            arguments: JSON.stringify({ tool_name: 'ToolCallRecordQuery', id: 'tcr-old' }),
                        },
                    },
                ],
            },
            {
                content: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\n[本轮工具调用摘要:]\nLinuxShellExecutor 调用成功 (记录ID: tcr-shell-220)；ToolCallRecordQuery 调用成功。\n[本轮工具调用摘要结束]\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>',
            },
            { content: '第二步读取源码。' },
            {
                tool_calls: [
                    {
                        id: 'call_3',
                        type: 'function',
                        function: {
                            name: 'vcptools',
                            arguments: JSON.stringify({ tool_name: 'FileOperator', command: 'ReadFile', filePath: 'a.js' }),
                        },
                    },
                ],
            },
            {
                content: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b2]>>>\n[本轮工具调用摘要:]\nFileOperator 调用失败 (记录ID: tcr-file-fail)。\n[本轮工具调用摘要结束]\n<<<[VCP_TOOL_BATCH_END:b2]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>',
            },
        ],
    };
    historyRef.set([msg]);

    try {
        renderer.initializeMessageRenderer({
            chatMessagesDiv: chatDiv,
            currentChatHistoryRef: historyRef,
            currentSelectedItemRef: selectedItemRef,
            currentTopicIdRef: topicIdRef,
            globalSettingsRef: settingsRef,
            transientStreamHistory,
            electronAPI: {
                async getEmoticonLibrary() { return []; },
                onDesktopStatus() { return () => {}; },
                openImageViewer() {},
                showImageContextMenu() {},
                async saveAvatarColor() { return { success: true }; },
                sovitsStop() {},
                modelTrajectoryGetToolRecords: async (sessionKey, ids, options = {}) => {
                    assert.equal(typeof sessionKey, 'string');
                    assert.equal(Array.isArray(ids), true);
                    fetchCalls.push({ sessionKey, ids, view: options.view, forceRefresh: Boolean(options?.forceRefresh) });
                    const records = {};
                    if (ids.includes('tcr-shell-220')) {
                        records['tcr-shell-220'] = {
                            id: 'tcr-shell-220',
                            toolName: 'LinuxShellExecutor',
                            durationMs: 42,
                            callContent: { command: 'cat styles.css', hostId: 'laptop' },
                            returnContent: {
                                content: [{ type: 'text', text: 'truncated 100/220' }],
                                results: [{ hostId: 'laptop', success: true, exitCode: 0, durationMs: 42, output: lines220 }],
                            },
                        };
                    }
                    if (ids.includes('tcr-file-fail')) {
                        records['tcr-file-fail'] = {
                            id: 'tcr-file-fail',
                            toolName: 'FileOperator',
                            durationMs: 9,
                            callContent: { command: 'ReadFile', filePath: 'a.js' },
                            returnContent: { error: 'ENOENT: no such file' },
                        };
                    }
                    return { success: true, data: { authStatus: 'ok', records, missingIds: [], errorMessage: '' } };
                },
            },
            markedInstance: marked,
            uiHelper: {
                showToastNotification() {},
                resetChatScrollFollow() {},
                scrollToBottom() {},
            },
            chatRepository: repository,
            historyMutationAuthority: {
                mutate: async (_ctx, fn) => fn([...historyRef.get()]),
                replace: async (_ctx, h) => { historyRef.set([...h]); return h; },
            },
            summarizeTopicFromMessages() {},
            handleCreateBranch() {},
            enableOffscreenEviction: false,
        });

        await renderer.renderMessage(msg, { isNew: false });
        const msgItem = chatDiv.querySelector('.message-item');
        const chips = [...msgItem.querySelectorAll('.vcp-tool-call-summary-chip')];
        assert.equal(chips.length, 3);

        // 1. 点击第一颗胶囊（LinuxShellExecutor）
        assert.equal(fetchCalls.length, 0);
        chips[0].click();
        await new Promise(r => setTimeout(r, 20));

        assert.equal(fetchCalls.length, 1);
        assert.equal(fetchCalls[0].sessionKey, 'Nova_1__topic_123');
        assert.deepEqual(fetchCalls[0].ids, ['tcr-shell-220']);

        const microcard = msgItem.querySelector('.vcp-tool-summary-microcard');
        assert.ok(microcard);
        assert.equal(chips[0].classList.contains('is-active'), true);
        assert.equal(chips[0].closest('.vcp-tool-call-summary-bubble').classList.contains('has-microcard-open'), true);

        // 验证 hljs JSON 入参高亮
        assert.ok(microcard.querySelector('.vcp-summary-card-input-pre .hljs-attr'));
        assert.match(microcard.querySelector('.vcp-summary-card-input-pre').textContent, /cat styles\.css/);
        assert.match(microcard.querySelector('.vcp-summary-card-headline').textContent, /cat styles\.css/);

        // 验证 results[].output 完整输出解锁 + 分块首屏（45行）+ +100行 + 展开全部
        const outputBody = microcard.querySelector('.vcp-summary-card-output-body');
        assert.match(outputBody.textContent, /line-1: payload/);
        assert.doesNotMatch(outputBody.textContent, /line-220: payload/);
        const chunkBar = microcard.querySelector('.vcp-summary-card-chunk-bar');
        assert.equal(chunkBar.hidden, false);

        // 复制必须复制全部 220 行（即使尚未展开全部）
        microcard.querySelector('.vcp-summary-card-actions button[title="复制完整输出"]').click();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(copiedTexts.length, 1);
        assert.match(copiedTexts[0], /line-220: payload/);

        // 点击 +100 行，再点展开全部（展开全部仅补全内容，不解除有界高度限制）
        const chunkBtns = [...chunkBar.querySelectorAll('button')];
        chunkBtns[0].click();
        assert.match(outputBody.textContent, /line-120: payload/);
        assert.doesNotMatch(outputBody.textContent, /line-220: payload/);
        chunkBtns[1].click();
        assert.match(outputBody.textContent, /line-220: payload/);
        assert.equal(outputBody.classList.contains('is-fully-expanded'), false);
        assert.equal(chunkBar.hidden, true);
        assert.equal(microcard.style.getPropertyValue('--vcp-summary-output-max-height'), '280px');

        // 输入区收起时同步隐藏输入区拖动手柄
        const inputToggle = microcard.querySelector('.vcp-summary-card-section-toggle');
        const inputResizer = microcard.querySelector('.vcp-summary-card-input-resizer');
        const outputResizer = microcard.querySelector('.vcp-summary-card-output-resizer');
        assert.equal(inputResizer.hidden, false);
        assert.equal(outputResizer.hidden, false);
        inputToggle.click();
        assert.equal(inputResizer.hidden, true);
        inputToggle.click();
        assert.equal(inputResizer.hidden, false);

        // 拖动输入区和输出区底部手柄调高，双击输出区手柄复位默认值，跨微卡记忆持久化
        const firePointer = (target, type, clientY) => {
            const Ev = dom.window.PointerEvent || dom.window.MouseEvent;
            target.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, clientY, button: 0 }));
        };
        firePointer(inputResizer, 'pointerdown', 100);
        firePointer(dom.window.document, 'pointermove', 230);
        assert.equal(microcard.classList.contains('is-resizing'), true);
        assert.equal(microcard.style.getPropertyValue('--vcp-summary-input-max-height'), '250px');
        firePointer(dom.window.document, 'pointerup', 230);
        assert.equal(microcard.classList.contains('is-resizing'), false);
        assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.inputMaxHeight.v1'), '250');

        firePointer(outputResizer, 'pointerdown', 200);
        firePointer(dom.window.document, 'pointermove', 340);
        assert.equal(microcard.style.getPropertyValue('--vcp-summary-output-max-height'), '420px');
        firePointer(dom.window.document, 'pointerup', 340);
        assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.outputMaxHeight.v1'), '420');

        outputResizer.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        assert.equal(microcard.style.getPropertyValue('--vcp-summary-output-max-height'), '280px');
        assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.outputMaxHeight.v1'), '280');

        // TTS 提取绝对不包含微卡内容或 tcrId
        const speakable = renderer.extractSpeakableTextFromContentElement(msgItem.querySelector('.md-content'));
        assert.doesNotMatch(speakable, /line-220|tcr-shell-220|cat styles\.css/);

        // 2. 步进到同排第二颗无 tcrId 胶囊（ToolCallRecordQuery），且不会跨到下方第二个摘要气泡
        const navBtns = [...microcard.querySelectorAll('.vcp-summary-card-nav button')];
        assert.equal(microcard.querySelector('.vcp-summary-card-counter').textContent, '1 / 2');
        navBtns[1].click(); // ›
        await new Promise(r => setTimeout(r, 15));
        assert.equal(chips[1].classList.contains('is-active'), true);
        assert.equal(microcard.querySelector('.vcp-summary-card-counter').textContent, '2 / 2');
        assert.equal(navBtns[1].disabled, true);
        assert.match(microcard.querySelector('.vcp-summary-card-notice-text').textContent, /未记录 ID/);
        assert.match(microcard.querySelector('.vcp-summary-card-input-pre').textContent, /tcr-old/);

        // 3. 直接点击下方第二个摘要气泡里的第三颗胶囊（FileOperator 失败），宿主迁移到气泡2且只有1颗不显示左右切
        chips[2].click();
        await new Promise(r => setTimeout(r, 20));
        const bubbles = [...msgItem.querySelectorAll('.vcp-tool-call-summary-bubble')];
        const card2 = msgItem.querySelector('.vcp-tool-summary-microcard');
        assert.equal(bubbles[0].classList.contains('has-microcard-open'), false);
        assert.equal(bubbles[1].classList.contains('has-microcard-open'), true);
        assert.equal(bubbles[1].contains(card2), true);
        assert.equal(chips[2].classList.contains('is-active'), true);
        assert.equal(card2.querySelector('.vcp-summary-card-nav').hidden, true);

        // 4. 点击 ↗ 大屏打开 viewMode: 'message'（保留整条消息全部3项工具，无 Round、无主轮次下拉）且复用缓存
        card2.querySelector('.vcp-summary-card-btn-primary').click();
        await new Promise(r => setTimeout(r, 20));
        const modal = dom.window.document.querySelector('.tcr-viewer-scope');
        assert.ok(modal);
        assert.equal(modal.querySelector('.tcr-viewer-shell').dataset.viewMode, 'message');
        assert.equal(modal.querySelector('.tcr-viewer-nav-group').hidden, true);
        assert.equal(modal.querySelectorAll('.tcr-viewer-rail-divider').length, 0);
        assert.equal(modal.querySelectorAll('.tcr-viewer-rail-item').length, 3);
        assert.equal(modal.querySelector('.tcr-viewer-status-banner').hidden, true);
        assert.deepEqual(fetchCalls.map(x => [x.ids, x.view]), [[['tcr-shell-220'], undefined], [['tcr-file-fail'], undefined], [['tcr-file-fail'], undefined]]);

        // 5. 再次点击当前胶囊收起微卡；keyboard Enter 打开、Escape 收起
        chips[2].click();
        assert.equal(msgItem.querySelector('.vcp-tool-summary-microcard'), null);
        assert.equal(bubbles[1].classList.contains('has-microcard-open'), false);

        chips[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise(r => setTimeout(r, 15));
        const reopened = msgItem.querySelector('.vcp-tool-summary-microcard');
        assert.ok(reopened);
        assert.deepEqual(fetchCalls.map(x => [x.ids, x.view]), [[['tcr-shell-220'], undefined], [['tcr-file-fail'], undefined], [['tcr-file-fail'], undefined], [['tcr-shell-220'], undefined]]);

        reopened.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.equal(msgItem.querySelector('.vcp-tool-summary-microcard'), null);

        // 6. disposeRendererResources 自动关掉打开的大屏浮窗
        assert.ok(dom.window.document.querySelector('.tcr-viewer-scope'));
        renderer.disposeRendererResources();
        assert.equal(dom.window.document.querySelector('.tcr-viewer-scope'), null);
    } finally {
        globalThis.window = prevGlobals.window;
        globalThis.document = prevGlobals.document;
        globalThis.Node = prevGlobals.Node;
        globalThis.NodeFilter = prevGlobals.NodeFilter;
        globalThis.HTMLElement = prevGlobals.HTMLElement;
        globalThis.MutationObserver = prevGlobals.MutationObserver;
        globalThis.hljs = prevGlobals.hljs;
    }
});

test('collectMessageSummarySession fallback extracts DOM tool requests and handles offscreen eviction lock', () => {
    const dom = new JSDOM('<body><div id="chat"></div></body>');
    const doc = dom.window.document;
    const item = doc.createElement('div');
    item.className = 'message-item assistant';
    item.dataset.messageId = 'm-dom';
    item.innerHTML = `
      <div class="md-content">
        <div class="vcp-tool-use-bubble">
          <div class="vcp-tool-summary"><span class="vcp-tool-name">CustomTool</span></div>
          <template class="vcp-tool-details-template"><pre>{"foo":"bar"}</pre></template>
        </div>
        <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary">
          <div class="vcp-tool-call-summary-list">
            <span class="vcp-tool-call-summary-chip status-success is-clickable" data-tool-name="CustomTool" data-tool-status="success" data-tcr-id="tcr-x">
              <span class="vcp-tool-call-summary-tool">CustomTool</span>
              <span class="vcp-tool-call-summary-status">成功</span>
            </span>
          </div>
        </div>
      </div>
    `;
    doc.getElementById('chat').appendChild(item);

    const viewer = createMessageSummaryViewer({
        document: doc,
        realm: dom.window,
        currentSelectedItemRef: createRef({ id: 'AgentA' }),
        currentTopicIdRef: createRef('Topic1'),
        electronAPI: null
    });

    const chip = item.querySelector('.vcp-tool-call-summary-chip');
    viewer.openFromChip(chip, { messageItem: item, message: null });
    const card = item.querySelector('.vcp-tool-summary-microcard');
    assert.ok(card);
    assert.match(card.querySelector('.vcp-summary-card-input-pre').textContent, /"foo": "bar"/);
    assert.match(card.querySelector('.vcp-summary-card-notice-text').textContent, /不支持拉取/);
    assert.equal(viewer.hasOpenMicrocardIn(item.querySelector('.md-content')), true);

    viewer.closeMicrocard();
    assert.equal(viewer.hasOpenMicrocardIn(item.querySelector('.md-content')), false);
});

test('summary micro-card persists resized input/output heights across viewer instances and cleans up mid-drag', () => {
    const dom = new JSDOM('<body><div id="chat"></div></body>', { url: 'https://vcpchat.local/' });
    const doc = dom.window.document;
    const item = doc.createElement('div');
    item.className = 'message-item assistant';
    item.dataset.messageId = 'm-persist';
    item.innerHTML = `
      <div class="md-content">
        <div class="vcp-tool-use-bubble">
          <div class="vcp-tool-summary"><span class="vcp-tool-name">CustomTool</span></div>
          <template class="vcp-tool-details-template"><pre>{"alpha":1}</pre></template>
        </div>
        <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary">
          <div class="vcp-tool-call-summary-list">
            <span class="vcp-tool-call-summary-chip status-success is-clickable" data-tool-name="CustomTool" data-tool-status="success" data-tcr-id="tcr-x">
              <span class="vcp-tool-call-summary-tool">CustomTool</span>
              <span class="vcp-tool-call-summary-status">成功</span>
            </span>
          </div>
        </div>
      </div>
    `;
    doc.getElementById('chat').appendChild(item);

    const firePointer = (target, type, clientY) => {
        const Ev = dom.window.PointerEvent || dom.window.MouseEvent;
        target.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, clientY, button: 0 }));
    };

    const viewer1 = createMessageSummaryViewer({
        document: doc,
        realm: dom.window,
        currentSelectedItemRef: createRef({ id: 'AgentA' }),
        currentTopicIdRef: createRef('Topic1'),
        electronAPI: null
    });
    const chip = item.querySelector('.vcp-tool-call-summary-chip');
    viewer1.openFromChip(chip, { messageItem: item, message: null });
    const card1 = item.querySelector('.vcp-tool-summary-microcard');
    const outResizer1 = card1.querySelector('.vcp-summary-card-output-resizer');
    const inResizer1 = card1.querySelector('.vcp-summary-card-input-resizer');

    // 模拟短框向下拉：即使实际渲染高度为0(JSDOM)，向下仍以当前上限起加，且钳制上下边界
    firePointer(inResizer1, 'pointerdown', 100);
    firePointer(doc, 'pointermove', 1200);
    firePointer(doc, 'pointerup', 1200);
    assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.inputMaxHeight.v1'), '560');

    // 模拟拖到一半直接关闭微卡，清理监听无残留
    firePointer(outResizer1, 'pointerdown', 200);
    firePointer(doc, 'pointermove', 360);
    assert.equal(card1.style.getPropertyValue('--vcp-summary-output-max-height'), '440px');
    viewer1.closeMicrocard();
    // 未松手直接关闭不应把半途值写盘，也不应留存 document 监听
    assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.outputMaxHeight.v1'), null);

    // 再正常拖动输出区并保存 410px，然后新建 viewer2 验证跨实例/重启持久恢复
    viewer1.openFromChip(chip, { messageItem: item, message: null });
    const outResizer1b = item.querySelector('.vcp-summary-card-output-resizer');
    firePointer(outResizer1b, 'pointerdown', 100);
    firePointer(doc, 'pointermove', 230);
    firePointer(doc, 'pointerup', 230);
    assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.outputMaxHeight.v1'), '410');
    viewer1.dispose();

    const viewer2 = createMessageSummaryViewer({
        document: doc,
        realm: dom.window,
        currentSelectedItemRef: createRef({ id: 'AgentB' }),
        currentTopicIdRef: createRef('Topic2'),
        electronAPI: null
    });
    viewer2.openFromChip(chip, { messageItem: item, message: null });
    // 验证非有限 clientY 移动不会把框猛拉到最小，且短框上拖后微调回拉保持连续不跳变
    const card2 = item.querySelector('.vcp-tool-summary-microcard');
    assert.equal(card2.style.getPropertyValue('--vcp-summary-input-max-height'), '560px');
    assert.equal(card2.style.getPropertyValue('--vcp-summary-output-max-height'), '410px');

    const outBody2 = card2.querySelector('.vcp-summary-card-output-body');
    const outResizer2 = card2.querySelector('.vcp-summary-card-output-resizer');
    outBody2.getBoundingClientRect = () => ({ height: 150 });
    firePointer(outResizer2, 'pointerdown', 200);
    // 派发缺少 clientY 的异常事件不应触发跳变
    doc.dispatchEvent(new dom.window.Event('pointermove', { bubbles: true }));
    assert.equal(card2.style.getPropertyValue('--vcp-summary-output-max-height'), '410px');
    // 上拖 -30px（从短框实际高 150px 缩到 120px），同一手势略往下拉回 +10px（保持锁定基线 150 -> 160px，不跳回 420px）
    firePointer(doc, 'pointermove', 170);
    assert.equal(card2.style.getPropertyValue('--vcp-summary-output-max-height'), '120px');
    firePointer(doc, 'pointermove', 210);
    assert.equal(card2.style.getPropertyValue('--vcp-summary-output-max-height'), '160px');
    firePointer(doc, 'pointerup', 210);
    assert.equal(dom.window.localStorage.getItem('vcp.summaryCard.outputMaxHeight.v1'), '160');
    viewer2.dispose();
});

test('summary micro-card locks wheel scroll chaining at boundaries/non-overflow and ignores outside text selections', () => {
    const dom = new JSDOM('<body><div id="chat"></div></body>', { url: 'https://vcpchat.local/' });
    const doc = dom.window.document;
    const item = doc.createElement('div');
    item.className = 'message-item assistant';
    item.dataset.messageId = 'm-wheel';
    item.innerHTML = `
      <div class="md-content">
        <p class="outside-text">正文里的一段可复制文字</p>
        <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary">
          <div class="vcp-tool-call-summary-list">
            <span class="vcp-tool-call-summary-chip status-success is-clickable" data-tool-name="ToolA" data-tool-status="success" data-tcr-id="tcr-1">
              <span class="vcp-tool-call-summary-tool">ToolA</span>
              <span class="vcp-tool-call-summary-status">成功</span>
            </span>
          </div>
        </div>
      </div>
    `;
    doc.getElementById('chat').appendChild(item);

    // 选中聊天正文里的其他文字，不应拦截点击胶囊打开微卡
    const outsideRange = doc.createRange();
    outsideRange.selectNodeContents(item.querySelector('.outside-text'));
    const sel = dom.window.getSelection();
    sel.removeAllRanges();
    sel.addRange(outsideRange);

    const viewer = createMessageSummaryViewer({
        document: doc,
        realm: dom.window,
        currentSelectedItemRef: createRef({ id: 'AgentA' }),
        currentTopicIdRef: createRef('Topic1'),
        electronAPI: null
    });
    const chip = item.querySelector('.vcp-tool-call-summary-chip');
    assert.equal(viewer.openFromChip(chip, { messageItem: item, message: null }), true);
    const card = item.querySelector('.vcp-tool-summary-microcard');
    assert.ok(card);

    // 若选区确实在胶囊自身内部，则保持防误触跳过
    const chipRange = doc.createRange();
    chipRange.selectNodeContents(chip);
    sel.removeAllRanges();
    sel.addRange(chipRange);
    assert.equal(viewer.openFromChip(chip, { messageItem: item, message: null }), false);
    sel.removeAllRanges();

    const outBody = card.querySelector('.vcp-summary-card-output-body');
    const fireWheel = (el, init = {}) => {
        const ev = new dom.window.WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
        el.dispatchEvent(ev);
        return ev.defaultPrevented;
    };

    // 1. 未溢出时：任何滚轮（含触控板微斜、Shift+Wheel）均阻止穿透到外部聊天
    Object.defineProperty(outBody, 'clientHeight', { value: 280, configurable: true });
    Object.defineProperty(outBody, 'scrollHeight', { value: 120, configurable: true });
    Object.defineProperty(outBody, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(outBody, 'scrollWidth', { value: 300, configurable: true });
    let scrollTopVal = 0;
    Object.defineProperty(outBody, 'scrollTop', {
        get: () => scrollTopVal,
        set: v => { scrollTopVal = v; },
        configurable: true
    });
    assert.equal(fireWheel(outBody, { deltaY: 60 }), true);
    assert.equal(fireWheel(outBody, { deltaY: -60 }), true);
    assert.equal(fireWheel(outBody, { deltaY: 60, shiftKey: true }), true);
    // Ctrl+Wheel 缩放必须放行
    assert.equal(fireWheel(outBody, { deltaY: 60, ctrlKey: true }), false);

    // 2. 溢出可滚动时：中间区放行内部滚动，到顶（含 0.3px 小数 DPI）/到底（含触控板横向抖动）均锁死防穿透
    Object.defineProperty(outBody, 'scrollHeight', { value: 680, configurable: true });
    Object.defineProperty(outBody, 'scrollWidth', { value: 420, configurable: true }); // maxLeft = 120
    scrollTopVal = 200;
    assert.equal(fireWheel(outBody, { deltaY: 60 }), false);
    assert.equal(fireWheel(outBody, { deltaY: -60 }), false);

    scrollTopVal = 0.3;
    assert.equal(fireWheel(outBody, { deltaY: -60 }), true);
    scrollTopVal = 399.4; // maxTop = 400
    assert.equal(fireWheel(outBody, { deltaY: 60, deltaX: 0.5 }), true);

    viewer.dispose();
});

test('missing sessionKey degrades cleanly to unavailable without exposing retry button', async () => {
    const dom = new JSDOM('<body><div id="chat"></div></body>', { url: 'https://vcpchat.local/' });
    const doc = dom.window.document;
    const item = doc.createElement('div');
    item.className = 'message-item assistant';
    item.dataset.messageId = 'm-legacy';
    item.innerHTML = `
      <div class="md-content">
        <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary">
          <div class="vcp-tool-call-summary-list">
            <span class="vcp-tool-call-summary-chip status-success is-clickable" data-tool-name="LinuxShellExecutor" data-tool-status="success" data-tcr-id="tcr-legacy-1">
              <span class="vcp-tool-call-summary-tool">LinuxShellExecutor</span>
              <span class="vcp-tool-call-summary-status">成功</span>
            </span>
          </div>
        </div>
      </div>
    `;
    doc.getElementById('chat').appendChild(item);

    let fetchCalls = 0;
    const viewer = createMessageSummaryViewer({
        document: doc,
        realm: dom.window,
        currentSelectedItemRef: createRef(null),
        currentTopicIdRef: createRef(''),
        electronAPI: {
            modelTrajectoryGetToolRecords: async () => {
                fetchCalls += 1;
                return { success: false, error: 'should not be called' };
            }
        }
    });

    const chip = item.querySelector('.vcp-tool-call-summary-chip');
    assert.equal(viewer.openFromChip(chip, { messageItem: item, message: null }), true);
    await new Promise(r => setTimeout(r, 20));
    const card = item.querySelector('.vcp-tool-summary-microcard');
    assert.ok(card);
    assert.equal(fetchCalls, 0);
    const retryBtn = card.querySelector('.vcp-summary-card-notice .vcp-summary-card-btn');
    assert.ok(retryBtn);
    assert.equal(retryBtn.hidden, true, 'unavailable state must hide retry button');
    assert.match(card.querySelector('.vcp-summary-card-notice-text')?.textContent || '', /仅显示本地摘要/);
    viewer.dispose();
});

test('opening big-screen modal from microcard transfers focus so Alt+Arrow steps and first Escape closes modal before microcard', async () => {
    const dom = new JSDOM('<body><div id="chat"></div></body>', { url: 'https://vcpchat.local/' });
    const doc = dom.window.document;
    const item = doc.createElement('div');
    item.className = 'message-item assistant';
    item.dataset.messageId = 'm-esc-focus';
    item.innerHTML = `
      <div class="md-content">
        <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary">
          <div class="vcp-tool-call-summary-list">
            <span class="vcp-tool-call-summary-chip status-success is-clickable" data-tool-name="FileOperator" data-tool-status="success" data-tcr-id="tcr-step-1">
              <span class="vcp-tool-call-summary-tool">FileOperator</span>
              <span class="vcp-tool-call-summary-status">成功</span>
            </span>
            <span class="vcp-tool-call-summary-chip status-success is-clickable" data-tool-name="LinuxShellExecutor" data-tool-status="success" data-tcr-id="tcr-step-2">
              <span class="vcp-tool-call-summary-tool">LinuxShellExecutor</span>
              <span class="vcp-tool-call-summary-status">成功</span>
            </span>
          </div>
        </div>
      </div>
    `;
    doc.getElementById('chat').appendChild(item);

    const viewer = createMessageSummaryViewer({
        document: doc,
        realm: dom.window,
        currentSelectedItemRef: createRef({ id: 'nova' }),
        currentTopicIdRef: createRef('topic-esc'),
        electronAPI: {
            modelTrajectoryGetToolRecords: async (_sessionKey, ids) => ({
                success: true,
                data: {
                    records: {
                        [ids[0]]: { id: ids[0], toolName: ids[0] === 'tcr-step-1' ? 'FileOperator' : 'LinuxShellExecutor', status: 'success', returnContent: `OUT:${ids[0]}` }
                    },
                    missingIds: [],
                    authStatus: 'ok'
                }
            })
        }
    });

    const chips = item.querySelectorAll('.vcp-tool-call-summary-chip');
    assert.equal(viewer.openFromChip(chips[1], { messageItem: item, message: null }), true);
    await new Promise(r => setTimeout(r, 20));
    const card = item.querySelector('.vcp-tool-summary-microcard');
    const bigBtn = card.querySelector('.vcp-summary-card-btn-primary');
    bigBtn.focus();
    bigBtn.click();
    await new Promise(r => setTimeout(r, 20));

    const modal = doc.querySelector('.tcr-viewer-scope');
    assert.ok(modal, 'big-screen modal should open');
    assert.equal(modal.contains(doc.activeElement), true, 'big-screen modal shell should take focus from microcard');

    // Alt+ArrowLeft should step from tcr-step-2 -> tcr-step-1 inside modal
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 20));
    assert.match(modal.textContent || '', /OUT:tcr-step-1/);

    // First Escape closes modal only; microcard remains open
    doc.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(Boolean(doc.querySelector('.tcr-viewer-scope')), false, 'first Escape must close big-screen modal');
    assert.equal(Boolean(item.querySelector('.vcp-tool-summary-microcard')), true, 'microcard must stay open after first Escape');

    viewer.dispose();
});
