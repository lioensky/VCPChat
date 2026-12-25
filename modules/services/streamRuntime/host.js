'use strict';
const path = require('node:path');
const { createStreamRuntime, readRuntimeSettings } = require('./index');
const { createApplicationSenderGuard } = require('../../ipc/applicationSender');
const { STREAM_LEVELS } = require('../streamSubscriptions');

const TOPIC = 'stream-runtime';
const DESKTOP = 'Desktopmodules/desktop.html', FORGE = 'ProjectForgemodules/projectforge.html';
const PUBLISH_EVERY_MS = 500;

/** 把运行态接到 Electron：读哪些窗口、怎样退出、谁能看。规则都在 index.js 等文件里。 */
function createStreamRuntimeHost({ app, BrowserWindow, dialog, ipcMain, hostHooks, stateSubscriptions, getMainWindow, settingsFile, userDataDir,
    appDataRoot, historyQueue, exclusive, hasActiveReplies, hasActiveGame = () => false, stopReply, stopGroupReply, log, logger = console }) {
    const settings = readRuntimeSettings(settingsFile);
    // 多个实例共用一份数据时，分不清哪些运行是别人正在做的，也不能抢同一个连接入口。
    if (!exclusive) Object.assign(settings, { recovery: false, remote: false });
    // 划词工具条在别的程序里选中文字时也会弹出来，不代表用户还开着应用
    const visible = window => !window.isDestroyed() && window.isVisible() && !window.webContents.getURL().includes('/assistant-bar.html');

    const shownWindows = () => {
        const main = getMainWindow();
        return { main: Boolean(main) && visible(main), other: BrowserWindow.getAllWindows().some(window => window !== main && visible(window)) };
    };

    /** 自动续聊由主窗口计时。窗口没有响应时按没有处理，否则永远退不出去。 */
    async function hasScheduledRounds(window) {
        if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false;
        let timer;
        const asked = window.webContents.executeJavaScript('window.flowlockManager?.hasScheduledRounds?.() === true', true).catch(() => false);
        try { return await Promise.race([asked, new Promise(resolve => { timer = setTimeout(resolve, 2000, false); })]); }
        finally { clearTimeout(timer); }
    }

    const runtime = createStreamRuntime({
        settings, dir: path.join(appDataRoot, 'stream-runtime'), pendingDir: `${path.resolve(userDataDir)}.pending`,
        stopReply, stopGroupReply, log, logger, historyQueue,
        residency: {
            // 正在进行的对局等人操作，不为它驻留，照旧由用户确认退出
            busy: () => hasActiveReplies() && !hasActiveGame(),
            upcoming: async () => !hasActiveGame() && hasScheduledRounds(getMainWindow()),
            visible: shownWindows,
            quitting: () => Boolean(app.isQuitting),
            quit: () => { app.isQuitting = true; app.quit(); },
        },
        // 窗口据此撤掉“保存失败”
        onReplySettled({ messageId, context }) {
            const window = getMainWindow();
            if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('vcp-stream-event', { type: 'stream-saved', messageId, context });
        },
        onInterruptedChanged: () => hostHooks.emit('tray:refresh', true),
        onGrantsChanged: () => hostHooks.emit('tray:refresh', true),
        async confirm({ name, tail, stop }) {
            const { response } = await dialog.showMessageBox({
                type: 'question', title: 'VChat 外部连接', noLink: true, buttons: ['拒绝', '允许'], defaultId: 0, cancelId: 0,
                message: `是否允许“${name}”连接 VChat？`,
                detail: `允许后，该程序可以查看正在生成的回复的状态${tail ? '和正文末尾的一小段' : ''}${stop ? '，并可以停止指定的回复' : ''}。\n连接仅限本机，可随时在托盘菜单中撤销。`,
            });
            return response === 1;
        },
    });

    // 不驻留时主窗口可能先关。之后看得见的窗口也都关了就退出：启动时建好的划词工具条一直隐藏着，不会触发 window-all-closed。
    if (!settings.resident && process.platform !== 'darwin') {
        let opened = false; // 启动途中主窗口还没建好时不算
        app.on('browser-window-created', (_event, window) => window.on('closed', () => {
            opened ||= Boolean(getMainWindow());
            if (opened && !app.isQuitting && !getMainWindow() && !shownWindows().other) app.quit();
        }));
    }

    // 授权和中断记录都只在有的时候才占一行菜单
    hostHooks.on('tray:menu-items', () => {
        const grants = runtime.grants(), interrupted = runtime.snapshot().interrupted.length;
        return [...(interrupted ? [{ label: `清除中断记录（${interrupted}）`, click: () => { void runtime.clearInterrupted().then(() => hostHooks.emit('tray:refresh', true)); } }] : []),
            ...(grants.length ? [{ label: '外部连接', submenu: grants.map(grant => ({ label: `撤销“${grant.name}”`,
            click: () => { runtime.revoke(grant.id).catch(error => dialog.showErrorBox('撤销未能保存', `连接已断开，但授权记录写入失败，重新启动后仍会有效：${error.message}`)); } })) }] : [])];
    });

    // 应用内只读：V工程收推送，桌面的性能监视器按自己的节奏来取。
    let timer = null;
    const unsubscribe = settings.monitor ? runtime.subscribe(type => {
        if (type === 'text' || timer || !stateSubscriptions.windowsFor(TOPIC)) return;
        timer = setTimeout(() => { timer = null; stateSubscriptions.publish(TOPIC, '', 'stream-runtime:changed', runtime.snapshot()); }, PUBLISH_EVERY_MS);
    }) : () => {};
    stateSubscriptions.declare(TOPIC, { describe: () => (settings.monitor ? runtime.snapshot() : null) });
    const isDesktop = createApplicationSenderGuard({ pages: [DESKTOP] }), isForge = createApplicationSenderGuard({ pages: [FORGE] });
    ipcMain.handle('stream-runtime:snapshot', event => {
        if (!settings.monitor) return null;
        if (isDesktop(event)) return runtime.snapshot({ level: settings.monitorTail ? STREAM_LEVELS.TAIL : STREAM_LEVELS.STATUS });
        return isForge(event) ? runtime.snapshot() : null;
    });
    return Object.freeze({ ...runtime, visible: shownWindows, dispose() { unsubscribe(); clearTimeout(timer); return runtime.dispose(); } });
}

module.exports = { createStreamRuntimeHost };
