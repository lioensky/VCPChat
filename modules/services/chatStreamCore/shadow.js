'use strict';
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const MAX_DIFFS = 20;
const LAG_BYTES = 1024 * 1024;
const WAIT_MS = 5000;

/** 相连文本的摘要。代理对可能被切到两片里，前一半留到下一片再算。 */
function createTextHash() {
    const hash = createHash('sha1');
    let length = 0, half = '';
    return {
        get length() { return length; },
        add(value) {
            if (typeof value !== 'string' || !value) return;
            length += value.length;
            value = half + value;
            const last = value.charCodeAt(value.length - 1);
            half = last >= 0xD800 && last <= 0xDBFF ? value.slice(-1) : '';
            hash.update(half ? value.slice(0, -1) : value);
        },
        value: () => hash.update(half).digest('hex'),
    };
}

/** 分片序列的摘要：正文、思考各自相连，其余字段按出现位置记入。与怎样切片、怎样合批无关。 */
function createDigest() {
    const text = createTextHash(), reasoning = createTextHash(), extra = createHash('sha1');
    return {
        push(chunk) {
            const choice = chunk?.choices?.[0], delta = choice?.delta;
            text.add(delta?.content);
            reasoning.add(delta?.reasoning_content);
            const rest = [chunk?.usage, chunk?.vcp_checkpoint, chunk?.vcp_fc_preview, delta?.tool_calls, choice?.message, choice?.finish_reason].map(value => value ?? null);
            if (rest.some(value => value !== null)) extra.update(JSON.stringify([text.length, reasoning.length, rest]));
        },
        value: () => ({ length: text.length, text: text.value(), reasoning: reasoning.value(), extra: extra.digest('hex') }),
    };
}

/**
 * 影子：JS 照常处理，Rust 收同样的字节，只比对分片、安全点、压缩预约和终稿，不影响回复。
 * 跟不上就放弃这一条，不拖慢读取。报告只有偏移、数量和字段名，不含正文。
 */
function createCoreShadow({ core, base, operationId, report = defaultReport, waitMs = WAIT_MS }) {
    const mine = { digest: createDigest(), boundaries: [], over: false, kind: null, payload: null };
    const rust = { digest: createDigest(), boundaries: [], over: false, end: null, error: false };
    let skipped = null, pushed = 0, read = 0, done = false, timer = null, chunks = 0;
    const stream = core.open({ limit: base.budget ? base.limit : null, base: base.budget?.total ?? 0 }, {
        onPacket(packet) {
            read = packet.read ?? read;
            for (const item of packet.items ?? []) {
                rust.digest.push(typeof item === 'string' ? { choices: [{ delta: { content: item } }] }
                    : item.r !== undefined ? { choices: [{ delta: { reasoning_content: item.r } }] } : item.c);
            }
            if (packet.over !== undefined) rust.over = packet.over;
            if (packet.boundary) rust.boundaries.push(packet.boundary);
            if (packet.end) rust.end = packet.end;
            if (packet.error !== undefined) rust.error = true;
            if (rust.end || rust.error) settle();
        },
        onFail(reason) { skipped = reason; settle(); },
    });
    if (!stream) return null;

    function settle() {
        if (done || !(mine.payload || skipped) || !(rust.end || rust.error || skipped)) return;
        done = true;
        clearTimeout(timer);
        stream.close();
        const diffs = [];
        const compare = (field, a, b) => { if (!isDeepStrictEqual(a, b)) diffs.push(field); };
        if (!skipped) {
            if (rust.end) {
                const { fullResponse, assistantSegments } = mine.payload;
                compare('kind', mine.kind, 'completed');
                compare('content', fullResponse, rust.end.text ?? rust.end.segments.map(segment => segment.content ?? '').join(''));
                compare('segments', assistantSegments, rust.end.segments);
            } else compare('kind', mine.kind, 'failed');
            const [a, b] = [mine.digest.value(), rust.digest.value()];
            for (const field of Object.keys(a)) compare(`chunks.${field}`, a[field], b[field]);
            compare('boundaries', mine.boundaries, rust.boundaries);
            compare('compression', mine.over, rust.over);
        }
        try {
            report({ operationId, kind: mine.kind, chunks, bytes: pushed, boundaries: mine.boundaries.length, diffs: diffs.slice(0, MAX_DIFFS), skipped });
        } catch { /* 报告失败不影响回复 */ }
    }
    return {
        bytes(value) {
            if (skipped || done) return;
            pushed += value.length;
            if (pushed - read > LAG_BYTES || stream.unsent > LAG_BYTES) { skipped = '跟不上'; stream.close(); return; }
            stream.bytes(value);
        },
        end() { if (!skipped && !done) stream.end(); },
        chunk(value) { chunks++; mine.digest.push(value); },
        /** 请求已收尾；没有终稿的（窗口已离开）不再等。 */
        close() { if (!mine.payload && !done) { done = true; stream.close(); } },
        observe: {
            boundary: (at, more) => mine.boundaries.push([at, more]),
            terminal(kind, payload, over) {
                Object.assign(mine, { kind, payload, over });
                if (kind === 'cancelled') skipped ??= '已停止';
                settle();
                if (done) return;
                timer = setTimeout(() => { skipped ??= '没有等到结果'; settle(); }, waitMs);
                timer.unref?.();
            },
        },
    };
}

function defaultReport(result) {
    const bad = result.diffs.length > 0;
    console[bad ? 'warn' : 'info'](`[StreamCoreShadow] ${bad ? '有差异' : result.skipped ? '未比对' : '一致'} ${JSON.stringify(result)}`);
}

module.exports = { createCoreShadow, createDigest };
