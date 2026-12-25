'use strict';
const { createDataLane, measureLane, terminalPacket, takeDecision } = require('../chatStreamLane');
const { createStreamSession } = require('../../chat/streamSession.js');
const { chatResponseError } = require('../../chatRequestError');

/** 还没被确认交出的原始字节。进程随时可能消失，这一份就是接续的依据。 */
function createJournal() {
    const parts = [];
    let offset = 0; // parts 开头在整条流里的位置
    return {
        get offset() { return offset; },
        push(value) { parts.push(value); },
        dropTo(target) {
            while (parts.length && offset + parts[0].length <= target) offset += parts.shift().length;
            if (offset < target && parts.length) {
                parts[0] = parts[0].subarray(target - offset);
                offset = target;
            }
        },
        take: () => parts.splice(0),
    };
}

/** 把已交出的内容写成分片，重新喂给 JS 通道即可恢复同样的状态。 */
function chunksOf({ text = '', assistantSegments } = {}) {
    if (!assistantSegments) return text ? [{ choices: [{ index: 0, delta: { content: text } }] }] : [];
    return assistantSegments.map(({ content, tool_calls }) => ({ choices: [{ index: 0,
        ...(tool_calls ? { message: { tool_calls } } : { delta: { content } }) }] }));
}

/**
 * 与 createDataLane 相同的接口，正文由 Rust 解释；另有 pump 负责读完响应体。
 * 主进程仍持有网络连接、排队判断、中继和终稿提交。
 *
 * Rust 不可用（未就绪、崩溃、超时、放弃这条流）时，用已收到的字节就地换成 JS 通道：
 * 已交出的部分只恢复状态、不再发送，其余照常处理，因此不丢字、不重复，也不重新请求。
 */
function createCoreLane(task, options, core) {
    const { send, admission, handoff, context, onDecision } = options;
    const { id, operationId, key, scope, controller } = task;
    const base = measureLane(task, options);
    const session = createStreamSession({ sessionId: operationId, conversationKey: key });
    const journal = createJournal();
    let js = null, stream = null, closed = false, over = false;
    let decoder = null, partial = '', eof = false, inputClosed = false;
    let body = null, waiting = false, settle = () => {};
    // 恢复状态所需的全部：某个时刻的会话快照，加上那之后交出的分片。
    let restore = { snapshot: undefined, chunks: [] };
    let batch = [], items = [], current = null, terminal = null;
    let lastBoundary = 0, handedOff = false, compression = false;

    const conclude = error => { if (over) return; over = true; settle(error); };

    function startJs() {
        stream?.close();
        stream = null;
        js = createDataLane(task, { ...options, base, resume: { boundary: lastBoundary, handedOff, compression } });
        for (const chunk of [...chunksOf(restore.snapshot), ...restore.chunks]) js.absorb(chunk);
        restore = { chunks: [] };
        // 宿主和订阅者一直看着原来的会话，后面的内容继续写进去。
        js.session?.subscribe(event => {
            if (event.type === 'chunk') session.pushChunk(event.text);
            else if (event.type === 'hosted_tool_calls') session.pushChunk({ vcpHostedToolCalls: event.tool_calls });
            else session.terminal(event.type, event.terminal);
        });
        // 只有整条流的开头才去掉 BOM。
        decoder = new TextDecoder('utf-8', { ignoreBOM: journal.offset > 0 });
    }
    function linesOf(value, done) {
        if (value) partial += decoder.decode(value, { stream: true });
        const lines = partial.split('\n');
        partial = done ? '' : lines.pop();
        return lines;
    }
    /** JS 模式下处理一段响应体，规则与 chatHandlers 的循环相同。 */
    function feed(value, done) {
        try {
            for (const line of linesOf(value, done)) if (body.onLine(line)) return conclude();
            if (done) { body.onEnd(); conclude(); }
        } catch (error) { conclude(error); }
    }
    /** 剩下的字节照常处理：发送、判断安全点、直到终态。 */
    function takeOver() {
        if (js || closed || over) return;
        startJs();
        const rest = journal.take();
        for (const [index, value] of rest.entries()) {
            feed(value, eof && index === rest.length - 1);
            if (over) return;
        }
        if (eof && !rest.length) feed(null, true);
        if (waiting) read();
    }
    /** 立即收尾时：剩下的字节只并进状态，不再逐片发送。 */
    function absorbRest() {
        startJs();
        // 正处理到一半的包：剩下的内容已不在字节里。
        for (const item of items.splice(0)) {
            const { chunk, malformed, bad } = unpack(item);
            if (bad === undefined && !malformed) js.absorb(chunk);
        }
        if (inputClosed) return;
        for (const value of journal.take()) for (const line of linesOf(value, false)) {
            const data = line.startsWith('data: ') ? line.substring(5).trim() : '';
            if (!data) continue;
            if (data === '[DONE]') return;
            let chunk;
            try { chunk = JSON.parse(data); } catch { continue; }
            if (chatResponseError(chunk)) return;
            if (chunk !== null) js.absorb(chunk);
        }
    }

    function unpack(item) {
        if (typeof item === 'string') return { chunk: { choices: [{ index: 0, delta: { content: item } }] }, values: [item] };
        if (item.r !== undefined) return { chunk: { choices: [{ index: 0, delta: { reasoning_content: item.r } }] } };
        return { chunk: item.c, values: item.v, malformed: item.x === true, bad: item.b };
    }
    function onPacket(packet) {
        if (closed || over || js) return;
        try {
            if (packet.sent !== undefined) journal.dropTo(packet.sent);
            items = packet.items ?? [];
            while (items.length) {
                current = unpack(items.shift());
                if (current.bad !== undefined) body.onBad(current.bad);
                else body.onChunk(current.chunk);
                current = null;
                if (closed || over) return;
            }
            if (packet.clean) restore = { snapshot: session.snapshot, chunks: [] };
            else if (packet.state) restore = { snapshot: session.snapshot, chunks: packet.state };
            if (packet.over !== undefined) { compression = packet.over; handoff?.setCompression(compression); }
            deliver(packet.boundary);
            if (packet.error !== undefined) {
                inputClosed = true;
                body.onChunk(packet.error); // 按现有规则抛出上游错误
            }
            if (packet.end) {
                terminal = packet.end;
                body.onEnd();
                conclude();
            } else if (waiting) read();
        } catch (error) { conclude(error); }
    }
    function deliver(boundary) {
        let decision;
        if (boundary && !handedOff) {
            lastBoundary = boundary[0];
            try { decision = takeDecision({ admission, handoff, scope, needed: compression, boundary: boundary[0], hasNewText: boundary[1] }); }
            catch (error) { console.warn('[MainLane] budget check failed', error); }
        }
        const chunks = batch;
        batch = [];
        if (!chunks.length || controller.signal.aborted) return;
        send({ type: 'stream-batch', chunks, decision, messageId: id, context, streamOperationId: operationId, mainLane: true });
        if (decision && onDecision) handedOff = onDecision() !== false;
    }

    function read() {
        waiting = false;
        if (over) return;
        if (!js && !closed && !stream.mayRead()) { waiting = true; return; } // 读走一些再继续；网络因此停住
        body.reader.read().then(({ done, value }) => {
            if (over) return;
            body.onRead(done, value);
            if (js) feed(value, done);
            else if (!closed) {
                if (value) { journal.push(value); stream.bytes(value); }
                if (done) { eof = true; stream.end(); }
            }
            if (!done) read();
            else if (closed) conclude();
        }, error => {
            takeOver(); // 先把已收到的处理完：里面可能已有结束标记
            conclude(error);
        });
    }

    function close() {
        if (closed) return;
        closed = true;
        controller.signal.removeEventListener('abort', close);
        batch = [];
        js?.close();
        stream?.close();
        if (waiting) read(); // 读取会因中止而结束
    }
    controller.signal.addEventListener('abort', close, { once: true });

    return {
        session, close,
        get engine() { return js ? 'js' : stream ? 'rust' : 'idle'; },
        /** { reader, onRead, onLine, onChunk, onBad, onEnd }；读完时完成，出错时拒绝。 */
        pump(handlers) {
            body = handlers;
            return new Promise((resolve, reject) => {
                settle = error => (error ? reject(error) : resolve());
                stream = core.open({ limit: base.budget ? base.limit : null, base: base.budget?.total ?? 0 }, {
                    onPacket, onFail: takeOver, onRoom() { if (waiting) read(); } });
                if (!stream) startJs();
                read();
            });
        },
        write(chunk, size) {
            if (js) return js.write(chunk, size);
            if (closed || controller.signal.aborted) return;
            const { values, malformed } = current ?? {};
            current = null;
            if (malformed) throw new TypeError('stream chunk is malformed');
            for (const value of values ?? []) session.pushChunk(value);
            batch.push(chunk);
            restore.chunks.push(chunk);
        },
        finish(event) {
            if (!js && !(terminal && event.type === 'end' && !event.cancelled)) absorbRest();
            if (js) return js.finish(event);
            close();
            const { text, segments, v: values } = terminal;
            for (const value of values ?? []) session.pushChunk(value); // 结束时才定稿的调用
            const payload = { fullResponse: text ?? segments.map(segment => segment.content ?? '').join(''), error: '',
                usage: event.usage, ...(segments ? { assistantSegments: segments } : {}) };
            session.terminal('completed', { usage: event.usage });
            return terminalPacket(task, { event, kind: 'completed', payload, base, context });
        },
    };
}

module.exports = { createCoreLane, createJournal };
