'use strict';
/**
 * ProjectForge queryWorker.cjs
 *
 * One query per process. The parent process owns the read-only primitives and
 * speaks JSON-only IPC with this worker:
 *
 *   parent -> worker : { type: 'exec', code, maxPrimitiveSteps, maxOutputBytes }
 *   worker -> parent : { type: 'rpc', id, op, argsJson }
 *   parent -> worker : { type: 'rpc_res', id, ok: true, json } | { id, ok: false, message }
 *   worker -> parent : { type: 'result', ok: true, json } | { ok: false, code, message }
 *
 * The model code is compiled and executed inside a fresh V8 context. The
 * context only receives a JSON-string bridge; no host object, host q handle,
 * host Promise, host console, require(), process, fs or child_process handle is
 * injected. This is a resource-isolation layer, not a general security sandbox:
 * the enclosing process is still a separate short-lived Node process with a
 * 128 MiB V8 heap limit, and the parent applies the wall-clock limit and
 * process-tree kill.
 */
const vm = require('node:vm');
const {
    softTruncateJson,
    TRUNCATION_HINT,
} = require('./queryTruncation.cjs');

const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_MAX_PRIMITIVE_STEPS = 256;
const ERROR_BYTES = 8 * 1024;

function positiveInt(value, fallback, min = 1) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.floor(n));
}

/** UTF-8 safe truncation for error strings. */
function truncateUtf8(str, maxBytes = ERROR_BYTES) {
    const text = String(str == null ? '' : str);
    const limit = Math.min(ERROR_BYTES, positiveInt(maxBytes, ERROR_BYTES, 1));
    if (Buffer.byteLength(text, 'utf8') <= limit) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= Math.max(0, limit - 16)) lo = mid;
        else hi = mid - 1;
    }
    return text.slice(0, lo) + '...(truncated)';
}

// 结构化软截断（Max-Min Water-Filling 等比缩水）已抽到 ./queryTruncation.cjs，
// 与 DSH 主端 forge-query-truncation.cjs 同源；本文件只保留错误串截断。

/**
 * The bootstrap is stringified into the fresh VM context. It must not close
 * over any host variable: its only input is __bridge, deleted from globalThis
 * both deleted from globalThis before model code is compiled.
 */
function vmBootstrap() {
    'use strict';
    const bridge = globalThis.__bridge;
    delete globalThis.__bridge;
    const outputBudgetBytes = Number.isSafeInteger(globalThis.__maxOutputBytes) && globalThis.__maxOutputBytes > 0
        ? globalThis.__maxOutputBytes
        : 16384;
    delete globalThis.__maxOutputBytes;

    const noop = () => {};
    globalThis.console = Object.freeze({
        log: noop, info: noop, warn: noop, error: noop, debug: noop, trace: noop,
    });

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

    const FILE_ENTRY_STRING_METHODS = [
        'startsWith', 'endsWith', 'includes', 'split', 'slice', 'substring',
        'substr', 'replace', 'replaceAll', 'match', 'matchAll', 'search',
        'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
        'indexOf', 'lastIndexOf', 'charAt', 'charCodeAt', 'at',
        'padStart', 'padEnd', 'localeCompare', 'concat',
    ];

    function unwrapPathArg(value) {
        if (value && typeof value === 'object' && typeof value.path === 'string') {
            return value.path;
        }
        return value;
    }

    function decorateFileEntry(item) {
        const entry = {
            path: String(item && item.path != null ? item.path : ''),
            size: Number(item && item.size) || 0,
        };
        const descriptors = {
            toString: { value() { return this.path; }, enumerable: false, configurable: true },
            valueOf: { value() { return this.path; }, enumerable: false, configurable: true },
            [Symbol.toPrimitive]: { value() { return this.path; }, enumerable: false, configurable: true },
        };
        for (const method of FILE_ENTRY_STRING_METHODS) {
            if (typeof String.prototype[method] === 'function') {
                descriptors[method] = {
                    value(...args) { return String.prototype[method].apply(this.path, args); },
                    enumerable: false,
                    configurable: true,
                };
            }
        }
        return Object.defineProperties(entry, descriptors);
    }

    function toPosixRel(value) {
        const unwrapped = unwrapPathArg(value);
        return String(unwrapped == null ? '' : unwrapped)
            .split('\\').join('/')
            .replace(/^(\.\/)+/, '');
    }

    // 带 path 的返回条目（q.files / q.symbols / q.search 命中、图边）在原型上挂字符串方法转发到 path。
    // 方法不可枚举：JSON.stringify、Object.keys、展开的结果与原来完全一致；
    // 误把条目当路径字符串用（x.endsWith、模板字符串拼接）或直接传给 q.read / q.outline / g.depsOf 时自动落到 x.path。
    const pathRecordProto = Object.create(Object.prototype);
    {
        const forward = (method) => function (...args) { return method.apply(this.path, args); };
        for (const name of [
            'endsWith', 'startsWith', 'includes', 'indexOf', 'lastIndexOf', 'match', 'matchAll',
            'search', 'replace', 'replaceAll', 'split', 'slice', 'substring', 'toLowerCase',
            'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'padStart', 'padEnd', 'concat',
            'repeat', 'at', 'charAt', 'localeCompare', 'charCodeAt', 'codePointAt',
            'substr', 'normalize', 'toLocaleLowerCase', 'toLocaleUpperCase',
            'trimLeft', 'trimRight', 'isWellFormed', 'toWellFormed',
        ]) {
            const method = String.prototype[name];
            if (typeof method !== 'function') continue;
            Object.defineProperty(pathRecordProto, name, {
                value: forward(method), enumerable: false, writable: true, configurable: true,
            });
        }
        for (const name of ['toString', 'valueOf']) {
            Object.defineProperty(pathRecordProto, name, {
                value: function () { return String(this.path); },
                enumerable: false, writable: true, configurable: true,
            });
        }
    }

    Object.defineProperties(pathRecordProto, {
        length: { get() { return this.path.length; } },
        [Symbol.iterator]: { value() { return this.path[Symbol.iterator](); } },
    });
    Object.freeze(pathRecordProto);

    function isPathRecordLike(item) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.path !== 'string') return false;
        const proto = Object.getPrototypeOf(item);
        return proto === Object.prototype || proto === pathRecordProto;
    }

    function asPathRecords(list) {
        if (!Array.isArray(list)) return list;
        for (const item of list) {
            if (isPathRecordLike(item) && Object.getPrototypeOf(item) === Object.prototype) {
                Object.setPrototypeOf(item, pathRecordProto);
            }
        }
        return list;
    }

    /** 路径条目解包成路径字符串；带 startLine/endLine 的符号条目可按行段读取。 */
    function toPathTarget(target, { lines = false } = {}) {
        if (typeof target === 'string' || !isPathRecordLike(target)) return target;
        const { startLine, endLine } = target;
        if (lines && Number.isInteger(startLine) && startLine >= 1 && Number.isInteger(endLine) && endLine >= startLine) {
            return `${target.path}:${startLine}-${endLine}`;
        }
        return target.path;
    }

    // Default pre-serialization budgeted projector:
    // Fits within outputBudgetBytes -> native JSON.stringify (zero shape change).
    // Exceeds outputBudgetBytes -> value-tiered Max-Min Water-Filling directly on live JS values
    // (Tier 0 scalars & short strings -> Tier 1 compact records/arrays -> Tier 2 oversized collections
    // packed incrementally stopping as soon as budget fills, never serializing or touching tail items).
    const MAX_PROJECT_DEPTH = 4;
    const SHORT_STRING_TIER_BYTES = 128;
    const META_KEYS = new Set(['_truncated', 'totalBytes', 'shownBytes', 'shownItems', 'hint']);
    const TRUNCATION_HINT_TEXT = '结果已软截断，请在脚本内用 .slice()/.map()/计数聚合';

    function utf8Bytes(str) {
        let bytes = 0;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            if (c < 0x80) bytes += 1;
            else if (c < 0x800) bytes += 2;
            else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
                const next = str.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4;
                    i += 1;
                } else {
                    bytes += 3;
                }
            } else bytes += 3;
        }
        return bytes;
    }

    function stringJsonBytesBounded(str, limit) {
        let bytes = 2; // quotes
        if (bytes > limit) return limit + 1;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) {
                bytes += 2;
            } else if (c < 0x20) {
                bytes += 6;
            } else if (c < 0x80) {
                bytes += 1;
            } else if (c < 0x800) {
                bytes += 2;
            } else if (c >= 0xd800 && c <= 0xdbff) {
                if (i + 1 < str.length) {
                    const next = str.charCodeAt(i + 1);
                    if (next >= 0xdc00 && next <= 0xdfff) {
                        bytes += 4;
                        i += 1;
                    } else {
                        bytes += 6;
                    }
                } else {
                    bytes += 6;
                }
            } else if (c >= 0xdc00 && c <= 0xdfff) {
                bytes += 6;
            } else {
                bytes += 3;
            }
            if (bytes > limit) return limit + 1;
        }
        return bytes;
    }

    function unwrapJson(val, key) {
        if (val !== null && (typeof val === 'object' || typeof val === 'function') && typeof val.toJSON === 'function') {
            return val.toJSON(key);
        }
        return val;
    }

    function isOmittedProp(v) {
        return v === undefined || typeof v === 'function' || typeof v === 'symbol';
    }

    function isPlainRecord(v) {
        return v !== null && typeof v === 'object' && !Array.isArray(v);
    }

    function sliceSafeUtf16(str, len) {
        const end = Math.max(0, Math.min(str.length, Math.trunc(len) || 0));
        if (end <= 0) return '';
        const hi = str.charCodeAt(end - 1);
        const lo = str.charCodeAt(end);
        return str.slice(0, hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? end - 1 : end);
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

    function measureJsonBytesBounded(raw, limit, active, key = '') {
        if (limit < 0) return 1;
        const v = unwrapJson(raw, key);
        if (v === null || v === undefined || typeof v === 'function' || typeof v === 'symbol') return 4;
        const t = typeof v;
        if (t === 'boolean') return v ? 4 : 5;
        if (t === 'number') return Number.isFinite(v) ? String(v).length : 4;
        if (t === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
        if (t === 'string') return stringJsonBytesBounded(v, limit);
        if (active.has(v)) throw new TypeError('Converting circular structure to JSON');
        active.add(v);
        try {
            if (Array.isArray(v)) {
                let bytes = 2;
                if (bytes > limit) return limit + 1;
                for (let i = 0; i < v.length; i++) {
                    if (i > 0) bytes += 1;
                    if (bytes > limit) return limit + 1;
                    const itemBytes = measureJsonBytesBounded(v[i], limit - bytes, active, String(i));
                    bytes += itemBytes;
                    if (bytes > limit) return limit + 1;
                }
                return bytes;
            }
            let bytes = 2;
            if (bytes > limit) return limit + 1;
            const keys = Object.keys(v);
            let emitted = 0;
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                const child = unwrapJson(v[k], k);
                if (isOmittedProp(child)) continue;
                if (emitted > 0) bytes += 1;
                const keyBytes = stringJsonBytesBounded(k, limit - bytes);
                bytes += keyBytes + 1;
                if (bytes > limit) return limit + 1;
                const valBytes = measureJsonBytesBounded(child, limit - bytes, active, k);
                bytes += valBytes;
                if (bytes > limit) return limit + 1;
                emitted += 1;
            }
            return bytes;
        } finally {
            active.delete(v);
        }
    }

    // O(budget) total-byte estimator: never touches array tails beyond a small prefix sample.
    function estimateTotalBytes(raw, active, depth = 0, key = '') {
        const v = unwrapJson(raw, key);
        if (v === null || v === undefined || typeof v === 'function' || typeof v === 'symbol') return 4;
        const t = typeof v;
        if (t === 'boolean') return v ? 4 : 5;
        if (t === 'number') return Number.isFinite(v) ? String(v).length : 4;
        if (t === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
        if (t === 'string') {
            if (v.length <= 2048) return stringJsonBytesBounded(v, 1024 * 1024);
            const sampleLen = 1024;
            const sampleBytes = stringJsonBytesBounded(v.slice(0, sampleLen), sampleLen * 6 + 2) - 2;
            return Math.max(v.length + 2, Math.ceil((sampleBytes / sampleLen) * v.length) + 2);
        }
        if (depth >= 6) return 64;
        if (active.has(v)) throw new TypeError('Converting circular structure to JSON');
        active.add(v);
        try {
            if (Array.isArray(v)) {
                if (v.length === 0) return 2;
                const sampleCount = Math.min(v.length, 16);
                let sampleSum = 0;
                for (let i = 0; i < sampleCount; i++) {
                    sampleSum += estimateTotalBytes(v[i], active, depth + 1, String(i));
                }
                const avg = sampleSum / sampleCount;
                return Math.ceil(avg * v.length) + Math.max(0, v.length - 1) + 2;
            }
            const keys = Object.keys(v);
            let bytes = 2;
            let emitted = 0;
            const keySample = Math.min(keys.length, 64);
            for (let i = 0; i < keySample; i++) {
                const k = keys[i];
                const child = unwrapJson(v[k], k);
                if (isOmittedProp(child)) continue;
                if (emitted > 0) bytes += 1;
                bytes += stringJsonBytesBounded(k, 16384) + 1 + estimateTotalBytes(child, active, depth + 1, k);
                emitted += 1;
            }
            if (keys.length > keySample && emitted > 0) {
                bytes = Math.ceil((bytes / keySample) * keys.length);
            }
            return bytes;
        } finally {
            active.delete(v);
        }
    }

    function emptyShape(val) {
        if (Array.isArray(val)) return [];
        if (isPlainRecord(val)) return {};
        if (typeof val === 'string') return '';
        if (val === undefined || typeof val === 'function' || typeof val === 'symbol') return null;
        if (typeof val === 'number' && !Number.isFinite(val)) return null;
        return val;
    }

    function sealTruncatedPayload(payload) {
        const value = { ...payload, shownBytes: 0 };
        let json;
        let bytes;
        for (let i = 0; i < 8; i++) {
            json = JSON.stringify(value);
            bytes = utf8Bytes(json);
            if (value.shownBytes === bytes) return { value, json, bytes };
            if (i < 7) value.shownBytes = bytes;
        }
        return { value, json, bytes };
    }

    function makeTruncatedPayload(payload, totalBytes, shownItems, maxBytes) {
        const sealed = sealTruncatedPayload({ ...payload, _truncated: true, totalBytes, shownItems, hint: TRUNCATION_HINT_TEXT });
        return sealed.bytes <= maxBytes ? sealed : null;
    }

    function safeTruncatedFallback(totalBytes, maxBytes) {
        for (const extra of [
            { totalBytes, shownItems: 0, hint: TRUNCATION_HINT_TEXT },
            { totalBytes, shownItems: 0, hint: '结果已软截断' },
            { totalBytes, shownItems: 0 },
            { totalBytes },
            {},
        ]) {
            const sealed = sealTruncatedPayload({ _truncated: true, ...extra });
            if (sealed.bytes <= maxBytes) return sealed;
        }
        const minimalJson = '{"_truncated":true}';
        return { value: { _truncated: true }, json: minimalJson, bytes: utf8Bytes(minimalJson) };
    }

    function shownItemCount(value) {
        let count = 0;
        const pending = [value];
        while (pending.length) {
            const node = pending.pop();
            if (Array.isArray(node)) count += node.length;
            else if (isPlainRecord(node)) {
                for (const child of Object.values(node)) pending.push(child);
            } else if (node !== null && node !== '') count++;
        }
        return count;
    }

    function projectValueToBudget(raw, budget, depth, active, key = '') {
        const v = unwrapJson(raw, key);
        if (measureJsonBytesBounded(v, budget, active) <= budget) return v;
        if (budget < 2) return undefined;
        if (depth >= MAX_PROJECT_DEPTH) {
            if (Array.isArray(v)) {
                const skeleton = v.length ? [emptyShape(unwrapJson(v[0], '0'))] : [];
                return measureJsonBytesBounded(skeleton, budget, active) <= budget ? skeleton : [];
            }
            if (isPlainRecord(v)) {
                const skeleton = {};
                let remaining = budget - 2;
                for (const k of Object.keys(v)) {
                    const child = unwrapJson(v[k], k);
                    if (isOmittedProp(child)) continue;
                    const minimum = emptyShape(child);
                    const bytes = stringJsonBytesBounded(k, remaining + 1) + 1 + measureJsonBytesBounded(minimum, remaining + 1, active);
                    if (bytes > remaining) continue;
                    skeleton[k] = minimum;
                    remaining -= bytes + 1;
                }
                return skeleton;
            }
        }
        if (typeof v === 'string') {
            const len = maxPrefix(Math.min(v.length, budget + 1), n => stringJsonBytesBounded(sliceSafeUtf16(v, n), budget) <= budget);
            return sliceSafeUtf16(v, len);
        }
        if (Array.isArray(v)) {
            if (active.has(v)) throw new TypeError('Converting circular structure to JSON');
            active.add(v);
            try {
                const kept = [];
                let remaining = budget - 2;
                for (let i = 0; i < v.length; i++) {
                    const sep = i > 0 ? 1 : 0;
                    if (remaining <= sep) break;
                    const itemBytes = measureJsonBytesBounded(v[i], remaining - sep, active, String(i));
                    if (itemBytes + sep > remaining) break;
                    kept.push(v[i]);
                    remaining -= itemBytes + sep;
                }
                if (kept.length > 0) return kept;
                if (depth < MAX_PROJECT_DEPTH && budget >= 64 && v.length > 0) {
                    const first = projectValueToBudget(v[0], budget - 2, depth + 1, active, '0');
                    if (first !== undefined && measureJsonBytesBounded([first], budget, active) <= budget) return [first];
                }
                return [];
            } finally {
                active.delete(v);
            }
        }
        if (isPlainRecord(v)) {
            return depth < MAX_PROJECT_DEPTH ? projectObjectToBudget(v, budget, depth, active) : {};
        }
        return undefined;
    }

    function projectObjectToBudget(obj, budget, depth, active) {
        if (active.has(obj)) throw new TypeError('Converting circular structure to JSON');
        active.add(obj);
        try {
            const entries = [];
            for (const key of Object.keys(obj)) {
                if (depth === 0 && META_KEYS.has(key)) continue;
                const val = unwrapJson(obj[key], key);
                if (isOmittedProp(val)) continue;
                const overhead = stringJsonBytesBounded(key, budget + 1) + 2;
                const minimum = emptyShape(val);
                const minBytes = overhead + measureJsonBytesBounded(minimum, budget + 1, active);
                const boundedValBytes = measureJsonBytesBounded(val, budget + 1, active);
                const boundedBytes = overhead + boundedValBytes;
                const tier = (val === null || typeof val !== 'object') && boundedValBytes <= SHORT_STRING_TIER_BYTES
                    ? 0
                    : (boundedBytes <= budget ? 1 : 2);
                entries.push({ key, original: val, minimum, overhead, minBytes, boundedBytes, tier });
            }
            let remaining = budget - 1;
            const chosen = new Map();
            for (const entry of [...entries].sort((a, b) => a.minBytes - b.minBytes)) {
                if (entry.minBytes > remaining) break;
                chosen.set(entry.key, entry);
                remaining -= entry.minBytes;
            }
            const admitted = [...chosen.values()].sort((a, b) => (a.tier - b.tier) || (a.boundedBytes - b.boundedBytes));
            const totalMin = admitted.reduce((sum, entry) => sum + entry.minBytes, 0);
            remaining += totalMin;
            let reserved = totalMin;
            const output = new Map();
            for (let i = 0; i < admitted.length; i++) {
                const entry = admitted[i];
                const count = admitted.length - i;
                const share = Math.max(Math.floor(remaining / count), entry.minBytes);
                reserved -= entry.minBytes;
                const cap = Math.min(entry.boundedBytes, share, remaining - reserved);
                const next = cap >= entry.boundedBytes
                    ? entry.original
                    : projectValueToBudget(entry.original, cap - entry.overhead, depth + 1, active, entry.key);
                const retained = next === undefined ? entry.minimum : next;
                output.set(entry.key, retained);
                remaining -= entry.overhead + measureJsonBytesBounded(retained, remaining + 1, active);
            }
            const result = {};
            for (const entry of entries) {
                if (output.has(entry.key)) result[entry.key] = output.get(entry.key);
            }
            return result;
        } finally {
            active.delete(obj);
        }
    }

    function projectValueToJson(rawResult, maxBytes) {
        const root = unwrapJson(rawResult === undefined ? null : rawResult, '');
        if (root === undefined || typeof root === 'function' || typeof root === 'symbol') return 'null';
        const active = new Set();
        if (measureJsonBytesBounded(root, maxBytes, active) <= maxBytes) {
            const direct = JSON.stringify(root);
            if (typeof direct === 'string' && utf8Bytes(direct) <= maxBytes) return direct;
        }
        const totalBytes = Math.max(maxBytes + 1, estimateTotalBytes(root, new Set(), 0));
        if (typeof root === 'string') {
            const fit = n => {
                const preview = sliceSafeUtf16(root, n);
                return makeTruncatedPayload({ preview }, totalBytes, preview.length ? 1 : 0, maxBytes);
            };
            const len = maxPrefix(Math.min(root.length, maxBytes + 1), n => fit(n) !== null);
            return (fit(len) || safeTruncatedFallback(totalBytes, maxBytes)).json;
        }
        if (Array.isArray(root)) {
            const fit = items => makeTruncatedPayload({ items }, totalBytes, items.length, maxBytes);
            const shell = fit([]);
            if (!shell) return safeTruncatedFallback(totalBytes, maxBytes).json;
            const items = [];
            let remaining = maxBytes - shell.bytes;
            for (let i = 0; i < root.length; i++) {
                const sep = i > 0 ? 1 : 0;
                if (remaining <= sep) break;
                const itemBytes = measureJsonBytesBounded(root[i], remaining - sep, active, String(i));
                if (itemBytes + sep > remaining) break;
                items.push(root[i]);
                remaining -= itemBytes + sep;
            }
            while (items.length > 0) {
                const sealed = fit(items);
                if (sealed) return sealed.json;
                items.pop();
            }
            if (maxBytes >= 512 && root.length > 0) {
                for (let slack = 0; slack <= 4; slack++) {
                    const first = projectValueToBudget(root[0], maxBytes - shell.bytes - slack, 0, active, '0');
                    if (first === undefined) break;
                    const retained = fit([first]);
                    if (retained) return retained.json;
                }
            }
            return shell.json;
        }
        if (isPlainRecord(root)) {
            const envelope = utf8Bytes(JSON.stringify({
                _truncated: true,
                totalBytes,
                shownItems: maxBytes,
                hint: TRUNCATION_HINT_TEXT,
                shownBytes: maxBytes,
            }));
            if (envelope > maxBytes) return safeTruncatedFallback(totalBytes, maxBytes).json;
            for (const slack of [0, 8, 24]) {
                const bodyBudget = maxBytes - envelope + 2 - slack;
                if (bodyBudget < 2) break;
                const retained = projectObjectToBudget(root, bodyBudget, 0, active);
                const arrays = Object.values(retained).filter(Array.isArray).reduce((n, list) => n + list.length, 0);
                const sealed = makeTruncatedPayload(retained, totalBytes, arrays || shownItemCount(retained), maxBytes);
                if (sealed) return sealed.json;
            }
            return safeTruncatedFallback(totalBytes, maxBytes).json;
        }
        return safeTruncatedFallback(totalBytes, maxBytes).json;
    }

    const receiptKinds = new WeakMap();
    function tagged(kind, value) {
        if (value && typeof value === 'object') receiptKinds.set(value, kind);
        return value;
    }
    function describeResult(value) {
        if (!value || typeof value !== 'object') return '';
        const root = receiptKinds.get(value);
        if (root) return JSON.stringify({ root });
        const parts = [];
        let count = 0;
        for (const key in value) {
            if (++count > 64) break;
            if (key.length > 128) continue;
            const kind = receiptKinds.get(Object.getOwnPropertyDescriptor(value, key)?.value);
            if (kind) parts.push([key, kind]);
        }
        return parts.length ? JSON.stringify({ parts }) : '';
    }
    function invokeHost(op, args) {
        return new Promise((resolve, reject) => {
            let serialized;
            try {
                serialized = JSON.stringify(args);
            } catch (error) {
                reject(new Error('Invalid arguments to q.' + op + ': ' + String(error && error.message || error)));
                return;
            }
            bridge(
                op,
                serialized,
                (jsonText) => {
                    try {
                        const frame = JSON.parse(typeof jsonText === 'string' ? jsonText : 'null');
                            if (frame && Object.hasOwn(frame, '$coverage') && ['search', 'files', 'refs', 'unitCallers'].includes(op)) {
                                const meta = frame.$coverage;
                                Object.freeze(meta.reasons);
                                Object.defineProperty(frame.value, 'meta', { value: Object.freeze(meta) });
                                resolve(tagged(op, frame.value));
                            } else resolve(tagged(op, frame));
                    } catch {
                        reject(new Error('Failed to decode response from q.' + op));
                    }
                },
                (errorMessage) => {
                    reject(new Error(String(errorMessage || ('q.' + op + ' failed'))));
                },
            );
        });
    }

    function makeGraphHandle(snapshot) {
        const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
        const filesList = Array.isArray(snap.files) ? snap.files : [];
        const depsMap = snap.deps && typeof snap.deps === 'object' ? snap.deps : {};
        const rdepsMap = snap.rdeps && typeof snap.rdeps === 'object' ? snap.rdeps : {};
        const ipcList = Array.isArray(snap.ipc) ? snap.ipc : [];
        const truncated = Boolean(snap.truncated);
        const stats = snap.stats && typeof snap.stats === 'object'
            ? { ...snap.stats }
            : { scanned: filesList.length, withFacts: filesList.length, truncated };

        const handle = {
            depsOf(targetPath) {
                const key = toPosixRel(toPathTarget(targetPath));
                const list = Object.prototype.hasOwnProperty.call(depsMap, key) ? depsMap[key] : [];
                if (!Array.isArray(list)) return [];
                return asPathRecords(list.map((edge) => ({
                    path: toPosixRel(edge && edge.path),
                    line: Number(edge && edge.line) || 0,
                    kind: String(edge && edge.kind || ''),
                })));
            },
            rdepsOf(targetPath) {
                const key = toPosixRel(toPathTarget(targetPath));
                const list = Object.prototype.hasOwnProperty.call(rdepsMap, key) ? rdepsMap[key] : [];
                if (!Array.isArray(list)) return [];
                return asPathRecords(list.map((edge) => ({
                    path: toPosixRel(edge && edge.path),
                    line: Number(edge && edge.line) || 0,
                    kind: String(edge && edge.kind || ''),
                })));
            },
            files() {
                return filesList.map(toPosixRel);
            },
            ipc() {
                return asPathRecords(ipcList.map((item) => {
                    const source = item && typeof item === 'object' ? item : {};
                    return {
                        channel: String(source.channel || ''),
                        direction: String(source.direction || ''),
                        side: String(source.side || ''),
                        method: String(source.method || ''),
                        path: toPosixRel(source.path),
                        line: Number(source.line) || 0,
                    };
                }));
            },
        };
        Object.defineProperty(handle, 'truncated', { value: truncated, enumerable: true });
        Object.defineProperty(handle, 'stats', { value: Object.freeze(stats), enumerable: true });
        return tagged('graph', Object.freeze(handle));
    }

    const stagedEdits = [];
    const nodeHandles = new WeakMap();
    function normalizeStagedStep(step) {
        if (!step || typeof step !== 'object' || Array.isArray(step)) {
            throw new Error('q.stageEdit: step must be an object');
        }
        const out = {};
        const hasTarget = typeof step.target === 'string' && step.target.length > 0;
        const hasSymbol = typeof step.symbol === 'string' && step.symbol.trim().length > 0;
        const hasLines = Number.isInteger(step.start) && Number.isInteger(step.end);
        if (hasTarget) {
            out.op = hasSymbol ? 'symbol_target' : 'target';
            if (hasSymbol) out.symbol = step.symbol.trim();
            out.target = step.target;
            const replacement = step.replace !== undefined ? step.replace : step.content;
            out.replace = String(replacement == null ? '' : replacement);
        } else if (hasSymbol) {
            out.op = 'symbol';
            out.symbol = step.symbol.trim();
            out.content = String(step.content == null ? '' : step.content);
        } else if (hasLines) {
            if (step.start < 1 || step.end < step.start) {
                throw new Error('q.stageEdit: integer start/end must satisfy start >= 1 && end >= start');
            }
            out.op = 'lines';
            out.start = step.start;
            out.end = step.end;
            out.content = String(step.content == null ? '' : step.content);
        } else {
            throw new Error('q.stageEdit: step requires non-empty target/replace, symbol/content, or integer start/end/content');
        }
        if (typeof step.reason === 'string' && step.reason.trim()) out.reason = step.reason.trim();
        return out;
    }

    const q = Object.freeze({
        async refs(name, opts) {
            const result = await invokeHost('refs', opts === undefined ? [name] : [name, opts]);
            for (const key of ['declarations', 'usages', 'folded']) asPathRecords(result[key]);
            return result;
        },
        async history(opts) {
            return asPathRecords(await invokeHost('history', opts === undefined ? [] : [opts]));
        },
        async diff(target) {
            if (isPathRecordLike(target) && typeof target.node === 'string') target = { node: target.node };
            const result = await invokeHost('diff', target === undefined ? [] : [target]);
            if (Array.isArray(result)) return asPathRecords(result);
            asPathRecords(result.files);
            return result;
        },
        async files(glob) {
            return asPathRecords(await invokeHost('files', glob === undefined ? [] : [glob]));
        },
        async outline(targetPath) {
            return await invokeHost('outline', [toPathTarget(targetPath)]);
        },
        async symbols(opts) {
            return asPathRecords(await invokeHost('symbols', opts === undefined ? [] : [opts]));
        },
        async graph(options) {
            let glob;
            if (typeof options === 'string') {
                glob = options;
            } else if (options !== undefined && options !== null) {
                if (typeof options !== 'object' || Array.isArray(options)) {
                    throw new Error('q.graph: expected a glob string or { glob }');
                }
                if (options.glob !== undefined && options.glob !== null && typeof options.glob !== 'string') {
                    throw new Error('q.graph: glob must be a string');
                }
                glob = options.glob;
            }
            const args = glob === undefined || glob === null ? [] : [glob];
            return makeGraphHandle(await invokeHost('graph', args));
        },
        async read(target) {
            return await invokeHost('read', [toPathTarget(target, { lines: true })]);
        },
        async search(query, opts) {
            return asPathRecords(await invokeHost('search', opts === undefined ? [query] : [query, opts]));
        },
        async unit(target, opts) {
            const u = await invokeHost('unit', opts === undefined ? [toPathTarget(target)] : [toPathTarget(target), opts]);
            const bind = row => {
                nodeHandles.set(row, { handle: row.handle, path: u.path });
                delete row.handle;
                Object.freeze(row);
            };
            if (u.def) {
                for (const p of u.def.params || []) bind(p);
                if (Array.isArray(u.def.params)) Object.freeze(u.def.params);
                bind(u.def);
            }
            for (const c of u.calls || []) {
                for (const a of c.args || []) bind(a);
                Object.freeze(c.args);
                bind(c);
            }
            for (const b of u.bindings || []) for (const w of b.writes || []) if (w.value) bind(w.value);
            for (const r of u.returns || []) bind(r);
            return u;
        },
        async unitCallers(target, opts) {
            const payloadTarget = (target && typeof target === 'object' && !Array.isArray(target) && typeof target.path === 'string')
                ? target
                : toPathTarget(target);
            const res = await invokeHost('unitCallers', opts === undefined ? [payloadTarget] : [payloadTarget, opts]);
            const bind = (row, filePath) => {
                nodeHandles.set(row, { handle: row.handle, path: filePath });
                delete row.handle;
                Object.freeze(row);
            };
            const flatCalls = [];
            for (const fileEntry of res.files || []) {
                for (const c of fileEntry.calls || []) {
                    for (const a of c.args || []) bind(a, fileEntry.path);
                    Object.freeze(c.args);
                    if (Array.isArray(c.evidence)) Object.freeze(c.evidence);
                    bind(c, fileEntry.path);
                    flatCalls.push(c);
                }
                Object.freeze(fileEntry.calls);
                Object.freeze(fileEntry);
            }
            res.calls = Object.freeze(flatCalls);
            return res;
        },
        async slice(target, opts) {
            const payloadTarget = (target && typeof target === 'object' && !Array.isArray(target) && typeof target.entry === 'string')
                ? target
                : toPathTarget(target, { lines: true });
            return await invokeHost('slice', opts === undefined ? [payloadTarget] : [payloadTarget, opts]);
        },
        stageEdit(targetPath, step) {
            const ref = nodeHandles.get(targetPath);
            if (ref) {
                if (stagedEdits.length >= 256) throw new Error('q.stageEdit: exceeded max 256 staged edits per query');
                const keys = Object.keys(step || {}).filter(k => k !== 'reason');
                const action = keys[0];
                if (keys.length !== 1 || !['wrap','replace','appendArg','appendParam','insertBefore','insertAfter'].includes(action)) {
                    throw new Error('q.stageEdit(node): choose wrap, replace, appendArg, appendParam, insertBefore or insertAfter');
                }
                const value = step[action];
                if (action === 'wrap' ? !(Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string') : typeof value !== 'string') throw new Error('q.stageEdit(node): invalid text');
                const entry = { index: stagedEdits.length, ...ref, op: 'node', action, value: action === 'wrap' ? [value[0], value[1]] : value };
                stagedEdits.push(entry);
                return { index: entry.index, path: entry.path, op: entry.op };
            }
            if (targetPath && typeof targetPath === 'object' && 'start' in targetPath && 'end' in targetPath) throw new Error('q.stageEdit: expected original q.unit node');
            const rel = toPosixRel(toPathTarget(targetPath));
            if (!rel) throw new Error('q.stageEdit: targetPath must be a non-empty relative path');
            if (stagedEdits.length >= 256) throw new Error('q.stageEdit: exceeded max 256 staged edits per query');
            const normalized = normalizeStagedStep(step);
            const entry = { index: stagedEdits.length, path: rel, ...normalized };
            stagedEdits.push(entry);
            return { index: entry.index, path: entry.path, op: entry.op };
        },
        stagedEdits() {
            const byFile = new Map();
            for (const item of stagedEdits) {
                if (!byFile.has(item.path)) byFile.set(item.path, []);
                const editStep = item.op === 'node' ? { handle: item.handle, action: item.action, value: item.value } : item.op === 'lines'
                    ? { lines: `${item.start}-${item.end}`, content: item.content }
                    : item.op === 'symbol'
                        ? { symbol: item.symbol, content: item.content }
                        : item.op === 'symbol_target'
                            ? { symbol: item.symbol, target: item.target, replace: item.replace }
                            : { target: item.target, replace: item.replace };
                if (item.reason) editStep.reason = item.reason;
                byFile.get(item.path).push(editStep);
            }
            return tagged('stagedEdits', {
                kind: 'pf.editCapsule.v1',
                count: stagedEdits.length,
                files: [...byFile.keys()],
                edits: stagedEdits.map(e => ({ ...e })),
                plan: [...byFile.entries()].map(([p, edits]) => ({ path: p, edits })),
            });
        },
    });

    return {
        compile(userCode) {
            return new AsyncFunction('q', String(userCode));
        },
        getStagedCapsuleJson() {
            return stagedEdits.length ? JSON.stringify(q.stagedEdits()) : null;
        },
        run(fn, finish) {
            let done = false;
            const complete = (ok, payload, hints = '') => {
                if (done) return;
                done = true;
                try {
                    finish(Boolean(ok), typeof payload === 'string' ? payload : String(payload), hints);
                } catch {
                    // The host may have gone away; the worker exit path reports it.
                }
            };
            Promise.resolve().then(() => fn(q)).then(
                (rawResult) => {
                    let jsonText;
                    try {
                        jsonText = projectValueToJson(rawResult, outputBudgetBytes);
                    } catch (error) {
                        complete(false, 'QUERY_SERIALIZE_ERROR: ' + String(error && error.message || error));
                        return;
                    }
                    let hints = '';
                    try { hints = describeResult(rawResult); } catch { /* optional */ }
                    complete(true, typeof jsonText === 'string' ? jsonText : 'null', hints);
                },
                (error) => {
                    const name = String(error && error.name || 'Error');
                    const message = String(error && error.message || error);
                    const stack = String(error && error.stack || '');
                    complete(false, stack && !stack.startsWith(name + ': ' + message)
                        ? name + ': ' + message + '\n' + stack
                        : name + ': ' + message);
                },
            );
        },
    };
}

function buildVmRunner(callRpc, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES) {
    const sandbox = Object.create(null);
    const context = vm.createContext(sandbox, {
        name: 'projectforge-query-worker',
        codeGeneration: { strings: true, wasm: false },
    });

    sandbox.__maxOutputBytes = positiveInt(maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1);
    sandbox.__bridge = (op, argsJson, onResolve, onReject) => {
        if (typeof op !== 'string') {
            try { onReject('QUERY_RPC_FORBIDDEN: invalid primitive op'); } catch { /* disposed */ }
            return;
        }
        callRpc(op, argsJson).then(
            (jsonPayload) => {
                try { onResolve(typeof jsonPayload === 'string' ? jsonPayload : 'null'); } catch { /* disposed */ }
            },
            (error) => {
                const message = error && error.message ? error.message : String(error);
                try { onReject(truncateUtf8(message, ERROR_BYTES)); } catch { /* disposed */ }
            },
        );
    };

    const source = '(' + vmBootstrap.toString() + ')()';
    const script = new vm.Script(source, { filename: 'projectforge-query-bootstrap.vm.js' });
    const api = script.runInContext(context, { timeout: 2000 });
    return {
        compile(userCode) {
            return api.compile(userCode);
        },
        getStagedCapsuleJson() {
            return typeof api.getStagedCapsuleJson === 'function' ? api.getStagedCapsuleJson() : null;
        },
        run(fn) {
            return new Promise((resolve, reject) => {
                let done = false;
                try {
                    api.run(fn, (ok, payload, hints) => {
                        if (done) return;
                        done = true;
                        if (ok) {
                            resolve({ jsonText: typeof payload === 'string' ? payload : 'null', hints });
                            return;
                        }
                        const text = typeof payload === 'string' ? payload : String(payload);
                        reject(new Error(text.replace(/^Error:\s*/, '')));
                    });
                } catch (error) {
                    if (!done) {
                        done = true;
                        reject(error);
                    }
                }
            });
        },
    };
}

let activeSession = null;
let nextRpcId = 1;

function safeSend(message) {
    try {
        if (typeof process.send === 'function' && process.connected) {
            process.send(message);
            return true;
        }
    } catch {
        // Parent may have disconnected; the parent reports the missing result.
    }
    return false;
}

function rejectPendingRpcs(session, reason) {
    for (const [, pending] of session.pendingRpcs) pending.reject(new Error(reason));
    session.pendingRpcs.clear();
}

function getHeapUsedBytes() {
    try {
        return process.memoryUsage().heapUsed;
    } catch {
        return 0;
    }
}

function settleSessionOk(session, jsonText, stagedCapsuleJson = null) {
    if (session.settled) return;
    session.settled = true;
    if (activeSession === session) activeSession = null;
    rejectPendingRpcs(session, 'QUERY_ABORTED: worker settled');
    const payload = {
        type: 'result',
        execId: session.execId,
        ok: true,
        json: typeof jsonText === 'string' ? jsonText : 'null',
        receiptHints: session.receiptHints,
        heapUsedBytes: getHeapUsedBytes(),
        reusable: session.reusable,
    };
    if (typeof stagedCapsuleJson === 'string' && stagedCapsuleJson) {
        payload.stagedCapsuleJson = stagedCapsuleJson;
    }
    safeSend(payload);
    if (!session.reusable) setImmediate(() => process.exit(0));
}

function settleSessionError(session, code, message, { fatal = false } = {}) {
    if (session.settled) return;
    session.settled = true;
    if (activeSession === session) activeSession = null;
    rejectPendingRpcs(session, 'QUERY_ABORTED: worker settled');
    const text = String(message == null ? '' : message).replace(/^(?:Error:\s*)+/, '');
    safeSend({
        type: 'result',
        execId: session.execId,
        ok: false,
        code: String(code || 'QUERY_EXEC_ERROR'),
        message: truncateUtf8(text || 'Unknown query error', ERROR_BYTES),
        heapUsedBytes: getHeapUsedBytes(),
        reusable: false,
    });
    if (!session.reusable || fatal) setImmediate(() => process.exit(fatal ? 1 : 0));
}

function callHostRpc(session, op, argsJson) {
    return new Promise((resolve, reject) => {
        if (session.settled || activeSession !== session) {
            reject(new Error('QUERY_ABORTED: query already terminated'));
            return;
        }
        const id = nextRpcId++;
        session.pendingRpcs.set(id, { resolve, reject });
        const sent = safeSend({
            type: 'rpc',
            execId: session.execId,
            id,
            op,
            argsJson: typeof argsJson === 'string' ? argsJson : '[]',
        });
        if (!sent) {
            session.pendingRpcs.delete(id);
            reject(new Error('QUERY_IPC_ERROR: worker IPC channel is closed'));
        }
    });
}

function formatError(error) {
    const name = String(error && error.name || 'Error');
    const message = String(error && error.message || error);
    const stack = String(error && error.stack || '');
    return stack && !stack.startsWith(name + ': ' + message)
        ? name + ': ' + message + '\n' + stack
        : name + ': ' + message;
}

async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;

    if (message.type === 'rpc_res') {
        const session = activeSession;
        if (!session || session.settled) return;
        if (message.execId !== undefined && message.execId !== session.execId) return;
        const pending = session.pendingRpcs.get(message.id);
        if (!pending) return;
        session.pendingRpcs.delete(message.id);
        if (message.ok) pending.resolve(typeof message.json === 'string' ? message.json : 'null');
        else pending.reject(new Error(String(message.message || 'QUERY_RPC_ERROR: primitive call failed')));
        return;
    }

    if (message.type !== 'exec' || activeSession) return;

    const session = {
        execId: Number.isSafeInteger(message.execId) ? message.execId : 1,
        reusable: message.reusable === true,
        settled: false,
        maxOutputBytes: positiveInt(message.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1),
        pendingRpcs: new Map(),
    };
    activeSession = session;

    if (typeof message.code !== 'string' || !message.code.trim()) {
        settleSessionError(session, 'QUERY_INVALID_ARGUMENTS', 'code must be a non-empty string');
        return;
    }

    let runner;
    try {
        runner = buildVmRunner((op, argsJson) => callHostRpc(session, op, argsJson), session.maxOutputBytes);
    } catch (error) {
        settleSessionError(session, 'QUERY_BOOTSTRAP_ERROR', formatError(error), { fatal: true });
        return;
    }

    let fn;
    try {
        fn = runner.compile(message.code);
    } catch (error) {
        settleSessionError(session, 'QUERY_SYNTAX_ERROR', formatError(error));
        return;
    }

    try {
        const { jsonText, hints } = await runner.run(fn);
        if (typeof hints === 'string' && hints.length <= 16384) session.receiptHints = hints;
        if (session.settled) return;
        const finalJson = Buffer.byteLength(jsonText, 'utf8') <= session.maxOutputBytes
            ? jsonText
            : softTruncateJson(jsonText, session.maxOutputBytes).json;
        let stagedCapsuleJson = null;
        try {
            stagedCapsuleJson = runner.getStagedCapsuleJson();
        } catch {
            stagedCapsuleJson = null;
        }
        settleSessionOk(session, finalJson, stagedCapsuleJson);
    } catch (error) {
        if (session.settled) return;
        const rawMessage = formatError(error);
        const codeMatch = /(?:^|\n)(?:Error:\s*)*(QUERY_[A-Z0-9_]+):\s*/.exec(rawMessage);
        if (codeMatch) settleSessionError(session, codeMatch[1], rawMessage);
        else if (/Converting circular structure to JSON|Do not know how to serialize|Invalid string length/i.test(rawMessage)) {
            settleSessionError(session, 'QUERY_SERIALIZE_ERROR', rawMessage);
        } else {
            settleSessionError(session, 'QUERY_EXEC_ERROR', rawMessage);
        }
    }
}

function main() {
    process.on('disconnect', () => process.exit(0));
    process.on('unhandledRejection', (reason) => {
        const message = reason && reason.message ? reason.message : String(reason);
        if (activeSession && !activeSession.settled) {
            settleSessionError(activeSession, 'QUERY_UNHANDLED_REJECTION', 'Unhandled promise rejection in query: ' + message, { fatal: true });
        } else {
            // An orphan rejection while idle taints this worker; exit cleanly so the pool retires it.
            process.exit(0);
        }
    });
    process.on('uncaughtException', (error) => {
        if (activeSession && !activeSession.settled) {
            settleSessionError(activeSession, 'QUERY_UNCAUGHT_EXCEPTION', formatError(error), { fatal: true });
        } else {
            process.exit(1);
        }
    });
    process.on('message', (message) => {
        Promise.resolve(handleMessage(message)).catch((error) => {
            if (activeSession && !activeSession.settled) {
                settleSessionError(activeSession, 'QUERY_WORKER_ERROR', formatError(error), { fatal: true });
            }
        });
    });
}

if (require.main === module) main();

module.exports = {
    softTruncateJson,
    truncateUtf8,
    formatError,
    DEFAULT_MAX_OUTPUT_BYTES,
    DEFAULT_MAX_PRIMITIVE_STEPS,
    ERROR_BYTES,
    TRUNCATION_HINT,
};
