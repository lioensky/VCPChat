'use strict';

// 心流锁在主进程的一端：会话、心跳定时与“下一轮发不发”的判断都在这里，心跳经聊天核心以 immediate 提交。
// 窗口只显示状态、发启停（Flowlockmodules/flowlock.js）：窗口刷新或不在，心流照常进行。
// 每个 Agent 最多一个活动会话，绑定一个话题；多个 Agent 并行。会话只在内存里，程序退出即结束。

const HEARTBEAT_PREFIX = '[系统提示:]';
const DEFAULT_CONTINUE_PROMPT = '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。';
const SIDE_CHAT_TOPIC = /^sidechat_/;

/** 心跳一律带系统提示标记，免得后端把它当成普通的用户发言；已有前缀的不重复加。 */
function normalizeHeartbeatPrompt(prompt) {
    const normalized = typeof prompt === 'string' ? prompt.trim() : '';
    if (/^\[系统提示:\]/.test(normalized)) return normalized;
    return `${HEARTBEAT_PREFIX}${normalized ? ` ${normalized}` : ''}`;
}

/**
 * @param {object} deps
 * @param {(topic: object, prompt: string, receipt?: object) => Promise<object>} deps.submit 向聊天核心提交一轮心跳（immediate）；带回执时重发不多发一轮
 * @param {object} deps.claims flowlockClaims：{ claim, confirm, restore, listPending }
 * @param {() => Promise<object>} deps.readSettings
 * @param {(agentId: string) => Promise<object>} deps.readAgentConfig
 * @param {(agentId: string, topicId: string) => Promise<Array>} deps.readHistory
 * @param {(text: string) => object} deps.parse 回复里的控制协议（flowlock-protocol.js）
 * @param {(event: object) => void} [deps.publish] 给窗口的显示事件：state、toast、heartbeat、topics
 */
function createFlowlockService({
    submit, claims, readSettings, readAgentConfig, readHistory, parse,
    publish = () => {}, logger = console,
    timers = { setTimeout, clearTimeout }, now = Date.now,
}) {
    /** @type {Map<string, object>} agentId -> 会话 */
    const sessions = new Map();
    const claimedRequestIds = new Set();
    const leases = new Map(); // 凭据 -> 压缩挂起：{ token, agentId, topicId, session, generation, owner }
    let leaseSerial = 0;

    const emit = event => {
        try { publish(event); } catch (error) { logger.error('[Flowlock] publish failed', error); }
    };
    const toast = (message, level) => emit({ type: 'toast', message, level });
    const changed = () => emit({ type: 'state', sessions: snapshot() });
    const isActive = session => Boolean(session && session.status === 'active');

    async function resolveAgentDisplayName(agentId, preferredName = null) {
        const normalize = value => typeof value === 'string' && value.trim() ? value.trim() : null;
        const known = normalize(preferredName) || normalize(sessions.get(agentId)?.agentName);
        if (known) return known;
        try {
            const configName = normalize((await readAgentConfig(agentId))?.name);
            if (configName) return configName;
        } catch (error) {
            logger.warn(`[Flowlock] Failed to resolve display name for agent ${agentId}:`, error);
        }
        return agentId;
    }

    function clearTimer(session) {
        if (session.pendingTimer) timers.clearTimeout(session.pendingTimer);
        session.pendingTimer = null;
    }

    /** @param {object} options { startImmediately, prompt, delaySeconds, agentName, idleOnly } */
    async function start(agentId, topicId, options = {}) {
        if (!agentId || !topicId) return { success: false, message: '缺少 agentId 或 topicId' };

        const idleOnly = options.idleOnly === true;
        if (idleOnly && sessions.has(agentId)) return { success: false, message: 'Agent 已有心流会话' };
        // 这位 Agent 已有会话：先停掉旧的。
        if (sessions.has(agentId)) await stop(agentId);

        const { startImmediately = false, prompt = null, delaySeconds = null, agentName: preferredAgentName = null } = options;
        const agentName = await resolveAgentDisplayName(agentId, preferredAgentName);
        if (idleOnly && sessions.has(agentId)) return { success: false, message: 'Agent 已有心流会话' };
        const settings = await Promise.resolve().then(readSettings).catch(() => null) || {};
        const defaultDelay = delaySeconds ?? settings.flowlockContinueDelay ?? 5;

        sessions.set(agentId, {
            agentId, agentName, topicId,
            status: 'active',
            generation: 0,
            activeMessageId: null,
            settledMessageId: null,
            awaitingReply: false,
            pendingTimer: null,
            round: 0,
            retryCount: 0,
            maxRetries: 3,
            defaultDelaySeconds: defaultDelay,
            nextDelaySeconds: null,
            defaultPrompt: prompt,
            nextPrompt: null,
            startedAt: now(),
            lastTriggeredAt: null,
            lastCompletedAt: null,
            nextHeartbeatAt: null,
            lastControlMessageId: null,
            lastError: null,
            completionReason: null,
            contextCompactionLease: null,
            claimRequestId: null,
            claimConfirmed: false,
        });
        toast(`Agent "${agentName}" 心流锁已启动`, 'success');
        if (startImmediately) scheduleNextRound(agentId, 500);
        changed();
        return { success: true, message: '心流锁已启动' };
    }

    /** @param {object} [options] { silent } */
    async function stop(agentId, options = {}) {
        const session = sessions.get(agentId);
        if (!session) return { success: false, message: '心流锁未运行' };

        clearTimer(session);
        // 换代：已经排上的定时与迟到的压缩答复都不再作数。
        session.generation++;
        session.status = 'stopped';
        session.completionReason = session.completionReason || 'manual_stop';
        sessions.delete(agentId);
        // 认领的请求还没发出第一轮心跳就停了：算办完，免得下次启动又接着做。
        confirmClaim(session);
        for (const [token, lease] of leases) if (lease.session === session) leases.delete(token);
        changed();

        const agentName = await resolveAgentDisplayName(agentId, session.agentName);
        if (!options.silent) toast(`Agent "${agentName}" 心流锁已停止`, 'info');
        return { success: true, message: '心流锁已停止' };
    }

    async function stopAll() {
        for (const agentId of [...sessions.keys()]) await stop(agentId);
    }

    /** 认领的请求办完了（第一轮心跳已交给核心，或会话被停掉）：落盘确认。写不成只记日志，下次启动会再接着做一次，心跳的回执保证不重复。 */
    function confirmClaim(session) {
        if (!session.claimRequestId || session.claimConfirmed) return Promise.resolve();
        session.claimConfirmed = true;
        const requestId = session.claimRequestId;
        return Promise.resolve().then(() => claims.confirm(session.agentId, requestId))
            .catch(error => logger.error(`[Flowlock] Failed to confirm claimed request ${requestId}:`, error));
    }

    /** 目标 Agent 的心跳还在进行，或正为压缩挂起：派工的认领先让一让，等它这一轮结束。 */
    function isAgentBusyForHandoff(agentId, completingMessageId = null) {
        const existing = sessions.get(agentId);
        if (!isActive(existing)) return false;
        if (existing.contextCompactionLease) return true;
        return Boolean(existing.activeMessageId && existing.activeMessageId !== completingMessageId);
    }

    /** 在回复结束处认领 TopicSponsor 留下的请求，并把这位 Agent 唯一的会话交接过去。 */
    async function claimAndHandoffPendingTopic(agentId, constraints = {}) {
        if (!agentId) return { success: false, code: 'UNAVAILABLE' };
        const completingMessageId = typeof constraints?.completingMessageId === 'string' ? constraints.completingMessageId : null;
        if (isAgentBusyForHandoff(agentId, completingMessageId)) return { success: false, code: 'AGENT_BUSY_DEFERRED' };

        const result = await claims.claim(agentId, {
            ...constraints, ...(sessions.has(agentId) ? { skipIdleOnly: true } : {}),
        });
        if (!result?.success) {
            if (result?.code === 'CONFLICT') {
                logger.error(`[Flowlock] Multiple pending requests for ${agentId}; handoff rejected.`, result.conflicts);
                toast(`Agent "${agentId}" 存在多个待认领 Flowlock 话题，已拒绝自动交接`, 'warning');
            }
            return result || { success: false, code: 'CLAIM_FAILED' };
        }

        const claim = result.claim;
        if (!claim?.requestId || claimedRequestIds.has(claim.requestId)) return { success: false, code: 'DUPLICATE_CLAIM' };
        claimedRequestIds.add(claim.requestId);
        try {
            await handoffToClaim(claim);
            return { success: true, claim };
        } catch (error) {
            claimedRequestIds.delete(claim.requestId);
            logger.error(`[Flowlock] Failed to create session for claimed request ${claim.requestId}:`, error);
            await claims.restore(agentId, claim.requestId, `session_creation_failed:${error.message}`);
            return { success: false, code: 'HANDOFF_FAILED', error: error.message };
        }
    }

    async function handoffToClaim(claim) {
        const { agentId, topicId, heartbeatSeconds, prompt, requestId } = claim;
        if (!agentId || !topicId) throw new Error('认领结果缺少 agentId 或 topicId');

        const existing = sessions.get(agentId);
        if (claim.idleOnly && existing) throw new Error('Agent 已有心流会话，保留派工请求等待认领');
        if (!existing) {
            const started = await start(agentId, topicId, {
                idleOnly: claim.idleOnly === true, startImmediately: false, delaySeconds: heartbeatSeconds, prompt,
            });
            if (!started?.success) throw new Error(started?.message || 'Session 创建失败');
            const created = sessions.get(agentId);
            created.claimRequestId = requestId;
            created.claimConfirmed = false;
            created.nextPrompt = prompt || null;
            created.nextDelaySeconds = heartbeatSeconds;
            scheduleNextRound(agentId, heartbeatSeconds * 1000);
            emit({ type: 'topics', agentId });
            changed();
            return;
        }

        // 最后一条回复已经存好、也过了忙碌判断才到这里：结束这一轮，换到新话题。
        clearTimer(existing);
        existing.generation++;
        for (const [token, lease] of leases) if (lease.session === existing) leases.delete(token);
        confirmClaim(existing); // 上一个认领还没发出心跳就被新的取代：算办完
        Object.assign(existing, {
            contextCompactionLease: null, topicId, status: 'active', activeMessageId: null, awaitingReply: false,
            round: 0, retryCount: 0, lastError: null, completionReason: null, claimRequestId: requestId, claimConfirmed: false,
            defaultDelaySeconds: heartbeatSeconds, nextDelaySeconds: heartbeatSeconds,
            defaultPrompt: prompt || null, nextPrompt: prompt || null, nextHeartbeatAt: null,
        });
        scheduleNextRound(agentId, heartbeatSeconds * 1000);
        emit({ type: 'topics', agentId });
        changed();

        const displayName = await resolveAgentDisplayName(agentId, existing.agentName);
        toast(`Agent "${displayName}" 心流锁已交接到新话题`, 'success');
    }

    /** 认领全部待处理的请求（单聊自建、跨伙伴派发、群聊派发）。preferredAgentId 是刚结束的那条回复的 Agent。 */
    async function claimAllPendingTopics(preferredAgentId = null, completingMessageId = null) {
        let directClaimed = false;
        let anyClaimed = false;
        try {
            const result = await claims.listPending();
            if (!result?.success || !Array.isArray(result.requests) || result.requests.length === 0) {
                return { success: false, directClaimed: false };
            }
            const orderedAgents = [];
            const seenAgents = new Set();
            if (preferredAgentId && result.requests.some(request => request?.agentId === preferredAgentId)) {
                orderedAgents.push(preferredAgentId);
                seenAgents.add(preferredAgentId);
            }
            for (const request of result.requests) {
                if (request?.agentId && request?.requestId && !claimedRequestIds.has(request.requestId) && !seenAgents.has(request.agentId)) {
                    orderedAgents.push(request.agentId);
                    seenAgents.add(request.agentId);
                }
            }
            for (const targetAgentId of orderedAgents) {
                const constraints = targetAgentId === preferredAgentId && completingMessageId ? { completingMessageId } : {};
                const handoff = await claimAndHandoffPendingTopic(targetAgentId, constraints);
                if (handoff?.success) {
                    anyClaimed = true;
                    if (targetAgentId === preferredAgentId) directClaimed = true;
                }
            }
        } catch (error) {
            logger.error('[Flowlock] Failed to scan cross-agent pending topics:', error);
        }
        return { success: anyClaimed, directClaimed };
    }

    /** 用户切到某个话题：它有还没认领的请求时，按话题认领并点火。 */
    async function claimPendingTopicForSelection(agentId, topicId) {
        if (!agentId || !topicId) return { success: false, code: 'INVALID_ARGS' };
        if (isTopicLocked(agentId, topicId)) return { success: true, alreadyLocked: true };
        return claimAndHandoffPendingTopic(agentId, { topicId });
    }

    /**
     * 启动后恢复上次留下的请求：一位 Agent 只有一条时按它认领，多条时认领最新的并归档其余。
     * 上次认领了、第一轮心跳却没发出的（程序中途退出）也在其中，接着做。
     */
    async function recoverPendingRequests() {
        const result = await claims.listPending({ includeClaimed: true });
        if (!result?.success || !Array.isArray(result.requests)) return;
        const byAgent = new Map();
        for (const request of result.requests) {
            byAgent.set(request.agentId, [...(byAgent.get(request.agentId) || []), request]);
        }
        for (const [agentId, requests] of byAgent) {
            if (requests.length === 1) await claimAndHandoffPendingTopic(agentId, { requestId: requests[0].requestId, resume: true });
            else if (requests.length > 1) await claimAndHandoffPendingTopic(agentId, { resume: true });
        }
    }

    /**
     * 一条回复结束了（聊天核心的结束帧）。心流的全部判断从这里开始：认领、协议、重试、下一轮。
     * @param {object} event { type: 'end'|'error', messageId, context: { agentId, topicId, isGroupMessage }, content, finishReason, error }
     */
    async function handleFinalizedMessage(event) {
        const { type, messageId, context, content, finishReason, error } = event || {};
        if (!context || !context.topicId || context.isGuestMessage === true) return;

        // 回复标识由聊天核心决定。心跳以 immediate 提交（话题当时空闲），此后本话题先结束的回复就是它。
        const waiting = context.isGroupMessage ? null : sessions.get(context.agentId);
        if (waiting?.awaitingReply && waiting.topicId === context.topicId) {
            waiting.awaitingReply = false;
            waiting.activeMessageId = messageId || null;
        }

        if (!context.isGroupMessage && context.agentId) {
            const suspended = sessions.get(context.agentId);
            if (suspended?.contextCompactionLease && suspended.topicId === context.topicId) {
                if (!suspended.activeMessageId || suspended.activeMessageId === messageId) {
                    suspended.lastCompletedAt = now();
                    suspended.activeMessageId = null;
                    changed();
                }
                return;
            }
        }

        const isUpstreamError = typeof content === 'string' && /^\s*\[ERROR\]/i.test(content);
        const failed = type === 'error' || finishReason === 'error';

        // 请求只能在这条回复完整存好之后认领；出错的回复不消费请求，留着以后恢复。
        if (!failed && !isUpstreamError) {
            const handoff = await claimAllPendingTopics(context.isGroupMessage ? null : context.agentId, messageId || null);
            if (!context.isGroupMessage && handoff?.directClaimed) return;
        }
        if (context.isGroupMessage || !context.agentId) return;

        const protocol = !failed && !isUpstreamError && typeof content === 'string' ? parse(content) : null;
        let session = sessions.get(context.agentId);

        // AI 可以在普通回复的末尾自己进入心流锁；上游报错的回复不算。
        if (!isUpstreamError && !isActive(session) && protocol?.shouldStart) {
            await start(context.agentId, context.topicId, { startImmediately: false });
            session = sessions.get(context.agentId);
        }
        if (!isActive(session)) return;
        if (context.topicId !== session.topicId) return;
        // 只认本会话那一轮的回复，别的来源的消息不触发下一轮。
        if (session.activeMessageId && messageId !== session.activeMessageId) return;
        // 请求被拒时，出错事件和提交抛出的错误都会到这里，同一轮只计一次。
        if (failed && messageId && messageId === session.settledMessageId) return;
        session.settledMessageId = messageId || null;
        session.lastCompletedAt = now();
        session.activeMessageId = null;

        // 上游报错（代理连不上、重试到头等）的回复：中断心流锁，免得没完没了地重试。
        if (isUpstreamError) {
            session.completionReason = 'upstream_error';
            session.lastError = content.trim();
            logger.error(`[Flowlock] Agent ${context.agentId} received upstream error reply, aborting flowlock:`, session.lastError.substring(0, 100));
            const agentName = await resolveAgentDisplayName(context.agentId, session.agentName);
            toast(`Agent "${agentName}" 收到上游回复报错，心流锁已自动中断`, 'error');
            await stop(context.agentId, { silent: true });
            return;
        }

        if (failed) {
            session.lastError = error || 'Unknown error';
            session.retryCount++;
            if (session.retryCount >= session.maxRetries) {
                toast(`Agent "${context.agentId}" 心流锁续写失败次数过多，已自动停止`, 'error');
                session.completionReason = 'max_retries_exceeded';
                await stop(context.agentId);
                return;
            }
            toast(`Agent "${context.agentId}" 续写失败，正在重试 (${session.retryCount}/${session.maxRetries})`, 'warning');
            scheduleNextRound(context.agentId, session.defaultDelaySeconds * 1000);
            changed();
            return;
        }

        session.retryCount = 0;
        if (protocol?.hasCommands) {
            // 收场的优先级：Fail > Complete > Stop（解析时已定）。
            if (protocol.terminalType === 'fail') {
                session.completionReason = 'agent_fail';
                session.lastError = protocol.failReason || null;
                await stop(context.agentId);
                return;
            }
            if (protocol.terminalType === 'complete' || protocol.terminalType === 'stop') {
                session.completionReason = protocol.terminalType === 'complete' ? 'agent_complete' : 'agent_stop';
                await stop(context.agentId);
                return;
            }
            if (protocol.nextHeartbeatSeconds !== null) session.nextDelaySeconds = protocol.nextHeartbeatSeconds;
            if (protocol.nextPrompt !== null) session.nextPrompt = protocol.nextPrompt;
        }
        scheduleNextRound(context.agentId, (session.nextDelaySeconds ?? session.defaultDelaySeconds) * 1000);
        changed();
    }

    /**
     * 窗口开始压缩一个话题的上下文：心跳让路，但不放开 Agent 与话题的绑定。
     * 凭据记着会话与它当时的代数，停止、重启、交接之后迟到的压缩答复不会把它们撤销。
     * owner 是发起压缩的窗口，窗口刷新或关闭时由 releaseOwner 收回。
     */
    function suspendForContextCompaction(agentId, topicId, owner = null) {
        const session = sessions.get(agentId);
        const matched = isActive(session) && session.topicId === topicId ? session : null;
        if (matched?.contextCompactionLease) return matched.contextCompactionLease.token;
        const lease = { token: `lease_${++leaseSerial}`, agentId, topicId, session: matched, generation: null, owner };
        if (matched) {
            clearTimer(matched);
            matched.nextHeartbeatAt = null;
            matched.generation++;
            lease.generation = matched.generation;
            matched.contextCompactionLease = lease;
            changed();
        }
        leases.set(lease.token, lease);
        return lease.token;
    }

    /** 压缩已经存好：恢复心跳。 */
    function resumeAfterContextCompaction(token) {
        const lease = leases.get(token);
        if (!lease) return false;
        leases.delete(token);
        const session = lease.session;
        if (!session || sessions.get(lease.agentId) !== session || !isActive(session)
            || session.topicId !== lease.topicId || session.generation !== lease.generation
            || session.contextCompactionLease !== lease) return false;
        session.contextCompactionLease = null;
        session.lastError = null;
        if (!session.activeMessageId) {
            scheduleNextRound(session.agentId, (session.nextDelaySeconds ?? session.defaultDelaySeconds) * 1000);
        }
        changed();
        return true;
    }

    /** 压缩结束（成败都算）：没失败的已经恢复过；失败的会话保持挂起，等下一次压缩成功。 */
    function endContextCompaction(token) {
        const lease = leases.get(token);
        if (lease && !lease.session) leases.delete(token);
    }

    /** 发起压缩的窗口刷新或关掉了：它手里的压缩不会再有结果，挂起的会话恢复心跳，放不下时由核心再请求压缩。 */
    function releaseOwner(owner) {
        for (const lease of [...leases.values()]) {
            if (lease.owner !== owner) continue;
            if (!resumeAfterContextCompaction(lease.token)) leases.delete(lease.token);
        }
    }

    const isCompactingElsewhere = session => [...leases.values()].some(lease => (
        !lease.session && lease.agentId === session.agentId && lease.topicId === session.topicId
    ));

    function scheduleNextRound(agentId, delayMs) {
        const session = sessions.get(agentId);
        if (!isActive(session) || session.contextCompactionLease) return;
        clearTimer(session);
        const generation = session.generation;
        session.nextHeartbeatAt = now() + delayMs;
        session.pendingTimer = timers.setTimeout(() => {
            session.pendingTimer = null;
            if (session.generation !== generation) return; // 已经换代的定时不作数
            triggerRound(agentId).catch(error => logger.error('[Flowlock] round failed', error));
        }, delayMs);
    }

    /** 提交一轮心跳。请求、收流与保存都在聊天核心；回复结束由 handleFinalizedMessage 接着处理。 */
    async function submitHeartbeat(session, prompt, isCurrent) {
        const settings = await readSettings() || {};
        if (!settings.vcpServerUrl) throw new Error('VCP 服务器 URL 未配置');

        let text = prompt;
        if (!text || !text.trim()) {
            // 没有指定提示词：已经有过回复就请它继续，否则只发标记。
            const history = await readHistory(session.agentId, session.topicId);
            if (!Array.isArray(history)) throw new Error(`无法读取历史记录: ${history?.error || 'unknown'}`);
            text = history.some(message => message?.role === 'assistant' && !message.isThinking)
                ? settings.continueWritingPrompt || DEFAULT_CONTINUE_PROMPT
                : '';
        }
        text = normalizeHeartbeatPrompt(text);

        if (!isCurrent()) throw new Error('心流会话已停止、切换或挂起');
        if (isCompactingElsewhere(session)) throw new Error('上下文压缩期间不能发送心流心跳');

        // 回复结束的事件可能先于命令的答复到达，提交前就开始等。
        session.awaitingReply = true;
        // 认领来的请求的第一轮：带回执提交。上次运行若已经交出去、只是没来得及确认，核心认出重发，不多发一轮。
        const first = session.claimRequestId && !session.claimConfirmed ? session.claimRequestId : null;
        const result = await submit(
            { ownerType: 'agent', ownerId: session.agentId, topicId: session.topicId }, text,
            first ? { key: `flowlock:${first}`, fingerprint: first } : undefined,
        );
        if (result?.success && first) await confirmClaim(session);
        if (!result?.success) {
            // 话题忙（核心以 CONFLICT 拒绝 immediate）：改期，不算失败。
            throw Object.assign(new Error(`话题暂不可续写：${result?.error || result?.code || '占用中'}`), {
                code: result?.code === 'CONFLICT' ? 'TOPIC_BUSY' : result?.code,
            });
        }
        return result;
    }

    async function triggerRound(agentId) {
        const session = sessions.get(agentId);
        if (!isActive(session) || session.contextCompactionLease) return;

        session.round++;
        session.lastTriggeredAt = now();
        session.nextHeartbeatAt = null;
        const prompt = session.nextPrompt ?? session.defaultPrompt;
        // 本轮的占位标识，只表示“心跳进行中”；回复结束时换成核心给的标识。
        const messageId = `flowlock_${agentId}_${now()}_${Math.random().toString(36).substring(2, 7)}`;
        session.activeMessageId = messageId;
        session.lastControlMessageId = messageId;
        session.awaitingReply = false;
        // nextPrompt 与 nextDelaySeconds 只用一次。
        session.nextPrompt = null;
        session.nextDelaySeconds = null;
        emit({ type: 'heartbeat', agentId });
        changed();

        try {
            const result = await submitHeartbeat(session, prompt || '', () => sessions.get(agentId) === session
                && isActive(session) && session.activeMessageId === messageId && !session.contextCompactionLease);
            // 这一轮上次运行已经交出去了：不会再有新的回复来收尾，按已完成排下一轮；它若还在进行，下一轮遇忙改期。
            if (result?.replayed && sessions.get(agentId) === session && session.activeMessageId === messageId) {
                session.awaitingReply = false;
                session.activeMessageId = null;
                scheduleNextRound(agentId, session.defaultDelaySeconds * 1000);
                changed();
            }
        } catch (error) {
            session.awaitingReply = false; // 没有提交成功，不会有回复
            if (sessions.get(agentId) !== session || !isActive(session)) return;
            if (session.settledMessageId === messageId) return; // 出错事件已先处理过这一轮
            if (['TOPIC_BUSY', 'MESSAGES_PENDING'].includes(error?.code)) {
                session.activeMessageId = null;
                session.nextPrompt = prompt;
                session.round = Math.max(0, session.round - 1);
                scheduleNextRound(agentId, session.defaultDelaySeconds * 1000);
                changed();
                return;
            }
            logger.error(`[Flowlock] Agent ${agentId} continue writing failed (topic=${session.topicId}, round=${session.round}, messageId=${messageId}):`, error);
            session.lastError = error?.message || String(error);
            session.activeMessageId = null;
            session.settledMessageId = messageId;

            if (session.contextCompactionLease) {
                session.nextPrompt = prompt;
                toast('上下文压缩未完成，心流心跳保持挂起，请重试压缩后恢复', 'warning');
                changed();
                return;
            }
            session.retryCount++;
            if (session.retryCount >= session.maxRetries) {
                session.completionReason = 'max_retries_exceeded';
                toast(`Agent "${session.agentName || agentId}" 心流锁续写失败次数过多，已自动停止，请查看控制台错误`, 'error');
                await stop(agentId, { silent: true });
                return;
            }
            scheduleNextRound(agentId, session.defaultDelaySeconds * 1000);
            changed();
        }
    }

    function setCustomPrompt(agentId, prompt) {
        const session = sessions.get(agentId);
        if (!session) return false;
        session.nextPrompt = prompt;
        changed();
        return true;
    }

    function setNextHeartbeat(agentId, seconds) {
        const session = sessions.get(agentId);
        if (!session) return false;
        session.nextDelaySeconds = Math.max(1, Math.min(86400, parseInt(seconds, 10) || session.defaultDelaySeconds));
        changed();
        return true;
    }

    const isAgentLocked = agentId => isActive(sessions.get(agentId));
    function isTopicLocked(agentId, topicId) {
        const session = sessions.get(agentId);
        return isActive(session) && session.topicId === topicId;
    }

    function describe(session) {
        return {
            agentId: session.agentId,
            agentName: session.agentName || session.agentId,
            claimRequestId: session.claimRequestId || null,
            topicId: session.topicId,
            status: session.status,
            round: session.round,
            retryCount: session.retryCount,
            maxRetries: session.maxRetries,
            activeMessageId: session.activeMessageId,
            startedAt: session.startedAt,
            lastTriggeredAt: session.lastTriggeredAt,
            lastCompletedAt: session.lastCompletedAt,
            nextHeartbeatAt: session.nextHeartbeatAt,
            lastError: session.lastError,
            completionReason: session.completionReason,
            contextCompactionSuspended: Boolean(session.contextCompactionLease),
            hasCustomPrompt: session.nextPrompt !== null,
            nextDelaySeconds: session.nextDelaySeconds,
        };
    }
    const getSession = agentId => (sessions.has(agentId) ? describe(sessions.get(agentId)) : null);
    /** 全部会话的现状：窗口（重新）载入时取这一份，不靠补发错过的事件。 */
    function snapshot() {
        return [...sessions.values()].map(describe);
    }

    /**
     * 聊天核心的一条回复结束：换成心流锁认的形状再处理。辅助对话的子话题不参与。
     * @param {object} finished { id, topic, phase, error, message }
     */
    function settle({ id, topic, phase, error = null, message = null, isGuestMessage = false } = {}) {
        const { ownerType, ownerId, topicId } = topic || {};
        if (!id || !ownerId || !topicId || SIDE_CHAT_TOPIC.test(String(topicId))) return Promise.resolve();
        if (ownerType !== 'agent' && ownerType !== 'group') return Promise.resolve();
        if (ownerType === 'agent' && (isGuestMessage || message?.isGuestMessage === true)) return Promise.resolve();
        const failed = phase === 'failed';
        const finishReason = message?.finishReason || phase;
        return handleFinalizedMessage({
            type: failed ? 'error' : 'end',
            messageId: message?.id || id,
            context: ownerType === 'group'
                ? { groupId: ownerId, topicId, isGroupMessage: true }
                : { agentId: ownerId, topicId },
            content: typeof message?.content === 'string' ? message.content : '',
            error,
            // 撤回的回复按取消算；核心写的 failed 就是出错。
            finishReason: phase === 'retracted' ? 'cancelled' : finishReason === 'failed' ? 'error' : finishReason,
        });
    }

    function dispose() {
        for (const session of sessions.values()) clearTimer(session);
        sessions.clear();
        leases.clear();
        claimedRequestIds.clear();
    }

    return {
        start, stop, stopAll, settle, handleFinalizedMessage,
        claimPendingTopicForSelection, recoverPendingRequests,
        suspendForContextCompaction, resumeAfterContextCompaction, endContextCompaction, releaseOwner,
        setCustomPrompt, setNextHeartbeat,
        isAgentLocked, isTopicLocked, getSession, snapshot,
        dispose,
    };
}

module.exports = { createFlowlockService, normalizeHeartbeatPrompt, DEFAULT_CONTINUE_PROMPT };
