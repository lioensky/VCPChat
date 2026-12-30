'use strict';

// 核心回复的附带功能：请求与响应流都不经过主进程，这里照主进程事件流喂给原来挂在请求代码上的功能
// （挂钩的桌宠等、模型使用次数、调用记录与心情），并在回复结束时报给 onFinished。
// 结束之后的事（通知、自动命名、心流锁、窗口刷新）在 chatReplyFinish.js，都不依赖窗口。
const { beginTrajectoryCall, normalizeUsage, sessionKeyFromContext, sourceFromContext } = require('../modelTrajectory');

const SETTLED = new Set(['completed', 'cancelled', 'failed', 'retracted']);
const REPORTED_LIMIT = 500;

function guestIdentity(topic, message, authorId) {
    if (topic?.ownerType !== 'agent') return null;
    if (message?.isGuestMessage !== true && (!authorId || authorId === topic.ownerId)) return null;
    return {
        isGuestMessage: true,
        hostAgentId: topic.ownerId,
        speakerAgentId: authorId || message?.speakerAgentId || message?.agentId || null,
    };
}

/** 将核心 camelCase / 旧测试简写 / 上游蛇形用量统一转成 OpenAI 兼容对象。 */
function toOpenAiUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (
        raw.prompt_tokens !== undefined
        || raw.input_tokens !== undefined
        || raw.completion_tokens !== undefined
        || raw.output_tokens !== undefined
        || raw.total_tokens !== undefined
    ) return raw;
    const input = raw.inputTokens ?? raw.input;
    const output = raw.outputTokens ?? raw.output;
    const total = raw.totalTokens ?? raw.total;
    if (input === undefined && output === undefined && total === undefined) return null;
    const mapped = {};
    if (input !== undefined) mapped.prompt_tokens = input;
    if (output !== undefined) mapped.completion_tokens = output;
    if (total !== undefined) mapped.total_tokens = total;
    if (raw.cachedInputTokens !== undefined && raw.cachedInputTokens > 0) {
        mapped.prompt_tokens_details = { cached_tokens: raw.cachedInputTokens };
    }
    if (raw.reasoningTokens !== undefined && raw.reasoningTokens > 0) {
        mapped.completion_tokens_details = { reasoning_tokens: raw.reasoningTokens };
    }
    return mapped;
}

/** 结束帧里的用量：兼容上游原样写法与 input/output 两种；没有时用保存消息里的首轮用量。 */
function usageOf(turn, message) {
    const raw = turn.settled?.lastUsage || turn.settled?.usage || turn.usage || message?.contextUsage;
    return toOpenAiUsage(raw);
}

/** 调用记录与心情共用一个句柄：请求发出时开始，回复的分片与结局都喂给它。 */
function beginTrackedCall({ id, context, body }) {
    const { observeAgentMood, teeCall } = require('../agentMood');
    const { messages, vcpchatExtensions, ...params } = body;
    const call = beginTrajectoryCall({
        sessionKey: sessionKeyFromContext(context),
        requestId: id,
        source: sourceFromContext(context),
        model: body.model,
        params,
        messages,
    });
    return context.isGuestMessage ? call : teeCall(call, observeAgentMood({ context, messages, messageId: id }));
}

/** 群成员的一次请求只进调用记录（旧行为）：不观察心情，参数只记这三项。 */
function beginGroupCall({ id, context, body }) {
    return beginTrajectoryCall({
        sessionKey: sessionKeyFromContext(context),
        requestId: id,
        source: sourceFromContext(context),
        model: body.model,
        params: { temperature: body.temperature, max_tokens: body.max_tokens, stream: body.stream },
        messages: body.messages,
    });
}

function createChatCoreEffects({
    hooks, onFinished = () => {}, logger = console,
    beginCall = beginTrackedCall,
    beginGroup = beginGroupCall,
    recordModelUsage = model => require('../modelUsageTracker').recordModelUsage(model),
}) {
    const replies = new Map(); // 回复标识 -> { topic, message, context, call, seen, started }
    const reported = new Set(); // 重连后的第一帧会再给一遍刚结束的回复

    function replyOf(id) {
        let reply = replies.get(id);
        if (!reply) {
            replies.set(id, reply = {
                topic: null, message: null, context: null, call: null,
                seen: [], seenUsage: new Map(), sawStreamUsage: false, started: false,
            });
        }
        return reply;
    }

    const emit = (id, reply, payload) => {
        // 群聊回复只进调用记录：挂钩功能（桌宠等）一向只收单聊的流。
        if (reply.context?.isGroupMessage || reply.context?.isGuestMessage || reply.message?.isGuestMessage === true) return;
        hooks.emit('chat:stream-payload', { ...payload, messageId: id, context: reply.context });
    };

    function forward(id, reply, chunk) {
        reply.call?.chunk(chunk);
        emit(id, reply, { type: 'data', chunk });
    }

    // 重连后的第一帧从头给全部内容：按段记下已送过的长度，只转新增部分。
    function append(id, reply, item, replay) {
        if (item.usage) {
            const round = Number.isInteger(item.round) ? item.round : 0;
            const rev = Number.isInteger(item.rev) ? item.rev : 1;
            if ((reply.seenUsage.get(round) || 0) >= rev) return;
            reply.seenUsage.set(round, rev);
            const usage = toOpenAiUsage(item.usage);
            if (usage && normalizeUsage(usage)) {
                reply.sawStreamUsage = true;
                reply.call?.chunk({ usage, ...(Number.isInteger(item.round) ? { vcpRound: round } : {}) });
            }
            return;
        }
        const sent = reply.seen[item.part] || 0;
        if (item.calls) {
            if (replay && sent) return;
            reply.seen[item.part] = 1;
            forward(id, reply, { choices: [{ delta: { tool_calls: item.calls.map((call, index) => ({ index, ...call })) } }] });
            return;
        }
        const key = typeof item.text === 'string' ? 'content' : 'reasoning_content';
        const full = item.text ?? item.reasoning;
        if (typeof full !== 'string') return;
        let text;
        if (typeof item.offset === 'number') {
            const end = item.offset + full.length;
            if (end <= sent) return;
            const skip = Math.max(0, sent - item.offset);
            text = full.slice(skip);
            reply.seen[item.part] = Math.max(sent, end);
        } else {
            text = replay ? full.slice(sent) : full;
            reply.seen[item.part] = replay ? Math.max(sent, full.length) : sent + full.length;
        }
        if (text) forward(id, reply, { choices: [{ delta: { [key]: text } }] });
    }

    function finishEffects(id, reply, phase, error, turn = {}) {
        if (!reply.context) return;
        const timing = turn.settled?.timing;
        const settledUsage = usageOf(turn, reply.message);
        // 流内已逐轮喂过 host 用量时，结束帧不再重复喂入 settledUsage，避免双计或中止时误借上轮用量。
        const tailUsage = reply.sawStreamUsage ? null : settledUsage;
        // message.finishReason 是核心的结局，不是上游的结束原因，只认结束帧带来的。
        const reason = turn.settled?.finishReason || null;
        const model = typeof turn.settled?.model === 'string' && turn.settled.model ? turn.settled.model : null;
        if (tailUsage || reason || model) {
            reply.call?.chunk({
                ...(model ? { model } : {}),
                choices: [{ delta: {}, ...(reason ? { finish_reason: reason } : {}) }],
                ...(tailUsage ? { usage: tailUsage } : {}),
            });
        }
        if (phase === 'cancelled' || phase === 'retracted') {
            reply.call?.finish({ aborted: true, ...(timing && { timing }) });
            emit(id, reply, { type: 'end', aborted: true });
        } else if (phase === 'failed') {
            const reasonText = error || '请求失败';
            reply.call?.finish({ error: { name: 'Error', message: reasonText }, ...(timing && { timing }) });
            emit(id, reply, { type: 'error', error: reasonText });
        } else {
            reply.call?.finish(timing ? { timing } : undefined);
            const normalized = normalizeUsage(settledUsage);
            emit(id, reply, { type: 'end', ...(normalized ? { usage: normalized } : {}) });
        }
        reply.context = null;
        reply.call = null;
    }

    // 核心把请求发出去了（sent）：从这一刻起，这条回复的内容转给挂钩功能与调用记录。
    // 重连后的第一帧会再给一遍 sent，已经开始的不重来；每一项各自兜住，出错不打断事件流。
    function start(id, reply, sent) {
        if (reply.started || !reply.topic) return;
        reply.started = true;
        const body = sent.body && typeof sent.body === 'object' ? sent.body : {};
        // 群聊：这一条是哪位成员说的，随 sent 给出。
        const group = reply.topic.ownerType === 'group';
        const guest = guestIdentity(reply.topic, reply.message, sent.author?.agentId);
        if (guest) reply.guest = guest;
        const context = group ? {
            groupId: reply.topic.ownerId, topicId: reply.topic.topicId, agentId: sent.author?.agentId ?? null,
            agentName: sent.name ?? null, avatarUrl: sent.author?.avatarUrl ?? null, avatarColor: sent.author?.avatarColor ?? null,
            isGroupMessage: true,
        } : {
            agentId: reply.topic.ownerId, topicId: reply.topic.topicId, itemType: 'agent',
            agentName: sent.name ?? null, coreReply: id, ...guest,
        };
        reply.context = context;
        const guarded = (label, run) => {
            try { return run(); } catch (error) { logger.error(`[ChatCore] ${label}`, error); return null; }
        };
        if (group) {
            // 群聊回复只进调用记录：挂钩功能与模型使用次数一向只算单聊的。
            reply.call = guarded('call record not started', () => beginGroup({ id, context, body }));
            return;
        }
        if (!guest) guarded('request-start hook failed', () => hooks.emit('chat:request-start', id, context));
        guarded('model usage not recorded', () => Promise.resolve(recordModelUsage(body.model))
            .catch(error => logger.error('[ChatCore] model usage not recorded', error)));
        reply.call = guarded('call record not started', () => beginCall({ id, context, body }));
    }

    // pressure：窗口的上下文读数用，核心在回复结束时的那一份（最后一次请求的用量、它的输入来源明细、
    // 存档生效的通知，各项没有就省略）；什么都没有时为 null。没在看这个话题的窗口靠它补上读数。
    // lost：没看到结局（见 drop），真实的结局要到历史里找。
    function finished(id, reply, phase, error, settled = null, lost = false) {
        const guest = reply.guest || guestIdentity(reply.topic, reply.message);
        try {
            onFinished({
                id, topic: reply.topic, phase, error: error || null, message: reply.message,
                pressure: guest ? null : settled?.pressure || null, ...guest, ...(lost ? { lost: true } : {}),
            });
        } catch (failure) { logger.error('[ChatCore] finish listener failed', failure); }
    }

    // 再也看不到结局的回复：挂钩功能与结束之后的事（表情、心流锁等）都要收到失败，否则一直停在进行中。
    function drop(id, error) {
        const reply = replies.get(id);
        if (!reply) return;
        finishEffects(id, reply, 'failed', error);
        replies.delete(id);
        finished(id, reply, 'failed', error, null, true);
    }

    function accept(frame) {
        const turns = frame.turns || [];
        for (const turn of turns) {
            if (turn.topic && !reported.has(turn.id)) replyOf(turn.id).topic = turn.topic;
        }
        // 保存的消息可能比结束状态早到一帧，先留着。
        for (const change of frame.changes || []) {
            const reply = change.upsert?.role === 'assistant' && replies.get(change.upsert.id);
            if (reply) reply.message = change.upsert;
        }
        for (const turn of turns) {
            if (turn.gone) {
                drop(turn.id, '回复结果未知');
                continue;
            }
            const reply = replies.get(turn.id);
            if (!reply) continue;
            // 同一帧里 sent 可能和头几段内容一起到：先开始，再转内容。
            if (turn.sent) start(turn.id, reply, turn.sent);
            if (reply.context) for (const item of turn.append || []) append(turn.id, reply, item, frame.reset === true);
            if (!SETTLED.has(turn.phase)) continue;
            if (turn.settled?.message) reply.message = turn.settled.message;
            finishEffects(turn.id, reply, turn.phase, turn.error, turn);
            replies.delete(turn.id);
            reported.add(turn.id);
            if (reported.size > REPORTED_LIMIT) reported.delete(reported.values().next().value);
            finished(turn.id, reply, turn.phase, turn.error, turn.settled);
        }
        if (frame.reset) {
            // 核心服务重启过：第一帧里没有的回复不会再有结局。
            const alive = new Set(turns.map(turn => turn.id));
            for (const id of [...replies.keys()]) if (!alive.has(id)) drop(id, '聊天核心已重启');
        }
    }

    return { accept };
}

module.exports = { createChatCoreEffects };
