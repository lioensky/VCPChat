'use strict';

// 一条回复结束之后的事，全在主进程：系统通知、单聊话题的自动命名、心流锁的下一步，最后才是通知窗口刷新显示。
// 由聊天核心的结束帧触发（chatCoreHost.onFinished），窗口在不在、是否正在刷新都一样做。
// 每条回复只做一次：先在落盘的账上认领（replyEffectsLedger），认领到了才做；程序重启后既不重做，
// 上次运行没来得及处理的（见过开头、没等到结局）也会从历史里找回结局补做。

const SETTLED = new Set(['completed', 'cancelled', 'failed', 'retracted']);
const SIDE_CHAT_TOPIC = /^sidechat_/;

/** 历史里那条回复的结局：核心存下的回复都带 finishReason。 */
function phaseOfSaved(message) {
    return ['completed', 'cancelled', 'failed'].includes(message?.finishReason) ? message.finishReason : 'completed';
}

/**
 * @param {object} deps
 * @param {object} deps.core chatCoreHost：onFinished、onFrame
 * @param {object} deps.ledger replyEffectsLedger
 * @param {object} deps.flowlock flowlockService
 * @param {{ attempt: Function }} deps.autoTitle topicAutoTitle
 * @param {Function} deps.notify createReplyOutcomeNotifier 的结果
 * @param {(topic: object) => Promise<Array>} deps.readHistory 按核心的话题 { ownerType, ownerId, topicId } 读历史
 * @param {(channel: string, payload: object) => void} deps.send 发给主窗口；没有窗口时什么都不做
 */
function createChatReplyFinish({ core, ledger, flowlock, autoTitle, notify, readHistory, send, logger = console }) {
    let viewing = null; // 主窗口正在看的话题 { ownerType, ownerId, topicId }；只用来判断“通知是否多余”
    let recovered = false;
    const settling = new Set(); // 进行中的处理，供退出前与测试等待

    const guarded = async (label, run) => {
        try { return await run(); } catch (error) { logger.error(`[ChatReplyFinish] ${label}`, error); return null; }
    };

    async function findSaved(topic, id) {
        const history = await readHistory(topic);
        return Array.isArray(history) ? history.find(message => message?.id === id && message.role === 'assistant') || null : null;
    }

    async function finish({ id, topic, phase, error = null, message = null, pressure = null, lost = false } = {}) {
        if (!id || !topic?.ownerId || !topic.topicId) return;
        if (lost) {
            // 没看到结局（核心重启、视图已清除）：回复若已经存进历史，以存下的为准。
            const saved = await guarded('history lookup failed', () => findSaved(topic, id));
            if (saved) {
                message = saved;
                phase = phaseOfSaved(saved);
                if (phase !== 'failed') error = null;
            }
        }
        if (!await ledger.claim(id)) return;

        const outcome = { id, topic, phase, error, message, pressure };
        // 窗口只刷新显示（话题列表、条数、表情收尾、上下文读数）；不在就不发，重新载入时它自己读现状。
        await guarded('window refresh failed', () => send('chat-core:finished', outcome));

        const { ownerType, ownerId: agentId, topicId } = topic;
        const effects = [];
        if (ownerType === 'agent' && !SIDE_CHAT_TOPIC.test(String(topicId))) {
            const finishReason = message?.finishReason || phase;
            // 被停止与撤回的回复不通知。
            if (phase !== 'cancelled' && phase !== 'retracted' && finishReason !== 'cancelled') {
                effects.push(guarded('notification failed', () => notify({
                    status: phase === 'failed' ? 'failed' : 'completed',
                    messageId: message?.id || id,
                    context: { agentId, topicId },
                    content: typeof message?.content === 'string' ? message.content : '',
                    error,
                    isActiveTopic: viewing?.ownerType === 'agent' && viewing.ownerId === agentId && viewing.topicId === topicId,
                })));
            }
            if (phase === 'completed') effects.push(guarded('auto title failed', () => autoTitle.attempt({ agentId, topicId })));
        }
        effects.push(guarded('flowlock failed', () => flowlock.settle(outcome)));
        await Promise.all(effects);
    }

    function track(promise) {
        settling.add(promise);
        promise.finally(() => settling.delete(promise));
        return promise;
    }

    /** 上次运行见过开头、没处理到结局的回复：已经在历史里的补做一次；还没有的留着，等核心补存后的结束帧。 */
    async function recover(frame) {
        const alive = new Set((frame.turns || []).map(turn => turn.id));
        for (const entry of await ledger.inherited()) {
            if (alive.has(entry.id) || ledger.isDone(entry.id)) continue;
            const saved = await guarded('history lookup failed', () => findSaved(entry.topic, entry.id));
            if (saved) await finish({ id: entry.id, topic: entry.topic, phase: phaseOfSaved(saved), message: saved });
        }
    }

    const stopFinished = core.onFinished(payload => { void track(finish(payload)); });
    const stopFrames = core.onFrame(frame => {
        for (const turn of frame.turns || []) {
            // 见到一条回复的开头就记账：此后哪怕程序崩了，下次启动也知道它的结局还没处理。
            if (turn.topic && !turn.gone && !SETTLED.has(turn.phase)) {
                void track(guarded('ledger failed', () => ledger.open(turn.id, turn.topic)));
            }
        }
        if (frame.reset && !recovered) {
            recovered = true;
            void track(guarded('recovery failed', () => recover(frame)));
        }
    });

    return {
        finish,
        /** 主窗口报告它正在看的话题；窗口没了就清掉。 */
        setViewing(topic) {
            viewing = topic?.ownerId && topic.topicId
                ? { ownerType: topic.ownerType, ownerId: topic.ownerId, topicId: topic.topicId }
                : null;
        },
        viewing: () => viewing,
        idle: async () => { while (settling.size) await Promise.allSettled([...settling]); },
        dispose() { stopFinished(); stopFrames(); },
    };
}

/**
 * 在主进程里装好“回复结束之后的事”与心流锁，返回 { finish, flowlock }。
 * 所有依赖由 main.js 给出，这里只负责把它们接起来。
 */
function installChatReplyFinish({
    ipcMain, core, getWindow, dataRoot, USER_DATA_DIR, AGENT_DIR, projectRoot,
    agentConfigManager, historyMutationQueue, settingsManager, logger = console,
}) {
    const path = require('path');
    const { createReplyEffectsLedger } = require('./replyEffectsLedger');
    const { createFlowlockClaims } = require('./flowlockClaims');
    const { createFlowlockService } = require('./flowlockService');
    const { createTopicAutoTitle } = require('./topicAutoTitle');
    const { createAgentTopicTitleSaver } = require('./agentTopicTitle');
    const { createDesktopTaskNotificationService, createReplyOutcomeNotifier } = require('./desktopTaskNotification');
    const { registerFlowlockIpc } = require('../ipc/flowlockHandlers');

    const liveContents = () => {
        const contents = getWindow()?.webContents;
        return contents && !contents.isDestroyed() ? contents : null;
    };
    const send = (channel, payload) => liveContents()?.send(channel, payload);
    const readSettings = async () => settingsManager.readSettings();
    const readAgentConfig = agentId => agentConfigManager.readAgentConfig(agentId);
    const readHistory = topic => historyMutationQueue.read({ itemId: topic.ownerId, itemType: topic.ownerType, topicId: topic.topicId });

    const flowlock = createFlowlockService({
        submit: (topic, prompt) => core.command('submit', { topic, trigger: 'reply', prompt, immediate: true }),
        claims: createFlowlockClaims({ agentConfigManager, historyMutationQueue, USER_DATA_DIR, AGENT_DIR, getChatCore: () => core }),
        readSettings, readAgentConfig,
        readHistory: (agentId, topicId) => readHistory({ ownerType: 'agent', ownerId: agentId, topicId }),
        parse: require('../../Flowlockmodules/flowlock-protocol').parse,
        publish: event => send('flowlock:event', event),
        logger,
    });
    const finish = createChatReplyFinish({
        core, flowlock, readHistory, send, logger,
        ledger: createReplyEffectsLedger({ file: path.join(dataRoot, 'ChatCoreEffects', 'ledger.json'), logger }),
        autoTitle: createTopicAutoTitle({
            readAgentConfig, readSettings,
            readHistory: (agentId, topicId) => readHistory({ ownerType: 'agent', ownerId: agentId, topicId }),
            generate: (...args) => require('../../Groupmodules/topicTitleManager').generateTitleFromAI(...args),
            saveTitle: createAgentTopicTitleSaver({ agentConfigManager }),
            logger,
        }),
        notify: createReplyOutcomeNotifier({
            service: createDesktopTaskNotificationService({ getMainWindow: getWindow, settingsManager: { readSettings }, projectRoot }),
            getAgentConfig: readAgentConfig,
        }),
    });
    registerFlowlockIpc({ ipcMain, flowlock, finish, getWindow });
    // 上次留下、还没认领的派工请求：启动后认领一次（以前靠窗口每次载入时做）。
    void flowlock.recoverPendingRequests().catch(error => logger.error('[Flowlock] Failed to recover pending requests:', error));
    return { finish, flowlock };
}

module.exports = { createChatReplyFinish, installChatReplyFinish };
