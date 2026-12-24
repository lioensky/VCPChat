// ProjectForgemodules/projectforge-blueprint.js
// 工程画布动态渲染器：把中央工程数据库实时投影成文件泳道或六层架构栈画布，并异步水合快照级 AST 变更符号胶囊。
// 数据源：state.detail + getBatchNodesBulk 批量补拉（避免 >32 批次触发 MAX_PENDING 截断）+ getNodeDiffSymbols 快照符号分析。
// 实时生长：onProjectForgeChanged → scheduleAutoRefresh → renderBlueprint(force) → diff 出新节点加 pop 动画。
// 重建不丢阅读位置：renderBlueprint 先 bpCaptureScroll 记录视口顶端泳道锚点，离屏渲染替换后 bpRestoreScroll 对齐。
// 依赖 projectforge.js 的全局符号：state / escapeHtml / call / api / openNode / STATUS_LABEL（加载顺序在本文件之前）。
'use strict';

// per-project 节点缓存与已渲染节点集合（供生长动画 diff）
const BP_CACHE = new Map(); // projectId -> { byBatch: Map(batchId -> nodes[]), symbolsByKey: Map(key -> symbols[]), rendered: Set(nodeId), booted: bool }
const BP_VIEW_MODES = {}; // projectId -> 'dynamic' | 'manual'
const BP_GROUP_MODE_KEY = 'vcp-projectforge-bp-group-mode';
const BULK_BATCH_CHUNK = 250;

const ARCH_STACKS = [
    { id: 'ui', order: 1, label: '前端视图与交互层 (UI / Renderer)', match: p => /(?:^|\/)(?:ProjectForgemodules|Canvasmodules|VCPHumanToolBox|styles|renderer\.js|main\.html)(?:\/|$)|\.(?:html|css|vue|svelte|jsx|tsx)$/i.test(p) },
    { id: 'ipc', order: 2, label: '进程桥接与预加载契约层 (IPC / Preload)', match: p => /(?:^|\/)(?:preloads|modules\/ipc|main\.js)(?:\/|$)/i.test(p) },
    { id: 'service', order: 3, label: '核心业务与领域服务层 (Core Services)', match: p => /(?:^|\/)modules\/(?:services|renderer|ui-system|shared|utils|loom|messageImage|scriptorium|deskpet|settings)(?:\/|$)/i.test(p) },
    { id: 'plugin', order: 4, label: '插件与协议网关层 (Plugin / MCP / Server)', match: p => /(?:^|\/)VCPDistributedServer(?:\/|$)/i.test(p) },
    { id: 'rust', order: 5, label: '原生引擎与系统层 (Rust / Native)', match: p => /(?:^|\/)rust_[^/]+\/|\.(?:rs|toml|c|cc|cpp|h|hpp|go)$/i.test(p) },
    { id: 'test', order: 6, label: '自动化测试与文档层 (Tests / Docs)', match: p => /(?:^|\/)(?:tests?|__tests__|docs|scripts)(?:\/|$)|\.(?:test|spec)\.[a-z0-9]+$|\.md$/i.test(p) },
];
const FALLBACK_STACK = { id: 'other', order: 7, label: '工程通用与配置模块 (General / Config)' };

function bpClassifyArchStack(filePath) {
    const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[a-z0-9]+$/i.test(norm)) {
        return ARCH_STACKS[5];
    }
    for (const layer of ARCH_STACKS) {
        if (layer.match(norm)) return layer;
    }
    return FALLBACK_STACK;
}

function bpGetGroupMode() {
    const saved = localStorage.getItem(BP_GROUP_MODE_KEY);
    return saved === 'stack' ? 'stack' : 'file';
}

function bpSetGroupMode(mode) {
    localStorage.setItem(BP_GROUP_MODE_KEY, mode === 'stack' ? 'stack' : 'file');
}

function bpGetViewMode(projectId, hasManual) {
    if (!hasManual) return 'dynamic';
    return BP_VIEW_MODES[projectId] || 'dynamic';
}

function bpSetViewMode(projectId, mode) {
    BP_VIEW_MODES[projectId] = mode;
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
        case 'remove':
        case 'delete': return 'bp-remove';
        case 'move': return 'bp-move';
        case 'rollback': return 'bp-rollback';
        case 'external': return 'bp-external';
        default: return 'bp-edit';
    }
}

function bpOpLabel(op) {
    const m = { create: '新建', edit: '修复', remove: '删除', delete: '删除', move: '移动', rollback: '回退', external: '外部' };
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

function bpSymbolCacheKey(n) {
    return `${n.file_path || ''}|${n.before_hash || ''}|${n.after_hash || ''}`;
}

function bpRenderSymbolChipsHtml(entry) {
    if (!entry || !Array.isArray(entry.symbols) || !entry.symbols.length) return '';
    const prefixOf = c => (c === 'added' ? '+' : c === 'removed' ? '−' : '~');
    const sample = entry.symbols.slice(0, 4);
    const shown = sample.map(sym => {
        const cls = sym.change === 'added' ? 'sym-added' : (sym.change === 'removed' ? 'sym-removed' : 'sym-modified');
        const label = sym.qualified || sym.name || '';
        return '<span class="pf-sym-chip ' + cls + '" title="' + escapeHtml(`${sym.kind || 'symbol'} ${label} (${sym.change})`) + '">' +
            prefixOf(sym.change) + escapeHtml(label) + '</span>';
    }).join('');
    const rest = Math.max(0, (Number(entry.totalChanged) || entry.symbols.length) - sample.length);
    return shown + (rest > 0 ? '<span class="pf-sym-more">+' + rest + '</span>' : '');
}

/** 卡片：op 字（色）+ 可选文件名/操作者 + todo（灰）+ 元数据（等宽灰，靠右）/ 正文「为什么」+ AST 符号胶囊槽。 */
function bpCardHtml(n, fresh, todoMap, { showFileTag = false, symbolsByKey = null } = {}) {
    const id = Number(n.id);
    const reason = String(n.reason || n._batchReason || n.summary || '').trim();
    const todo = (n.todo_id && todoMap) ? todoMap.get(n.todo_id) : null;
    let todoBadge = '';
    if (todo) {
        const tTitle = String(todo.title || '').trim();
        todoBadge = '<span class="bp-todo" title="todo #' + todo.seq + ' ' + escapeHtml(tTitle) + '">#' + todo.seq + ' ' + escapeHtml(tTitle) + '</span>';
    }
    const fileTag = showFileTag && n.file_path
        ? '<span class="bp-card-file-tag" title="' + escapeHtml(n.file_path) + '">' + escapeHtml(bpSplitPath(n.file_path).name) + '</span>'
        : '';
    const maidTag = n._batchMaid
        ? '<span class="bp-card-maid" title="署名 @' + escapeHtml(n._batchMaid) + '">@' + escapeHtml(n._batchMaid) + '</span>'
        : '';
    const whyHtml = reason ? '<div class="bp-why">' + escapeHtml(reason) + '</div>' : '';
    const cachedSym = symbolsByKey ? symbolsByKey.get(bpSymbolCacheKey(n)) : null;
    const symInner = cachedSym ? bpRenderSymbolChipsHtml(cachedSym) : '';
    const symSlot = '<div class="pf-symbol-chips" data-sym-node="' + id + '"' + (symInner ? '' : ' hidden') + '>' + symInner + '</div>';
    return '<div class="bp-card ' + bpOpClass(n.op) + (fresh ? ' bp-pop' : '') + '" data-node="' + id + '" tabindex="0" role="button" title="查看节点 n' + id + ' 的 Diff">' +
        '<div class="bp-card-head">' +
            '<span class="bp-op">' + escapeHtml(bpOpLabel(n.op)) + '</span>' +
            (n.op === 'rollback' ? '<span class="bp-rollback-badge" title="此节点为快照回退">⟲</span>' : '') +
            fileTag +
            maidTag +
            todoBadge +
            '<span class="bp-meta"><span class="bp-nid">n' + id + '</span>' + bpDeltaHtml(n.added, n.removed) + '</span>' +
        '</div>' + whyHtml + symSlot + '</div>';
}

/** 连续外部节点合并为一条细行：同一句警告只说一次，nid 逐个可点。 */
function bpExtRowHtml(run, freshIds) {
    const fresh = run.some(n => freshIds.has(n.id));
    const label = run.length > 1 ? '外部 ×' + run.length + ' · 无快照保护' : '外部 · 无快照保护';
    const ids = run.map(n => '<button type="button" class="bp-ext-node" data-node="' + Number(n.id) + '">n' + Number(n.id) + '</button>').join('');
    return '<div class="bp-ext' + (fresh ? ' bp-pop' : '') + '" title="工程外改动（直接写文件 / CLI 等），未经 ProjectForge，随后写前已补拍快照">' +
        '<span class="bp-ext-label">' + label + '</span>' + ids + '</div>';
}

function bpLaneBodyHtml(nodes, freshIds, todoMap, options = {}) {
    let html = '';
    let run = [];
    const lastAfterByFile = new Map();
    const flush = () => {
        if (run.length) { html += bpExtRowHtml(run, freshIds); run = []; }
    };
    for (const n of nodes) {
        const fp = n.file_path || '';
        const prevAfter = fp ? lastAfterByFile.get(fp) : undefined;
        if (n.op === 'external') {
            run.push(n);
            if (fp) lastAfterByFile.set(fp, n.after_hash || null);
            continue;
        }
        flush();
        if (fp && prevAfter && n.before_hash && prevAfter !== n.before_hash) {
            html += '<div class="bp-hash-gap" title="上一节点 after_hash 与本节点 before_hash 不连续，期间存在未记录的外部改写">⚡ 期间存在未留痕外部改写</div>';
        }
        html += bpCardHtml(n, freshIds.has(n.id), todoMap, options);
        if (fp) lastAfterByFile.set(fp, n.after_hash || null);
    }
    flush();
    return html;
}

/** 按 Todo 聚合的施工胶囊摘要条（V5 路线 3）：有 todo 关联节点时渲染紧凑折叠条，否则返回空串。 */
function bpCapsuleSummaryHtml(flat, todoMap) {
    if (!Array.isArray(flat) || !flat.length || !todoMap || !todoMap.size) return '';
    const groups = new Map();
    for (const n of flat) {
        if (!n.todo_id || !todoMap.has(n.todo_id)) continue;
        let g = groups.get(n.todo_id);
        if (!g) {
            g = { todo: todoMap.get(n.todo_id), nodes: 0, files: new Set(), added: 0, removed: 0, rollbacks: 0 };
            groups.set(n.todo_id, g);
        }
        g.nodes += 1;
        if (n.file_path) g.files.add(n.file_path);
        g.added += Number(n.added) || 0;
        g.removed += Number(n.removed) || 0;
        if (n.op === 'rollback') g.rollbacks += 1;
    }
    if (!groups.size) return '';
    const items = [...groups.values()].sort((a, b) => (a.todo.seq || 0) - (b.todo.seq || 0)).map(g => {
        const st = escapeHtml(g.todo.status || 'pending');
        return '<div class="bp-capsule-item" data-todo-seq="' + Number(g.todo.seq || 0) + '">' +
            '<span class="bp-capsule-seq">#' + Number(g.todo.seq || 0) + '</span>' +
            '<span class="bp-capsule-title">' + escapeHtml(g.todo.title || '') + '</span>' +
            '<span class="bp-capsule-meta">' + st + ' · ' + g.files.size + ' 文件 · ' + g.nodes + ' 节点 ' + bpDeltaHtml(g.added, g.removed) +
            (g.rollbacks ? ' · ⟲' + g.rollbacks : '') + '</span></div>';
    }).join('');
    return '<details class="bp-capsules"><summary>施工胶囊视图（' + groups.size + ' 个 Todo 胶囊）</summary><div class="bp-capsule-list">' + items + '</div></details>';
}

/** 记录阅读锚点：视口顶端第一条泳道标识 + 相对偏移。 */
function bpCaptureScroll(root) {
    const canvas = root && root.querySelector('.bp-canvas');
    if (!canvas || canvas.scrollTop <= 0) return null;
    const top = canvas.getBoundingClientRect().top;
    for (const lane of canvas.querySelectorAll('.bp-lane')) {
        const r = lane.getBoundingClientRect();
        if (r.bottom > top) return { laneKey: lane.dataset.laneKey || lane.dataset.file, offset: r.top - top };
    }
    return { scrollTop: canvas.scrollTop };
}

/** 新画布已挂载后调用：把锚点泳道对齐回原来的视口位置。 */
function bpRestoreScroll(root, anchor) {
    if (!anchor) return;
    const canvas = root && root.querySelector('.bp-canvas');
    if (!canvas) return;
    const lane = anchor.laneKey != null
        ? [...canvas.querySelectorAll('.bp-lane')].find(l => (l.dataset.laneKey || l.dataset.file) === anchor.laneKey)
        : null;
    if (!lane) {
        if (anchor.scrollTop) canvas.scrollTop = anchor.scrollTop;
        return;
    }
    canvas.scrollTop += lane.getBoundingClientRect().top - canvas.getBoundingClientRect().top - anchor.offset;
}

async function bpFetchMissingBatches(projectId, missingBatches, cache) {
    let fetchFail = 0;
    if (!missingBatches.length) return 0;

    if (typeof api.projectForgeGetBatchBulk === 'function') {
        for (let i = 0; i < missingBatches.length; i += BULK_BATCH_CHUNK) {
            const slice = missingBatches.slice(i, i + BULK_BATCH_CHUNK);
            const ids = slice.map(b => Number(b.id));
            try {
                const bulk = await call(api.projectForgeGetBatchBulk(projectId, ids));
                const byBatch = bulk?.byBatch || {};
                for (const b of slice) {
                    cache.byBatch.set(b.id, Array.isArray(byBatch[String(b.id)]) ? byBatch[String(b.id)] : []);
                }
                continue;
            } catch (_bulkErr) {
                // 回退逐批获取
            }
            const results = await Promise.all(slice.map(async b => {
                try {
                    const { nodes } = await call(api.projectForgeGetBatch(projectId, Number(b.id)));
                    return [b.id, nodes || []];
                } catch (_e) {
                    fetchFail += 1;
                    return [b.id, null]; // 失败的批次不缓存，下次刷新再取
                }
            }));
            results.forEach(([id, nodes]) => { if (nodes) cache.byBatch.set(id, nodes); });
        }
        return fetchFail;
    }

    const results = await Promise.all(missingBatches.map(async b => {
        try {
            const { nodes } = await call(api.projectForgeGetBatch(projectId, Number(b.id)));
            return [b.id, nodes || []];
        } catch (_e) {
            fetchFail += 1;
            return [b.id, null]; // 失败的批次不缓存，下次刷新再取
        }
    }));
    results.forEach(([id, nodes]) => { if (nodes) cache.byBatch.set(id, nodes); });
    return fetchFail;
}

async function bpHydrateSymbolsAsync(host, projectId, flatNodes, cache) {
    if (typeof api.projectForgeGetNodeDiffSymbols !== 'function') return;
    const pendingItems = [];
    const nodesByCacheKey = new Map();
    for (const n of flatNodes) {
        if (n.op === 'external' || (!n.before_hash && !n.after_hash)) continue;
        const cKey = bpSymbolCacheKey(n);
        if (cache.symbolsByKey.has(cKey)) continue;
        if (!nodesByCacheKey.has(cKey)) {
            nodesByCacheKey.set(cKey, []);
            pendingItems.push({
                key: cKey,
                filePath: n.file_path || '',
                beforeHash: n.before_hash || null,
                afterHash: n.after_hash || null,
            });
        }
        nodesByCacheKey.get(cKey).push(Number(n.id));
    }
    if (!pendingItems.length) return;

    // 优先水合最新变动节点（最多 64 个唯一快照对，零阻塞首屏）
    const batchItems = pendingItems.slice(-64);
    try {
        const data = await call(api.projectForgeGetNodeDiffSymbols(batchItems));
        const byKey = data?.byKey || {};
        for (const item of batchItems) {
            const entry = byKey[item.key] || { supported: false, symbols: [] };
            cache.symbolsByKey.set(item.key, entry);
            if (!host.isConnected || state.currentId !== projectId) continue;
            const html = bpRenderSymbolChipsHtml(entry);
            if (!html) continue;
            for (const nid of (nodesByCacheKey.get(item.key) || [])) {
                const slot = host.querySelector(`.pf-symbol-chips[data-sym-node="${nid}"]`);
                if (slot) {
                    slot.innerHTML = html;
                    slot.hidden = false;
                }
            }
        }
    } catch (_e) {
        // 符号胶囊属于渐进增强，失败静默不打断画布浏览
    }
}

/** 动态画布主渲染：读 state.detail + 批量补拉节点 → 文件泳道或六层架构栈分组 → 卡片墙。 */
async function renderBlueprintDynamic(host, projectId) {
    const detail = state.detail;
    if (!detail) return;
    const timeline = (detail.timeline || []).slice().reverse(); // 正序：旧 → 新
    let cache = BP_CACHE.get(projectId);
    if (!cache) {
        cache = { byBatch: new Map(), symbolsByKey: new Map(), rendered: new Set(), booted: false };
        BP_CACHE.set(projectId, cache);
    }
    const firstRender = !cache.booted;

    const missing = timeline.filter(b => !cache.byBatch.has(b.id));
    const fetchFail = await bpFetchMissingBatches(projectId, missing, cache);

    const flat = [];
    timeline.forEach(b => (cache.byBatch.get(b.id) || []).forEach(n => flat.push({
        ...n,
        _batchReason: b.reason || '',
        _batchMaid: b.maid || '',
    })));

    if (!flat.length) {
        if (timeline.length && fetchFail === missing.length && missing.length) {
            host.innerHTML = '<p class="muted">节点数据拉取失败：' + escapeHtml(fetchFail + ' 个批次全部失败') + '</p>';
            return;
        }
        host.innerHTML = '<div class="bp-dyn"><div class="bp-canvas bp-solo"><div class="bp-empty"><p class="muted">工程还没有动刀记录，画布将随施工实时生长。</p></div></div></div>';
        cache.booted = true;
        return;
    }

    const freshIds = new Set();
    if (!firstRender) flat.forEach(n => { if (!cache.rendered.has(n.id)) freshIds.add(n.id); });

    const todoMap = new Map((detail.todos || []).map(t => [t.id, t]));
    const groupMode = bpGetGroupMode();

    const fileSet = new Set();
    flat.forEach(n => { if (n.file_path) fileSet.add(n.file_path); });

    let lanesHtml = '';
    if (groupMode === 'stack') {
        const stackMap = new Map();
        for (const n of flat) {
            const layer = bpClassifyArchStack(n.file_path);
            if (!stackMap.has(layer.id)) stackMap.set(layer.id, { layer, nodes: [], files: new Set() });
            const bucket = stackMap.get(layer.id);
            bucket.nodes.push(n);
            if (n.file_path) bucket.files.add(n.file_path);
        }
        const sortedBuckets = [...stackMap.values()].sort((a, b) => a.layer.order - b.layer.order);
        lanesHtml = sortedBuckets.map(({ layer, nodes, files }) => {
            const laneAdded = nodes.reduce((s, n) => s + (Number(n.added) || 0), 0);
            const laneRemoved = nodes.reduce((s, n) => s + (Number(n.removed) || 0), 0);
            return '<div class="bp-lane" data-lane-key="stack:' + escapeHtml(layer.id) + '">' +
                '<div class="bp-lane-head" title="' + escapeHtml(layer.label) + '">' +
                    '<span class="bp-lane-file">' + escapeHtml(layer.label) + '</span>' +
                    '<span class="bp-lane-meta"><span>' + files.size + ' 文件 · ' + nodes.length + ' 操作</span>' + bpDeltaHtml(laneAdded, laneRemoved) + '</span>' +
                '</div>' +
                '<div class="bp-lane-body">' + bpLaneBodyHtml(nodes, freshIds, todoMap, { showFileTag: true, symbolsByKey: cache.symbolsByKey }) + '</div>' +
            '</div>';
        }).join('');
    } else {
        const lanes = new Map();
        flat.forEach(n => {
            const key = n.file_path || '(未知文件)';
            if (!lanes.has(key)) lanes.set(key, []);
            lanes.get(key).push(n);
        });
        lanesHtml = [...lanes.entries()].map(([file, nodes]) => {
            const laneAdded = nodes.reduce((s, n) => s + (Number(n.added) || 0), 0);
            const laneRemoved = nodes.reduce((s, n) => s + (Number(n.removed) || 0), 0);
            const { dir, name } = bpSplitPath(file);
            return '<div class="bp-lane" data-file="' + escapeHtml(file) + '" data-lane-key="file:' + escapeHtml(file) + '">' +
                '<div class="bp-lane-head" title="' + escapeHtml(file) + '">' +
                    (dir ? '<span class="bp-lane-dir">' + escapeHtml(bpShortPath(dir, 46)) + '/</span>' : '') +
                    '<span class="bp-lane-file">' + escapeHtml(name) + '</span>' +
                    '<span class="bp-lane-meta"><span>' + nodes.length + ' 操作</span>' + bpDeltaHtml(laneAdded, laneRemoved) + '</span>' +
                '</div>' +
                '<div class="bp-lane-body">' + bpLaneBodyHtml(nodes, freshIds, todoMap, { showFileTag: false, symbolsByKey: cache.symbolsByKey }) + '</div>' +
            '</div>';
        }).join('');
    }

    const st = detail.project?.stats || {};
    const rollbackCount = flat.filter(n => n.op === 'rollback').length;
    const externalCount = flat.filter(n => n.op === 'external').length;
    const created = detail.project?.created_at;
    const durationTxt = created && st.lastAt ? bpDuration(new Date(st.lastAt) - new Date(created)) : '-';
    const statusTxt = STATUS_LABEL[detail.project?.status] || detail.project?.status || '-';

    host.innerHTML =
        '<div class="bp-dyn">' +
            '<div class="bp-stats">' +
                '<span class="bp-chip">节点<b>' + flat.length + '</b></span>' +
                '<span class="bp-chip">文件<b>' + fileSet.size + '</b></span>' +
                '<span class="bp-chip">' + bpDeltaHtml(st.added, st.removed) + '</span>' +
                '<span class="bp-chip">返工<b>' + rollbackCount + '</b></span>' +
                (externalCount ? '<span class="bp-chip bp-warn-chip">外部动刀<b>' + externalCount + '</b></span>' : '') +
                '<span class="bp-chip">耗时<b>' + escapeHtml(durationTxt) + '</b></span>' +
                '<span class="bp-live"><span class="bp-live-dot"></span>实时投影 · 施工变动自动生长</span>' +
                '<div class="bp-group-switch" role="group" aria-label="画布泳道分组维度">' +
                    '<button type="button" class="bp-group-btn' + (groupMode === 'file' ? ' active' : '') + '" data-bp-group="file">按文件泳道</button>' +
                    '<button type="button" class="bp-group-btn' + (groupMode === 'stack' ? ' active' : '') + '" data-bp-group="stack">按架构栈分层</button>' +
                '</div>' +
            '</div>' +
            bpCapsuleSummaryHtml(flat, todoMap) +
            '<div class="bp-canvas">' + lanesHtml + '</div>' +
            '<div class="bp-foot">' +
                '<span>数据源：中央工程数据库实时投影（GetProject + GetBatchNodesBulk + 快照 AST 符号），零编造。</span>' +
                '<span>验收状态：' + escapeHtml(statusTxt) + '</span>' +
            '</div>' +
        '</div>';

    flat.forEach(n => cache.rendered.add(n.id));
    cache.booted = true;

    if (!host.dataset.bpBound) {
        host.dataset.bpBound = '1';
        host.addEventListener('click', e => {
            const grpBtn = e.target.closest('[data-bp-group]');
            if (grpBtn && host.contains(grpBtn)) {
                bpSetGroupMode(grpBtn.dataset.bpGroup);
                if (typeof renderBlueprint === 'function') renderBlueprint({ force: true });
                return;
            }
            const t = e.target.closest('[data-node]');
            if (t && host.contains(t)) openNode(Number(t.dataset.node));
        });
        host.addEventListener('keydown', e => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const card = e.target.closest('.bp-card[data-node]');
            if (!card || card !== e.target) return;
            e.preventDefault();
            openNode(Number(card.dataset.node));
        });
    }

    queueMicrotask(() => { bpHydrateSymbolsAsync(host, projectId, flat, cache); });
}
