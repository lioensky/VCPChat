'use strict';

const fs = require('fs-extra');
const path = require('path');
const { TopicMessageAdmission } = require('./topicMessageAdmission');
const { createTopicMessageAdmissionStore } = require('./topicMessageAdmissionStore');

/**
 * 群聊排队在主进程的一端。单聊话题由聊天核心负责：窗口交来的单聊投递转给 submitAgent，
 * 这里不再为单聊登记占用、推进或接续。
 */
async function createTopicMessageAdmissionHost({
    appDataRoot, historyQueue, validate, getMainWindow, ipcMain, logger = console,
    advanceGroup = null, submitAgent = null,
}) {
    const channels = [];
    const sender = () => {
        const win = getMainWindow();
        return win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win.webContents : null;
    };
    const send = (channel, data) => {
        const target = sender();
        if (!target) throw new Error('主聊天窗口不可用');
        target.send(channel, data);
    };
    const service = new TopicMessageAdmission({
        validate,
        verifyTerminal: (scope, token) => historyQueue.run(scope, async () => {
            await validate(scope);
            const history = await historyQueue.read(scope);
            const matches = history.filter(message => message.role === 'assistant'
                && message.admissionToken === token && message.admissionTerminal === true
                && !message.isThinking && !message.isPendingStream && typeof message.id === 'string' && message.id);
            // Ambiguous evidence is not a safe completion proof.
            return matches.length === 1
                ? { verified: true, messageId: matches[0].id }
                : { verified: false };
        }),
        store: createTopicMessageAdmissionStore(path.join(appDataRoot, 'TopicMessageQueue', 'pending.json')),
        commit: async (scope, message) => {
            // validate must establish topic existence; never resurrect deleted folders.
            const file = historyQueue.getHistoryPath(scope.itemId, scope.topicId);
            if (!await fs.pathExists(file)) throw new Error('目标话题历史已不存在');
            await historyQueue.mutate(scope, history => {
                if (!history.some(item => item.id === message.id)) {
                    const lastTimestamp = history.reduce((latest, item) => {
                        const value = Number(item.timestamp);
                        return Number.isFinite(value) ? Math.max(latest, value) : latest;
                    }, 0);
                    history.push({ ...message, timestamp: Math.max(Date.now(), lastTimestamp + 1) });
                }
                return history;
            }, { requireExisting: true });
            try { send('topic-admission:committed', { scope, messageId: message.id }); }
            catch (error) { logger.warn?.('[Admission] history notification unavailable', error.message); }
        },
        advance: request => {
            if (typeof advanceGroup !== 'function') throw new Error('群聊推进运行时尚未接通，已暂停');
            // The callback accepts/schedules work, never awaits a whole group session.
            return advanceGroup(request, service);
        },
        publish: entries => {
            const target = sender();
            if (!target) return;
            target.send('topic-admission:changed', entries);
            if (service.returned.length) target.send('topic-admission:returned', service.returnedMessages());
        },
        logger,
    });
    await service.initialize();
    const register = (channel, handler) => {
        ipcMain.handle(channel, async (event, ...args) => {
            if (event.sender !== sender()) return { success: false, code: 'FORBIDDEN', error: '只有主聊天窗口可以操作排队' };
            try { return await handler(event, ...args); }
            catch (error) { return { success: false, error: error.message || String(error) }; }
        });
        channels.push(channel);
    };
    register('topic-admission:list', (_event, scope) => ({
        success: true, entries: service.queuePreview(scope),
    }));
    register('topic-admission:submit', (_event, request) => {
        if (request?.scope?.itemType === 'group') return service.submit(request);
        if (typeof submitAgent !== 'function') throw new Error('聊天核心未接通，单聊消息未投递');
        return submitAgent(request);
    });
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
    register('topic-admission:cancel-pending', (_event, scope) => service.cancelPending(scope));
    register('topic-admission:list-returned', () => ({ success: true, messages: service.returnedMessages() }));
    register('topic-admission:confirm-returned', (_event, entryIds) => service.confirmReturned(entryIds));
    register('topic-admission:withdraw', (_event, scope, entryId) => service.withdraw(scope, entryId));
    register('topic-admission:resume', (_event, scope) => service.resume(scope));
    register('topic-admission:reconcile', (_event, scope, entryId) => service.reconcile(scope, entryId));
    return {
        service,
        async dispose() {
            await service.dispose();
            channels.forEach(channel => ipcMain.removeHandler(channel));
        },
    };
}

module.exports = { createTopicMessageAdmissionHost };
