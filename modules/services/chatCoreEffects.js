'use strict';

// 核心回复的附带功能：请求与响应流都不经过主进程，这里照主进程事件流喂给原来挂在请求代码上的功能
// （挂钩的桌宠等、调用记录与心情），并在回复结束时通知主窗口。
const { normalizeUsage } = require('../modelTrajectory');

const SETTLED = new Set(['completed', 'cancelled', 'failed', 'retracted']);
const REPORTED_LIMIT = 500;

/** 结束帧里的用量：兼容上游原样写法与 input/output 两种；没有时用保存消息里的首轮用量。 */
function usageOf(turn, message) {
    const raw = turn.settled?.lastUsage || turn.settled?.usage || turn.usage || message?.contextUsage;
    if (!raw) return null;
    if (raw.prompt_tokens !== undefined || raw.input_tokens !== undefined) return raw;
    const input = raw.inputTokens ?? raw.input;
    const output = raw.outputTokens ?? raw.output;
    if (input === undefined && output === undefined) return null;
    return { prompt_tokens: input, completion_tokens: output };
}

function createChatCoreEffects({ hooks, send }) {
    const replies = new Map(); // 回复标识 -> { topic, message, context, call, seen }
    const reported = new Set(); // 重连后的第一帧会再给一遍刚结束的回复

    function replyOf(id) {
        let reply = replies.get(id);
        if (!reply) replies.set(id, reply = { topic: null, message: null, context: null, call: null, seen: [] });
        return reply;
    }

    const emit = (id, reply, payload) => {
        // 群聊回复只进调用记录：挂钩功能（桌宠等）一向只收单聊的流。
        if (reply.context?.isGroupMessage) return;
        hooks.emit('chat:stream-payload', { ...payload, messageId: id, context: reply.context });
    };

    function forward(id, reply, chunk) {
        reply.call?.chunk(chunk);
        emit(id, reply, { type: 'data', chunk });
    }

    // 重连后的第一帧从头给全部内容：按段记下已送过的长度，只转新增部分。
    function append(id, reply, item, replay) {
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
        const text = replay ? full.slice(sent) : full;
        reply.seen[item.part] = replay ? Math.max(sent, full.length) : sent + full.length;
        if (text) forward(id, reply, { choices: [{ delta: { [key]: text } }] });
    }

    function finishEffects(id, reply, phase, error, turn = {}) {
        if (!reply.context) return;
        const usage = usageOf(turn, reply.message);
        // message.finishReason 是核心的结局，不是上游的结束原因，只认结束帧带来的。
        const reason = turn.settled?.finishReason || null;
        if (usage || reason) {
            reply.call?.chunk({ choices: [{ delta: {}, ...(reason ? { finish_reason: reason } : {}) }], ...(usage ? { usage } : {}) });
        }
        if (phase === 'cancelled' || phase === 'retracted') {
            reply.call?.finish({ aborted: true });
            emit(id, reply, { type: 'end', aborted: true });
        } else if (phase === 'failed') {
            const reasonText = error || '请求失败';
            reply.call?.finish({ error: { name: 'Error', message: reasonText } });
            emit(id, reply, { type: 'error', error: reasonText });
        } else {
            reply.call?.finish();
            const normalized = normalizeUsage(usage);
            emit(id, reply, { type: 'end', ...(normalized ? { usage: normalized } : {}) });
        }
        reply.context = null;
        reply.call = null;
    }

    /** 组装请求时登记：此后这条回复的内容转给挂钩功能与调用记录。 */
    function track(id, context, call) {
        // 组装还没做完回复就结束了（例如随即停止）：不会再有结束帧，当场收尾。
        if (reported.has(id)) {
            call?.finish({ aborted: true });
            emit(id, { context }, { type: 'end', aborted: true });
            return;
        }
        const reply = replyOf(id);
        reply.call?.finish({ aborted: true }); // 重连后同一请求会再组装一次
        Object.assign(reply, { context, call });
    }

    /** 请求没能交给核心，或再也看不到它的结局：收掉已经开始的附带功能。 */
    function abandon(id, error) {
        const reply = replies.get(id);
        if (reply) finishEffects(id, reply, 'failed', error);
    }

    function finished(id, reply, phase, error) {
        send('chat-core:finished', { id, topic: reply.topic, phase, error: error || null, message: reply.message });
    }

    // 再也看不到结局的回复：挂钩功能与主窗口（表情、心流锁等）都要收到失败，否则一直停在进行中。
    function drop(id, error) {
        const reply = replies.get(id);
        if (!reply) return;
        abandon(id, error);
        replies.delete(id);
        finished(id, reply, 'failed', error);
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
            if (reply.context) for (const item of turn.append || []) append(turn.id, reply, item, frame.reset === true);
            if (!SETTLED.has(turn.phase)) continue;
            if (turn.settled?.message) reply.message = turn.settled.message;
            finishEffects(turn.id, reply, turn.phase, turn.error, turn);
            replies.delete(turn.id);
            reported.add(turn.id);
            if (reported.size > REPORTED_LIMIT) reported.delete(reported.values().next().value);
            finished(turn.id, reply, turn.phase, turn.error);
        }
        if (frame.reset) {
            // 核心服务重启过：第一帧里没有的回复不会再有结局。
            const alive = new Set(turns.map(turn => turn.id));
            for (const id of [...replies.keys()]) if (!alive.has(id)) drop(id, '聊天核心已重启');
        }
    }

    return { accept, track, abandon };
}

module.exports = { createChatCoreEffects };
