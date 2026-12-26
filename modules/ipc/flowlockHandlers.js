'use strict';

// 心流锁与主窗口之间的通道。会话与心跳在主进程（modules/services/flowlockService.js）；
// 窗口取现状（flowlock:state）、发启停等意图（flowlock:control），主进程用 flowlock:event 推显示事件。

function registerFlowlockIpc({ ipcMain, flowlock, finish = null, getWindow }) {
    // 只认主窗口的顶层页面：按本应用自己的窗口对象认，不看页面报来的字符串。
    const isMain = event => event.senderFrame === event.sender?.mainFrame && event.sender === getWindow()?.webContents;
    const watched = new WeakSet();

    // 窗口刷新、崩溃或关闭：它发起的压缩不会再有结果，它在看的话题也不作数了。
    function watch(contents) {
        if (!contents || watched.has(contents)) return;
        watched.add(contents);
        const gone = () => {
            flowlock.releaseOwner(contents);
            finish?.setViewing(null);
        };
        contents.on('did-navigate', gone);
        contents.on('render-process-gone', gone);
        contents.once('destroyed', gone);
    }

    const commands = {
        start: ({ agentId, topicId, options }) => flowlock.start(agentId, topicId, {
            startImmediately: options?.startImmediately === true,
            ...(typeof options?.prompt === 'string' ? { prompt: options.prompt } : {}),
            ...(Number.isFinite(options?.delaySeconds) ? { delaySeconds: options.delaySeconds } : {}),
        }),
        stop: ({ agentId, options }) => flowlock.stop(agentId, { silent: options?.silent === true }),
        'stop-all': async () => { await flowlock.stopAll(); return { success: true }; },
        prompt: ({ agentId, prompt }) => ({ success: flowlock.setCustomPrompt(agentId, prompt) }),
        heartbeat: ({ agentId, seconds }) => ({ success: flowlock.setNextHeartbeat(agentId, seconds) }),
        'claim-selection': ({ agentId, topicId }) => flowlock.claimPendingTopicForSelection(agentId, topicId),
        suspend: ({ agentId, topicId }, contents) => ({ success: true, lease: flowlock.suspendForContextCompaction(agentId, topicId, contents) }),
        resume: ({ lease }) => ({ success: flowlock.resumeAfterContextCompaction(lease) }),
        'compaction-ended': ({ lease }) => { flowlock.endContextCompaction(lease); return { success: true }; },
    };

    ipcMain.handle('flowlock:state', event => (isMain(event) ? flowlock.snapshot() : []));
    ipcMain.handle('flowlock:control', async (event, command, payload = {}) => {
        if (!isMain(event)) return { success: false, error: '仅主窗口可用' };
        const run = Object.hasOwn(commands, command) ? commands[command] : null;
        if (!run) return { success: false, error: '未知命令' };
        watch(event.sender);
        try {
            const result = await run(payload || {}, event.sender);
            return { ...result, sessions: flowlock.snapshot() };
        } catch (error) {
            return { success: false, error: error?.message || String(error), sessions: flowlock.snapshot() };
        }
    });
    // 主窗口正在看的话题：只是显示状态，用来判断某条回复的通知是否多余。
    ipcMain.on('chat-core:viewing', (event, topic) => {
        if (!isMain(event) || !finish) return;
        watch(event.sender);
        finish.setViewing(topic);
    });
}

module.exports = { registerFlowlockIpc };
