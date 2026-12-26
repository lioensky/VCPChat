'use strict';

// 心流锁的待认领请求（TopicSponsor 写在话题配置里的 flowlockRequest）：认领、确认、归还、列出。
// 认领方是主进程的心流锁（flowlockService），不经窗口。
// 状态一步一记：pending →（认领）claimed →（第一轮心跳已交给聊天核心）consumed。
// 会话只在内存里，所以认领之后、第一轮心跳发出之前程序若被强行结束，请求停在 claimed：
// 重启时把它当作还没做的接着做（resume）。第一轮心跳带回执提交，重做不会多发一轮。
const fs = require('fs-extra');
const path = require('path');

const flowlockClaimLocks = new Map();

async function withFlowlockClaimLock(agentId, task) {
    const previous = flowlockClaimLocks.get(agentId) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    flowlockClaimLocks.set(agentId, previous.then(() => current));

    await previous;
    try {
        return await task();
    } finally {
        release();
        if (flowlockClaimLocks.get(agentId) === current) {
            flowlockClaimLocks.delete(agentId);
        }
    }
}

function sanitizeFlowlockRequest(request) {
    if (!request || typeof request !== 'object') return null;
    return {
        requestId: request.requestId,
        requestedByAgentId: request.requestedByAgentId,
        createdAt: request.createdAt,
        heartbeatSeconds: Math.max(1, Math.min(86400, Number.parseInt(request.heartbeatSeconds, 10) || 5)),
        prompt: typeof request.prompt === 'string' ? request.prompt : '',
        status: request.status,
        idleOnly: request.idleOnly === true,
        initialMessageId: request.initialMessageId,
    };
}

/**
 * @param {object} deps
 * @param {object} deps.agentConfigManager
 * @param {object} deps.historyMutationQueue 读首轮回复是否已经存好（idleOnly 的派工）
 * @param {string} deps.USER_DATA_DIR
 * @param {string} deps.AGENT_DIR
 * @param {() => object|null} deps.getChatCore 聊天核心的主进程端：助手还有别的回复在进行时延后认领
 */
function createFlowlockClaims({ agentConfigManager, historyMutationQueue, USER_DATA_DIR, AGENT_DIR, getChatCore = () => null }) {
    async function claim(agentId, constraints = {}) {
        if (!agentId) {
            return { success: false, code: 'INVALID_AGENT', error: '缺少 agentId。' };
        }

        return withFlowlockClaimLock(agentId, async () => {
            try {
                if (!agentConfigManager) {
                    return { success: false, code: 'MANAGER_UNAVAILABLE', error: 'AgentConfigManager 未初始化。' };
                }

                // 这位助手还有别的单聊回复在进行（或排队马上开始）时延后认领：现状来自聊天核心的事件流。
                // completingMessageId 是窗口正在收尾的那条回复，它结束了才会来认领，不算在内。
                const completingMessageId = typeof constraints.completingMessageId === 'string' && constraints.completingMessageId.trim()
                    ? constraints.completingMessageId.trim()
                    : null;
                if (getChatCore()?.isAgentReplying?.(agentId, { except: completingMessageId })) {
                    return {
                        success: false,
                        code: 'AGENT_STREAM_ACTIVE',
                        error: '目标 Agent 当前仍有正在执行的单聊流或工具循环，延后认领。'
                    };
                }

                const config = await agentConfigManager.readAgentConfig(agentId);
                const topics = Array.isArray(config.topics) ? config.topics : [];
                const requestId = typeof constraints.requestId === 'string' && constraints.requestId.trim()
                    ? constraints.requestId.trim()
                    : null;
                const topicId = typeof constraints.topicId === 'string' && constraints.topicId.trim()
                    ? constraints.topicId.trim()
                    : null;
                const strictConflict = constraints.strictConflict === true;
                const createdAfter = Number.isFinite(constraints.createdAfter) ? constraints.createdAfter : null;
                // 启动后的恢复：上次认领了却没来得及发出第一轮心跳的，也算待处理。
                const open = status => status === 'pending' || (constraints.resume === true && status === 'claimed');
                const candidates = [];

                for (const topic of topics) {
                    const request = sanitizeFlowlockRequest(topic.flowlockRequest);
                    if (!request || !open(request.status)) continue;
                    if (request.requestedByAgentId !== agentId) continue;
                    if (request.idleOnly && constraints.skipIdleOnly === true) continue;
                    if (requestId && request.requestId !== requestId) continue;
                    if (topicId && topic.id !== topicId) continue;
                    if (createdAfter !== null && request.createdAt < createdAfter) continue;

                    const historyPath = path.join(USER_DATA_DIR, agentId, 'topics', topic.id, 'history.json');
                    if (!await fs.pathExists(historyPath)) {
                        await agentConfigManager.updateAgentConfig(agentId, existing => ({
                            ...existing,
                            topics: (existing.topics || []).map(item => item.id === topic.id
                                ? {
                                    ...item,
                                    flowlockRequest: {
                                        ...item.flowlockRequest,
                                        status: 'rejected',
                                        rejectedAt: Date.now(),
                                        rejectionReason: 'topic_history_missing'
                                    }
                                }
                                : item)
                        }));
                        continue;
                    }
                    if (request.idleOnly) {
                        const history = await historyMutationQueue.read({ itemId: agentId, itemType: 'agent', topicId: topic.id });
                        const initialIndex = history.findIndex(message => message.id === request.initialMessageId);
                        // 首轮回复已经结束并存好：聊天核心存下的回复都带结局（finishReason）；旧历史里是 admissionTerminal。
                        if (initialIndex < 0 || !history.slice(initialIndex + 1).some(message =>
                            message.role === 'assistant'
                            && (message.admissionTerminal === true || typeof message.finishReason === 'string')
                            && message.agentId === agentId && !message.isThinking && !message.isPendingStream
                            && message.finishReason !== 'error' && message.finishReason !== 'failed'
                            && !/^\s*\[ERROR\]/i.test(typeof message.content === 'string' ? message.content : '')
                        )) continue;
                    }
                    candidates.push({ topic, request });
                }

                if (candidates.length === 0) {
                    return { success: false, code: 'NOT_FOUND', error: '没有符合约束的 pending Flowlock 请求。' };
                }
                if (candidates.length > 1 && strictConflict && !requestId && !topicId) {
                    return {
                        success: false,
                        code: 'CONFLICT',
                        error: '存在多个 pending Flowlock 请求，拒绝隐式选择。',
                        conflicts: candidates.map(({ topic, request }) => ({
                            topicId: topic.id,
                            requestId: request.requestId,
                            createdAt: request.createdAt
                        }))
                    };
                }

                candidates.sort((left, right) => {
                    const leftTime = Number(left.request.createdAt || left.topic.createdAt || 0);
                    const rightTime = Number(right.request.createdAt || right.topic.createdAt || 0);
                    return rightTime - leftTime;
                });

                const [{ topic, request }, ...staleCandidates] = candidates;
                const staleRequestIds = new Set(request.idleOnly ? [] : staleCandidates
                    .filter(entry => !entry.request.idleOnly).map(entry => entry.request.requestId));
                const now = Date.now();
                let claimed = false;
                await agentConfigManager.updateAgentConfig(agentId, existing => ({
                    ...existing,
                    topics: (existing.topics || []).map(item => {
                        if (item.id === topic.id) {
                            const current = item.flowlockRequest;
                            if (!current || current.requestId !== request.requestId || !open(current.status)) {
                                return item;
                            }
                            claimed = true;
                            return {
                                ...item,
                                flowlockRequest: {
                                    ...current,
                                    status: 'claimed',
                                    claimedAt: now
                                }
                            };
                        }
                        if (!requestId && !topicId
                            && open(item.flowlockRequest?.status)
                            && staleRequestIds.has(item.flowlockRequest.requestId)) {
                            return {
                                ...item,
                                flowlockRequest: {
                                    ...item.flowlockRequest,
                                    status: 'superseded',
                                    supersededByRequestId: request.requestId,
                                    supersededAt: now
                                }
                            };
                        }
                        return item;
                    })
                }));

                if (!claimed) {
                    return { success: false, code: 'ALREADY_CLAIMED', error: '请求已被消费或状态已变化。' };
                }

                return {
                    success: true,
                    claim: {
                        agentId,
                        topicId: topic.id,
                        topicName: topic.name,
                        requestId: request.requestId,
                        heartbeatSeconds: request.heartbeatSeconds,
                        prompt: request.prompt,
                        createdAt: request.createdAt,
                        ...(request.idleOnly ? { idleOnly: true } : {}),
                    }
                };
            } catch (error) {
                console.error(`[Flowlock Claim] Failed for agent ${agentId}:`, error);
                return { success: false, code: 'CLAIM_FAILED', error: error.message };
            }
        });
    }

    /** 第一轮心跳已经交给聊天核心（或用户自己停掉了这次心流）：请求办完，重启后不再接着做。 */
    async function confirm(agentId, requestId) {
        if (!agentId || !requestId || !agentConfigManager) {
            return { success: false, error: '缺少确认认领所需参数。' };
        }
        return withFlowlockClaimLock(agentId, async () => {
            let confirmed = false;
            await agentConfigManager.updateAgentConfig(agentId, existing => ({
                ...existing,
                topics: (existing.topics || []).map(topic => {
                    const request = topic.flowlockRequest;
                    if (!request || request.requestId !== requestId || request.status !== 'claimed') return topic;
                    confirmed = true;
                    return { ...topic, flowlockRequest: { ...request, status: 'consumed', consumedAt: Date.now() } };
                })
            }));
            return confirmed ? { success: true } : { success: false, error: '未找到已认领、待确认的请求。' };
        });
    }

    async function restore(agentId, requestId, reason = 'session_creation_failed') {
        if (!agentId || !requestId || !agentConfigManager) {
            return { success: false, error: '缺少恢复认领所需参数。' };
        }

        return withFlowlockClaimLock(agentId, async () => {
            let restored = false;
            await agentConfigManager.updateAgentConfig(agentId, existing => ({
                ...existing,
                topics: (existing.topics || []).map(topic => {
                    const request = topic.flowlockRequest;
                    if (!request || request.requestId !== requestId || !['claimed', 'consumed'].includes(request.status)) {
                        return topic;
                    }
                    restored = true;
                    return {
                        ...topic,
                        flowlockRequest: {
                            ...request,
                            status: 'pending',
                            claimedAt: undefined,
                            consumedAt: undefined,
                            lastRestoreAt: Date.now(),
                            lastRestoreReason: reason
                        }
                    };
                })
            }));
            return restored
                ? { success: true }
                : { success: false, error: '未找到可恢复的已认领请求。' };
        });
    }

    /** includeClaimed：连同认领了却没确认的一起列出（只在启动后的恢复里用；运行中它们由活着的会话持有）。 */
    async function listPending({ includeClaimed = false } = {}) {
        const result = [];
        try {
            const entries = await fs.readdir(AGENT_DIR, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const agentId = entry.name;
                try {
                    const config = agentConfigManager
                        ? await agentConfigManager.readAgentConfig(agentId)
                        : await fs.readJson(path.join(AGENT_DIR, agentId, 'config.json'));
                    for (const topic of (config.topics || [])) {
                        const request = sanitizeFlowlockRequest(topic.flowlockRequest);
                        if ((request?.status === 'pending' || (includeClaimed && request?.status === 'claimed'))
                            && request.requestedByAgentId === agentId) {
                            result.push({
                                agentId,
                                topicId: topic.id,
                                topicName: topic.name,
                                requestId: request.requestId,
                                createdAt: request.createdAt,
                                ...(request.idleOnly ? { idleOnly: true } : {}),
                            });
                        }
                    }
                } catch (error) {
                    console.warn(`[Flowlock Recovery] Skipping invalid agent ${agentId}:`, error.message);
                }
            }
            return { success: true, requests: result };
        } catch (error) {
            return { success: false, error: error.message, requests: [] };
        }
    }

    return { claim, confirm, restore, listPending };
}

module.exports = { createFlowlockClaims, sanitizeFlowlockRequest };
