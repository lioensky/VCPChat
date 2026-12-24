'use strict';

const fs = require('fs-extra');
const path = require('path');
const { TopicMessageAdmission } = require('./topicMessageAdmission');
const { createTopicMessageAdmissionStore } = require('./topicMessageAdmissionStore');
const { conversationKey } = require('./historyMutationQueue');
const { onSenderGone } = require('../ipc/senderLifetime');

async function createTopicMessageAdmissionHost({
    appDataRoot, historyQueue, validate, getMainWindow, ipcMain, logger = console,
    advanceGroup = null,
}) {
    // 交给窗口文档的占用：token → 推进请求（重新生成、续写没有请求）。归应用级宿主的请求发出后移出。
    // 文档在请求发出前消失时，由下一份文档接着推进，否则没有人归还占用，话题会一直排队到重启。
    const launches = new Map();
    const watched = new WeakSet(), loading = new WeakSet(); // loading：旧文档已换掉，新文档还没报到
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
    function watch(contents) {
        if (watched.has(contents)) return;
        watched.add(contents);
        onSenderGone(contents, () => {
            watched.delete(contents);
            loading.add(contents);
            for (const launch of launches.values()) {
                if (launch.contents !== contents) continue;
                clearTimeout(launch.timer);
                launch.lost = true;
            }
        });
    }
    function launchAdvance(launch) {
        const target = sender();
        if (!target) throw new Error('主聊天窗口不可用');
        watch(target);
        Object.assign(launch, { contents: target, lost: loading.has(target), acknowledged: false });
        launches.set(launch.request.token, launch);
        if (launch.lost) return; // 等新文档就绪
        launch.timer = setTimeout(() => {
            launches.delete(launch.request.token);
            launch.reject(new Error('推进请求未获确认，已暂停'));
        }, 15000);
        target.send('topic-admission:advance', launch.request);
    }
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
            let stored = null; // 随通知带回，界面不必为自己发的这条重读历史
            await historyQueue.mutate(scope, history => {
                if (!history.some(item => item.id === message.id)) {
                    const lastTimestamp = history.reduce((latest, item) => {
                        const value = Number(item.timestamp);
                        return Number.isFinite(value) ? Math.max(latest, value) : latest;
                    }, 0);
                    history.push({ ...message, timestamp: Math.max(Date.now(), lastTimestamp + 1) });
                }
                stored = scope.itemType === 'agent' && message.role === 'user' ? history.find(item => item.id === message.id) : null;
                return history;
            }, { requireExisting: true });
            try {
                send('topic-admission:committed', {
                    scope, messageId: message.id, ...(stored ? { message: stored } : {}),
                });
            } catch (error) { logger.warn?.('[Admission] history notification unavailable', error.message); }
        },
        advance: request => {
            if (request.scope.itemType === 'group') {
                if (typeof advanceGroup !== 'function') throw new Error('群聊推进运行时尚未接通，已暂停');
                // The callback accepts/schedules work, never awaits a whole group session.
                return advanceGroup(request, service);
            }
            return new Promise((resolve, reject) => {
            let accepted = false;
            const launch = { request, timer: null, dispatched: false,
                resolve() { accepted = true; resolve(); },
                // 重新推进时原来的等待可能早已结束，失败要另外收尾，否则占用没人归还。
                reject(error) {
                    if (accepted) void service.fail(request.scope, request.token, error);
                    else reject(error);
                } };
            try { launchAdvance(launch); }
            catch (error) {
                clearTimeout(launch.timer);
                launches.delete(request.token);
                reject(error);
            }
            });
        },
        publish: entries => {
            const target = sender();
            if (target) target.send('topic-admission:changed', entries);
        },
        logger,
    });
    /** 请求即将发往模型。返回 false 表示占用已归还，或发起它的文档已经消失，不能再发。 */
    service.claimDispatch = (token, hosted = false) => {
        if (![...service.leases.values()].includes(token)) return false;
        const launch = launches.get(token);
        if (!launch) return true;
        if (launch.lost) return false;
        if (hosted) launches.delete(token);
        else launch.dispatched = true;
        return true;
    };
    await service.initialize();
    const register = (channel, handler) => {
        ipcMain.handle(channel, async (event, ...args) => {
            if (event.sender !== sender()) return { success: false, code: 'FORBIDDEN' };
            try { return await handler(event, ...args); }
            catch (error) { return { success: false, error: error.message || String(error) }; }
        });
        channels.push(channel);
    };
    // 每份主窗文档能接收推进时报到一次。
    register('topic-admission:ready', async event => {
        watch(event.sender);
        loading.delete(event.sender);
        for (const [token, launch] of [...launches]) {
            if (!launch.lost) continue;
            launches.delete(token);
            const scope = launch.request?.scope ?? launch.scope;
            if (service.leases.get(conversationKey(scope)) !== token) continue;
            // 还没发出的原样再推进一次；已发出的随旧文档中断，和重新生成、续写一样只归还占用。
            if (launch.request && !launch.dispatched) {
                try { launchAdvance(launch); }
                catch (error) { launches.delete(token); launch.reject(error); }
            } else await service.release(scope, token, { saved: true });
        }
        return { success: true };
    });
    register('topic-admission:list', (_event, scope) => ({
        success: true, entries: service.queuePreview(scope),
    }));
    register('topic-admission:submit', (_event, request) => service.submit(request));
    register('topic-admission:persist-assistant', async (_event, scope, message) => {
        if (scope?.itemType !== 'agent' || typeof message?.id !== 'string' || !message.id
            || message.role !== 'assistant' || message.isThinking || message.isPendingStream) {
            throw new TypeError('终稿提交需要单聊目标与完整 assistant 消息');
        }
        const target = structuredClone(scope);
        const terminal = structuredClone(message);
        // This marker is written only as part of the terminal-history transaction.
        if (typeof terminal.admissionToken === 'string' && terminal.admissionToken) {
            terminal.admissionTerminal = true;
        }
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
    register('topic-admission:withdraw', (_event, scope, entryId) => service.withdraw(scope, entryId));
    register('topic-admission:resume', (_event, scope) => service.resume(scope));
    register('topic-admission:reconcile', (_event, scope, entryId) => service.reconcile(scope, entryId));
    register('topic-admission:acquire', async (event, scope, token) => {
        watch(event.sender);
        const receipt = await service.acquire(scope, token);
        if (receipt.success && !launches.has(token)) {
            launches.set(token, { scope: structuredClone(scope), contents: event.sender, lost: loading.has(event.sender), timer: null });
        }
        return receipt;
    });
    const settle = action => async (_event, scope, token, value) => {
        const receipt = await service[action](scope, token, value);
        if (receipt.success) launches.delete(token);
        return receipt;
    };
    register('topic-admission:release', settle('release'));
    register('topic-admission:relay', settle('relay'));
    register('topic-admission:cancel-relay', (_event, scope, token) => service.cancelRelay(scope, token));
    register('topic-admission:fail', settle('fail'));
    register('topic-admission:uncertain', settle('reportUncertain'));
    register('topic-admission:ack', (event, token, error) => {
        const launch = launches.get(token);
        if (!launch?.request || launch.contents !== event.sender || launch.lost || launch.acknowledged) return { success: false, code: 'STALE_REQUEST' };
        clearTimeout(launch.timer);
        launch.acknowledged = true;
        if (error) {
            launches.delete(token);
            launch.reject(new Error(String(error)));
        } else launch.resolve();
        return { success: true };
    });
    return {
        service,
        async dispose() {
            for (const launch of launches.values()) {
                clearTimeout(launch.timer);
                if (launch.request && !launch.acknowledged) launch.reject(new Error('Admission host stopped'));
            }
            launches.clear();
            await service.dispose();
            channels.forEach(channel => ipcMain.removeHandler(channel));
        },
    };
}

module.exports = { createTopicMessageAdmissionHost };