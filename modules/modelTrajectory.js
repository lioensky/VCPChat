/**
 * modules/modelTrajectory.js
 * 模型调用轨迹的记录器：每一次发给模型的请求（含完整 messages）连同它的流式 / 非流式响应，
 * 整理成一条记录，按话题落盘成 JSONL，供侧栏「调用轨迹」标签查看。
 *
 * 记录结构与取舍参照 ZCode 的 model-io 轨迹
 * （https://github.com/zai-org/ZCode ，Apache-2.0，packages/services/src/zcode-agent/modelTrajectory.ts）：
 * 一条记录 = 一次模型调用，请求侧是规范化后的消息分段，响应侧是 文本 / 思考过程 / 工具调用 / 结束原因 / token 用量，
 * 读取时只取尾部最近的若干条并标明是否被截断。
 * 存储同样照原实现：同一话题里后一次调用只存相对上一条记录新增的消息（messagesKind: 'delta' + messageOffset），
 * 读出时按文件顺序拼回完整上下文；每隔若干条写一次完整基线，尾部读取丢掉开头时最多只有几条拼不全（标 omittedMessages）。
 * 读取从文件尾部异步读固定上限，读过的话题在内存里缓存（消息对象在相邻记录间共享），之后只追加不重读。
 * VCPChat 与原实现不同的地方：
 * - 请求来自渲染进程的 IPC（主聊天）或群聊主进程模块，没有统一的 agent 层，所以由调用方 begin() / chunk() / finish()；
 * - 工具调用写在回答原文里（TOOL_REQUEST 块），不是 OpenAI tool_calls，原文原样记下，由界面解析；
 * - 服务端不一定回报 token 用量，缺失时按字符数粗估并标记 estimated；请求体不加 stream_options：
 *   VCP 服务端把请求原样转给各家后端，不认这个字段的后端会直接 400，主聊天跟着发不出去；
 * - API Key 永远不进记录：begin() 根本不接收它，模型参数里疑似密钥的字段也会被剔除。
 * 记录器的任何方法都不会抛错、也不会阻塞聊天链路。
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_MAX_FIELD_CHARS = 200000;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TAIL_READ_BYTES = 32 * 1024 * 1024;
const BASELINE_EVERY = 25;
const MAX_CACHED_SESSIONS = 16;
const DEFAULT_PROGRESS_EMIT_INTERVAL_MS = 500;
const HOSTED_BATCH_START_MARKER = '<<<[VCP_TOOL_BATCH_START:';

const WRAPPER_TAG_PREFIXES = [
    '<<<[ROLE_DIVIDE_USER]>>>',
    '<<<[END_ROLE_DIVIDE_USER]>>>',
    HOSTED_BATCH_START_MARKER
];

function stripPendingWrapperSuffix(text) {
    const match = /(?:<<<\[[^\]\r\n]*(?:\]>{0,2})?|<<<|<<|<)$/.exec(text);
    if (!match) return text;
    const tail = match[0];
    return WRAPPER_TAG_PREFIXES.some(tag => tag.startsWith(tail)) ? text.slice(0, match.index) : text;
}

function hasUnwrappedModelProse(segmentText, allowPendingPrefix = true) {
    if (typeof segmentText !== 'string' || segmentText.length === 0) return false;
    let text = segmentText;
    if (text.includes('<<<[')) {
        text = text
            .replace(/<<<\[VCP_TOOL_BATCH_START:([^\]\r\n]+)\]>>>[\s\S]*?<<<\[VCP_TOOL_BATCH_END:\1\]>>>/g, '')
            .replace(/<<<\[VCP_TOOL_BATCH_START:[^\r\n]*[\s\S]*$/g, '')
            .replace(/<<<\[(?:ROLE_DIVIDE_USER|END_ROLE_DIVIDE_USER)\]>>>/g, '');
    }
    if (allowPendingPrefix && text.includes('<')) {
        text = stripPendingWrapperSuffix(text);
    }
    return text.trim().length > 0;
}

function normalizeSparseTimestamps(arr, length) {
    const out = [];
    for (let i = 0; i < length; i++) {
        const val = arr[i];
        out.push(typeof val === 'number' && Number.isFinite(val) ? val : null);
    }
    return out;
}

const SECRET_KEY = /(api[-_]?key|secret|authorization|password|bearer)/i;

function opensFence(line) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    let indent = 0;
    while (indent < trimmed.length && (trimmed[indent] === ' ' || trimmed[indent] === '\t')) indent += 1;
    if (indent > 3 || indent >= trimmed.length) return null;
    const marker = trimmed[indent];
    if (marker !== '`' && marker !== '~') return null;
    let len = 0;
    while (indent + len < trimmed.length && trimmed[indent + len] === marker) len += 1;
    if (len < 3) return null;
    // 同行后续再含反引号属于单行行内代码（如 ```foo```），不开启多行代码围栏。
    if (marker === '`' && trimmed.indexOf('`', indent + len) !== -1) return null;
    return { marker, len };
}

function closesFence(line, fence) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    let indent = 0;
    while (indent < trimmed.length && (trimmed[indent] === ' ' || trimmed[indent] === '\t')) indent += 1;
    if (indent > 3 || indent >= trimmed.length) return false;
    let len = 0;
    while (indent + len < trimmed.length && trimmed[indent + len] === fence.marker) len += 1;
    if (len < fence.len) return false;
    for (let i = indent + len; i < trimmed.length; i += 1) {
        if (trimmed[i] !== ' ' && trimmed[i] !== '\t') return false;
    }
    return true;
}

function scanLineStartHostedBatches(text) {
    if (!text || !text.includes(HOSTED_BATCH_START_MARKER)) {
        return { count: 0, hasOpen: false, roundIntervals: [[0, text ? text.length : 0]], lastBatchEnd: 0 };
    }
    let count = 0;
    let hasOpen = false;
    let fence = null;
    let cursor = 0;
    let roundStart = 0;
    const roundIntervals = [];
    while (cursor <= text.length) {
        const nl = text.indexOf('\n', cursor);
        const lineEnd = nl === -1 ? text.length : nl;
        const line = text.slice(cursor, lineEnd);
        if (fence) {
            if (closesFence(line, fence)) fence = null;
        } else {
            const opened = opensFence(line);
            if (opened) {
                fence = opened;
            } else if (line.startsWith(HOSTED_BATCH_START_MARKER)) {
                const match = /^<<<\[VCP_TOOL_BATCH_START:([^\]\r\n]+)\]>>>/.exec(line);
                if (match) {
                    roundIntervals.push([roundStart, cursor]);
                    count += 1;
                    const endToken = `<<<[VCP_TOOL_BATCH_END:${match[1]}]>>>`;
                    const endIdx = text.indexOf(endToken, cursor + match[0].length);
                    if (endIdx === -1) {
                        hasOpen = true;
                        break;
                    }
                    cursor = endIdx + endToken.length;
                    roundStart = cursor;
                    continue;
                }
                if (nl === -1) {
                    // 跨 chunk 劈开长批次头时（尚未收到 ]>>>），视作开放批次待后续重扫；已换行的畸形头则跳过。
                    roundIntervals.push([roundStart, cursor]);
                    hasOpen = true;
                    break;
                }
            }
        }
        if (nl === -1) break;
        cursor = nl + 1;
    }
    if (!hasOpen) {
        roundIntervals.push([roundStart, text.length]);
    }
    return { count, hasOpen, roundIntervals, lastBatchEnd: roundStart };
}

function truncateText(value, max) {
    const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    if (text.length <= max) return text;
    return `${text.slice(0, max)}\n…[已截断 ${text.length - max} 个字符]`;
}

function safeStringify(value, max) {
    try {
        return truncateText(JSON.stringify(value), max);
    } catch (_error) {
        return truncateText(String(value), max);
    }
}

/** 数据 URL 只留类型和大小，不把图片的 base64 写进轨迹。 */
function describeImage(url) {
    const text = typeof url === 'string' ? url : url?.url;
    const match = /^data:([^;,]+)[;,]/i.exec(String(text || ''));
    if (match) return { kind: 'image', mediaType: match[1], bytes: Math.round(String(text).length * 0.75) };
    return { kind: 'image', url: truncateText(text, 500) };
}

/** 一条 OpenAI 风格的消息 → { role, name?, parts: [...] }，和轨迹消息的通用形状一致。 */
function normalizeMessage(message, maxChars) {
    const role = typeof message?.role === 'string' ? message.role : 'user';
    const parts = [];
    const content = message?.content;
    if (typeof content === 'string') {
        if (content) parts.push({ kind: 'text', text: truncateText(content, maxChars) });
    } else if (Array.isArray(content)) {
        for (const part of content) {
            if (typeof part === 'string') parts.push({ kind: 'text', text: truncateText(part, maxChars) });
            else if (part?.type === 'text' || typeof part?.text === 'string') parts.push({ kind: 'text', text: truncateText(part.text, maxChars) });
            else if (part?.type === 'image_url' || part?.image_url) parts.push(describeImage(part.image_url));
            else parts.push({ kind: 'other', raw: safeStringify(part, 2000) });
        }
    } else if (content && typeof content === 'object') {
        parts.push({ kind: 'text', text: truncateText(typeof content.text === 'string' ? content.text : safeStringify(content, maxChars), maxChars) });
    }
    for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
        parts.push({
            kind: 'tool-call',
            toolCallId: call?.id || undefined,
            toolName: call?.function?.name || call?.name || '',
            input: truncateText(call?.function?.arguments ?? call?.arguments ?? '', maxChars)
        });
    }
    if (role === 'tool') {
        const output = parts.filter(part => part.kind === 'text').map(part => part.text).join('\n');
        return { role, parts: [{ kind: 'tool-result', toolCallId: message?.tool_call_id || undefined, toolName: message?.name || undefined, output }] };
    }
    return { role, ...(typeof message?.name === 'string' && message.name ? { name: message.name } : {}), parts };
}

function sanitizeParams(params) {
    const result = {};
    for (const [key, value] of Object.entries(params && typeof params === 'object' ? params : {})) {
        if (SECRET_KEY.test(key) || key === 'messages' || key === 'requestId' || key === 'vcpchatExtensions') continue;
        if (value === undefined || typeof value === 'function') continue;
        result[key] = typeof value === 'string' ? truncateText(value, 500) : value;
    }
    return result;
}

/** 服务端没回报 token 用量时的粗估：中日韩字符按 1 个、其余约 4 个字符 1 个。 */
function estimateTokens(text) {
    const source = String(text || '');
    let cjk = 0;
    for (const char of source) if (/[⺀-鿿豈-﫿＀-￯]/u.test(char)) cjk += 1;
    return Math.ceil(cjk + (source.length - cjk) / 4);
}

function messageText(message) {
    return (message.parts || []).map(part => (part.kind === 'text' ? part.text : part.kind === 'tool-result' ? part.output : part.kind === 'tool-call' ? `${part.toolName}${part.input}` : '')).join('\n');
}

const finiteOrUndefined = value => (value === undefined || value === null || !Number.isFinite(Number(value)) ? undefined : Number(value));

/** OpenAI / Anthropic / DeepSeek 几种用量写法 → { inputTokens, outputTokens, totalTokens, cachedInputTokens?, reasoningTokens? }。 */
function normalizeUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const input = finiteOrUndefined(raw.prompt_tokens ?? raw.input_tokens);
    const output = finiteOrUndefined(raw.completion_tokens ?? raw.output_tokens);
    const total = finiteOrUndefined(raw.total_tokens);
    if ([input, output, total].every(value => value === undefined)) return null;
    const cached = finiteOrUndefined(raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens
        ?? raw.cache_read_input_tokens ?? raw.prompt_cache_hit_tokens);
    const reasoning = finiteOrUndefined(raw.completion_tokens_details?.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens);
    return {
        inputTokens: input,
        outputTokens: output,
        totalTokens: total ?? (input ?? 0) + (output ?? 0),
        ...(cached ? { cachedInputTokens: cached } : {}),
        ...(reasoning ? { reasoningTokens: reasoning } : {})
    };
}

const sumOptionalCount = (a, b) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
const sumPositiveCount = (a, b) => {
    const total = (a || 0) + (b || 0);
    return total > 0 ? total : undefined;
};

function addUsage(a, b) {
    if (!a) return b ? { ...b } : null;
    if (!b) return { ...a };
    const inputTokens = sumOptionalCount(a.inputTokens, b.inputTokens);
    const outputTokens = sumOptionalCount(a.outputTokens, b.outputTokens);
    const totalTokens = (a.totalTokens ?? (a.inputTokens ?? 0) + (a.outputTokens ?? 0))
        + (b.totalTokens ?? (b.inputTokens ?? 0) + (b.outputTokens ?? 0));
    const cachedInputTokens = sumPositiveCount(a.cachedInputTokens, b.cachedInputTokens);
    const reasoningTokens = sumPositiveCount(a.reasoningTokens, b.reasoningTokens);
    return {
        inputTokens,
        outputTokens,
        totalTokens,
        ...(cachedInputTokens ? { cachedInputTokens } : {}),
        ...(reasoningTokens ? { reasoningTokens } : {})
    };
}

function mergeRoundUsage(prev, next) {
    if (!prev) return next;
    // 部分适配器首帧给 input+cached，尾帧省略 prompt_tokens 或传 0 占位：保留首帧 input 与缓存并校准 totalTokens
    const nextInputOmitted = (next.inputTokens === undefined || next.inputTokens === 0) && prev.inputTokens > 0;
    const inputTokens = nextInputOmitted ? prev.inputTokens : (next.inputTokens ?? prev.inputTokens);
    const outputTokens = next.outputTokens ?? prev.outputTokens;
    const cachedInputTokens = next.cachedInputTokens ?? prev.cachedInputTokens;
    const reasoningTokens = next.reasoningTokens ?? prev.reasoningTokens;
    const recomputedTotal = (inputTokens ?? 0) + (outputTokens ?? 0);
    const totalTokens = nextInputOmitted
        ? Math.max(next.totalTokens ?? 0, recomputedTotal)
        : (next.totalTokens ?? recomputedTotal);
    return {
        inputTokens,
        outputTokens,
        totalTokens,
        ...(cachedInputTokens ? { cachedInputTokens } : {}),
        ...(reasoningTokens ? { reasoningTokens } : {})
    };
}

const nonNegativeInteger = value => (Number.isInteger(value) && value >= 0 ? value : undefined);

/** 消息的比较键；同一个对象只序列化一次。 */
const messageKeys = new WeakMap();
function messageKey(message) {
    if (!message || typeof message !== 'object') return String(message);
    let key = messageKeys.get(message);
    if (key === undefined) {
        key = JSON.stringify(message);
        messageKeys.set(message, key);
    }
    return key;
}

/** 两段上下文的公共前缀长度。 */
function commonPrefixLength(previous, next) {
    const limit = Math.min(previous.length, next.length);
    let offset = 0;
    while (offset < limit && (previous[offset] === next[offset] || messageKey(previous[offset]) === messageKey(next[offset]))) offset += 1;
    return offset;
}

/** 落盘形状：有公共前缀且不强制基线时只存新增部分。 */
function encodeRecord(record, previousMessages, baseline) {
    const messages = record.request?.messages || [];
    if (baseline || !previousMessages) return record;
    const offset = commonPrefixLength(previousMessages, messages);
    if (offset === 0) return record;
    return { ...record, request: { ...record.request, messagesKind: 'delta', messageOffset: offset, messages: messages.slice(offset) } };
}

/**
 * 按文件顺序把增量记录拼回完整上下文；拼出的消息数组和上一条共享消息对象。
 * 增量的基线不在读到的范围里（尾部读取丢了开头）时保留已有部分，标 omittedMessages，直到下一条基线。
 */
function expandRecords(rawRecords) {
    const expanded = [];
    let previous = null;
    for (const raw of rawRecords) {
        if (!raw || typeof raw !== 'object') continue;
        const { messagesKind, messageOffset, ...request } = raw.request && typeof raw.request === 'object' ? raw.request : {};
        let messages = Array.isArray(request.messages) ? request.messages : [];
        if (messagesKind === 'delta') {
            const offset = nonNegativeInteger(messageOffset);
            if (previous && offset !== undefined && offset <= previous.length) messages = [...previous.slice(0, offset), ...messages];
            else request.omittedMessages = offset || 0;
        }
        expanded.push({ ...raw, request: { ...request, messages } });
        previous = request.omittedMessages ? null : messages;
    }
    return expanded;
}

/** 从文件尾部异步读最多 maxBytes；从行中间开始时丢掉不完整的第一行。 */
async function readFileTail(file, maxBytes) {
    let handle;
    try {
        handle = await fs.promises.open(file, 'r');
    } catch (error) {
        if (error?.code === 'ENOENT') return { text: '', size: 0, truncated: false };
        throw error;
    }
    try {
        const { size } = await handle.stat();
        const start = Math.max(0, size - maxBytes);
        const length = size - start;
        const buffer = Buffer.allocUnsafe(length);
        let bytesRead = 0;
        while (bytesRead < length) {
            const result = await handle.read(buffer, bytesRead, length - bytesRead, start + bytesRead);
            if (result.bytesRead === 0) break;
            bytesRead += result.bytesRead;
        }
        let text = buffer.subarray(0, bytesRead).toString('utf8');
        if (start > 0) {
            const firstNewline = text.indexOf('\n');
            text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
        }
        return { text, size, truncated: start > 0 };
    } finally {
        await handle.close();
    }
}

function parseLines(text) {
    const records = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch (_error) { /* 半行 / 坏行跳过 */ }
    }
    return records;
}

const MAX_FILE_KEY_CHARS = 120;
const MAX_KEY_SEGMENT_CHARS = 56;
const cleanKeyPart = value => String(value).replace(/[^\w.\-一-鿿]+/gu, '_');
// 过长的一段保留开头便于辨认，再接原值的摘要保证唯一
const compactKeyPart = value => {
    const clean = cleanKeyPart(value);
    if (clean.length <= MAX_KEY_SEGMENT_CHARS) return clean;
    return `${clean.slice(0, 40)}~${crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 12)}`;
};

/**
 * 会话键 → 文件名。短键与以前完全一样；超长的键（助手名很长时）以前被直接截断，
 * 同一助手的所有话题会落进同一个文件，删一个话题就清掉全部；现在按「所有者__话题」两段分别压缩。
 */
function sanitizeFileKey(sessionKey) {
    const raw = String(sessionKey || 'unscoped');
    const key = cleanKeyPart(raw);
    if (key.length <= MAX_FILE_KEY_CHARS) return key || 'unscoped';
    const split = raw.lastIndexOf('__');
    if (split <= 0) return compactKeyPart(raw);
    return `${compactKeyPart(raw.slice(0, split))}__${compactKeyPart(raw.slice(split + 2))}`;
}

/** 某个助手或群组所有话题的轨迹文件名前缀（两种文件名形式都覆盖）。 */
function ownerFilePrefixes(owner) {
    return [...new Set([`${cleanKeyPart(owner)}__`, `${compactKeyPart(owner)}__`])];
}

function createModelTrajectoryRecorder({
    rootDir,
    now = () => Date.now(),
    maxRecords = DEFAULT_MAX_RECORDS,
    maxFieldChars = DEFAULT_MAX_FIELD_CHARS,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxReadBytes = MAX_TAIL_READ_BYTES,
    baselineEvery = BASELINE_EVERY,
    progressIntervalMs = DEFAULT_PROGRESS_EMIT_INTERVAL_MS,
} = {}) {
    /** @type {Map<string, Map<string, object>>} sessionKey → 进行中的调用 */
    const pending = new Map();
    const listeners = new Set();
    const writeChains = new Map();
    /**
     * 文件 → 读写状态（最近用过的若干个话题）：
     * records 是读出并拼好的最近记录（未读过时为 null），lastMessages 是最后一条的完整上下文，
     * sinceBaseline 是最后一条基线之后的增量条数，size / count 是文件当前的字节数和记录数（未知时为 null），
     * trimAt 是下一次压缩的字节阈值。被挤出缓存只意味着下次要重读、下一条写基线。
     */
    const sessions = new Map();
    let counter = 0;

    const fileOf = sessionKey => path.join(rootDir, `${sanitizeFileKey(sessionKey)}.jsonl`);

    function emit(event) {
        for (const listener of [...listeners]) {
            try { listener(event); } catch (_error) { /* 订阅方出错不影响记录 */ }
        }
    }

    function enqueueWrite(sessionKey, task) {
        const file = fileOf(sessionKey);
        const chain = (writeChains.get(file) || Promise.resolve()).then(task).catch(() => {});
        writeChains.set(file, chain);
        return chain;
    }

    function stateOf(file) {
        let state = sessions.get(file);
        if (state) {
            sessions.delete(file);
        } else {
            state = { records: null, truncated: false, lastMessages: null, sinceBaseline: 0, size: null, count: null, trimAt: maxFileBytes };
        }
        sessions.set(file, state);
        while (sessions.size > MAX_CACHED_SESSIONS) sessions.delete(sessions.keys().next().value);
        return state;
    }

    /** 写链上的任务出错时丢掉这个文件的状态，下次重读、写基线，避免内存和文件对不上。 */
    function guarded(file, task) {
        return async () => {
            try {
                await task();
            } catch (error) {
                sessions.delete(file);
                throw error;
            }
        };
    }

    /** 读文件尾部、拼回完整上下文，填进状态（只在写链上调用）。 */
    async function loadState(file, state) {
        if (state.records) return;
        const tail = await readFileTail(file, maxReadBytes);
        const raw = parseLines(tail.text);
        const records = expandRecords(raw);
        let sinceBaseline = 0;
        for (let i = raw.length - 1; i >= 0 && raw[i]?.request?.messagesKind === 'delta'; i -= 1) sinceBaseline += 1;
        const last = records.at(-1);
        state.records = records.slice(-maxRecords);
        state.truncated = tail.truncated || records.length > maxRecords;
        state.count = records.length;
        state.size = tail.size;
        state.lastMessages = last && !last.request.omittedMessages ? last.request.messages : null;
        state.sinceBaseline = state.lastMessages ? sinceBaseline : 0;
    }

    /**
     * 压缩：只留最近 maxRecords 条里、增量编码后不超过一半上限的那些，第一条重写成基线，先写临时文件再替换。
     * 下一次压缩至少要等文件再长半个上限，单条记录本身就很大时也不会每次追加都重写。
     */
    async function compact(file, state) {
        const tail = await readFileTail(file, maxReadBytes);
        const records = expandRecords(parseLines(tail.text)).slice(-maxRecords);
        const encode = (list) => {
            let previous = null;
            return list.map((record, index) => {
                const line = `${JSON.stringify(encodeRecord(record, previous, index % baselineEvery === 0))}\n`;
                previous = record.request.omittedMessages ? null : record.request.messages;
                return line;
            });
        };
        const target = Math.floor(maxFileBytes / 2);
        let lines = encode(records);
        let start = records.length;
        let bytes = 0;
        while (start > 0) {
            const next = bytes + Buffer.byteLength(lines[start - 1]);
            if (next > target && start < records.length) break;
            bytes = next;
            start -= 1;
        }
        const kept = records.slice(start);
        if (start > 0) lines = encode(kept);
        const text = lines.join('');
        const temp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(temp, text, 'utf8');
        await fs.promises.rename(temp, file);
        const size = Buffer.byteLength(text);
        const last = kept.at(-1);
        state.records = kept;
        state.truncated = false;
        state.count = kept.length;
        state.size = size;
        state.lastMessages = last && !last.request.omittedMessages ? last.request.messages : null;
        state.sinceBaseline = state.lastMessages ? (kept.length - 1) % baselineEvery : 0;
        state.trimAt = Math.max(maxFileBytes, size + Math.floor(maxFileBytes / 2));
    }

    const needsCompaction = state => state.size > state.trimAt || (state.count !== null && state.count > maxRecords * 2);

    async function persist(sessionKey, record) {
        const file = fileOf(sessionKey);
        await enqueueWrite(sessionKey, guarded(file, async () => {
            const state = stateOf(file);
            await fs.promises.mkdir(rootDir, { recursive: true });
            if (state.size === null) {
                try { state.size = (await fs.promises.stat(file)).size; } catch (_error) { state.size = 0; }
            }
            const messages = record.request.messages;
            const baseline = !state.lastMessages || state.sinceBaseline >= baselineEvery - 1;
            const line = `${JSON.stringify(encodeRecord(record, state.lastMessages, baseline))}\n`;
            await fs.promises.appendFile(file, line, 'utf8');
            // 内存里也和上一条共享相同的消息对象，缓存的最近记录不会各自持有一份完整上下文
            const offset = state.lastMessages ? commonPrefixLength(state.lastMessages, messages) : 0;
            const shared = offset > 0 ? [...state.lastMessages.slice(0, offset), ...messages.slice(offset)] : messages;
            state.lastMessages = shared;
            state.sinceBaseline = baseline ? 0 : state.sinceBaseline + 1;
            state.size += Buffer.byteLength(line);
            if (state.count !== null) state.count += 1;
            if (state.records) {
                state.records.push({ ...record, request: { ...record.request, messages: shared } });
                if (state.records.length > maxRecords) {
                    state.records.splice(0, state.records.length - maxRecords);
                    state.truncated = true;
                }
            }
            if (needsCompaction(state)) await compact(file, state);
        }));
    }

    function snapshotOf(call, status) {
        return {
            id: call.id,
            requestId: call.requestId,
            sessionKey: call.sessionKey,
            startedAt: call.startedAt,
            ...(call.endedAt ? { endedAt: call.endedAt, durationMs: call.endedAt - call.startedAt } : {}),
            status,
            source: call.source,
            model: { modelId: call.modelId, params: call.params },
            request: { messages: call.messages },
            response: call.buildResponse(),
            ...(call.error ? { error: call.error } : {})
        };
    }

    function begin({ sessionKey, requestId = null, source = {}, model = '', params = {}, messages = [] } = {}) {
        const noop = { id: null, chunk() {}, finish() {} };
        try {
            const normalized = (Array.isArray(messages) ? messages : []).map(message => normalizeMessage(message, maxFieldChars));
            counter += 1;
            const startedAt = now();
            const call = {
                id: `call_${startedAt.toString(36)}_${counter}`,
                requestId: requestId ? String(requestId) : null,
                sessionKey: sessionKey || 'unscoped',
                startedAt,
                endedAt: 0,
                source: { kind: 'main', ...source },
                modelId: String(model || params?.model || ''),
                params: sanitizeParams(params),
                messages: normalized,
                text: '',
                reasoning: '',
                reasoningBatchBreaks: [],
                roundStarts: [startedAt],
                batchReceived: [],
                reasoningStarts: [],
                proseStarts: [],
                completedToolCalls: [],
                activeToolCalls: new Map(),
                finishReason: null,
                committedUsage: null,
                committedRounds: 0,
                lastCommittedUsage: null,
                roundUsage: null,
                roundUsageKey: null,
                usageEpoch: 0,
                lastBoundUsageEpoch: 0,
                hostedBatchCount: 0,
                inHostedBatch: false,
                roundProseStartOffset: 0,
                batchUsages: [],
                roundClosed: false,
                responseModel: null,
                error: null,
                done: false,
                lastProgressEmitAt: Date.now(),
                progressDirty: false,
                progressTimer: null
            };
            const orderedActiveToolCalls = () => [...call.activeToolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
            const sealActiveToolCalls = () => {
                if (call.activeToolCalls.size === 0) return;
                call.completedToolCalls.push(...orderedActiveToolCalls());
                call.activeToolCalls.clear();
            };
            const commitRoundUsage = () => {
                if (!call.roundUsage) return;
                call.committedUsage = addUsage(call.committedUsage, call.roundUsage);
                call.committedRounds += 1;
                call.lastCommittedUsage = { ...call.roundUsage };
                call.roundUsage = null;
                call.roundUsageKey = null;
            };
            const syncBatchUsages = (nextBatchCount) => {
                while (call.batchUsages.length < nextBatchCount) {
                    const idx = call.batchUsages.length;
                    if (idx === nextBatchCount - 1 && call.usageEpoch > call.lastBoundUsageEpoch) {
                        const snap = call.roundUsage || call.lastCommittedUsage;
                        call.batchUsages.push(snap ? { ...snap } : null);
                        call.lastBoundUsageEpoch = call.usageEpoch;
                    } else {
                        call.batchUsages.push(null);
                    }
                }
            };
            const syncReasoningBreaks = (nextBatchCount) => {
                while (call.reasoningBatchBreaks.length < nextBatchCount) {
                    call.reasoningBatchBreaks.push(call.reasoning.length);
                }
            };
            const syncBatchTimings = (nextBatchCount, ts) => {
                while (call.batchReceived.length < nextBatchCount) {
                    call.batchReceived.push(ts);
                }
                while (call.roundStarts.length <= nextBatchCount) {
                    call.roundStarts.push(ts);
                }
            };
            const currentUsage = () => {
                const rounds = call.committedRounds + (call.roundUsage ? 1 : 0);
                if (rounds === 0) return null;
                const total = call.committedUsage
                    ? addUsage(call.committedUsage, call.roundUsage)
                    : { ...call.roundUsage };
                if (rounds <= 1) return total;
                const lastRound = call.roundUsage ? { ...call.roundUsage } : { ...call.lastCommittedUsage };
                return { ...total, rounds, lastRound };
            };
            const clearProgressTimer = () => {
                if (!call.progressTimer) return;
                clearTimeout(call.progressTimer);
                call.progressTimer = null;
            };
            call.clearProgressTimer = clearProgressTimer;
            const emitProgressNow = () => {
                if (call.done || call.discarded || !call.progressDirty) return;
                clearProgressTimer();
                call.progressDirty = false;
                call.lastProgressEmitAt = Date.now();
                emit({ sessionKey: call.sessionKey, id: call.id, status: 'running' });
            };
            const scheduleProgressEmit = () => {
                if (call.done || call.discarded) return;
                call.progressDirty = true;
                if (progressIntervalMs <= 0) {
                    emitProgressNow();
                    return;
                }
                const elapsed = Date.now() - call.lastProgressEmitAt;
                if (elapsed >= progressIntervalMs) {
                    emitProgressNow();
                } else if (!call.progressTimer) {
                    call.progressTimer = setTimeout(() => {
                        call.progressTimer = null;
                        emitProgressNow();
                    }, Math.max(1, progressIntervalMs - elapsed));
                    call.progressTimer.unref?.();
                }
            };
            call.buildResponse = () => {
                const entries = [...call.completedToolCalls, ...orderedActiveToolCalls()];
                const toolCalls = entries.map(entry => ({
                    kind: 'tool-call',
                    toolCallId: entry.id || undefined,
                    toolName: entry.name,
                    input: truncateText(entry.args, maxFieldChars)
                }));
                const batchIndices = entries.map(entry => entry.batchIndex);
                const hasBatchInterleave = entries.length > 0
                    && (batchIndices.some(idx => idx > 0) || call.hostedBatchCount > 0);
                const hasHostedRounds = hasBatchInterleave || call.hostedBatchCount > 0;
                const hasBatchUsages = hasHostedRounds && call.batchUsages.some(Boolean);
                const hasReasoningBreaks = hasHostedRounds && call.reasoning.length > 0 && call.reasoningBatchBreaks.length > 0;
                const roundTotal = Math.max(call.roundStarts.length, call.hostedBatchCount + 1);
                const hasReasoningStarts = call.reasoningStarts.some(v => typeof v === 'number');
                const hasProseStarts = call.proseStarts.some(v => typeof v === 'number');
                const hasTimings = hasHostedRounds || entries.length > 0 || hasReasoningStarts || hasProseStarts;
                const timings = hasTimings ? {
                    roundStarts: [...call.roundStarts],
                    ...(call.batchReceived.length > 0 ? { batchReceived: [...call.batchReceived] } : {}),
                    ...(hasReasoningStarts ? { reasoningStarts: normalizeSparseTimestamps(call.reasoningStarts, roundTotal) } : {}),
                    ...(hasProseStarts ? { proseStarts: normalizeSparseTimestamps(call.proseStarts, roundTotal) } : {}),
                    ...(entries.length > 0 ? { toolCallStarts: entries.map(entry => (typeof entry.startedAt === 'number' ? entry.startedAt : call.startedAt)) } : {})
                } : undefined;
                const usage = currentUsage();
                const latestRoundUsage = call.roundUsage || call.lastCommittedUsage;
                const trailingRoundUsage = hasHostedRounds
                    ? (latestRoundUsage && call.usageEpoch > call.lastBoundUsageEpoch ? { ...latestRoundUsage } : null)
                    : undefined;
                if (!call.text && !call.reasoning && toolCalls.length === 0 && !call.finishReason && !usage) return null;
                return {
                    text: truncateText(call.text, maxFieldChars),
                    reasoningText: truncateText(call.reasoning, maxFieldChars),
                    toolCalls,
                    ...(hasBatchInterleave ? { toolCallBatchIndices: batchIndices } : {}),
                    ...(hasBatchUsages ? { batchUsages: call.batchUsages.map(bu => (bu ? { ...bu } : null)) } : {}),
                    ...(hasReasoningBreaks ? { reasoningBatchBreaks: [...call.reasoningBatchBreaks] } : {}),
                    ...(timings ? { timings } : {}),
                    ...(hasHostedRounds ? { trailingRoundUsage } : {}),
                    finishReason: call.finishReason || undefined,
                    usage: usage || undefined,
                    modelId: call.responseModel || undefined
                };
            };
            if (!pending.has(call.sessionKey)) pending.set(call.sessionKey, new Map());
            pending.get(call.sessionKey).set(call.id, call);
            emit({ sessionKey: call.sessionKey, id: call.id, status: 'running' });

            const addToolDelta = (delta, fallbackIndex, stampFn = now) => {
                const index = Number.isInteger(delta?.index) ? delta.index : fallbackIndex;
                let entry = call.activeToolCalls.get(index);
                const fn = delta?.function || {};
                const nextId = typeof delta?.id === 'string' ? delta.id : '';
                const nextName = typeof fn.name === 'string' ? fn.name : '';
                const nextArgs = typeof fn.arguments === 'string' ? fn.arguments : '';
                const sameId = Boolean(nextId && entry?.id && nextId === entry.id);
                const idChanged = Boolean(nextId && entry?.id && nextId !== entry.id);
                // 工具循环每轮常复用 index=0：同位出现新 id，或非同 id 已有参数后再收到新函数名，即切分到下一轮
                if (entry && (idChanged || (!sameId && entry.args && nextName))) {
                    sealActiveToolCalls();
                    commitRoundUsage();
                    call.roundClosed = false;
                    entry = null;
                }
                if (!entry) entry = { id: '', name: '', args: '', batchIndex: call.hostedBatchCount, startedAt: stampFn() };
                if (nextId) entry.id = nextId;
                if (nextName && (!sameId || entry.name !== nextName)) entry.name += nextName;
                if (nextArgs) entry.args += nextArgs;
                call.activeToolCalls.set(index, entry);
            };

            // 跨分片的标记只需检查一小段尾部；单独保留它，避免每片都对整条长正文取尾部
            let markerTail = '';
            const handle = {
                id: call.id,
                /** 一个已解析的 SSE 数据块（OpenAI chat.completion.chunk）。 */
                chunk(parsed) {
                    try {
                        if (call.done || call.discarded || !parsed || typeof parsed !== 'object' || parsed.error === 'json_parse_error') return;
                        let changed = false;
                        if (typeof parsed.model === 'string') call.responseModel = parsed.model;
                        const choice = parsed.choices?.[0];
                        const delta = choice?.delta ?? parsed.delta ?? null;
                        const reasoning = delta ? (delta.reasoning_content ?? delta.reasoning) : undefined;
                        const toolDeltas = delta && Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
                        const hasText = Boolean(delta && typeof delta.content === 'string' && delta.content.length > 0);
                        const hasReasoning = Boolean(delta && typeof reasoning === 'string' && reasoning.length > 0);
                        const hasGeneration = Boolean(hasText || hasReasoning || toolDeltas.length > 0);
                        // 与聊天核心的原生调用拼装一致：VCP 托管工具循环会剥离中间轮 finish_reason，
                        // 工具调用之后紧跟新的正文或思考分片即标志着上一轮已结束
                        if ((hasText || hasReasoning) && toolDeltas.length === 0 && call.activeToolCalls.size > 0) {
                            sealActiveToolCalls();
                            commitRoundUsage();
                            call.roundClosed = false;
                        }
                        if (hasGeneration && call.roundClosed) {
                            commitRoundUsage();
                            call.roundClosed = false;
                        }
                        let frameTs = 0;
                        const frameNow = () => (frameTs || (frameTs = now()));
                        let textUpdated = false;
                        const prevBatchCount = call.hostedBatchCount;
                        if (delta) {
                            if (typeof delta.content === 'string' && delta.content.length > 0) {
                                call.text += delta.content;
                                textUpdated = true;
                                changed = true;
                            }
                            const markerWindow = textUpdated ? markerTail + delta.content : '';
                            if (textUpdated) markerTail = markerWindow.slice(-HOSTED_BATCH_START_MARKER.length);
                            let rescannedBatches = false;
                            // 批次未闭合时，扫描结果只会在批次头或尾的 ]>>> 到达时改变
                            if (textUpdated && (call.inHostedBatch
                                ? markerWindow.slice(-delta.content.length - 3).includes(']>>>')
                                : markerWindow.includes(HOSTED_BATCH_START_MARKER))) {
                                rescannedBatches = true;
                                const batchScan = scanLineStartHostedBatches(call.text);
                                call.hostedBatchCount = batchScan.count;
                                call.inHostedBatch = batchScan.hasOpen;
                                call.roundProseStartOffset = batchScan.hasOpen ? -1 : batchScan.lastBatchEnd;
                                syncBatchUsages(call.hostedBatchCount);
                                if (call.hostedBatchCount > prevBatchCount) {
                                    sealActiveToolCalls();
                                    commitRoundUsage();
                                    call.roundClosed = false;
                                }
                                syncReasoningBreaks(call.hostedBatchCount);
                                if (call.batchReceived.length < call.hostedBatchCount) {
                                    syncBatchTimings(call.hostedBatchCount, frameNow());
                                }
                                for (let r = prevBatchCount; r < batchScan.roundIntervals.length; r++) {
                                    if (call.proseStarts[r] != null) continue;
                                    const [segStart, segEnd] = batchScan.roundIntervals[r];
                                    const isTrailingOpenEdge = !batchScan.hasOpen && r === batchScan.roundIntervals.length - 1;
                                    if (hasUnwrappedModelProse(call.text.slice(segStart, segEnd), isTrailingOpenEdge)) {
                                        call.proseStarts[r] = frameNow();
                                    }
                                }
                            }
                            if (textUpdated && !rescannedBatches && call.roundProseStartOffset >= 0 && call.proseStarts[call.hostedBatchCount] == null) {
                                if (hasUnwrappedModelProse(call.text.slice(call.roundProseStartOffset), true)) {
                                    call.proseStarts[call.hostedBatchCount] = frameNow();
                                }
                            }
                            if (typeof reasoning === 'string' && reasoning.length > 0) {
                                if (call.reasoningStarts[call.hostedBatchCount] == null) {
                                    call.reasoningStarts[call.hostedBatchCount] = frameNow();
                                }
                                call.reasoning += reasoning;
                                changed = true;
                            }
                            if (toolDeltas.length > 0) {
                                toolDeltas.forEach((toolCall, i) => addToolDelta(toolCall, i, frameNow));
                                changed = true;
                            }
                        }
                        if (choice?.finish_reason) {
                            if (call.finishReason !== choice.finish_reason) changed = true;
                            call.finishReason = choice.finish_reason;
                            call.roundClosed = true;
                            sealActiveToolCalls();
                        }
                        const usage = normalizeUsage(parsed.usage);
                        if (usage) {
                            const explicitRound = Number.isInteger(parsed.vcpRound) ? parsed.vcpRound : null;
                            if (call.roundUsage) {
                                const explicitRoundChanged = explicitRound !== null
                                    && call.roundUsageKey !== null
                                    && explicitRound !== call.roundUsageKey;
                                const inputChanged = call.roundUsage.inputTokens > 0
                                    && usage.inputTokens > 0
                                    && usage.inputTokens !== call.roundUsage.inputTokens;
                                const outputDecreased = typeof usage.outputTokens === 'number'
                                    && typeof call.roundUsage.outputTokens === 'number'
                                    && usage.outputTokens < call.roundUsage.outputTokens;
                                const inputDropped = (usage.inputTokens === undefined || usage.inputTokens === 0)
                                    && call.roundUsage.inputTokens > 0;
                                const totalDecreased = !inputDropped
                                    && typeof usage.totalTokens === 'number'
                                    && typeof call.roundUsage.totalTokens === 'number'
                                    && usage.totalTokens < call.roundUsage.totalTokens;
                                if (explicitRoundChanged || inputChanged || outputDecreased || totalDecreased) {
                                    sealActiveToolCalls();
                                    commitRoundUsage();
                                    call.roundClosed = false;
                                    call.roundUsage = usage;
                                    call.roundUsageKey = explicitRound;
                                    call.usageEpoch += 1;
                                } else {
                                    call.roundUsage = mergeRoundUsage(call.roundUsage, usage);
                                    if (explicitRound !== null) call.roundUsageKey = explicitRound;
                                }
                            } else {
                                call.roundUsage = usage;
                                call.roundUsageKey = explicitRound;
                                call.usageEpoch += 1;
                            }
                            changed = true;
                        }
                        if (changed) scheduleProgressEmit();
                    } catch (_error) { /* 记录失败不影响聊天 */ }
                },
                /** 结束一次调用；response 是非流式的完整响应体，error 为 {name, message, stack?}，aborted 表示被用户中止。 */
                finish({ response = null, error = null, aborted = false, timing = null } = {}) {
                    try {
                        if (call.done) return;
                        call.done = true;
                        clearProgressTimer();
                        call.progressDirty = false;
                        sealActiveToolCalls();
                        call.endedAt = now();
                        if (!response && call.roundProseStartOffset >= 0 && call.proseStarts[call.hostedBatchCount] == null) {
                            if (hasUnwrappedModelProse(call.text.slice(call.roundProseStartOffset), false)) {
                                call.proseStarts[call.hostedBatchCount] = call.endedAt;
                            }
                        }
                        if (response && typeof response === 'object') {
                            const choice = response.choices?.[0];
                            const message = choice?.message ?? {};
                            if (typeof response.model === 'string') call.responseModel = response.model;
                            if (typeof message.content === 'string') call.text = message.content;
                            else if (Array.isArray(message.content)) call.text = message.content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('');
                            const reasoning = message.reasoning_content ?? message.reasoning;
                            if (typeof reasoning === 'string') call.reasoning = reasoning;
                            (Array.isArray(message.tool_calls) ? message.tool_calls : []).forEach((toolCall, i) => addToolDelta(toolCall, i, () => call.endedAt));
                            sealActiveToolCalls();
                            if (choice?.finish_reason) call.finishReason = choice.finish_reason;
                            const usage = normalizeUsage(response.usage);
                            if (usage) {
                                call.committedUsage = null;
                                call.committedRounds = 0;
                                call.lastCommittedUsage = null;
                                call.roundUsage = usage;
                            }
                        }
                        if (error) {
                            call.error = {
                                name: String(error.name || 'Error'),
                                message: truncateText(error.message ?? error, 2000),
                                ...(error.stack ? { stack: truncateText(error.stack, 4000) } : {})
                            };
                        }
                        if (!currentUsage() && (call.text || call.reasoning || call.completedToolCalls.length > 0)) {
                            const inputTokens = call.messages.reduce((sum, message) => sum + estimateTokens(messageText(message)), 0);
                            const toolText = call.completedToolCalls.map(entry => `${entry.name}\n${entry.args}`).join('\n');
                            const outputTokens = estimateTokens(call.text + call.reasoning + toolText);
                            call.roundUsage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
                        }
                        const status = aborted ? 'aborted' : error ? 'error' : 'completed';
                        const record = snapshotOf(call, status);
                        // Rust 传输层统计，不与 response.timings 的工具批次时刻混用。
                        if (timing) record.timing = timing;
                        pending.get(call.sessionKey)?.delete(call.id);
                        if (pending.get(call.sessionKey)?.size === 0) pending.delete(call.sessionKey);
                        emit({ sessionKey: call.sessionKey, id: call.id, status });
                        if (!call.discarded) {
                            void persist(call.sessionKey, record);
                        }
                    } catch (_error) { /* 记录失败不影响聊天 */ }
                }
            };
            return handle;
        } catch (_error) {
            return noop;
        }
    }

    /** 某话题最近的调用（落盘的 + 进行中的），按开始时间从旧到新；truncated 表示还有更早的没返回。 */
    async function list(sessionKey, { limit = DEFAULT_MAX_RECORDS } = {}) {
        const cap = Math.max(1, Math.min(maxRecords, Math.floor(Number(limit)) || maxRecords));
        const file = fileOf(sessionKey);
        let snapshot = { records: [], truncated: false, count: 0 };
        await enqueueWrite(sessionKey, guarded(file, async () => {
            const state = stateOf(file);
            await loadState(file, state);
            // 旧版本每条都存整份上下文，文件可能早已超限，第一次读到时顺手压缩
            if (needsCompaction(state)) await compact(file, state);
            snapshot = { records: state.records.slice(), truncated: state.truncated, count: state.count };
        }));
        const running = [...(pending.get(sessionKey)?.values() || [])].map(call => snapshotOf(call, 'running'));
        const all = [...snapshot.records, ...running].sort((a, b) => a.startedAt - b.startedAt);
        const total = Math.max(snapshot.count, snapshot.records.length) + running.length;
        return { records: all.slice(-cap), truncated: snapshot.truncated || all.length > cap, total };
    }

    // 话题已被删掉：还在进行中的调用结束时不再落盘，否则会把刚删的轨迹文件又写出来
    function discardPending(sessionKey) {
        for (const call of pending.get(sessionKey)?.values() || []) {
            call.discarded = true;
            call.progressDirty = false;
            call.clearProgressTimer?.();
        }
        pending.delete(sessionKey);
    }

    async function clear(sessionKey) {
        discardPending(sessionKey);
        const file = fileOf(sessionKey);
        await enqueueWrite(sessionKey, async () => {
            sessions.delete(file);
            await fs.promises.rm(file, { force: true });
        });
        emit({ sessionKey, id: null, status: 'cleared' });
    }

    /** 删掉某个助手 / 群组全部话题的轨迹文件（助手或群组被删除时）。 */
    async function clearOwner(owner) {
        const prefixes = ownerFilePrefixes(owner);
        for (const sessionKey of [...pending.keys()]) {
            if (prefixes.some(prefix => path.basename(fileOf(sessionKey)).startsWith(prefix))) discardPending(sessionKey);
        }
        let names = [];
        try { names = await fs.promises.readdir(rootDir); } catch { return 0; }
        let removed = 0;
        for (const name of names) {
            if (!name.endsWith('.jsonl') || !prefixes.some(prefix => name.startsWith(prefix))) continue;
            const file = path.join(rootDir, name);
            sessions.delete(file);
            try { await fs.promises.rm(file, { force: true }); removed += 1; } catch {}
        }
        return removed;
    }

    function subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    return { begin, list, clear, clearOwner, subscribe, getDirectory: () => rootDir, fileOf };
}

/** 话题的轨迹键：群聊按 群组 + 话题，单聊按 Agent + 话题；上下文不全时归到 unscoped。 */
function sessionKeyFromContext(context) {
    const owner = context?.groupId || context?.agentId;
    const topic = context?.topicId;
    return owner && topic ? `${owner}__${topic}` : 'unscoped';
}

function sourceFromContext(context, kind) {
    const group = Boolean(context?.isGroupMessage || context?.groupId);
    return {
        kind: kind || (group ? 'group' : 'main'),
        ...(context?.agentId ? { agentId: String(context.agentId) } : {}),
        ...(context?.agentName ? { agentName: String(context.agentName) } : {}),
        ...(context?.groupId ? { groupId: String(context.groupId) } : {}),
        ...(context?.topicId ? { topicId: String(context.topicId) } : {})
    };
}

const NOOP_CALL = Object.freeze({ id: null, chunk() {}, finish() {} });
let sharedRecorder = null;

/** 主进程启动时配置一次；聊天链路上的各处用 beginTrajectoryCall()，没配置（如单元测试）时是空操作。 */
function configureSharedRecorder(options) {
    sharedRecorder = createModelTrajectoryRecorder(options);
    return sharedRecorder;
}

function getSharedRecorder() {
    return sharedRecorder;
}

/** 话题（含辅助对话子话题）删掉时一并删掉它的轨迹文件，否则每个删过的话题都在磁盘上留一份；没配置或键不完整时什么也不做。 */
function clearTrajectoryOf(context, { strict = false } = {}) {
    const sessionKey = sessionKeyFromContext(context);
    if (!sharedRecorder || sessionKey === 'unscoped') return Promise.resolve();
    const clearing = sharedRecorder.clear(sessionKey);
    return strict ? clearing : clearing.catch(() => {});
}

/** 助手或群组被删除时删掉它所有话题的轨迹文件；没配置或缺 id 时什么也不做。 */
function clearTrajectoriesOfOwner({ agentId, groupId } = {}) {
    const owner = groupId || agentId;
    if (!sharedRecorder || !owner) return Promise.resolve(0);
    return sharedRecorder.clearOwner(String(owner)).catch(() => 0);
}

function beginTrajectoryCall(args) {
    try {
        return sharedRecorder && args ? sharedRecorder.begin(args) : NOOP_CALL;
    } catch (_error) {
        return NOOP_CALL;
    }
}

module.exports = {
    createModelTrajectoryRecorder,
    configureSharedRecorder,
    getSharedRecorder,
    beginTrajectoryCall,
    clearTrajectoryOf,
    clearTrajectoriesOfOwner,
    sessionKeyFromContext,
    sourceFromContext,
    normalizeMessage,
    normalizeUsage,
    mergeRoundUsage,
    estimateTokens,
    sanitizeFileKey,
    ownerFilePrefixes,
    expandRecords
};
