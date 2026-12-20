// ProjectForgemodules/projectforge.js
// ProjectForge 施工图 GUI：多账本联邦观测器与跨库合流工作台。
// 主权库 (vchat) 原生读写回退；外部 MCP / 挂载账本 100% 物理只读观测，跨库回退安全落入主权守护工程。
/* global CodeMirror, bpGetViewMode, bpSetViewMode, renderBlueprintDynamic, bpCaptureScroll, bpRestoreScroll */
'use strict';

const api = window.utilityAPI || window.electronAPI;
const SIGNATURE_KEY = 'vcp-projectforge-signature';
const DIFF_WRAP_KEY = 'vcp-projectforge-diff-wrap';
const LEDGER_NAV_KEY = 'vcp-projectforge-ledger-nav';

const state = {
    ledgers: [],
    savedGroups: [],
    navValue: 'vchat',
    currentLedgerId: 'vchat',
    activeProjectLedgerId: 'vchat',
    subscribedExternalKey: null,
    ledgerEpoch: 0,
    projectEpoch: 0,
    nodeEpoch: 0,
    groupMode: false,
    selectedGroupMembers: new Map(), // "ledgerId::projectId" -> { ledgerId, projectId, name }
    activeGroupPayload: null,
    projects: [],
    currentId: null,
    detail: null,
    currentNode: null,
    diffView: null,
    diffWrap: localStorage.getItem(DIFF_WRAP_KEY) === '1',
};

const $ = id => document.getElementById(id);

// ============================ 工具 ============================

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function fmtTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function maidHtml(maid, kind) {
    if (maid) return `<span class="maid">@${escapeHtml(maid)}</span>`;
    return `<span class="maid none">${kind === 'external' ? '@外部' : '@未署名'}</span>`;
}

const KIND_LABEL = { edit: '编辑', create: '新建', remove: '删除', move: '移动', rollback: '回退', external: '外部修改' };
const TODO_LABEL = { pending: '待办', doing: '进行中', done: '完成', blocked: '阻塞' };
const STATUS_LABEL = { active: '施工中', review: '待验收', accepted: '已验收' };

async function call(promise) {
    const result = await promise;
    if (!result?.success) throw new Error(result?.error || '未知错误');
    return result.data;
}

let toastTimer = null;
function toast(message, type = 'info') {
    const el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.className = `toast ${type}`;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, type === 'error' ? 5000 : 2600);
}

function isPrimaryProject(project) {
    const lid = project?.ledgerId || state.currentLedgerId || 'vchat';
    return lid === 'vchat';
}

function statusBadge(project, interactive = false) {
    if (project.deleted_at) return '<span class="badge deleted">已删除</span>';
    const s = project.status || 'active';
    if (interactive && s === 'review' && isPrimaryProject(project) && !state.groupMode) {
        return `<button type="button" class="badge review project-accept" data-id="${escapeHtml(project.id)}" title="点击后再次确认，手动验收工程">待验收</button>`;
    }
    return `<span class="badge ${escapeHtml(s)}">${escapeHtml(STATUS_LABEL[s] || s)}</span>`;
}

function ledgerTagHtml(project, { forceShow = false } = {}) {
    const lid = project?.ledgerId || state.currentLedgerId || 'vchat';
    if (!forceShow && state.currentLedgerId !== 'all' && lid === 'vchat') return '';
    const badge = project?.ledgerBadge || (lid === 'vchat' ? 'VChat' : lid);
    const cls = lid === 'vchat' ? 'ledger-tag' : 'ledger-tag external';
    return `<span class="${cls}" title="账本：${escapeHtml(project?.ledgerLabel || lid)}">${escapeHtml(badge)}</span>`;
}

function opBadge(op) {
    return `<span class="badge op-${escapeHtml(op)}">${escapeHtml(op)}</span>`;
}

function progressBar(progress) {
    const pct = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;
    return `<div class="progress" title="Todo ${escapeHtml(progress?.text || '无')}"><span style="width:${pct}%"></span></div>`;
}

/** 报告来自 AI 生成的 markdown：渲染后剥离脚本与事件属性。 */
function renderMarkdownSafe(md) {
    const html = window.marked ? window.marked.parse(String(md || '')) : `<pre>${escapeHtml(md)}</pre>`;
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    doc.querySelectorAll('script, iframe, object, embed, style, link, meta').forEach(n => n.remove());
    doc.querySelectorAll('*').forEach(el => {
        for (const attr of [...el.attributes]) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on')) el.removeAttribute(attr.name);
            if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value)) el.removeAttribute(attr.name);
        }
    });
    return doc.body.firstChild.innerHTML;
}

function modeForPath(filePath) {
    const ext = String(filePath || '').split('.').pop().toLowerCase();
    const map = {
        js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
        ts: { name: 'javascript', typescript: true }, tsx: { name: 'javascript', typescript: true },
        json: { name: 'javascript', json: true },
        py: 'python', css: 'css', scss: 'css', less: 'css',
        html: 'htmlmixed', htm: 'htmlmixed', xml: 'xml', svg: 'xml', vue: 'htmlmixed',
        md: 'markdown', rs: 'rust', go: 'go',
        c: 'text/x-csrc', h: 'text/x-csrc', cpp: 'text/x-c++src', hpp: 'text/x-c++src',
        java: 'text/x-java', cs: 'text/x-csharp', kt: 'text/x-kotlin',
        sh: 'shell', bash: 'shell', ps1: 'shell', yml: 'yaml', yaml: 'yaml', sql: 'sql',
    };
    return map[ext] || 'text/plain';
}

function isLightTheme() {
    return document.body.classList.contains('light-theme');
}

function normalizeEol(text) {
    return String(text || '').replace(/\r\n?/g, '\n');
}

function countLines(text) {
    let n = 1;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
    return n;
}

const DIFF_FULL_RENDER_MAX_LINES = 1500;

function createDiffMergeView(container, { left, right, filePath }) {
    const lines = Math.max(countLines(left), countLines(right));
    return CodeMirror.MergeView(container, {
        origLeft: left,
        value: right,
        connect: 'align',
        mode: modeForPath(filePath),
        theme: isLightTheme() ? 'default' : 'material-darker',
        lineNumbers: true,
        readOnly: true,
        revertButtons: false,
        highlightDifferences: true,
        collapseIdentical: 4,
        lineWrapping: state.diffWrap,
        viewportMargin: lines <= DIFF_FULL_RENDER_MAX_LINES ? Infinity : 30,
        workTime: 16,
        workDelay: 50,
    });
}

function parseNodeRef(ref) {
    const m = /^([^/]+)\/([^/]+)\/n(\d+)$/.exec(String(ref || '').trim());
    if (!m) return null;
    return { ledgerId: m[1], projectId: m[2], nodeId: Number(m[3]) };
}

function parseBatchRef(ref) {
    const m = /^([^/]+)\/([^/]+)\/b(\d+)$/.exec(String(ref || '').trim());
    if (!m) return null;
    return { ledgerId: m[1], projectId: m[2], batchId: Number(m[3]) };
}

// ============================ 署名 ============================

function getSignature() {
    return $('signature-input').value.trim();
}

function syncSignatureChip() {
    $('signature-input').closest('.signature-chip').classList.toggle('missing', !getSignature());
}

async function initSignature() {
    let saved = localStorage.getItem(SIGNATURE_KEY) || '';
    if (!saved.trim()) {
        try {
            const settings = await api?.loadSettings?.();
            saved = typeof settings?.userName === 'string' ? settings.userName.trim() : '';
        } catch { saved = ''; }
    }
    $('signature-input').value = saved;
    syncSignatureChip();
    $('signature-input').addEventListener('input', () => {
        localStorage.setItem(SIGNATURE_KEY, getSignature());
        syncSignatureChip();
    });
}

// ============================ 多账本切换与带键订阅 ============================

let abortInlineConfirmRef = () => {};

function abortTransientModals() {
    abortInlineConfirmRef();
    if ($('confirm-modal') && !$('confirm-modal').hidden) {
        $('confirm-cancel')?.click?.();
        $('confirm-modal').hidden = true;
    }
    if ($('node-modal') && !$('node-modal').hidden) {
        closeNodeModal();
    }
}

function syncLedgerSubscription(ledgerId) {
    const targetKey = (!ledgerId || ledgerId === 'vchat') ? null : ledgerId;
    if (state.subscribedExternalKey === targetKey) return;
    if (state.subscribedExternalKey) {
        Promise.resolve(api?.unsubscribeMainState?.('project-forge.ledger', state.subscribedExternalKey)).catch(() => {});
        state.subscribedExternalKey = null;
    }
    if (targetKey) {
        Promise.resolve(api?.subscribeMainState?.('project-forge.ledger', targetKey)).catch(() => {});
        state.subscribedExternalKey = targetKey;
    }
}

async function refreshLedgerCatalog() {
    if (typeof api?.projectForgeListLedgers !== 'function') return;
    try {
        const [ledgers, groupOverlays] = await Promise.all([
            call(api.projectForgeListLedgers({ probe: true })),
            typeof api.projectForgeListOverlays === 'function'
                ? call(api.projectForgeListOverlays('project_group')).catch(() => [])
                : [],
        ]);
        state.ledgers = Array.isArray(ledgers) ? ledgers : [];
        state.savedGroups = (Array.isArray(groupOverlays) ? groupOverlays : [])
            .filter(item => item?.item_key && Array.isArray(item?.payload?.members) && item.payload.members.length);
        renderLedgerSelect();
        renderLedgerTierLine();
    } catch {
        // 兼容未升级后端
    }
}

function renderLedgerSelect() {
    const sel = $('ledger-select');
    if (!sel) return;
    const primary = state.ledgers.find(l => l.id === 'vchat');
    const externals = state.ledgers.filter(l => l.id !== 'vchat');
    const priCount = primary?.watermark?.activeProjectCount;
    const totalCount = state.ledgers.reduce((acc, l) => acc + (Number(l.watermark?.activeProjectCount) || 0), 0);

    let html = `<optgroup label="主权与全景">`;
    html += `<option value="vchat">🔵 VChat 主施工库${priCount != null ? ` (${priCount})` : ''}</option>`;
    if (externals.length) {
        html += `<option value="all">🌐 全景联邦 · 全部账本 (${totalCount})</option>`;
    }
    html += `</optgroup>`;

    if (externals.length) {
        html += `<optgroup label="外部 MCP / 挂载账本 (只读观测)">`;
        for (const l of externals) {
            const dot = !l.valid ? '⚠️' : (l.liveWriter ? '🟢' : '🟡');
            const cnt = l.watermark?.activeProjectCount;
            html += `<option value="${escapeHtml(l.id)}">${dot} ${escapeHtml(l.label)}${cnt != null ? ` (${cnt})` : ''}</option>`;
        }
        html += `</optgroup>`;
    }

    if (state.savedGroups.length) {
        html += `<optgroup label="已保存跨库联合编组">`;
        for (const g of state.savedGroups) {
            const name = g.payload?.name || g.item_key;
            html += `<option value="group:${escapeHtml(g.item_key)}">🧬 ${escapeHtml(name)} (${g.payload.members.length})</option>`;
        }
        html += `</optgroup>`;
    }

    sel.innerHTML = html;
    if ([...sel.options].some(o => o.value === state.navValue)) {
        sel.value = state.navValue;
    } else {
        state.navValue = 'vchat';
        state.currentLedgerId = 'vchat';
        sel.value = 'vchat';
    }
}

function renderLedgerTierLine() {
    const line = $('ledger-tier-line');
    const unmountBtn = $('ledger-unmount-btn');
    if (!line) return;

    if (state.navValue.startsWith('group:')) {
        if (unmountBtn) {
            unmountBtn.hidden = false;
            unmountBtn.title = '删除当前已保存的联合工程编组';
        }
        line.innerHTML = '<span class="tier-dot group"></span><span>跨库联合工程编组画布 · 按文件因果链合流</span>';
        return;
    }

    if (state.currentLedgerId === 'all') {
        if (unmountBtn) unmountBtn.hidden = true;
        const liveCount = state.ledgers.filter(l => l.id !== 'vchat' && l.liveWriter).length;
        line.innerHTML = `<span class="tier-dot ${liveCount ? 'live' : 'primary'}"></span><span>跨 ${state.ledgers.length || 1} 个账本聚合 · ${liveCount ? `${liveCount} 个外部 MCP 热写中` : '点击任意工程自动定位源库'}</span>`;
        return;
    }

    const ledger = state.ledgers.find(l => l.id === state.currentLedgerId);
    if (unmountBtn) {
        unmountBtn.hidden = !ledger?.removable;
        unmountBtn.title = '卸载当前收藏的外部账本（不删除磁盘文件）';
    }
    if (!ledger || ledger.id === 'vchat') {
        line.innerHTML = '<span class="tier-dot primary"></span><span>主权读写态 · 原生快照与回退</span>';
        return;
    }
    if (!ledger.valid) {
        line.innerHTML = `<span class="tier-dot"></span><span style="color:var(--pf-danger)">账本不可读：${escapeHtml(ledger.error || '')}</span>`;
        return;
    }
    if (ledger.liveWriter) {
        line.innerHTML = '<span class="tier-dot live"></span><span>MCP 热连接施工中 · 物理只读观测 · 守护回退可用</span>';
    } else {
        line.innerHTML = '<span class="tier-dot dormant"></span><span>外部休眠账本 · 无锁只读观测 · 守护回退可用</span>';
    }
}

async function switchNavigation(nextValue, { persist = true } = {}) {
    const val = String(nextValue || 'vchat');
    state.navValue = val;
    state.ledgerEpoch += 1;
    state.projectEpoch += 1;
    state.nodeEpoch += 1;
    abortTransientModals();
    if (persist) {
        try { localStorage.setItem(LEDGER_NAV_KEY, val); } catch { /* ignore */ }
    }

    if (val.startsWith('group:')) {
        const key = val.slice('group:'.length);
        const saved = state.savedGroups.find(g => g.item_key === key);
        state.currentLedgerId = 'all';
        syncLedgerSubscription('all');
        renderLedgerTierLine();
        await loadProjects();
        if (saved?.payload?.members) {
            await openCompositeGroup(saved.payload.members, saved.payload.name || key);
        }
        return;
    }

    state.activeGroupPayload = null;
    state.currentLedgerId = val;
    syncLedgerSubscription(val);
    renderLedgerTierLine();
    state.currentId = null;
    state.detail = null;
    showProjectView(false);
    await loadProjects();
}

// ============================ 工程列表 ============================

async function loadProjects() {
    const myEpoch = state.ledgerEpoch;
    const ledgerId = state.currentLedgerId || 'vchat';
    try {
        const opts = {
            includeDeleted: Boolean($('include-deleted')?.checked),
            ...(ledgerId !== 'vchat' ? { ledgerId } : {}),
        };
        const projects = await call(api.projectForgeListProjects(opts));
        if (state.ledgerEpoch !== myEpoch) return;
        state.projects = projects;
        renderProjectList();
        if (state.currentId && !state.detail?.isCompositeGroup) {
            const exists = state.projects.some(p => p.id === state.currentId && (!p.ledgerId || p.ledgerId === state.activeProjectLedgerId));
            if (!exists) {
                state.currentId = null;
                showProjectView(false);
            }
        }
    } catch (error) {
        if (state.ledgerEpoch !== myEpoch) return;
        $('project-list').innerHTML = `<li class="muted" style="padding:12px">加载失败：${escapeHtml(error.message)}</li>`;
    }
}

function updateGroupBuilderUi() {
    const bar = $('group-builder-bar');
    const modeBtn = $('group-mode-btn');
    if (modeBtn) {
        modeBtn.classList.toggle('active', state.groupMode);
        modeBtn.setAttribute('aria-pressed', String(state.groupMode));
    }
    if (!bar) return;
    bar.hidden = !state.groupMode;
    const count = state.selectedGroupMembers.size;
    if ($('group-selected-count')) $('group-selected-count').textContent = String(count);
    if ($('group-launch-btn')) $('group-launch-btn').disabled = count < 1;
    if ($('group-save-btn')) $('group-save-btn').disabled = count < 1;
}

function renderProjectList() {
    const term = ($('project-search')?.value || '').trim().toLowerCase();
    const list = state.projects.filter(p => !term
        || p.name.toLowerCase().includes(term)
        || p.id.toLowerCase().includes(term)
        || (p.ledgerLabel && p.ledgerLabel.toLowerCase().includes(term))
        || (p.maids || []).some(m => m && m.toLowerCase().includes(term)));
    const ul = $('project-list');
    if (!list.length) {
        ul.innerHTML = '<li class="muted" style="padding:12px">当前账本没有匹配的工程。</li>';
        return;
    }
    const scrollTop = ul.scrollTop;
    ul.innerHTML = list.map(p => {
        const lid = p.ledgerId || state.currentLedgerId || 'vchat';
        const memberKey = `${lid}::${p.id}`;
        const isActive = !state.detail?.isCompositeGroup
            && p.id === state.currentId
            && lid === state.activeProjectLedgerId;
        const canDelete = lid === 'vchat' && !state.groupMode && p.status === 'accepted' && !p.deleted_at;
        const checked = state.selectedGroupMembers.has(memberKey) ? ' checked' : '';
        const checkHtml = state.groupMode
            ? `<input type="checkbox" class="project-check" data-member-key="${escapeHtml(memberKey)}" data-ledger="${escapeHtml(lid)}" data-id="${escapeHtml(p.id)}" data-name="${escapeHtml(p.name)}"${checked} aria-label="加入联合编组">`
            : '';
        return `
        <li class="project-item${isActive ? ' active' : ''}${p.deleted_at ? ' deleted' : ''}" data-id="${escapeHtml(p.id)}" data-ledger="${escapeHtml(lid)}">
            <div class="row">${checkHtml}${ledgerTagHtml(p)}<span class="name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>${statusBadge(p, true)}</div>
            <div class="sub"><code>${escapeHtml(p.id)}</code> · ${escapeHtml(p.rootInfo?.workspaceAlias || p.workspace_alias || '-')} · Todo ${escapeHtml(p.progress?.text || '无')}</div>
            <div class="sub meta-line">
                <span>${p.stats?.nodeCount || 0} 次变动 · 最近 ${escapeHtml(fmtTime(p.stats?.lastAt || p.updated_at))}</span>
                ${canDelete ? `
                <div class="project-delete-wrap" data-id="${escapeHtml(p.id)}">
                    <button class="project-delete-trigger" type="button" title="删除工程" aria-label="删除工程">
                        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
                            <path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5zm3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0V6z"/>
                            <path fill-rule="evenodd" d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1v1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4H4.118zM2.5 3V2h11v1h-11z"/>
                        </svg>
                    </button>
                    <button class="project-delete-confirm" type="button" data-id="${escapeHtml(p.id)}">是否删除工程？</button>
                </div>` : ''}
            </div>
            ${progressBar(p.progress)}
        </li>`;
    }).join('');
    ul.scrollTop = scrollTop;
}

// ============================ 工程详情与联合编组详情 ============================

function showProjectView(show) {
    $('project-view').hidden = !show;
    $('empty-state').hidden = show;
}

function syncSideWorkspaceDropdowns(vchatWorkspaceId) {
    if (!vchatWorkspaceId) return;
    for (const selId of ['git-workspace-select', 'source-workspace-select']) {
        const sel = $(selId);
        if (sel && [...sel.options].some(o => o.value === vchatWorkspaceId) && sel.value !== vchatWorkspaceId) {
            sel.value = vchatWorkspaceId;
            sel.dispatchEvent(new Event('change'));
        }
    }
}

async function selectProject(projectId, { keepTab = false, ledgerId = null } = {}) {
    const targetLedger = ledgerId
        || (state.currentLedgerId !== 'all' ? state.currentLedgerId : null)
        || state.projects.find(p => p.id === projectId)?.ledgerId
        || 'vchat';
    state.activeGroupPayload = null;
    state.currentId = projectId;
    state.activeProjectLedgerId = targetLedger;
    const myLedgerEpoch = state.ledgerEpoch;
    const myProjectEpoch = ++state.projectEpoch;
    renderProjectList();
    try {
        const detail = targetLedger && targetLedger !== 'vchat'
            ? await call(api.projectForgeGetProject(projectId, { ledgerId: targetLedger }))
            : await call(api.projectForgeGetProject(projectId));
        if (state.ledgerEpoch !== myLedgerEpoch || state.projectEpoch !== myProjectEpoch) return;
        state.detail = detail;
    } catch (error) {
        if (state.ledgerEpoch === myLedgerEpoch && state.projectEpoch === myProjectEpoch) {
            toast(`读取工程失败：${error.message}`, 'error');
        }
        return;
    }
    syncSideWorkspaceDropdowns(state.detail?.project?.rootInfo?.vchatWorkspaceId);
    showProjectView(true);
    renderHeader();
    renderOverview();
    renderTimeline();
    renderFiles();
    renderReport();
    if (document.querySelector('.tab.active')?.dataset.tab === 'blueprint') renderBlueprint({ force: true });
    if (!keepTab) switchTab('overview');
    $('history-results').innerHTML = '<p class="muted">输入条件后搜索本工程的变动历史。</p>';
}

async function openCompositeGroup(members, name = '跨库联合工程编组', { switchBlueprint = true } = {}) {
    if (typeof api?.projectForgeGetCompositeGroup !== 'function') {
        toast('当前环境不支持跨库联合编组。', 'error');
        return;
    }
    const myLedgerEpoch = state.ledgerEpoch;
    const myProjectEpoch = ++state.projectEpoch;
    state.activeGroupPayload = { members, name };
    try {
        const detail = await call(api.projectForgeGetCompositeGroup({ members, name }));
        if (state.ledgerEpoch !== myLedgerEpoch || state.projectEpoch !== myProjectEpoch) return;
        state.detail = detail;
        state.currentId = detail.project.id;
        renderProjectList();
    } catch (error) {
        if (state.ledgerEpoch === myLedgerEpoch && state.projectEpoch === myProjectEpoch) {
            toast(`构建联合编组视图失败：${error.message}`, 'error');
        }
        return;
    }
    showProjectView(true);
    renderHeader();
    renderOverview();
    renderTimeline();
    renderFiles();
    renderReport();
    if (switchBlueprint) switchTab('blueprint');
    else if (document.querySelector('.tab.active')?.dataset.tab === 'blueprint') renderBlueprint({ force: true });
    $('history-results').innerHTML = '<p class="muted">联合编组模式下将在全部挂载账本范围内搜索历史记录。</p>';
}

function renderHeader() {
    const { project } = state.detail;
    const ri = project.rootInfo || {};
    const isGroup = Boolean(state.detail.isCompositeGroup);
    const lid = project.ledgerId || state.activeProjectLedgerId || 'vchat';
    const isExternal = !isGroup && lid !== 'vchat';
    const canAdoptWs = !isGroup
        && ri.registeredInVchat === false
        && ri.rootExistsOnDisk === true
        && typeof api?.projectForgeAdoptWorkspace === 'function';
    const adoptBtnHtml = canAdoptWs
        ? `<button type="button" class="btn small adopt-ws-btn" data-adopt-path="${escapeHtml(ri.root || project.root)}" data-adopt-alias="${escapeHtml(project.workspace_alias || '')}">＋ 顺手纳管至 VChat 工作区</button>`
        : '';

    const crossReverts = Array.isArray(state.detail.crossLedgerReverts) ? state.detail.crossLedgerReverts : [];
    let crossLineHtml = '';
    if (!isGroup && crossReverts.length) {
        if (isExternal) {
            const first = crossReverts[0];
            crossLineHtml = `<div class="warn-line">⟲ 本工程已有 ${crossReverts.length} 次跨账本守护回退记录 · <button type="button" class="revert-cross-pill" data-jump-ledger="vchat" data-jump-project="${escapeHtml(first.guardian_project_id)}">查看主库守护工程 ${escapeHtml(first.guardian_project_id)}</button></div>`;
        } else {
            const first = crossReverts[0];
            crossLineHtml = `<div class="warn-line">🛡 跨端回退守护工程 · 源自账本 <code>${escapeHtml(first.source_ledger)}</code> 工程 <code>${escapeHtml(first.source_project_id)}</code> · <button type="button" class="revert-cross-pill" data-jump-ledger="${escapeHtml(first.source_ledger)}" data-jump-project="${escapeHtml(first.source_project_id)}">跳回源工程脉络</button></div>`;
        }
    }

    const workTopics = Array.isArray(project.work_topics) ? project.work_topics : (Array.isArray(state.detail.workTopics) ? state.detail.workTopics : []);
    const topicsHtml = !isGroup && workTopics.length
        ? `<span>关联话题 ${workTopics.slice(0, 4).map(wt => `<span class="bp-src-tag" title="${escapeHtml(`${wt.maid ? '@' + wt.maid + ' · ' : ''}${wt.registered_at || ''}`)}">💬 ${wt.maid ? '@' + escapeHtml(wt.maid) + ':' : ''}${escapeHtml(wt.topic_id)}</span>`).join(' ')}</span>`
        : '';

    $('project-header').innerHTML = `
        <h2>${isGroup ? '<span class="ledger-tag group">🧬 联合编组</span> ' : ledgerTagHtml(project, { forceShow: isExternal })} ${escapeHtml(project.name)} ${statusBadge(project)}</h2>
        <div class="header-meta">
            ${isGroup
                ? `<span>成员工程 <strong>${state.detail.members?.length || 0}</strong> 个</span>`
                : `<span>ID <code>${escapeHtml(project.id)}</code></span>`}
            <span>工作区 ${escapeHtml(ri.workspaceAlias || project.workspace_alias || '-')}</span>
            <span title="${escapeHtml(ri.root || project.root || '')}">根目录 <code>${escapeHtml(ri.root || project.root || '-')}</code>${adoptBtnHtml}</span>
            ${!isGroup ? `<span>创建者 ${maidHtml(project.created_by)}</span>` : ''}
            <span>${isGroup ? '时间跨度' : '创建于'} ${escapeHtml(fmtTime(project.created_at))}</span>
            ${topicsHtml}
        </div>
        ${isExternal ? `<div class="warn-line">🛡 外部账本只读保护（${escapeHtml(project.ledgerLabel || lid)}）：原数据库零写入；如需人工回退某节点文件，将在 VChat 主权守护工程内安全落盘记账。</div>` : ''}
        ${ri.writable === false ? `<div class="warn-line">⚠ ${escapeHtml(ri.blockedReason || '工程只读')}${isGroup ? '' : '（无法回退）'}</div>` : ''}
        ${crossLineHtml}
        ${project.deleted_at ? `<div class="warn-line">⚠ 工程已被 ${escapeHtml(project.deleted_by ? '@' + project.deleted_by : '')} 删除（仅数据库记录）</div>` : ''}`;
}

function renderOverview() {
    const { project, todos, contributors, isCompositeGroup, members } = state.detail;
    const st = project.stats || {};
    const memberHtml = isCompositeGroup && Array.isArray(members) ? `
        <div class="section-title">编组成员工程 (${members.length})</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px">
            ${members.map(m => `<button type="button" class="btn small" data-jump-ledger="${escapeHtml(m.ledgerId)}" data-jump-project="${escapeHtml(m.id)}">${escapeHtml(m.ledgerBadge || m.ledgerId)}:${escapeHtml(m.id)} · ${escapeHtml(m.name)}</button>`).join('')}
        </div>` : '';

    const todoHtml = todos.length ? `<ul class="todo-list">${todos.map(t => `
        <li>
            <span class="todo-state ${escapeHtml(t.status)}">${escapeHtml(TODO_LABEL[t.status] || t.status)}</span>
            ${t.ledgerBadge ? `<span class="bp-src-tag">${escapeHtml(t.ledgerBadge)}:${escapeHtml(t.projectId)}</span>` : ''}
            <span>#${t.seq} ${escapeHtml(t.title)}${t.note ? `<div class="note">${escapeHtml(t.note)}</div>` : ''}</span>
            <span class="muted" style="margin-left:auto;font-size:12px;white-space:nowrap">${t.updated_by ? maidHtml(t.updated_by) : ''} ${escapeHtml(fmtTime(t.updated_at))}</span>
        </li>`).join('')}</ul>` : '<p class="muted">暂无 todo</p>';

    const roleHtml = contributors.length ? `<table class="grid"><thead><tr><th>施工角色</th><th>批次</th><th>增删</th><th>最近活动</th><th></th></tr></thead><tbody>${contributors.map(c => `
        <tr>
            <td>${maidHtml(c.maid, c.maid ? null : 'external')}${Array.isArray(c.ledgers) ? ` <span class="muted" style="font-size:11px">[${escapeHtml(c.ledgers.join(', '))}]</span>` : ''}</td>
            <td>${c.batches}</td>
            <td><span class="plus">+${c.added}</span> / <span class="minus">-${c.removed}</span></td>
            <td class="muted">${escapeHtml(fmtTime(c.last_at))}</td>
            <td>${c.maid ? `<button class="btn" data-history-maid="${escapeHtml(c.maid)}">查看其改动</button>` : ''}</td>
        </tr>`).join('')}</tbody></table>` : '<p class="muted">暂无</p>';

    $('pane-overview').innerHTML = `
        ${memberHtml}
        <div class="section-title">进度</div>
        <div class="stat-grid">
            <div class="stat"><div class="v">${escapeHtml(project.progress?.text || '无')}</div><div class="k">Todo 完成</div>${progressBar(project.progress)}</div>
            <div class="stat"><div class="v">${st.nodeCount || 0}</div><div class="k">变动节点</div></div>
            <div class="stat"><div class="v">${st.fileCount || 0}</div><div class="k">涉及文件</div></div>
            <div class="stat"><div class="v"><span class="plus">+${st.added || 0}</span> <span class="minus">-${st.removed || 0}</span></div><div class="k">累计增删行</div></div>
            <div class="stat"><div class="v" style="font-size:14px">${escapeHtml(fmtTime(st.lastAt))}</div><div class="k">最近变动</div></div>
        </div>
        <div class="section-title">Todo</div>
        ${todoHtml}
        <div class="section-title">施工角色</div>
        ${roleHtml}`;
}

function renderTimeline() {
    const { timeline } = state.detail;
    if (!timeline.length) {
        $('pane-timeline').innerHTML = '<p class="muted">暂无改动</p>';
        return;
    }
    $('pane-timeline').innerHTML = `<div class="timeline">${timelineCards(timeline)}</div>${timelineMoreButton()}`;
}

function timelineMoreButton() {
    return state.detail.timelineHasMore
        ? '<button class="btn" type="button" data-timeline-more>加载更早 100 批</button>'
        : '<p class="muted">已显示全部施工脉络</p>';
}

async function loadMoreTimeline(button) {
    if (button.disabled) return;
    const detail = state.detail;
    const projectId = state.currentId;
    const activeLedger = detail?.project?.ledgerId || state.activeProjectLedgerId;
    const opts = activeLedger && activeLedger !== 'vchat'
        ? { beforeBatch: detail.timelineBeforeBatch, limit: 100, ledgerId: activeLedger }
        : { beforeBatch: detail.timelineBeforeBatch, limit: 100 };
    button.disabled = true;
    button.textContent = '加载中…';
    try {
        const page = await call(api.projectForgeGetTimeline(projectId, opts));
        if (state.detail !== detail || state.currentId !== projectId) return;
        const known = new Set(detail.timeline.map(b => b.id));
        const added = page.timeline.filter(b => !known.has(b.id));
        $('pane-timeline').querySelector('.timeline').insertAdjacentHTML('beforeend', timelineCards(added));
        detail.timeline.push(...added);
        detail.timelineHasMore = page.timelineHasMore;
        detail.timelineBeforeBatch = page.timelineBeforeBatch;
        button.outerHTML = timelineMoreButton();
    } catch (error) {
        if (state.detail === detail && state.currentId === projectId) toast(`读取更早脉络失败：${error.message}`, 'error');
    } finally {
        button.disabled = false;
        button.textContent = '加载更早 100 批';
    }
}

function timelineCards(timeline) {
    const isGroup = Boolean(state.detail?.isCompositeGroup);
    const defaultLid = state.detail?.project?.ledgerId || state.activeProjectLedgerId || 'vchat';
    return timeline.map(b => {
        const lid = b.ledgerId || defaultLid;
        const pid = b.projectId || state.currentId;
        const batchRef = b.batchRef || `${lid}/${pid}/b${b.id}`;
        const preloadedNodes = isGroup && Array.isArray(b.nodes);
        const srcTag = isGroup ? `<span class="bp-src-tag">${escapeHtml(b.ledgerBadge || lid)}:${escapeHtml(pid)}</span>` : '';
        return `
        <div class="tl-item kind-${escapeHtml(b.kind)}" data-batch="${b.id}" data-batch-ref="${escapeHtml(batchRef)}">
            <div class="tl-card">
                <div class="tl-head">
                    ${srcTag}
                    <code>b${b.id}</code>
                    <span class="badge">${escapeHtml(KIND_LABEL[b.kind] || b.kind)}</span>
                    ${maidHtml(b.maid, b.kind)}
                    <span class="muted">${escapeHtml(fmtTime(b.created_at))}</span>
                    <span class="muted">${b.node_count ?? (b.nodes?.length || 0)} 个节点 · <span class="plus">+${b.added || 0}</span>/<span class="minus">-${b.removed || 0}</span></span>
                </div>
                <div class="tl-reason">${escapeHtml(b.reason || '（未记录原因）')}</div>
                <div class="muted" style="font-size:12px;margin-top:4px">${(b.files || []).slice(0, 6).map(f => `<code>${escapeHtml(f)}</code>`).join('、')}${(b.files || []).length > 6 ? ` 等 ${b.files.length} 个` : ''}</div>
                <div class="tl-nodes"${preloadedNodes ? ' data-loaded="1"' : ''}>${preloadedNodes ? (b.nodes.map(n => nodeRowHtml(n, { ledgerId: lid, projectId: pid })).join('') || '<p class="muted">无节点</p>') : ''}</div>
            </div>
        </div>`;
    }).join('');
}

function nodeRowHtml(n, { ledgerId = null, projectId = null } = {}) {
    const lid = n.ledgerId || ledgerId || state.detail?.project?.ledgerId || state.activeProjectLedgerId || 'vchat';
    const pid = n.projectId || projectId || state.currentId;
    const nodeRef = n.nodeRef || `${lid}/${pid}/n${n.id}`;
    const prov = n.provenance || state.detail?.provenanceByNodeRef?.[nodeRef] || null;
    const provPill = prov && prov.hopCount > 0
        ? `<span class="bp-prov-inline-pill" title="已由跨账本 SHA-256 因果链穿透实证：${escapeHtml((prov.ledgers || []).join('+'))} (${prov.hopCount}步)">🔗 跨端实证 ${escapeHtml((prov.ledgers || []).join('+'))}</span>`
        : '';
    return `
        <div class="node-row" data-node="${n.id}" data-node-ref="${escapeHtml(nodeRef)}">
            <code>n${n.id}</code>
            ${opBadge(n.op)}
            <span class="path mono" title="${escapeHtml(n.canonicalPath || n.file_path)}">${escapeHtml(n.canonicalPath || n.file_path)}</span>
            ${provPill}
            <span class="muted">${escapeHtml(n.reason || n.summary || '')}</span>
            <span><span class="plus">+${n.added}</span>/<span class="minus">-${n.removed}</span></span>
        </div>`;
}

async function toggleBatch(item) {
    if (!item) return;
    const open = item.classList.toggle('open');
    const box = item.querySelector('.tl-nodes');
    if (!open || box.dataset.loaded) return;
    const parsed = parseBatchRef(item.dataset.batchRef);
    const lid = parsed?.ledgerId || state.detail?.project?.ledgerId || state.activeProjectLedgerId || 'vchat';
    const pid = parsed?.projectId || state.currentId;
    const bid = parsed?.batchId || Number(item.dataset.batch);
    const myEpoch = state.projectEpoch;
    box.innerHTML = '<p class="muted">加载中...</p>';
    try {
        const { nodes } = lid && lid !== 'vchat'
            ? await call(api.projectForgeGetBatch(pid, bid, { ledgerId: lid }))
            : await call(api.projectForgeGetBatch(pid, bid));
        if (state.projectEpoch !== myEpoch) return;
        box.innerHTML = nodes.map(n => nodeRowHtml(n, { ledgerId: lid, projectId: pid })).join('') || '<p class="muted">无节点</p>';
        box.dataset.loaded = '1';
    } catch (error) {
        if (state.projectEpoch === myEpoch) {
            box.innerHTML = `<p class="muted">加载失败：${escapeHtml(error.message)}</p>`;
        }
    }
}

function renderFiles() {
    const { files, isCompositeGroup } = state.detail;
    $('pane-files').innerHTML = files.length ? `
        <table class="grid"><thead><tr><th>文件</th><th>改动次数</th>${isCompositeGroup ? '<th>涉及账本</th>' : ''}<th>增删</th><th>最近节点</th></tr></thead><tbody>
        ${files.map(f => `
            <tr class="clickable" data-file="${escapeHtml(f.file_path)}" title="查看该文件的全部变动">
                <td class="mono">${escapeHtml(f.file_path)}</td>
                <td>${f.edits}</td>
                ${isCompositeGroup ? `<td>${(f.ledgers || []).map(l => `<span class="bp-src-tag">${escapeHtml(l)}</span>`).join(' ')}</td>` : ''}
                <td><span class="plus">+${f.added || 0}</span> / <span class="minus">-${f.removed || 0}</span></td>
                <td><code>n${f.last_node}</code></td>
            </tr>`).join('')}
        </tbody></table>` : '<p class="muted">暂无改动文件</p>';
}

function renderReport() {
    const { project, isCompositeGroup, members } = state.detail;
    if (isCompositeGroup) {
        const reports = (members || []).filter(m => m.report);
        $('pane-report').innerHTML = reports.length
            ? reports.map(m => `
                <div style="margin-bottom:18px;padding-bottom:14px;border-bottom:1px solid var(--pf-border)">
                    <div class="muted" style="margin-bottom:8px"><span class="bp-src-tag">${escapeHtml(m.ledgerBadge || m.ledgerId)}:${escapeHtml(m.id)}</span> <strong>${escapeHtml(m.name)}</strong> · ${statusBadge(m)}</div>
                    <div class="markdown">${renderMarkdownSafe(m.report)}</div>
                </div>`).join('')
            : '<p class="muted">编组成员工程均尚未提交验收报告。</p>';
        return;
    }
    $('pane-report').innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px">
            <div class="muted">${project.report ? `提交者 ${maidHtml(project.report_by)} · ` : ''}状态 ${statusBadge(project)}</div>
            <button class="btn" type="button" data-export-report="${escapeHtml(project.id)}" style="flex-shrink:0" title="导出完整工程履历，含起点、全部施工脉络与存档验收报告">📄 导出报告</button>
        </div>
        ${project.report ? `<div class="markdown">${renderMarkdownSafe(project.report)}</div>` : '<p class="muted">尚未提交验收报告。</p>'}`;
}

// ============================ 历史搜索 ============================

async function runHistorySearch(filters = {}) {
    const box = $('history-results');
    const myEpoch = state.projectEpoch;
    const isGroup = Boolean(state.detail?.isCompositeGroup);
    const lid = isGroup ? 'all' : (state.detail?.project?.ledgerId || state.activeProjectLedgerId || 'vchat');
    box.innerHTML = '<p class="muted">搜索中...</p>';
    try {
        const queryPayload = {
            ...(isGroup ? {} : { projectId: state.currentId }),
            ...(lid !== 'vchat' ? { ledgerId: lid } : {}),
            limit: 300,
            ...filters,
        };
        const rows = await call(api.projectForgeSearchHistory(queryPayload));
        if (state.projectEpoch !== myEpoch) return;
        if (!rows.length) {
            box.innerHTML = '<p class="muted">没有匹配的记录。</p>';
            return;
        }
        box.innerHTML = `
            <div class="muted" style="margin-bottom:8px">共 ${rows.length} 条</div>
            <table class="grid"><thead><tr><th>节点</th><th>操作</th><th>文件</th><th>操作者</th><th>原因</th><th>增删</th><th>时间</th></tr></thead><tbody>
            ${rows.map(r => {
                const rowLid = r.ledgerId || lid;
                const rowPid = r.project_id || state.currentId;
                const ref = r.nodeRef || `${rowLid}/${rowPid}/n${r.id}`;
                return `
                <tr class="clickable" data-node="${r.id}" data-node-ref="${escapeHtml(ref)}">
                    <td>${isGroup || rowLid !== 'vchat' ? `<span class="bp-src-tag">${escapeHtml(r.ledgerBadge || rowLid)}</span> ` : ''}<code>n${r.id}</code><div class="muted"><code>b${r.batch_id}</code></div></td>
                    <td>${opBadge(r.op)}</td>
                    <td class="mono">${escapeHtml(r.file_path)}</td>
                    <td>${maidHtml(r.maid, r.batch_kind)}</td>
                    <td>${escapeHtml(r.effective_reason || r.summary || '（未记录原因）')}</td>
                    <td><span class="plus">+${r.added}</span>/<span class="minus">-${r.removed}</span></td>
                    <td class="muted">${escapeHtml(fmtTime(r.created_at))}</td>
                </tr>`;
            }).join('')}
            </tbody></table>`;
    } catch (error) {
        if (state.projectEpoch === myEpoch) {
            box.innerHTML = `<p class="muted">搜索失败：${escapeHtml(error.message)}</p>`;
        }
    }
}

function historyByFilters(filters) {
    const form = $('history-form');
    for (const el of form.elements) {
        if (el.name) el.value = filters[el.name] || '';
    }
    switchTab('history');
    runHistorySearch(filters);
}

// ============================ 节点 Diff 与跨库守护回退 ============================

function destroyDiffView() {
    $('diff-view').innerHTML = '';
    state.diffView = null;
}

function syncDiffWrapButton() {
    const btn = $('diff-wrap-btn');
    btn.classList.toggle('active', state.diffWrap);
    btn.setAttribute('aria-pressed', String(state.diffWrap));
}

function buildDiffView({ topLine = null } = {}) {
    const detail = state.currentNode;
    if (!detail) return;
    const { node, before, after } = detail;
    destroyDiffView();
    const note = (b, label) => (b.exists ? (b.truncated ? `\n\n/* …${label}内容超过 2MB，已截断显示 */` : '') : '');
    state.diffView = createDiffMergeView($('diff-view'), {
        left: before.exists ? normalizeEol(before.text) + note(before, '改动前') : '',
        right: after.exists ? normalizeEol(after.text) + note(after, '改动后') : '',
        filePath: node.file_path,
    });
    if (topLine != null) {
        const editor = state.diffView.editor();
        editor.scrollTo(null, editor.heightAtLine(topLine, 'local'));
    }
}

function toggleDiffWrap() {
    state.diffWrap = !state.diffWrap;
    localStorage.setItem(DIFF_WRAP_KEY, state.diffWrap ? '1' : '0');
    syncDiffWrapButton();
    if (!state.diffView) return;
    const editor = state.diffView.editor();
    const topLine = editor.lineAtHeight(editor.getScrollInfo().top, 'local');
    buildDiffView({ topLine });
}

async function openNodeByRef(nodeRef) {
    const parsed = parseNodeRef(nodeRef);
    if (!parsed) return;
    return openNode(parsed.nodeId, { ledgerId: parsed.ledgerId, projectId: parsed.projectId });
}

async function openNode(nodeId, { ledgerId = null, projectId = null } = {}) {
    const targetLid = ledgerId || state.detail?.project?.ledgerId || state.activeProjectLedgerId || 'vchat';
    const targetPid = projectId || state.currentId;
    const myNodeEpoch = ++state.nodeEpoch;
    let detail;
    try {
        detail = targetLid && targetLid !== 'vchat'
            ? await call(api.projectForgeGetNode(targetPid, Number(nodeId), { ledgerId: targetLid }))
            : await call(api.projectForgeGetNode(targetPid, Number(nodeId)));
    } catch (error) {
        if (state.nodeEpoch === myNodeEpoch) toast(`读取节点失败：${error.message}`, 'error');
        return;
    }
    if (state.nodeEpoch !== myNodeEpoch) return;

    let targetProjectMeta = state.detail?.project;
    if (state.detail?.isCompositeGroup && Array.isArray(state.detail.members)) {
        targetProjectMeta = state.detail.members.find(m => m.id === targetPid && m.ledgerId === targetLid) || null;
    }
    detail._contextLedgerId = targetLid;
    detail._contextProjectId = targetPid;
    detail._contextProjectMeta = targetProjectMeta;
    state.currentNode = detail;

    const { node, batch, todo, before, after, laterChanges, crossLedgerReverts } = detail;
    const srcTag = targetLid !== 'vchat' || state.detail?.isCompositeGroup
        ? `<span class="bp-src-tag">${escapeHtml(detail.ledgerBadge || targetLid)}:${escapeHtml(targetPid)}</span> `
        : '';
    $('node-title').innerHTML = `${srcTag}<code>n${node.id}</code> ${opBadge(node.op)} <span class="mono">${escapeHtml(node.file_path)}</span>`;

    let crossBadgeHtml = '';
    if (Array.isArray(crossLedgerReverts) && crossLedgerReverts.length) {
        const rev = crossLedgerReverts[0];
        if (targetLid !== 'vchat') {
            crossBadgeHtml = `<button type="button" class="revert-cross-pill" data-jump-ledger="vchat" data-jump-project="${escapeHtml(rev.guardian_project_id)}" data-jump-node="${Number(rev.revert_node_id)}">⟲ 已由 @${escapeHtml(rev.maid || '用户')} 在主库守护工程 ${escapeHtml(rev.guardian_project_id)} (b${rev.revert_batch_id}) 回退</button>`;
        } else {
            crossBadgeHtml = `<button type="button" class="revert-cross-pill" data-jump-ledger="${escapeHtml(rev.source_ledger)}" data-jump-project="${escapeHtml(rev.source_project_id)}" data-jump-node="${Number(rev.source_node_id)}">🛡 源自外部账本 ${escapeHtml(rev.source_ledger)}:${escapeHtml(rev.source_project_id)} n${Number(rev.source_node_id)}</button>`;
        }
    }

    const currentNodeRef = `${targetLid}/${targetPid}/n${node.id}`;
    const cachedProv = state.detail?.provenanceByNodeRef?.[currentNodeRef] || null;
    const renderProvMetaHtml = prov => {
        if (!prov || !prov.hopCount) return '';
        const hops = prov.hops || [];
        const lastHop = hops[hops.length - 1];
        const maidsTxt = prov.maids?.length ? prov.maids.map(m => '@' + escapeHtml(m)).join(', ') : '跨端工具';
        return `<button type="button" class="revert-cross-pill prov-jump-pill" data-jump-ledger="${escapeHtml(lastHop.ledgerId)}" data-jump-project="${escapeHtml(lastHop.projectId)}" data-jump-node="${Number(lastHop.nodeId)}">🔗 跨端实证 · ${maidsTxt} 于 ${escapeHtml(lastHop.ledgerBadge || lastHop.ledgerId)}:${escapeHtml(lastHop.projectId)} n${Number(lastHop.nodeId)}${prov.hopCount > 1 ? ` (共${prov.hopCount}步)` : ''}</button>`;
    };

    $('node-meta').innerHTML = `
        <span>批次 <code>b${node.batch_id ?? '-'}</code></span>
        <span>操作者 ${maidHtml(batch?.maid, batch?.kind)}</span>
        <span>${escapeHtml(fmtTime(node.created_at))}</span>
        <span><span class="plus">+${node.added}</span>/<span class="minus">-${node.removed}</span></span>
        ${todo ? `<span>关联 Todo #${todo.seq} ${escapeHtml(todo.title)}</span>` : ''}
        ${laterChanges ? `<span style="color:var(--pf-warn)">此后该文件还有 ${laterChanges} 次改动</span>` : ''}
        ${crossBadgeHtml}
        <span id="node-prov-slot">${renderProvMetaHtml(cachedProv)}</span>
        <span id="node-sym-slot"></span>
        <span class="reason">${escapeHtml(node.reason || batch?.reason || node.summary || '（未记录原因）')}</span>`;
    $('revert-reason').value = '';

    if (!cachedProv && node.op === 'external' && typeof api?.projectForgeStitchProvenance === 'function') {
        call(api.projectForgeStitchProvenance({
            ledgerId: targetLid,
            projectId: targetPid,
            nodes: [{
                id: node.id,
                nodeRef: currentNodeRef,
                file_path: node.file_path,
                op: node.op,
                before_hash: node.before_hash || null,
                after_hash: node.after_hash || null,
                created_at: node.created_at || null,
            }],
        })).then(res => {
            if (state.nodeEpoch !== myNodeEpoch) return;
            const prov = res?.byNodeRef?.[currentNodeRef];
            const slot = $('node-prov-slot');
            if (slot && prov && prov.hopCount > 0) {
                slot.innerHTML = renderProvMetaHtml(prov);
            }
        }).catch(() => {});
    }

    const projMeta = targetProjectMeta || state.detail?.project;
    const writable = projMeta?.rootInfo?.writable !== false && !projMeta?.deleted_at;
    $('revert-before-btn').disabled = !writable;
    $('revert-after-btn').disabled = !writable;

    $('node-modal').hidden = false;
    destroyDiffView();
    syncDiffWrapButton();
    const fallback = $('diff-fallback');
    const binary = before.binary || after.binary;
    $('diff-wrap-btn').disabled = binary;
    const sendChatBtn = $('node-send-chat-btn');
    if (sendChatBtn) {
        sendChatBtn.disabled = binary || typeof api?.sourceSendToChat !== 'function';
    }
    if (!binary && typeof api?.projectForgeGetNodeDiffSymbols === 'function') {
        call(api.projectForgeGetNodeDiffSymbols({
            ledgerId: targetLid,
            items: [{
                key: currentNodeRef,
                ledgerId: targetLid,
                filePath: node.file_path,
                beforeHash: node.before_hash || null,
                afterHash: node.after_hash || null,
            }],
        })).then(res => {
            if (state.nodeEpoch !== myNodeEpoch) return;
            const entry = res?.byKey?.[currentNodeRef];
            const slot = $('node-sym-slot');
            if (slot && Array.isArray(entry?.symbols) && entry.symbols.length) {
                const pfx = c => (c === 'added' ? '+' : (c === 'removed' ? '−' : '~'));
                slot.innerHTML = entry.symbols.slice(0, 6).map(s => (
                    `<span class="bp-sym-pill sym-${escapeHtml(s.change)}" title="${escapeHtml(`${s.change} ${s.kind} ${s.qualified} (L${s.start}-L${s.end})`)}">${pfx(s.change)} ${escapeHtml(s.qualified || s.name)}</span>`
                )).join(' ');
            }
        }).catch(() => {});
    }
    if (binary) {
        fallback.hidden = false;
        fallback.textContent = `二进制文件，无法显示差异（改动前 ${before.size} B → 改动后 ${after.size} B）。`;
        $('diff-view').hidden = true;
        return;
    }
    fallback.hidden = true;
    $('diff-view').hidden = false;
    buildDiffView();
}

function closeNodeModal() {
    $('node-modal').hidden = true;
    destroyDiffView();
    state.currentNode = null;
}

function confirmDialog(title, bodyHtml, okText = '确定') {
    return new Promise(resolve => {
        $('confirm-title').textContent = title;
        $('confirm-body').innerHTML = bodyHtml;
        $('confirm-ok').textContent = okText;
        $('confirm-modal').hidden = false;
        const done = value => {
            $('confirm-modal').hidden = true;
            $('confirm-ok').onclick = null;
            $('confirm-cancel').onclick = null;
            resolve(value);
        };
        $('confirm-ok').onclick = () => done(true);
        $('confirm-cancel').onclick = () => done(false);
        $('confirm-modal').onclick = e => { if (e.target === $('confirm-modal')) done(false); };
    });
}

async function revertCurrent(mode) {
    const detail = state.currentNode;
    if (!detail) return;
    const signature = getSignature();
    if (!signature) {
        toast('回退需要署名，请先在右上角填写署名。', 'error');
        $('signature-input').focus();
        return;
    }
    const targetLid = detail._contextLedgerId || 'vchat';
    const targetPid = detail._contextProjectId || state.currentId;
    const isExternal = targetLid !== 'vchat';
    const base = {
        ...(isExternal ? { ledgerId: targetLid } : {}),
        projectId: targetPid,
        nodeId: detail.node.id,
        mode,
        signature,
        reason: $('revert-reason').value.trim(),
    };
    let plan;
    try {
        plan = await call(api.projectForgeRevertFile({ ...base, dryRun: true }));
    } catch (error) {
        toast(`回退预检失败：${error.message}`, 'error');
        return;
    }
    if (plan.status === 'noop') {
        toast('磁盘内容已是目标状态，无需回退。');
        return;
    }
    const guardianNote = isExternal
        ? `<div style="margin-top:6px;padding:6px 8px;border-radius:6px;background:color-mix(in srgb,var(--pf-accent) 14%,transparent);font-size:12px">🛡 <strong>外部账本零写入保护</strong>：原库 <code>${escapeHtml(targetLid)}</code> 保持物理只读；本次文件恢复前快照与回退批次将安全记入 VChat 主权守护工程 <code>${escapeHtml(plan.guardianProjectId || 'px_*')}</code>（仍可随时再撤销）。</div>`
        : '';
    const conflictHtml = plan.conflicts.length
        ? `<div class="conflict">⚠ 存在冲突，继续将强制覆盖（当前磁盘内容会先存快照，仍可再回退）：<ul>${plan.conflicts.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul></div>`
        : '';
    const ok = await confirmDialog(mode === 'after' ? '恢复到此版本' : '撤销此变动', `
        <div>${escapeHtml(plan.label)}</div>
        <div>文件：<code>${escapeHtml(plan.file)}</code></div>
        <div>动作：<strong>${escapeHtml(plan.action)}</strong></div>
        <div>署名：<span class="maid">@${escapeHtml(signature)}</span></div>
        ${base.reason ? `<div>原因：${escapeHtml(base.reason)}</div>` : ''}
        ${guardianNote}
        ${conflictHtml}`, plan.conflicts.length ? '强制回退' : '确认回退');
    if (!ok) return;
    try {
        const result = await call(api.projectForgeRevertFile({
            ...base,
            force: plan.conflicts.length > 0,
            ...(Object.prototype.hasOwnProperty.call(plan, 'expectedHash') ? { expectedHash: plan.expectedHash } : {}),
        }));
        if (result.status === 'conflict') {
            toast('文件在确认期间发生变化，请重新操作。', 'error');
            return;
        }
        if (result.status === 'noop') {
            toast('无需回退。');
            return;
        }
        toast(isExternal
            ? `已跨端回退：守护工程 ${result.guardianProjectId} 批次 b${result.batchId}（@${result.maid}）`
            : `已回退：批次 b${result.batchId}（@${result.maid}）`, 'success');
        closeNodeModal();
        await loadProjects();
        if (state.activeGroupPayload) {
            await openCompositeGroup(state.activeGroupPayload.members, state.activeGroupPayload.name, { switchBlueprint: false });
        } else if (state.currentId) {
            await selectProject(state.currentId, { keepTab: true, ledgerId: state.activeProjectLedgerId });
        }
    } catch (error) {
        toast(`回退失败：${error.message}`, 'error');
    }
}

// ============================ 事件 ============================

function switchTab(name) {
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === name));
    if (name === 'blueprint') renderBlueprint();
}

let bpRenderSeq = 0;
async function renderBlueprint({ force = false } = {}) {
    const pane = $('pane-blueprint');
    const projectId = state.currentId;
    if (!projectId || !state.detail) {
        pane.innerHTML = '<p class="muted">未选择工程。</p>';
        delete pane.dataset.loadedFor;
        return;
    }
    const isGroup = Boolean(state.detail.isCompositeGroup);
    const lid = isGroup ? 'group' : (state.detail.project?.ledgerId || state.activeProjectLedgerId || 'vchat');
    const loadedToken = `${lid}::${projectId}`;
    if (!force && pane.dataset.loadedFor === loadedToken) return;
    pane.dataset.loadedFor = loadedToken;
    const seq = ++bpRenderSeq;
    let manual = null;
    if (!isGroup && lid === 'vchat') {
        try { manual = await call(api.projectForgeGetBlueprint(projectId)); } catch { manual = null; }
    }
    if (seq !== bpRenderSeq) return;
    const hasManual = !!(manual && manual.exists);
    const mode = bpGetViewMode(projectId, hasManual);
    const toggleHtml = hasManual ? `
        <div class="bp-mode-bar">
            <button class="bp-mode-btn${mode === 'dynamic' ? ' active' : ''}" data-bp-mode="dynamic" type="button">动态画布</button>
            <button class="bp-mode-btn${mode === 'manual' ? ' active' : ''}" data-bp-mode="manual" type="button">精绘图</button>
        </div>` : '';
    if (mode === 'manual' && hasManual) {
        pane.innerHTML = `${toggleHtml}<iframe class="bp-frame" src="../${escapeHtml(manual.relPath)}?t=${Date.now()}" title="改动脉络"></iframe>`;
    } else {
        const host = document.createElement('div');
        host.className = 'bp-host';
        host.dataset.project = loadedToken;
        await renderBlueprintDynamic(host, projectId);
        if (seq !== bpRenderSeq) return;
        const oldHost = pane.querySelector('.bp-host');
        const anchor = oldHost && oldHost.dataset.project === loadedToken ? bpCaptureScroll(oldHost) : null;
        pane.innerHTML = toggleHtml;
        pane.appendChild(host);
        bpRestoreScroll(host, anchor);
    }
    pane.querySelectorAll('.bp-mode-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            bpSetViewMode(projectId, btn.dataset.bpMode);
            renderBlueprint({ force: true });
        });
    });
}

function debounce(fn, wait) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
}

function bindEvents() {
    $('minimize-btn').addEventListener('click', () => api?.minimizeWindow?.());
    $('maximize-btn').addEventListener('click', () => api?.maximizeWindow?.());
    $('close-btn').addEventListener('click', () => (api?.closeWindow ? api.closeWindow() : window.close()));

    $('refresh-btn').addEventListener('click', async () => {
        if (typeof refreshLedgerCatalog === 'function') await refreshLedgerCatalog();
        await loadProjects();
        if (state.activeGroupPayload && typeof openCompositeGroup === 'function') {
            await openCompositeGroup(state.activeGroupPayload.members, state.activeGroupPayload.name, { switchBlueprint: false });
        } else if (state.currentId) {
            await selectProject(state.currentId, { keepTab: true, ledgerId: state.activeProjectLedgerId });
        }
    });
    $('project-search').addEventListener('input', debounce(renderProjectList, 120));
    $('include-deleted').addEventListener('change', loadProjects);

    let exportingReport = false;
    $('pane-report').addEventListener('click', async e => {
        const button = e.target.closest('[data-export-report]');
        if (!button || exportingReport) return;
        const projectId = button.dataset.exportReport;
        const lid = state.detail?.project?.ledgerId || state.activeProjectLedgerId || 'vchat';
        exportingReport = true;
        button.disabled = true;
        button.textContent = '导出中…';
        try {
            const result = lid && lid !== 'vchat'
                ? await call(api.projectForgeExportReport(projectId, { ledgerId: lid }))
                : await call(api.projectForgeExportReport(projectId));
            if (!result.canceled) toast(`报告已导出：${result.filePath}`, 'success');
        } catch (error) {
            toast(`导出失败：${error.message}`, 'error');
        } finally {
            exportingReport = false;
            button.disabled = false;
            button.textContent = '📄 导出报告';
        }
    });

    let activeAcceptButton = null;
    let acceptTimer = null;
    const accepting = new Set();
    function collapseAccept() {
        clearTimeout(acceptTimer);
        if (activeAcceptButton && !activeAcceptButton.disabled) {
            activeAcceptButton.textContent = '待验收';
            activeAcceptButton.classList.remove('confirming');
        }
        activeAcceptButton = null;
    }
    document.addEventListener('click', e => {
        if (activeAcceptButton && !activeAcceptButton.contains(e.target)) collapseAccept();
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') collapseAccept();
    });

    let activeDeleteWrap = null;
    let activeDeleteTimer = null;

    function collapseActiveDelete() {
        if (activeDeleteTimer) {
            clearTimeout(activeDeleteTimer);
            activeDeleteTimer = null;
        }
        if (activeDeleteWrap) {
            activeDeleteWrap.classList.remove('expanded');
            activeDeleteWrap = null;
        }
    }

    document.addEventListener('click', e => {
        if (activeDeleteWrap && !activeDeleteWrap.contains(e.target)) {
            collapseActiveDelete();
        }
    });

    $('project-list').addEventListener('click', async e => {
        const check = e.target.closest?.('.project-check');
        if (check) {
            e.stopPropagation();
            const key = check.dataset.memberKey;
            if (check.checked) {
                state.selectedGroupMembers.set(key, {
                    ledgerId: check.dataset.ledger || 'vchat',
                    projectId: check.dataset.id,
                    name: check.dataset.name || check.dataset.id,
                });
            } else {
                state.selectedGroupMembers.delete(key);
            }
            if (typeof updateGroupBuilderUi === 'function') updateGroupBuilderUi();
            return;
        }
        const acceptBtn = e.target.closest('.project-accept');
        if (acceptBtn) {
            e.stopPropagation();
            const projectId = acceptBtn.dataset.id;
            if (!projectId || accepting.has(projectId)) return;
            if (activeAcceptButton !== acceptBtn) {
                collapseAccept();
                collapseActiveDelete();
                activeAcceptButton = acceptBtn;
                acceptBtn.textContent = '确认验收？';
                acceptBtn.classList.add('confirming');
                acceptTimer = setTimeout(collapseAccept, 3000);
                return;
            }
            clearTimeout(acceptTimer);
            activeAcceptButton = null;
            accepting.add(projectId);
            acceptBtn.disabled = true;
            acceptBtn.textContent = '验收中…';
            try {
                await call(api.projectForgeAcceptProject(projectId, getSignature()));
                toast('已由用户手动验收该工程', 'success');
                await loadProjects();
                if (state.currentId === projectId) await selectProject(projectId, { keepTab: true });
            } catch (err) {
                toast(`验收失败：${err.message}`, 'error');
                acceptBtn.disabled = false;
                acceptBtn.textContent = '待验收';
                acceptBtn.classList.remove('confirming');
            } finally {
                accepting.delete(projectId);
            }
            return;
        }
        const trigger = e.target.closest('.project-delete-trigger');
        if (trigger) {
            e.stopPropagation();
            const wrap = trigger.closest('.project-delete-wrap');
            if (!wrap) return;
            if (activeDeleteWrap && activeDeleteWrap !== wrap) collapseActiveDelete();
            wrap.classList.add('expanded');
            activeDeleteWrap = wrap;
            activeDeleteTimer = setTimeout(() => collapseActiveDelete(), 3000);
            return;
        }

        const confirmBtn = e.target.closest('.project-delete-confirm');
        if (confirmBtn) {
            e.stopPropagation();
            collapseActiveDelete();
            const projectId = confirmBtn.dataset.id;
            if (!projectId) return;
            confirmBtn.disabled = true;
            confirmBtn.textContent = '删除中...';
            try {
                await call(api.projectForgeDeleteProject(projectId, getSignature()));
                toast('工程已删除（仅数据库记录）', 'info');
                await loadProjects();
                if (state.currentId === projectId) {
                    if ($('include-deleted').checked) {
                        await selectProject(projectId, { keepTab: true });
                    } else {
                        state.currentId = null;
                        showProjectView(false);
                    }
                }
            } catch (err) {
                toast(`删除工程失败：${err.message}`, 'error');
                confirmBtn.disabled = false;
                confirmBtn.textContent = '是否删除工程？';
            }
            return;
        }

        const item = e.target.closest('.project-item');
        if (item) selectProject(item.dataset.id, { ledgerId: item.dataset.ledger || null });
    });

    document.querySelector('.tabs').addEventListener('click', e => {
        const tab = e.target.closest('.tab');
        if (tab) switchTab(tab.dataset.tab);
    });

    abortInlineConfirmRef = () => {
        collapseAccept();
        collapseActiveDelete();
    };

    $('pane-timeline').addEventListener('click', e => {
        const more = e.target.closest('[data-timeline-more]');
        if (more) { loadMoreTimeline(more); return; }
        const row = e.target.closest('.node-row');
        if (row) {
            if (row.dataset.nodeRef) openNodeByRef(row.dataset.nodeRef);
            else openNode(row.dataset.node);
            return;
        }
        const head = e.target.closest('.tl-head, .tl-reason');
        if (head) toggleBatch(head.closest('.tl-item'));
    });

    $('pane-files').addEventListener('click', e => {
        const row = e.target.closest('tr[data-file]');
        if (row) historyByFilters({ file: row.dataset.file });
    });

    $('pane-overview').addEventListener('click', e => {
        const jump = e.target.closest('[data-jump-project]');
        if (jump) {
            jumpToLedgerProject(jump.dataset.jumpLedger || 'vchat', jump.dataset.jumpProject);
            return;
        }
        const btn = e.target.closest('[data-history-maid]');
        if (btn) historyByFilters({ byMaid: btn.dataset.historyMaid });
    });

    $('history-form').addEventListener('submit', e => {
        e.preventDefault();
        const filters = Object.fromEntries(new FormData(e.target).entries());
        runHistorySearch(filters);
    });

    $('history-results').addEventListener('click', e => {
        const row = e.target.closest('tr[data-node]');
        if (row) {
            if (row.dataset.nodeRef) openNodeByRef(row.dataset.nodeRef);
            else openNode(row.dataset.node);
        }
    });

    $('node-modal').addEventListener('click', e => {
        const jump = e.target.closest('[data-jump-project]');
        if (jump) {
            const targetNode = Number(jump.dataset.jumpNode) || null;
            closeNodeModal();
            jumpToLedgerProject(jump.dataset.jumpLedger || 'vchat', jump.dataset.jumpProject, targetNode);
            return;
        }
        if (e.target === $('node-modal') || e.target.closest('[data-close-modal]')) closeNodeModal();
    });
    $('diff-wrap-btn').addEventListener('click', toggleDiffWrap);
    $('revert-before-btn').addEventListener('click', () => revertCurrent('before'));
    $('revert-after-btn').addEventListener('click', () => revertCurrent('after'));

    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (!$('confirm-modal').hidden) $('confirm-cancel').click();
        else if (!$('node-modal').hidden) closeNodeModal();
    });

    let lastFocusRefresh = 0;
    const refreshOnReturn = () => {
        if (Date.now() - lastFocusRefresh < 1500 || !$('node-modal').hidden) return;
        lastFocusRefresh = Date.now();
        refreshLedgerCatalog();
        loadProjects();
    };
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            syncLedgerSubscription(state.currentLedgerId);
            refreshOnReturn();
        } else if (state.subscribedExternalKey) {
            // 窗口隐藏时暂停外部 WAL 心跳并释放句柄，切回前台自动续订
            Promise.resolve(api?.unsubscribeMainState?.('project-forge.ledger', state.subscribedExternalKey)).catch(() => {});
            state.subscribedExternalKey = null;
        }
    });

    const scheduleAutoRefresh = debounce(async payload => {
        if (!$('node-modal').hidden) return;
        const evtLedger = payload?.ledgerId || 'vchat';
        if (state.currentLedgerId !== 'all'
            && state.currentLedgerId !== evtLedger
            && state.activeProjectLedgerId !== evtLedger
            && !state.activeGroupPayload) {
            return;
        }
        await loadProjects();
        if (state.activeGroupPayload) {
            await openCompositeGroup(state.activeGroupPayload.members, state.activeGroupPayload.name, { switchBlueprint: false });
            return;
        }
        if (state.currentId) {
            const hitList = Array.isArray(payload?.projectIds) && payload.projectIds.includes(state.currentId);
            const hitGuardian = payload?.guardianProjectId && payload.guardianProjectId === state.currentId;
            if (!payload?.projectId || payload.projectId === state.currentId || hitList || hitGuardian) {
                await selectProject(state.currentId, { keepTab: true, ledgerId: state.activeProjectLedgerId });
            }
        }
    }, 160);

    if (typeof api?.onProjectForgeChanged === 'function') {
        api.onProjectForgeChanged(payload => {
            scheduleAutoRefresh(payload);
        });
        Promise.resolve(api.subscribeMainState?.('project-forge')).catch(() => {});
    }
}

async function jumpToLedgerProject(ledgerId, projectId, nodeId = null) {
    const targetLid = String(ledgerId || 'vchat');
    const targetPid = String(projectId || '');
    if (!targetPid) return;
    if (state.currentLedgerId !== 'all' && state.currentLedgerId !== targetLid) {
        await switchNavigation(targetLid);
    }
    await selectProject(targetPid, { ledgerId: targetLid });
    document.querySelector(`.project-item[data-id="${CSS.escape(targetPid)}"][data-ledger="${CSS.escape(targetLid)}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    if (nodeId) {
        await openNode(nodeId, { ledgerId: targetLid, projectId: targetPid });
    }
}

function bindFederationEvents() {
    $('ledger-select')?.addEventListener('change', e => {
        switchNavigation(e.target.value);
    });

    $('ledger-mount-btn')?.addEventListener('click', async () => {
        if (typeof api?.projectForgeMountLedger !== 'function') return;
        try {
            const res = await call(api.projectForgeMountLedger({ pickDialog: true }));
            if (res?.canceled || !res?.mounted) return;
            toast(`已挂载外部只读账本：${res.mounted.label}`, 'success');
            await refreshLedgerCatalog();
            await switchNavigation(res.mounted.id);
        } catch (error) {
            toast(`挂载账本失败：${error.message}`, 'error');
        }
    });

    $('ledger-unmount-btn')?.addEventListener('click', async () => {
        if (state.navValue.startsWith('group:')) {
            const key = state.navValue.slice('group:'.length);
            try {
                await call(api.projectForgeDeleteOverlay('project_group', key));
                toast('已删除保存的联合工程编组', 'info');
                await refreshLedgerCatalog();
                await switchNavigation('all');
            } catch (error) {
                toast(`删除编组失败：${error.message}`, 'error');
            }
            return;
        }
        const lid = state.currentLedgerId;
        if (!lid || lid === 'vchat' || lid === 'all') return;
        try {
            await call(api.projectForgeUnmountLedger(lid));
            toast('已卸载收藏的外部账本', 'info');
            await refreshLedgerCatalog();
            await switchNavigation('vchat');
        } catch (error) {
            toast(`卸载失败：${error.message}`, 'error');
        }
    });

    $('group-mode-btn')?.addEventListener('click', async () => {
        state.groupMode = !state.groupMode;
        if (state.groupMode && state.currentLedgerId === 'vchat' && state.ledgers.length > 1) {
            // 开启编组时若外部有账本，自动切至全景列表方便跨库勾选
            await switchNavigation('all', { persist: false });
        }
        updateGroupBuilderUi();
        renderProjectList();
    });

    $('group-auto-24h-btn')?.addEventListener('click', async () => {
        if (state.currentLedgerId !== 'all') {
            await switchNavigation('all', { persist: false });
        }
        const cutoff = Date.now() - 24 * 3600 * 1000;
        const recent = state.projects
            .filter(p => !p.deleted_at && (Date.parse(p.stats?.lastAt || p.updated_at || '') || 0) >= cutoff)
            .slice(0, 8);
        const picked = recent.length ? recent : state.projects.filter(p => !p.deleted_at).slice(0, 5);
        if (!picked.length) {
            toast('没有可用于合流的工程。', 'error');
            return;
        }
        state.selectedGroupMembers.clear();
        for (const p of picked) {
            const lid = p.ledgerId || 'vchat';
            state.selectedGroupMembers.set(`${lid}::${p.id}`, { ledgerId: lid, projectId: p.id, name: p.name });
        }
        updateGroupBuilderUi();
        renderProjectList();
        await openCompositeGroup([...state.selectedGroupMembers.values()], '近期活跃跨端联合脉络');
    });

    $('group-launch-btn')?.addEventListener('click', async () => {
        const members = [...state.selectedGroupMembers.values()];
        if (!members.length) return;
        await openCompositeGroup(members, `联合编组 (${members.length} 工程)`);
    });

    $('group-save-btn')?.addEventListener('click', async () => {
        const members = [...state.selectedGroupMembers.values()];
        if (!members.length || typeof api?.projectForgeSetOverlay !== 'function') return;
        const defaultName = members.slice(0, 2).map(m => m.name).join(' + ') + (members.length > 2 ? ` 等${members.length}项` : '');
        const groupKey = `grp-${Date.now().toString(36)}`;
        try {
            await call(api.projectForgeSetOverlay('project_group', groupKey, {
                name: defaultName.slice(0, 60),
                members: members.map(({ ledgerId, projectId }) => ({ ledgerId, projectId })),
            }));
            toast(`已保存联合编组：${defaultName}`, 'success');
            state.groupMode = false;
            updateGroupBuilderUi();
            await refreshLedgerCatalog();
            await switchNavigation(`group:${groupKey}`);
        } catch (error) {
            toast(`保存编组失败：${error.message}`, 'error');
        }
    });

    $('project-header')?.addEventListener('click', async e => {
        const adoptBtn = e.target.closest('[data-adopt-path]');
        if (adoptBtn) {
            adoptBtn.disabled = true;
            adoptBtn.textContent = '纳管中…';
            try {
                await call(api.projectForgeAdoptWorkspace({
                    path: adoptBtn.dataset.adoptPath,
                    alias: adoptBtn.dataset.adoptAlias || '',
                }));
                toast('已顺手纳管至 VChat 全局工作区！', 'success');
                if (state.currentId && !state.detail?.isCompositeGroup) {
                    await selectProject(state.currentId, { keepTab: true, ledgerId: state.activeProjectLedgerId });
                }
            } catch (error) {
                toast(`纳管工作区失败：${error.message}`, 'error');
                adoptBtn.disabled = false;
                adoptBtn.textContent = '＋ 顺手纳管至 VChat 工作区';
            }
            return;
        }
        const jump = e.target.closest('[data-jump-project]');
        if (jump) {
            await jumpToLedgerProject(jump.dataset.jumpLedger || 'vchat', jump.dataset.jumpProject);
        }
    });

    $('node-send-chat-btn')?.addEventListener('click', async () => {
        const detail = state.currentNode;
        if (!detail || typeof api?.sourceSendToChat !== 'function') return;
        const { node, before, after } = detail;
        if (before?.binary || after?.binary) return;
        const targetLid = detail._contextLedgerId || 'vchat';
        const targetPid = detail._contextProjectId || state.currentId;
        const projMeta = detail._contextProjectMeta || state.detail?.project || {};
        const ri = projMeta.rootInfo || {};
        const ledgerBadge = projMeta.ledgerBadge || (targetLid === 'vchat' ? 'VChat' : targetLid);
        const wsAlias = ri.workspaceAlias || projMeta.workspace_alias || '';
        const aliasHeader = `${ledgerBadge}:${targetPid} · n${node.id}${wsAlias ? ' @ ' + wsAlias : ''}`;
        const subpath = String(projMeta.subpath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const cleanFile = String(node.file_path || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const relPath = subpath && cleanFile ? `${subpath}/${cleanFile}` : (cleanFile || 'snapshot.diff');
        const fmt = window.VCPCodeContextFormat;
        const snippetText = fmt?.formatUnifiedNodeDiffSnippet
            ? fmt.formatUnifiedNodeDiffSnippet({
                beforeText: before?.exists ? before.text : '',
                afterText: after?.exists ? after.text : '',
                op: node.op,
            })
            : (after?.exists ? after.text : '').slice(0, 8000);
        try {
            const ack = await call(api.sourceSendToChat({
                kind: 'diff-hunk',
                target: 'main',
                focusComposer: true,
                ...(ri.vchatWorkspaceId ? { workspaceId: ri.vchatWorkspaceId } : {}),
                workspaceAlias: aliasHeader,
                items: [{
                    relPath,
                    language: 'diff',
                    snippetText,
                    bufferState: 'diff-hunk',
                }],
            }));
            if (ack?.ok === false) {
                toast(`引用到对话未完成：${ack.error || '主窗口未就绪'}`, 'error');
                return;
            }
            toast(`已将 ${ledgerBadge}:${targetPid} n${node.id} 快照 Diff 引用投递至主对话`, 'success');
        } catch (error) {
            toast(`投递到对话失败：${error.message}`, 'error');
        }
    });
}

// 聊天窗口侧栏「完整记录与回退」：打开前写下要看的工程，这里读一次就删掉（支持跨库自动寻址）
const FOCUS_KEY = 'vcp-projectforge-focus';
const FOCUS_MAX_AGE_MS = 60 * 1000;

function takeFocusRequest() {
    let request = null;
    try {
        request = JSON.parse(localStorage.getItem(FOCUS_KEY) || 'null');
        localStorage.removeItem(FOCUS_KEY);
    } catch { return null; }
    if (!request?.id || !(Date.now() - Number(request.at) < FOCUS_MAX_AGE_MS)) return null;
    return {
        id: String(request.id),
        ledgerId: typeof request.ledgerId === 'string' && request.ledgerId ? request.ledgerId : null,
        nodeId: Number.isInteger(Number(request.nodeId)) && Number(request.nodeId) > 0 ? Number(request.nodeId) : null,
    };
}

async function applyFocusRequest() {
    const req = takeFocusRequest();
    if (!req) return;
    if (req.ledgerId && req.ledgerId !== state.currentLedgerId && state.currentLedgerId !== 'all') {
        await switchNavigation(req.ledgerId, { persist: false });
    }
    let matchedLedger = req.ledgerId || state.projects.find(p => p.id === req.id)?.ledgerId || null;
    if (!state.projects.some(p => p.id === req.id) && !$('include-deleted').checked) {
        $('include-deleted').checked = true;
        await loadProjects();
        matchedLedger = matchedLedger || state.projects.find(p => p.id === req.id)?.ledgerId || null;
    }
    if (!state.projects.some(p => p.id === req.id) && typeof api?.projectForgeResolveProject === 'function') {
        try {
            const resolved = await call(api.projectForgeResolveProject(req.id, { includeDeleted: true }));
            if (resolved?.ledgerId) {
                await switchNavigation(resolved.ledgerId, { persist: false });
                matchedLedger = resolved.ledgerId;
            }
        } catch { /* not found across ledgers */ }
    }
    if (!state.projects.some(p => p.id === req.id)) {
        toast(`没有在任何已挂载账本中找到工程 ${req.id}`, 'error');
        return;
    }
    const finalLedger = matchedLedger || 'vchat';
    await selectProject(req.id, { ledgerId: finalLedger });
    document.querySelector(`.project-item[data-id="${CSS.escape(req.id)}"]`)?.scrollIntoView({ block: 'nearest' });
    if (req.nodeId) {
        await openNode(req.nodeId, { ledgerId: finalLedger, projectId: req.id });
    }
}

let requestedThemeMode = 'dark';

function resolveIsLightTheme(mode) {
    if (mode === 'light') return true;
    if (mode === 'dark') return false;
    if (typeof window.matchMedia === 'function') {
        return !window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return false;
}

function applyTheme(theme) {
    if (typeof theme === 'string' && theme.trim()) {
        requestedThemeMode = theme.trim();
    }
    const isLight = resolveIsLightTheme(requestedThemeMode);
    document.body.classList.toggle('light-theme', isLight);
    document.body.dataset.vcpTheme = isLight ? 'light' : 'dark';
    document.documentElement.style.colorScheme = isLight ? 'light' : 'dark';
    if (state.diffView) {
        const cmTheme = isLight ? 'default' : 'material-darker';
        try {
            state.diffView.editor()?.setOption('theme', cmTheme);
            state.diffView.leftOriginal()?.setOption('theme', cmTheme);
        } catch { /* ignore */ }
    }
}

if (typeof window.matchMedia === 'function') {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
        if (requestedThemeMode === 'system' || requestedThemeMode === 'auto') {
            applyTheme(requestedThemeMode);
        }
    });
}

document.addEventListener('DOMContentLoaded', async () => {
    if (!api?.projectForgeListProjects) {
        document.body.innerHTML = '<p style="padding:24px">当前窗口没有 ProjectForge API，请从 VChat 托盘打开。</p>';
        return;
    }
    try {
        const settings = await api.loadSettings?.();
        if (settings?.currentThemeMode) applyTheme(settings.currentThemeMode);
        api.onThemeUpdated?.(applyTheme);
    } catch { /* ignore */ }
    bindEvents();
    bindFederationEvents();
    await initSignature();
    await refreshLedgerCatalog();
    const savedNav = (() => { try { return localStorage.getItem(LEDGER_NAV_KEY) || 'vchat'; } catch { return 'vchat'; } })();
    if (savedNav && savedNav !== 'vchat' && [...($('ledger-select')?.options || [])].some(o => o.value === savedNav)) {
        await switchNavigation(savedNav, { persist: false });
    } else {
        await loadProjects();
    }
    await applyFocusRequest();
    window.addEventListener('storage', (event) => {
        if (event.key === FOCUS_KEY && event.newValue) applyFocusRequest();
    });
    api.windowReady?.('project-forge');
});