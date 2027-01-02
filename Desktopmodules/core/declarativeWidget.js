// Desktopmodules/core/declarativeWidget.js — 零复制装配 HumanToolBox (SchemaForm + ResultSurface/V6) + residency + selectDormantViews
import { buildSchemaForm } from '../../VCPHumanToolBox/renderer_modules/schema-form-builder.js';
import { createToolboxResultSurface, openRecordInspectorModal } from '../../VCPHumanToolBox/renderer_modules/result-surface.js';
import { selectDormantViews } from '../../modules/ui-system/side-pane/side-pane-dormancy.js';

export const DORMANCY_DEFAULTS = Object.freeze({ hiddenMs: 5 * 60_000, maxResident: 12 });
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const CARD_CSS = `:host{display:block;width:100%;height:100%;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--ht-bg:rgba(15,23,42,.88);--ht-surface:rgba(30,41,59,.72);--ht-surface-2:rgba(51,65,85,.55);--ht-border:rgba(148,163,184,.2);--ht-text:#f1f5f9;--ht-text-muted:#94a3b8;--ht-accent:#14b8a6;--ht-accent-hover:#0d9488;--ht-danger:#f43f5e;--ht-radius:8px}.vcp-decl-card{display:flex;flex-direction:column;min-height:140px;height:100%;box-sizing:border-box;background:rgba(15,23,42,.76);border:1px solid rgba(148,163,184,.18);border-radius:10px;overflow:hidden}.vcp-decl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 11px;background:rgba(30,41,59,.68);border-bottom:1px solid rgba(148,163,184,.14);font-size:12px}.vcp-decl-title{font-weight:600;color:#f8fafc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.vcp-decl-badge{font-size:10.5px;padding:1px 6px;border-radius:999px;background:rgba(20,184,166,.16);color:#5eead4;border:1px solid rgba(20,184,166,.32)}.vcp-decl-actions{display:flex;align-items:center;gap:5px}.vcp-decl-btn{appearance:none;border:1px solid rgba(148,163,184,.22);background:rgba(51,65,85,.45);color:#e2e8f0;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer}.vcp-decl-btn:hover{background:rgba(51,65,85,.8);border-color:rgba(94,234,212,.45)}.vcp-decl-drawer{padding:9px 11px;border-bottom:1px solid rgba(148,163,184,.14);background:rgba(15,23,42,.45)}.vcp-decl-drawer.collapsed{display:none}.vcp-decl-body{padding:9px 11px;flex:1;overflow:auto}.vcp-decl-dormant{padding:18px 12px;text-align:center;font-size:12px;color:#94a3b8;cursor:pointer}`;

export function extractValueByPath(source, pickPath) {
    if (source == null || typeof pickPath !== 'string' || !pickPath.trim()) return undefined;
    let cur = source;
    for (const seg of pickPath.trim().replace(/\[(\d+)\]/g, '.$1').split('.').map(s => s.trim()).filter(Boolean)) {
        if (cur == null || typeof cur !== 'object' || FORBIDDEN_KEYS.has(seg) || !Object.hasOwn(cur, seg)) return undefined;
        cur = cur[seg];
    }
    return cur;
}

function projectEditableSpec(cmdSpec, editable) {
    if (!Array.isArray(editable)) return cmdSpec;
    const allow = new Set(editable.map(String)), s = isObj(cmdSpec?.parametersSchema) ? cmdSpec.parametersSchema : {};
    return { ...cmdSpec, parametersSchema: { ...s, type: 'object', properties: Object.fromEntries(Object.entries(s.properties || {}).filter(([k]) => allow.has(k))), required: (s.required || []).filter(k => allow.has(k)) } };
}
function workflowToCmdSpec(def = {}) {
    const raw = def.inputsSchema || def.inputs || {}, properties = {}, required = [];
    if (isObj(raw.properties)) { Object.assign(properties, raw.properties); if (Array.isArray(raw.required)) required.push(...raw.required); }
    else if (isObj(raw)) for (const [k, v] of Object.entries(raw)) { properties[k] = isObj(v) ? v : { type: 'string', default: v }; if (isObj(v) && v.required) required.push(k); }
    return { id: def.id || 'workflow', commandIdentifier: '', parametersSchema: { type: 'object', properties, required } };
}
function formatCdsEnvelope(op, res) {
    if (!res || res.success === false) return { ok: false, status: 'failed', text: res?.error || 'CDS 查询失败', data: res?.data ?? null, media: [] };
    const data = res.data;
    const text = op === 'memories' ? (data?.formattedResult?.trim() || `检索到 ${(data?.windows || []).length} 段记忆窗口。`)
        : op === 'messages' ? ((data?.messages || []).slice(-10).map(m => `- **${m.role}**: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 140)}`).join('\n') || '当前话题暂无消息。')
        : op === 'bookmarks' ? (Object.entries(isObj(data?.marks) ? data.marks : {}).map(([id, c]) => `- \`${id}\` · ${c}`).join('\n') || '暂无楼层书签。') : '';
    return { ok: true, status: 'succeeded', text, data, media: [] };
}

export function mountDeclarativeWidget(widgetData, rawSpec, scopedVcpApi) {
    const spec = isObj(rawSpec) ? rawSpec : {}, doc = widgetData.element?.ownerDocument || document, shadowRoot = widgetData.shadowRoot;
    if (doc.defaultView?.VCPDesktop) doc.defaultView.VCPDesktop.dormancy ||= { evaluate: evaluateDesktopDormancy, selectDormantViews, DORMANCY_DEFAULTS };
    if (shadowRoot && !shadowRoot.querySelector('style[data-vcp-decl-style="1"]')) {
        for (const href of ['../styles/messageRenderer.css', '../vendor/atom-one-dark.min.css', '../vendor/katex.min.css', '../VCPHumanToolBox/style.css']) shadowRoot.appendChild(Object.assign(doc.createElement('link'), { rel: 'stylesheet', href }));
        const st = doc.createElement('style'); st.dataset.vcpDeclStyle = '1'; st.textContent = CARD_CSS; shadowRoot.appendChild(st);
    }
    const toolName = String(spec.tool || spec.toolName || '').trim(), workflowId = String(spec.workflowId || '').trim();
    const workflowDef = isObj(spec.workflowDef) ? spec.workflowDef : null, cdsCfg = isObj(spec.cds) ? spec.cds : null;
    const mode = (workflowId || workflowDef) ? 'workflow' : (cdsCfg?.op ? 'cds' : 'tool'), refreshSec = Number(spec.refreshSec) > 0 ? Math.max(5, Math.round(Number(spec.refreshSec))) : 0;
    const presetArgs = { ...(isObj(spec.args) ? spec.args : {}), ...(spec.command && spec.args?.command === undefined ? { command: String(spec.command).trim() } : {}) };
    widgetData.contentContainer.innerHTML = `<div class="vcp-decl-card"><div class="vcp-decl-head"><div style="display:flex;align-items:center;gap:6px;min-width:0"><span class="vcp-decl-title"></span><span class="vcp-decl-badge"></span></div><div class="vcp-decl-actions"><button type="button" class="vcp-decl-btn">参数</button><button type="button" class="vcp-decl-btn">↻</button></div></div><div class="vcp-decl-drawer collapsed"></div><div class="vcp-decl-body"></div></div>`;
    const card = widgetData.contentContainer.firstElementChild, badge = card.querySelector('.vcp-decl-badge'), [drawerBtn, runBtn] = card.querySelectorAll('.vcp-decl-btn'), drawerHost = card.querySelector('.vcp-decl-drawer'), bodyHost = card.querySelector('.vcp-decl-body');
    card.querySelector('.vcp-decl-title').textContent = String(spec.title || toolName || workflowId || workflowDef?.name || `CDS · ${cdsCfg?.op || ''}` || '声明式组件');
    badge.textContent = refreshSec ? `${refreshSec}s` : mode.toUpperCase();
    const recordApi = { htGetRecordDetail: (id) => scopedVcpApi.records(id) }, newSurface = () => createToolboxResultSurface(bodyHost, { api: recordApi, onOpenRecord: (id) => openRecordInspectorModal(id, { api: recordApi }) });
    let resultSurface = newSurface(), formCtrl = null, currentArgs = { ...presetArgs }, lastEnvelope = null, lastMs = 0, timerId = null, disposed = false;
    const clearPoll = () => { if (timerId != null) { (widgetData._clock?.clear || clearInterval)(timerId); timerId = null; } };
    const startPoll = () => {
        clearPoll(); if (!refreshSec || disposed || widgetData._dormant) return;
        const setIv = widgetData._clock?.setInterval ? widgetData._clock.setInterval.bind(widgetData._clock) : setInterval;
        timerId = setIv(() => { if (!disposed && !widgetData._dormant && !widgetData._pausedByHost && !(widgetData._inFlightCount > 0)) void execute(currentArgs, true); }, refreshSec * 1000);
    };
    async function execute(overrideArgs = null, silent = false) {
        if (disposed) return null;
        if (widgetData._dormant) rehydrate();
        const merged = { ...presetArgs, ...(isObj(overrideArgs) ? overrideArgs : currentArgs) };
        if (Array.isArray(spec.editable)) for (const [k, v] of Object.entries(presetArgs)) if (!spec.editable.includes(k)) merged[k] = v;
        currentArgs = merged;
        if (!silent) resultSurface?.showLoading?.(`正在运行 ${toolName || workflowId || cdsCfg?.op || '任务'}…`);
        runBtn.disabled = true; formCtrl?.setBusy?.(true);
        const t0 = Date.now();
        try {
            let env;
            if (mode === 'workflow') {
                const wfOut = await scopedVcpApi.workflow(workflowDef || workflowId, merged, { onEvent: (p) => { if (!disposed && p?.stepId) badge.textContent = p.stepId; } }), fp = wfOut?.finalPacket || wfOut;
                env = { ok: Boolean(wfOut?.success ?? fp?.ok), status: fp?.status || (wfOut?.success ? 'succeeded' : 'failed'), text: fp?.error || (fp?.outputs ? JSON.stringify(fp.outputs, null, 2) : ''), data: fp?.outputs ?? fp ?? null, media: fp?.media || [] };
            } else env = mode === 'cds' ? formatCdsEnvelope(cdsCfg.op, await scopedVcpApi.cds({ ...cdsCfg, ...merged })) : await scopedVcpApi.tool(toolName, merged);
            if (disposed) return null;
            if (typeof spec.pickPath === 'string' && spec.pickPath.trim() && env?.ok && env.data != null) {
                const picked = extractValueByPath(env.data, spec.pickPath);
                if (picked !== undefined) env = { ...env, data: picked, text: typeof picked === 'string' ? picked : JSON.stringify(picked, null, 2) };
            }
            lastEnvelope = env; lastMs = Date.now() - t0; badge.textContent = refreshSec ? `${refreshSec}s` : (env?.ok ? 'OK' : 'ERR');
            resultSurface?.renderEnvelope?.(env, { durationMs: lastMs }); window.VCPDesktop?.widget?.autoResize?.(widgetData);
            return env;
        } catch (err) {
            return (lastEnvelope = { ok: false, status: 'failed', text: err?.message || String(err), data: null, media: [] }, resultSurface?.renderEnvelope?.(lastEnvelope), lastEnvelope);
        } finally { if (!disposed) { runBtn.disabled = false; formCtrl?.setBusy?.(false); } }
    }
    drawerBtn.addEventListener('click', () => { drawerHost.classList.toggle('collapsed'); window.VCPDesktop?.widget?.autoResize?.(widgetData); });
    runBtn.addEventListener('click', async () => {
        if (formCtrl && !drawerHost.classList.contains('collapsed')) { try { return await execute(await formCtrl.collectArgs()); } catch (e) { return formCtrl.showError(e.message); } }
        await execute(currentArgs);
    });
    function dehydrate(reason = 'hidden') {
        if (disposed || widgetData._dormant) return;
        widgetData._dormant = true; clearPoll(); resultSurface?.dispose?.(); resultSurface = null;
        bodyHost.innerHTML = `<div class="vcp-decl-dormant">💤 已休眠释放渲染面 (${reason}) · 点击即刻唤醒</div>`;
        bodyHost.firstElementChild.addEventListener('click', () => rehydrate());
    }
    function rehydrate() {
        if (disposed || !widgetData._dormant) return;
        widgetData._dormant = false; bodyHost.innerHTML = ''; resultSurface = newSurface();
        if (lastEnvelope) resultSurface.renderEnvelope(lastEnvelope, { durationMs: lastMs }); else if (spec.autoRun !== false) void execute(currentArgs);
        startPoll();
    }
    (async () => {
        let cmdSpec = null;
        if (Array.isArray(spec.editable) && !spec.editable.length) drawerBtn.style.display = 'none';
        else if (mode === 'tool' && toolName) {
            const entry = await scopedVcpApi.schema(toolName).catch(() => null); if (disposed) return;
            const cmds = entry?.commands || [], rk = entry?.routeKey || 'command', t = String(spec.command || presetArgs[rk] || '').toLowerCase();
            cmdSpec = (t && cmds.find(c => String(c.commandIdentifier || c.id || '').toLowerCase() === t)) || cmds[0] || null;
        } else if (mode === 'workflow') {
            const wf = workflowDef || ((await scopedVcpApi.schema().catch(() => null))?.workflows || []).find(w => w.id === workflowId);
            if (disposed) return; if (wf) cmdSpec = workflowToCmdSpec(wf);
        } else drawerBtn.style.display = 'none';
        let missingReq = false;
        if (cmdSpec) {
            const proj = projectEditableSpec(cmdSpec, spec.editable), props = proj.parametersSchema?.properties || {};
            if (!Object.keys(props).length) drawerBtn.style.display = 'none';
            else {
                formCtrl = buildSchemaForm(drawerHost, proj, { toolName: toolName || workflowId || 'widget', injectImplicitMaid: false, initialDraft: currentArgs, onSubmit: (a) => execute(a) });
                missingReq = (proj.parametersSchema?.required || []).some(k => currentArgs[k] === undefined || currentArgs[k] === '');
                if (missingReq) drawerHost.classList.remove('collapsed');
            }
        }
        if (!disposed && spec.autoRun !== false && !missingReq) await execute(currentArgs);
        startPoll();
    })();
    return { execute, dehydrate, rehydrate, isDormant: () => Boolean(widgetData._dormant), dispose() { disposed = true; clearPoll(); resultSurface?.dispose?.(); resultSurface = null; } };
}

export function evaluateDesktopDormancy(options = {}) {
    const widgets = globalThis.window?.VCPDesktop?.state?.widgets;
    if (!widgets) return { release: [], woke: [], nextCheckAt: null };
    const now = Number.isFinite(options.now) ? options.now : Date.now(), docHidden = Boolean(globalThis.document?.hidden), candidates = [], woke = [];
    for (const [tabId, wd] of widgets.entries()) {
        const shown = !docHidden && !wd._pausedByHost;
        if (shown) { wd._lastShownAt = now; wd._hiddenSince = null; if (wd._dormant && wd._declarativeInstance?.rehydrate) { wd._declarativeInstance.rehydrate(); woke.push(tabId); } }
        else if (wd._hiddenSince == null) wd._hiddenSince = now;
        candidates.push({ tabId, shown, dormancy: wd._dormancyMode || (wd._declarativeSpec ? 'detach' : 'limit-only'), busy: (wd._inFlightCount || 0) > 0, otherTopic: false, hiddenSince: shown ? null : wd._hiddenSince, lastShownAt: wd._lastShownAt ?? wd._openedAt ?? 0, openedAt: wd._openedAt ?? 0 });
    }
    const plan = selectDormantViews(candidates, { ...DORMANCY_DEFAULTS, ...options, now });
    for (const item of plan.release) widgets.get(item.tabId)?._declarativeInstance?.dehydrate?.(item.reason);
    return { ...plan, woke };
}

if (typeof window !== 'undefined') {
    window.VCPDesktop = window.VCPDesktop || {};
    window.VCPDesktop.declarativeWidget = { mount: mountDeclarativeWidget, extractValueByPath };
    window.VCPDesktop.dormancy = { evaluate: evaluateDesktopDormancy, selectDormantViews, DORMANCY_DEFAULTS };
    document.addEventListener('visibilitychange', () => { if (!document.hidden) evaluateDesktopDormancy(); });
    setInterval(() => evaluateDesktopDormancy(), 30_000)?.unref?.();
    window.dispatchEvent(new CustomEvent('vcp-declarative-widget-ready'));
}
