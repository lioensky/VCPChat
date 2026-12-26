'use strict';

// 群聊在主进程的一端：聊天核心决定轮到谁、组装并发出成员的请求；这里替它向 JEV 要下一批发言者，
// 并照主进程事件流做一轮结束后的自动命名。全程不经过窗口：没有窗口也能跑完一轮。
// JEV 裁决移入核心后，这个文件只剩自动命名。
const fs = require('fs-extra');
const path = require('path');

const SETTLED = new Set(['completed', 'cancelled', 'failed', 'retracted']);
const isGroup = topic => topic?.ownerType === 'group' && Boolean(topic.ownerId) && Boolean(topic.topicId);
const keyOf = topic => `${topic.ownerId}/${topic.topicId}`.toLowerCase();
const reasonOf = error => String(error?.message || error || '裁决失败');

async function readHistoryFile(groupConfig, topicId) {
    // 历史由核心写入，直接读文件，不经主进程的缓存。
    const file = path.join(groupConfig.agentDataPath, 'topics', topicId, 'history.json');
    const history = await fs.pathExists(file) ? await fs.readJson(file) : [];
    return Array.isArray(history) ? history : [];
}

/**
 * @param {object} deps
 * @param {object} deps.core chatCoreHost：onFrame、prepared
 * @param {function} deps.loadAgent 成员配置的读取方法（agentId → 配置，读不到时带 error）
 * @param {object} [deps.jevService] 全局 JEV 服务；decide 给出时不用
 * @param {function} [deps.decide] 缺省为 JevDecisionMode.decide
 * @param {object} [deps.groupChat] 缺省为 groupchat.js（getAgentGroupConfig、maybeSummarizeGroupTopic）
 */
function createChatCoreGroup({
    core, loadAgent, jevService = null, decide = null, groupChat = null,
    readHistory = readHistoryFile, summarize = null, logger = console,
}) {
    if (!core?.onFrame || !core.prepared) throw new TypeError('群聊缺少聊天核心');
    const building = new Map(); // 请求标识 → { key, controller }：正在裁决
    const turns = new Map(); // 回复标识 → 话题（只记群话题；后续帧不再带话题）
    const rounds = new Map(); // 话题键 → { topic, id, mode, quiet }：进行中的一轮

    const group = () => groupChat || (groupChat = require('../../Groupmodules/groupchat'));
    function decideWith(...args) {
        if (!decide) {
            const { JevDecisionMode } = require('../../Groupmodules/modes/jevDecisionMode');
            const mode = new JevDecisionMode({ jevService, logger });
            decide = (...rest) => mode.decide(...rest);
        }
        return decide(...args);
    }

    /** JEV 裁决：下一批发言者，或收场。手动邀请的成员由核心自己插到计划最前，这里只把名单告诉裁判。 */
    async function plan(request, job) {
        const { topic } = request;
        const config = await group().getAgentGroupConfig(topic.ownerId);
        if (!config || config.error) throw new Error(`未找到群组配置: ${topic.ownerId}`);
        const members = (await Promise.all((config.members || []).map(id => loadAgent(id))))
            .filter(member => member && !member.error);
        const history = await readHistory(config, topic.topicId);
        const answered = request.answers ? history.find(message => message?.id === request.answers) : null;
        const invited = Array.isArray(request.invited) ? request.invited : [];
        const forceContinue = request.forceContinue === true;
        const decision = await decideWith(members, history, config, {
            trigger: forceContinue ? 'continue'
                : answered?.role === 'user' ? 'user_message'
                    : invited.length ? 'manual_agent' : 'automatic',
            // 核心给的是已经做过的裁决次数，裁判要的是这一次的序号。
            autonomousRound: (Number(request.autonomous) || 0) + 1,
            forceContinue,
            latestUserMessageId: history.findLast(message => message?.role === 'user')?.id || null,
            speechCounts: request.spoken && typeof request.spoken === 'object' ? request.spoken : {},
            manuallyQueuedAgentIds: invited,
        }, { signal: job.controller.signal });
        return {
            plan: decision.shouldStop
                ? { speakers: [], stop: decision.stopReason || 'conversation_ended' }
                : { speakers: decision.selectedAgentIds, stop: null },
        };
    }

    function prepare(request) {
        // 重连后，尚未答复的请求核心会再给一遍。
        if (!request?.id || building.has(request.id)) return;
        // 成员的请求体由核心自己组装；这里只答裁决。别的请求（单聊的压缩）不是给这里的。
        if (request.kind !== 'plan') return;
        const job = { key: keyOf(request.topic), controller: new AbortController() };
        building.set(request.id, job);
        const dropped = () => job.controller.signal.aborted;
        Promise.resolve()
            .then(() => plan(request, job))
            // 失败也要答复：话题暂停并写明原因，不让它等到超时。
            .catch(error => {
                if (!dropped()) logger.warn('[ChatCoreGroup] JEV 裁决失败', request.id, reasonOf(error));
                return { error: reasonOf(error) };
            })
            .then(async answer => {
                // 核心已不再等这份答复（裁决作废）：不必再发，发了也会被当作过期拒绝。
                const result = dropped()
                    ? { success: false, error: '请求已取消' }
                    : await core.prepared({ topic: request.topic, id: request.id, ...answer });
                if (!result?.success && !dropped()) logger.warn('[ChatCoreGroup] 核心没有接受答复', request.id, result?.error);
            })
            .catch(error => logger.error('[ChatCoreGroup] 答复失败', request.id, error))
            .finally(() => { if (building.get(request.id) === job) building.delete(request.id); });
    }

    function cancel(match) {
        for (const [id, job] of building) {
            if (match(id, job)) { job.controller.abort(); building.delete(id); }
        }
    }

    function name(topic) {
        const run = summarize || ((groupId, topicId) => group().maybeSummarizeGroupTopic(groupId, topicId));
        Promise.resolve()
            .then(() => run(topic.ownerId, topic.topicId))
            .catch(error => logger.warn('[ChatCoreGroup] 自动命名失败', topic.ownerId, topic.topicId, reasonOf(error)));
    }

    function ended(state) {
        // 被停止的一轮不命名（旧行为）。
        if (!state.quiet) name(state.topic);
    }

    function accept(frame) {
        for (const turn of frame.turns || []) {
            if (turn.topic && isGroup(turn.topic) && !turn.gone) turns.set(turn.id, turn.topic);
            const topic = turns.get(turn.id);
            if (!topic) continue;
            const state = rounds.get(keyOf(topic));
            // 只停了一位、后面的人接着说：这一轮仍算正常进行。
            if (turn.phase === 'waiting' && state) state.quiet = false;
            if (!turn.gone && !SETTLED.has(turn.phase)) continue;
            turns.delete(turn.id);
            cancel(id => id === turn.id);
            if (turn.phase === 'cancelled' || turn.phase === 'retracted') {
                if (state) state.quiet = true;
            } else if (turn.phase === 'completed' && state?.mode === 'jev') {
                // JEV 一轮可以很长，每位成员说完就看一次（旧行为）。
                name(topic);
            }
        }
        const seen = new Set();
        for (const item of frame.queues || []) {
            if (!isGroup(item.topic)) continue;
            const key = keyOf(item.topic);
            const before = rounds.get(key);
            seen.add(key);
            if (item.round) {
                const same = before?.id === item.round.id;
                rounds.set(key, {
                    topic: item.topic, id: item.round.id, mode: item.round.mode,
                    quiet: (same && before.quiet) || item.round.closing === true,
                    paused: Boolean(item.paused),
                });
                // 等裁决期间有消息入场，核心作废了这次裁决：不再等裁判。
                if (item.round.deciding === false) cancel((_id, job) => job.key === key);
            } else {
                cancel((_id, job) => job.key === key);
                if (before) { rounds.delete(key); ended(before); }
            }
        }
        if (frame.reset) {
            // 重连后的第一帧给出全部现状：不在其中的轮次已经结束。
            for (const [key, state] of [...rounds]) {
                if (!seen.has(key)) { rounds.delete(key); ended(state); }
            }
        }
        for (const request of frame.prepare || []) {
            if (isGroup(request.topic)) prepare(request);
        }
    }

    const unsubscribe = core.onFrame(accept);
    return {
        accept,
        /** 正在裁决的请求标识，供测试与排查。 */
        building: () => [...building.keys()],
        /** 有没有还在进行的一轮：两位成员之间、等裁决时没有回复在流，退出前同样要问。停着等用户处理的不算。 */
        hasActiveRound: () => [...rounds.values()].some(state => !state.paused),
        stop() {
            unsubscribe?.();
            cancel(() => true);
        },
    };
}

module.exports = { createChatCoreGroup };
