'use strict';
const fsp = require('fs/promises');
const { normalizeVcpServerUrl } = require('./utils/vcpServerRoutes');
const DEFAULT_MAX_CHARS = 500_000;
const TOOL_RECORD_ID_RE = /^tcr-[a-zA-Z0-9_-]{1,124}$/;

function isValidToolRecordId(id) {
    return typeof id === 'string' && TOOL_RECORD_ID_RE.test(id);
}

function normalizeMaxChars(value, fallback = DEFAULT_MAX_CHARS) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        throw Error('工具记录截断长度参数无效');
    }
    return value;
}

function sanitizeValueForDisplay(value, state, depth = 0, keyName = '') {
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
        return processed;
    }

    if (Array.isArray(value)) {
        return value.map((item) => sanitizeValueForDisplay(item, state, depth + 1, ''));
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
            out[k] = sanitizeValueForDisplay(v, state, depth + 1, k);
        }
        return out;
    }

    return value;
}

function sanitizeToolRecordForDisplay(rawRecord) {
    if (!rawRecord || typeof rawRecord !== 'object' || !rawRecord.id) return null;
    const state = { sanitized: false };
    const callContent = sanitizeValueForDisplay(rawRecord.callContent, state, 0, 'callContent');
    const returnContent = sanitizeValueForDisplay(rawRecord.returnContent, state, 0, 'returnContent');
    const errorText = sanitizeValueForDisplay(rawRecord.errorText ?? null, state, 0, 'errorText');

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
        sanitized: state.sanitized || rawRecord.sanitized === true,
        truncated: rawRecord.truncated === true
    };
}


function createToolRecordReader({settingsFile, forumConfigFile, fetchFn = globalThis.fetch, timeoutMs = 15000, maxChars = DEFAULT_MAX_CHARS} = {}) {
    const defaultMaxChars = normalizeMaxChars(maxChars, DEFAULT_MAX_CHARS);
    const pending = new Map();
    let blockedAuthFingerprint = null;
    async function readJsonFileWithStat(filePath) {
        if (!filePath) return { data: null, mtimeMs: 0 };
        try {
            const stat = await fsp.stat(filePath);
            const raw = await fsp.readFile(filePath, 'utf8');
            return { data: JSON.parse(raw), mtimeMs: stat.mtimeMs || 0 };
        } catch {
            return { data: null, mtimeMs: 0 };
        }
    }

    async function readConnectionConfig() {
        const [settingsInfo, forumInfo] = await Promise.all([settingsFile, forumConfigFile].map(readJsonFileWithStat));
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

    async function read(id, resolvedMaxChars) {
        const empty = {records:{}, missingIds:[id]};
        const conn = await readConnectionConfig();
        if (!conn.ok) return {...empty, authStatus:conn.authStatus, errorMessage:conn.errorMessage};
        try {
            const url = conn.origin + '/admin_api/tool-call-records/' + encodeURIComponent(id) + '?maxChars=' + resolvedMaxChars;
            const resp = await fetchFn(url, {headers:{Authorization:conn.authHeader, Accept:'application/json'}, redirect:'error', signal:AbortSignal.timeout(timeoutMs)});
            if ([401,403].includes(resp.status)) {
                blockedAuthFingerprint = conn.fingerprint;
                return {...empty, authStatus:'unauthorized', errorMessage:'管理员接口鉴权失败，请更新凭据'};
            }
            if (resp.status === 404) return {...empty, authStatus:'ok'};
            if (!resp.ok) throw Error('HTTP ' + resp.status);
            const {record} = await resp.json();
            if (record?.id !== id) throw Error('工具记录 ID 不匹配');
            return {authStatus:'ok', records:{[id]:sanitizeToolRecordForDisplay(record)}, missingIds:[]};
        } catch (err) {
            return {...empty, authStatus:'network-error', errorMessage:err.message};
        }
    }
    function getRecords({ids = [], maxChars: reqMaxChars} = {}) {
        if (!Array.isArray(ids)) throw Error('记录 ID 列表参数无效');
        if (!ids.length) return Promise.resolve({records:{}, missingIds:[], authStatus:'ok'});
        if (ids.length !== 1) throw Error('仅支持单条工具记录');
        const [id] = ids;
        if (!isValidToolRecordId(id)) throw Error('工具记录 ID 格式无效');
        const resolvedMaxChars = normalizeMaxChars(reqMaxChars, defaultMaxChars);
        const key = `${resolvedMaxChars}:${id}`;
        if (!pending.has(key)) pending.set(key, read(id, resolvedMaxChars).finally(() => pending.delete(key)));
        return pending.get(key);
    }
    return {getRecords};
}
let shared;
module.exports = {DEFAULT_MAX_CHARS, createToolRecordReader, sanitizeToolRecordForDisplay, isValidToolRecordId,
    configureToolRecordReader(options) { shared = createToolRecordReader(options); },
    getToolRecordReader() { return shared; }
};
