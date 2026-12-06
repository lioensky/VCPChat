'use strict';
/**
 * ProjectForge Query 结构化软截断器。
 * 设计原则：
 *  - 对象走 Max-Min Water-Filling 等比缩水：先给每个 key 预留最小空壳，再把剩余预算匀给大字段，不饿死前序字段；
 *  - 二级普通对象递归保留（最深 MAX_DEPTH 层），数组首元素超限时缩水保留 [first] 而不是直接清空；
 *  - 所有切点经 sliceSafeUtf16 校验，不劈碎 UTF-16 代理对；
 *  - shownBytes 自参与编码，用不动点迭代封口，保证回传的 JSON 恒合法且字节数自洽。
 */

const MAX_OUTPUT_BYTES = 16384;
const MAX_ERROR_BYTES = 2048;
const TRUNCATION_HINT = '结果已软截断，请在脚本内用 .slice()/.map()/计数聚合';
const MAX_DEPTH = 4;
const META_KEYS = new Set(['_truncated', 'totalBytes', 'shownBytes', 'shownItems', 'hint']);

function sliceSafeUtf16(str, len) {
    const end = Math.max(0, Math.min(str.length, Math.trunc(len) || 0));
    const high = str.charCodeAt(end - 1);
    const low = str.charCodeAt(end);
    return str.slice(0, high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? end - 1 : end);
}

function maxPrefix(length, fits) {
    let lo = 0;
    let hi = length;
    while (lo < hi) {
        const mid = Math.floor((lo + hi + 1) / 2);
        if (fits(mid)) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

function truncateUtf8(str, maxBytes = MAX_ERROR_BYTES) {
    const text = String(str ?? '');
    if (Buffer.byteLength(text) <= maxBytes) return text;
    const marker = '...(truncated)';
    const suffix = maxBytes >= marker.length ? marker : '';
    const budget = Math.max(0, Math.floor(maxBytes) - suffix.length);
    const len = maxPrefix(Math.min(text.length, budget + 1), n => Buffer.byteLength(sliceSafeUtf16(text, n)) <= budget);
    return sliceSafeUtf16(text, len) + suffix;
}

function jsonByteLength(value) {
    try {
        return Buffer.byteLength(JSON.stringify(value));
    } catch {
        return Infinity;
    }
}

function sealTruncatedPayload(payload) {
    const value = { ...payload, shownBytes: 0 };
    let json;
    let bytes;
    for (let i = 0; i < 8; i++) {
        try {
            json = JSON.stringify(value);
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            return { value: null, json: null, bytes: Infinity };
        }
        bytes = Buffer.byteLength(json);
        if (value.shownBytes === bytes) return { value, json, bytes };
        if (i < 7) value.shownBytes = bytes;
    }
    return { value, json, bytes };
}

function makeTruncatedPayload(payload, totalBytes, shownItems, maxBytes) {
    const sealed = sealTruncatedPayload({ ...payload, _truncated: true, totalBytes, shownItems, hint: TRUNCATION_HINT });
    return sealed.bytes <= maxBytes ? sealed : null;
}

function safeTruncatedFallback(totalBytes, maxBytes) {
    for (const extra of [
        { totalBytes, shownItems: 0, hint: TRUNCATION_HINT },
        { totalBytes, shownItems: 0, hint: '结果已软截断' },
        { totalBytes, shownItems: 0 },
        { totalBytes },
        {},
    ]) {
        const sealed = sealTruncatedPayload({ _truncated: true, ...extra });
        if (sealed.bytes <= maxBytes) return sealed;
    }
    const minimalJson = '{"_truncated":true}';
    return { value: { _truncated: true }, json: minimalJson, bytes: Buffer.byteLength(minimalJson) };
}

// Values come from JSON.parse, so non-array objects are ordinary JSON records.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function emptyShape(value) {
    if (Array.isArray(value)) return [];
    if (isObject(value)) return {};
    if (typeof value === 'string') return '';
    return value;
}

function shrinkValueToBudget(value, budget, depth) {
    if (jsonByteLength(value) <= budget) return value;
    if (budget < 2) return undefined;
    if (depth >= MAX_DEPTH) {
        if (Array.isArray(value)) {
            const skeleton = value.length ? [emptyShape(value[0])] : [];
            return jsonByteLength(skeleton) <= budget ? skeleton : [];
        }
        if (isObject(value)) {
            const skeleton = Object.create(null);
            let remaining = budget - 2;
            for (const [key, child] of Object.entries(value)) {
                const minimum = emptyShape(child);
                const bytes = jsonByteLength(key) + 1 + jsonByteLength(minimum);
                if (bytes > remaining) continue;
                skeleton[key] = minimum;
                remaining -= bytes + 1;
            }
            return skeleton;
        }
    }
    if (typeof value === 'string') {
        const len = maxPrefix(Math.min(value.length, budget + 1), n => jsonByteLength(sliceSafeUtf16(value, n)) <= budget);
        return sliceSafeUtf16(value, len);
    }
    if (Array.isArray(value)) {
        const len = maxPrefix(Math.min(value.length, budget), n => jsonByteLength(value.slice(0, n)) <= budget);
        if (len) return value.slice(0, len);
        if (depth < MAX_DEPTH && budget >= 64 && value.length) {
            const first = shrinkValueToBudget(value[0], budget - 2, depth + 1);
            if (first !== undefined) return [first];
        }
        return [];
    }
    if (isObject(value)) return depth < MAX_DEPTH ? shrinkObject(value, budget, depth) : {};
    return undefined;
}

function shrinkObject(value, budget, depth) {
    const entries = Object.entries(value).map(([key, original]) => {
        // Include the colon and a comma per field, with one shared brace byte.
        const overhead = jsonByteLength(key) + 2;
        const minimum = emptyShape(original);
        return { key, original, minimum, overhead, minBytes: overhead + jsonByteLength(minimum), entryBytes: overhead + jsonByteLength(original) };
    });
    let remaining = budget - 1;
    const chosen = new Map();
    // Reserve a minimum representation for every key. If even that will not
    // fit, prefer cheaper entries so a huge key cannot erase all useful data.
    for (const entry of [...entries].sort((a, b) => a.minBytes - b.minBytes)) {
        if (entry.minBytes > remaining) break;
        chosen.set(entry.key, entry);
        remaining -= entry.minBytes;
    }
    const admitted = [...chosen.values()].sort((a, b) => a.entryBytes - b.entryBytes);
    remaining += admitted.reduce((sum, entry) => sum + entry.minBytes, 0);
    let reserved = admitted.reduce((sum, entry) => sum + entry.minBytes, 0);
    const output = new Map();
    for (let i = 0; i < admitted.length; i++) {
        const entry = admitted[i];
        const count = admitted.length - i;
        const share = Math.max(Math.floor(remaining / count), entry.minBytes);
        reserved -= entry.minBytes;
        const cap = Math.min(entry.entryBytes, share, remaining - reserved);
        const next = cap === entry.entryBytes ? entry.original : shrinkValueToBudget(entry.original, cap - entry.overhead, depth + 1);
        const retained = next === undefined ? entry.minimum : next;
        output.set(entry.key, retained);
        remaining -= entry.overhead + jsonByteLength(retained);
    }
    return Object.fromEntries(entries.filter(({ key }) => output.has(key)).map(({ key }) => [key, output.get(key)]));
}

function truncateArrayResult(value, totalBytes, maxBytes) {
    const fit = items => makeTruncatedPayload({ items }, totalBytes, items.length, maxBytes);
    const len = maxPrefix(Math.min(value.length, maxBytes), n => fit(value.slice(0, n)) !== null);
    if (len) return fit(value.slice(0, len));
    if (maxBytes >= 512 && value.length) {
        const shell = fit([]);
        // shownBytes 自参与编码：首元素按 (maxBytes - shell.bytes) 恰好填满后，封口时 shownBytes
        // 可能比空壳多 1~2 位（如 144 → 2048），导致整体超出预算而回退成空数组。按余量回退重试。
        for (let slack = 0; slack <= 4; slack++) {
            const first = shrinkValueToBudget(value[0], maxBytes - shell.bytes - slack, 0);
            if (first === undefined) break;
            const retained = fit([first]);
            if (retained) return retained;
        }
    }
    return fit([]) || safeTruncatedFallback(totalBytes, maxBytes);
}

function truncateStringResult(value, totalBytes, maxBytes) {
    const fit = n => {
        const preview = sliceSafeUtf16(value, n);
        return makeTruncatedPayload({ preview }, totalBytes, preview.length ? 1 : 0, maxBytes);
    };
    const len = maxPrefix(Math.min(value.length, maxBytes + 1), n => fit(n) !== null);
    return fit(len) || safeTruncatedFallback(totalBytes, maxBytes);
}

function shownItemCount(value) {
    let count = 0;
    const pending = [value];
    while (pending.length) {
        const node = pending.pop();
        if (Array.isArray(node)) count += node.length;
        else if (isObject(node)) {
            for (const child of Object.values(node)) pending.push(child);
        } else if (node !== null && node !== '') count++;
    }
    return count;
}

function truncateObjectResult(value, totalBytes, maxBytes) {
    const work = Object.fromEntries(Object.entries(value).filter(([key]) => !META_KEYS.has(key)));
    // Reserve worst-case digit widths for both counters. Each retained item
    // consumes at least one byte, so maxBytes bounds shownItems as well.
    const envelope = jsonByteLength({ _truncated: true, totalBytes, shownItems: maxBytes, hint: TRUNCATION_HINT, shownBytes: maxBytes });
    if (envelope > maxBytes) return safeTruncatedFallback(totalBytes, maxBytes);
    const retained = shrinkObject(work, maxBytes - envelope + 1, -1);
    const arrays = Object.values(retained).reduce((sum, entry) => sum + (Array.isArray(entry) ? entry.length : 0), 0);
    return makeTruncatedPayload(retained, totalBytes, arrays || shownItemCount(retained), maxBytes)
        || safeTruncatedFallback(totalBytes, maxBytes);
}

function softTruncateJson(jsonStr, maxBytes = MAX_OUTPUT_BYTES) {
    const raw = typeof jsonStr === 'string' ? jsonStr : 'null';
    const totalBytes = Buffer.byteLength(raw);
    const limit = Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : MAX_OUTPUT_BYTES;
    if (totalBytes <= limit) return { value: JSON.parse(raw), json: raw, truncated: false, totalBytes, shownBytes: totalBytes };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    const result = Array.isArray(parsed) ? truncateArrayResult(parsed, totalBytes, limit)
        : typeof parsed === 'string' ? truncateStringResult(parsed, totalBytes, limit)
        : isObject(parsed) ? truncateObjectResult(parsed, totalBytes, limit)
        : safeTruncatedFallback(totalBytes, limit);
    return { value: result.value, json: result.json, truncated: true, totalBytes, shownBytes: result.bytes };
}

module.exports = {
    MAX_OUTPUT_BYTES,
    MAX_ERROR_BYTES,
    TRUNCATION_HINT,
    sliceSafeUtf16,
    truncateUtf8,
    jsonByteLength,
    sealTruncatedPayload,
    softTruncateJson,
};
