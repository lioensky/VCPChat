// ProjectForgemodules/projectforge-blueprint.js
// 工程画布动态渲染器（二期 + 多账本联邦合流扩展）：把 v 工程数据库（含跨库联合工程组）实时投影成泳道画布。
// 数据源：state.detail + projectForgeGetBatchBulk 单批次批量补拉（彻底消除 >32 批次 MAX_PENDING 静默丢包，失败绝不写脏缓存）。
// 实时生长：onProjectForgeChanged → scheduleAutoRefresh → renderBlueprint(force) → diff 出新节点加 pop 动画。
// 重建不丢阅读位置：renderBlueprint 先 bpCaptureScroll 记录视口顶端泳道锚点，离屏渲染替换后 bpRestoreScroll 对齐。
// 依赖 projectforge.js 的全局符号：state / escapeHtml / call / api / openNode / openNodeByRef / STATUS_LABEL。
/* global state, escapeHtml, call, api, openNode, openNodeByRef, STATUS_LABEL */
'use strict';

// per-(ledgerId::projectId) 节点缓存与已渲染节点集合（防止不同账本同名 pXXXX / b1 串库）
const BP_CACHE = new Map(); // cacheKey -> { byBatch, rendered, provenanceByRef, diffSymbolsByRef, writeImpact, booted }
const BP_VIEW_MODES = {}; // cacheKey -> 'dynamic' | 'manual'
const BP_GROUPING_STORAGE_KEY = 'vcp-pf-bp-grouping';
let BP_LANE_GROUPING = (() => {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(BP_GROUPING_STORAGE_KEY) === 'stack'
            ? 'stack'
            : 'file';
    } catch {
        return 'file';
    }
})();

const BP_STACK_LAYERS = [
    { id: 'ui', order: 1, label: '🎨 UI 视图与渲染层', shortLabel: 'UI 渲染层' },
    { id: 'bridge', order: 2, label: '🛡 Preload 沙箱桥与 IPC 契约层', shortLabel: 'Preload / IPC 层' },
    { id: 'mcp', order: 3, label: '🔌 MCP 协议与跨端适配器层', shortLabel: 'MCP 桥接层' },
    { id: 'service', order: 4, label: '⚙️ 主进程与核心业务服务层', shortLabel: '业务服务层' },
    { id: 'kernel', order: 5, label: '🦀 原生存储与 AST 引擎内核层', shortLabel: '原生存储内核层' },
    { id: 'test_doc', order: 6, label: '🧪 验证测试与架构文档层', shortLabel: '测试与文档层' },
];

function bpClassifyStackLayer(filePath) {
    const p = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const lower = p.toLowerCase();
    const byId = id => BP_STACK_LAYERS.find(item => item.id === id) || BP_STACK_LAYERS[3];
    if (/(?:^|\/)(?:tests?|__tests__|specs?|docs?|\.github)\//i.test(lower)
        || /\.(?:test|spec)\.[a-z0-9]+$/i.test(lower)
        || /\.(?:md|markdown)$/i.test(lower)) {
        return byId('test_doc');
    }
    if (/\.(?:rs|c|cc|cpp|cxx|h|hpp|cppm|ixx|go)$/i.test(lower)
        || /(?:^|\/)(?:rust_[^/]*|native|cargo\.toml|cmakelists\.txt)(?:\/|$)/i.test(lower)) {
        return byId('kernel');
    }
    if (/(?:^|\/)(?:preloads?|ipc|contracts?)(?:\/|$)/i.test(lower)
        || /(?:^|\/)preload\.[a-z0-9]+$/i.test(lower)
        || (/handlers?\.[cm]?[jt]s$/i.test(lower) && /(?:^|\/)modules\/ipc\//i.test(lower))) {
        return byId('bridge');
    }
    if (/(?:^|\/)mcpbridge(?:\/|$)/i.test(lower) || /(?:^|\/)mcp[-_][^/]+/i.test(lower)) {
        return byId('mcp');
    }
    if (/\.(?:html?|css|scss|less|vue|jsx|tsx|svg)$/i.test(lower)
        || /(?:^|\/)(?:projectforgemodules|canvasmodules|ui-system|renderer|views?|components?|pages?|frontend)(?:\/|\.|$)/i.test(lower)) {
        return byId('ui');
    }
    return byId('service');
}

function bpGroupToggleHtml() {
    return '<div class="bp-group-toggle" role="group" aria-label="泳道分组维度">' +
        `<button type="button" class="bp-group-btn${BP_LANE_GROUPING === 'file' ? ' active' : ''}" data-bp-grouping="file">按文件泳道</button>` +
        `<button type="button" class="bp-group-btn${BP_LANE_GROUPING === 'stack' ? ' active' : ''}" data-bp-grouping="stack">按架构栈分层</button>` +
    '</div>';
}

function bpSymbolCapsulesHtml(symEntry) {
    const syms = symEntry?.symbols;
    if (!Array.isArray(syms) || !syms.length) return '';
    const prefixOf = ch => (ch === 'added' ? '+' : (ch === 'removed' ? '−' : '~'));
    const shown = syms.slice(0, 4).map(s => {
        const label = s.qualified || s.name || '';
        const shortSym = label.length > 34 ? '…' + label.slice(-33) : label;
        const tip = `${s.change} ${s.kind} ${label} (L${s.start}-L${s.end})`;
        return `<span class="bp-sym-pill sym-${escapeHtml(s.change)}" title="${escapeHtml(tip)}">${prefixOf(s.change)} ${escapeHtml(shortSym)}</span>`;
    }).join('');
    const rest = Math.max(0, (Number(symEntry.totalChanged) || syms.length) - 4);
    const more = rest > 0 ? `<span class="bp-sym-more">+${rest}</span>` : '';
    return `<div class="bp-sym-row">${shown}${more}</div>`;
}

function bpImpactDrawerHtml(impact, scanning = false) {
    if (scanning) {
        return '<div class="bp-impact-drawer bp-impact-scanning">🩺 正在校验磁盘 SHA-256 新鲜度并扫描导出断链与回归测试波及…</div>';
    }
    if (!impact) return '';
    if (!impact.fresh) {
        const divFiles = (impact.divergedFiles || []).slice(0, 4).map(f => `<code>${escapeHtml(f.filePath)}</code>`).join('、');
        return '<div class="bp-impact-drawer bp-impact-blocked">' +
            `<div class="bp-impact-head"><strong>🛡 新鲜度门禁已拦截假阳性</strong><span>${escapeHtml(impact.reason || '')}</span></div>` +
            (divFiles ? `<div class="bp-impact-sub">偏离快照文件：${divFiles}${impact.divergedFiles.length > 4 ? ` 等 ${impact.divergedFiles.length} 个` : ''}</div>` : '') +
        '</div>';
    }
    const broken = Array.isArray(impact.brokenExports) ? impact.brokenExports : [];
    const tests = Array.isArray(impact.affectedTests) ? impact.affectedTests : [];
    if (!broken.length) {
        return '<div class="bp-impact-drawer bp-impact-clean">' +
            `<div class="bp-impact-head"><strong>✅ 实况快照 100% 新鲜一致（已校验 ${Number(impact.checkedFiles) || 0} 个文件）</strong><span>零导出断链</span></div>` +
            (tests.length ? `<div class="bp-impact-sub">🧪 关联波及单测：${tests.slice(0, 6).map(t => `<code>${escapeHtml(t)}</code>`).join('、')}</div>` : '') +
        '</div>';
    }
    const brokenHtml = broken.slice(0, 6).map(item => {
        const callers = (item.callers || []).slice(0, 3).map(c => `<code>${escapeHtml(`${c.path}:${c.line}`)}</code>`).join('、');
        return `<li><code>${escapeHtml(`${item.path}#${item.symbol}`)}</code>${callers ? ` → 调用方 ${callers}` : ''}</li>`;
    }).join('');
    return '<div class="bp-impact-drawer bp-impact-broken">' +
        `<div class="bp-impact-head"><strong>⚠️ 检出 ${broken.length} 处导出断链</strong><span>磁盘与工程末态快照一致，以下调用点引用了已移除的导出符号</span></div>` +
        `<ul class="bp-impact-list">${brokenHtml}</ul>` +
        (tests.length ? `<div class="bp-impact-sub">🧪 建议回归测试：${tests.slice(0, 6).map(t => `<code>${escapeHtml(t)}</code>`).join('、')}</div>` : '') +
    '</div>';
}

function bpCacheKey(projectId, ledgerId = null) {
    const lid = ledgerId || state?.detail?.project?.ledgerId || state?.currentLedgerId || 'vchat';
    return `${lid}::${projectId}`;
}

function bpGetViewMode(projectId, hasManual) {
    if (!hasManual) return 'dynamic';
    return BP_VIEW_MODES[bpCacheKey(projectId)] || 'dynamic';
}

function bpSetViewMode(projectId, mode) {
    BP_VIEW_MODES[bpCacheKey(projectId)] = mode;
}

function bpShortPath(p, max = 42) {
    const s = String(p || '');
    if (s.length <= max) return s;
    const parts = s.split('/');
    if (parts.length <= 2) return s.slice(0, Math.max(1, max - 1)) + '…';
    const head = parts[0];
    let tail = parts[parts.length - 1];
    let i = parts.length - 2;
    while (i > 0 && (head.length + tail.length + parts[i].length + 3) < max) {
        tail = parts[i] + '/' + tail;
        i -= 1;
    }
    return head + '/…/' + tail;
}

/** 'a/b/c.js' → { dir: 'a/b', name: 'c.js' }；兼容反斜杠。 */
function bpSplitPath(p) {
    const s = String(p || '').replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    return i < 0 ? { dir: '', name: s } : { dir: s.slice(0, i), name: s.slice(i + 1) };
}

function bpOpClass(op) {
    switch (op) {
        case 'create': return 'bp-create';
        case 'edit': return 'bp-edit';
        case 'remove': return 'bp-remove';
        case 'move': return 'bp-move';
        case 'rollback': return 'bp-rollback';
        case 'external': return 'bp-external';
        default: return 'bp-edit';
    }
}

function bpOpLabel(op) {
    const m = { create: '新建', edit: '修复', remove: '删除', move: '移动', rollback: '回退', external: '外部' };
    return m[op] || String(op || '');
}

function bpDuration(ms) {
    if (!(ms > 0)) return '-';
    const m = Math.floor(ms / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60);
    if (h < 48) return h + ' 小时 ' + (m % 60) + ' 分';
    return Math.floor(h / 24) + ' 天';
}

/** ±行数；字段缺省时显示 0 而不是 undefined。 */
function bpDeltaHtml(added, removed) {
    return '<span class="bp-delta"><span class="plus">+' + (Number(added) || 0) + '</span> <span class="minus">−' + (Number(removed) || 0) + '</span></span>';
}

function bpRenderHopButtons(hops = []) {
    if (!Array.isArray(hops) || !hops.length) return '';
    const display = hops.length <= 4
        ? hops.map(h => ({ type: 'hop', hop: h }))
        : [
            { type: 'hop', hop: hops[0] },
            { type: 'ellipsis', count: hops.length - 3 },
            { type: 'hop', hop: hops[hops.length - 2] },
            { type: 'hop', hop: hops[hops.length - 1] },
        ];
    return display.map(item => {
        if (item.type === 'ellipsis') {
            return `<span class="bp-prov-ellipsis">…+${item.count}步…</span>`;
        }
        const h = item.hop;
        const tip = `${h.ledgerLabel || h.ledgerId} · ${h.projectName || h.projectId} · @${h.maid || '未署名'} · ${h.op}${h.reason ? '\n' + h.reason : ''}`;
        return `<button type="button" class="bp-prov-hop" data-node="${Number(h.nodeId)}" data-node-ref="${escapeHtml(h.nodeRef)}" title="${escapeHtml(tip)}">${escapeHtml(h.ledgerBadge || h.ledgerId)}:${escapeHtml(h.projectId)}·n${Number(h.nodeId)}</button>`;
    }).join('');
}

function bpProvenanceRowHtml(prov, { isHashGap = false } = {}) {
    if (!prov || !prov.hopCount) {
        if (!isHashGap) return '';
        return '<div class="bp-prov-row bp-prov-unattributed" title="与上一节点快照哈希不连续，且已挂载账本中均无同源快照（编辑器手动保存、脚本落盘或分支切换）">' +
            '<span class="bp-prov-title">⚡ 未纳管磁盘写入（编辑器手动保存 / 脚本落盘）</span>' +
        '</div>';
    }
    const maidsTxt = prov.maids?.length ? prov.maids.map(m => '@' + escapeHtml(m)).join(', ') : '未署名工具';
    const lastReason = prov.hops?.[prov.hops.length - 1]?.reason || '';
    const prefixWarn = prov.unattributedPrefixGap
        ? '<span class="bp-prov-prefix-warn" title="前序存在未纳管手动保存，随后由外部账本接力写入">⚡ 前序含未纳管落盘 →</span>'
        : '';
    const cousinTag = prov.affinity === 'worktree-cousin'
        ? '<span class="bp-prov-cousin" title="跨工作树同源快照命中">跨工作树同源</span>'
        : '';
    const stepSummary = prov.hopCount > 1 ? ` · ${prov.hopCount}步因果链` : '';
    const truncNote = prov.truncatedAtMaxHops ? ' (达32跳上限)' : '';
    const reasonHtml = lastReason ? `<span class="bp-prov-reason" title="${escapeHtml(lastReason)}">：${escapeHtml(lastReason)}</span>` : '';
    const cls = prov.status === 'complete' ? 'bp-prov-complete' : 'bp-prov-partial';
    return `<div class="bp-prov-row ${cls}">` +
        prefixWarn +
        `<span class="bp-prov-title">🔗 跨端实证 · ${maidsTxt}${stepSummary}${truncNote}</span>` +
        cousinTag +
        `<span class="bp-prov-hops">${bpRenderHopButtons(prov.hops)}</span>` +
        reasonHtml +
    '</div>';
}

function bpOrderSingleLaneNodes(nodes) {
    if (!Array.isArray(nodes) || nodes.length <= 1) {
        return (nodes || []).map(n => ({ ...n, hashGap: false }));
    }
    return nodes.map((node, idx) => {
        if (idx === 0) return { ...node, hashGap: false };
        const prev = nodes[idx - 1];
        const prevAfter = prev.after_hash || null;
        const currBefore = node.before_hash || null;
        return {
            ...node,
            hashGap: prevAfter !== currBefore,
        };
    });
}

/** 卡片：op 字（色）+ 可选跨库来源签 + todo（灰）+ 跨库回退徽章 + 元数据（等宽灰，靠右）/ 正文「为什么」+ AST 符号胶囊 + 因果桥提示。 */
function bpCardHtml(n, fresh, todoMap, { isGroup = false, showFilePill = false, multiWorktree = false, revertMap = null, diffSymbolsMap = null } = {}) {
    const id = Number(n.id);
    const nodeRef = n.nodeRef || `${n.ledgerId || state?.detail?.project?.ledgerId || state?.currentLedgerId || 'vchat'}/${n.projectId || state?.currentId}/n${id}`;
    const reason = String(n.reason || n._batchReason || n.summary || '').trim();
    const todo = (n.todo_id && todoMap) ? todoMap.get(n.todo_id) : (n._todoSeq ? { seq: n._todoSeq, title: n._todoTitle } : null);
    let todoBadge = '';
    if (todo) {
        const tTitle = String(todo.title || '').trim();
        todoBadge = '<span class="bp-todo" title="todo #' + todo.seq + ' ' + escapeHtml(tTitle) + '">#' + todo.seq + ' ' + escapeHtml(tTitle) + '</span>';
    }
    const srcHtml = isGroup
        ? `<span class="bp-src-tag" title="账本 ${escapeHtml(n.ledgerLabel || n.ledgerId)} · 工程 ${escapeHtml(n.projectName || n.projectId)}${multiWorktree && n.workspaceAlias ? ' · 工作树 ' + escapeHtml(n.workspaceAlias) : ''}">${escapeHtml(n.ledgerBadge || n.ledgerId)}:${escapeHtml(n.projectId)}${multiWorktree && n.workspaceAlias ? '@' + escapeHtml(n.workspaceAlias) : ''}</span>`
        : '';
    const fileLabel = n.canonicalPath || n.file_path || '';
    const filePillHtml = showFilePill && fileLabel
        ? `<span class="bp-card-file" title="${escapeHtml(fileLabel)}">${escapeHtml(bpShortPath(fileLabel, 34))}</span>`
        : '';
    const crossRev = n._crossRevert || (revertMap ? revertMap.get(id) : null);
    const revHtml = crossRev
        ? `<span class="bp-revert-pill" title="已由 @${escapeHtml(crossRev.maid || '用户')} 在 VChat 主权守护工程 ${escapeHtml(crossRev.guardian_project_id)} (b${crossRev.revert_batch_id}) 回退">⟲ 主库已回退</span>`
        : '';
    const whyHtml = reason ? '<div class="bp-why">' + escapeHtml(reason) + '</div>' : '';
    const symHtml = diffSymbolsMap ? bpSymbolCapsulesHtml(diffSymbolsMap.get(nodeRef)) : '';
    let bridgeHtml = '';
    if (isGroup && !n.hashGap && n.causalPrevRef && n.causalPrevRef.split('/')[0] !== (n.ledgerId || '')) {
        bridgeHtml = '<div class="bp-causal-bridge" title="快照哈希与上一前端节点严丝合缝承接">🔗 跨前端因果承接</div>';
    }
    return '<div class="bp-card ' + bpOpClass(n.op) + (fresh ? ' bp-pop' : '') + '" data-node="' + id + '" data-node-ref="' + escapeHtml(nodeRef) + '" tabindex="0" role="button" title="查看节点 n' + id + ' 的 Diff">' +
        '<div class="bp-card-head">' +
            srcHtml +
            filePillHtml +
            '<span class="bp-op">' + escapeHtml(bpOpLabel(n.op)) + '</span>' +
            (n.op === 'rollback' ? '<span class="bp-rollback-badge" title="此节点后被回退">⟲</span>' : '') +
            revHtml +
            todoBadge +
            '<span class="bp-meta"><span class="bp-nid">n' + id + '</span>' + bpDeltaHtml(n.added, n.removed) + '</span>' +
        '</div>' + symHtml + whyHtml + bridgeHtml + '</div>';
}

/** 连续外部节点合并为一条细行；若已由跨账本 SHA-256 因果缝合命中实证，则升级为可点击跨端实证卡。 */
function bpExtRowHtml(run, freshKeys, defaultPrefix, provenanceMap = null) {
    const keyOf = n => n.nodeRef || `${defaultPrefix}/n${Number(n.id)}`;
    const fresh = run.some(n => freshKeys.has(keyOf(n)));
    const ids = run.map(n => {
        const ref = keyOf(n);
        const prefix = n.ledgerBadge ? `${escapeHtml(n.ledgerBadge)}:` : '';
        return '<button type="button" class="bp-ext-node" data-node="' + Number(n.id) + '" data-node-ref="' + escapeHtml(ref) + '">' + prefix + 'n' + Number(n.id) + '</button>';
    }).join('');

    const matchedProvs = run
        .map(n => n.provenance || (provenanceMap ? provenanceMap.get(keyOf(n)) : null))
        .filter(p => p && p.hopCount > 0);
    if (matchedProvs.length) {
        const mergedHops = [];
        const seenRef = new Set();
        const maids = new Set();
        let hasPrefixGap = false;
        let hasCousin = false;
        for (const p of matchedProvs) {
            if (p.unattributedPrefixGap) hasPrefixGap = true;
            if (p.affinity === 'worktree-cousin') hasCousin = true;
            for (const m of (p.maids || [])) maids.add(m);
            for (const h of (p.hops || [])) {
                if (!seenRef.has(h.nodeRef)) {
                    seenRef.add(h.nodeRef);
                    mergedHops.push(h);
                }
            }
        }
        const maidsTxt = maids.size ? [...maids].map(m => '@' + escapeHtml(m)).join(', ') : '跨端工具';
        const lastReason = mergedHops[mergedHops.length - 1]?.reason || '';
        return '<div class="bp-ext bp-ext-stitched' + (fresh ? ' bp-pop' : '') + '" title="已通过 SHA-256 跨账本因果链穿透实证归因，点击外部节点胶囊直达源账本 Diff">' +
            (hasPrefixGap ? '<span class="bp-prov-prefix-warn">⚡ 前序含未纳管落盘 →</span>' : '') +
            '<span class="bp-ext-label">🔗 跨端实证 · ' + maidsTxt + (mergedHops.length > 1 ? ' (' + mergedHops.length + '步)' : '') + '</span>' +
            (hasCousin ? '<span class="bp-prov-cousin">跨工作树同源</span>' : '') +
            '<span class="bp-prov-hops">' + bpRenderHopButtons(mergedHops) + '</span>' +
            (lastReason ? '<span class="bp-prov-reason">：' + escapeHtml(lastReason) + '</span>' : '') +
            '<span class="bp-ext-local-ids">' + ids + '</span>' +
        '</div>';
    }

    const label = run.length > 1
        ? '外部 ×' + run.length + ' · 未纳管磁盘写入'
        : '外部 · 未纳管磁盘写入';
    return '<div class="bp-ext' + (fresh ? ' bp-pop' : '') + '" title="工程外改动（编辑器手动保存 / 脚本落盘），已挂载账本中无匹配快照">' +
        '<span class="bp-ext-label">' + label + '</span>' + ids + '</div>';
}

function bpLaneBodyHtml(nodes, freshKeys, todoMap, opts = {}) {
    const defaultPrefix = opts.defaultPrefix || 'vchat/unknown';
    const provenanceMap = opts.provenanceMap || null;
    const keyOf = n => n.nodeRef || `${defaultPrefix}/n${Number(n.id)}`;
    let html = '';
    let run = [];
    const flush = () => {
        if (run.length) { html += bpExtRowHtml(run, freshKeys, defaultPrefix, provenanceMap); run = []; }
    };
    for (let idx = 0; idx < nodes.length; idx++) {
        const n = nodes[idx];
        if (n.op === 'external') { run.push(n); continue; }
        flush();
        const ref = keyOf(n);
        const prov = n.provenance || (provenanceMap ? provenanceMap.get(ref) : null);
        if (n.hashGap || (prov && prov.hopCount > 0)) {
            html += bpProvenanceRowHtml(prov, { isHashGap: Boolean(n.hashGap) });
        }
        html += bpCardHtml(n, freshKeys.has(ref), todoMap, opts);
    }
    flush();
    return html;
}

/** 记录阅读锚点：视口顶端第一条泳道的文件 + 相对偏移（content-visibility 下按像素还原会落错位）。 */
function bpCaptureScroll(root) {
    const canvas = root && root.querySelector('.bp-canvas');
    if (!canvas || canvas.scrollTop <= 0) return null;
    const top = canvas.getBoundingClientRect().top;
    for (const lane of canvas.querySelectorAll('.bp-lane')) {
        const r = lane.getBoundingClientRect();
        if (r.bottom > top) return { file: lane.dataset.file, offset: r.top - top };
    }
    return { scrollTop: canvas.scrollTop };
}

/** 新画布已挂载后调用：把锚点泳道对齐回原来的视口位置。 */
function bpRestoreScroll(root, anchor) {
    if (!anchor) return;
    const canvas = root && root.querySelector('.bp-canvas');
    if (!canvas) return;
    const lane = anchor.file != null
        ? [...canvas.querySelectorAll('.bp-lane')].find(l => l.dataset.file === anchor.file)
        : null;
    if (!lane) {
        if (anchor.scrollTop) canvas.scrollTop = anchor.scrollTop;
        return;
    }
    canvas.scrollTop += lane.getBoundingClientRect().top - canvas.getBoundingClientRect().top - anchor.offset;
}

function bpBuildStackLanes(flatNodes) {
    const byLayer = new Map();
    for (const layer of BP_STACK_LAYERS) byLayer.set(layer.id, { layer, files: new Set(), ledgers: new Set(), nodes: [] });
    for (const n of flatNodes) {
        const file = n.canonicalPath || n.file_path || '';
        const layer = bpClassifyStackLayer(file);
        const bucket = byLayer.get(layer.id);
        if (file) bucket.files.add(file);
        if (n.ledgerBadge || n.ledgerId) bucket.ledgers.add(n.ledgerBadge || n.ledgerId);
        // 在架构栈合并泳道内跨不同文件顺序排列时，不把不同文件间的切换误标为同文件 hashGap
        bucket.nodes.push({ ...n, hashGap: false });
    }
    return [...byLayer.values()].filter(b => b.nodes.length > 0);
}

function bpHydrateDiffSymbolsAsync(host, projectId, detail, cache, ledgerId, candidateNodes) {
    if (cache.loadingSymbols || typeof api?.projectForgeGetNodeDiffSymbols !== 'function') return;
    const pending = [];
    for (let i = candidateNodes.length - 1; i >= 0 && pending.length < 48; i--) {
        const n = candidateNodes[i];
        if (!n || n.op === 'external') continue;
        const ref = n.nodeRef || `${n.ledgerId || ledgerId}/${n.projectId || projectId}/n${n.id}`;
        if (cache.diffSymbolsByRef.has(ref)) continue;
        pending.push({
            key: ref,
            ledgerId: n.ledgerId || ledgerId,
            filePath: n.file_path || n.canonicalPath || '',
            beforeHash: n.before_hash || null,
            afterHash: n.after_hash || null,
        });
    }
    if (!pending.length) return;
    cache.loadingSymbols = true;
    call(api.projectForgeGetNodeDiffSymbols({
        ledgerId,
        items: pending,
    })).then(res => {
        const byKey = res?.byKey || {};
        let hasVisibleSymbols = false;
        for (const item of pending) {
            const val = byKey[item.key] || { supported: false, symbols: [] };
            cache.diffSymbolsByRef.set(item.key, val);
            if (Array.isArray(val.symbols) && val.symbols.length > 0) hasVisibleSymbols = true;
        }
        if (hasVisibleSymbols && state.detail === detail && host.isConnected) {
            const anchor = bpCaptureScroll(host);
            renderBlueprintDynamic(host, projectId).then(() => bpRestoreScroll(host, anchor)).catch(() => {});
        }
    }).catch(() => {}).finally(() => {
        cache.loadingSymbols = false;
    });
}

function bpBindCardEvents(host) {
    if (host.dataset.bpBound) return;
    host.dataset.bpBound = '1';
    const triggerOpen = target => {
        const ref = target.dataset.nodeRef;
        if (ref && typeof openNodeByRef === 'function') {
            openNodeByRef(ref);
        } else {
            openNode(Number(target.dataset.node));
        }
    };
    host.addEventListener('click', e => {
        const groupBtn = e.target.closest('[data-bp-grouping]');
        if (groupBtn && host.contains(groupBtn)) {
            const mode = groupBtn.dataset.bpGrouping === 'stack' ? 'stack' : 'file';
            if (BP_LANE_GROUPING !== mode) {
                BP_LANE_GROUPING = mode;
                try { localStorage.setItem(BP_GROUPING_STORAGE_KEY, mode); } catch { /* ignore */ }
                const pid = state?.detail?.project?.id || state?.currentId;
                if (pid) renderBlueprintDynamic(host, pid).catch(() => {});
            }
            return;
        }
        const impactBtn = e.target.closest('[data-bp-scan-impact]');
        if (impactBtn && host.contains(impactBtn)) {
            const detail = state?.detail;
            const pid = state?.currentId;
            if (!detail || detail.isCompositeGroup || !pid || typeof api?.projectForgeScanWriteImpact !== 'function') return;
            const lid = detail.project?.ledgerId || state?.currentLedgerId || 'vchat';
            const cKey = bpCacheKey(pid, lid);
            const cache = BP_CACHE.get(cKey);
            if (!cache || cache.scanningImpact) return;
            cache.scanningImpact = true;
            renderBlueprintDynamic(host, pid).catch(() => {});
            call(
                lid !== 'vchat'
                    ? api.projectForgeScanWriteImpact(pid, { ledgerId: lid })
                    : api.projectForgeScanWriteImpact(pid),
            ).then(res => {
                cache.writeImpact = res;
            }).catch(err => {
                cache.writeImpact = {
                    fresh: false,
                    status: 'error',
                    reason: `扫描失败：${err?.message || String(err)}`,
                    divergedFiles: [],
                    brokenExports: [],
                    affectedTests: [],
                };
            }).finally(() => {
                cache.scanningImpact = false;
                if (state.detail === detail && host.isConnected) {
                    const anchor = bpCaptureScroll(host);
                    renderBlueprintDynamic(host, pid).then(() => bpRestoreScroll(host, anchor)).catch(() => {});
                }
            });
            return;
        }
        const t = e.target.closest('[data-node-ref], [data-node]');
        if (t && host.contains(t)) triggerOpen(t);
    });
    host.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const card = e.target.closest('.bp-card[data-node]');
        if (!card || card !== e.target) return;
        e.preventDefault();
        triggerOpen(card);
    });
}

/** 动态画布主渲染：支持单工程（含外部账本）批量补拉与跨库联合工程组（isCompositeGroup）合流渲染。 */
async function renderBlueprintDynamic(host, projectId) {
    const detail = state.detail;
    if (!detail) return;

    const ledgerId = detail.project?.ledgerId || state.currentLedgerId || 'vchat';
    const cKey = detail.isCompositeGroup ? `group::${detail.project?.id || projectId}` : bpCacheKey(projectId, ledgerId);
    const cache = BP_CACHE.get(cKey) || {
        byBatch: new Map(),
        rendered: new Set(),
        provenanceByRef: new Map(),
        diffSymbolsByRef: new Map(),
        writeImpact: null,
        scanningImpact: false,
        loadingSymbols: false,
        stitchSignature: '',
        stitching: false,
        booted: false,
    };
    if (!cache.provenanceByRef) cache.provenanceByRef = new Map();
    if (!cache.diffSymbolsByRef) cache.diffSymbolsByRef = new Map();
    BP_CACHE.set(cKey, cache);
    const firstRender = !cache.booted;

    // 分支 A：跨库联合工程组画布（主进程 LedgerRegistry 已批量拉齐并做好拓扑因果归并）
    if (detail.isCompositeGroup) {
        const groupLanes = Array.isArray(detail.lanes) ? detail.lanes : [];
        const allNodes = groupLanes.flatMap(l => l.nodes || []);
        if (!allNodes.length) {
            host.innerHTML = '<div class="bp-dyn"><div class="bp-canvas bp-solo"><div class="bp-empty"><p class="muted">所选联合编组内暂无施工节点记录。</p></div></div></div>';
            cache.booted = true;
            return;
        }
        const freshKeys = new Set();
        if (!firstRender) {
            allNodes.forEach(n => {
                const k = n.nodeRef || `${n.ledgerId}/${n.projectId}/n${n.id}`;
                if (!cache.rendered.has(k)) freshKeys.add(k);
            });
        }
        const lanesHtml = BP_LANE_GROUPING === 'stack'
            ? bpBuildStackLanes(allNodes).map(bucket => {
                const nodes = bucket.nodes;
                const laneAdded = nodes.reduce((s, n) => s + (Number(n.added) || 0), 0);
                const laneRemoved = nodes.reduce((s, n) => s + (Number(n.removed) || 0), 0);
                const ledgersArr = [...bucket.ledgers];
                const crossBadge = ledgersArr.length > 1
                    ? `<span class="ledger-tag group">⚡ ${ledgersArr.map(escapeHtml).join('+')}</span>`
                    : '';
                return '<div class="bp-lane bp-stack-lane" data-file="stack:' + escapeHtml(bucket.layer.id) + '">' +
                    '<div class="bp-lane-head">' +
                        '<span class="bp-lane-file">' + escapeHtml(bucket.layer.label) + ' ' + crossBadge + '</span>' +
                        '<span class="bp-lane-meta"><span>' + bucket.files.size + ' 文件 · ' + nodes.length + ' 操作</span>' + bpDeltaHtml(laneAdded, laneRemoved) + '</span>' +
                    '</div>' +
                    '<div class="bp-lane-body">' + bpLaneBodyHtml(nodes, freshKeys, null, {
                        isGroup: true,
                        showFilePill: true,
                        diffSymbolsMap: cache.diffSymbolsByRef,
                        multiWorktree: Boolean(detail.multiWorktree),
                        defaultPrefix: 'group/merged',
                    }) + '</div>' +
                '</div>';
            }).join('')
            : groupLanes.map(lane => {
                const nodes = lane.nodes || [];
                const laneAdded = nodes.reduce((s, n) => s + (Number(n.added) || 0), 0);
                const laneRemoved = nodes.reduce((s, n) => s + (Number(n.removed) || 0), 0);
                const { dir, name } = bpSplitPath(lane.file);
                const crossBadge = lane.crossFrontend
                    ? `<span class="ledger-tag group" title="多前端交叉修改：${escapeHtml((lane.ledgers || []).join(' + '))}">⚡ ${(lane.ledgers || []).map(escapeHtml).join('+')}</span>`
                    : '';
                return '<div class="bp-lane" data-file="' + escapeHtml(lane.file) + '">' +
                    '<div class="bp-lane-head" title="' + escapeHtml(lane.file) + '">' +
                        (dir ? '<span class="bp-lane-dir">' + escapeHtml(bpShortPath(dir, 46)) + '/</span>' : '') +
                        '<span class="bp-lane-file">' + escapeHtml(name) + ' ' + crossBadge + '</span>' +
                        '<span class="bp-lane-meta"><span>' + nodes.length + ' 操作</span>' + bpDeltaHtml(laneAdded, laneRemoved) + '</span>' +
                    '</div>' +
                    '<div class="bp-lane-body">' + bpLaneBodyHtml(nodes, freshKeys, null, {
                        isGroup: true,
                        diffSymbolsMap: cache.diffSymbolsByRef,
                        multiWorktree: Boolean(detail.multiWorktree),
                        defaultPrefix: 'group/merged',
                    }) + '</div>' +
                '</div>';
            }).join('');

        const st = detail.project?.stats || {};
        const crossLaneCount = groupLanes.filter(l => l.crossFrontend).length;
        const gapCount = allNodes.filter(n => n.hashGap).length;
        host.innerHTML =
            '<div class="bp-dyn">' +
                '<div class="bp-stats">' +
                    bpGroupToggleHtml() +
                    '<span class="bp-chip">编组工程<b>' + (detail.members?.length || 0) + '</b></span>' +
                    '<span class="bp-chip">合流节点<b>' + allNodes.length + '</b></span>' +
                    '<span class="bp-chip">文件<b>' + groupLanes.length + '</b></span>' +
                    (crossLaneCount ? '<span class="bp-chip">跨端共改文件<b>' + crossLaneCount + '</b></span>' : '') +
                    (gapCount ? '<span class="bp-chip bp-warn-chip">未纳管间隙<b>' + gapCount + '</b></span>' : '') +
                    '<span class="bp-chip">' + bpDeltaHtml(st.added, st.removed) + '</span>' +
                    '<span class="bp-live"><span class="bp-live-dot"></span>跨账本联合投影</span>' +
                '</div>' +
                '<div class="bp-canvas">' + lanesHtml + '</div>' +
                '<div class="bp-foot">' +
                    '<span>数据源：跨账本联合工程编组实时合流（SHA-256 因果拓扑排序 + 双快照 AST 符号归因）。</span>' +
                    '<span>成员：' + escapeHtml((detail.members || []).map(m => `${m.ledgerBadge || m.ledgerId}:${m.id}`).join(' · ')) + '</span>' +
                '</div>' +
            '</div>';

        allNodes.forEach(n => cache.rendered.add(n.nodeRef || `${n.ledgerId}/${n.projectId}/n${n.id}`));
        cache.booted = true;
        bpBindCardEvents(host);
        bpHydrateDiffSymbolsAsync(host, projectId, detail, cache, ledgerId, allNodes);
        return;
    }

    // 分支 B：单工程画布（主库或外部只读账本）—— 走 getBatchNodesBulk 一次性批量拉取
    const timeline = (detail.timeline || []).slice().reverse(); // 正序：旧 → 新
    const missing = timeline.filter(b => !cache.byBatch.has(b.id));
    let fetchFail = 0;
    if (missing.length) {
        const ledgerOpt = ledgerId && ledgerId !== 'vchat' ? { ledgerId } : undefined;
        if (typeof api?.projectForgeGetBatchBulk === 'function') {
            const chunkSize = 200;
            for (let offset = 0; offset < missing.length; offset += chunkSize) {
                const slice = missing.slice(offset, offset + chunkSize);
                const ids = slice.map(b => Number(b.id));
                try {
                    const bulk = await call(
                        ledgerOpt
                            ? api.projectForgeGetBatchBulk(projectId, ids, ledgerOpt)
                            : api.projectForgeGetBatchBulk(projectId, ids),
                    );
                    const byBatch = bulk?.byBatch || {};
                    for (const b of slice) {
                        const arr = byBatch[String(b.id)];
                        if (Array.isArray(arr)) cache.byBatch.set(b.id, arr);
                    }
                } catch {
                    fetchFail += slice.length;
                }
            }
        } else {
            // 兼容极简测试桩：4 并发分批拉取，失败绝不写入 cache.byBatch 污染后续重试
            const concurrency = 4;
            for (let offset = 0; offset < missing.length; offset += concurrency) {
                const slice = missing.slice(offset, offset + concurrency);
                await Promise.all(slice.map(async b => {
                    try {
                        const { nodes } = await call(
                            ledgerOpt
                                ? api.projectForgeGetBatch(projectId, Number(b.id), ledgerOpt)
                                : api.projectForgeGetBatch(projectId, Number(b.id)),
                        );
                        cache.byBatch.set(b.id, nodes || []);
                    } catch {
                        fetchFail += 1;
                    }
                }));
            }
        }
    }

    const defaultPrefix = `${ledgerId}/${projectId}`;
    const flat = [];
    timeline.forEach(b => (cache.byBatch.get(b.id) || []).forEach(n => flat.push({
        ...n,
        ledgerId,
        projectId,
        nodeRef: `${defaultPrefix}/n${n.id}`,
        _batchReason: b.reason || '',
    })));

    if (!flat.length) {
        if (timeline.length && fetchFail === missing.length && missing.length) {
            host.innerHTML = '<p class="muted">节点数据拉取失败：' + escapeHtml(fetchFail + ' 个批次失败，请点击刷新重试') + '</p>';
            return;
        }
        host.innerHTML = '<div class="bp-dyn"><div class="bp-canvas bp-solo"><div class="bp-empty"><p class="muted">工程还没有动刀记录，画布将随施工实时生长。</p></div></div></div>';
        cache.booted = true;
        return;
    }

    const freshKeys = new Set();
    if (!firstRender) flat.forEach(n => { if (!cache.rendered.has(n.nodeRef)) freshKeys.add(n.nodeRef); });

    const todoMap = new Map((detail.todos || []).map(t => [t.id, t]));
    const revertMap = new Map();
    if (ledgerId !== 'vchat' && Array.isArray(detail.crossLedgerReverts)) {
        for (const rev of detail.crossLedgerReverts) {
            if (Number(rev.source_node_id) > 0) revertMap.set(Number(rev.source_node_id), rev);
        }
    }

    const lanes = new Map();
    flat.forEach(n => {
        const key = n.file_path || '(未知文件)';
        if (!lanes.has(key)) lanes.set(key, []);
        lanes.get(key).push(n);
    });

    let hasStitchCandidates = false;
    let stitchedHitCount = 0;
    let unattributedGapCount = 0;
    for (const [file, laneNodes] of lanes.entries()) {
        const ordered = bpOrderSingleLaneNodes(laneNodes);
        lanes.set(file, ordered);
        ordered.forEach((n, idx) => {
            if (n.op === 'external' || n.hashGap || (idx === 0 && n.op !== 'create' && n.before_hash)) {
                hasStitchCandidates = true;
            }
            const prov = cache.provenanceByRef.get(n.nodeRef);
            if (prov && prov.hopCount > 0) stitchedHitCount += 1;
            else if (n.hashGap) unattributedGapCount += 1;
        });
    }

    const st = detail.project?.stats || {};
    const rollbackCount = flat.filter(n => n.op === 'rollback').length;
    const externalCount = flat.filter(n => n.op === 'external').length;
    const created = detail.project?.created_at;
    const durationTxt = created && st.lastAt ? bpDuration(new Date(st.lastAt) - new Date(created)) : '-';
    const statusTxt = STATUS_LABEL[detail.project?.status] || detail.project?.status || '-';
    const sourceLabel = detail.ledger?.label || (ledgerId === 'vchat' ? 'VChat 主施工库' : ledgerId);

    const lanesHtml = BP_LANE_GROUPING === 'stack'
        ? bpBuildStackLanes(flat).map(bucket => {
            const nodes = bucket.nodes;
            const laneAdded = nodes.reduce((s, n) => s + (Number(n.added) || 0), 0);
            const laneRemoved = nodes.reduce((s, n) => s + (Number(n.removed) || 0), 0);
            return '<div class="bp-lane bp-stack-lane" data-file="stack:' + escapeHtml(bucket.layer.id) + '">' +
                '<div class="bp-lane-head">' +
                    '<span class="bp-lane-file">' + escapeHtml(bucket.layer.label) + '</span>' +
                    '<span class="bp-lane-meta"><span>' + bucket.files.size + ' 文件 · ' + nodes.length + ' 操作</span>' + bpDeltaHtml(laneAdded, laneRemoved) + '</span>' +
                '</div>' +
                '<div class="bp-lane-body">' + bpLaneBodyHtml(nodes, freshKeys, todoMap, {
                    isGroup: false,
                    showFilePill: true,
                    revertMap,
                    provenanceMap: cache.provenanceByRef,
                    diffSymbolsMap: cache.diffSymbolsByRef,
                    defaultPrefix,
                }) + '</div>' +
            '</div>';
        }).join('')
        : [...lanes.entries()].map(([file, nodes]) => {
            const laneAdded = nodes.reduce((s, n) => s + (Number(n.added) || 0), 0);
            const laneRemoved = nodes.reduce((s, n) => s + (Number(n.removed) || 0), 0);
            const { dir, name } = bpSplitPath(file);
            return '<div class="bp-lane" data-file="' + escapeHtml(file) + '">' +
                '<div class="bp-lane-head" title="' + escapeHtml(file) + '">' +
                    (dir ? '<span class="bp-lane-dir">' + escapeHtml(bpShortPath(dir, 46)) + '/</span>' : '') +
                    '<span class="bp-lane-file">' + escapeHtml(name) + '</span>' +
                    '<span class="bp-lane-meta"><span>' + nodes.length + ' 操作</span>' + bpDeltaHtml(laneAdded, laneRemoved) + '</span>' +
                '</div>' +
                '<div class="bp-lane-body">' + bpLaneBodyHtml(nodes, freshKeys, todoMap, {
                    isGroup: false,
                    revertMap,
                    provenanceMap: cache.provenanceByRef,
                    diffSymbolsMap: cache.diffSymbolsByRef,
                    defaultPrefix,
                }) + '</div>' +
            '</div>';
        }).join('');

    const impactBtnHtml = typeof api?.projectForgeScanWriteImpact === 'function'
        ? `<button type="button" class="bp-impact-btn" data-bp-scan-impact="1"${cache.scanningImpact ? ' disabled' : ''} title="先做磁盘 SHA-256 新鲜度门禁核验，一致时扫描导出断链与波及单测">🩺 ${cache.scanningImpact ? '体检中…' : '实况断链体检'}</button>`
        : '';

    host.innerHTML =
        '<div class="bp-dyn">' +
            '<div class="bp-stats">' +
                bpGroupToggleHtml() +
                '<span class="bp-chip">账本<b>' + escapeHtml(sourceLabel) + '</b></span>' +
                '<span class="bp-chip">节点<b>' + flat.length + '</b></span>' +
                '<span class="bp-chip">文件<b>' + lanes.size + '</b></span>' +
                '<span class="bp-chip">' + bpDeltaHtml(st.added, st.removed) + '</span>' +
                '<span class="bp-chip">返工<b>' + rollbackCount + '</b></span>' +
                (stitchedHitCount ? '<span class="bp-chip bp-ok-chip">跨端实证<b>' + stitchedHitCount + '</b></span>' : '') +
                (externalCount ? '<span class="bp-chip bp-warn-chip">外部动刀<b>' + externalCount + '</b></span>' : '') +
                (unattributedGapCount ? '<span class="bp-chip bp-warn-chip">未纳管间隙<b>' + unattributedGapCount + '</b></span>' : '') +
                '<span class="bp-chip">耗时<b>' + escapeHtml(durationTxt) + '</b></span>' +
                impactBtnHtml +
                '<span class="bp-live"><span class="bp-live-dot"></span>实时投影 · 施工变动自动生长</span>' +
            '</div>' +
            bpImpactDrawerHtml(cache.writeImpact, cache.scanningImpact) +
            '<div class="bp-canvas">' + lanesHtml + '</div>' +
            '<div class="bp-foot">' +
                '<span>数据源：' + escapeHtml(sourceLabel) + ' 实时投影（GetProject + GetBatchNodesBulk + SHA-256 跨端因果缝合 + 双快照 AST 符号归因），零编造。</span>' +
                '<span>验收状态：' + escapeHtml(statusTxt) + '</span>' +
            '</div>' +
        '</div>';

    flat.forEach(n => cache.rendered.add(n.nodeRef));
    cache.booted = true;
    bpBindCardEvents(host);
    bpHydrateDiffSymbolsAsync(host, projectId, detail, cache, ledgerId, flat);

    const stitchSig = `${flat.length}:${flat[flat.length - 1]?.nodeRef || ''}`;
    if (hasStitchCandidates
        && cache.stitchSignature !== stitchSig
        && !cache.stitching
        && typeof api?.projectForgeStitchProvenance === 'function') {
        cache.stitching = true;
        const lightNodes = flat.map(n => ({
            id: n.id,
            nodeRef: n.nodeRef,
            file_path: n.file_path,
            op: n.op,
            before_hash: n.before_hash || null,
            after_hash: n.after_hash || null,
            created_at: n.created_at || null,
        }));
        call(api.projectForgeStitchProvenance({
            ledgerId,
            projectId,
            nodes: lightNodes,
        })).then(res => {
            cache.stitchSignature = stitchSig;
            const byRef = res?.byNodeRef || {};
            let changed = false;
            for (const [ref, prov] of Object.entries(byRef)) {
                if (!cache.provenanceByRef.has(ref) || cache.provenanceByRef.get(ref)?.hopCount !== prov?.hopCount) {
                    changed = true;
                }
                cache.provenanceByRef.set(ref, prov);
            }
            if (state.detail === detail) {
                detail.provenanceByNodeRef = Object.fromEntries(cache.provenanceByRef.entries());
            }
            if (changed && state.detail === detail && state.currentId === projectId && host.isConnected) {
                const anchor = bpCaptureScroll(host);
                renderBlueprintDynamic(host, projectId).then(() => bpRestoreScroll(host, anchor)).catch(() => {});
            }
        }).catch(() => {}).finally(() => {
            cache.stitching = false;
        });
    }
}