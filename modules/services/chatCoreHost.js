'use strict';

// 聊天核心在主进程的一端：窗口的意图交给核心；核心要发请求时，转给主窗口组装请求体。
// 请求体的组装移入核心后，这里只剩命令转发与事件订阅。
const { createChatCoreEffects } = require('./chatCoreEffects');

const COMMANDS = new Set(['submit', 'stop', 'withdraw', 'resume', 'confirm-returned', 'history', 'waiting']);
const RECONNECT_MS = 1000;

function createChatCoreHost({ ipcMain, getService, getWindow, hooks, logger = console }) {
    const waiting = new Map(); // 核心在等请求体的回复
    const listeners = new Set();
    let controller = null;
    let stopped = false;

    async function client() {
        const service = getService();
        const ready = service && (service.client || await service.lifecycle.start().catch(() => null));
        if (!ready) throw Object.assign(new Error('聊天核心未启动'), { code: 'CORE_UNAVAILABLE' });
        return service.client;
    }
    const toWindow = (channel, payload) => {
        const contents = getWindow()?.webContents;
        if (contents && !contents.isDestroyed()) contents.send(channel, payload);
    };
    const effects = createChatCoreEffects({ hooks, send: toWindow });
    listeners.add(effects.accept);
    function accept(frame) {
        if (frame.reset) waiting.clear();
        for (const turn of frame.turns || []) {
            if (turn.phase && turn.phase !== 'waiting') waiting.delete(turn.id);
        }
        for (const request of frame.prepare || []) {
            waiting.set(request.id, request);
            toWindow('chat-core:prepare', request);
        }
        for (const listener of listeners) {
            try { listener(frame); } catch (error) { logger.error('[ChatCore] listener failed', error); }
        }
    }
    async function watch() {
        while (!stopped) {
            try {
                controller = new AbortController();
                for await (const frame of (await client()).chatHostFrames({ signal: controller.signal })) accept(frame);
            } catch (error) {
                if (!stopped && error?.code !== 'CORE_UNAVAILABLE') logger.warn('[ChatCore] event stream lost', error?.message || error);
            }
            if (!stopped) await new Promise(resolve => setTimeout(resolve, RECONNECT_MS));
        }
    }
    async function command(name, body) {
        try {
            return { success: true, ...await (await client()).chat(name, body) };
        } catch (error) {
            return { success: false, error: error?.message || String(error), code: error?.code };
        }
    }
    async function prepared(answer) {
        const result = await command('prepared', answer);
        waiting.delete(answer.id);
        return result;
    }

    const fromWindow = handler => (event, ...args) => (
        event.sender === getWindow()?.webContents ? handler(...args) : { success: false, error: '仅主窗口可用' }
    );
    ipcMain.handle('chat-core:command', fromWindow((name, body) => (
        COMMANDS.has(name) ? command(name, body) : { success: false, error: '未知命令' }
    )));
    ipcMain.handle('chat-core:prepare-failed', fromWindow((topic, id, error) => prepared({ topic, id, error: String(error || '请求组装失败') })));
    ipcMain.handle('chat-core:preparing', fromWindow((topic, id) => command('preparing', { topic, id })));
    ipcMain.handle('chat-core:waiting', fromWindow(() => [...waiting.values()]));
    // 窗口用只读令牌直接订阅视图，正文不经主进程转发。
    ipcMain.handle('chat-core:view', fromWindow(async () => {
        try {
            await client();
            const { port, viewToken } = getService().lifecycle.handshake;
            return { success: true, url: `http://127.0.0.1:${port}/v1/chat/view`, token: viewToken };
        } catch (error) { return { success: false, error: error?.message || String(error) }; }
    }));
    void watch();

    return {
        command,
        prepared,
        track: effects.track,
        abandon: effects.abandon,
        isWaiting: id => waiting.has(id),
        onFrame(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        stop() { stopped = true; controller?.abort(); },
    };
}

module.exports = { createChatCoreHost };
