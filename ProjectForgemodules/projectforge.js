// ProjectForgemodules/projectforge.js
// ProjectForge 施工图 GUI：数据库展示器。只读浏览；唯一写操作为带署名的单文件回退。
'use strict';

const api = window.utilityAPI || window.electronAPI;
const SIGNATURE_KEY = 'vcp-projectforge-signature';
const DIFF_WRAP_KEY = 'vcp-projectforge-diff-wrap';

const state = {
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
    el.textContent = message;
    el.className = `toast ${type}`;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, type === 'error' ? 5000 : 2600);
}

function statusBadge(project, interactive = false) {
    if (project.deleted_at) return '<span class="badge deleted">已删除</span>';
    const s = project.status || 'active';
    if (interactive && s === 'review') {
        return `<button type="button" class="badge review project-accept" data-id="${escapeHtml(project.id)}" title="点击后再次确认，手动验收工程">待验收</button>`;
    }
    return `<span class="badge ${escapeHtml(s)}">${escapeHtml(STATUS_LABEL[s] || s)}</span>`;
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

/** CodeMirror 按 \n 分行并丢弃 \r；diff 必须在同样的文本上计算，否则 CRLF 文件字级标记错位、甚至整篇标红。 */
function normalizeEol(text) {
    return String(text || '').replace(/\r\n?/g, '\n');
}

function countLines(text) {
    let n = 1;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
    return n;
}

// 不超过该行数时一次性渲染全部行（相同段落已折叠，实际 DOM 量通常很小）
const DIFF_FULL_RENDER_MAX_LINES = 1500;

/** 施工图节点与 Git 侧栏共用的只读 MergeView。left = 改动前，right = 改动后。 */
function createDiffMergeView(container, { left, right, filePath }) {
    const lines = Math.max(countLines(left), countLines(right));
    return CodeMirror.MergeView(container, {
        // origLeft = 改动前（删除标红），value = 改动后（新增标绿）。
        // value=前 / orig=后 会让 MergeView 把增删方向完全颠倒。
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
        // 中小文件全量渲染：滚动时两侧编辑器不再重绘，行高也不再变化，
        // 避免 align 模式在滚动中反复清空并重建所有对齐占位（换行模式下最明显）
        viewportMargin: lines <= DIFF_FULL_RENDER_MAX_LINES ? Infinity : 30,
        // 语法高亮后台任务切成短片，避免默认 100ms 的长任务卡帧
        workTime: 16,
        workDelay: 50,
    });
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

// ============================ 工程列表 ============================

async function loadProjects() {
    try {
        state.projects = await call(api.projectForgeListProjects({
            includeDeleted: $('include-deleted').checked,
            includeHome: true, // 列表只带当前工作一句和主工作标记
        }));
        renderProjectList();
        if (state.currentId && !state.projects.some(p => p.id === state.currentId)) {
            state.currentId = null;
            showProjectView(false);
        }
    } catch (error) {
        $('project-list').innerHTML = `<li class="muted" style="padding:12px">加载失败：${escapeHtml(error.message)}</li>`;
    }
}

function renderProjectList() {
    const term = $('project-search').value.trim().toLowerCase();
    const list = state.projects.filter(p => !term
        || p.name.toLowerCase().includes(term)
        || p.id.toLowerCase().includes(term)
        || (p.maids || []).some(m => m && m.toLowerCase().includes(term)));
    const ul = $('project-list');
    if (!list.length) {
        ul.innerHTML = '<li class="muted" style="padding:12px">没有工程。Agent 通过 ProjectForge CreateProject 创建后会出现在这里。</li>';
        return;
    }
    // 整表重绘（验收、删除、changed 推送的自动刷新）保留用户当前的滚动位置
    const scrollTop = ul.scrollTop;
    ul.innerHTML = list.map(p => `
        <li class="project-item${p.id === state.currentId ? ' active' : ''}${p.deleted_at ? ' deleted' : ''}" data-id="${escapeHtml(p.id)}">
            <div class="row"><span class="name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>${statusBadge(p, true)}</div>
            ${window.forgePlan?.summary(p) || ''}
            <div class="sub"><code>${escapeHtml(p.id)}</code> · ${escapeHtml(p.workspace_alias || '-')} · Todo ${escapeHtml(p.progress?.text || '无')}</div>
            <div class="sub meta-line">
                <span>${p.stats?.nodeCount || 0} 次变动 · 最近 ${escapeHtml(fmtTime(p.stats?.lastAt || p.updated_at))}</span>
                ${p.status === 'accepted' && !p.deleted_at ? `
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
        </li>`).join('');
    ul.scrollTop = scrollTop; // 同步回写，避免下一帧才恢复导致闪回顶部
}

// ============================ 工程详情 ============================

function showProjectView(show) {
    $('project-view').hidden = !show;
    $('empty-state').hidden = show;
}

let projectReadSeq = 0;
async function selectProject(projectId, { keepTab = false } = {}) {
    const seq = ++projectReadSeq;
    state.currentId = projectId;
    renderProjectList();
    try {
        // 读工作计划失败不影响施工记录。
        const [detail, home] = await Promise.all([
            call(api.projectForgeGetProject(projectId)),
            window.forgePlan?.read(projectId),
        ]);
        // 读取期间又选了别的工程或重新读取过，以最后一次为准
        if (seq !== projectReadSeq || state.currentId !== projectId) return;
        state.detail = { ...detail, home };
    } catch (error) {
        if (seq !== projectReadSeq || state.currentId !== projectId) return;
        toast(`读取工程失败：${error.message}`, 'error');
        return;
    }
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

function renderHeader() {
    const { project } = state.detail;
    const ri = project.rootInfo || {};
    $('project-header').innerHTML = `
        <div class="pf-header-bar">
            <h2>${escapeHtml(project.name)} ${statusBadge(project)}</h2>
            <div class="pf-header-actions">
                <button id="scan-impact-btn" class="btn small" type="button" data-scan-impact title="比对工作树与工程末态快照，检查移除的导出符号是否在仓内仍被下游引用">🩺 实况断链体检</button>
            </div>
        </div>
        <div class="header-meta">
            <span>ID <code>${escapeHtml(project.id)}</code></span>
            <span>工作区 ${escapeHtml(ri.workspaceAlias || project.workspace_alias || '-')}</span>
            <span title="${escapeHtml(ri.root)}">根目录 <code>${escapeHtml(ri.root || project.root)}</code></span>
            <span>创建者 ${maidHtml(project.created_by)}</span>
            <span>创建于 ${escapeHtml(fmtTime(project.created_at))}</span>
        </div>
        <div id="write-impact-drawer" class="pf-impact-drawer" hidden></div>
        ${ri.writable === false ? `<div class="warn-line">⚠ ${escapeHtml(ri.blockedReason || '工程只读')}（无法回退）</div>` : ''}
        ${project.deleted_at ? `<div class="warn-line">⚠ 工程已被 ${escapeHtml(project.deleted_by ? '@' + project.deleted_by : '')} 删除（仅数据库记录）</div>` : ''}`;
}

async function runWriteImpactScan() {
    const projectId = state.currentId;
    const drawer = $('write-impact-drawer');
    const btn = $('scan-impact-btn');
    if (!projectId || !drawer || typeof api.projectForgeScanWriteImpact !== 'function') return;
    if (btn) { btn.disabled = true; btn.textContent = '🩺 体检中…'; }
    drawer.hidden = false;
    drawer.className = 'pf-impact-drawer';
    drawer.textContent = '正在核对磁盘工作树新鲜度并扫描跨文件导出引用…';
    try {
        const res = await call(api.projectForgeScanWriteImpact(projectId));
        if (state.currentId !== projectId || !$('write-impact-drawer')) return;
        const target = $('write-impact-drawer');
        const closeBtn = '<button type="button" class="git-icon-btn" data-close-impact title="收起体检抽屉">✕</button>';
        if (!res.fresh) {
            target.className = 'pf-impact-drawer status-gated';
            const divList = Array.isArray(res.divergedFiles) && res.divergedFiles.length
                ? `<ul class="pf-impact-list">${res.divergedFiles.map(d => `<li><code>${escapeHtml(d.filePath)}</code></li>`).join('')}</ul>`
                : '';
            target.innerHTML = `<div class="pf-impact-head"><span>⏸ 已启用新鲜度安全门控（零假阳性保护）</span>${closeBtn}</div><div>${escapeHtml(res.reason || '当前磁盘状态不满足实况断链扫描前置条件。')}</div>${divList}`;
            return;
        }
        const broken = Array.isArray(res.brokenExports) ? res.brokenExports : [];
        const tests = Array.isArray(res.affectedTests) ? res.affectedTests : [];
        if (broken.length > 0) {
            target.className = 'pf-impact-drawer status-broken';
            const brokenHtml = `<ul class="pf-impact-list">${broken.map(item => {
                const callers = Array.isArray(item.callers) && item.callers.length
                    ? ` → 仍被引用：${item.callers.map(c => `<code>${escapeHtml(`${c.file || c.path}:${c.line || 1}`)}</code>`).join('、')}`
                    : '';
                return `<li>移除导出 <code>${escapeHtml(`${item.file || item.path}#${item.symbol || item.name}`)}</code>${callers}</li>`;
            }).join('')}</ul>`;
            const testNote = tests.length
                ? `<div class="muted" style="margin-top:6px">建议回归单测：${tests.slice(0, 6).map(t => `<code>${escapeHtml(typeof t === 'string' ? t : (t.file || t.path || ''))}</code>`).join('、')}</div>`
                : '';
            target.innerHTML = `<div class="pf-impact-head"><span style="color:var(--pf-danger)">⚠ 检出 ${broken.length} 处疑似存活导出断链（已核验 ${res.checkedFiles || 0} 个改动文件）</span>${closeBtn}</div>${brokenHtml}${testNote}`;
            return;
        }
        target.className = 'pf-impact-drawer status-clean';
        const testNote = tests.length
            ? `<div class="muted" style="margin-top:4px">关联回归测试：${tests.slice(0, 6).map(t => `<code>${escapeHtml(typeof t === 'string' ? t : (t.file || t.path || ''))}</code>`).join('、')}</div>`
            : '';
        target.innerHTML = `<div class="pf-impact-head"><span style="color:var(--pf-ok)">✓ 实况体检通过（${res.checkedFiles || 0} 个改动文件与末态快照一致，0 处导出断链）</span>${closeBtn}</div>${res.reason ? `<div>${escapeHtml(res.reason)}</div>` : ''}${testNote}`;
    } catch (error) {
        if ($('write-impact-drawer')) {
            $('write-impact-drawer').className = 'pf-impact-drawer status-broken';
            $('write-impact-drawer').textContent = `断链体检失败：${error.message}`;
        }
    } finally {
        if ($('scan-impact-btn')) {
            $('scan-impact-btn').disabled = false;
            $('scan-impact-btn').textContent = '🩺 实况断链体检';
        }
    }
}

function renderOverview() {
    const { project, todos, contributors } = state.detail;
    const st = project.stats || {};
    const todoHtml = todos.length ? `<ul class="todo-list">${todos.map(t => `
        <li>
            <span class="todo-state ${escapeHtml(t.status)}">${escapeHtml(TODO_LABEL[t.status] || t.status)}</span>
            <span>#${t.seq} ${escapeHtml(t.title)}${t.note ? `<div class="note">${escapeHtml(t.note)}</div>` : ''}</span>
            <span class="muted" style="margin-left:auto;font-size:12px;white-space:nowrap">${t.updated_by ? maidHtml(t.updated_by) : ''} ${escapeHtml(fmtTime(t.updated_at))}</span>
        </li>`).join('')}</ul>` : '<p class="muted">暂无 todo</p>';

    const topics = Array.isArray(state.detail.workTopics)
        ? state.detail.workTopics
        : (Array.isArray(project.work_topics) ? project.work_topics : []);
    const topicsSectionHtml = topics.length ? `
        <div class="section-title">施工话题</div>
        <div class="pf-topic-strip">${topics.map(wt => {
            const tid = String(wt.topic_id || '').trim();
            const isVirtual = tid.startsWith('vtopic_');
            const shortId = tid.length > 22 ? `${tid.slice(0, 12)}…${tid.slice(-6)}` : tid;
            return `<button type="button" class="pf-topic-pill${isVirtual ? ' virtual' : ''}" data-copy-topic="${escapeHtml(tid)}" title="点击复制施工话题 ID：${escapeHtml(tid)}（登记于 ${escapeHtml(fmtTime(wt.registered_at))}）">${state.detail.home?.mainTopicIds?.includes(tid) ? '主工作 · ' : ''}${isVirtual ? '📡 外部会话' : '💬 施工话题'} ${maidHtml(wt.maid)} <code>${escapeHtml(shortId)}</code></button>`;
        }).join('')}</div>` : '';

    const roleHtml = contributors.length ? `<table class="grid"><thead><tr><th>施工角色</th><th>批次</th><th>增删</th><th>最近活动</th><th></th></tr></thead><tbody>${contributors.map(c => `
        <tr>
            <td>${maidHtml(c.maid, c.maid ? null : 'external')}</td>
            <td>${c.batches}</td>
            <td><span class="plus">+${c.added}</span> / <span class="minus">-${c.removed}</span></td>
            <td class="muted">${escapeHtml(fmtTime(c.last_at))}</td>
            <td>${c.maid ? `<button class="btn" data-history-maid="${escapeHtml(c.maid)}">查看其改动</button>` : ''}</td>
        </tr>`).join('')}</tbody></table>` : '<p class="muted">暂无</p>';

    window.forgePlan?.render(state.detail);
    $('pf-overview-stats').innerHTML = `
        <div class="section-title">进度</div>
        <div class="stat-grid">
            <div class="stat"><div class="v">${escapeHtml(project.progress?.text || '无')}</div><div class="k">Todo 完成</div>${progressBar(project.progress)}</div>
            <div class="stat"><div class="v">${st.nodeCount || 0}</div><div class="k">变动节点</div></div>
            <div class="stat"><div class="v">${st.fileCount || 0}</div><div class="k">涉及文件</div></div>
            <div class="stat"><div class="v"><span class="plus">+${st.added || 0}</span> <span class="minus">-${st.removed || 0}</span></div><div class="k">累计增删行</div></div>
            <div class="stat"><div class="v" style="font-size:14px">${escapeHtml(fmtTime(st.lastAt))}</div><div class="k">最近变动</div></div>
        </div>
        <div class="section-title">Todo</div>
        ${todoHtml}${topicsSectionHtml}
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
    button.disabled = true;
    button.textContent = '加载中…';
    try {
        const page = await call(api.projectForgeGetTimeline(projectId, {
            beforeBatch: detail.timelineBeforeBatch, limit: 100,
        }));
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
    return timeline.map(b => `
        <div class="tl-item kind-${escapeHtml(b.kind)}" data-batch="${b.id}">
            <div class="tl-card">
                <div class="tl-head">
                    <code>b${b.id}</code>
                    <span class="badge">${escapeHtml(KIND_LABEL[b.kind] || b.kind)}</span>
                    ${maidHtml(b.maid, b.kind)}
                    <span class="muted">${escapeHtml(fmtTime(b.created_at))}</span>
                    <span class="muted">${b.node_count} 个节点 · <span class="plus">+${b.added}</span>/<span class="minus">-${b.removed}</span></span>
                </div>
                <div class="tl-reason">${escapeHtml(b.reason || '（未记录原因）')}</div>
                <div class="muted" style="font-size:12px;margin-top:4px">${b.files.slice(0, 6).map(f => `<code>${escapeHtml(f)}</code>`).join('、')}${b.files.length > 6 ? ` 等 ${b.files.length} 个` : ''}</div>
                <div class="tl-nodes"></div>
            </div>
        </div>`).join('');
}

function nodeRowHtml(n) {
    return `
        <div class="node-row" data-node="${n.id}">
            <code>n${n.id}</code>
            ${opBadge(n.op)}
            <span class="path mono" title="${escapeHtml(n.file_path)}">${escapeHtml(n.file_path)}</span>
            <span class="muted">${escapeHtml(n.reason || n.summary || '')}</span>
            <span class="pf-symbol-chips" data-tl-sym="${n.id}" hidden></span>
            <span><span class="plus">+${n.added}</span>/<span class="minus">-${n.removed}</span></span>
        </div>`;
}

function formatSymbolPillsInline(entry, maxCount = 5) {
    if (!entry || !Array.isArray(entry.symbols) || !entry.symbols.length) return '';
    const prefixOf = c => (c === 'added' ? '+' : c === 'removed' ? '−' : '~');
    const pills = entry.symbols.slice(0, maxCount).map(sym => {
        const cls = sym.change === 'added' ? 'sym-added' : (sym.change === 'removed' ? 'sym-removed' : 'sym-modified');
        const label = sym.qualified || sym.name || '';
        return `<span class="pf-sym-chip ${cls}" title="${escapeHtml(`${sym.kind || 'symbol'} ${label}`)}">${prefixOf(sym.change)}${escapeHtml(label)}</span>`;
    }).join('');
    const rest = Math.max(0, (Number(entry.totalChanged) || entry.symbols.length) - maxCount);
    return pills + (rest > 0 ? `<span class="pf-sym-more">+${rest}</span>` : '');
}

async function hydrateTimelineSymbols(box, nodes) {
    if (typeof api.projectForgeGetNodeDiffSymbols !== 'function' || !Array.isArray(nodes) || !nodes.length) return;
    const items = nodes
        .filter(n => n.op !== 'external' && (n.before_hash || n.after_hash))
        .slice(0, 32)
        .map(n => ({
            key: String(n.id),
            filePath: n.file_path || '',
            beforeHash: n.before_hash || null,
            afterHash: n.after_hash || null,
        }));
    if (!items.length) return;
    try {
        const res = await call(api.projectForgeGetNodeDiffSymbols(items));
        if (!box.isConnected) return;
        const byKey = res?.byKey || {};
        for (const item of items) {
            const html = formatSymbolPillsInline(byKey[item.key], 3);
            if (!html) continue;
            const slot = box.querySelector(`[data-tl-sym="${CSS.escape(item.key)}"]`);
            if (slot) { slot.innerHTML = html; slot.hidden = false; }
        }
    } catch (_e) { /* ignore progressive enhancement failure */ }
}

async function toggleBatch(item) {
    const open = item.classList.toggle('open');
    const box = item.querySelector('.tl-nodes');
    if (!open || box.dataset.loaded) return;
    box.innerHTML = '<p class="muted">加载中...</p>';
    try {
        const { nodes } = await call(api.projectForgeGetBatch(state.currentId, Number(item.dataset.batch)));
        box.innerHTML = nodes.map(nodeRowHtml).join('') || '<p class="muted">无节点</p>';
        box.dataset.loaded = '1';
        void hydrateTimelineSymbols(box, nodes);
    } catch (error) {
        box.innerHTML = `<p class="muted">加载失败：${escapeHtml(error.message)}</p>`;
    }
}

function renderFiles() {
    const { files } = state.detail;
    $('pane-files').innerHTML = files.length ? `
        <table class="grid"><thead><tr><th>文件</th><th>改动次数</th><th>增删</th><th>最近节点</th></tr></thead><tbody>
        ${files.map(f => `
            <tr class="clickable" data-file="${escapeHtml(f.file_path)}" title="查看该文件的全部变动">
                <td class="mono">${escapeHtml(f.file_path)}</td>
                <td>${f.edits}</td>
                <td><span class="plus">+${f.added || 0}</span> / <span class="minus">-${f.removed || 0}</span></td>
                <td><code>n${f.last_node}</code></td>
            </tr>`).join('')}
        </tbody></table>` : '<p class="muted">暂无改动文件</p>';
}

function renderReport() {
    const { project } = state.detail;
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
    box.innerHTML = '<p class="muted">搜索中...</p>';
    try {
        const rows = await call(api.projectForgeSearchHistory({ projectId: state.currentId, limit: 300, ...filters }));
        if (!rows.length) {
            box.innerHTML = '<p class="muted">没有匹配的记录。</p>';
            return;
        }
        box.innerHTML = `
            <div class="muted" style="margin-bottom:8px">共 ${rows.length} 条</div>
            <table class="grid"><thead><tr><th>节点</th><th>操作</th><th>文件</th><th>操作者</th><th>原因</th><th>增删</th><th>时间</th></tr></thead><tbody>
            ${rows.map(r => `
                <tr class="clickable" data-node="${r.id}">
                    <td><code>n${r.id}</code><div class="muted"><code>b${r.batch_id}</code></div></td>
                    <td>${opBadge(r.op)}</td>
                    <td class="mono">${escapeHtml(r.file_path)}</td>
                    <td>${maidHtml(r.maid, r.batch_kind)}</td>
                    <td>${escapeHtml(r.effective_reason || r.summary || '（未记录原因）')}</td>
                    <td><span class="plus">+${r.added}</span>/<span class="minus">-${r.removed}</span></td>
                    <td class="muted">${escapeHtml(fmtTime(r.created_at))}</td>
                </tr>`).join('')}
            </tbody></table>`;
    } catch (error) {
        box.innerHTML = `<p class="muted">搜索失败：${escapeHtml(error.message)}</p>`;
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

// ============================ 节点 Diff ============================

function destroyDiffView() {
    $('diff-view').innerHTML = '';
    state.diffView = null;
}

function syncDiffWrapButton() {
    const btn = $('diff-wrap-btn');
    btn.classList.toggle('active', state.diffWrap);
    btn.setAttribute('aria-pressed', String(state.diffWrap));
}

/** 按当前节点与换行设置（重新）创建 MergeView；topLine 用于重建后恢复阅读位置。 */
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
    // 容器在创建前已可见，尺寸测量正确，无需 refresh（refresh 会让两侧编辑器整体重测重绘一遍）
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
    // 换行会改变行高，按"顶部所在行"而非像素恢复位置；重建以保证 align 对齐正确
    const editor = state.diffView.editor();
    const topLine = editor.lineAtHeight(editor.getScrollInfo().top, 'local');
    buildDiffView({ topLine });
}

async function openNode(nodeId) {
    let detail;
    try {
        detail = await call(api.projectForgeGetNode(state.currentId, Number(nodeId)));
    } catch (error) {
        toast(`读取节点失败：${error.message}`, 'error');
        return;
    }
    state.currentNode = detail;
    const { node, batch, todo, before, after, laterChanges } = detail;
    $('node-title').innerHTML = `<code>n${node.id}</code> ${opBadge(node.op)} <span class="mono">${escapeHtml(node.file_path)}</span>`;
    $('node-meta').innerHTML = `
        <span>批次 <code>b${node.batch_id ?? '-'}</code></span>
        <span>操作者 ${maidHtml(batch?.maid, batch?.kind)}</span>
        <span>${escapeHtml(fmtTime(node.created_at))}</span>
        <span><span class="plus">+${node.added}</span>/<span class="minus">-${node.removed}</span></span>
        ${todo ? `<span>关联 Todo #${todo.seq} ${escapeHtml(todo.title)}</span>` : ''}
        ${laterChanges ? `<span style="color:var(--pf-warn)">此后该文件还有 ${laterChanges} 次改动</span>` : ''}
        <span class="reason">${escapeHtml(node.reason || batch?.reason || node.summary || '（未记录原因）')}</span>
        <div id="node-ast-symbols" class="pf-symbol-chips" hidden></div>`;
    $('revert-reason').value = '';

    const writable = state.detail?.project?.rootInfo?.writable !== false && !state.detail?.project?.deleted_at;
    $('revert-before-btn').disabled = !writable;
    $('revert-after-btn').disabled = !writable;

    $('node-modal').hidden = false;
    destroyDiffView();
    syncDiffWrapButton();
    const fallback = $('diff-fallback');
    const binary = before.binary || after.binary;
    $('diff-wrap-btn').disabled = binary;
    if ($('node-quote-chat-btn')) {
        $('node-quote-chat-btn').disabled = binary || typeof api.sourceSendToChat !== 'function';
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

    if (typeof api.projectForgeGetNodeDiffSymbols === 'function' && (node.before_hash || node.after_hash)) {
        call(api.projectForgeGetNodeDiffSymbols([{
            key: String(node.id),
            filePath: node.file_path || '',
            beforeHash: node.before_hash || null,
            afterHash: node.after_hash || null,
        }])).then(res => {
            if (state.currentNode !== detail) return;
            const slot = $('node-ast-symbols');
            const html = formatSymbolPillsInline(res?.byKey?.[String(node.id)], 8);
            if (slot && html) { slot.innerHTML = html; slot.hidden = false; }
        }).catch(() => {});
    }
}

async function quoteCurrentNodeToChat(event) {
    const detail = state.currentNode;
    const project = state.detail?.project;
    if (!detail || !project || typeof api.sourceSendToChat !== 'function') return;
    const { node, batch, before, after } = detail;
    if (before.binary || after.binary) {
        toast('二进制节点快照不支持作为文本片段引用。', 'error');
        return;
    }
    const fmt = window.VCPCodeContextFormat;
    const diffBody = fmt?.formatUnifiedNodeDiffSnippet
        ? fmt.formatUnifiedNodeDiffSnippet({
            beforeText: before.exists ? before.text : '',
            afterText: after.exists ? after.text : '',
            op: node.op,
            maxLines: 160,
        })
        : `@@ ${node.op} ${node.file_path} @@`;
    const headerMeta = `[ProjectForge ${project.id} · b${node.batch_id ?? '-'} · n${node.id} · @${batch?.maid || '未署名'} · ${node.reason || batch?.reason || node.op}]`;
    const ri = project.rootInfo || {};
    try {
        const res = await call(api.sourceSendToChat({
            kind: 'diff-hunk',
            target: 'main',
            focusComposer: Boolean(event?.shiftKey),
            workspaceId: ri.vchatWorkspaceId || '',
            workspaceAlias: ri.workspaceAlias || project.workspace_alias || project.name || 'ProjectForge',
            items: [{
                relPath: node.file_path,
                language: 'diff',
                bufferState: 'diff-hunk',
                snippetText: `${headerMeta}\n${diffBody}`,
            }],
        }));
        if (res?.ok === false) {
            toast(`引用投递未完成：${res.error || '目标窗口未响应'}`, 'error');
            return;
        }
        toast('已将节点快照 Diff 引用至主聊天输入框', 'success');
    } catch (error) {
        toast(`引用到对话失败：${error.message}`, 'error');
    }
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
    const base = {
        projectId: state.currentId,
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
    const conflictHtml = plan.conflicts.length
        ? `<div class="conflict">⚠ 存在冲突，继续将强制覆盖（当前磁盘内容会先存快照，仍可再回退）：<ul>${plan.conflicts.map(c => `<li>${escapeHtml(c)}</li>`).join('')}</ul></div>`
        : '';
    const ok = await confirmDialog(mode === 'after' ? '恢复到此版本' : '撤销此变动', `
        <div>${escapeHtml(plan.label)}</div>
        <div>文件：<code>${escapeHtml(plan.file)}</code></div>
        <div>动作：<strong>${escapeHtml(plan.action)}</strong></div>
        <div>署名：<span class="maid">@${escapeHtml(signature)}</span></div>
        ${base.reason ? `<div>原因：${escapeHtml(base.reason)}</div>` : ''}
        ${conflictHtml}`, plan.conflicts.length ? '强制回退' : '确认回退');
    if (!ok) return;
    try {
        const result = await call(api.projectForgeRevertFile({ ...base, force: plan.conflicts.length > 0 }));
        if (result.status === 'conflict') {
            toast('文件在确认期间发生变化，请重新操作。', 'error');
            return;
        }
        if (result.status === 'noop') {
            toast('无需回退。');
            return;
        }
        toast(`已回退：批次 b${result.batchId}（@${result.maid}）`, 'success');
        closeNodeModal();
        await Promise.all([loadProjects(), selectProject(state.currentId, { keepTab: true })]);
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

/** 工程图纸：动态画布（v 工程数据库实时投影，随施工自动生长）+ 手工精绘图（blueprints/{id}.html 存在时可切换）。
 *  实时生长时：旧画布在 IPC 期间保持可见 → 离屏渲染 → 一次性替换 → 按阅读锚点还原滚动；并发调用只采纳最新一次。 */
let bpRenderSeq = 0;
async function renderBlueprint({ force = false } = {}) {
    const pane = $('pane-blueprint');
    const projectId = state.currentId;
    if (!projectId) {
        pane.innerHTML = '<p class="muted">未选择工程。</p>';
        delete pane.dataset.loadedFor;
        return;
    }
    if (!force && pane.dataset.loadedFor === projectId) return;
    pane.dataset.loadedFor = projectId;
    const seq = ++bpRenderSeq;
    let manual = null;
    try { manual = await call(api.projectForgeGetBlueprint(projectId)); } catch (_e) { manual = null; }
    if (seq !== bpRenderSeq) return; // 已有更新的渲染请求，丢弃过期结果
    const hasManual = !!(manual && manual.exists);
    // bpGetViewMode / bpSetViewMode / renderBlueprintDynamic / bpCaptureScroll / bpRestoreScroll 来自 projectforge-blueprint.js（跨模块全局，与本文件其余兄弟模块同架构）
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
        host.dataset.project = projectId;
        await renderBlueprintDynamic(host, projectId);
        if (seq !== bpRenderSeq) return;
        // 替换前一刻才取锚点：IPC 期间旧画布仍可滚动；仅旧画布属于同一工程时还原，换工程从顶部开始
        const oldHost = pane.querySelector('.bp-host');
        const anchor = oldHost && oldHost.dataset.project === projectId ? bpCaptureScroll(oldHost) : null;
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
        await loadProjects();
        if (state.currentId) await selectProject(state.currentId, { keepTab: true });
    });
    $('project-search').addEventListener('input', debounce(renderProjectList, 120));
    $('include-deleted').addEventListener('change', loadProjects);

    let exportingReport = false;
    $('pane-report').addEventListener('click', async e => {
        const button = e.target.closest('[data-export-report]');
        if (!button || exportingReport) return;
        const projectId = button.dataset.exportReport;
        exportingReport = true;
        button.disabled = true;
        button.textContent = '导出中…';
        try {
            const result = await call(api.projectForgeExportReport(projectId));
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
        if (item) selectProject(item.dataset.id);
    });

    document.querySelector('.tabs').addEventListener('click', e => {
        const tab = e.target.closest('.tab');
        if (tab) switchTab(tab.dataset.tab);
    });

    $('pane-timeline').addEventListener('click', e => {
        const more = e.target.closest('[data-timeline-more]');
        if (more) { loadMoreTimeline(more); return; }
        const row = e.target.closest('.node-row');
        if (row) { openNode(row.dataset.node); return; }
        const head = e.target.closest('.tl-head, .tl-reason');
        if (head) toggleBatch(head.closest('.tl-item'));
    });

    $('pane-files').addEventListener('click', e => {
        const row = e.target.closest('tr[data-file]');
        if (row) historyByFilters({ file: row.dataset.file });
    });

    $('pane-overview').addEventListener('click', async e => {
        const btn = e.target.closest('[data-history-maid]');
        if (btn) { historyByFilters({ byMaid: btn.dataset.historyMaid }); return; }
        const topicPill = e.target.closest('[data-copy-topic]');
        if (topicPill) {
            const tid = topicPill.dataset.copyTopic || '';
            if (tid) {
                try { await navigator.clipboard.writeText(tid); toast(`已复制施工话题 ID：${tid}`, 'info'); }
                catch (_e) { toast(`施工话题 ID：${tid}`, 'info'); }
            }
        }
    });

    $('history-form').addEventListener('submit', e => {
        e.preventDefault();
        const filters = Object.fromEntries(new FormData(e.target).entries());
        runHistorySearch(filters);
    });

    $('history-results').addEventListener('click', e => {
        const row = e.target.closest('tr[data-node]');
        if (row) openNode(row.dataset.node);
    });

    $('project-header').addEventListener('click', e => {
        const scanBtn = e.target.closest('[data-scan-impact]');
        if (scanBtn) { void runWriteImpactScan(); return; }
        const closeBtn = e.target.closest('[data-close-impact]');
        if (closeBtn && $('write-impact-drawer')) { $('write-impact-drawer').hidden = true; }
    });

    $('node-modal').addEventListener('click', e => {
        if (e.target === $('node-modal') || e.target.closest('[data-close-modal]')) closeNodeModal();
    });
    $('node-quote-chat-btn')?.addEventListener('click', e => { void quoteCurrentNodeToChat(e); });
    $('diff-wrap-btn').addEventListener('click', toggleDiffWrap);
    $('revert-before-btn').addEventListener('click', () => revertCurrent('before'));
    $('revert-after-btn').addEventListener('click', () => revertCurrent('after'));

    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (!$('confirm-modal').hidden) $('confirm-cancel').click();
        else if (!$('node-modal').hidden) closeNodeModal();
    });

    // 回到窗口或内嵌标签切换恢复可见时轻量刷新，便于观察 Agent 或 CLI 正在进行的施工
    let lastFocusRefresh = 0;
    const refreshOnReturn = () => {
        if (Date.now() - lastFocusRefresh < 1500 || !$('node-modal').hidden) return;
        lastFocusRefresh = Date.now();
        loadProjects();
    };
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refreshOnReturn();
    });
    // 监听主进程推送的工程变动（防抖 160ms）。主进程只推给订阅了 project-forge 的窗口，窗口关闭时订阅自动清掉
    const scheduleAutoRefresh = debounce(async payload => {
        if (!$('node-modal').hidden) return;
        await loadProjects();
        if (state.currentId) {
            const hitList = Array.isArray(payload?.projectIds) && payload.projectIds.includes(state.currentId);
            if (!payload?.projectId || payload.projectId === state.currentId || hitList) {
                await selectProject(state.currentId, { keepTab: true });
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

// 聊天窗口侧栏「完整记录与回退」：打开前写下要看的工程，这里读一次就删掉
const FOCUS_KEY = 'vcp-projectforge-focus';
const FOCUS_MAX_AGE_MS = 60 * 1000;

function takeFocusRequest() {
    let request = null;
    try {
        request = JSON.parse(localStorage.getItem(FOCUS_KEY) || 'null');
        localStorage.removeItem(FOCUS_KEY);
    } catch (_e) { return null; }
    if (!request?.id || !(Date.now() - Number(request.at) < FOCUS_MAX_AGE_MS)) return null;
    const nodeId = Number.isInteger(Number(request.nodeId)) && Number(request.nodeId) > 0 ? Number(request.nodeId) : null;
    return { projectId: String(request.id), nodeId };
}

async function applyFocusRequest() {
    const focus = takeFocusRequest();
    if (!focus) return;
    const { projectId, nodeId } = focus;
    if (!state.projects.some(p => p.id === projectId) && !$('include-deleted').checked) {
        // 已删除的工程默认不在列表里
        $('include-deleted').checked = true;
        await loadProjects();
    }
    if (!state.projects.some(p => p.id === projectId)) {
        toast(`没有找到工程 ${projectId}`, 'error');
        return;
    }
    await selectProject(projectId);
    document.querySelector(`.project-item[data-id="${CSS.escape(projectId)}"]`)?.scrollIntoView({ block: 'nearest' });
    if (nodeId) await openNode(nodeId);
}

let currentThemeSetting = 'dark';
function resolveIsLightTheme(theme) {
    if (theme === 'light') return true;
    if (theme === 'system') return Boolean(window.matchMedia?.('(prefers-color-scheme: light)')?.matches);
    return false;
}

function applyTheme(theme) {
    if (typeof theme === 'string' && theme) currentThemeSetting = theme;
    const light = resolveIsLightTheme(currentThemeSetting);
    document.body.classList.toggle('light-theme', light);
    document.documentElement.style.colorScheme = light ? 'light' : 'dark';
}

document.addEventListener('DOMContentLoaded', async () => {
    if (!api?.projectForgeListProjects) {
        document.body.innerHTML = '<p style="padding:24px">当前窗口没有 ProjectForge API，请从 VChat 托盘打开。</p>';
        return;
    }
    try {
        const settings = await api.loadSettings?.();
        if (settings?.currentThemeMode) applyTheme(settings.currentThemeMode);
        else applyTheme('dark');
        api.onThemeUpdated?.(applyTheme);
        window.matchMedia?.('(prefers-color-scheme: light)')?.addEventListener?.('change', () => {
            if (currentThemeSetting === 'system') applyTheme('system');
        });
    } catch (_e) { /* ignore */ }
    bindEvents();
    await initSignature();
    await loadProjects();
    await applyFocusRequest();
    // 窗口已经开着时，聊天窗口写入的定位请求通过 storage 事件送到
    window.addEventListener('storage', (event) => {
        if (event.key === FOCUS_KEY && event.newValue) applyFocusRequest();
    });
    api.windowReady?.('project-forge');
});