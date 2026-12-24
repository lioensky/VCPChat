'use strict';

const fs = require('fs-extra');
const path = require('path');
const { TopicMessageAdmission } = require('./topicMessageAdmission');
const { createTopicMessageAdmissionStore } = require('./topicMessageAdmissionStore');
const { conversationKey } = require('./historyMutationQueue');
const { onSenderGone } = require('../ipc/senderLifetime');

const RETRY_MS = 30000;
const STALE = Object.freeze({ success: false, code: 'STALE_REQUEST', error: '窗口已刷新，这次请求不再有效' });
const launchReplyId = token => `admission_${token}`; // 命名见 topicAdmissionSingleChat.js
const PENDING = Object.freeze({ success: true, pending: true });

async function createTopicMessageAdmissionHost({
    appDataRoot, historyQueue, validate, getMainWindow, ipcMain, logger = console,
    advanceGroup = null,
}) {
    // 单聊占用的登记，状态表见 docs/VChat-Stream-Core-P2-States.md。
    // token → launch；只在占用确实归还后删除，或在应用级宿主接手请求时移交。群聊的占用不在这里。
    const launches = new Map();
    // 主窗当前文档的标识，由 preload 生成、报到时登记。undefined：还没有文档报到；null：文档已离开，等下一份。
    let current, observed = null, unobserve = null;
    let disposed = false;
    const retracted = new Set(); // 已撤回的 token：非流式请求收不回来，迟到的回答不能再存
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
    const holds = launch => service.leases.get(conversationKey(launch.scope)) === launch.token;
    const forget = launch => {
        if (holds(launch)) return;
        clearTimeout(launch.timer);
        launches.delete(launch.token);
    };
    function open(token, scope, request = null) {
        const launch = { token, scope: structuredClone(scope), request, offered: false, acknowledged: false,
            claimed: false, stopped: false, returning: false, busy: 0, attempt: null, timer: null };
        launches.set(token, launch);
        return launch;
    }
    /** 唯一的归还：主进程里替它做的事都结束后释放，失败就一直重试。 */
    function giveBack(launch) {
        launch.returning = true;
        clearTimeout(launch.timer);
        if (launch.busy || disposed) return PENDING;
        launch.attempt ??= service.release(launch.scope, launch.token, { saved: true })
            .catch(error => logger.warn?.('[Admission] release failed, will retry', error.message))
            .then(receipt => {
                launch.attempt = null;
                forget(launch);
                if (!launches.has(launch.token)) return receipt;
                launch.timer = setTimeout(giveBack, RETRY_MS, launch);
                launch.timer.unref?.();
                return PENDING;
            });
        return launch.attempt;
    }
    async function during(launch, operation) {
        launch.busy++;
        try { return await operation(); }
        finally { if (!--launch.busy && launch.returning) void giveBack(launch); }
    }
    /** 把推进交给当前文档；没有文档就留着，等下一份报到。 */
    function offer(launch) {
        const target = sender();
        if (!target || current === null) return;
        observe(target);
        launch.offered = true;
        launch.timer = setTimeout(() => {
            void abandon(launch, '推进请求未获确认，已暂停');
        }, 15000);
        target.send('topic-admission:advance', launch.request);
    }
    /** 请求从没发出：这一轮留着，界面显示原因，用户点继续时重新推进。 */
    const abandon = (launch, error) => service.fail(launch.scope, launch.token, error, { started: false })
        .catch(() => {}).finally(() => forget(launch));
    const waiting = launch => launch.request && !launch.claimed && !launch.returning;
    function leave() {
        current = null;
        observed = null;
        unobserve?.();
        for (const launch of [...launches.values()]) {
            if (!waiting(launch) || launch.stopped) void giveBack(launch);
            else {
                clearTimeout(launch.timer);
                launch.offered = launch.acknowledged = false;
            }
        }
    }
    function observe(contents) {
        if (observed === contents) return;
        unobserve?.();
        observed = contents;
        unobserve = onSenderGone(contents, leave);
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
            offer(open(request.token, request.scope, request));
        },
        publish: entries => {
            const target = sender();
            if (!target) return;
            target.send('topic-admission:changed', entries);
            if (service.returned.length) target.send('topic-admission:returned', service.returnedMessages());
        },
        logger,
    });
    /** 请求即将发往模型。返回 null 表示占用已归还、已派发过，或发起它的文档已离开，不能再发。 */
    service.claimDispatch = (token, contents, document) => {
        if (![...service.leases.values()].includes(token)) return null;
        const launch = launches.get(token);
        if (!launch) return { questionId: null, toHost() {}, end() {} };
        if (launch.claimed || launch.returning || contents !== sender() || document !== current) return null;
        launch.claimed = true;
        let end;
        void during(launch, () => new Promise(resolve => { end = resolve; }));
        return {
            questionId: launch.request && !launch.request.automatic ? launch.request.messageId : null,
            toHost() { launches.delete(token); }, // 归应用级宿主：此后由它归还
            end, // 请求已结束
        };
    };
    /** 用户停止了已交出、还没发出的提问：当前文档自己收尾，换文档后只归还，不再重新生成。 */
    service.stopLaunch = messageId => {
        const launch = launches.get(String(messageId).replace(launchReplyId(''), ''));
        if (launch) launch.stopped = true;
    };
    /** 撤回还没归应用级宿主的一问一答：不再派发、不再保存，删掉后归还。不在登记里返回 null。 */
    service.retractLaunch = (token, contents, document, { userMessageId } = {}) => {
        const launch = launches.get(token);
        if (!launch) return null;
        if (contents !== sender() || document !== current || !launch.request
            || launch.request.automatic || launch.request.messageId !== userMessageId) return STALE;
        retracted.add(token);
        launch.returning = true;
        clearTimeout(launch.timer);
        return during(launch, () => service.removeRetracted(launch.scope, userMessageId, launchReplyId(token),
            item => item.role === 'assistant' && item.admissionToken === token));
    };
    /** 删掉一问一答，提问记账交还输入框：窗口刷新、删除拖得再晚都不丢。 */
    service.removeRetracted = async (scope, questionId, replyId, isReply = item => item.id === replyId) => {
        let question;
        const restore = historyQueue.forget?.(replyId); // 先忘掉，退出时的写入才不会又并回来
        try {
            await historyQueue.mutate(scope, history => {
                const isQuestion = item => item.role === 'user' && item.id === questionId;
                question = history.find(isQuestion);
                return history.filter(item => !isQuestion(item) && !isReply(item));
            }, { requireExisting: true });
        } catch (error) {
            restore?.();
            return { success: false, error: error.message || String(error) };
        }
        if (question) await service.returnMessage(scope, question, replyId).catch(error => logger.warn?.('[Admission] return failed', error.message));
        return { success: true };
    };
    await service.initialize();
    // documentAt：调用方文档标识所在的参数位置。换文档后才到的旧调用一律拒绝。
    const register = (channel, handler, documentAt = null) => {
        ipcMain.handle(channel, async (event, ...args) => {
            if (event.sender !== sender()) return { success: false, code: 'FORBIDDEN', error: '只有主聊天窗口可以操作排队' };
            if (documentAt !== null && args[documentAt] !== current) return STALE;
            try { return await handler(event, ...args); }
            catch (error) { return { success: false, error: error.message || String(error) }; }
        });
        channels.push(channel);
    };
    // 每份主窗文档能接收推进时报到一次。
    register('topic-admission:ready', (event, document) => {
        if (current !== null && document !== current) leave();
        observe(event.sender);
        current = document;
        for (const launch of launches.values()) if (waiting(launch) && !launch.offered) offer(launch);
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
        const launch = launches.get(terminal.admissionToken);
        if (launch) launch.stopped = true; // 已有结论，换文档后不再重新推进
        const save = async () => {
            await validate(target);
            if (retracted.has(terminal.admissionToken)) return { success: true, messageId: terminal.id, retracted: true };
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
        };
        return launch ? during(launch, save) : save();
    }, 2);
    register('topic-admission:cancel-pending', (_event, scope) => service.cancelPending(scope));
    register('topic-admission:list-returned', () => ({ success: true, messages: service.returnedMessages() }));
    register('topic-admission:confirm-returned', (_event, entryIds) => service.confirmReturned(entryIds));
    register('topic-admission:withdraw', (_event, scope, entryId) => service.withdraw(scope, entryId));
    register('topic-admission:resume', (_event, scope) => service.resume(scope));
    register('topic-admission:reconcile', (_event, scope, entryId) => service.reconcile(scope, entryId));
    register('topic-admission:acquire', async (event, scope, token) => {
        if (launches.has(token)) return service.acquire(scope, token);
        observe(event.sender);
        const launch = open(token, scope);
        const receipt = await during(launch, () => service.acquire(scope, token).finally(() => forget(launch)));
        return launch.returning ? STALE : receipt; // 写日志期间换了文档，已在归还
    }, 2);
    // 归还一经要求就归主进程；已在归还的占用不再接受别的结论。
    register('topic-admission:release', (_event, scope, token, value) => {
        const launch = launches.get(token);
        return launch && value?.saved !== false ? giveBack(launch) : service.release(scope, token, value);
    }, 3);
    const conclude = action => async (_event, scope, token, value) => {
        const launch = launches.get(token);
        if (launch?.returning) return PENDING;
        try { return await service[action](scope, token, value); }
        finally { if (launch) forget(launch); }
    };
    register('topic-admission:relay', conclude('relay'), 3);
    register('topic-admission:cancel-relay', (_event, scope, token) => service.cancelRelay(scope, token));
    register('topic-admission:fail', conclude('fail'), 3);
    register('topic-admission:uncertain', conclude('reportUncertain'), 3);
    register('topic-admission:ack', async (_event, token, error) => {
        const launch = launches.get(token);
        if (!launch || !waiting(launch) || !launch.offered || launch.acknowledged) return STALE;
        clearTimeout(launch.timer);
        launch.acknowledged = true;
        if (error) await abandon(launch, error);
        return { success: true };
    }, 2);
    return {
        service,
        async dispose() {
            disposed = true;
            unobserve?.();
            for (const launch of launches.values()) clearTimeout(launch.timer);
            launches.clear();
            await service.dispose();
            channels.forEach(channel => ipcMain.removeHandler(channel));
        },
    };
}

module.exports = { createTopicMessageAdmissionHost };