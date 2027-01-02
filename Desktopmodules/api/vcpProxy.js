/**
 * VCPdesktop - vcpAPI 代理层模块
 * 负责：凭据管理、后端 API 代理 fetch、OpenAI 兼容 chat completion post、widget 脚本安全访问后端
 */

'use strict';

(function () {
    const desktopApi = window.desktopAPI || window.electronAPI;
    let _vcpCredentials = null; // 缓存凭据（admin API: Basic Auth）
    let _vcpApiCredentials = null; // 缓存凭据（VCP Chat API: Bearer Token）
    let _seq = 0;

    function withTask(prefix, options, runtime, fn) {
        const requestId = `${prefix}_${Date.now()}_${++_seq}`;
        let settled = false;
        runtime?.onBusyChange?.(1);
        const cancel = () => { if (!settled) { settled = true; try { desktopApi?.desktopTaskCancel?.(requestId); } catch { /* ignore */ } } };
        const owned = runtime?.scope?.active && runtime.scope.own ? runtime.scope.own(cancel, `ipc:${requestId}`, 'ipc-task') : null;
        const sig = options?.signal;
        if (sig) { if (sig.aborted) cancel(); else sig.addEventListener('abort', cancel, { once: true }); }
        return Promise.resolve().then(() => fn(requestId)).finally(() => {
            settled = true;
            if (sig) { try { sig.removeEventListener('abort', cancel); } catch { /* ignore */ } }
            if (owned?.forget) { try { owned.forget(); } catch { /* ignore */ } }
            runtime?.onBusyChange?.(-1);
        });
    }
    const cleanOpts = (o) => { if (!o || typeof o !== 'object') return {}; const c = { ...o }; delete c.signal; delete c.onEvent; return c; };

    /**
     * 初始化 vcpAPI 凭据
     * @returns {Promise<boolean>} 是否初始化成功
     */
    async function initVcpApi() {
        if (!desktopApi?.desktopGetCredentials) {
            console.warn('[VCPdesktop] desktopGetCredentials not available');
            return false;
        }
        try {
            const result = await desktopApi.desktopGetCredentials();
            if (result?.success && result.apiBaseUrl) {
                _vcpCredentials = {
                    apiBaseUrl: result.apiBaseUrl,
                    hasToolAuth: Boolean(result.hasToolAuth),
                };
                console.log('[VCPdesktop] vcpAPI credentials loaded, base:', _vcpCredentials.apiBaseUrl);

                // 加载 VCP Chat API 凭据（Bearer Token 方式，用于 OpenAI 兼容接口）
                if (result.vcpChatUrl && result.hasChatAuth) {
                    _vcpApiCredentials = {
                        vcpChatUrl: result.vcpChatUrl,
                        // 可选，来自 AppData/settings.json 的 desktopWidgetModel
                        defaultModel: typeof result.desktopWidgetModel === 'string' ? result.desktopWidgetModel : '',
                    };
                    console.log('[VCPdesktop] VCP Chat API credentials loaded');
                } else {
                    _vcpApiCredentials = null;
                    console.warn('[VCPdesktop] VCP Chat API credentials not available (vcpChatUrl or vcpApiKey missing)');
                }

                return true;
            } else {
                _vcpCredentials = null; _vcpApiCredentials = null;
                console.warn('[VCPdesktop] vcpAPI credentials not available');
                return false;
            }
        } catch (err) {
            console.error('[VCPdesktop] Failed to load vcpAPI credentials:', err);
            return false;
        }
    }

    /**
     * vcpAPI 代理 fetch（Admin API，Basic Auth）
     * widget 脚本中通过 vcpAPI.fetch('/admin_api/weather') 调用
     * @param {string} endpoint - API 端点路径
     * @param {object} [options] - fetch 选项
     * @returns {Promise<any>} JSON 响应
     */
    async function proxyFetch(endpoint, options = {}, runtime = {}) {
        if (!desktopApi?.desktopProxyFetch) throw new Error('desktopProxyFetch not available');
        return withTask('pf', options, runtime, async (requestId) => {
            const res = await desktopApi.desktopProxyFetch(endpoint, { ...cleanOpts(options), widgetId: runtime.widgetId, trustedHost: Boolean(runtime.trustedHost), requestId });
            if (!res?.success) throw new Error(res?.error || `Proxy fetch failed: ${endpoint}`);
            return res.data;
        });
    }

    /**
     * VCP API Post - 标准 OpenAI 兼容 chat completion 请求
     *
     * 这是一个安全的代理方法：widget 脚本无需知道真实的 URL 和 API Key，
     * 只需传入 messages 数组和可选的模型配置即可完成 AI 请求。
     *
     * @param {Array<{role: string, content: string}>} messages - 消息数组（OpenAI 格式）
     * @param {object} [options] - 可选配置
     * @param {string} [options.model] - 模型名称（如 'gemini-2.5-flash-preview'）
     * @param {number} [options.temperature] - 温度参数（0-2）
     * @param {number} [options.max_tokens] - 最大输出 token 数
     * @param {boolean} [options.stream=false] - 是否使用流式输出（当前仅支持非流式）
     * @returns {Promise<{success: boolean, content?: string, usage?: object, raw?: object, error?: string}>}
     *   - success: 请求是否成功
     *   - content: AI 回复的文本内容（成功时）
     *   - usage: token 使用统计（成功时，如果后端返回）
     *   - raw: 原始响应对象（成功时）
     *   - error: 错误信息（失败时）
     */
    async function vcpPost(messages, options = {}, runtime = {}) {
        if (!desktopApi?.desktopProxyPost) return { success: false, error: 'desktopProxyPost not available' };
        return withTask('pp', options, runtime, async (requestId) => {
            const res = await desktopApi.desktopProxyPost(messages, { ...cleanOpts(options), widgetId: runtime.widgetId, trustedHost: Boolean(runtime.trustedHost), requestId });
            return res?.success ? { success: true, content: res.content || '', usage: res.usage || null, raw: res.raw ?? null } : { success: false, error: res?.error || 'VCP post failed', ...(res?.code ? { code: res.code } : {}) };
        }).catch(err => ({ success: false, error: err.message }));
    }

    function toolExecute(toolName, args = {}, options = {}, runtime = {}) {
        const exec = desktopApi?.htExecuteTool || desktopApi?.desktopToolExecute;
        if (!exec) return Promise.resolve({ ok: false, success: false, status: 'failed', text: 'htExecuteTool unavailable', data: null, media: [] });
        return withTask('wt', options, runtime, async (requestId) => {
            const res = await exec({ widgetId: runtime.widgetId || undefined, toolName, args: (args && typeof args === 'object') ? args : {}, requestId });
            return res?.normalized ? { ...res.normalized, success: Boolean(res.success), ...(res.code ? { code: res.code } : {}), ...(res.error ? { error: res.error } : {}) } : { ok: Boolean(res?.success), success: Boolean(res?.success), status: res?.success ? 'succeeded' : 'failed', text: res?.error || '', data: res?.raw ?? null, media: [], ...(res?.code ? { code: res.code } : {}) };
        }).catch(err => ({ ok: false, success: false, status: 'failed', text: err.message, error: err.message, data: null, media: [] }));
    }

    function workflowRun(idOrDef, inputs = {}, options = {}, runtime = {}) {
        const startWf = desktopApi?.htStartWorkflowRun || desktopApi?.desktopWorkflowRun;
        if (!startWf) return Promise.resolve({ success: false, status: 'failed', error: 'htStartWorkflowRun unavailable' });
        return withTask('wwf', options, runtime, async (requestId) => {
            const sub = desktopApi?.onHtWorkflowEvent || desktopApi?.onDesktopWorkflowEvent, isId = typeof idOrDef === 'string';
            const unsub = (typeof options?.onEvent === 'function' && typeof sub === 'function') ? sub((e) => { const p = e?.packet && e?.requestId ? (e.requestId === requestId ? e.packet : null) : (e?._requestId === requestId ? e : null); if (p) { try { options.onEvent(p); } catch { /* ignore */ } } }) : null;
            try { return await startWf({ widgetId: runtime.widgetId || undefined, workflowId: isId ? idOrDef : '_inline', ...(isId ? {} : { definition: idOrDef?.definition || idOrDef }), inputs: (inputs && typeof inputs === 'object') ? inputs : {}, pinnedSteps: options?.pinnedSteps, maid: options?.maid, requestId }); }
            finally { if (typeof unsub === 'function') { try { unsub(); } catch { /* ignore */ } } }
        }).catch(err => ({ success: false, status: 'failed', error: err.message }));
    }

    async function toolSchema(toolName = null, options = {}) {
        const res = await (desktopApi?.desktopToolCatalog || desktopApi?.htFetchCatalog)?.(Boolean(options?.forceRefresh));
        if (!res?.success) return null;
        const t = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
        return t ? ((res.data?.tools || res.data?.items || []).find(i => String(i?.name || i?.id || '').toLowerCase() === t) || null) : (res.data || null);
    }

    function recordsQuery(query = {}, options = {}, runtime = {}) {
        return withTask('wrec', options, runtime, async (requestId) => {
            const recId = typeof query === 'string' ? query.trim() : (typeof query?.recordId === 'string' ? query.recordId.trim() : '');
            const getDet = desktopApi?.desktopGetRecordDetail || desktopApi?.htGetRecordDetail, qryRec = desktopApi?.desktopQueryRecords || desktopApi?.htQueryRecords;
            return (recId && getDet) ? getDet(recId, { widgetId: runtime.widgetId || undefined, requestId }) : (qryRec ? qryRec({ ...(typeof query === 'object' ? query : {}), widgetId: runtime.widgetId || undefined, requestId }) : { success: false, error: 'recordsQuery unavailable' });
        });
    }

    function cdsRead(payload = {}, options = {}, runtime = {}) {
        if (!desktopApi?.desktopCdsRead) return Promise.resolve({ success: false, error: 'desktopCdsRead unavailable' });
        return withTask('wcds', options, runtime, (requestId) => desktopApi.desktopCdsRead({ ...(payload || {}), widgetId: runtime.widgetId || undefined, requestId }));
    }

    function makeCdsApi(getRuntime) {
        const fn = (p, o) => cdsRead(p, o, getRuntime());
        fn.topics = (o) => cdsRead({ op: 'topics' }, o, getRuntime());
        fn.messages = (p, o) => cdsRead({ ...(p || {}), op: 'messages' }, o, getRuntime());
        fn.bookmarks = (p, o) => cdsRead({ ...(p || {}), op: 'bookmarks' }, o, getRuntime());
        fn.memories = (a, b, c) => (typeof a === 'string' && typeof b === 'string') ? cdsRead({ op: 'memories', maid: a, query: b }, c, getRuntime()) : cdsRead({ ...(a || {}), op: 'memories' }, b, getRuntime());
        return Object.freeze(fn);
    }

    function createScopedVcpApi(getRuntime = () => ({})) {
        const rt = () => (typeof getRuntime === 'function' ? getRuntime() : (getRuntime || {}));
        return Object.freeze({ fetch: (ep, o) => proxyFetch(ep, o, rt()), post: (m, o) => vcpPost(m, o, rt()), weather: (o) => proxyFetch('/admin_api/weather', o, rt()), tool: (n, a, o) => toolExecute(n, a, o, rt()), workflow: (w, i, o) => workflowRun(w, i, o, rt()), schema: (n, o) => toolSchema(n, o), records: (q, o) => recordsQuery(q, o, rt()), cds: makeCdsApi(rt) });
    }

    /**
     * 检查凭据是否已加载
     * @returns {boolean}
     */
    function hasCredentials() {
        return _vcpCredentials !== null;
    }

    /**
     * 检查 VCP Chat API 凭据是否已加载
     * @returns {boolean}
     */
    function hasChatCredentials() {
        return _vcpApiCredentials !== null;
    }

    function hasToolCredentials() {
        return Boolean(_vcpCredentials?.hasToolAuth);
    }

    /**
     * 获取 API 基础 URL
     * @returns {string|null}
     */
    function getBaseUrl() {
        return _vcpCredentials?.apiBaseUrl || null;
    }

    // 挂载全局代理函数供 widget 脚本沙箱内调用
    window.__vcpProxyFetch = proxyFetch;
    window.__vcpProxyPost = vcpPost;
    window.__vcpCreateScopedApi = createScopedVcpApi;

    // ============================================================
    // 导出
    // ============================================================
    window.VCPDesktop = window.VCPDesktop || {};
    window.VCPDesktop.vcpApi = {
        init: initVcpApi,
        fetch: proxyFetch,
        post: vcpPost,
        tool: (n, a, o) => toolExecute(n, a, o),
        workflow: (w, i, o) => workflowRun(w, i, o),
        schema: toolSchema,
        records: (q, o) => recordsQuery(q, o),
        cds: makeCdsApi(() => ({})),
        createScoped: createScopedVcpApi,
        hasCredentials,
        hasChatCredentials,
        hasToolCredentials,
        getBaseUrl,
    };

})();
