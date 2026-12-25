'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const uiHelpersSource = fs.readFileSync('modules/ui-helpers.js', 'utf8');
const chatManagerRawSource = fs.readFileSync('modules/chatManager.js', 'utf8');
// chatManager 用它造发出的用户消息：没有别的依赖，去掉 export 后原样放进同一个作用域
const outgoingUserMessageSource = fs.readFileSync('modules/chat/outgoingUserMessage.js', 'utf8').replace(/^export\s+/gm, '');

function stripChatManagerImports(source) {
    return source
        .replace(/import\s*\{[\s\S]*?\}\s*from\s*['"][^'"]+['"];\s*/g, '')
        .replace(/\bexport\s+(?=const\s+chatManager\b)/, '');
}

function createComposerFixture() {
    const dom = new JSDOM(
        `<!doctype html><html data-ui-mode="next"><head><style>
            body.next-ui-internal-app-open > .container,
            body.next-ui-launchpad-open .container {
                display: none;
            }
            #messageInput, .message-edit-textarea {
                min-height: 36px;
                max-height: 180px;
                line-height: 24px;
            }
        </style></head><body>
            <div class="container">
                <main class="main-content">
                    <div class="chat-messages-container"><div id="chatMessages"></div></div>
                    <div class="chat-input-area vcp-ui-scope">
                        <div class="chat-input-card">
                            <textarea id="messageInput" rows="1"></textarea>
                            <button id="sendMessageBtn" type="button" disabled></button>
                        </div>
                    </div>
                </main>
            </div>
        </body></html>`,
        { runScripts: 'outside-only', url: 'https://vcpchat.local/' }
    );

    const { window } = dom;
    const { document } = window;
    const container = document.querySelector('.container');
    const scrollContainer = document.querySelector('.chat-messages-container');
    const messageInput = document.getElementById('messageInput');

    let nextFrameId = 1;
    let scheduledFrameCount = 0;
    const animationFrames = new Map();
    const resizeObservers = [];

    let inputScrollHeight = 36;
    let inputClientHeight = 36;
    let inputOffsetWidth = 640;
    let inputClientWidth = 640;
    let forceZeroScrollHeight = false;
    let scrollTop = 420;

    const isElementHidden = element => {
        let node = element;
        while (node && node.nodeType === 1) {
            if (node.hidden === true || window.getComputedStyle(node).display === 'none') {
                return true;
            }
            node = node.parentElement;
        }
        return false;
    };

    Object.defineProperties(scrollContainer, {
        scrollTop: {
            configurable: true,
            get: () => scrollTop,
            set: value => { scrollTop = Number(value); },
        },
    });

    const attachTextareaGeometry = (textarea, geometry) => {
        Object.defineProperties(textarea, {
            scrollHeight: {
                configurable: true,
                get: () => {
                    if (isElementHidden(textarea) || geometry.forceZero()) return 0;
                    return geometry.scrollHeight();
                },
            },
            clientHeight: {
                configurable: true,
                get: () => (isElementHidden(textarea) ? 0 : geometry.clientHeight()),
            },
            offsetWidth: {
                configurable: true,
                get: () => (isElementHidden(textarea) ? 0 : geometry.offsetWidth()),
            },
            clientWidth: {
                configurable: true,
                get: () => (isElementHidden(textarea) ? 0 : geometry.clientWidth()),
            },
        });
    };

    attachTextareaGeometry(messageInput, {
        scrollHeight: () => inputScrollHeight,
        clientHeight: () => inputClientHeight,
        offsetWidth: () => inputOffsetWidth,
        clientWidth: () => inputClientWidth,
        forceZero: () => forceZeroScrollHeight,
    });

    window.requestAnimationFrame = callback => {
        const id = nextFrameId++;
        scheduledFrameCount += 1;
        animationFrames.set(id, callback);
        return id;
    };
    window.cancelAnimationFrame = id => {
        animationFrames.delete(id);
    };

    window.ResizeObserver = class ResizeObserver {
        constructor(callback) {
            this.callback = callback;
            this.targets = [];
            this.disconnected = false;
            resizeObservers.push(this);
        }

        observe(target) {
            if (!this.targets.includes(target)) this.targets.push(target);
        }

        disconnect() {
            this.targets = [];
            this.disconnected = true;
        }

        trigger() {
            if (this.disconnected || this.targets.length === 0) return;
            this.callback(this.targets.map(target => ({ target })), this);
        }
    };

    window.eval(uiHelpersSource);

    let onCanvasUpdateCallback = null;
    let onCanvasClosedCallback = null;
    const strippedChatManager = stripChatManagerImports(chatManagerRawSource);
    window.createSingleChatRequestOrchestrator = () => ({});
    window.createContextCompactionService = () => ({ isBusy: () => false, dispose() {} });
    window.eval(`
        const publishConversationSelection = () => {};
        const buildDefaultMessageContent = async () => [];
        const updateFirstTextPart = parts => parts;
        const shouldCompactContext = () => false;
        const contextExceedsCompactableBudget = () => false;
        const preflightContextSend = () => ({ ok: true });
        const assertContextWithinLimit = () => {};
        const providerUsageAnchor = () => null;
        const effectiveContextHistory = list => list;
        const isContextCheckpoint = () => false;
        const summarizeCompactionInput = () => ({});
        ${outgoingUserMessageSource}
        ${strippedChatManager}
        window.__testChatManager = chatManager;
    `);

    const makeRef = initial => {
        let current = initial;
        return { get: () => current, set: next => { current = next; } };
    };

    window.__testChatManager.init({
        chatRepository: {},
        electronAPI: {
            onCanvasContentUpdate: cb => {
                onCanvasUpdateCallback = cb;
                return () => { onCanvasUpdateCallback = null; };
            },
            onCanvasWindowClosed: cb => {
                onCanvasClosedCallback = cb;
                return () => { onCanvasClosedCallback = null; };
            },
        },
        uiHelper: window.uiHelperFunctions,
        modules: {},
        refs: {
            currentSelectedItemRef: makeRef({ id: 'agent-cc', type: 'agent' }),
            currentTopicIdRef: makeRef('topic-1'),
            currentChatHistoryRef: makeRef([]),
            attachedFilesRef: makeRef([]),
            globalSettingsRef: makeRef({}),
        },
        elements: {
            messageInput,
            chatMessagesDiv: document.getElementById('chatMessages'),
        },
        mainRendererFunctions: {},
    });

    const flushAnimationFrames = () => {
        let guard = 0;
        while (animationFrames.size > 0) {
            if (++guard > 20) throw new Error('animation frame queue did not settle');
            const pending = [...animationFrames.entries()];
            animationFrames.clear();
            pending.forEach(([, cb]) => cb(window.performance.now()));
        }
    };

    const stepAnimationFrames = (count = 1) => {
        for (let i = 0; i < count && animationFrames.size > 0; i += 1) {
            const pending = [...animationFrames.entries()];
            animationFrames.clear();
            pending.forEach(([, cb]) => cb(window.performance.now()));
        }
    };

    const triggerAllResizeObservers = () => {
        resizeObservers.forEach(observer => observer.trigger());
    };

    return {
        dom,
        window,
        document,
        stepAnimationFrames,
        container,
        messageInput,
        uiHelper: window.uiHelperFunctions,
        resizeObservers,
        attachTextareaGeometry,
        flushAnimationFrames,
        triggerAllResizeObservers,
        emitCanvasUpdate: payload => onCanvasUpdateCallback?.(payload),
        emitCanvasClosed: () => onCanvasClosedCallback?.(),
        getScheduledFrameCount: () => scheduledFrameCount,
        setInputMetrics(next) {
            if (next.scrollHeight !== undefined) inputScrollHeight = next.scrollHeight;
            if (next.clientHeight !== undefined) inputClientHeight = next.clientHeight;
            if (next.offsetWidth !== undefined) inputOffsetWidth = next.offsetWidth;
            if (next.clientWidth !== undefined) inputClientWidth = next.clientWidth;
            if (next.forceZeroScrollHeight !== undefined) forceZeroScrollHeight = next.forceZeroScrollHeight;
        },
        getScrollTop: () => scrollTop,
    };
}

test('autoResizeTextarea expands long text and clamps to CSS max-height', () => {
    const fx = createComposerFixture();
    fx.messageInput.value = '第一行长文本\n第二行长文本\n第三行长文本';
    fx.setInputMetrics({ scrollHeight: 116, clientHeight: 36 });

    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '116px');

    fx.setInputMetrics({ scrollHeight: 260, clientHeight: 116 });
    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '180px');
    assert.equal(fx.getScrollTop(), 420);
});

test('Canvas focus update while main chat tab is hidden preserves expanded height and recalculates on tab return', () => {
    const fx = createComposerFixture();
    fx.messageInput.value = '原来是笑猫日记啊！那就不奇怪了，我的确看过这本，但也就只看过这本了。\n而且后面还有好几行正在构思的笔记内容……';
    fx.setInputMetrics({ scrollHeight: 124, clientHeight: 124, offsetWidth: 640 });

    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '124px');

    // 切换到顶栏内嵌应用标签页，.container 进入 display: none
    fx.document.body.classList.add('next-ui-internal-app-open');
    fx.triggerAllResizeObservers();
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '124px');

    // 协同 Canvas 窗口获得焦点，跨进程推送更新并追加 {{VCPChatCanvas}}
    fx.setInputMetrics({ scrollHeight: 148 });
    fx.emitCanvasUpdate({ path: 'canvas_1.md', content: 'draft' });
    fx.flushAnimationFrames();

    assert.ok(fx.messageInput.value.endsWith(' {{VCPChatCanvas}}'));
    assert.equal(
        fx.messageInput.style.height,
        '124px',
        'hidden composer must never collapse back to 36px min-height while in another tab'
    );

    // 切回 VChat 主标签页，布局恢复可见，ResizeObserver 唤醒重算
    fx.document.body.classList.remove('next-ui-internal-app-open');
    fx.triggerAllResizeObservers();
    fx.flushAnimationFrames();

    assert.equal(fx.messageInput.style.height, '148px');
});

test('non-empty textarea with transient zero scrollHeight restores previous inline height until visible', () => {
    const fx = createComposerFixture();
    fx.messageInput.value = '多行未发送长草稿';
    fx.setInputMetrics({ scrollHeight: 96, clientHeight: 96 });
    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '96px');

    // 模拟偶发未完成排版的瞬态 scrollHeight === 0
    fx.setInputMetrics({ forceZeroScrollHeight: true });
    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '96px');

    // 排版就绪后唤醒重算
    fx.setInputMetrics({ forceZeroScrollHeight: false, scrollHeight: 132 });
    fx.triggerAllResizeObservers();
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '132px');

    // 当文本真正清空时，允许正常回落至 minHeight (36px)
    fx.messageInput.value = '';
    fx.setInputMetrics({ forceZeroScrollHeight: true });
    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '36px');
});

test('Canvas placeholder injection and removal dispatch bubbling input events for send button sync', () => {
    const fx = createComposerFixture();
    let inputEvents = 0;
    fx.document.body.addEventListener('input', event => {
        if (event.target === fx.messageInput) inputEvents += 1;
    });

    assert.equal(fx.messageInput.value, '');
    fx.setInputMetrics({ scrollHeight: 36 });
    fx.emitCanvasUpdate({ path: 'canvas_1.md', content: 'hello' });
    fx.flushAnimationFrames();

    assert.equal(fx.messageInput.value, '{{VCPChatCanvas}}');
    assert.equal(inputEvents, 1);

    fx.emitCanvasClosed();
    fx.flushAnimationFrames();

    assert.equal(fx.messageInput.value, '');
    assert.equal(inputEvents, 2);
});

test('Canvas auto-fill can be turned off and back on without changing the draft text', () => {
    const fx = createComposerFixture();
    fx.messageInput.value = 'keep this draft';
    fx.emitCanvasUpdate({ path: 'canvas.html', autoFillPlaceholder: true });
    fx.emitCanvasUpdate({ path: 'canvas.html', autoFillPlaceholder: true });
    assert.equal(fx.messageInput.value, 'keep this draft {{VCPChatCanvas}}');

    fx.emitCanvasUpdate({ path: 'canvas.html', autoFillPlaceholder: false });
    fx.emitCanvasUpdate({ path: 'another.html', autoFillPlaceholder: false });
    assert.equal(fx.messageInput.value, 'keep this draft');

    fx.messageInput.value += ' {{VCPChatCanvas}}';
    fx.emitCanvasUpdate({ path: 'another.html', autoFillPlaceholder: false });
    assert.equal(fx.messageInput.value, 'keep this draft {{VCPChatCanvas}}');

    fx.messageInput.value = 'keep this draft';
    fx.emitCanvasUpdate({ path: 'another.html', autoFillPlaceholder: true });
    assert.equal(fx.messageInput.value, 'keep this draft {{VCPChatCanvas}}');
});

test('closing Canvas window preserves paragraph line breaks, leading indentation, and inline word spacing', () => {
    const fx = createComposerFixture();

    // 1) 段落末尾挂占位符后继续换行写第二段，且首行含缩进空格
    fx.messageInput.value = '  const a = 1;\n第一段结尾 {{VCPChatCanvas}}\n\n第二段正文保持空行';
    fx.setInputMetrics({ scrollHeight: 112 });
    fx.emitCanvasClosed();
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.value, '  const a = 1;\n第一段结尾\n\n第二段正文保持空行');

    // 2) 末尾本来就是换行符时注入占位符不叠多余空格，关窗后精准还原换行
    fx.messageInput.value = '第一段已换行\n';
    fx.emitCanvasUpdate({ path: 'canvas_2.md', content: 'x' });
    assert.equal(fx.messageInput.value, '第一段已换行\n{{VCPChatCanvas}}');
    fx.emitCanvasClosed();
    assert.equal(fx.messageInput.value, '第一段已换行\n');

    // 3) 占位符夹在同一行两个英文词之间时，保留单空格防单词粘连
    fx.messageInput.value = 'hello {{VCPChatCanvas}} world';
    fx.emitCanvasClosed();
    assert.equal(fx.messageInput.value, 'hello world');
});

test('ResizeObserver recalculates when offsetWidth changes but ignores scrollbar-only clientWidth shifts', () => {
    const fx = createComposerFixture();
    fx.messageInput.value = '一段随窗口宽度自动折行的长消息草稿';
    fx.setInputMetrics({ scrollHeight: 180, clientHeight: 180, offsetWidth: 640, clientWidth: 640 });

    fx.uiHelper.autoResizeTextarea(fx.messageInput);
    fx.flushAnimationFrames();
    const framesAfterInitial = fx.getScheduledFrameCount();

    // 纵向滚动条出现仅改变 clientWidth，offsetWidth 恒定为 640：不应触发新 rAF
    fx.setInputMetrics({ clientWidth: 624, offsetWidth: 640 });
    fx.triggerAllResizeObservers();
    assert.equal(fx.getScheduledFrameCount(), framesAfterInitial);

    // 窗口缩窄或展开侧栏导致 offsetWidth 变为 420：自动触发重算
    fx.setInputMetrics({ offsetWidth: 420, clientWidth: 404, scrollHeight: 156 });
    fx.triggerAllResizeObservers();
    fx.flushAnimationFrames();
    assert.equal(fx.messageInput.style.height, '156px');
});

test('disconnected dynamic textarea disconnects its ResizeObserver cleanly', () => {
    const fx = createComposerFixture();
    const editBox = fx.document.createElement('textarea');
    editBox.className = 'message-edit-textarea';
    editBox.value = '编辑中的历史消息';
    fx.document.querySelector('.main-content').appendChild(editBox);
    fx.attachTextareaGeometry(editBox, {
        scrollHeight: () => 88,
        clientHeight: () => 50,
        offsetWidth: () => 500,
        clientWidth: () => 500,
        forceZero: () => false,
    });

    fx.uiHelper.autoResizeTextarea(editBox);
    fx.flushAnimationFrames();
    assert.equal(editBox.style.height, '88px');

    const editObserver = fx.resizeObservers.find(obs => obs.targets.includes(editBox));
    assert.ok(editObserver, 'dynamic textarea should attach a resize observer');

    editBox.remove();
    editObserver.trigger();
    assert.equal(editObserver.disconnected, true);
});

test('Leonida theme VCPLeonidaMotion input mirror stays synchronized with {{VCPChatCanvas}} auto-fill after admission send', async () => {
    const fx = createComposerFixture();
    const { window, document, messageInput } = fx;

    window.VCPFrontendPlugins = (() => {
        const map = new Map();
        return {
            register(id, api) { map.set(id, api); },
            unregister(id) { map.delete(id); },
            get(id) { return map.get(id); },
        };
    })();
    window.HTMLCanvasElement.prototype.getContext = () => null;
    document.documentElement.style.setProperty('--vcp-theme-id', '"leonida"');
    window.eval(fs.readFileSync('VCPDistributedServer/Plugin/VCPLeonidaMotion/plugin.js', 'utf8'));
    const plugin = window.VCPFrontendPlugins.get('vcp-leonida-motion');
    plugin.refreshActivation();
    assert.equal(plugin.isActive(), true);

    const submitted = [];
    let selected = { id: 'agent-leo', type: 'agent', name: 'Leo', config: { id: 'agent-leo' } };
    let topicId = 'topic-leo';
    let history = [];
    let attached = [];
    window.__testChatManager.init({
        chatRepository: {},
        electronAPI: {
            onCanvasContentUpdate: cb => { fx.reboundCanvasUpdate = cb; return () => {}; },
            onCanvasWindowClosed: cb => { fx.reboundCanvasClosed = cb; return () => {}; },
            chatCoreCommand: async (name, req) => { assert.equal(name, 'submit'); submitted.push(req); return { success: true }; },
            // 预加载里旧接口仍在，“先出气泡”以它是否存在为条件
            topicAdmissionSubmit: async () => { throw new Error('主窗口发送应走聊天核心'); },
        },
        uiHelper: fx.uiHelper,
        modules: {
            messageRenderer: { clearChat() {}, renderMessage: async () => null },
            itemListManager: { refreshUnreadCounts() {} },
            topicListManager: { markTopicReadInMemory() {} },
            groupRenderer: {},
        },
        refs: {
            currentSelectedItemRef: { get: () => selected, set: v => { selected = v; } },
            currentTopicIdRef: { get: () => topicId, set: v => { topicId = v; } },
            currentChatHistoryRef: { get: () => history, set: v => { history = v; } },
            attachedFilesRef: { get: () => attached, set: v => { attached = v; } },
            globalSettingsRef: { get: () => ({ vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions', userName: '枫' }) },
        },
        elements: {
            chatMessagesDiv: document.getElementById('chatMessages'),
            messageInput,
            sendMessageBtn: null,
            attachFileBtn: null,
        },
        mainRendererFunctions: { updateAttachmentPreview() {}, updateSendButtonState() {} },
    });

    fx.reboundCanvasUpdate({ path: 'leonida.md', autoFillPlaceholder: true });
    await Promise.resolve();
    fx.stepAnimationFrames(2);
    const mirror = document.querySelector('.leo-input-mirror');
    assert.ok(mirror, '雷奥奈达透明叠合镜像层应已挂载');
    assert.equal(messageInput.value, '{{VCPChatCanvas}}');
    assert.equal(mirror.textContent.replace(/\u200B/g, ''), '{{VCPChatCanvas}}');

    // 1) 发送带占位符的消息后：原生 textarea 与雷奥奈达镜像层同步恢复 {{VCPChatCanvas}}
    messageInput.value = '测试雷奥奈达发送补位 {{VCPChatCanvas}}';
    messageInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await window.__testChatManager.handleSendMessage();
    await Promise.resolve();
    fx.stepAnimationFrames(2);

    assert.equal(submitted.length, 1);
    assert.equal(messageInput.value, '{{VCPChatCanvas}}');
    assert.equal(mirror.textContent.replace(/\u200B/g, ''), '{{VCPChatCanvas}}');

    // 2) 手动删掉占位符只发纯文本后：原生 textarea 与雷奥奈达镜像层同样同步补位 {{VCPChatCanvas}}
    messageInput.value = '手动删除占位符后的纯文本';
    messageInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await window.__testChatManager.handleSendMessage();
    await Promise.resolve();
    fx.stepAnimationFrames(2);

    assert.equal(submitted.length, 2);
    assert.equal(messageInput.value, '{{VCPChatCanvas}}');
    assert.equal(mirror.textContent.replace(/\u200B/g, ''), '{{VCPChatCanvas}}');

    plugin.destroy();
    window.close();
});
