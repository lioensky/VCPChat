'use strict';

const fs = require('fs-extra');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createHash } = require('node:crypto');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { BrowserWindow, clipboard, dialog, nativeImage } = require('electron');
const { fetchHumanApi, postHumanTool, vcpChatUrl } = require('../utils/vcpServerRoutes');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');
const windowService = require('../services/windowService');
const WINDOW_APP_IDS = require('../services/windowAppIds');
const PathResolver = require('../../VCPHumanToolBox/ComfyUImodules/PathResolver');

let initialized = false;
let prefsWriteChain = Promise.resolve();
let prefsTmpSeq = 0;
let state = {
    app: null,
    projectRoot: null,
    appDataRoot: null,
    getSettings: null,
    getToolboxWindow: null,
    catalogCache: { etag: null, data: null },
    comfyPaths: null,
    pathResolver: null
};

const VALID_WORKFLOW_FILENAME_RE = /^[A-Za-z0-9_-]{1,80}$/;

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Fallback client-side envelope normalizer when talking to an older backend
 * that has not yet enabled ?envelope=normalized.
 */
function fallbackNormalizeEnvelope(rawResult) {
    if (rawResult && isPlainObject(rawResult.normalized) && typeof rawResult.normalized.ok === 'boolean') {
        return rawResult.normalized;
    }
    const meta = {
        tcrId: rawResult?.tool_call_record_id || null,
        maid: rawResult?.MaidName || null,
        timestamp: rawResult?.timestamp || null,
        approvalFeedback: rawResult?.__vcpApprovalFeedback || null,
        errorCode: rawResult?.code || null,
        errorMessage: null
    };
    if (rawResult === undefined) {
        meta.errorMessage = '调用被拒绝或未返回内容';
        return { ok: false, status: 'rejected', text: meta.errorMessage, data: null, media: [], meta };
    }
    if (!isPlainObject(rawResult)) {
        return {
            ok: true,
            status: 'succeeded',
            text: typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult, null, 2),
            data: rawResult,
            media: [],
            meta
        };
    }
    if (rawResult.plugin_error || rawResult.plugin_execution_error || rawResult.status === 'error' || rawResult.success === false) {
        const msg = String(rawResult.plugin_error || rawResult.plugin_execution_error || rawResult.error || rawResult.message || '执行失败');
        meta.errorMessage = msg;
        return { ok: false, status: 'failed', text: msg, data: rawResult, media: [], meta };
    }
    const body = { ...rawResult };
    delete body.MaidName;
    delete body.timestamp;
    delete body.tool_call_record_id;
    delete body.__vcpApprovalFeedback;
    delete body.__vcpArcheryNoReplySilent;

    const media = [];
    const keys = Object.keys(body);
    if (keys.length === 1 && keys[0] === 'original_plugin_output') {
        const inner = body.original_plugin_output;
        return {
            ok: true,
            status: 'succeeded',
            text: typeof inner === 'string' ? inner : JSON.stringify(inner, null, 2),
            data: inner,
            media,
            meta
        };
    }
    if (Array.isArray(body.content)) {
        const texts = [];
        for (const p of body.content) {
            if (p?.type === 'text' && typeof p.text === 'string') texts.push(p.text);
            else if (p?.type === 'image_url' && (p.image_url?.url || p.url)) {
                media.push({ type: 'image', url: p.image_url?.url || p.url });
            }
        }
        return { ok: true, status: 'succeeded', text: texts.join('\n\n'), data: body, media, meta };
    }
    if (typeof body.image_url === 'string') media.push({ type: 'image', url: body.image_url });
    const text = typeof body.markdown === 'string'
        ? body.markdown
        : (typeof body.result === 'string' ? body.result : JSON.stringify(body, null, 2));
    return { ok: true, status: 'succeeded', text, data: body, media, meta };
}

async function readAppSettings() {
    if (typeof state.getSettings === 'function') {
        const s = await state.getSettings();
        if (s && isPlainObject(s)) return s;
    }
    const settingsPath = path.join(state.appDataRoot || path.join(__dirname, '..', '..', 'AppData'), 'settings.json');
    try {
        return await fs.readJson(settingsPath);
    } catch {
        return {};
    }
}

function getPrefsFilePath() {
    return path.join(state.appDataRoot, 'humantoolbox-prefs.json');
}

function getTempImageDir() {
    return path.join(state.appDataRoot, 'temp', 'humantoolbox');
}

async function cleanupOldTempImages(dir, maxAgeMs = 48 * 3600 * 1000) {
    try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const cutoff = Date.now() - maxAgeMs;
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.startsWith('ht_')) continue;
            const fullPath = path.join(dir, entry.name);
            const stat = await fs.stat(fullPath).catch(() => null);
            if (stat && stat.mtimeMs < cutoff) {
                await fs.unlink(fullPath).catch(() => {});
            }
        }
    } catch {
        // Non-critical housekeeping
    }
}

async function ensureComfyPaths() {
    if (state.comfyPaths) return state.comfyPaths;
    if (!state.pathResolver) state.pathResolver = new PathResolver();
    const configPath = await state.pathResolver.getConfigFilePath();
    const workflowsPath = await state.pathResolver.getWorkflowsPath();
    await fs.ensureDir(path.dirname(configPath));
    await fs.ensureDir(workflowsPath);
    state.comfyPaths = { configPath, workflowsPath };
    return state.comfyPaths;
}

function fetchBinaryUrl(rawUrl) {
    return new Promise((resolve, reject) => {
        const client = rawUrl.startsWith('https') ? https : http;
        const req = client.get(rawUrl, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('error', reject);
    });
}

/**
 * Parse SSE text/event-stream frames from a standard fetch Response body
 * via a chunk-safe WHATWG HTML Server-sent events line state machine supporting
 * LF, CRLF, and CR across arbitrary byte chunk boundaries.
 */
async function pumpSseResponse(response, onPacket) {
    const reader = response.body?.getReader?.();
    if (!reader) return;
    const decoder = new TextDecoder();

    let currentLine = '';
    let pendingCR = false;
    let eventName = 'message';
    let dataLines = [];

    const flushEvent = () => {
        if (dataLines.length === 0) {
            eventName = 'message';
            return;
        }
        const rawData = dataLines.join('\n');
        const emittedEvent = eventName || 'message';
        dataLines = [];
        eventName = 'message';
        try {
            const parsed = JSON.parse(rawData);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                onPacket({ event: emittedEvent, ...parsed });
            } else {
                onPacket({ event: emittedEvent, data: parsed, raw: rawData });
            }
        } catch {
            onPacket({ event: emittedEvent, raw: rawData });
        }
    };

    const handleLine = (line) => {
        if (line === '') {
            flushEvent();
            return;
        }
        if (line.startsWith(':')) {
            return;
        }
        const colonIdx = line.indexOf(':');
        let field = line;
        let value = '';
        if (colonIdx !== -1) {
            field = line.slice(0, colonIdx);
            value = line.slice(colonIdx + 1);
            if (value.startsWith(' ')) value = value.slice(1);
        }
        if (field === 'event') {
            eventName = value.trim() || 'message';
        } else if (field === 'data') {
            dataLines.push(value);
        }
    };

    const feedText = (chunkText) => {
        for (let i = 0; i < chunkText.length; i++) {
            const ch = chunkText[i];
            if (pendingCR) {
                pendingCR = false;
                if (ch === '\n') {
                    continue;
                }
            }
            if (ch === '\r') {
                handleLine(currentLine);
                currentLine = '';
                pendingCR = true;
            } else if (ch === '\n') {
                handleLine(currentLine);
                currentLine = '';
            } else {
                currentLine += ch;
            }
        }
    };

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            feedText(decoder.decode(value, { stream: true }));
        }
        const tail = decoder.decode();
        if (tail) feedText(tail);
        if (currentLine.length > 0) {
            handleLine(currentLine);
            currentLine = '';
        }
        flushEvent();
    } finally {
        try { reader.releaseLock(); } catch { /* stream lock already released */ }
    }
}

async function loadWorkflowDef(workflowId) {
    const r = await fetchHumanApi(await readAppSettings(), `/v1/human/workflows/${encodeURIComponent(String(workflowId || ''))}`, { method: 'GET' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
}

function initialize({ app, ipcMain, projectRoot, appDataRoot, getSettings, getToolboxWindow, pinWidgetSpecToDesktop = null, desktopPolicy = null }) {
    state.app = app;
    state.projectRoot = projectRoot;
    state.appDataRoot = appDataRoot || path.join(projectRoot, 'AppData');
    state.getSettings = getSettings;
    state.getToolboxWindow = getToolboxWindow;
    state.pinWidgetSpecToDesktop = typeof pinWidgetSpecToDesktop === 'function' ? pinWidgetSpecToDesktop : null;
    state.desktopPolicy = desktopPolicy || null;

    if (initialized && state.ipcMain === ipcMain) return;
    initialized = true;
    state.ipcMain = ipcMain;

    // 1. Preferences (isolated from AppData/settings.json)
    ipcMain.handle('ht:load-prefs', async () => {
        try {
            const prefsPath = getPrefsFilePath();
            if (await fs.pathExists(prefsPath)) {
                return await fs.readJson(prefsPath);
            }
        } catch (err) {
            console.warn('[HumanToolboxHandlers] Failed to read prefs:', err.message);
        }
        return { pinnedTools: [], callerMaid: '', drafts: {} };
    });

    ipcMain.handle('ht:save-prefs', async (_event, prefs) => {
        if (!isPlainObject(prefs)) return { success: false, error: 'Invalid preferences object' };
        const writeTask = prefsWriteChain.then(async () => {
            const prefsPath = getPrefsFilePath();
            await fs.ensureDir(path.dirname(prefsPath));
            const tmpPath = `${prefsPath}.${process.pid}.${++prefsTmpSeq}.tmp`;
            try {
                await fs.writeJson(tmpPath, prefs, { spaces: 2 });
                await fs.move(tmpPath, prefsPath, { overwrite: true });
                return { success: true };
            } catch (err) {
                await fs.remove(tmpPath).catch(() => {});
                return { success: false, error: err.message };
            }
        });
        prefsWriteChain = writeTask.catch(() => {});
        return writeTask;
    });

    ipcMain.handle('ht:open-plugin-manager', async () => {
        try {
            await windowService.open(WINDOW_APP_IDS.PLUGIN_MANAGER);
            return { success: true };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    const isToolboxSender = createApplicationSenderGuard({
        pages: ['VCPHumanToolBox/index.html'],
        projectRoot: state.projectRoot || path.resolve(__dirname, '../..'),
        getWebContents: () => resolveWindowWebContents(() => state.getToolboxWindow?.()),
    });
    const resolveCaller = (event) => {
        if (!state.desktopPolicy) return { ok: true, desktop: false };
        if (isToolboxSender(event)) return { ok: true, desktop: false };
        if (state.desktopPolicy.isDesktopSender?.(event)) return { ok: true, desktop: true };
        return { ok: false, err: { success: false, code: 'UNAUTHORIZED_SENDER', error: 'Unauthorized sender' } };
    };
    ipcMain.handle('ht:pin-to-desktop', async (event, spec) => {
        if (!isToolboxSender(event)) return { success: false, code: 'UNAUTHORIZED_SENDER', error: '仅允许人类工具箱顶层主帧调用 ht:pin-to-desktop' };
        try { return await (state.pinWidgetSpecToDesktop || require('./desktopHandlers').spawnDeclarativeWidget)(spec, { origin: 'declarative-pin', trustedPin: true, pinned: true }); }
        catch (err) { return { success: false, error: err.message }; }
    });

    // 2. Authoritative SSOT Catalog with ETag 304 caching
    const onFetchCatalog = async (event, forceRefresh = false) => {
        const caller = resolveCaller(event); if (!caller.ok) return caller.err;
        try {
            const settings = await readAppSettings();
            const headers = {};
            if (!forceRefresh && state.catalogCache.etag && state.catalogCache.data) {
                headers['If-None-Match'] = state.catalogCache.etag;
            }
            const res = await fetchHumanApi(settings, '/v1/human/catalog', { method: 'GET', headers });
            if (res.status === 304 && state.catalogCache.data) {
                return { success: true, cached: true, data: state.catalogCache.data };
            }
            const text = await res.text();
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
            }
            const data = JSON.parse(text);
            const etag = res.headers.get('etag') || data.etag || null;
            state.catalogCache = { etag, data };
            return { success: true, cached: false, data };
        } catch (err) {
            return { success: false, error: err.message };
        }
    };
    ipcMain.handle('ht:fetch-catalog', onFetchCatalog);

    // 3. Single-tool execution with normalized envelope
    ipcMain.handle('ht:execute-tool', async (event, payload = {}) => {
        const caller = resolveCaller(event); if (!caller.ok) return caller.err;
        if (caller.desktop) {
            if (!state.catalogCache.data) await onFetchCatalog(event, false);
            const auth = await state.desktopPolicy.beforeTool(payload, () => state.catalogCache.data);
            if (!auth.ok) return auth.res;
            payload = auth.payload;
        }
        const toolName = typeof payload.toolName === 'string' ? payload.toolName.trim() : '';
        const args = isPlainObject(payload.args) ? payload.args : {};
        if (!toolName) return { success: false, code: 'MISSING_TOOL_NAME', error: 'Missing toolName' };
        const execAbort = new AbortController();
        const doneTask = caller.desktop ? state.desktopPolicy.watchTask(event.sender, payload.requestId, 'ht:execute-tool', execAbort) : null;
        try {
            const settings = await readAppSettings();
            const res = await postHumanTool(settings, toolName, args, { signal: execAbort.signal, normalized: true });
            const text = await res.text();
            let parsed = null;
            try { parsed = JSON.parse(text); } catch { /* response body is plain text */ }
            if (!res.ok) {
                const errMsg = parsed?.error || text || `HTTP ${res.status}`;
                return {
                    success: false,
                    error: errMsg,
                    normalized: {
                        ok: false,
                        status: res.status === 403 ? 'rejected' : 'failed',
                        text: errMsg,
                        data: parsed,
                        media: [],
                        meta: { tcrId: null, maid: args.maid || null, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: `HTTP_${res.status}`, errorMessage: errMsg }
                    }
                };
            }
            const normalized = fallbackNormalizeEnvelope(parsed);
            return {
                success: normalized.ok,
                raw: parsed?.raw ?? parsed,
                normalized,
                ...(normalized.ok ? {} : { error: normalized.text })
            };
        } catch (err) {
            return {
                success: false,
                error: err.message,
                normalized: {
                    ok: false,
                    status: 'failed',
                    text: err.message,
                    data: null,
                    media: [],
                    meta: { tcrId: null, maid: args.maid || null, timestamp: new Date().toISOString(), approvalFeedback: null, errorCode: execAbort.signal.aborted ? 'CANCELLED' : 'NETWORK_ERROR', errorMessage: err.message }
                }
            };
        } finally {
            doneTask?.();
        }
    });

    // 4. ToolCallRecord history & detail
    ipcMain.handle('ht:query-records', async (event, query = {}) => {
        const caller = resolveCaller(event); if (!caller.ok) return caller.err;
        try {
            const settings = await readAppSettings();
            const qs = new URLSearchParams();
            if (query.toolName) qs.set('toolName', String(query.toolName));
            if (query.caller) qs.set('caller', String(query.caller));
            if (query.status) qs.set('status', String(query.status));
            if (query.source) qs.set('source', String(query.source));
            if (query.search) qs.set('search', String(query.search));
            if (query.offset !== undefined && query.offset !== null && query.offset !== '') {
                qs.set('offset', String(Math.max(0, Number.parseInt(query.offset, 10) || 0)));
            }
            if (query.detail !== undefined && query.detail !== null && query.detail !== '') {
                const wantsDetail = query.detail === true || query.detail === 'true' || query.detail === 1 || query.detail === '1';
                qs.set('detail', wantsDetail ? 'true' : 'false');
            }
            qs.set('limit', String(query.limit || 25));
            const res = await fetchHumanApi(settings, `/v1/human/records?${qs.toString()}`, { method: 'GET' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            return caller.desktop ? state.desktopPolicy.filterRecords(query.widgetId, data, false) : { success: true, data };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:get-record-detail', async (event, recordId, opts = {}) => {
        const caller = resolveCaller(event); if (!caller.ok) return caller.err;
        if (!recordId || typeof recordId !== 'string') return { success: false, error: 'Invalid recordId' };
        try {
            const settings = await readAppSettings();
            const res = await fetchHumanApi(settings, `/v1/human/records/${encodeURIComponent(recordId.trim())}`, { method: 'GET' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            return caller.desktop ? state.desktopPolicy.filterRecords(opts?.widgetId, data, true) : { success: true, data };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    // 5. Content-addressed temporary image staging -> file:// URI (zero multi-MB Base64 payload bloat)
    ipcMain.handle('ht:stage-temp-image', async (_event, payload = {}) => {
        const dataUrl = typeof payload.dataUrl === 'string' ? payload.dataUrl.trim() : '';
        const match = /^data:image\/([a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl);
        if (!match) {
            return { success: false, error: 'Expected a valid data:image/*;base64 payload' };
        }
        try {
            const rawMimeSub = match[1].toLowerCase();
            const ext = rawMimeSub === 'jpeg' ? 'jpg' : (rawMimeSub.replace(/[^a-z0-9]/g, '') || 'png');
            const buf = Buffer.from(match[2], 'base64');
            const hashHex = createHash('sha256').update(buf).digest('hex').slice(0, 24);
            const tempDir = getTempImageDir();
            await fs.ensureDir(tempDir);
            const filePath = path.join(tempDir, `ht_${hashHex}.${ext}`);
            if (!await fs.pathExists(filePath)) {
                await fs.writeFile(filePath, buf);
            }
            cleanupOldTempImages(tempDir).catch(() => {});
            return {
                success: true,
                fileUrl: pathToFileURL(filePath).href,
                filePath,
                byteLength: buf.length
            };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    // 6. Prompt translation helper
    ipcMain.handle('ht:translate-prompt', async (_event, payload = {}) => {
        const text = typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!text) return { success: false, error: 'Empty text' };
        try {
            const settings = await readAppSettings();
            if (!settings.vcpServerUrl || !settings.vcpApiKey) {
                throw new Error('请先在主设置中配置 VCP 服务器地址与 API Key');
            }
            const targetLang = payload.targetLang === 'zh' ? '中文' : '英文（适合 AI 图像生成的自然描述提示词）';
            const model = payload.model || settings.defaultModel || 'gemini-2.5-flash';
            const chatEndpoint = vcpChatUrl(settings.vcpServerUrl, false);
            const res = await fetch(chatEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${settings.vcpApiKey}`
                },
                body: JSON.stringify({
                    model,
                    stream: false,
                    messages: [
                        { role: 'system', content: `将用户输入的生图提示词精准翻译为${targetLang}。仅输出翻译结果正文，不要任何解释或引号。` },
                        { role: 'user', content: text }
                    ]
                })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const translated = data?.choices?.[0]?.message?.content?.trim() || '';
            return { success: true, text: translated };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    // 7. Image clipboard & save-as helpers
    ipcMain.handle('ht:copy-image', async (_event, imageUrl) => {
        if (typeof imageUrl !== 'string' || !imageUrl) return { success: false, error: 'Invalid image URL' };
        try {
            let img;
            if (imageUrl.startsWith('data:')) {
                img = nativeImage.createFromDataURL(imageUrl);
            } else if (imageUrl.startsWith('file://')) {
                img = nativeImage.createFromPath(fileURLToPath(imageUrl));
            } else {
                const buf = await fetchBinaryUrl(imageUrl);
                img = nativeImage.createFromBuffer(buf);
            }
            clipboard.writeImage(img);
            return { success: true };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:save-image-as', async (event, imageUrl) => {
        if (typeof imageUrl !== 'string' || !imageUrl) return { success: false, error: 'Invalid image URL' };
        try {
            const win = BrowserWindow.fromWebContents(event.sender);
            const saveRes = await dialog.showSaveDialog(win || undefined, {
                title: '保存图片',
                defaultPath: path.join(state.app.getPath('downloads'), `vcp_image_${Date.now()}.png`),
                filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
            });
            if (saveRes.canceled || !saveRes.filePath) return { success: false, canceled: true };

            if (imageUrl.startsWith('data:')) {
                const base64Part = imageUrl.split(',')[1] || '';
                await fs.writeFile(saveRes.filePath, Buffer.from(base64Part, 'base64'));
            } else if (imageUrl.startsWith('file://')) {
                await fs.copyFile(fileURLToPath(imageUrl), saveRes.filePath);
            } else {
                const buf = await fetchBinaryUrl(imageUrl);
                await fs.writeFile(saveRes.filePath, buf);
            }
            return { success: true, filePath: saveRes.filePath };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    // 8. Headless Workflow CRUD & SSE View Projection Bridge
    ipcMain.handle('ht:list-workflows', async () => {
        try {
            const settings = await readAppSettings();
            const res = await fetchHumanApi(settings, '/v1/human/workflows', { method: 'GET' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return { success: true, data: await res.json() };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:get-workflow', async (_event, workflowId) => {
        try {
            const settings = await readAppSettings();
            const res = await fetchHumanApi(settings, `/v1/human/workflows/${encodeURIComponent(String(workflowId || ''))}`, { method: 'GET' });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
            return { success: true, data: json };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:save-workflow', async (_event, definition) => {
        try {
            const settings = await readAppSettings();
            const res = await fetchHumanApi(settings, '/v1/human/workflows', {
                method: 'POST',
                body: { definition }
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
                return { success: false, error: json.error || `HTTP ${res.status}`, errors: json.errors || [] };
            }
            // Invalidate local ETag cache so catalog picks up new workflow
            state.catalogCache.etag = null;
            return { success: true, data: json };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:delete-workflow', async (_event, workflowId) => {
        try {
            const settings = await readAppSettings();
            const res = await fetchHumanApi(settings, `/v1/human/workflows/${encodeURIComponent(String(workflowId || ''))}`, {
                method: 'DELETE'
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
            state.catalogCache.etag = null;
            return { success: true, data: json };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:get-workflow-run', async (_event, runId) => {
        try {
            const settings = await readAppSettings();
            const res = await fetchHumanApi(settings, `/v1/human/workflows/runs/${encodeURIComponent(String(runId || ''))}`, {
                method: 'GET'
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
            return { success: true, data: json };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:cancel-workflow-run', async (event, payload = {}) => {
        const caller = resolveCaller(event); if (!caller.ok) return caller.err;
        try {
            const settings = await readAppSettings();
            const runId = String(payload.runId || '').trim();
            const res = await fetchHumanApi(settings, `/v1/human/workflows/runs/${encodeURIComponent(runId)}/cancel`, {
                method: 'POST',
                body: { reason: payload.reason || '用户手动停止' }
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
            return { success: true, data: json };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ht:start-workflow-run', async (event, payload = {}) => {
        const caller = resolveCaller(event); if (!caller.ok) return caller.err;
        const sender = event?.sender;
        const hasInline = isPlainObject(payload?.definition);
        const workflowId = hasInline ? '_inline' : String(payload.workflowId || '').trim();
        if (!workflowId) return { success: false, code: 'MISSING_WORKFLOW_ID', error: 'Missing workflowId' };
        if (caller.desktop) {
            const auth = await state.desktopPolicy.beforeWorkflow(payload, workflowId, hasInline ? payload.definition : () => loadWorkflowDef(workflowId));
            if (!auth.ok) return auth.res;
        }

        const sseAbort = new AbortController();
        const doneTask = caller.desktop ? state.desktopPolicy.watchTask(sender, payload.requestId, 'ht:start-workflow-run', sseAbort) : null;
        const onDestroyed = () => sseAbort.abort();
        if (typeof sender?.once === 'function') {
            sender.once('destroyed', onDestroyed);
        }
        let lastRunId = null, cancelSent = false, settingsRef = null;
        const cancelBackendIfDesktop = () => {
            if (!caller.desktop || cancelSent || !lastRunId || !settingsRef) return;
            cancelSent = true;
            fetchHumanApi(settingsRef, `/v1/human/workflows/runs/${encodeURIComponent(lastRunId)}/cancel`, { method: 'POST', body: { reason: '桌面挂件已关闭或取消' } }).catch(() => {});
        };
        if (caller.desktop) sseAbort.signal.addEventListener('abort', cancelBackendIfDesktop, { once: true });

        try {
            const settings = await readAppSettings();
            settingsRef = settings;

            const res = await fetchHumanApi(settings, `/v1/human/workflows/${encodeURIComponent(workflowId)}/run`, {
                method: 'POST',
                headers: { Accept: 'text/event-stream' },
                body: {
                    stream: true,
                    inputs: isPlainObject(payload.inputs) ? payload.inputs : {},
                    pinnedSteps: isPlainObject(payload.pinnedSteps) ? payload.pinnedSteps : {},
                    ...(isPlainObject(payload.definition) ? { definition: payload.definition } : {}),
                    maid: payload.maid || settings.userName || 'Human'
                },
                signal: sseAbort.signal
            });

            if (!res.ok) {
                const errJson = await res.json().catch(() => ({}));
                return { success: false, error: errJson.error || `HTTP ${res.status}`, errors: errJson.errors };
            }

            let finalPacket = null;
            let streamReadError = null;
            await pumpSseResponse(res, (rawPacket) => {
                if (rawPacket?.runId && typeof rawPacket.runId === 'string') {
                    lastRunId = rawPacket.runId;
                    if (sseAbort.signal.aborted) cancelBackendIfDesktop();
                }
                if (finalPacket) {
                    // First terminal frame wins; ignore duplicate trailing terminal packets
                    return;
                }
                const isTerminal = rawPacket?.event === 'run.finished' || rawPacket?.event === 'run.error';
                const packet = isTerminal
                    ? normalizeTerminalWorkflowPacket(rawPacket, lastRunId)
                    : rawPacket;
                if (isTerminal) {
                    finalPacket = packet;
                }
                if (!sender?.isDestroyed?.()) {
                    sender?.send?.('ht:workflow-event', payload?.requestId ? { ...packet, _requestId: payload.requestId } : packet);
                }
            }).catch((err) => {
                if (err?.name !== 'AbortError' && !sseAbort.signal.aborted) {
                    streamReadError = err;
                }
            });
            if (sseAbort.signal.aborted) cancelBackendIfDesktop();

            if (finalPacket) {
                if (finalPacket.event === 'run.finished' && finalPacket.ok === true && finalPacket.status === 'succeeded') {
                    return {
                        success: true,
                        status: 'succeeded',
                        runId: finalPacket.runId || lastRunId,
                        persisted: finalPacket.persisted ?? true,
                        ...(finalPacket.persistError ? { persistError: finalPacket.persistError } : {}),
                        disconnected: false,
                        finalPacket
                    };
                }
                return {
                    success: false,
                    status: finalPacket.status || 'failed',
                    runId: finalPacket.runId || lastRunId,
                    persisted: finalPacket.persisted ?? null,
                    ...(finalPacket.persistError ? { persistError: finalPacket.persistError } : {}),
                    disconnected: Boolean(sseAbort.signal.aborted),
                    error: finalPacket.error || 'Workflow execution failed',
                    ...(Array.isArray(finalPacket.errors) ? { errors: finalPacket.errors } : {}),
                    finalPacket
                };
            }

            if (sseAbort.signal.aborted) {
                return {
                    success: false,
                    status: 'disconnected',
                    runId: lastRunId,
                    disconnected: true,
                    error: 'SSE view stream disconnected',
                    finalPacket: null
                };
            }

            // Unified terminal confirmation on both premature EOF and mid-stream network read errors when runId is known
            if (lastRunId) {
                try {
                    const snapRes = await fetchHumanApi(settings, `/v1/human/workflows/runs/${encodeURIComponent(lastRunId)}`, { method: 'GET' });
                    if (snapRes?.ok) {
                        const snap = await snapRes.json();
                        if (snap?.status === 'succeeded') {
                            const recoveredPacket = {
                                event: 'run.finished',
                                ok: true,
                                status: 'succeeded',
                                runId: lastRunId,
                                durationMs: snap.durationMs ?? null,
                                persisted: snap.persisted ?? true,
                                outputs: snap.outputs
                            };
                            return {
                                success: true,
                                status: 'succeeded',
                                runId: lastRunId,
                                disconnected: false,
                                recoveredFromSnapshot: true,
                                recoveredSnapshot: snap,
                                finalPacket: recoveredPacket
                            };
                        }
                        if (snap?.status === 'failed' || snap?.status === 'cancelled') {
                            return {
                                success: false,
                                status: snap.status,
                                runId: lastRunId,
                                disconnected: false,
                                recoveredFromSnapshot: true,
                                recoveredSnapshot: snap,
                                error: snap.error || `Workflow ${snap.status}`,
                                finalPacket: null
                            };
                        }
                        if (snap?.status === 'running') {
                            return {
                                success: false,
                                status: 'incomplete',
                                runId: lastRunId,
                                disconnected: false,
                                recoveredSnapshot: snap,
                                error: streamReadError
                                    ? `SSE stream interrupted (${streamReadError.message}); workflow still running`
                                    : 'SSE stream ended without terminal run.finished frame',
                                finalPacket: null
                            };
                        }
                    }
                } catch {
                    // Fall through to streamReadError or incomplete status when snapshot probe fails
                }
            }

            if (streamReadError) {
                return {
                    success: false,
                    status: 'failed',
                    runId: lastRunId,
                    disconnected: false,
                    error: streamReadError.message || 'SSE stream read error',
                    finalPacket: null
                };
            }

            return {
                success: false,
                status: 'incomplete',
                runId: lastRunId,
                disconnected: false,
                error: 'SSE stream ended without terminal run.finished frame',
                finalPacket: null
            };
        } catch (err) {
            if (sseAbort.signal.aborted) cancelBackendIfDesktop();
            return {
                success: false,
                status: sseAbort.signal.aborted ? 'disconnected' : 'failed',
                disconnected: Boolean(sseAbort.signal.aborted),
                error: err.message
            };
        } finally {
            doneTask?.();
            if (typeof sender?.removeListener === 'function') {
                sender.removeListener('destroyed', onDestroyed);
            }
        }
    });

    // 9. ComfyUI Extension Drawer IPC Handlers
    ipcMain.handle('comfyui:get-config', async () => {
        try {
            const { configPath } = await ensureComfyPaths();
            if (!await fs.pathExists(configPath)) {
                return {
                    success: true,
                    data: {
                        serverUrl: 'http://localhost:8188',
                        apiKey: '',
                        workflow: 'text2img_basic',
                        defaultModel: 'sd_xl_base_1.0.safetensors',
                        defaultWidth: 1024,
                        defaultHeight: 1024,
                        defaultSteps: 30,
                        defaultCfg: 7.5,
                        defaultSampler: 'dpmpp_2m',
                        defaultScheduler: 'normal',
                        defaultSeed: -1,
                        defaultBatchSize: 1,
                        defaultDenoise: 1.0,
                        negativePrompt: 'lowres, bad anatomy, bad hands, text, error',
                        qualityTags: 'masterpiece, best quality, high resolution',
                        loras: []
                    }
                };
            }
            return { success: true, data: await fs.readJson(configPath) };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('comfyui:save-config', async (_event, config) => {
        try {
            const { configPath } = await ensureComfyPaths();
            await fs.writeJson(configPath, config, { spaces: 2 });
            return { success: true, path: configPath };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('comfyui:get-workflows', async () => {
        try {
            const { workflowsPath } = await ensureComfyPaths();
            const files = await fs.readdir(workflowsPath);
            const workflows = [];
            for (const file of files) {
                if (!file.endsWith('.json')) continue;
                const name = path.basename(file, '.json');
                const stat = await fs.stat(path.join(workflowsPath, file));
                workflows.push({ name, displayName: name, size: stat.size, modified: stat.mtime });
            }
            return { success: true, workflows };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('comfyui:read-workflow', async (_event, { name } = {}) => {
        try {
            if (!VALID_WORKFLOW_FILENAME_RE.test(String(name || ''))) throw new Error('Invalid workflow name');
            const { workflowsPath } = await ensureComfyPaths();
            const data = await fs.readJson(path.join(workflowsPath, `${name}.json`));
            return { success: true, data };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('comfyui:save-workflow', async (_event, { name, data } = {}) => {
        try {
            if (!VALID_WORKFLOW_FILENAME_RE.test(String(name || ''))) throw new Error('Invalid workflow name');
            const { workflowsPath } = await ensureComfyPaths();
            const filePath = path.join(workflowsPath, `${name}.json`);
            await fs.writeJson(filePath, typeof data === 'string' ? JSON.parse(data) : data, { spaces: 2 });
            const win = state.getToolboxWindow?.();
            if (win && !win.isDestroyed()) win.webContents.send('comfyui:workflows-changed');
            return { success: true, path: filePath };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('comfyui:delete-workflow', async (_event, { name } = {}) => {
        try {
            if (!VALID_WORKFLOW_FILENAME_RE.test(String(name || ''))) throw new Error('Invalid workflow name');
            const { workflowsPath } = await ensureComfyPaths();
            await fs.unlink(path.join(workflowsPath, `${name}.json`));
            const win = state.getToolboxWindow?.();
            if (win && !win.isDestroyed()) win.webContents.send('comfyui:workflows-changed');
            return { success: true };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('comfyui:get-plugin-path', async () => {
        try {
            if (!state.pathResolver) state.pathResolver = new PathResolver();
            return { success: true, path: await state.pathResolver.getPluginPath() };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('import-and-convert-workflow', async (_event, workflowData, workflowName) => {
        try {
            if (!VALID_WORKFLOW_FILENAME_RE.test(String(workflowName || ''))) {
                throw new Error('无效的工作流名称（仅限字母、数字、下划线与连字符）');
            }
            const parsed = typeof workflowData === 'string' ? JSON.parse(workflowData) : workflowData;
            const { workflowsPath } = await ensureComfyPaths();
            const toolboxPath = await state.pathResolver.findVCPToolBoxPath();
            const WorkflowTemplateProcessor = require(path.join(toolboxPath, 'Plugin', 'ComfyUIGen', 'WorkflowTemplateProcessor.js'));
            const processor = new WorkflowTemplateProcessor();
            const template = processor.convertToTemplate(parsed);
            const metadata = template._template_metadata || {};
            delete template._template_metadata;
            const workflowFile = path.join(workflowsPath, `${workflowName}.json`);
            await fs.writeJson(workflowFile, template, { spaces: 2 });
            const win = state.getToolboxWindow?.();
            if (win && !win.isDestroyed()) win.webContents.send('comfyui:workflows-changed');
            return { success: true, path: workflowFile, metadata };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('validate-workflow-template', async (_event, workflowData) => {
        try {
            const parsed = typeof workflowData === 'string' ? JSON.parse(workflowData) : workflowData;
            await ensureComfyPaths();
            const toolboxPath = await state.pathResolver.findVCPToolBoxPath();
            const WorkflowTemplateProcessor = require(path.join(toolboxPath, 'Plugin', 'ComfyUIGen', 'WorkflowTemplateProcessor.js'));
            const processor = new WorkflowTemplateProcessor();
            return { success: true, validation: processor.validateTemplate(parsed) };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });
}

function normalizeTerminalWorkflowPacket(packet, fallbackRunId = null) {
    if (!packet || typeof packet !== 'object') return packet;
    const resolvedRunId = (typeof packet.runId === 'string' && packet.runId) ? packet.runId : (fallbackRunId || undefined);
    if (packet.event === 'run.error') {
        const errorMsg = packet.error || (Array.isArray(packet.errors) && packet.errors.length ? packet.errors.join('; ') : 'Workflow error');
        return {
            ...packet,
            ...(resolvedRunId ? { runId: resolvedRunId } : {}),
            ok: false,
            status: 'failed',
            error: errorMsg
        };
    }
    if (packet.event !== 'run.finished') return packet;

    const rawStatus = typeof packet.status === 'string' && packet.status.trim()
        ? packet.status.trim()
        : (packet.ok === true ? 'succeeded' : 'failed');
    const isCoherentSuccess = packet.ok === true && rawStatus === 'succeeded';
    if (isCoherentSuccess) {
        return {
            ...packet,
            ...(resolvedRunId ? { runId: resolvedRunId } : {}),
            ok: true,
            status: 'succeeded'
        };
    }

    const resolvedStatus = rawStatus === 'succeeded' ? 'failed' : rawStatus;
    const resolvedError = packet.error || (
        Array.isArray(packet.errors) && packet.errors.length
            ? packet.errors.join('; ')
            : (resolvedStatus === 'cancelled' ? 'Workflow cancelled' : 'Workflow execution failed')
    );
    return {
        ...packet,
        ...(resolvedRunId ? { runId: resolvedRunId } : {}),
        ok: false,
        status: resolvedStatus,
        error: resolvedError
    };
}

module.exports = {
    initialize,
    loadWorkflowDef,
    fallbackNormalizeEnvelope,
    pumpSseResponse,
    normalizeTerminalWorkflowPacket
};
