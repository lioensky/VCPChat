const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');

function readPlugin(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function accountMenuMarkup() {
    return `<div class="next-ui-account-dock">
        <div id="nextUiAccountMenu" class="next-ui-account-menu">
            <button id="nextUiAccountPresentationBtn" class="next-ui-account-menu-item" aria-expanded="true">聊天显示模式</button>
            <div id="nextUiAccountPresentationOptions" class="next-ui-account-submenu">显示模式选项</div>
            <button id="nextUiAccountThemeStoreBtn" class="next-ui-account-menu-item">主题选择</button>
        </div>
        <button id="nextUiAccountMenuTrigger">用户</button>
    </div>`;
}

function createRegistry(window) {
    const registry = new Map();
    window.VCPFrontendPlugins = {
        registry,
        get: (id) => registry.get(id),
        register: (id, instance) => {
            registry.set(id, instance);
            return true;
        }
    };
    return registry;
}

function prepareMedia(window) {
    window.HTMLMediaElement.prototype.load = () => {};
    window.HTMLMediaElement.prototype.play = async () => {};
    window.HTMLMediaElement.prototype.pause = () => {};
}

function prepareStatefulMedia(window) {
    const mediaState = new WeakMap();
    const getState = (media) => {
        if (!mediaState.has(media)) mediaState.set(media, { paused: true, playCalls: 0, pauseCalls: 0 });
        return mediaState.get(media);
    };
    Object.defineProperty(window.HTMLMediaElement.prototype, 'paused', {
        configurable: true,
        get() {
            return getState(this).paused;
        }
    });
    window.HTMLMediaElement.prototype.load = () => {};
    window.HTMLMediaElement.prototype.play = async function play() {
        const current = getState(this);
        current.paused = false;
        current.playCalls += 1;
        this.dispatchEvent(new window.Event('play'));
    };
    window.HTMLMediaElement.prototype.pause = function pause() {
        const current = getState(this);
        current.paused = true;
        current.pauseCalls += 1;
        this.dispatchEvent(new window.Event('pause'));
    };
    return { getState };
}

test('动态壁纸插件在 Next 复用标题栏控件并通过原生 IPC 选目录', async () => {
    const wallpaperCss = readPlugin('VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.css');
    assert.match(wallpaperCss, /#vchat-dynamic-wallpaper-video\s*\{[\s\S]*inset:\s*0;/s);
    assert.doesNotMatch(wallpaperCss, /data-ui-mode="next"/,
        'the plugin must not carry a Next-specific presentation');
    const dom = new JSDOM(`<!doctype html><html data-ui-mode="next"><body>
        <header class="chat-header">
            <h3 id="currentChatAgentName">Agent A</h3>
            <div class="chat-actions"><button id="original-action">原按钮</button></div>
        </header>
        ${accountMenuMarkup()}
        <section id="section-quick-actions"><h3>快捷操作</h3></section>
    </body></html>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    const { window } = dom;
    createRegistry(window);
    prepareMedia(window);
    const directoryCalls = [];
    window.chatAPI = {
        selectVchatWallpaperDirectory: async (directoryPath) => {
            directoryCalls.push(directoryPath);
            return {
                success: true,
                directoryPath: 'C:\\Wallpapers',
                files: [{ name: 'wallpaper.webm', url: 'file:///C:/Wallpapers/wallpaper.webm' }]
            };
        }
    };
    window.eval(readPlugin('VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.js'));

    const header = window.document.querySelector('.chat-header');
    const title = window.document.getElementById('currentChatAgentName');
    const titleGroup = window.document.getElementById('vchat-wallpaper-title-group');
    const panel = window.document.getElementById('vchat-dynamic-wallpaper-panel');
    const actions = window.document.querySelector('.chat-actions');
    const video = window.document.getElementById('vchat-dynamic-wallpaper-video');
    const globalEnabled = window.document.getElementById('vchatDynamicWallpaperEnabled');
    const wallpaperVisible = panel.querySelector('.vchat-wallpaper-visible input');
    const collapse = panel.querySelector('[data-action="collapse"]');

    assert.deepEqual(Array.from(header.children), [titleGroup, actions]);
    assert.equal(titleGroup.firstElementChild, title);
    assert.equal(titleGroup.lastElementChild, panel);
    assert.equal(window.document.getElementById('vchatDynamicWallpaperMenuButton'), null);
    assert.equal(panel.classList.contains('collapsed'), true);
    assert.equal(actions.lastElementChild.id, 'original-action');
    assert.equal(window.document.querySelector('input[type="file"]'), null);
    collapse.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(directoryCalls, ['']);
    assert.equal(video.getAttribute('src'), 'file:///C:/Wallpapers/wallpaper.webm');
    assert.equal(window.VCPFrontendPlugins.get('vchat-dynamic-wallpaper').state.directoryPath, 'C:\\Wallpapers');
    panel.querySelectorAll('.vchat-wallpaper-control').forEach((button) => {
        assert.ok(button.children.length > 0);
    });
    assert.equal(Array.from(panel.querySelectorAll('[data-action="play"] svg')).filter((icon) => icon.style.display !== 'none').length, 1);
    assert.equal(Array.from(panel.querySelectorAll('[data-action="mode"] svg')).filter((icon) => icon.style.display !== 'none').length, 1);
    assert.equal(Array.from(panel.querySelectorAll('[data-action="mute"] svg')).filter((icon) => icon.style.display !== 'none').length, 1);
    assert.equal(globalEnabled.checked, true);
    assert.equal(wallpaperVisible.checked, true);

    wallpaperVisible.checked = false;
    wallpaperVisible.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(video.style.display, 'none');
    assert.equal(window.document.body.classList.contains('vchat-dynamic-wallpaper-visible'), false);
    assert.ok(window.VCPFrontendPlugins.registry.has('vchat-dynamic-wallpaper'));

    window.VCPFrontendPlugins.get('vchat-dynamic-wallpaper').destroy();
    assert.deepEqual(Array.from(header.children), [title, actions]);
    assert.equal(window.document.getElementById('vchat-wallpaper-title-group'), null);
    assert.equal(window.document.getElementById('vchat-dynamic-wallpaper-panel'), null);
    dom.window.close();
});

test('动态壁纸插件切换 Classic/Next 时保持同一标题栏控件和状态', async () => {
    const dom = new JSDOM(`<!doctype html><html data-ui-mode="classic"><body>
        <header class="chat-header">
            <h3 id="currentChatAgentName">Agent A</h3>
            <div class="chat-actions"><button id="original-action">原按钮</button></div>
        </header>
        ${accountMenuMarkup()}
        <section id="section-quick-actions"><h3>快捷操作</h3></section>
    </body></html>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    const { window } = dom;
    createRegistry(window);
    const media = prepareStatefulMedia(window);
    const directoryCalls = [];
    window.chatAPI = {
        selectVchatWallpaperDirectory: async (directoryPath) => {
            directoryCalls.push(directoryPath);
            return {
                success: true,
                directoryPath: 'C:\\Wallpapers',
                files: [{ name: 'wallpaper.webm', url: 'file:///C:/Wallpapers/wallpaper.webm' }]
            };
        }
    };

    window.eval(readPlugin('VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.js'));
    const plugin = window.VCPFrontendPlugins.get('vchat-dynamic-wallpaper');
    const header = window.document.querySelector('.chat-header');
    const title = window.document.getElementById('currentChatAgentName');
    const titleGroup = window.document.getElementById('vchat-wallpaper-title-group');
    const classicPanel = window.document.getElementById('vchat-dynamic-wallpaper-panel');
    const collapse = classicPanel.querySelector('[data-action="collapse"]');
    const classicVisible = classicPanel.querySelector('.vchat-wallpaper-visible input');
    const video = window.document.getElementById('vchat-dynamic-wallpaper-video');

    assert.equal(titleGroup.firstElementChild, title);
    assert.equal(titleGroup.lastElementChild, classicPanel);
    assert.equal(classicPanel.classList.contains('collapsed'), true);
    assert.ok(collapse.querySelector('svg'), 'Classic wallpaper entry must use an SVG icon');
    assert.equal(Array.from(collapse.childNodes)
        .filter(node => node.nodeType === window.Node.TEXT_NODE)
        .map(node => node.textContent.trim())
        .filter(Boolean).length, 0, 'Classic wallpaper entry must not expose a mode-specific icon name');
    collapse.click();
    assert.equal(classicPanel.classList.contains('collapsed'), false);

    collapse.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(directoryCalls, ['']);
    assert.equal(video.getAttribute('src'), 'file:///C:/Wallpapers/wallpaper.webm');
    assert.equal(media.getState(video).playCalls, 1);

    classicVisible.checked = false;
    classicVisible.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(video.style.display, 'none');
    classicVisible.checked = true;
    classicVisible.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(media.getState(video).playCalls, 2);

    const previousMode = plugin.state.mode;
    classicPanel.querySelector('[data-action="mode"]').click();
    assert.notEqual(plugin.state.mode, previousMode);
    const previousMuted = plugin.state.muted;
    classicPanel.querySelector('[data-action="mute"]').click();
    assert.equal(plugin.state.muted, !previousMuted);

    window.document.documentElement.dataset.uiMode = 'next';
    window.dispatchEvent(new window.CustomEvent('ui-mode-changed', {
        detail: { mode: 'next', previousMode: 'classic' }
    }));
    assert.equal(window.document.getElementById('vchat-wallpaper-title-group'), titleGroup,
        'switching to Next must keep the shared title group');
    assert.equal(window.document.getElementById('vchat-dynamic-wallpaper-panel'), classicPanel,
        'switching to Next must not rebuild or move the plugin controls');
    assert.equal(window.document.getElementById('vchatDynamicWallpaperMenuButton'), null);

    window.document.documentElement.dataset.uiMode = 'classic';
    window.dispatchEvent(new window.CustomEvent('ui-mode-changed', {
        detail: { mode: 'classic', previousMode: 'next' }
    }));
    assert.equal(window.document.getElementById('vchat-dynamic-wallpaper-panel'), classicPanel);
    assert.equal(classicVisible.checked, true, 'the shared visibility state must survive mode changes');

    plugin.destroy();
    assert.deepEqual(Array.from(header.children), [title, window.document.querySelector('.chat-actions')]);
    assert.equal(window.document.getElementById('vchat-wallpaper-title-group'), null);
    assert.equal(window.document.getElementById('vchat-dynamic-wallpaper-panel'), null);
    dom.window.close();
});

test('动态壁纸区分主动暂停与隐藏挂起并持久化真实播放意图', async () => {
    const dom = new JSDOM(`<!doctype html><body>
        <header class="chat-header">
            <h3 id="currentChatAgentName">Agent A</h3>
            <div class="chat-actions"></div>
        </header>
        ${accountMenuMarkup()}
    </body>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    const { window } = dom;
    createRegistry(window);
    const media = prepareStatefulMedia(window);
    window.localStorage.setItem('vchatDynamicWallpaper.settings.v1', JSON.stringify({
        index: 1,
        currentTime: 12.5,
        playing: false,
        enabled: true,
        wallpaperVisible: true,
        directoryPath: 'C:\\Wallpapers'
    }));
    window.chatAPI = {
        selectVchatWallpaperDirectory: async () => ({
            success: true,
            directoryPath: 'C:\\Wallpapers',
            files: [
                { name: 'first.webm', url: 'file:///C:/Wallpapers/first.webm' },
                { name: 'second.webm', url: 'file:///C:/Wallpapers/second.webm' }
            ]
        })
    };
    window.eval(readPlugin('VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.js'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const plugin = window.VCPFrontendPlugins.get('vchat-dynamic-wallpaper');
    const video = window.document.getElementById('vchat-dynamic-wallpaper-video');
    const visible = window.document.querySelector('.vchat-wallpaper-visible input');
    assert.equal(plugin.state.index, 1);
    assert.equal(video.getAttribute('src'), 'file:///C:/Wallpapers/second.webm');
    assert.equal(video.currentTime, 12.5);
    assert.equal(media.getState(video).playCalls, 0);
    assert.equal(plugin.state.playing, false);

    await video.play();
    video.currentTime = 18.25;
    visible.checked = false;
    visible.dispatchEvent(new window.Event('change', { bubbles: true }));
    let saved = JSON.parse(window.localStorage.getItem('vchatDynamicWallpaper.settings.v1'));
    assert.equal(media.getState(video).pauseCalls, 1);
    assert.equal(video.paused, true);
    assert.equal(plugin.state.playing, true);
    assert.equal(saved.playing, true);
    assert.equal(saved.index, 1);
    assert.equal(saved.currentTime, 18.25);

    visible.checked = true;
    visible.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(media.getState(video).playCalls, 2);
    assert.equal(video.paused, false);

    window.document.querySelector('[data-action="play"]').click();
    assert.equal(video.paused, true);
    assert.equal(plugin.state.playing, false);
    const playCallsAfterManualPause = media.getState(video).playCalls;
    visible.checked = false;
    visible.dispatchEvent(new window.Event('change', { bubbles: true }));
    visible.checked = true;
    visible.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(media.getState(video).playCalls, playCallsAfterManualPause);
    assert.equal(video.paused, true);

    window.dispatchEvent(new window.Event('beforeunload'));
    saved = JSON.parse(window.localStorage.getItem('vchatDynamicWallpaper.settings.v1'));
    assert.equal(saved.playing, false);
    assert.equal(saved.index, 1);
    assert.equal(saved.currentTime, 18.25);

    plugin.destroy();
    dom.window.close();
});

test('动态壁纸播放列表全部失败后只尝试一轮并停止切换', async () => {
    const dom = new JSDOM(`<!doctype html><body>
        <header class="chat-header">
            <h3 id="currentChatAgentName">Agent A</h3>
            <div class="chat-actions"></div>
        </header>
        ${accountMenuMarkup()}
    </body>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    const { window } = dom;
    createRegistry(window);
    prepareMedia(window);
    let objectUrlCount = 0;
    window.URL.createObjectURL = () => `blob:test-${++objectUrlCount}`;
    window.URL.revokeObjectURL = () => {};
    window.eval(readPlugin('VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.js'));

    const plugin = window.VCPFrontendPlugins.get('vchat-dynamic-wallpaper');
    const video = window.document.getElementById('vchat-dynamic-wallpaper-video');
    plugin.setPlaylist([
        new window.File(['a'], 'a.mp4', { type: 'video/mp4' }),
        new window.File(['b'], 'b.webm', { type: 'video/webm' }),
        new window.File(['c'], 'c.mov', { type: 'video/quicktime' })
    ]);

    assert.equal(objectUrlCount, 1);
    video.dispatchEvent(new window.Event('error'));
    await new Promise((resolve) => setTimeout(resolve, 850));
    assert.equal(objectUrlCount, 2);
    video.dispatchEvent(new window.Event('error'));
    await new Promise((resolve) => setTimeout(resolve, 850));
    assert.equal(objectUrlCount, 3);
    video.dispatchEvent(new window.Event('error'));
    await new Promise((resolve) => setTimeout(resolve, 900));

    assert.equal(objectUrlCount, 3);
    assert.equal(plugin.state.failedIndexes.size, 3);
    plugin.destroy();
    dom.window.close();
});

test('自动 TTS 开关注入 Sovits 设置区且只朗读启动后完成的新助手消息', async () => {
    const dom = new JSDOM(`<!doctype html><body>
        <header class="chat-header"><h3 id="currentChatAgentName">Agent A</h3></header>
        <section id="agentSettingsContainer">
            <div id="ttsContent"><div class="speed-group"><label>语速</label><div class="slider-container"><input id="agentTtsSpeed"></div></div></div>
        </section>
        <main id="chatMessages">
            <div class="message-item assistant" data-message-id="history-1" data-agent-id="agent-a">
                <div class="md-content">历史消息</div>
            </div>
        </main>
    </body>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true
    });
    const { window } = dom;
    createRegistry(window);
    const selectedItem = Object.freeze({ id: 'agent-a', type: 'agent', name: 'Agent A' });
    window.VCPMainChatState = Object.freeze({ snapshot: () => Object.freeze({ selectedItem, topicId: 'topic-a' }) });
    const calls = [];
    window.chatAPI = {
        getAgentConfig: async () => ({
            ttsVoicePrimary: 'voice-a',
            ttsSpeed: 1.2,
            ttsRegexPrimary: '',
            ttsVoiceSecondary: '',
            ttsRegexSecondary: ''
        }),
        sovitsSpeak: (payload) => calls.push(payload)
    };
    window.eval(readPlugin('VCPDistributedServer/Plugin/VChatAutoTTS/plugin.js'));

    const controls = window.document.getElementById('vchat-auto-tts-controls');
    const speedGroup = window.document.querySelector('.speed-group');
    assert.equal(speedGroup.nextElementSibling, controls);
    assert.ok(window.document.getElementById('ttsContent').contains(controls));
    assert.equal(window.document.getElementById('vchat-auto-tts-button'), null);
    assert.equal(window.document.getElementById('vchat-auto-tts-panel'), null);

    const enabled = controls.querySelector('[data-field="enabled"]');
    enabled.checked = true;
    enabled.dispatchEvent(new window.Event('change', { bubbles: true }));

    const lateHistory = window.document.createElement('div');
    lateHistory.className = 'message-item assistant';
    lateHistory.dataset.messageId = 'late-history';
    lateHistory.dataset.agentId = 'agent-a';
    lateHistory.innerHTML = '<div class="md-content">切换话题后载入的历史消息</div>';
    window.document.getElementById('chatMessages').appendChild(lateHistory);

    const message = window.document.createElement('div');
    message.className = 'message-item assistant streaming';
    message.dataset.messageId = 'new-1';
    message.dataset.agentId = 'agent-a';
    message.innerHTML = `<div class="md-content">
        新回复 @Nova
        <div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use">工具请求机密</div>
        <div class="vcp-tool-result-bubble" data-vcp-block-type="tool-result">工具返回机密</div>
        <div class="vcp-tool-call-summary-bubble" data-vcp-block-type="tool-call-summary">工具摘要机密</div>
        <div class="vcp-role-divider" data-vcp-block-type="role-divider">角色分割机密</div>
        <div class="vcp-flowlock-bubble" data-vcp-block-type="flowlock">心流锁机密</div>
        <div class="maid-diary-update-bubble" data-vcp-block-type="maid-diary-update">日记更新机密</div>
        <div class="vcp-thought-chain-bubble" data-vcp-block-type="thought-chain">思维链机密</div>
        前文紧贴<<<[TOOL_REQUEST]>>>tool_name:「始」Demo「末」,command:「始」Run「末」<<<[END_TOOL_REQUEST]>>>后文保留
        [[VCP调用结果信息汇总:- 工具名称: Demo
        - 返回内容: 原始返回机密VCP调用结果结束]]
        [本轮工具调用摘要:]原始摘要机密[本轮工具调用摘要结束]
        <<<[ROLE_DIVIDE_SYSTEM]>>>角色协议机密<<<[END_ROLE_DIVIDE_SYSTEM]>>>
        <pre><code>const hidden = true;</code></pre>
    </div>`;
    window.document.getElementById('chatMessages').appendChild(message);
    await new Promise((resolve) => setTimeout(resolve, 30));
    message.classList.remove('streaming');
    await new Promise((resolve) => setTimeout(resolve, 800));

    assert.equal(calls.length, 1);
    assert.equal(calls[0].msgId, 'new-1');
    assert.equal(calls[0].voice, 'voice-a');
    assert.match(calls[0].text, /新回复/);
    assert.match(calls[0].text, /前文紧贴/);
    assert.match(calls[0].text, /后文保留/);
    assert.match(calls[0].text, /角色协议机密/);
    assert.doesNotMatch(
        calls[0].text,
        /hidden|Nova|工具请求机密|工具返回机密|工具摘要机密|角色分割机密|心流锁机密|日记更新机密|思维链机密|原始返回机密|原始摘要机密|TOOL_REQUEST|VCP调用结果|ROLE_DIVIDE/
    );
    assert.ok(!calls.some((call) => call.msgId === 'history-1'));
    assert.ok(!calls.some((call) => call.msgId === 'late-history'));

    window.VCPFrontendPlugins.get('vchat-auto-tts').destroy();
    dom.window.close();
});

test('统一加载桥只加载现有插件管理器返回的已启用前端插件', async () => {
    const dom = new JSDOM('<!doctype html><head></head><body></body>', {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    const { window } = dom;
    window.chatAPI = {
        listEnabledFrontendPlugins: async () => ({
            success: true,
            plugins: [{
                id: 'VChatDynamicWallpaper',
                style: 'VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.css',
                script: 'VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.js'
            }]
        })
    };
    const appendedScripts = [];
    const originalAppendChild = window.document.body.appendChild.bind(window.document.body);
    window.document.body.appendChild = (node) => {
        const result = originalAppendChild(node);
        if (node.tagName === 'SCRIPT') {
            appendedScripts.push(node.getAttribute('src'));
            queueMicrotask(() => node.onload?.());
        }
        return result;
    };

    window.eval(readPlugin('VCPDistributedServer/frontend-plugin-loader.js'));
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(appendedScripts, ['VCPDistributedServer/Plugin/VChatDynamicWallpaper/plugin.js']);
    assert.equal(window.document.querySelectorAll('script[data-vcp-plugin]').length, 1);
    assert.equal(window.document.querySelectorAll('link[data-vcp-plugin]').length, 1);
    assert.equal(window.document.querySelector('[data-vcp-plugin="VChatAutoTTS"]'), null);
    dom.window.close();
});

test('统一加载桥尊重禁用插件清单，不把 .block 插件当成必选依赖', async () => {
    const dom = new JSDOM('<!doctype html><head></head><body></body>', {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    const { window } = dom;
    window.chatAPI = {
        listEnabledFrontendPlugins: async () => ({ success: true, plugins: [] })
    };
    const appendedScripts = [];
    const originalAppendChild = window.document.body.appendChild.bind(window.document.body);
    window.document.body.appendChild = (node) => {
        const result = originalAppendChild(node);
        if (node.tagName === 'SCRIPT') appendedScripts.push(node.getAttribute('src'));
        return result;
    };

    window.eval(readPlugin('VCPDistributedServer/frontend-plugin-loader.js'));
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(appendedScripts, []);
    assert.equal(window.VCPFrontendPlugins.get('vchat-dynamic-wallpaper'), undefined);
    assert.equal(window.document.querySelector('#vchat-dynamic-wallpaper-panel'), null);
    dom.window.close();
});

test('VCPLeonidaMotion 仅在雷奥奈达主题按需挂载监听，并保持镜像同步不变量与完整回收', async () => {
    const dom = new JSDOM(`<!doctype html><html data-ui-mode="next"><head></head><body>
        <div class="next-ui-topbar-actions"></div>
        <main class="main-content">
            <div class="chat-messages-container"><div id="chatMessages"></div></div>
            <div class="chat-input-area vcp-ui-scope">
                <div class="chat-input-card">
                    <textarea id="messageInput" style="transform: translateY(1px);"></textarea>
                    <div class="chat-input-actions"><button id="sendMessageBtn" class="chat-send-button">发送</button></div>
                </div>
            </div>
        </main>
    </body></html>`, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true
    });
    const { window } = dom;
    createRegistry(window);
    window.HTMLCanvasElement.prototype.getContext = () => null;
    window.localStorage.setItem('vcpLeonidaMotion.settings.v1', JSON.stringify({ foleySound: true }));

    let docListenerBalance = 0;
    const origDocAdd = window.document.addEventListener.bind(window.document);
    const origDocRemove = window.document.removeEventListener.bind(window.document);
    window.document.addEventListener = (type, fn, opts) => {
        docListenerBalance += 1;
        if (opts && typeof opts === 'object' && opts.signal) {
            opts.signal.addEventListener('abort', () => { docListenerBalance -= 1; }, { once: true });
        }
        return origDocAdd(type, fn, opts);
    };
    window.document.removeEventListener = (type, fn, opts) => {
        docListenerBalance -= 1;
        return origDocRemove(type, fn, opts);
    };

    let themeUnsubCount = 0;
    window.electronAPI = {
        onThemeUpdated: () => () => { themeUnsubCount += 1; }
    };
    let audioCloseCount = 0;
    window.AudioContext = class FakeAudioContext {
        constructor() {
            this.state = 'running';
            this.currentTime = 0;
            this.destination = {};
        }
        resume() {}
        createOscillator() {
            return {
                type: 'triangle',
                frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
                connect() {},
                start() {},
                stop() {}
            };
        }
        createGain() {
            return {
                gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
                connect() {}
            };
        }
        close() {
            this.state = 'closed';
            audioCloseCount += 1;
            return Promise.resolve();
        }
    };

    window.eval(readPlugin('VCPDistributedServer/Plugin/VCPLeonidaMotion/plugin.js'));
    const plugin = window.VCPFrontendPlugins.get('vcp-leonida-motion');
    assert.ok(plugin);
    assert.equal(plugin.isActive(), false);
    assert.equal(plugin.hasActiveListeners(), false);
    assert.equal(docListenerBalance, 0, '非雷奥奈达主题下不应挂载任何 document 全局监听器');

    // Activate Leonida theme via --vcp-theme-id
    window.document.documentElement.style.setProperty('--vcp-theme-id', '"leonida"');
    plugin.refreshActivation();
    assert.equal(plugin.isActive(), true);
    assert.equal(plugin.hasActiveListeners(), true);
    assert.ok(docListenerBalance > 0);

    const input = window.document.getElementById('messageInput');
    const card = window.document.querySelector('.chat-input-card');
    const mirror = window.document.querySelector('.leo-input-mirror');
    const sendBtn = window.document.getElementById('sendMessageBtn');

    // 1. Typing & transform sync + trailing newline zero-width pad
    input.value = 'Hello\n';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(card.classList.contains('leo-mirror-engaged'), true);
    assert.equal(mirror.style.display, 'block');
    assert.equal(mirror.style.transform, 'translateY(1px)');
    assert.ok(mirror.querySelector('[data-leo-nl-pad]'), '末尾孤立换行必须补零宽空格垫片');

    // 2. Single-line send clear WITHOUT input event -> zero ghost text & next-char condensing preserved
    sendBtn.click();
    input.value = ''; // Simulate chatManager.js silent clear
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(card.classList.contains('leo-mirror-engaged'), false);
    assert.equal(mirror.style.display, 'none');
    assert.equal(mirror.textContent, '');

    input.value = 'A';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(mirror.querySelectorAll('.leo-mirror-char').length, 1, '发送置空后下一句首字符应保留凝字动效');

    // 3. Chinese IME Order A (Chromium native: input(isComposing:true) fires BEFORE compositionend)
    input.value = '';
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));
    input.value = 'ni hao';
    input.dispatchEvent(new window.InputEvent('input', { bubbles: true, isComposing: true }));
    input.value = '你好';
    input.dispatchEvent(new window.InputEvent('input', { bubbles: true, isComposing: true }));
    input.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    assert.equal(mirror.querySelectorAll('.leo-mirror-char').length, 2, '中文 IME 上屏必须为每个汉字生成凝字 span');

    // 4. Chinese IME Order B (Windows TSF: duplicate input fires AFTER compositionend + mid-sentence insert)
    input.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));
    input.value = '你真好';
    input.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true, data: '真' }));
    input.dispatchEvent(new window.InputEvent('input', { bubbles: true, isComposing: false }));
    assert.equal(mirror.querySelectorAll('.leo-mirror-char').length, 1, '段中插入中文且伴随 TSF 尾随 input 时仍必须保留凝字 span');
    assert.equal(mirror.querySelector('.leo-mirror-char').textContent, '真');

    // 5. Silent programmatic write (Flowlock / Canvas placeholder) without input event
    input.value = '[来自: Flowlock] 注入指令';
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(card.classList.contains('leo-mirror-engaged'), true);
    assert.equal(mirror.style.display, 'block');
    assert.equal(mirror.textContent, '[来自: Flowlock] 注入指令');

    // Trigger WebAudio once so audioCtx is instantiated before destroy
    window.document.querySelector('.copy-code-button');
    const copyBtn = window.document.createElement('button');
    copyBtn.className = 'copy-code-button';
    window.document.body.appendChild(copyBtn);
    copyBtn.click();

    // 4. Switching away from Leonida immediately detaches active listeners
    window.document.documentElement.style.removeProperty('--vcp-theme-id');
    plugin.refreshActivation();
    assert.equal(plugin.isActive(), false);
    assert.equal(plugin.hasActiveListeners(), false);
    assert.equal(docListenerBalance, 0);

    // 5. Full destroy() cleans observers, unsubscribes IPC and closes AudioContext
    plugin.destroy();
    assert.equal(themeUnsubCount, 1);
    assert.equal(audioCloseCount, 1);
    assert.equal(window.document.querySelector('.leo-input-mirror'), null);
    assert.equal(window.VCPFrontendPlugins.get('vcp-leonida-motion'), undefined);
    dom.window.close();
});
