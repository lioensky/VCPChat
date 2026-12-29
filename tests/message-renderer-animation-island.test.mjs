import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { compileRenderJob } from '../modules/renderer/renderWorkerRuntime.js';

const require = createRequire(import.meta.url);
const { marked } = require('marked');

const BLACK_HOLE_FIXTURE = [
    '1. **扁平化作用域选择器**：使用唯一命名前缀。',
    '2. **规范化 3D 几何与变换链**：修正透视和中心锚点。',
    '3. **自包含封装**：`<style>` 标签依然内敛于 DIV 容器顶层。',
    '',
    '<div class="vcp-bh-container" style="position:relative;overflow:hidden">',
    '  <style>',
    '    .vcp-bh-stage {',
    '      width: 220px;',
    '      height: 180px;',
    '      position: relative;',
    '      display: flex;',
    '      justify-content: center;',
    '      align-items: center;',
    '      perspective: 500px;',
    '    }',
    '    .vcp-bh-disk-outer {',
    '      position: absolute;',
    '      width: 180px;',
    '      height: 180px;',
    '      border-radius: 50%;',
    '      background: conic-gradient(from 45deg, #f59e0b, #ef4444, #8b5cf6, #06b6d4, #f59e0b);',
    '      filter: blur(8px);',
    '      animation: vcpBhSpinOuter 3s linear infinite;',
    '    }',
    '    .vcp-bh-disk-inner {',
    '      position: absolute;',
    '      width: 130px;',
    '      height: 130px;',
    '      border-radius: 50%;',
    '      animation: vcpBhSpinInner 1.4s linear infinite;',
    '    }',
    '    .vcp-bh-photon {',
    '      position: absolute;',
    '      width: 72px;',
    '      height: 72px;',
    '      border-radius: 50%;',
    '      animation: vcpBhPulseRing 1.8s ease-in-out infinite alternate;',
    '    }',
    '    @keyframes vcpBhSpinOuter {',
    '      0% { transform: rotateX(72deg) rotate(0deg); }',
    '      100% { transform: rotateX(72deg) rotate(360deg); }',
    '    }',
    '    @keyframes vcpBhSpinInner {',
    '      0% { transform: rotateX(72deg) rotate(360deg); }',
    '      100% { transform: rotateX(72deg) rotate(0deg); }',
    '    }',
    '    @keyframes vcpBhPulseRing {',
    '      0% { transform: scale(0.96); }',
    '      100% { transform: scale(1.04); }',
    '    }',
    '  </style>',
    '',
    '  <div class="vcp-bh-stage">',
    '    <div class="vcp-bh-disk-outer"></div>',
    '    <div class="vcp-bh-disk-inner"></div>',
    '    <div class="vcp-bh-photon"></div>',
    '  </div>',
    '</div>',
].join('\n');

const TESSERACT_FIXTURE = [
    '正文中的 `<div>`、`</div>` 与 `<style>` 都是代码字面量，不能进入 HTML/CSS 扫描。',
    '',
    '<div class="vcp-tess-container">',
    '  <style>',
    '    .vcp-tess-viewport { width: 200px; height: 200px; perspective: 700px; }',
    '    .vcp-tess-cube {',
    '      width: 100px;',
    '      height: 100px;',
    '      position: relative;',
    '      transform-style: preserve-3d;',
    '      animation: vcpTessRotate 7s linear infinite;',
    '    }',
    '    .vcp-tess-face { position: absolute; width: 100px; height: 100px; }',
    '    @keyframes vcpTessRotate {',
    '      0% { transform: rotateX(0deg) rotateY(0deg); }',
    '      100% { transform: rotateX(360deg) rotateY(720deg); }',
    '    }',
    '  </style>',
    '  <div class="vcp-tess-viewport">',
    '    <div class="vcp-tess-cube">',
    '      <div class="vcp-tess-face"></div>',
    '    </div>',
    '  </div>',
    '</div>',
].join('\n');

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

async function createRendererFixture(messageContent, appearanceProfile = null, executeScripts = false, overrides = {}) {
    const dom = new JSDOM(
        '<!doctype html><html><head></head><body><div class="chat-messages-container"><div id="chat"></div></div></body></html>',
        {
            url: 'https://vcpchat.local/',
            pretendToBeVisual: true,
            ...(executeScripts ? { runScripts: 'dangerously' } : {}),
        },
    );
    const previousGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        MutationObserver: globalThis.MutationObserver,
    };
    if (appearanceProfile) {
        dom.window.document.documentElement.dataset.uiMode = 'next';
        dom.window.VCPAppearance = { getCurrent: () => appearanceProfile };
    }
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.MutationObserver = dom.window.MutationObserver;

    const [{ createStreamProjection }, { createStreamTransientHistory }, { createMessageRenderer }] = await Promise.all([
        import('../modules/renderer/streamManager.js'),
        import('../modules/chat/streamTransientHistory.js'),
        import('../modules/messageRenderer.js'),
    ]);

    const historyRef = createRef([]);
    const selectedRef = createRef({
        id: 'animation-agent',
        type: 'agent',
        name: 'Animation Agent',
        avatarUrl: 'assets/default_avatar.png',
        config: {},
    });
    const topicRef = createRef('animation-topic');
    const settingsRef = createRef({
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
        ...overrides.renderer,
    });
    const root = dom.window.document.getElementById('chat');
    const electronAPI = {
        async getEmoticonLibrary() { return []; },
        onDesktopStatus() { return () => {}; },
        openImageViewer() {},
        showImageContextMenu() {},
        sovitsStop() {},
        async saveAvatarColor() { return { success: true }; },
    };
    renderer.initializeMessageRenderer({
        chatMessagesDiv: root,
        electronAPI,
        chatRepository: repository,
        historyMutationAuthority: {
            async replace(_context, history) {
                historyRef.set([...history]);
                return history;
            },
        },
        transientStreamHistory,
        markedInstance: overrides.marked ?? marked,
        uiHelper: {
            scrollToBottom() {},
            showToastNotification() {},
            ...overrides.uiHelper,
        },
        currentChatHistoryRef: historyRef,
        currentSelectedItemRef: selectedRef,
        currentTopicIdRef: topicRef,
        globalSettingsRef: settingsRef,
        summarizeTopicFromMessages: async () => null,
        handleCreateBranch: async () => null,
        messageCommands: {
            updateSendButtonState() {},
            syncNextUiEmptyStateWithMessages() {},
            handleSendMessage: async () => {},
        },
    });

    const message = {
        id: 'animation-island-message',
        role: 'assistant',
        content: messageContent,
        timestamp: Date.now(),
    };
    historyRef.set([message]);
    const messageItem = await renderer.renderMessage(message, false, true);

    return {
        dom,
        renderer,
        streamProjection,
        messageItem,
        historyRef,
        selectedRef,
        settingsRef,
        root,
        restoreGlobals() {
            globalThis.window = previousGlobals.window;
            globalThis.document = previousGlobals.document;
            globalThis.Node = previousGlobals.Node;
            globalThis.NodeFilter = previousGlobals.NodeFilter;
            globalThis.MutationObserver = previousGlobals.MutationObserver;
        },
    };
}

test('short history defers first-batch math outside the settled viewport', async () => {
    let positioned = false;
    const visibility = createVisibilityStub();
    visibility.isMessageInHotZone = item => {
        assert.equal(positioned, true, 'initial scroll commits before hot-zone checks');
        return item.dataset.messageId === 'math-visible';
    };
    const fixture = await createRendererFixture('initial', null, false, {
        renderer: { visibilityOptimizer: visibility },
        uiHelper: { scrollToBottom(options) { if (options?.immediate) positioned = true; } },
    });
    try {
        fixture.renderer.clearChat();
        fixture.dom.window.katex = require('../vendor/katex.min.js');
        const messages = [
            { id: 'math-offscreen', role: 'assistant', content: 'Old: \\(a^2 + b^2\\)' },
            { id: 'math-visible', role: 'assistant', content: 'New: \\(c^2\\)' },
        ];
        fixture.historyRef.set(messages);
        await fixture.renderer.renderHistory(messages);
        const [old, latest] = [...fixture.root.querySelectorAll('.message-item')];
        assert.equal(old.dataset.vcpHeavyPending, 'true');
        assert.equal(old.querySelectorAll('.katex').length, 0);
        assert.equal(latest.querySelectorAll('.katex').length, 1);
        await Promise.all([old._vcp_activateHeavy(), old._vcp_activateHeavy()]);
        assert.equal(old.dataset.vcpHeavyPending, undefined);
        assert.equal(old.dataset.vcpHeavyActivated, 'true');
        assert.equal(old.querySelectorAll('.katex').length, 1);
    } finally { await disposeFixture(fixture); }
});
async function disposeFixture(fixture) {
    try {
        fixture.renderer.disposeRendererResources();
        await fixture.streamProjection.dispose();
    } finally {
        fixture.restoreGlobals();
        fixture.dom.window.close();
    }
}

function assertScopedAnimationIsland(fixture, expectations) {
    const { dom, messageItem } = fixture;
    assert.ok(messageItem, 'assistant message must render');
    assert.ok(messageItem.id, 'assistant message must own a CSS scope id');
    assert.equal(
        messageItem.dataset.vcpScopedStyleState,
        'active',
        'the real island stylesheet must be accepted and injected',
    );

    const styleElement = dom.window.document.head.querySelector(
        `style[data-vcp-scope-id="${messageItem.id}"]`,
    );
    assert.ok(styleElement, 'message-scoped stylesheet must exist in the owner document');
    assert.match(
        styleElement.textContent,
        new RegExp(`#${messageItem.id}\\s+\\.${expectations.animatedClass}`),
        'the scoped stylesheet must contain a selector for the animated node',
    );
    assert.match(styleElement.textContent, new RegExp(`@keyframes\\s+${expectations.keyframes}`));
    assert.doesNotMatch(
        styleElement.textContent,
        /标签依然内敛|代码字面量|不能进入 HTML\/CSS 扫描/,
        'prose surrounding inline code must never be consumed as CSS',
    );

    const island = messageItem.querySelector(`.${expectations.rootClass}`);
    const animated = messageItem.querySelector(`.${expectations.animatedClass}`);
    assert.ok(island, 'animation island DOM must survive Markdown rendering');
    assert.ok(animated, 'animated class node must survive Markdown rendering');
    assert.equal(
        animated.closest('.message-item'),
        messageItem,
        'animated node must remain under the same scope root',
    );

    const computed = dom.window.getComputedStyle(animated);
    assert.equal(computed.width, expectations.width);
    assert.match(
        computed.animationName || computed.animation,
        new RegExp(expectations.keyframes),
        'scoped stylesheet must apply its animation declaration to the final DOM',
    );
}

test('black-hole island survives a preceding inline `<style>` code literal', async () => {
    const fixture = await createRendererFixture(BLACK_HOLE_FIXTURE);
    try {
        assertScopedAnimationIsland(fixture, {
            rootClass: 'vcp-bh-container',
            animatedClass: 'vcp-bh-disk-outer',
            keyframes: 'vcpBhSpinOuter',
            width: '180px',
        });
    } finally {
        await disposeFixture(fixture);
    }
});

test('tesseract island survives preceding inline HTML tag literals', async () => {
    const fixture = await createRendererFixture(TESSERACT_FIXTURE);
    try {
        assertScopedAnimationIsland(fixture, {
            rootClass: 'vcp-tess-container',
            animatedClass: 'vcp-tess-cube',
            keyframes: 'vcpTessRotate',
            width: '100px',
        });
    } finally {
        await disposeFixture(fixture);
    }
});

test('multiple nested style elements survive comment literals and tool-payload style mentions', async () => {
    const content = [
        '<div class="nested-root">',
        '  <style>',
        '    .nested-root { --accent: #00f0ff; }',
        '    .nested-root .grid { display: grid; }',
        '  </style>',
        '  <div class="grid">',
        '    <!-- child A owns an independent <style> tag -->',
        '    <div class="child-a">',
        '      <style>',
        '        .child-a .ring { width: 90px; animation: nestedSpin 3s linear infinite; }',
        '        @keyframes nestedSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
        '      </style>',
        '      <div class="ring"></div>',
        '    </div>',
        '    <!-- child B owns another independent <style> tag -->',
        '    <div class="child-b">',
        '      <style>',
        '        .child-b .bar { height: 70px; animation: signalWave 1s ease-in-out infinite alternate; }',
        '        @keyframes signalWave { from { filter: brightness(.8); } to { filter: brightness(1.3); } }',
        '      </style>',
        '      <div class="bar"></div>',
        '    </div>',
        '  </div>',
        '</div>',
        '',
        '<<<[TOOL_REQUEST]>>>',
        'tool_name:「始」DailyNote「末」,',
        'Content:「始ESCAPE」说明文字中的 `<style>` 与真实 HTML 注释中的 <style> 都不能参与 CSS 提取。「末ESCAPE」',
        '<<<[END_TOOL_REQUEST]>>>',
    ].join('\n');

    const fixture = await createRendererFixture(content);
    try {
        const { dom, messageItem } = fixture;
        assert.equal(messageItem.dataset.vcpScopedStyleState, 'active');

        const styleElement = dom.window.document.head.querySelector(
            `style[data-vcp-scope-id="${messageItem.id}"]`,
        );
        assert.ok(styleElement, 'all real nested styles must merge into one owned scoped sheet');
        assert.match(styleElement.textContent, new RegExp(`#${messageItem.id}\\s+\\.nested-root`));
        assert.match(styleElement.textContent, new RegExp(`#${messageItem.id}\\s+\\.child-a \\.ring`));
        assert.match(styleElement.textContent, new RegExp(`#${messageItem.id}\\s+\\.child-b \\.bar`));
        assert.match(styleElement.textContent, /@keyframes\s+nestedSpin/);
        assert.match(styleElement.textContent, /@keyframes\s+signalWave/);
        assert.doesNotMatch(
            styleElement.textContent,
            /child A owns|child B owns|说明文字/,
            'comment and tool payload literals must never leak into extracted CSS',
        );
        assert.ok(messageItem.querySelector('.child-a .ring'));
        assert.ok(messageItem.querySelector('.child-b .bar'));
    } finally {
        await disposeFixture(fixture);
    }
});

test('message media is manual-only and old players unload on redraw and topic clear', async () => {
    const fixture = await createRendererFixture('<audio controls autoplay loop src="song.mp3"></audio><video autoplay loop src="clip.mp4"></video>');
    const { dom, renderer, messageItem } = fixture;
    const prototype = dom.window.HTMLMediaElement.prototype;
    const previousPause = prototype.pause;
    const previousLoad = prototype.load;
    prototype.pause = function () { this._testPaused = true; };
    prototype.load = function () { this._testUnloaded = true; };
    try {
        for (const media of messageItem.querySelectorAll('audio, video')) {
            assert.equal(media.autoplay, false, 'first synchronous projection must not autoplay');
            assert.equal(media.loop, false);
        }
        await new Promise(resolve => dom.window.setTimeout(resolve, 50));
        const oldAudio = messageItem.querySelector('audio');
        const oldVideo = messageItem.querySelector('video');
        const oldPlayer = messageItem.querySelector('.vcp-audio-player');
        assert.ok(oldPlayer, 'audio controls must be enhanced');
        renderer.updateMessageContent('animation-island-message', '<video controls src="next.mp4"></video>');
        assert.equal(oldAudio._testPaused, true);
        assert.equal(oldAudio._testUnloaded, true);
        assert.equal(oldAudio.hasAttribute('src'), false);
        assert.equal(oldVideo.hasAttribute('src'), false);
        assert.equal(oldPlayer._vcpAudioCleanup, undefined);
        const nextVideo = messageItem.querySelector('video');
        renderer.clearChat();
        assert.equal(nextVideo._testPaused, true);
        assert.equal(nextVideo._testUnloaded, true);
        assert.equal(nextVideo.hasAttribute('src'), false);
        assert.equal(messageItem.isConnected, false);
    } finally {
        prototype.pause = previousPause;
        prototype.load = previousLoad;
        await disposeFixture(fixture);
    }
});

test('initial production renderer reads the saved tool mode from its owner realm', async () => {
    const fixture = await createRendererFixture([
        '<<<[TOOL_REQUEST]>>>',
        'tool_name:「始」ProjectForge「末」',
        'command:「始」GetCode「末」',
        'path:「始」demo/index.html「末」',
        '<<<[END_TOOL_REQUEST]>>>',
    ].join('\n'), {toolPresentation:'compact', toolExpansion:'none'});
    try {
        await new Promise(resolve => fixture.dom.window.requestAnimationFrame(resolve));
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 0));
        const button = fixture.messageItem.querySelector('.vcp-tool-row-toggle');
        assert.ok(button, 'saved compact mode must apply on initial rendering without a preview event');
        assert.match(button.textContent, /读取源码/);
        assert.equal(button.getAttribute('aria-expanded'), 'false');
    } finally {
        await disposeFixture(fixture);
    }
});

test('initial postprocessing and heavy activation preserve mounted content and expanded tools', async () => {
    const fixture = await createRendererFixture([
        '[[VCP调用结果信息汇总:',
        '- 工具名称: Demo',
        '- 返回内容: ' + Array.from({ length: 150 }, (_, i) => `line-${i} ${'x'.repeat(400)}`).join('\n'),
        'VCP调用结果结束]]',
        '<div class="identity-probe">keep</div>',
    ].join('\n'));
    try {
        const probe = fixture.messageItem.querySelector('.identity-probe');
        assert.ok(probe);
        const bubble = fixture.messageItem.querySelector('.vcp-tool-result-bubble');
        bubble.querySelector('.vcp-tool-result-header').click();
        const notice = bubble.querySelector('.vcp-tool-result-truncated-notice');
        assert.ok(notice, 'large result must register an expand-all cache entry');
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 60));
        await fixture.messageItem._vcp_activateHeavy();
        assert.equal(fixture.messageItem.querySelector('.identity-probe'), probe);
        assert.equal(fixture.messageItem.querySelector('.vcp-tool-result-bubble'), bubble);
        assert.ok(bubble.classList.contains('expanded'));
        notice.click();
        assert.equal(bubble.querySelector('.vcp-tool-result-truncated-notice'), null);
        assert.match(bubble.textContent, /line-149/);
    } finally {
        await disposeFixture(fixture);
    }
});

test('stable stream CSS is regenerated for a recreated message scope', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic',
            streamOperationId: 'scope-operation',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        fixture.streamProjection.appendStreamChunk(message.id, {
            content: '<div class="scope-test"><style>.scope-test { width: 123px; }</style>stable</div>',
        }, message, 'scope-operation');
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        const oldScope = fixture.messageItem.id;
        assert.match(fixture.dom.window.document.head.textContent, new RegExp(`#${oldScope}`));
        fixture.renderer.clearChat();
        await fixture.streamProjection.reconcileConversation({
            itemType: 'agent', itemId: 'animation-agent', topicId: 'animation-topic',
        });
        const rebuilt = fixture.root.querySelector('.message-item');
        assert.ok(rebuilt);
        assert.notEqual(rebuilt.id, oldScope);
        const sheet = fixture.dom.window.document.head.querySelector(`style[data-vcp-scope-id="${rebuilt.id}"]`);
        assert.ok(sheet);
        assert.match(sheet.textContent, new RegExp(`#${rebuilt.id}`));
        assert.doesNotMatch(sheet.textContent, new RegExp(`#${oldScope}`));
        assert.equal(fixture.dom.window.getComputedStyle(rebuilt.querySelector('.scope-test')).width, '123px');
    } finally {
        await disposeFixture(fixture);
    }
});


test('new stable CSS is published even when the rendered tail remains empty', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'stable-css',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        for (const [name, width] of [['first-rule', 111], ['second-rule', 222]]) {
            fixture.streamProjection.appendStreamChunk(message.id, {
                content: `<style>.${name} { width: ${width}px; }</style>`,
            }, message, 'stable-css');
            await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 90));
        }
        const sheet = fixture.dom.window.document.head.querySelector(`style[data-vcp-scope-id="${fixture.messageItem.id}"]`);
        assert.match(sheet.textContent, /first-rule/);
        assert.match(sheet.textContent, /second-rule/);
        assert.equal(fixture.messageItem.querySelector('.vcp-stream-tail-root').textContent, '');
    } finally { await disposeFixture(fixture); }
});

test('discarded history snapshot releases its scoped styles and lazy tool data', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        const message = {
            id: 'collision-resource', role: 'assistant', timestamp: 1,
            content: '<style>.collision { width: 2px; }</style>\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」\n<<<[END_TOOL_REQUEST]>>>',
        };
        const batch = fixture.renderer.renderMessageBatch([message]);
        // Batch snapshots are built synchronously but committed in the next animation frame.
        await Promise.resolve();
        const live = await fixture.renderer.renderMessage(message);
        await batch;
        assert.equal(fixture.root.querySelectorAll('[data-message-id="collision-resource"]').length, 1);
        assert.equal(fixture.root.querySelector('[data-message-id="collision-resource"]'), live);
        const sheets = [...fixture.dom.window.document.head.querySelectorAll('style[data-vcp-scope-id]')];
        assert.equal(sheets.length, 1);
        assert.equal(sheets[0].dataset.vcpScopeId, live.id);
        assert.equal(fixture.renderer.getLazyToolStats().entries, 1);
        live.querySelector('.vcp-tool-summary').click();
        assert.match(live.querySelector('.vcp-tool-details').textContent, /Demo/);
    } finally { await disposeFixture(fixture); }
});

test('style-looking code, comments and tool payloads stay sealed across stream fragments', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'sealed-css',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        for (const content of [
            '~~~html\n<style>.evil { width: 999px; }</style>\n',
            '~~~\n\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」\ntext:「始ESCAPE」<style>.evil2 { width: 999px; }</style>',
            '「末ESCAPE」\n<<<[END_TOOL_REQUEST]>>>\n\n<!-- <style>.evil3 { width: 999px; }</style> -->\n',
            '<style>.safe { width: 12px; }</style>',
        ]) {
            fixture.streamProjection.appendStreamChunk(message.id, { content }, message, 'sealed-css');
            await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 80));
            assert.doesNotMatch(fixture.dom.window.document.head.textContent, /\.evil/);
        }
        assert.match(fixture.dom.window.document.head.textContent, /\.safe/);
    } finally { await disposeFixture(fixture); }
});


test('an unclosed style in an interrupted reply never reaches the window', async () => {
    const cut = '<div class="card">\n<style>\n.sidebar { width: 7px; }\n.card { height: 12px; }\n.late { color: re';
    const finalFixture = await createRendererFixture('');
    try {
        const item = await finalFixture.renderer.renderMessage({ id: 'cut-final', role: 'assistant', timestamp: 1, content: cut });
        assert.equal(item.querySelectorAll('style').length, 0);
        const sheets = [...finalFixture.dom.window.document.querySelectorAll('style')].filter(node => /\.card/.test(node.textContent));
        assert.equal(sheets.length, 1);
        // 截断前已写完的规则保留，但只对本条消息生效。
        assert.equal(sheets[0].dataset.vcpScopeId, item.id);
        assert.match(sheets[0].textContent, new RegExp(`#${item.id} \\.card`));
        assert.doesNotMatch(sheets[0].textContent, /(^|})\s*\.sidebar/);
    } finally { await disposeFixture(finalFixture); }

    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'cut-css',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        for (const content of [cut, 'd; }\n.more { width: 3px; }']) {
            fixture.streamProjection.appendStreamChunk(message.id, { content }, message, 'cut-css');
            await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 90));
            assert.equal(fixture.messageItem.querySelectorAll('style').length, 0);
        }
    } finally { await disposeFixture(fixture); }
});


test('an interrupted tool request stays payload in the final render', async () => {
    const request = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」,\ncontent:「始」\n<!doctype html>\n<html>\n<style>\nbody{display:flex}\n\nbutton{padding:9px}\n</style>\n<<<[ROLE_DIVIDE_USER]>>>\n\n> [!WARNING]\n> **流式响应中断**: 示例\n<style>\nbody{display:flex}\n</style>\n<aside id="leaked">viewer $a$ and $b$</aside>\n<script>const x = ';
    const warning = '\n\n> [!WARNING]\n> **流式响应中断**: 连接断开。已保存已接收的部分内容。';
    const receipt = '\n[[VCP调用结果信息汇总:\n- 工具名称: Demo\n- 返回内容: ok\nVCP调用结果结束]]\n\n后续正文';
    for (const [tail, kept] of [['', 'before'], ['「末」', 'before'], [warning, '连接断开'], [receipt, '后续正文']]) {
        const fixture = await createRendererFixture('');
        try {
            const { document } = fixture.dom.window;
            const item = await fixture.renderer.renderMessage({ id: 'cut-request', role: 'assistant', timestamp: 1, content: `before\n\n${request}${tail}` });
            assert.equal(item.querySelectorAll('style, script, #leaked').length, 0, tail);
            assert.equal([...document.querySelectorAll('style')].filter(node => /display:\s*flex|padding:\s*9px/.test(node.textContent)).length, 0, tail);
            const sealed = item.querySelector('pre.vcp-stream-tool-request-sealed');
            assert.match(sealed.textContent, /<aside id="leaked">viewer \$a\$ and \$b\$<\/aside>/);
            assert.ok(item.textContent.includes('before') && item.textContent.includes(kept), tail);
            assert.equal(sealed.textContent.includes(kept), false, tail);
        } finally { await disposeFixture(fixture); }
    }
});


test('unclosed receipts and thought chains keep their styles off the window', async () => {
    const css = '<style>\nbody{display:flex}\n</style>\n<aside id="leaked">x</aside>';
    const warning = '\n\n> [!WARNING]\n> **流式响应中断**: 连接断开。';
    for (const [content, sealed] of [
        [`before\n\n[[VCP调用结果信息汇总:\n- 工具名称: Demo\n- 返回内容: ${css}${warning}`, true],
        [`before\n\n[--- VCP元思考链: "a" ---]\n${css}${warning}`, false],
        [`<think>\nbefore\n${css}${warning}`, false],
    ]) {
        const fixture = await createRendererFixture('');
        try {
            const item = await fixture.renderer.renderMessage({ id: 'cut-block', role: 'assistant', timestamp: 1, content });
            assert.equal(item.querySelectorAll('style').length, 0, content);
            for (const node of fixture.dom.window.document.querySelectorAll('style')) {
                assert.doesNotMatch(node.textContent, /(^|})\s*body\s*\{\s*display:\s*flex/, content);
            }
            assert.equal(!!item.querySelector('pre.vcp-stream-tool-result-sealed'), sealed);
            assert.match(item.textContent, /before[\s\S]*流式响应中断/);
        } finally { await disposeFixture(fixture); }
    }
});


const LEAK = {
    open: '<<<[TOOL_REQUEST]>>>',
    request: '<<<[TOOL_REQUEST]>>>\ncontent:「始」\n',
    demo: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」\n<<<[END_TOOL_REQUEST]>>>\n',
    receipt: '[[VCP调用结果信息汇总:\n',
    receiptEnd: 'VCP调用结果结束]]',
    css: '<style>body{display:flex}</style>',
    aside: '<aside id="probe">P</aside>',
    warning: '\n\n> [!WARNING]\n> **流式响应中断**: 连接断开。已保存已接收的部分内容。',
};

/** 首次渲染、历史重渲染（两遍）各看一次；宿主 body 的计算样式始终不变。 */
async function renderIsolated(content, check) {
    const fixture = await createRendererFixture('');
    const { window } = fixture.dom;
    const verify = (item, phase) => {
        assert.equal(window.getComputedStyle(window.document.body).display, 'block', `${phase}: ${content.slice(0, 200)}`);
        assert.equal(item.querySelectorAll('.md-content style').length, 0, `${phase}: ${content.slice(0, 200)}`);
        check?.(item, window.document, phase);
    };
    try {
        verify(await fixture.renderer.renderMessage({ id: 'isolated', role: 'assistant', timestamp: 1, content }), 'final');
        fixture.renderer.clearChat();
        const history = [{ id: 'isolated-history', role: 'assistant', timestamp: 1, content }];
        fixture.historyRef.set(history);
        for (let round = 0; round < 2; round++) await fixture.renderer.renderHistory(history);
        verify(fixture.root.querySelector('.message-item'), 'history');
    } finally { await disposeFixture(fixture); }
}

async function streamIsolated(chunks, check) {
    const fixture = await createRendererFixture('');
    const { window } = fixture.dom;
    const verify = phase => {
        assert.equal(window.getComputedStyle(window.document.body).display, 'block', `${phase}: ${chunks.join('')}`);
        assert.equal(fixture.messageItem.querySelectorAll('.md-content style').length, 0, `${phase}: ${chunks.join('')}`);
        check?.(fixture.messageItem, window.document, phase);
    };
    try {
        const message = await startIslandStream(fixture, 'isolated-stream');
        for (const chunk of chunks) {
            await appendIslandChunk(fixture, message, chunk);
            verify('stream');
        }
        await finishIslandStream(fixture, message, chunks.join(''));
        verify('terminal');
    } finally { await disposeFixture(fixture); }
}

const messageCss = document => [...document.querySelectorAll('style[data-vcp-scope-id]')].map(node => node.textContent).join('\n');

test('interrupted tool payloads are sealed up to a real boundary only', async () => {
    const { request, demo, receipt, receiptEnd, css, aside, warning } = LEAK;
    const result = `${receipt}ok\n${receiptEnd}\n`;
    for (const [content, expected] of [
        [request + css, { sealed: 1 }],
        [`${request}${css}「末」`, { sealed: 1 }],
        [demo.repeat(8) + request + css + aside, { sealed: 1, requests: 8 }],
        [`${request}<<<[ROLE_DIVIDE_\n${css}`, { sealed: 1 }],
        [`${request}<<<[END_ROLE_DIVIDE_USER]>>>\n${css}`, { sealed: 1 }],
        [`${request}<!--VCP_TOOL_RESULT_0-->\n${css}`, { sealed: 1 }],
        [`${request}<think>\na\n</think>\n${css}`, { sealed: 1, text: '<think>\na\n</think>' }],
        [`${request}\n> [!WARNING]\n> **流式响应中断**\n${css}`, { sealed: 1 }],
        [`${request}${result}\n\n**after**`, { sealed: 1, results: 1, strong: 'after' }],
        [request + result + request + css, { sealed: 2, results: 1 }],
        [request + css + warning, { sealed: 1, strong: '流式响应中断' }],
        [request + css + warning.replace(/\n/g, '\r\n'), { sealed: 1, strong: '流式响应中断' }],
        [receipt + css + aside, { sealed: 1 }],
    ]) {
        await renderIsolated(content, item => {
            assert.equal(item.querySelectorAll('pre[class*="-sealed"]').length, expected.sealed, content);
            assert.equal(item.querySelectorAll('.vcp-tool-use-bubble').length, expected.requests || 0, content);
            assert.equal(item.querySelectorAll('.vcp-tool-result-bubble').length, expected.results || 0, content);
            assert.equal([...item.querySelectorAll('.md-content strong')].map(node => node.textContent).join(), expected.strong || '', content);
            assert.equal(item.querySelectorAll('#probe').length, 0, content);
            if (expected.text) assert.ok(item.querySelector('[class*="-sealed"]').textContent.includes(expected.text), content);
        });
    }
});

test('merely mentioning a protocol marker does not seal the prose after it', async () => {
    const { open, receipt } = LEAK;
    const after = '\n\n**after**';
    for (const [content, selector] of [
        [`\`foo\n${open} x\`${after}`, 'code'],
        [`> \`\`\`\n> ${open}\n> \`\`\`${after}`, 'blockquote pre code'],
        [`> \`\`\`\n> ${open}\n> tool_name:「始」Demo「末」\n> \`\`\`${after}`, 'blockquote pre code'],
        [`    ${open}\n${after}`, 'pre code'],
        [`<think>${open}</think>${after}`, '.md-content'],
        [`${open}${after}`, '.md-content'],
        [`\`\`\`\n${receipt}\`\`\`${after}`, 'pre code'],
    ]) {
        await renderIsolated(content, item => {
            assert.equal(item.querySelectorAll('[class*="-sealed"]').length, 0, content);
            assert.equal([...item.querySelectorAll('.md-content strong')].map(node => node.textContent).join(), 'after', content);
            assert.match(item.querySelector(selector).textContent, content.includes(open) ? /TOOL_REQUEST/ : /VCP调用结果信息汇总/);
        });
    }
});

test('an unclosed style keeps the line boundary and the interruption notice after it', async () => {
    const { receipt, receiptEnd, css, warning } = LEAK;
    for (const payload of [css, 'ok']) {
        await renderIsolated(`<style>p{}\n${receipt}${payload}\n${receiptEnd}`, item =>
            assert.equal(item.querySelectorAll('.vcp-tool-result-bubble').length, 1));
    }
    for (const notice of [warning, warning.replace(/\n/g, '\r\n')]) {
        await renderIsolated(`<style>.cut{width:7px}${notice}`, (item, document) => {
            assert.equal(item.querySelector('.md-content blockquote strong').textContent, '流式响应中断');
            assert.match(messageCss(document), new RegExp(`#${item.id} \\.cut`));
            assert.doesNotMatch(messageCss(document), /流式响应中断/);
        });
    }
});

test('styles that only appear after Markdown compilation are scoped to their message', async () => {
    const { open, css } = LEAK;
    const inputs = [`<div>\n\`${css}\`\n</div>`, `<div>\n\`\`\`html\n${css}\n\`\`\`\n</div>`, `${open}\`\n${css}`, `<think>\n${css}`, `<think>\n<think>\n${css}`];
    for (const content of inputs) {
        await renderIsolated(content, (item, document) =>
            assert.match(messageCss(document), new RegExp(`#${item.id}\\s*\\{\\s*display:\\s*flex`), content));
    }
    // 模板里 noscript 会解析出节点，写进页面后是纯文本：不能借两次解析的差异重新拼出 style。
    await renderIsolated(`<div>\n\`${css}\`\n<noscript><p title="</noscript>${css}">x</p></noscript>\n</div>`);
    // 代码里的文字不是样式，也不受影响。
    await renderIsolated(`\`${css}\`\n\n\`\`\`html\n${css}\n\`\`\``, (item, document) => {
        assert.equal(messageCss(document), '');
        assert.equal(item.querySelector('.md-content p code').textContent, css);
        assert.ok(item.querySelector('.md-content pre').textContent.includes(css));
    });
});

test('late-scoped styles keep the extracted rules and leave with an edit', async () => {
    const fixture = await createRendererFixture('');
    try {
        const { document } = fixture.dom.window;
        const message = { id: 'stray-edit', role: 'assistant', timestamp: 1,
            content: '<style>.kept{width:7px}</style>\n\n<div>\n`<style>.stray{width:9px}</style>`\n</div>' };
        fixture.historyRef.set([message]);
        const item = await fixture.renderer.renderMessage(message);
        assert.match(messageCss(document), new RegExp(`#${item.id} \\.kept`));
        assert.match(messageCss(document), new RegExp(`#${item.id} \\.stray`));
        fixture.renderer.updateMessageContent(message.id, '<style>.kept{width:8px}</style>\n\nedited');
        assert.match(messageCss(document), /\.kept\{width:8px\}/);
        assert.doesNotMatch(messageCss(document), /\.stray/);
    } finally { await disposeFixture(fixture); }
});

test('stream frames never let payload or compiled styles reach the window', async () => {
    const { open, request, receipt, receiptEnd, css, warning } = LEAK;
    const role = '<<<[END_ROLE_DIVIDE_USER]>>>\n';
    for (const chunks of [
        [request + role + css], [request + role, css],
        ['<style>p{}\n', `${receipt}${css}\n${receiptEnd}`],
        [`<div>\n\`${css}`, '`\n</div>'], [`<div>\n\`${css}\`\n</div>\n\n`, 'next\n\n'],
        [`${open}\``, `\n${css}`],
        ['<style>p{}', warning],
        [receipt, css], ['<think>\n', css],
    ]) await streamIsolated(chunks);
});

test('many unfinished requests are sealed without recursion', async () => {
    const { createContentPipeline } = await import('../modules/renderer/contentPipeline.js');
    const { replaceToolRequestBlocks } = await import('../modules/renderer/toolRequestScanner.js');
    const passthrough = text => text;
    const pipeline = createContentPipeline({
        escapeHtml: passthrough, processStartEndMarkers: passthrough, fixEmoticonUrlsInMarkdown: passthrough,
        deIndentMisinterpretedCodeBlocks: passthrough, deIndentHtml: passthrough, applyContentProcessors: passthrough,
        transformSpecialBlocks: passthrough, ensureHtmlFenced: passthrough, transformMermaidPlaceholders: passthrough,
        transformFlowlockBlocks: passthrough, getToolResultRegex: () => /$^/, replaceToolRequestBlocks,
    });
    const unit = `${LEAK.request}${LEAK.receipt}ok\n${LEAK.receiptEnd}\n`;
    const { text, state } = pipeline.process(unit.repeat(12000));
    assert.equal(state.placeholders.references(text, 'script').length, 12000);
    assert.equal(state.placeholders.references(text, 'result').length, 12000);
});


test('shared code domains preserve dollar literals while normalizing only safe prose math', async () => {
    const fixture = await createRendererFixture([
        '~~~text',
        '    $x$ and $$ literal',
        '~~~',
        '',
        '````text',
        '```',
        '$y$',
        '````',
        '',
        'inline `$z$` remains code.',
        '',
        'price $19.99',
        'next line $29.99',
        '',
        'safe $a+b$',
    ].join('\n'));
    try {
        const code = [...fixture.messageItem.querySelectorAll('code')].map(node => node.textContent).join('\n');
        assert.match(code, /\$x\$/);
        assert.match(code, /\$y\$/);
        assert.match(code, /\$z\$/);
        assert.match(fixture.messageItem.textContent, /price \$19\.99/);
        assert.match(fixture.messageItem.textContent, /next line \$29\.99/);
        assert.match(fixture.messageItem.textContent, /\\\(a\+b\\\)/);
        assert.doesNotMatch(fixture.messageItem.innerHTML, /LATEX_BLOCK_|CODEFENCE_FOR_LATEX_|VCP_CODE_BLOCK_PLACEHOLDER_/);
    } finally { await disposeFixture(fixture); }
});


test('canvas island script remains valid JavaScript across blank lines and comparison operators', async () => {
    const script = `
    (() => {
      const canvas = container.querySelector('.v5t-canvas');
      if (!canvas) return;

      const modes = [{ speed: 0.055, amp: 0.34 }];
      let phase = 0;

      // 双谐波拓扑线
      for (let x = 0; x &lt;= 480; x += 3) {
        const t = (x / 480) * Math.PI * 4;
        phase += Math.sin(t) * modes[0].amp;
      }
      canvas.dataset.phase = String(phase);
    })();
  `.replace('&lt;', '<');
    const fixture = await createRendererFixture(`<div class="v5t-osc-box">
  <style>.v5t-canvas { height: 76px; }</style>
  <div class="v5t-osc-head"><button type="button">mode</button></div>
  <canvas class="v5t-canvas"></canvas>
  <script>${script}</script>
</div>`);
    try {
        const rendered = fixture.messageItem.querySelector('script')?.textContent;
        assert.ok(rendered);
        assert.doesNotThrow(() => new Function('container', rendered), rendered);
        assert.equal(rendered.trim(), script.trim(), 'render pipeline must not rewrite script source');
    } finally { await disposeFixture(fixture); }
});


test('active stream tool payloads remain expandable after chat DOM recreation', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '思考中', isThinking: true,
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'tool-restore',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        fixture.streamProjection.appendStreamChunk(message.id, { content: [
            '<<<[TOOL_REQUEST]>>>',
            'tool_name:「始」Demo「末」',
            'query:「始」restored-request「末」',
            '<<<[END_TOOL_REQUEST]>>>',
            '',
            '[[VCP调用结果信息汇总:',
            '- 工具名称: Demo',
            '- 返回内容: ' + Array.from({ length: 150 }, (_, i) => `restored-${i} ${'x'.repeat(400)}`).join('\n'),
            'VCP调用结果结束]]',
            '\n<<<[END_ROLE_DIVIDE_USER]>>>\n',
        ].join('\n') }, message, 'tool-restore');
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        fixture.renderer.clearChat();
        await fixture.streamProjection.reconcileConversation({
            itemType: 'agent', itemId: 'animation-agent', topicId: 'animation-topic',
        });
        const rebuilt = fixture.root.querySelector('.message-item');
        assert.ok(rebuilt);
        assert.equal(rebuilt.classList.contains('thinking'), false);
        const request = rebuilt.querySelector('.vcp-tool-use-bubble');
        assert.ok(request);
        request.querySelector('.vcp-tool-summary').click();
        assert.match(request.textContent, /restored-request/);
        const result = rebuilt.querySelector('.vcp-tool-result-bubble');
        result.querySelector('.vcp-tool-result-header').click();
        const notice = result.querySelector('.vcp-tool-result-truncated-notice');
        assert.ok(notice);
        notice.click();
        assert.match(result.textContent, /restored-149/);
    } finally { await disposeFixture(fixture); }
});


test('stream projection accumulates desktop-filtered text rather than the raw push payload', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'desktop-filter',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        for (const content of ['before<<<[DESK', 'TOP_PUSH]>>><div>desktop-only</div>', '<<<[DESKTOP_PUSH_END]>>>after']) {
            fixture.streamProjection.appendStreamChunk(message.id, { content }, message, 'desktop-filter');
        }
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 80));
        const snapshots = fixture.streamProjection.snapshotConversation({
            itemType: 'agent', itemId: 'animation-agent', topicId: 'animation-topic',
        });
        assert.equal(snapshots[0].accumulatedText, 'beforeafter');
        assert.doesNotMatch(fixture.messageItem.textContent, /desktop-only|DESKTOP_PUSH/);
    } finally { await disposeFixture(fixture); }
});


test('script template literals are restored inside sealed payloads before delayed drawing', async () => {
    const script = [
        'const node = container.querySelector(".template-probe");',
        'const title = `动画 ${1 + 2}`;',
        'function draw(timestamp) {',
        '  const nested = `rgb(${Math.round(timestamp / 10)}, ${`2${3}`}, 4)`;',
        '  node.dataset.color = nested;',
        '  node.textContent = `${title}: ${timestamp >= 1000 ? `仍在运行 ${timestamp}` : "启动"}`;',
        '  if (timestamp < 1100) requestAnimationFrame(draw);',
        '}',
        'requestAnimationFrame(draw);',
    ].join('\n');
    const fixture = await createRendererFixture(
        '<div><span class="template-probe"></span><script>' + script + '</script></div>');
    try {
        const rendered = fixture.messageItem.querySelector('script')?.textContent;
        assert.equal(rendered, script, 'sealed executable source must not retain Markdown code tokens');
        assert.doesNotMatch(rendered, /__VCP_CODE_BLOCK_PLACEHOLDER_\d+__/);
        const callbacks = [];
        new Function('container', 'requestAnimationFrame', rendered)(
            fixture.messageItem, callback => callbacks.push(callback));
        for (const timestamp of [16, 500, 1000, 1100]) {
            assert.equal(callbacks.length, 1);
            assert.doesNotThrow(() => callbacks.shift()(timestamp));
        }
        const node = fixture.messageItem.querySelector('.template-probe');
        assert.equal(node.textContent, '动画 3: 仍在运行 1100');
        assert.equal(node.dataset.color, 'rgb(110, 23, 4)');
        assert.equal(callbacks.length, 0);
    } finally { await disposeFixture(fixture); }
});


test('rendered animation executes template literals after one second without losing later frames', async () => {
    const script = [
        'const output = container.querySelector(".late-template");',
        'setTimeout(() => {',
        '  let frameCount = 0;',
        '  function draw() {',
        '    output.textContent = `延迟动画 ${++frameCount}`;',
        '    if (frameCount < 3) window.requestAnimationFrame(draw);',
        '  }',
        '  globalThis.requestAnimationFrame(draw);',
        '}, 1050);',
    ].join('\n');
    const fixture = await createRendererFixture(
        '<div><span class="late-template">等待</span><script>' + script + '</script></div>', null, true);
    try {
        const errors = [];
        fixture.dom.window.addEventListener('error', event => errors.push(event.error || event.message));
        await fixture.messageItem._vcp_activateHeavy();
        await new Promise(resolve => setTimeout(resolve, 1200));
        assert.equal(fixture.messageItem.querySelector('.late-template').textContent, '延迟动画 3');
        assert.deepEqual(errors, []);
        assert.doesNotMatch(fixture.messageItem.innerHTML, /__VCP_CODE_BLOCK_PLACEHOLDER_\d+__/);
    } finally { await disposeFixture(fixture); }
});


test('cached HTML island reapplies styles to its new scope after topic navigation', async () => {
    const source = '<div class="cache-island"><style>.cache-island { width: 137px; }</style>cached island</div>';
    const fixture = await createRendererFixture(source);
    try {
        const oldScope = fixture.messageItem.id;
        const message = { ...fixture.historyRef.get()[0] };
        const before = fixture.renderer.getRenderHtmlCacheStats();
        assert.equal(before.entries, 1, 'short HTML is eligible for the pure template cache');
        fixture.renderer.clearChat();
        assert.equal(fixture.dom.window.document.head.querySelector('style[data-vcp-scope-id]'), null);
        fixture.historyRef.set([message]);
        const restored = await fixture.renderer.renderMessage(message);
        assert.notEqual(restored.id, oldScope);
        assert.equal(fixture.renderer.getRenderHtmlCacheStats().hits, before.hits + 1);
        const sheet = fixture.dom.window.document.head.querySelector('style[data-vcp-scope-id]');
        assert.equal(sheet.dataset.vcpScopeId, restored.id);
        assert.doesNotMatch(sheet.textContent, new RegExp(`#${oldScope}`));
        assert.equal(fixture.dom.window.getComputedStyle(restored.querySelector('.cache-island')).width, '137px');
        fixture.renderer.updateMessageContent(message.id, '<div class="cache-island">no styles</div>');
        assert.equal(fixture.dom.window.document.head.querySelector('style[data-vcp-scope-id]'), null);
    } finally { await disposeFixture(fixture); }
});

test('cached script templates remount fresh DOM and execute through normal postprocessing', async () => {
    const source = '<div><span class="cache-script">pending</span><script>'
        + 'container.querySelector(".cache-script").textContent = `mounted ${1 + 2}`;'
        + '</script></div>';
    const fixture = await createRendererFixture(source, null, true);
    try {
        await fixture.messageItem._vcp_activateHeavy();
        const oldNode = fixture.messageItem.querySelector('.cache-script');
        assert.equal(oldNode.textContent, 'mounted 3');
        const message = { ...fixture.historyRef.get()[0] };
        fixture.renderer.clearChat();
        fixture.historyRef.set([message]);
        const restored = await fixture.renderer.renderMessage(message);
        assert.equal(fixture.renderer.getRenderHtmlCacheStats().hits, 1);
        const newNode = restored.querySelector('.cache-script');
        assert.notEqual(newNode, oldNode);
        assert.equal(newNode.textContent, 'pending', 'cache stores pre-execution HTML, not mutated DOM');
        await restored._vcp_activateHeavy();
        assert.equal(newNode.textContent, 'mounted 3');
    } finally { await disposeFixture(fixture); }
});


test('stream source replacement retires old stable CSS, DOM and lazy tool leases before canonical terminal render', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'source-revision',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        const original = '<style>.old-rule { width: 999px; }</style>\n'
            + '<<<[TOOL_REQUEST]>>>tool_name:「始」Demo「末」<<<[END_TOOL_REQUEST]>>>';
        fixture.streamProjection.appendStreamChunk(message.id, { content: original }, message, message.streamOperationId);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        assert.equal(fixture.renderer.getLazyToolStats().entries, 1);
        assert.match(fixture.dom.window.document.head.textContent, /old-rule/);
        // Reinitialization with a longer corrected seed is an existing source replacement path.
        const corrected = 'corrected-source '.repeat(20) + '\n\nB\n\nC';
        await fixture.streamProjection.startStreamingMessage({
            ...message, isThinking: true, content: corrected,
        }, fixture.messageItem);
        fixture.streamProjection.appendStreamChunk(message.id, { content: ' tail' }, message, message.streamOperationId);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        assert.doesNotMatch(fixture.messageItem.textContent, /Demo/);
        assert.match(fixture.messageItem.textContent, /corrected-source/);
        assert.doesNotMatch(fixture.dom.window.document.head.textContent, /old-rule/);
        assert.equal(fixture.renderer.getLazyToolStats().entries, 0);
        await fixture.streamProjection.projectStreamTerminal(message.id, 'stop', message, {
            streamOperationId: message.streamOperationId,
            fullResponse: 'canonical shorter final',
        });
        assert.equal(fixture.messageItem.querySelector('.md-content').textContent.trim(), 'canonical shorter final');
        assert.equal(fixture.messageItem.querySelector('.vcp-stream-stable-root'), null);
        assert.equal(fixture.streamProjection.getDiagnostics().contexts, 0);
    } finally { await disposeFixture(fixture); }
});

test('stream inline code cannot inject CSS before closing, while terminal reparse releases orphan delimiters', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'inline-css',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        const content = 'unfinished `<style>.orphan-rule { width: 33px; }</style>';
        fixture.streamProjection.appendStreamChunk(message.id, { content }, message, message.streamOperationId);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        assert.doesNotMatch(fixture.dom.window.document.head.textContent, /orphan-rule/);
        await fixture.streamProjection.projectStreamTerminal(message.id, 'stop', message, {
            streamOperationId: message.streamOperationId, fullResponse: content,
        });
        assert.match(fixture.dom.window.document.head.textContent, /orphan-rule/);
    } finally { await disposeFixture(fixture); }
});


test('a blank-line append releases old inline-protected CSS without requiring a new style marker', async () => {
    const fixture = await createRendererFixture('');
    try {
        const message = {
            id: 'animation-island-message', role: 'assistant', content: '',
            agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: 'released-css',
        };
        await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
        fixture.streamProjection.appendStreamChunk(message.id, {
            content: 'unfinished `<style>.released-rule { width: 37px; }</style>',
        }, message, message.streamOperationId);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        assert.doesNotMatch(fixture.dom.window.document.head.textContent, /released-rule/);
        fixture.streamProjection.appendStreamChunk(message.id, { content: '\n\n' }, message, message.streamOperationId);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        assert.match(fixture.dom.window.document.head.textContent, /released-rule/);
        await fixture.streamProjection.projectStreamTerminal(message.id, 'stop', message, {
            streamOperationId: message.streamOperationId, fullResponse: 'canonical final without CSS',
        });
        assert.doesNotMatch(fixture.dom.window.document.head.textContent, /released-rule/);
        assert.equal(fixture.messageItem.querySelector('.md-content').textContent.trim(), 'canonical final without CSS');
    } finally { await disposeFixture(fixture); }
});


test('body redraw revokes managed callbacks without removing the shell', async () => {
    const fixture = await createRendererFixture('<div><script>setTimeout(() => { window.staleBodyWrites = true; }, 20);</script></div>', null, true);
    try {
        await fixture.messageItem._vcp_activateHeavy();
        const shell = fixture.messageItem;
        fixture.renderer.updateMessageContent('animation-island-message', 'new body');
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(shell.isConnected, true);
        assert.equal(shell.textContent.includes('new body'), true);
        assert.equal(fixture.dom.window.staleBodyWrites, undefined);
    } finally { await disposeFixture(fixture); }
});

test('renderer disposal cancels animation callbacks on retained message DOM', async () => {
    const fixture = await createRendererFixture('<div><script>setInterval(() => { window.staleRendererWrites = true; }, 10);</script></div>', null, true);
    try {
        await fixture.messageItem._vcp_activateHeavy();
        fixture.renderer.disposeRendererResources();
        assert.equal(fixture.messageItem.isConnected, true);
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(fixture.dom.window.staleRendererWrites, undefined);
    } finally { await disposeFixture(fixture); }
});

test('root disposal revokes animation callbacks before replacing its children', async () => {
    const fixture = await createRendererFixture('<div><script>setTimeout(() => { window.staleRootWrites = true; }, 10);</script></div>', null, true);
    try {
        await fixture.messageItem._vcp_activateHeavy();
        await fixture.renderer.disposeRootResources(fixture.root);
        await new Promise(resolve => setTimeout(resolve, 35));
        assert.equal(fixture.root.childElementCount, 0);
        assert.equal(fixture.dom.window.staleRootWrites, undefined);
    } finally { await disposeFixture(fixture); }
});


test('native FC history compiles its text slots in one Worker job and reuses its template', async () => {
    const jobs = [];
    const { Marked } = require('marked');
    const fixture = await createRendererFixture('initial', null, false, {
        marked: new Marked(),
        renderer: {
            createRenderWorker() {
                return {
                    async postMessage({ id, job }) {
                        jobs.push(job);
                        try { this.onmessage?.({ data: { id, result: await compileRenderJob(job) } }); }
                        catch (error) { this.onmessage?.({ data: { id, error: error.message } }); }
                    },
                    terminate() {},
                };
            },
        },
    });
    try {
        const receipt = '<<<[VCP_TOOL_BATCH_START:fc]>>>\n'
            + '[[VCP调用结果信息汇总:\n- 工具名称: Demo\n- 返回内容: result A\nVCP调用结果结束]]\n'
            + '<<<[VCP_TOOL_BATCH_END:fc]>>>';
        const segments = [
            { content: '```js\nopen fence' },
            { tool_calls: [{ id: 'fc-ordered-id', function: { name: 'Demo', arguments: '{"secret":"host-only-arg"}' } }] },
            { content: receipt, receipt: true },
            { content: '## After the receipt' },
        ];
        const message = { id: 'native-fc-history-worker', role: 'assistant', timestamp: 1,
            content: segments.map(segment => segment.content || '').join(''), assistantSegments: segments };
        const open = async (callId = 'fc-ordered-id') => {
            fixture.renderer.clearChat();
            fixture.historyRef.set([message]);
            await fixture.renderer.renderHistory([message]);
            const body = fixture.root.querySelector('.md-content');
            const code = body.querySelector('pre code');
            const call = body.querySelector(`[data-vcp-tool-call-id="${callId}"]`);
            assert.ok(call);
            const heading = body.querySelector('h2');
            assert.match(code.textContent, /open fence/);
            assert.equal(heading.textContent, 'After the receipt');
            const following = fixture.dom.window.Node.DOCUMENT_POSITION_FOLLOWING;
            assert.ok(code.compareDocumentPosition(call) & following);
            assert.ok(call.compareDocumentPosition(heading) & following);
            assert.equal(body.querySelectorAll('[data-vcp-lazy-tool-id]').length, 1);
            assert.equal(fixture.renderer.getLazyToolStats().entries, 1);
        };
        await open();
        assert.equal(fixture.renderer.getRenderWorkerStats().completed, 1);
        assert.equal(jobs.length, 1);
        assert.equal(jobs[0].hosted, true);
        assert.equal(JSON.parse(jobs[0].text)[1], null);
        assert.doesNotMatch(jobs[0].text, /host-only-arg/);
        const hits = fixture.renderer.getRenderHtmlCacheStats().hits;
        await open();
        assert.equal(jobs.length, 1);
        assert.equal(fixture.renderer.getRenderHtmlCacheStats().hits, hits + 1);
        segments[1].tool_calls[0].id = 'fc-replaced-id';
        await open('fc-replaced-id');
        assert.equal(jobs.length, 2);
        assert.equal(fixture.root.querySelector('[data-vcp-tool-call-id="fc-ordered-id"]'), null);
    } finally { await disposeFixture(fixture); }
});
test('history presentation reveals the first batch without waiting for older history', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        fixture.renderer.clearChat();
        const messages = Array.from({ length: 3 }, (_, index) => ({
            id: `presentation-${index}`, role: 'assistant', content: `message ${index}`, timestamp: index,
        }));
        fixture.historyRef.set(messages);
        const frames = new Map();
        let sequence = 0;
        fixture.dom.window.requestAnimationFrame = callback => {
            frames.set(++sequence, callback);
            return sequence;
        };
        fixture.dom.window.cancelAnimationFrame = id => frames.delete(id);
        // Keep older batches pending without using wall-clock delays.
        fixture.dom.window.requestIdleCallback = () => ++sequence;
        fixture.dom.window.cancelIdleCallback = () => {};
        const loading = fixture.renderer.renderHistory(messages, { initialBatch: 1, batchSize: 1, batchDelay: 0 });
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, 'preparing');
        for (let i = 0; i < 20 && fixture.root.dataset.vcpHistoryPresentation !== 'ready'; i++) {
            await new Promise(resolve => setImmediate(resolve));
            const callbacks = [...frames.values()];
            frames.clear();
            callbacks.forEach(callback => callback(Date.now()));
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, 'ready');
        assert.deepEqual([...fixture.root.querySelectorAll('.message-item')].map(el => el.dataset.messageId),
            ['presentation-2'], 'only the latest batch is needed for reveal');
        fixture.renderer.clearChat();
        await loading;
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, undefined);
    } finally { await disposeFixture(fixture); }
});

test('small history reveals once and empty history leaves no hidden presentation', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        const message = { ...fixture.historyRef.get()[0] };
        fixture.renderer.clearChat();
        fixture.historyRef.set([message]);
        await fixture.renderer.renderHistory([message]);
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, 'ready');
        assert.equal(fixture.root.querySelectorAll('.message-item').length, 1);
        fixture.renderer.clearChat();
        await fixture.renderer.renderHistory([]);
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, undefined);
    } finally { await disposeFixture(fixture); }
});

test('revoked history cannot restore presentation state after chat clear', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        const message = { ...fixture.historyRef.get()[0] };
        fixture.renderer.clearChat();
        const loading = fixture.renderer.renderHistory([message]);
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, 'preparing');
        fixture.renderer.clearChat();
        await loading;
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, undefined);
        assert.equal(fixture.root.childElementCount, 0);
    } finally { await disposeFixture(fixture); }
});

test('history preparation failure leaves the message root visible', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        fixture.renderer.clearChat();
        const invalid = { role: 'assistant', get content() { throw new Error('controlled history failure'); } };
        await assert.rejects(fixture.renderer.renderHistory([invalid]), /controlled history failure/);
        assert.equal(fixture.root.dataset.vcpHistoryPresentation, undefined);
    } finally { await disposeFixture(fixture); }
});


test('four-message math history reveals before compilation and reuses formula strings after navigation', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        fixture.renderer.clearChat();
        const katex = require('../vendor/katex.min.js');
        let compilations = 0;
        fixture.dom.window.katex = {
            renderToString(source, options) {
                assert.equal(fixture.root.dataset.vcpHistoryPresentation, 'ready', 'math must not hold reveal hostage');
                compilations++;
                return katex.renderToString(source, options);
            },
        };
        const formulas = Array.from({ length: 60 }, (_, i) => `\\(x_${i}+1\\)`).join(' ');
        const messages = [
            { id: 'math-u1', role: 'user', content: 'question one', timestamp: 1 },
            { id: 'math-a1', role: 'assistant', content: formulas, timestamp: 2 },
            { id: 'math-u2', role: 'user', content: 'question two', timestamp: 3 },
            { id: 'math-a2', role: 'assistant', content: formulas, timestamp: 4 },
        ];
        fixture.historyRef.set(messages);
        await fixture.renderer.renderHistory(messages);
        assert.equal(fixture.root.querySelectorAll('.katex').length, 120);
        assert.equal(compilations, 60, 'same formula in another message uses the inert cache');
        const before = fixture.renderer.getMathRenderStats();
        assert.ok(before.yields > 0);
        fixture.renderer.clearChat();
        fixture.historyRef.set(messages);
        await fixture.renderer.renderHistory(messages);
        assert.equal(fixture.root.querySelectorAll('.katex').length, 120);
        assert.equal(compilations, 60, 'navigation must not recompile cached formulas');
        assert.equal(fixture.renderer.getMathRenderStats().hits, before.hits + 120);
    } finally { await disposeFixture(fixture); }
});

test('body replacement during a math slice revokes the old writer', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        fixture.renderer.clearChat();
        const katex = require('../vendor/katex.min.js');
        let scheduled = false;
        let oldContent;
        let snapshot;
        fixture.dom.window.katex = {
            renderToString(source, options) {
                if (!scheduled) {
                    scheduled = true;
                    fixture.dom.window.setTimeout(() => {
                        oldContent = fixture.root.querySelector('.md-content');
                        fixture.renderer.updateMessageContent('math-revision', 'replacement body');
                        snapshot = oldContent.innerHTML;
                    }, 0);
                }
                return katex.renderToString(source, options);
            },
        };
        const message = {
            id: 'math-revision', role: 'assistant', timestamp: 1,
            content: Array.from({ length: 120 }, (_, i) => `\\(y_${i}\\)`).join(' '),
        };
        fixture.historyRef.set([message]);
        await fixture.renderer.renderHistory([message]);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 10));
        assert.ok(scheduled);
        assert.equal(oldContent.innerHTML, snapshot);
        assert.equal(oldContent.textContent.trim(), 'replacement body');
        assert.equal(oldContent.querySelector('.katex'), null);
    } finally { await disposeFixture(fixture); }
});


async function startIslandStream(fixture, operation = 'early-island') {
    const message = {
        id: 'animation-island-message', role: 'assistant', content: '',
        agentId: 'animation-agent', topicId: 'animation-topic', streamOperationId: operation,
    };
    await fixture.streamProjection.startStreamingMessage(message, fixture.messageItem);
    return message;
}

async function appendIslandChunk(fixture, message, content) {
    fixture.streamProjection.appendStreamChunk(message.id, { content }, message, message.streamOperationId);
    await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
}

async function finishIslandStream(fixture, message, source) {
    await fixture.streamProjection.projectStreamTerminal(message.id, 'stop', message, {
        streamOperationId: message.streamOperationId, fullResponse: source,
    });
}

test('closed stable JS island starts early and retains node, timer and initialization across terminal', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const source = '<div class="early-card"><style>.early-card { width: 117px; }</style>'
            + '<span>pending</span><script>'
            + 'window.earlyRuns = (window.earlyRuns || 0) + 1;'
            + 'const node = container.querySelector("span"); node.textContent = "running";'
            + 'setInterval(() => { node.dataset.ticks = String(Number(node.dataset.ticks || 0) + 1); }, 10);'
            + '</script></div>';
        await appendIslandChunk(fixture, message, source.slice(0, -6));
        assert.equal(fixture.dom.window.earlyRuns, undefined, 'outer DIV is still open');
        await appendIslandChunk(fixture, message, source.slice(-6));
        const node = fixture.messageItem.querySelector('.vcp-stream-stable-root .early-card');
        assert.ok(node);
        assert.equal(node.textContent, 'running');
        assert.equal(fixture.dom.window.earlyRuns, 1);
        assert.equal(fixture.dom.window.getComputedStyle(node).width, '117px');
        await appendIslandChunk(fixture, message, '\n\nfollowing prose');
        assert.equal(fixture.messageItem.querySelector('.early-card'), node);
        const ticks = Number(node.querySelector('span').dataset.ticks);
        await finishIslandStream(fixture, message, source + '\n\nfollowing prose');
        assert.equal(fixture.messageItem.querySelector('.early-card'), node, 'canonical terminal must adopt the live island');
        assert.equal(fixture.dom.window.earlyRuns, 1, 'no second initialization');
        assert.equal(fixture.messageItem.querySelector('.vcp-stream-stable-root'), null);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 35));
        assert.ok(Number(node.querySelector('span').dataset.ticks) > ticks, 'same mount remains alive');
        fixture.renderer.updateMessageContent(message.id, 'replacement');
        const snapshot = node.querySelector('span').dataset.ticks;
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 35));
        assert.equal(node.querySelector('span').dataset.ticks, snapshot, 'body replacement revokes descendant mount');
    } finally { await disposeFixture(fixture); }
});

test('split tag example remains text and does not disrupt animation island adoption', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture, 'tag-example');
        const prefix = '<div class="example-card"><span>example: `<script>';
        const middle = '`</span><button type="button">click</button>';
        const script = '<script>window.exampleRuns = (window.exampleRuns || 0) + 1;'
            + 'const button = container.querySelector("button");'
            + 'button.addEventListener("click", () => { button.textContent = "clicked"; });'
            + '</script></div>';
        await appendIslandChunk(fixture, message, prefix);
        assert.equal(fixture.messageItem.querySelector('script'), null);
        assert.equal(fixture.dom.window.exampleRuns, undefined);
        await appendIslandChunk(fixture, message, middle);
        await appendIslandChunk(fixture, message, script);
        const node = fixture.messageItem.querySelector('.vcp-stream-stable-root .example-card');
        assert.ok(node);
        assert.equal(node.querySelector('code').textContent, '<script>');
        node.querySelector('button').click();
        assert.equal(node.querySelector('button').textContent, 'clicked');
        assert.equal(fixture.dom.window.exampleRuns, 1);
        await finishIslandStream(fixture, message, prefix + middle + script + '\n\nfollowing prose');
        assert.equal(fixture.messageItem.querySelector('.example-card'), node);
        assert.equal(node.querySelector('button').textContent, 'clicked');
        assert.equal(fixture.dom.window.exampleRuns, 1);
        assert.match(fixture.messageItem.textContent, /following prose/);
    } finally { await disposeFixture(fixture); }
});
test('malformed and unsupported islands wait for terminal compatibility execution', async () => {
    for (const source of [
        '<div><span><script>window.fallbackRuns = (window.fallbackRuns || 0) + 1;</script></div>',
        '<div><p>optional HTML structure</p><script>window.fallbackRuns = (window.fallbackRuns || 0) + 1;</script></div>',
    ]) {
        const fixture = await createRendererFixture('', null, true);
        try {
            const message = await startIslandStream(fixture);
            await appendIslandChunk(fixture, message, source);
            assert.equal(fixture.dom.window.fallbackRuns, undefined);
            await finishIslandStream(fixture, message, source);
            assert.equal(fixture.dom.window.fallbackRuns, 1);
        } finally { await disposeFixture(fixture); }
    }
});

test('failed early initialization revokes partial work and retries once at terminal', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const source = '<div><span></span><script>'
            + 'window.initAttempts = (window.initAttempts || 0) + 1;'
            + 'if (window.initAttempts === 1) {'
            + 'setTimeout(() => { window.failedMountLeaked = true; }, 10);'
            + 'throw new Error("controlled early failure"); }'
            + 'container.querySelector("span").textContent = "recovered";'
            + '</script></div>';
        await appendIslandChunk(fixture, message, source);
        assert.equal(fixture.dom.window.initAttempts, 1);
        assert.equal(fixture.dom.window.failedMountLeaked, undefined);
        const old = fixture.messageItem.querySelector('[data-vcp-animation-island]');
        await finishIslandStream(fixture, message, source);
        assert.equal(fixture.dom.window.initAttempts, 2);
        assert.equal(old.isConnected, false);
        assert.match(fixture.messageItem.textContent, /recovered/);
    } finally { await disposeFixture(fixture); }
});

test('canonical source changes retire early mounts instead of retaining stale islands', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const source = '<div class="old-island"><script>'
            + 'window.oldRuns = (window.oldRuns || 0) + 1;'
            + 'setInterval(() => { window.oldTicks = (window.oldTicks || 0) + 1; }, 10);'
            + '</script></div>';
        await appendIslandChunk(fixture, message, source);
        assert.equal(fixture.dom.window.oldRuns, 1);
        const old = fixture.messageItem.querySelector('.old-island');
        await finishIslandStream(fixture, message,
            '<div class="new-island"><script>window.newRuns = (window.newRuns || 0) + 1;</script></div>');
        const ticks = fixture.dom.window.oldTicks;
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 35));
        assert.equal(fixture.dom.window.oldTicks, ticks);
        assert.equal(old.isConnected, false);
        assert.equal(fixture.dom.window.newRuns, 1);
    } finally { await disposeFixture(fixture); }
});

test('identical sibling islands mount separately and each survives terminal without replay', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const island = '<div class="sibling-island"><span></span><script>'
            + 'window.siblingRuns = (window.siblingRuns || 0) + 1;'
            + 'container.querySelector("span").textContent = String(window.siblingRuns);'
            + '</script></div>';
        await appendIslandChunk(fixture, message, island + '\n\n' + island);
        const nodes = [...fixture.messageItem.querySelectorAll('.sibling-island')];
        assert.deepEqual(nodes.map(node => node.textContent), ['1', '2']);
        await finishIslandStream(fixture, message, island + '\n\n' + island);
        assert.deepEqual([...fixture.messageItem.querySelectorAll('.sibling-island')], nodes);
        assert.equal(fixture.dom.window.siblingRuns, 2);
    } finally { await disposeFixture(fixture); }
});

test('active stream navigation revokes old island mount and restores a fresh instance', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const source = '<div class="nav-island"><span></span><script>'
            + 'window.navRuns = (window.navRuns || 0) + 1;'
            + 'const node = container.querySelector("span");'
            + 'setInterval(() => { node.textContent += "."; }, 10);'
            + '</script></div>';
        await appendIslandChunk(fixture, message, source);
        const old = fixture.messageItem.querySelector('.nav-island');
        fixture.renderer.clearChat();
        const snapshot = old.textContent;
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 30));
        assert.equal(old.textContent, snapshot);
        await fixture.streamProjection.reconcileConversation({
            itemType: 'agent', itemId: 'animation-agent', topicId: 'animation-topic',
        });
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 100));
        assert.equal(fixture.dom.window.navRuns, 2);
        assert.notEqual(fixture.root.querySelector('.nav-island'), old);
        await finishIslandStream(fixture, message, source);
        assert.equal(fixture.dom.window.navRuns, 2);
    } finally { await disposeFixture(fixture); }
});


test('one failed sibling retries at terminal without refreshing successful sibling mounts', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const a = '<div class="island-a"><span></span><script>'
            + 'window.aRuns = (window.aRuns || 0) + 1;'
            + 'if (window.aRuns === 1) throw new Error("A fails early");'
            + 'container.querySelector("span").textContent = "A recovered";'
            + '</script></div>';
        const makeIsland = name => `<div class="island-${name}"><span></span><script>`
            + `window.${name}Runs = (window.${name}Runs || 0) + 1;`
            + 'const node = container.querySelector("span");'
            + 'setInterval(() => { node.dataset.ticks = String(Number(node.dataset.ticks || 0) + 1); }, 10);'
            + '</script></div>';
        const source = [a, makeIsland('b'), makeIsland('c')].join('\n\n');
        await appendIslandChunk(fixture, message, source);
        const b = fixture.messageItem.querySelector('.island-b');
        const c = fixture.messageItem.querySelector('.island-c');
        assert.equal(fixture.dom.window.aRuns, 1);
        assert.equal(fixture.dom.window.bRuns, 1);
        assert.equal(fixture.dom.window.cRuns, 1);
        const bTicks = Number(b.querySelector('span').dataset.ticks || 0);
        const cTicks = Number(c.querySelector('span').dataset.ticks || 0);
        await finishIslandStream(fixture, message, source);
        assert.equal(fixture.dom.window.aRuns, 2, 'only failed A retries');
        assert.equal(fixture.dom.window.bRuns, 1, 'B never initializes twice');
        assert.equal(fixture.dom.window.cRuns, 1, 'C never initializes twice');
        assert.equal(fixture.messageItem.querySelector('.island-b'), b);
        assert.equal(fixture.messageItem.querySelector('.island-c'), c);
        await new Promise(resolve => fixture.dom.window.setTimeout(resolve, 35));
        assert.ok(Number(b.querySelector('span').dataset.ticks) > bTicks);
        assert.ok(Number(c.querySelector('span').dataset.ticks) > cTicks);
    } finally { await disposeFixture(fixture); }
});

test('revoking a batch keeps its borrowed bubble connected and releases only its new snapshot', async () => {
    const fixture = await createRendererFixture('live');
    try {
        let scheduled;
        const frame = new Promise(resolve => { scheduled = resolve; });
        fixture.dom.window.requestAnimationFrame = () => { scheduled(); return 1; };
        fixture.dom.window.cancelAnimationFrame = () => {};
        const batch = fixture.renderer.renderMessageBatch([fixture.historyRef.get()[0], {
            id: 'uncommitted', role: 'assistant', timestamp: 1,
            content: '<style>.pending { width: 3px }</style>\n<<<[TOOL_REQUEST]>>>tool_name:「始」Demo「末」<<<[END_TOOL_REQUEST]>>>',
        }]);
        await frame;
        assert.equal(fixture.messageItem.parentNode, fixture.root);
        assert.equal(fixture.renderer.getLazyToolStats().entries, 1);
        await fixture.renderer.renderHistory([]); // revoke without clearing the root
        await batch;
        assert.equal(fixture.messageItem.parentNode, fixture.root);
        assert.equal(fixture.renderer.getLazyToolStats().entries, 0);
        assert.equal(fixture.dom.window.document.head.querySelector('style[data-vcp-scope-id]'), null);
    } finally { await disposeFixture(fixture); }
});

test('measure growing open code fence projection', { skip: !process.env.VCP_FENCE_BENCH }, async t => {
    const fixture = await createRendererFixture('');
    try {
        const message = await startIslandStream(fixture);
        let frame;
        fixture.dom.window.requestAnimationFrame = fn => { frame = fn; return 1; };
        let chars = 0;
        const times = [];
        const prototype = fixture.dom.window.Element.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'innerHTML');
        Object.defineProperty(prototype, 'innerHTML', { ...descriptor, set(html) {
            if (this.classList.contains('vcp-stream-tail-root')) chars += html.length;
            descriptor.set.call(this, html);
        } });
        for (let i = 0; i < 80; i++) {
            const chunk = (i === 0 ? '```js\n' : '') + `const value${i} = ${i};\n`;
            fixture.streamProjection.appendStreamChunk(message.id, { content: chunk }, message, message.streamOperationId);
            const started = performance.now();
            frame(40 * (i + 1));
            times.push(performance.now() - started);
        }
        assert.equal(fixture.messageItem.querySelectorAll('.vcp-stream-code-line').length, 81);
        t.diagnostic(`80 one-line frames, jsdom without morphdom: tail HTML chars=${chars}; p95=${times.sort((a,b) => a-b)[75].toFixed(2)} ms`);
    } finally { await disposeFixture(fixture); }
});

test('open fence appends literal text without replacing completed lines and closes canonically', async () => {
    const fixture = await createRendererFixture('');
    try {
        const msg = await startIslandStream(fixture);
        await appendIslandChunk(fixture, msg, '```js\nfirst\npar');
        const first = fixture.messageItem.querySelector('.vcp-stream-code-line');
        assert.equal(first.textContent, 'first');
        await appendIslandChunk(fixture, msg, 't <div>&amp;</div>\nlast');
        const lines = [...fixture.messageItem.querySelectorAll('.vcp-stream-code-line')];
        assert.equal(lines[0], first);
        assert.deepEqual(lines.map(el => el.textContent), ['first', 'part <div>&amp;</div>', 'last']);
        assert.equal(lines[1].childElementCount, 0);
        assert.equal(lines[1].dataset.vcpStreamCodeCompleted, 'true');
        await appendIslandChunk(fixture, msg, '\n```\n\nafter');
        assert.equal(fixture.messageItem.querySelector('.vcp-stream-code-line'), null);
        assert.match(fixture.messageItem.querySelector('.md-content').textContent, /last[\s\S]*after/);
    } finally { await disposeFixture(fixture); }
});

test('Nova canvas island can find its own outer card and draw while the stream is idle', async () => {
    const fixture = await createRendererFixture('', null, true);
    try {
        const message = await startIslandStream(fixture);
        const source = '### 阶段一\n\n<div class="nova-island-stage1"><style>.nova-fps { color: cyan }</style>'
            + '<div><canvas></canvas><span class="nova-fps">waiting</span></div><script>'
            + 'const root = container.querySelector(".nova-island-stage1"); if (!root) return;'
            + 'window.novaStarts = (window.novaStarts || 0) + 1;'
            + 'let n = 0; function draw() { root.querySelector(".nova-fps").textContent = String(++n);'
            + 'if (root.isConnected) requestAnimationFrame(draw); } requestAnimationFrame(draw);'
            + '</script></div>';
        await appendIslandChunk(fixture, message, source.slice(0, -6));
        assert.equal(fixture.dom.window.novaStarts, undefined);
        await appendIslandChunk(fixture, message, source.slice(-6));
        const card = fixture.messageItem.querySelector('.nova-island-stage1');
        const tick = () => Number(card.querySelector('.nova-fps').textContent);
        assert.ok(tick() > 0, 'first managed draw must occur before terminal');
        const before = tick();
        await appendIslandChunk(fixture, message, '\n\n```typescript\nlet x = 1;\n');
        assert.equal(fixture.streamProjection.getDiagnostics().renderTimers, 0);
        assert.ok(tick() > before);
        await finishIslandStream(fixture, message, source + '\n\n```typescript\nlet x = 1;\n```');
        assert.equal(fixture.messageItem.querySelector('.nova-island-stage1'), card);
        assert.equal(fixture.dom.window.novaStarts, 1);
    } finally { await disposeFixture(fixture); }
});


test('hosted assistant segments commit all scoped styles once, including a plain final segment', async () => {
    const fixture = await createRendererFixture('initial');
    try {
        const { renderer, historyRef, root, dom } = fixture;
        const first = '<style>.first-segment { color: red; }</style>\n\nfirst';
        const second = '<style>.second-segment { color: blue; }</style>\n\nsecond';
        const message = {
            id: 'segmented-css',
            role: 'assistant',
            timestamp: Date.now(),
            content: first + second + 'end',
            assistantSegments: [
                { content: first },
                { tool_calls: [{ id: 'tool-a', function: { name: 'test', arguments: '{}' } }] },
                { content: second },
                { content: 'end' },
            ],
        };
        renderer.clearChat();
        historyRef.set([message]);
        await renderer.renderHistory([message]);
        const item = root.querySelector('[data-message-id="segmented-css"]');
        assert.ok(item);
        const styles = dom.window.document.head.querySelectorAll(`style[data-vcp-scope-id="${item.id}"]`);
        assert.equal(styles.length, 1);
        assert.match(styles[0].textContent, /\.first-segment/);
        assert.match(styles[0].textContent, /\.second-segment/);
        assert.ok(styles[0].textContent.indexOf('.first-segment') < styles[0].textContent.indexOf('.second-segment'));
        assert.match(item.querySelector('.md-content').textContent, /end/);
        assert.equal(item.querySelectorAll('.vcp-hosted-tool-call').length, 1);
        renderer.clearChat();
        assert.equal(styles[0].isConnected, false);
    } finally {
        await disposeFixture(fixture);
    }
});
