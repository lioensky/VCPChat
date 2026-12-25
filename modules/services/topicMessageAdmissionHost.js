'use strict';

/**
 * 旧排队服务在主进程剩下的一端。单聊与群聊话题的排队、占用与推进都在聊天核心里；
 * 这里只留一个历史写入口，和一份给旧的流式通道看的“空排队”。
 */
async function createTopicMessageAdmissionHost({ historyQueue, validate, getMainWindow, ipcMain }) {
    const channels = [];
    const sender = () => {
        const win = getMainWindow();
        return win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win.webContents : null;
    };
    // 窗口自己发请求的流式通道（chatStreamLane）仍会问“这个话题有没有排队”：排队都在核心里，这里恒为空。
    const service = Object.freeze({
        subscribe(listener) { listener([]); return () => {}; },
        queuePreview: () => [],
    });
    const register = (channel, handler) => {
        ipcMain.handle(channel, async (event, ...args) => {
            if (event.sender !== sender()) return { success: false, code: 'FORBIDDEN', error: '只有主聊天窗口可以操作排队' };
            try { return await handler(event, ...args); }
            catch (error) { return { success: false, error: error.message || String(error) }; }
        });
        channels.push(channel);
    };
    // 【历史写入口，待改经聊天核心】非流式回复、续写的终稿按标识写入单聊历史。
    // 核心提供“按标识写入一条消息”后由它接手，这里删除。
    register('topic-admission:persist-assistant', async (_event, scope, message) => {
        if (scope?.itemType !== 'agent' || typeof message?.id !== 'string' || !message.id
            || message.role !== 'assistant' || message.isThinking || message.isPendingStream) {
            throw new TypeError('终稿提交需要单聊目标与完整 assistant 消息');
        }
        const target = structuredClone(scope);
        const terminal = structuredClone(message);
        await validate(target);
        const result = await historyQueue.mutate(target, history => {
            const index = history.findIndex(item => item.id === terminal.id);
            if (index >= 0) {
                if (history[index].role !== 'assistant') throw new Error('终稿 ID 与非 assistant 消息冲突');
                history[index] = { ...history[index], ...terminal };
                if (!Array.isArray(terminal.assistantSegments)) delete history[index].assistantSegments;
            } else {
                history.push(terminal);
            }
            return history;
        }, { requireExisting: true });
        return { success: true, messageId: terminal.id, history: result.history };
    });
    return {
        service,
        async dispose() {
            channels.forEach(channel => ipcMain.removeHandler(channel));
        },
    };
}

module.exports = { createTopicMessageAdmissionHost };
