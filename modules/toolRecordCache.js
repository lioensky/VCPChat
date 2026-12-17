'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { normalizeVcpServerUrl } = require('./utils/vcpServerRoutes');

const SUMMARY_BLOCK_RE = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/g;
const RECORD_ID_RE = /记录\s*ID\s*[:：]\s*(tcr-[^\s,，;；。）)]+)/gi;

const MAX_BATCH_IDS = 30;
const MAX_QUERY_LIMIT = 100;
const DEFAULT_MAX_TEXT_CHARS = 500_000;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_MEM_SESSIONS = 24;
const DEFAULT_MAX_MEM_BYTES = 24 * 1024 * 1024;

function estimateRecordMemBytes(record) {
    if (!record || typeof record !== 'object') return 0;
    try {
        return JSON.stringify(record).length * 2;
    } catch {
        return 1024;
    }
}

function estimateSessionMemBytes(map) {
    if (!(map instanceof Map)) return 0;
    let total = 0;
    for (const rec of map.values()) {
        total += estimateRecordMemBytes(rec);
    }
    return total;
}

function fallbackSanitizeKey(sessionKey) {
    return String(sessionKey || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function defaultOwnerPrefixes(owner) {
    return [`${fallbackSanitizeKey(owner)}__`];
}

function extractTcrIdsFromText(text) {
    if (typeof text !== 'string' || !text.includes('[本轮工具调用摘要:]')) return [];
    const seen = new Set();
    SUMMARY_BLOCK_RE.lastIndex = 0;
    let blockMatch;
    while ((blockMatch = SUMMARY_BLOCK_RE.exec(text)) !== null) {
        const blockBody = blockMatch[1];
        RECORD_ID_RE.lastIndex = 0;
        let idMatch;
        while ((idMatch = RECORD_ID_RE.exec(blockBody)) !== null) {
            const id = idMatch[1]?.trim();
            if (id) seen.add(id);
        }
    }
    return [...seen];
}

function sanitizeValueForCache(value, state, maxTextChars, depth = 0, keyName = '') {
    if (value == null) return value;
    if (depth > 32) {
        state.sanitized = true;
        return '[已省略超深嵌套对象]';
    }

    if (typeof value === 'string') {
        const dataUriMatch = /^data:([^;,\s]+);base64,([A-Za-z0-9+/=\s]{256,})$/i.exec(value);
        if (dataUriMatch) {
            state.sanitized = true;
            const approxKb = Math.max(1, Math.round((dataUriMatch[2].length * 3) / 4 / 1024));
            return `[已省略内联多媒体数据: ${dataUriMatch[1]}, 约 ${approxKb} KB]`;
        }
        let processed = value;
        if (processed.length > 2048 && /data:[^;,\s]+;base64,/i.test(processed)) {
            processed = processed.replace(/data:([^;,\s]+);base64,([A-Za-z0-9+/=]{1024,})/gi, (_m, mime, b64) => {
                state.sanitized = true;
                const approxKb = Math.max(1, Math.round((b64.length * 3) / 4 / 1024));
                return `[已省略内嵌多媒体数据: ${mime}, 约 ${approxKb} KB]`;
            });
        }
        const lowerKey = String(keyName || '').toLowerCase();
        if ((lowerKey === 'b64_json' || lowerKey === 'base64' || lowerKey === 'data' || lowerKey === 'multimodaldata') && processed.length > 4096) {
            state.sanitized = true;
            const approxKb = Math.max(1, Math.round((processed.length * 3) / 4 / 1024));
            return `[已省略二进制/Base64载荷: 约 ${approxKb} KB]`;
        }
        if (processed.length > maxTextChars) {
            state.sanitized = true;
            return `${processed.slice(0, maxTextChars)}\n...[已按 ${Math.round(maxTextChars / 1024)}KB 缓存上限截断，原长 ${processed.length} 字符]`;
        }
        return processed;
    }

    if (Array.isArray(value)) {
        return value.map((item) => sanitizeValueForCache(item, state, maxTextChars, depth + 1, ''));
    }

    if (typeof value === 'object') {
        const typeLower = typeof value.type === 'string' ? value.type.toLowerCase() : '';
        if ((typeLower === 'image' || typeLower === 'audio') && typeof value.data === 'string' && value.data.length > 256) {
            state.sanitized = true;
            const approxKb = Math.max(1, Math.round((value.data.length * 3) / 4 / 1024));
            return {
                ...value,
                data: `[已省略内联${typeLower === 'audio' ? '音频' : '图片'}数据: ${value.mimeType || typeLower}, 约 ${approxKb} KB]`
            };
        }
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = sanitizeValueForCache(v, state, maxTextChars, depth + 1, k);
        }
        return out;
    }

    return value;
}

function sanitizeToolRecordForCache(rawRecord, maxTextChars = DEFAULT_MAX_TEXT_CHARS) {
    if (!rawRecord || typeof rawRecord !== 'object' || !rawRecord.id) return null;
    const state = { sanitized: false };
    const callContent = sanitizeValueForCache(rawRecord.callContent, state, maxTextChars, 0, 'callContent');
    const returnContent = sanitizeValueForCache(rawRecord.returnContent, state, maxTextChars, 0, 'returnContent');
    const errorText = sanitizeValueForCache(rawRecord.errorText ?? null, state, maxTextChars, 0, 'errorText');

    return {
        id: String(rawRecord.id),
        toolName: rawRecord.toolName || '',
        status: rawRecord.status || (rawRecord.success === false ? 'error' : 'success'),
        success: rawRecord.success !== false,
        durationMs: Number.isFinite(rawRecord.durationMs) ? rawRecord.durationMs : null,
        startedAt: rawRecord.startedAt || null,
        finishedAt: rawRecord.finishedAt || null,
        callerSignature: rawRecord.callerSignature || null,
        sourceNode: rawRecord.sourceNode || null,
        hasMultimodal: Boolean(rawRecord.hasMultimodal),
        errorText,
        callContent,
        returnContent,
        sanitized: state.sanitized,
        cachedAt: Date.now()
    };
}

function createToolRecordCache(options = {}) {
    const rootDir = options.rootDir;
    const settingsFile = options.settingsFile;
    const forumConfigFile = options.forumConfigFile;
    const sanitizeKey = typeof options.sanitizeKey === 'function' ? options.sanitizeKey : fallbackSanitizeKey;
    const ownerPrefixes = typeof options.ownerPrefixes === 'function' ? options.ownerPrefixes : defaultOwnerPrefixes;
    const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : globalThis.fetch;
    const maxTextChars = Number.isFinite(options.maxTextChars) ? options.maxTextChars : DEFAULT_MAX_TEXT_CHARS;
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_FETCH_TIMEOUT_MS;
    const maxMemSessions = Number.isFinite(options.maxMemSessions) && options.maxMemSessions > 0 ? Math.floor(options.maxMemSessions) : MAX_MEM_SESSIONS;
    const maxMemBytes = Number.isFinite(options.maxMemBytes) && options.maxMemBytes > 0 ? Math.floor(options.maxMemBytes) : DEFAULT_MAX_MEM_BYTES;

    const sessionMaps = new Map();
    const sessionBytes = new Map();
    let totalMemBytes = 0;
    const sessionGenerations = new Map();
    const ownerGenerations = new Map();
    const writeChains = new Map();
    const inFlightFetches = new Map(); // id -> Promise<record | null>
    const missingServerIds = new Set();
    const captureTimers = new Map();

    let blockedAuthFingerprint = null;

    function ownerOf(sessionKey) {
        const s = String(sessionKey || '');
        const idx = s.lastIndexOf('__');
        return idx <= 0 ? s : s.slice(0, idx);
    }

    function getGeneration(sessionKey) {
        const ownerGen = ownerGenerations.get(ownerOf(sessionKey)) || 0;
        const sessionGen = sessionGenerations.get(sessionKey) || 0;
        return `${ownerGen}:${sessionGen}`;
    }

    function bumpGeneration(sessionKey) {
        sessionGenerations.set(sessionKey, (sessionGenerations.get(sessionKey) || 0) + 1);
    }

    function fileFor(sessionKey) {
        return path.join(rootDir, `${sanitizeKey(sessionKey)}.jsonl`);
    }

    function enqueueWrite(sessionKey, task) {
        const key = String(sessionKey || 'default');
        const prev = writeChains.get(key) || Promise.resolve();
        const next = prev.then(task, task);
        const tail = next.catch(() => {}).finally(() => {
            if (writeChains.get(key) === tail) writeChains.delete(key);
        });
        writeChains.set(key, tail);
        return next;
    }

    function removeSessionFromMemory(sessionKey) {
        if (!sessionMaps.has(sessionKey)) return;
        sessionMaps.delete(sessionKey);
        const bytes = sessionBytes.get(sessionKey) || 0;
        sessionBytes.delete(sessionKey);
        totalMemBytes = Math.max(0, totalMemBytes - bytes);
    }

    function evictMemoryIfNeeded(protectedKey = null) {
        while (sessionMaps.size > maxMemSessions || (totalMemBytes > maxMemBytes && sessionMaps.size > 1)) {
            let candidate = undefined;
            for (const key of sessionMaps.keys()) {
                if (key !== protectedKey) {
                    candidate = key;
                    break;
                }
            }
            if (candidate === undefined) break;
            removeSessionFromMemory(candidate);
        }
        if (totalMemBytes > maxMemBytes && sessionMaps.size === 1) {
            const onlyKey = sessionMaps.keys().next().value;
            if (onlyKey !== undefined && onlyKey !== protectedKey) {
                removeSessionFromMemory(onlyKey);
            }
        }
    }

    function touchSessionMap(sessionKey, map, explicitBytes = null) {
        const nextBytes = explicitBytes !== null ? explicitBytes : (sessionBytes.get(sessionKey) ?? estimateSessionMemBytes(map));
        if (sessionMaps.has(sessionKey)) {
            totalMemBytes = Math.max(0, totalMemBytes - (sessionBytes.get(sessionKey) || 0));
            sessionMaps.delete(sessionKey);
            sessionBytes.delete(sessionKey);
        }
        sessionMaps.set(sessionKey, map);
        sessionBytes.set(sessionKey, nextBytes);
        totalMemBytes += nextBytes;
        evictMemoryIfNeeded(sessionKey);
        return map;
    }

    async function loadSessionMap(sessionKey) {
        if (!sessionKey) return new Map();
        if (sessionMaps.has(sessionKey)) {
            return touchSessionMap(sessionKey, sessionMaps.get(sessionKey));
        }
        const map = new Map();
        let bytes = 0;
        const filePath = fileFor(sessionKey);
        try {
            const raw = await fsp.readFile(filePath, 'utf8');
            for (const line of raw.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                    const parsed = JSON.parse(trimmed);
                    if (parsed?.id) {
                        if (map.has(parsed.id)) {
                            bytes = Math.max(0, bytes - estimateRecordMemBytes(map.get(parsed.id)));
                        }
                        map.set(parsed.id, parsed);
                        bytes += estimateRecordMemBytes(parsed);
                    }
                } catch {
                    // 忽略单行损坏，保持已缓存记录可读
                }
            }
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                console.warn('[ToolRecordCache] 读取缓存失败:', err?.message || err);
            }
        }
        return touchSessionMap(sessionKey, map, bytes);
    }

    async function appendRecordsToDisk(sessionKey, records) {
        if (!rootDir || !sessionKey || !records.length) return;
        await enqueueWrite(sessionKey, async () => {
            const map = await loadSessionMap(sessionKey);
            let deltaBytes = 0;
            const linesToAppend = [];
            for (const rec of records) {
                if (!rec?.id) continue;
                const prev = map.get(rec.id);
                if (prev) {
                    deltaBytes -= estimateRecordMemBytes(prev);
                }
                map.set(rec.id, rec);
                deltaBytes += estimateRecordMemBytes(rec);
                linesToAppend.push(JSON.stringify(rec));
            }
            if (!linesToAppend.length) return;
            const updatedBytes = Math.max(0, (sessionBytes.get(sessionKey) || 0) + deltaBytes);
            touchSessionMap(sessionKey, map, updatedBytes);
            await fsp.mkdir(rootDir, { recursive: true });
            await fsp.appendFile(fileFor(sessionKey), `${linesToAppend.join('\n')}\n`, 'utf8');
        });
    }

    function readJsonFileWithStat(filePath) {
        if (!filePath) return { data: null, mtimeMs: 0 };
        try {
            const stat = fs.statSync(filePath);
            const raw = fs.readFileSync(filePath, 'utf8');
            return { data: JSON.parse(raw), mtimeMs: stat.mtimeMs || 0 };
        } catch {
            return { data: null, mtimeMs: 0 };
        }
    }

    function readConnectionConfig() {
        const settingsInfo = readJsonFileWithStat(settingsFile);
        const forumInfo = readJsonFileWithStat(forumConfigFile);
        const origin = normalizeVcpServerUrl(settingsInfo.data?.vcpServerUrl || '');
        if (!origin) {
            return { ok: false, authStatus: 'no-server-url', errorMessage: '未配置有效的 VCP 服务地址（vcpServerUrl）' };
        }
        const username = typeof forumInfo.data?.username === 'string' ? forumInfo.data.username.trim() : '';
        const password = typeof forumInfo.data?.password === 'string' ? forumInfo.data.password : '';
        if (!username || !password) {
            return { ok: false, authStatus: 'no-credentials', errorMessage: '未配置面板/论坛管理员凭据（forum.config.json）' };
        }
        const fingerprint = `${origin}|${username}|${password}|${settingsInfo.mtimeMs}|${forumInfo.mtimeMs}`;
        if (blockedAuthFingerprint && blockedAuthFingerprint === fingerprint) {
            return {
                ok: false,
                authStatus: 'unauthorized',
                errorMessage: '管理员凭据认证失败（401/403），已暂停拉取以防触发限流；请在更新凭据后重试'
            };
        }
        if (blockedAuthFingerprint && blockedAuthFingerprint !== fingerprint) {
            blockedAuthFingerprint = null;
        }
        const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
        return { ok: true, origin, authHeader, fingerprint };
    }

    async function fetchBatchFromServer(sessionKey, ids, conn, expectedGen) {
        if (typeof fetchFn !== 'function') {
            return { authStatus: 'network-error', errorMessage: '当前运行环境不支持 fetch', records: [] };
        }
        const collected = [];
        const missing = [];
        let lastAuthStatus = 'ok';
        let lastErrorMessage = '';

        for (let offset = 0; offset < ids.length; offset += MAX_BATCH_IDS) {
            if (sessionKey && getGeneration(sessionKey) !== expectedGen) break;
            const chunk = ids.slice(offset, offset + MAX_BATCH_IDS);
            const url = `${conn.origin}/admin_api/tool-call-records?id=${encodeURIComponent(chunk.join(','))}&detail=true&limit=${MAX_QUERY_LIMIT}`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const resp = await fetchFn(url, {
                    method: 'GET',
                    headers: {
                        Authorization: conn.authHeader,
                        Accept: 'application/json'
                    },
                    signal: controller.signal
                });
                if (resp.status === 401 || resp.status === 403) {
                    blockedAuthFingerprint = conn.fingerprint;
                    lastAuthStatus = 'unauthorized';
                    lastErrorMessage = `管理员接口鉴权失败（HTTP ${resp.status}），已暂停后台拉取以防触发限流`;
                    break;
                }
                if (!resp.ok) {
                    lastAuthStatus = 'network-error';
                    lastErrorMessage = `服务端返回异常状态码 HTTP ${resp.status}`;
                    break;
                }
                const payload = await resp.json();
                if (sessionKey && getGeneration(sessionKey) !== expectedGen) {
                    // 会话在拉取期间已被清空/删除，丢弃过期结果防止僵尸文件复活
                    break;
                }
                const rawList = Array.isArray(payload?.records) ? payload.records : [];
                const returnedIds = new Set();
                const sanitizedBatch = [];
                for (const raw of rawList) {
                    const clean = sanitizeToolRecordForCache(raw, maxTextChars);
                    if (clean) {
                        returnedIds.add(clean.id);
                        sanitizedBatch.push(clean);
                        collected.push(clean);
                    }
                }
                if (sanitizedBatch.length) {
                    await appendRecordsToDisk(sessionKey, sanitizedBatch);
                }
                for (const id of chunk) {
                    if (!returnedIds.has(id)) {
                        if (missingServerIds.size >= 5000) {
                            const oldest = missingServerIds.values().next().value;
                            if (oldest !== undefined) missingServerIds.delete(oldest);
                        }
                        missingServerIds.add(id);
                        missing.push(id);
                    }
                }
            } catch (err) {
                lastAuthStatus = 'network-error';
                lastErrorMessage = err?.name === 'AbortError'
                    ? `请求超时（>${timeoutMs}ms）`
                    : (err?.message || '网络请求失败');
                break;
            } finally {
                clearTimeout(timer);
            }
        }

        return { authStatus: lastAuthStatus, errorMessage: lastErrorMessage, records: collected, missing };
    }

    async function getRecords({ sessionKey, ids, forceRefresh = false } = {}) {
        const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
        const resultRecords = {};
        if (!cleanIds.length) {
            return { records: resultRecords, missingIds: [], authStatus: 'ok', errorMessage: '' };
        }

        const map = sessionKey ? await loadSessionMap(sessionKey) : new Map();
        const needWait = [];
        const needFetch = [];

        for (const id of cleanIds) {
            if (!forceRefresh && map.has(id)) {
                resultRecords[id] = map.get(id);
                continue;
            }
            if (forceRefresh) {
                missingServerIds.delete(id);
            } else if (missingServerIds.has(id)) {
                continue;
            }
            if (inFlightFetches.has(id)) {
                needWait.push(id);
            } else {
                needFetch.push(id);
            }
        }

        let authStatus = 'ok';
        let errorMessage = '';

        if (needFetch.length > 0) {
            const conn = readConnectionConfig();
            if (!conn.ok) {
                authStatus = conn.authStatus;
                errorMessage = conn.errorMessage;
            } else {
                const expectedGen = sessionKey ? getGeneration(sessionKey) : '0:0';
                const batchPromise = fetchBatchFromServer(sessionKey, needFetch, conn, expectedGen);
                for (const id of needFetch) {
                    const perIdPromise = batchPromise.then((res) => ({
                        record: res.records.find(r => r.id === id) || null,
                        authStatus: res.authStatus,
                        errorMessage: res.errorMessage
                    }));
                    inFlightFetches.set(id, perIdPromise);
                }
                try {
                    const res = await batchPromise;
                    authStatus = res.authStatus;
                    errorMessage = res.errorMessage;
                    for (const rec of res.records) {
                        resultRecords[rec.id] = rec;
                    }
                } finally {
                    for (const id of needFetch) {
                        inFlightFetches.delete(id);
                    }
                }
            }
        }

        if (needWait.length > 0) {
            const waitEntries = needWait.map((id) => [id, inFlightFetches.get(id)]).filter(([, p]) => Boolean(p));
            await Promise.all(waitEntries.map(async ([, promise]) => {
                try {
                    const item = await promise;
                    if (item?.record) {
                        resultRecords[item.record.id] = item.record;
                    } else if (authStatus === 'ok' && item?.authStatus && item.authStatus !== 'ok') {
                        authStatus = item.authStatus;
                        errorMessage = item.errorMessage || errorMessage;
                    }
                } catch {
                    // 在途任务失败时保持降级，不拖垮当前请求
                }
            }));
        }

        const refreshedMap = sessionKey ? await loadSessionMap(sessionKey) : map;
        const missingIds = [];
        for (const id of cleanIds) {
            if (!resultRecords[id] && refreshedMap.has(id)) {
                resultRecords[id] = refreshedMap.get(id);
            }
            if (!resultRecords[id]) {
                missingIds.push(id);
            }
        }

        return { records: resultRecords, missingIds, authStatus, errorMessage };
    }

    async function captureFromText(sessionKey, text) {
        if (!sessionKey || typeof text !== 'string') return null;
        const ids = extractTcrIdsFromText(text);
        if (!ids.length) return null;
        const map = await loadSessionMap(sessionKey);
        const pending = ids.filter(id => !map.has(id) && !missingServerIds.has(id) && !inFlightFetches.has(id));
        if (!pending.length) return null;
        return getRecords({ sessionKey, ids: pending, forceRefresh: false });
    }

    function scheduleCaptureFromText(sessionKey, text, { debounceMs = 600 } = {}) {
        if (!sessionKey || typeof text !== 'string' || !text.includes('[本轮工具调用摘要结束]')) return;
        const existing = captureTimers.get(sessionKey);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
            captureTimers.delete(sessionKey);
            captureFromText(sessionKey, text).catch(() => {});
        }, debounceMs);
        timer.unref?.();
        captureTimers.set(sessionKey, timer);
    }

    async function captureNowFromText(sessionKey, text) {
        const existing = captureTimers.get(sessionKey);
        if (existing) {
            clearTimeout(existing);
            captureTimers.delete(sessionKey);
        }
        return captureFromText(sessionKey, text);
    }

    async function clearSession(sessionKey) {
        if (!sessionKey) return false;
        bumpGeneration(sessionKey);
        const timer = captureTimers.get(sessionKey);
        if (timer) {
            clearTimeout(timer);
            captureTimers.delete(sessionKey);
        }
        return enqueueWrite(sessionKey, async () => {
            removeSessionFromMemory(sessionKey);
            if (!rootDir) return false;
            try {
                await fsp.unlink(fileFor(sessionKey));
                return true;
            } catch (err) {
                if (err?.code === 'ENOENT') return false;
                throw err;
            }
        });
    }

    async function clearOwner(owner) {
        const cleanOwner = typeof owner === 'string' ? owner.trim() : '';
        if (!cleanOwner) return 0;
        ownerGenerations.set(cleanOwner, (ownerGenerations.get(cleanOwner) || 0) + 1);
        const ownerPrefix = `${cleanOwner}__`;
        for (const key of [...sessionGenerations.keys(), ...sessionMaps.keys(), ...captureTimers.keys()]) {
            if (key.startsWith(ownerPrefix)) bumpGeneration(key);
        }
        for (const key of [...captureTimers.keys()]) {
            if (key.startsWith(ownerPrefix)) {
                clearTimeout(captureTimers.get(key));
                captureTimers.delete(key);
            }
        }
        for (const key of [...sessionMaps.keys()]) {
            if (key.startsWith(ownerPrefix)) {
                removeSessionFromMemory(key);
            }
        }
        const pending = [];
        for (const [key, chain] of writeChains.entries()) {
            if (key.startsWith(ownerPrefix)) pending.push(chain);
        }
        if (pending.length) {
            await Promise.all(pending);
        }
        if (!rootDir) return 0;
        const prefixes = ownerPrefixes(cleanOwner);
        let removed = 0;
        try {
            const entries = await fsp.readdir(rootDir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
                if (prefixes.some(prefix => entry.name.startsWith(prefix))) {
                    try {
                        await fsp.unlink(path.join(rootDir, entry.name));
                        removed += 1;
                    } catch (err) {
                        if (err?.code !== 'ENOENT') throw err;
                    }
                }
            }
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
        return removed;
    }

    function dispose() {
        for (const timer of captureTimers.values()) {
            clearTimeout(timer);
        }
        captureTimers.clear();
    }

    function getMemoryStats() {
        return {
            sessions: sessionMaps.size,
            totalMemBytes,
            maxMemBytes,
            cachedKeys: [...sessionMaps.keys()]
        };
    }

    return {
        getRecords,
        captureFromText,
        scheduleCaptureFromText,
        captureNowFromText,
        clearSession,
        clearOwner,
        getMemoryStats,
        dispose
    };
}

let sharedToolRecordCache = null;

function configureSharedToolRecordCache(options) {
    if (sharedToolRecordCache) {
        try { sharedToolRecordCache.dispose?.(); } catch { /* ignore */ }
    }
    sharedToolRecordCache = createToolRecordCache(options);
    return sharedToolRecordCache;
}

function getSharedToolRecordCache() {
    return sharedToolRecordCache;
}

module.exports = {
    MAX_BATCH_IDS,
    DEFAULT_MAX_TEXT_CHARS,
    extractTcrIdsFromText,
    sanitizeToolRecordForCache,
    createToolRecordCache,
    configureSharedToolRecordCache,
    getSharedToolRecordCache
};
