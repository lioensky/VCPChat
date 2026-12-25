'use strict';

const { JevDecisionMode, normalizeJevModeSettings } = require('./modes/jevDecisionMode');
const { randomUUID } = require('crypto');

function sessionKey(groupId, topicId) {
    return `${String(groupId)}\u0000${String(topicId)}`;
}

const HUMAN_BUDGET_RESET_TRIGGERS = new Set([
    'user_message',
    'continue',
    'random_opening',
    'manual_agent'
]);

function shouldResetAutonomousBudget(trigger) {
    return HUMAN_BUDGET_RESET_TRIGGERS.has(trigger);
}

function createAbortError(message = 'JEV 群聊会话已中止。') {
    const error = new Error(message);
    error.name = 'AbortError';
    error.code = 'GROUP_QUEUE_ABORTED';
    return error;
}

class JevGroupSessionOrchestrator {
    constructor({
        jevService,
        loadGroupConfig,
        loadActiveMembers,
        readHistory,
        runAgent,
        emitEvent = () => {},
        logger = console,
        random = Math.random,
        finalizeAdmission = null,
        transferWaitingAdmission = null,
        onAgentTurnCompleted = null,
        onSessionSettled = null
    } = {}) {
        if (!jevService) throw new TypeError('JevGroupSessionOrchestrator requires jevService.');
        if (typeof loadGroupConfig !== 'function') throw new TypeError('loadGroupConfig is required.');
        if (typeof loadActiveMembers !== 'function') throw new TypeError('loadActiveMembers is required.');
        if (typeof readHistory !== 'function') throw new TypeError('readHistory is required.');
        if (typeof runAgent !== 'function') throw new TypeError('runAgent is required.');
        this.decisionMode = new JevDecisionMode({ jevService, logger });
        this.loadGroupConfig = loadGroupConfig;
        this.loadActiveMembers = loadActiveMembers;
        this.readHistory = readHistory;
        this.runAgent = runAgent;
        this.emitEvent = emitEvent;
        this.logger = logger;
        this.random = random;
        this.finalizeAdmission = finalizeAdmission;
        this.transferWaitingAdmission = transferWaitingAdmission;
        this.onAgentTurnCompleted = typeof onAgentTurnCompleted === 'function' ? onAgentTurnCompleted : null;
        this.onSessionSettled = typeof onSessionSettled === 'function' ? onSessionSettled : null;
        this.sessions = new Map();
    }

    _createSession(groupId, topicId) {
        return {
            groupId,
            topicId,
            status: 'idle',
            trigger: null,
            queue: [],
            manualQueue: [],
            pendingTurnInstruction: null,
            currentAgentId: null,
            historyRevision: 0,
            arbitrationRevision: 0,
            dirty: false,
            autonomousRound: 0,
            speechCounts: {},
            latestUserMessageId: null,
            forceContinue: false,
            abortController: null,
            runPromise: null,
            lastContinueAt: 0,
            stopReason: null,
            stopRequested: false
        };
    }

    _getOrCreate(groupId, topicId) {
        const key = sessionKey(groupId, topicId);
        if (!this.sessions.has(key)) {
            this.sessions.set(key, this._createSession(groupId, topicId));
        }
        return this.sessions.get(key);
    }

    _snapshot(session) {
        return {
            groupId: session.groupId,
            topicId: session.topicId,
            status: session.status,
            running: Boolean(session.runPromise),
            currentAgentId: session.currentAgentId,
            queue: [...session.queue],
            manualQueue: [...session.manualQueue],
            autonomousRound: session.autonomousRound,
            historyRevision: session.historyRevision,
            dirty: session.dirty,
            stopReason: session.stopReason,
            stopRequested: session.stopRequested
        };
    }

    _emit(session, type, extra = {}) {
        const payload = {
            type,
            messageId: `jev_session_${session.groupId}_${session.topicId}`,
            context: {
                groupId: session.groupId,
                topicId: session.topicId,
                isGroupMessage: true,
                isJevGroupSession: true
            },
            session: this._snapshot(session),
            ...extra
        };
        try {
            this.emitEvent(payload);
        } catch (error) {
            this.logger.warn('[JevGroupSession] Failed to emit event:', error);
        }
    }

    getState(groupId, topicId) {
        return this._snapshot(this._getOrCreate(groupId, topicId));
    }

    notifyExternalMessage(groupId, topicId) {
        const session = this._getOrCreate(groupId, topicId);
        session.historyRevision += 1;
        session.dirty = true;
        this._emit(session, 'group_queue_updated', { reason: 'external_message' });
        return this._snapshot(session);
    }
    notifyHumanMessage(groupId, topicId, message, mentionedAgentIds = []) {
        const session = this._getOrCreate(groupId, topicId);
        session.historyRevision += 1;
        session.latestUserMessageId = message?.id || session.latestUserMessageId;
        session.autonomousRound = 0;
        session.speechCounts = {};
        session.dirty = true;

        const promoted = [];
        for (const agentId of mentionedAgentIds) {
            if (!agentId || agentId === session.currentAgentId || promoted.includes(agentId)) continue;
            promoted.push(agentId);
        }
        if (promoted.length > 0) {
            const promotedSet = new Set(promoted);
            session.queue = [
                ...promoted,
                ...session.queue.filter(agentId => !promotedSet.has(agentId))
            ];
            session.manualQueue = session.manualQueue.filter(agentId => !promotedSet.has(agentId));
        }

        this._emit(session, 'group_queue_updated', {
            reason: 'human_message',
            promotedAgentIds: promoted
        });
        return this._snapshot(session);
    }

    enqueueAgent(groupId, topicId, agentId) {
        const session = this._getOrCreate(groupId, topicId);
        // 正在发言的成员不重复排；但停止之后再邀请是新的要求，被停的那次可能根本没开口。
        if (!agentId || (agentId === session.currentAgentId && !session.stopRequested)) return this._snapshot(session);

        session.autonomousRound = 0;
        session.speechCounts = {};
        session.queue = session.queue.filter(id => id !== agentId);
        session.manualQueue = session.manualQueue.filter(id => id !== agentId);
        if (session.runPromise) {
            session.manualQueue.unshift(agentId);
        } else {
            session.queue.unshift(agentId);
        }
        this._emit(session, 'group_queue_updated', {
            reason: 'manual_agent',
            enqueuedAgentId: agentId
        });

        if (!session.runPromise) {
            this._startRun(session, { trigger: 'manual_agent' });
        }
        return this._snapshot(session);
    }

    /**
     * 点名签收：把指定成员提到 manualQueue 队首，并挂载一次性附加指令（仅对该成员生效一次，不改自治预算或模式）。
     */
    pinNextSpeaker(groupId, topicId, agentId, instruction = '') {
        const session = this._getOrCreate(groupId, topicId);
        if (!agentId) return this._snapshot(session);
        session.manualQueue = [agentId, ...session.manualQueue.filter(id => id !== agentId)];
        session.queue = session.queue.filter(id => id !== agentId);
        if (typeof instruction === 'string' && instruction.trim()) {
            session.pendingTurnInstruction = { agentId, text: instruction.trim() };
        }
        this._emit(session, 'group_queue_updated', {
            reason: 'pinned_speaker',
            enqueuedAgentId: agentId
        });
        return this._snapshot(session);
    }

    async handoffAdmission(groupId, topicId, token) {
        if (typeof token !== 'string' || !token) throw new TypeError('Admission token required');
        const session = this._getOrCreate(groupId, topicId);
        const options = session.admissionRunOptions;
        if (!session.runPromise || !options || session.stopRequested) {
            return { accepted: false, reason: 'not_accepting' };
        }
        if (typeof this.transferWaitingAdmission !== 'function') {
            throw new Error('JEV waiting admission transfer missing');
        }
        if (options.handoffBarrier || options.admissionToken) {
            return { accepted: false, reason: 'admission_pending' };
        }
        let unblock;
        options.handoffBarrier = new Promise(resolve => { unblock = resolve; });
        options.admissionToken = token;
        try {
            let result;
            do {
                result = await this.transferWaitingAdmission({
                    groupId, topicId, token, handoffOwner: options.handoffOwner,
                });
                // 发言者已经上路、只是还没登记等待：再找一次。寄存会让双方互等。
            } while (['NO_WAITING_SPEAKER', 'HANDOFF_CANCELLED'].includes(result?.code) && options.speaking
                && await new Promise(resolve => setImmediate(resolve, true)));
            if (result?.success) {
                options.admissionToken = null;
                return { accepted: true, transferred: true, token: result.token };
            }
            if (!['NO_WAITING_SPEAKER', 'HANDOFF_CANCELLED'].includes(result?.code)) {
                throw Object.assign(new Error(result?.error || result?.code || 'JEV handoff failed'),
                    { code: result?.code || 'HANDOFF_FAILED' });
            }
            if (session.admissionRunOptions !== options || session.stopRequested) {
                options.admissionToken = null;
                return { accepted: false, reason: 'not_accepting' };
            }
            return { accepted: true };
        } catch (error) {
            options.admissionToken = null;
            throw error;
        } finally {
            options.handoffBarrier = null;
            unblock();
        }
    }
    adoptAdmission(groupId, topicId, token) {
        if (typeof token !== 'string' || !token) throw new TypeError('Admission token required');
        const session = this._getOrCreate(groupId, topicId);
        const options = session.admissionRunOptions;
        if (!session.runPromise || !options || session.stopRequested) {
            return { accepted: false, reason: 'not_accepting' };
        }
        if (options.admissionToken && options.admissionToken !== token) {
            return { accepted: false, reason: 'admission_pending' };
        }
        options.admissionToken = token;
        return { accepted: true };
    }
    start(groupId, topicId, options = {}) {
        const session = this._getOrCreate(groupId, topicId);
        if (session.runPromise) {
            return { started: false, reason: 'already_running', state: this._snapshot(session) };
        }
        const pinnedAgentId = typeof options.pinnedAgentId === 'string' && options.pinnedAgentId.trim()
            ? options.pinnedAgentId.trim()
            : null;
        if (pinnedAgentId) {
            session.queue = [pinnedAgentId, ...session.queue.filter(id => id !== pinnedAgentId)];
            session.manualQueue = session.manualQueue.filter(id => id !== pinnedAgentId);
        } else if (options.initialAgentId) {
            session.queue.push(options.initialAgentId);
        }
        this._startRun(session, {
            trigger: options.trigger || 'user_message',
            randomOpening: options.randomOpening === true,
            forceContinue: options.forceContinue === true,
            admissionToken: options.admissionToken || null,
            ...(pinnedAgentId ? {
                pinnedAgentId,
                turnInstruction: typeof options.turnInstruction === 'string' ? options.turnInstruction : ''
            } : {})
        });
        return { started: true, state: this._snapshot(session), promise: session.runPromise };
    }

    async continue(groupId, topicId) {
        const session = this._getOrCreate(groupId, topicId);
        if (session.runPromise) {
            return { success: false, error: '群聊正在进行中。', state: this._snapshot(session) };
        }

        const groupConfig = await this.loadGroupConfig(groupId);
        const memberIds = Array.isArray(groupConfig?.members) ? groupConfig.members : [];
        const settings = normalizeJevModeSettings(groupConfig?.modeSettings?.jev, memberIds);
        const now = Date.now();
        if (now - session.lastContinueAt < settings.continueDebounceMs) {
            return { success: false, error: '操作过于频繁，请稍后再试。', state: this._snapshot(session) };
        }
        session.lastContinueAt = now;
        const result = this.start(groupId, topicId, {
            trigger: 'continue',
            forceContinue: true
        });
        return { success: result.started, ...result };
    }

    startRandomOpening(groupId, topicId) {
        return this.start(groupId, topicId, {
            trigger: 'random_opening',
            randomOpening: true
        });
    }

    _startRun(session, options) {
        session.trigger = options.trigger;
        if (shouldResetAutonomousBudget(options.trigger)) {
            session.autonomousRound = 0;
            session.speechCounts = {};
        }
        session.forceContinue = options.forceContinue === true;
        session.stopReason = null;
        session.stopRequested = false;
        if (options.pinnedAgentId && typeof options.turnInstruction === 'string' && options.turnInstruction.trim()) {
            session.pendingTurnInstruction = { agentId: options.pinnedAgentId, text: options.turnInstruction.trim() };
        } else if (!options.preservePendingTurnInstruction) {
            session.pendingTurnInstruction = null;
        }
        session.abortController = new AbortController();
        let admissionFailure = null;
        options.handoffOwner = randomUUID();
        session.admissionRunOptions = options;
        session.runPromise = this._runLoop(session, options)
            .catch(error => {
                if (session.abortController.signal.aborted) error = createAbortError();
                admissionFailure = error;
                if (error?.name !== 'AbortError') {
                    this.logger.error('[JevGroupSession] Session failed:', error);
                    session.stopReason = error?.code || 'session_error';
                    this._emit(session, 'group_queue_stopped', {
                        reason: session.stopReason,
                        error: error?.message || String(error)
                    });
                }
            })
            .finally(async () => {
                // Close acceptance before the first await in finalization.
                session.admissionRunOptions = null;
                await options.handoffBarrier;
                try {
                    if (options.admissionToken) {
                        if (typeof this.finalizeAdmission !== 'function') {
                            throw new Error('JEV admission finalizer missing');
                        }
                        await this.finalizeAdmission({
                            groupId: session.groupId, topicId: session.topicId,
                            token: options.admissionToken, error: admissionFailure,
                        });
                        options.admissionToken = null;
                    }
                } finally {
                session.status = 'idle';
                session.currentAgentId = null;
                // 停止会清空两个队列；此时还在的是停止或出错之后才到的邀请。
                const lateInvites = session.manualQueue;
                const latePending = session.pendingTurnInstruction
                    && lateInvites.includes(session.pendingTurnInstruction.agentId)
                    ? session.pendingTurnInstruction
                    : null;
                session.queue = [];
                session.manualQueue = [];
                session.pendingTurnInstruction = latePending;
                session.dirty = false;
                session.forceContinue = false;
                session.stopRequested = false;
                const wasAborted = admissionFailure?.name === 'AbortError';
                session.abortController = null;
                session.runPromise = null;
                const suppressSummaryOnStop = session.stopReason === 'user_request_stop'
                    || session.lastTurnSummarizedRevision === session.historyRevision;
                session.abortCurrentRequested = false;
                this._emit(session, 'group_queue_state', { reason: 'idle' });
                if (lateInvites.length > 0) {
                    session.queue = lateInvites;
                    this._startRun(session, {
                        trigger: 'manual_agent',
                        preservePendingTurnInstruction: Boolean(latePending)
                    });
                    return;
                }
                if (!wasAborted && !suppressSummaryOnStop && this.onSessionSettled) {
                    Promise.resolve(this.onSessionSettled({
                        groupId: session.groupId,
                        topicId: session.topicId,
                        stopReason: session.stopReason
                    })).catch(err => this.logger.warn('[JevGroupSession] onSessionSettled hook error:', err));
                }
                }
            });
        // 手动邀请起的一轮没有人等它的结果；收尾失败（如正在退出）不能成为未处理异常。
        session.runPromise.catch(error => this.logger.error('[JevGroupSession] Finalization failed:', error));
    }

    /** 调用者手里握着占用：让正在停止或收尾的上一轮放弃等待，并等它结束。 */
    async retire(groupId, topicId) {
        const session = this._getOrCreate(groupId, topicId);
        const { runPromise } = session;
        session.abortController?.abort();
        await runPromise?.catch(() => {});
    }

    _assertActive(session) {
        if (session.abortController?.signal.aborted) throw createAbortError();
    }

    async _runLoop(session, options) {
        const groupConfig = await this.loadGroupConfig(session.groupId);
        const activeMembers = await this.loadActiveMembers(groupConfig);
        const memberMap = new Map(activeMembers.map(member => [member.id, member]));
        const settings = normalizeJevModeSettings(
            groupConfig?.modeSettings?.jev,
            activeMembers.map(member => member.id)
        );
        if (activeMembers.length === 0) {
            session.stopReason = 'no_active_members';
            this._emit(session, 'group_queue_stopped', { reason: session.stopReason });
            return;
        }

        if (options.randomOpening === true && session.queue.length === 0) {
            const index = Math.min(
                activeMembers.length - 1,
                Math.floor(this.random() * activeMembers.length)
            );
            session.queue.push(activeMembers[index].id);
        }

        this._emit(session, 'group_queue_state', { reason: 'started' });

        while (true) {
            this._assertActive(session);

            while (session.queue.length > 0 || session.manualQueue.length > 0) {
                this._assertActive(session);
                if (session.manualQueue.length > 0) {
                    const promoted = session.manualQueue.shift();
                    session.queue = session.queue.filter(id => id !== promoted);
                    session.queue.unshift(promoted);
                }

                const agentId = session.queue.shift();
                const agent = memberMap.get(agentId);
                if (!agent) continue;
                session.status = 'speaking';
                session.currentAgentId = agentId;
                this._emit(session, 'group_queue_state', { reason: 'agent_started', agentId });

                while (options.handoffBarrier) await options.handoffBarrier;
                this._assertActive(session);
                const turnInstruction = session.pendingTurnInstruction?.agentId === agentId
                    ? session.pendingTurnInstruction.text
                    : '';
                if (turnInstruction) session.pendingTurnInstruction = null;
                const admissionToken = options.admissionToken || null;
                options.admissionToken = null;
                options.speaking = true;
                const agentTurnResult = await this.runAgent({
                    admissionToken,
                    handoffOwner: options.handoffOwner,
                    turnInstruction,
                    groupId: session.groupId,
                    topicId: session.topicId,
                    agent,
                    groupConfig,
                    signal: session.abortController.signal
                }).finally(() => { options.speaking = false; });
                this._assertActive(session);
                const turnAborted = Boolean(
                    session.abortCurrentRequested
                    || agentTurnResult?.interrupted === true
                );
                session.historyRevision += 1;
                session.currentAgentId = null;
                if (!turnAborted) {
                    session.speechCounts[agentId] = (session.speechCounts[agentId] || 0) + 1;
                    this._emit(session, 'group_queue_updated', {
                        reason: 'agent_completed',
                        completedAgentId: agentId
                    });
                    if (this.onAgentTurnCompleted) {
                        session.lastTurnSummarizedRevision = session.historyRevision;
                        Promise.resolve(this.onAgentTurnCompleted({
                            groupId: session.groupId,
                            topicId: session.topicId,
                            agentId
                        })).catch(err => this.logger.warn('[JevGroupSession] onAgentTurnCompleted hook error:', err));
                    }
                } else {
                    this._emit(session, 'group_queue_updated', {
                        reason: 'agent_interrupted',
                        interruptedAgentId: agentId
                    });
                }
                if (session.stopRequested) {
                    session.stopReason = turnAborted ? 'user_request_stop' : 'user_queue_stop';
                    this._emit(session, 'group_queue_stopped', {
                        reason: session.stopReason,
                        currentReplyCompleted: !turnAborted,
                        currentReplyInterrupted: turnAborted
                    });
                    return;
                }
            }

            if (session.autonomousRound >= settings.maxAutonomousRounds) {
                session.stopReason = 'safety_limit';
                const topicName = groupConfig?.topics?.find(t => t?.id === session.topicId)?.name || session.topicId;
                const safetyLimitMeta = {
                    occurred: true,
                    topicName,
                    autonomousRound: session.autonomousRound,
                    maxAutonomousRounds: settings.maxAutonomousRounds,
                    trigger: session.trigger || 'automatic'
                };
                const logPrefix = '\x1b[33m[JEV 自治上限]\x1b[0m';
                const logMsg = `${logPrefix} 连续自治裁决已达上限 (${session.autonomousRound}/${settings.maxAutonomousRounds})，本轮自动收拢 (触发源: ${safetyLimitMeta.trigger}, 话题: ${topicName})`;
                (this.logger?.warn || this.logger?.info || this.logger?.log || console.warn).call(this.logger || console, logMsg);
                this._emit(session, 'group_queue_stopped', {
                    reason: session.stopReason,
                    safetyLimit: safetyLimitMeta
                });
                return;
            }

            session.status = 'arbitrating';
            const candidateRound = session.autonomousRound + 1;
            const arbitrationRevision = session.historyRevision;
            session.arbitrationRevision = arbitrationRevision;
            session.dirty = false;
            const history = await this.readHistory(session.groupId, session.topicId);
            this._assertActive(session);
            this._emit(session, 'jev_arbitration_started', {
                autonomousRound: candidateRound
            });

            const decision = await this.decisionMode.decide(
                activeMembers,
                history,
                groupConfig,
                {
                    trigger: session.trigger,
                    autonomousRound: candidateRound,
                    forceContinue: session.forceContinue,
                    latestUserMessageId: session.latestUserMessageId,
                    speechCounts: session.speechCounts,
                    manuallyQueuedAgentIds: session.manualQueue
                },
                { signal: session.abortController.signal }
            ).catch(error => {
                // 裁决期间来了新消息，这次裁决本来就要作废，它的失败不该连累新消息。
                this._assertActive(session);
                if (session.historyRevision === arbitrationRevision) throw error;
            });
            this._assertActive(session);

            if (session.historyRevision !== arbitrationRevision) {
                session.dirty = true;
                this._emit(session, 'group_queue_updated', {
                    reason: 'stale_arbitration_discarded'
                });
                continue;
            }

            session.autonomousRound = candidateRound;
            session.forceContinue = false;

            this._emit(session, 'jev_arbitration_result', { decision });
            if (decision.shouldStop) {
                session.stopReason = decision.stopReason;

                // 🎯 仅在“用户发送消息后，Jev 第一刀判定全员无需回复（0 发言收敛）”时透出日志并挂载到事件
                // 若已有伙伴完成发言后的自然收官，则保持绝对静默，避免刷屏噪音
                const totalSpeechCount = Object.values(session.speechCounts || {}).reduce((sum, count) => sum + (Number(count) || 0), 0);
                let silentConvergenceMeta = null;

                if (totalSpeechCount === 0 && session.trigger === 'user_message') {
                    const topicName = groupConfig?.topics?.find(t => t?.id === session.topicId)?.name || session.topicId;
                    const reasonInfo = decision.stopReason || 'conversation_ended';
                    const endProb = typeof decision.endProbability === 'number' ? `${(decision.endProbability * 100).toFixed(1)}%` : 'N/A';
                    const conf = typeof decision.confidence === 'number' ? `${(decision.confidence * 100).toFixed(1)}%` : 'N/A';
                    
                    silentConvergenceMeta = {
                        occurred: true,
                        topicName,
                        reason: reasonInfo,
                        endProbability: endProb,
                        confidence: conf
                    };

                    const logPrefix = '\x1b[33m[JEV 仲裁收敛]\x1b[0m';
                    const logMsg = `${logPrefix} 用户发言已裁定收敛，无需伙伴回复 (原因: ${reasonInfo}, 结束概率: ${endProb}, 置信度: ${conf}, 话题: ${topicName})`;
                    (this.logger?.info || console.log).call(this.logger || console, logMsg);
                }

                this._emit(session, 'group_queue_stopped', {
                    reason: session.stopReason,
                    decision,
                    silentConvergence: silentConvergenceMeta
                });
                return;
            }

            const manualSet = new Set(session.manualQueue);
            session.queue = decision.selectedAgentIds.filter(agentId => !manualSet.has(agentId));
            if (session.manualQueue.length > 0) {
                session.queue.unshift(...session.manualQueue.splice(0));
            }
        }
    }

    async interrupt(groupId, topicId, options = {}) {
        const abortCurrent = options?.abortCurrent === true;
        const session = this._getOrCreate(groupId, topicId);
        const wasRunning = Boolean(session.runPromise);
        const isSpeaking = session.status === 'speaking' && Boolean(session.currentAgentId);
        const currentReplyContinues = isSpeaking && !abortCurrent;
        if (abortCurrent && isSpeaking) {
            session.abortCurrentRequested = true;
        }
        session.stopReason = abortCurrent
            ? 'user_request_stop'
            : (currentReplyContinues ? 'user_queue_stop_pending_current' : 'user_queue_stop');
        session.stopRequested = true;
        session.queue = [];
        session.manualQueue = [];
        session.pendingTurnInstruction = null;

        // 裁决尚未产生可见消息，可以立即取消；若未显式要求硬中断当前发言，已开始的 Agent 回复自然完成。
        if (!isSpeaking) {
            session.abortController?.abort();
        }
        this._emit(session, 'group_queue_stopped', {
            reason: session.stopReason,
            currentReplyContinues,
            ...(abortCurrent && isSpeaking ? { currentReplyInterrupted: true } : {})
        });
        return {
            success: true,
            wasRunning,
            currentReplyContinues,
            state: this._snapshot(session)
        };
    }
}

module.exports = {
    JevGroupSessionOrchestrator,
    sessionKey,
    createAbortError
};