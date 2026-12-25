// 划词助手和语音窗口刷新：页面是空的，主进程要重新告诉它是哪个助手，但不能重复提问、不能接着念旧回复。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);

/** 只换掉 electron 和有副作用的依赖，窗口创建与导航处理用真代码。 */
function load(file, stubs) {
    const windows = [], listeners = new Map();
    class BrowserWindow extends EventEmitter {
        constructor() {
            super();
            this.sent = [];
            this.webContents = Object.assign(new EventEmitter(), {
                id: windows.length + 1,
                send: (channel, payload) => this.sent.push([channel, payload]),
                isDestroyed: () => false, getURL: () => '',
            });
            windows.push(this);
        }
        static getAllWindows() { return windows; }
        isDestroyed() { return false; } isVisible() { return false; } isMinimized() { return false; }
        focus() {} show() {} loadFile() {} destroy() {}
        async start(during) {
            this.webContents.emit('did-start-loading');
            this.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
            await during?.();
        }
        /** 载入或刷新一次。before 在新页面提交之前执行，between 在提交之后、载入完成之前执行。事件顺序与 Electron 44 实测一致。 */
        async load(between, before) {
            await this.start(before);
            this.webContents.emit('did-navigate');
            await between?.();
            this.webContents.emit('did-finish-load');
            this.webContents.emit('did-stop-loading');
        }
        data(channel) { return this.sent.filter(([name]) => name === channel).map(([, payload]) => payload); }
    }
    const electron = {
        BrowserWindow, nativeTheme: { shouldUseDarkColors: false }, screen: {}, app: {},
        ipcMain: { on: (name, fn) => listeners.set(name, fn), handle() {} },
        globalShortcut: { register: () => true, unregister() {} },
    };
    const target = require.resolve(file), original = Module._load;
    delete require.cache[target];
    Module._load = function (request, ...rest) {
        if (request === 'electron') return electron;
        return Object.hasOwn(stubs, request) ? stubs[request] : original.call(this, request, ...rest);
    };
    try { return { api: require(target), windows, electron, emit: (name, ...args) => listeners.get(name)({}, ...args) }; }
    finally { Module._load = original; delete require.cache[target]; }
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

async function assistant() {
    const settings = { assistantEnabled: false, assistantAgent: 'agent_1' };
    const adapter = { initialize: async () => {}, onSelection() {}, start: () => false, isActive: () => false, stop() {} };
    const app = load('../modules/ipc/assistantHandlers.js', {
        'fs-extra': { pathExists: async () => true, stat: async () => ({ mtimeMs: Math.random() }), readJson: async () => ({ ...settings }) },
        './agentHandlers': {}, '../services/windowService': {}, '../services/windowAppIds': {},
        '../assistant/assistant-rust-adapter': { createRustAssistantAdapter: () => adapter },
    });
    await app.api.initialize({ SETTINGS_FILE: 'settings.json' });
    const act = async action => { app.emit('assistant-action', action); await flush(); };
    await act('translate');
    const win = app.windows.at(-1);
    return { act, win, app, data: () => win.data('assistant-data').map(({ action, agentId }) => `${action}:${agentId}`) };
}

test('划词助手刷新：资料重新发一次，动作改为只打开，连刷两次也一样', async () => {
    const { act, win, data } = await assistant();
    await win.load();
    assert.deepEqual(data(), ['translate:agent_1']);
    await win.load();
    await win.load();
    assert.deepEqual(data(), ['translate:agent_1', 'open:agent_1', 'open:agent_1']);
    assert.equal(win.data('assistant-data').at(-1).selectedText, '', '不带旧的引用文本');
    await act('summarize');
    assert.equal(data().at(-1), 'summarize:agent_1', '页面在时，新动作照旧直接送到');
    await win.load();
    assert.deepEqual(data().slice(3), ['summarize:agent_1', 'open:agent_1']);
});

test('划词助手载入途中来的新动作：等页面载入完只交一次', async () => {
    const { act, win, data } = await assistant();
    await win.load();
    await win.load(() => act('explain'));
    assert.deepEqual(data(), ['translate:agent_1', 'explain:agent_1']);
});

test('划词助手刷新已开始、新页面还没提交时来的动作：交给新页面一次；刷新被取消就交给原来的页面', async () => {
    const { act, win, data } = await assistant();
    await win.load();
    await win.load(null, () => act('explain'));
    assert.deepEqual(data(), ['translate:agent_1', 'explain:agent_1']);
    await win.start(() => act('summarize'));
    assert.equal(data().length, 2, '还不能交给马上消失的页面');
    win.webContents.emit('did-stop-loading');
    assert.deepEqual(data().slice(2), ['summarize:agent_1']);
    await win.start();
    win.webContents.emit('did-stop-loading');
    assert.equal(data().length, 3, '取消了刷新，没有新动作就不重发');
    win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    win.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    await act('explain');
    assert.equal(data().at(-1), 'explain:agent_1', '页内跳转和子页面不算刷新');
});

test('划词助手和语音窗口每次载入都用当前的深浅色', async () => {
    const { win, app } = await assistant();
    await win.load();
    app.electron.nativeTheme.shouldUseDarkColors = true;
    await win.load();
    assert.deepEqual(win.data('assistant-data').map(item => item.theme), ['light', 'dark']);
    const voice = load('../modules/ipc/voiceHandlers.js', { './sovitsHandlers': { stopSpeechFrom() {} } });
    voice.api.initialize({ mainWindow: null, openChildWindows: [], settingsManager: { readSettings: async () => ({}) }, projectRoot: path.resolve('.') });
    voice.emit('open-voice-chat-window', { agentId: 'agent_2' });
    const window = voice.windows.at(-1);
    await window.load();
    voice.electron.nativeTheme.shouldUseDarkColors = true;
    await window.load();
    assert.deepEqual(window.data('voice-chat-data').map(item => item.theme), ['light', 'dark']);
});

test('首次载入没完成就又刷新：第一个动作不丢，也只交一次', async () => {
    const { win, data } = await assistant();
    win.webContents.emit('did-navigate');
    await win.load();
    assert.deepEqual(data(), ['translate:agent_1']);
});

test('语音窗口刷新：每次都告诉页面是哪个助手，并停掉上一页的朗读', async () => {
    const stopped = [];
    const app = load('../modules/ipc/voiceHandlers.js', { './sovitsHandlers': { stopSpeechFrom: sender => stopped.push(sender) } });
    app.api.initialize({ mainWindow: null, openChildWindows: [], settingsManager: { readSettings: async () => ({}) }, projectRoot: path.resolve('.') });
    app.emit('open-voice-chat-window', { agentId: 'agent_1' });
    const win = app.windows.at(-1);
    await win.load();
    await win.load();
    await win.load();
    await flush();
    assert.deepEqual(win.data('voice-chat-data').map(item => item.agentId), ['agent_1', 'agent_1', 'agent_1']);
    assert.equal(stopped.length, 3);
    assert.ok(stopped.every(sender => sender === win.webContents));
    assert.equal(win.data('voice-input-shortcut-status').length <= 1, true, '快捷键只在首次载入时配置');
});
