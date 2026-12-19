// ProjectForgemodules/projectforge-blueprint.js
// 工程画布动态渲染器（二期 + 多账本联邦合流扩展）：把 v 工程数据库（含跨库联合工程组）实时投影成泳道画布。
// 数据源：state.detail + projectForgeGetBatchBulk 单批次批量补拉（彻底消除 >32 批次 MAX_PENDING 静默丢包，失败绝不写脏缓存）。
// 实时生长：onProjectForgeChanged → scheduleAutoRefresh → renderBlueprint(force) → diff 出新节点加 pop 动画。
// 重建不丢阅读位置：renderBlueprint 先 bpCaptureScroll 记录视口顶端泳道锚点，离屏渲染替换后 bpRestoreScroll 对齐。
// 依赖 projectforge.js 的全局符号：state / escapeHtml / call / api / openNode / openNodeByRef / STATUS_LABEL。
/* global state, escapeHtml, call, api, openNode, openNodeByRef, STATUS_LABEL */
'use strict';

// per-(ledgerId::projectId) 节点缓存与已渲染节点集合（防止不同账本同名 pXXXX / b1 串库）
const BP_CACHE = new Map(); // cacheKey -> { byBatch: Map(batchId -> nodes[]), rendered: Set(nodeKey), booted: bool }
const BP_VIEW_MODES = {}; // cacheKey -> 'dynamic' | 'manual'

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

/** 卡片：op 字（色）+ 可选跨库来源签 + todo（灰）+ 跨库回退徽章 + 元数据（等宽灰，靠右）/ 正文「为什么」+ 因果桥提示。 */
function bpCardHtml(n, fresh, todoMap, { isGroup = false, multiWorktree = false, revertMap = null } = {}) {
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
    const crossRev = n._crossRevert || (revertMap ? revertMap.get(id) : null);
    const revHtml = crossRev
        ? `<span class="bp-revert-pill" title="已由 @${escapeHtml(crossRev.maid || '用户')} 在 VChat 主权守护工程 ${escapeHtml(crossRev.guardian_project_id)} (b${crossRev.revert_batch_id}) 回退">⟲ 主库已回退</span>`
        : '';
    const whyHtml = reason ? '<div class="bp-why">' + escapeHtml(reason) + '</div>' : '';
    let bridgeHtml = '';
    if (isGroup) {
        if (n.hashGap) {
            bridgeHtml = '<div class="bp-gap-bridge" title="与上一节点快照哈希不连续，中间存在编辑器手动保存、脚本写入或分支切换">⚡ 未纳管间隙</div>';
        } else if (n.causalPrevRef && n.causalPrevRef.split('/')[0] !== (n.ledgerId || '')) {
            bridgeHtml = '<div class="bp-causal-bridge" title="快照哈希与上一前端节点严丝合缝承接">🔗 跨前端因果承接</div>';
        }
    }
    return '<div class="bp-card ' + bpOpClass(n.op) + (fresh ? ' bp-pop' : '') + '" data-node="' + id + '" data-node-ref="' + escapeHtml(nodeRef) + '" tabindex="0" role="button" title="查看节点 n' + id + ' 的 Diff">' +
        '<div class="bp-card-head">' +
            srcHtml +
            '<span class="bp-op">' + escapeHtml(bpOpLabel(n.op)) + '</span>' +
            (n.op === 'rollback' ? '<span class="bp-rollback-badge" title="此节点后被回退">⟲</span>' : '') +
            revHtml +
            todoBadge +
            '<span class="bp-meta"><span class="bp-nid">n' + id + '</span>' + bpDeltaHtml(n.added, n.removed) + '</span>' +
        '</div>' + whyHtml + bridgeHtml + '</div>';
}

/** 连续外部节点合并为一条细行：同一句警告只说一次，nid 逐个可点。 */
function bpExtRowHtml(run, freshKeys, defaultPrefix) {
    const keyOf = n => n.nodeRef || `${defaultPrefix}/n${Number(n.id)}`;
    const fresh = run.some(n => freshKeys.has(keyOf(n)));
    const label = run.length > 1 ? '外部 ×' + run.length + ' · 无快照保护' : '外部 · 无快照保护';
    const ids = run.map(n => {
        const ref = keyOf(n);
        const prefix = n.ledgerBadge ? `${escapeHtml(n.ledgerBadge)}:` : '';
        return '<button type="button" class="bp-ext-node" data-node="' + Number(n.id) + '" data-node-ref="' + escapeHtml(ref) + '">' + prefix + 'n' + Number(n.id) + '</button>';
    }).join('');
    return '<div class="bp-ext' + (fresh ? ' bp-pop' : '') + '" title="工程外改动（直接写文件 / CLI 等），未经本账本 ProjectForge">' +
        '<span class="bp-ext-label">' + label + '</span>' + ids + '</div>';
}

function bpLaneBodyHtml(nodes, freshKeys, todoMap, opts = {}) {
    const defaultPrefix = opts.defaultPrefix || 'vchat/unknown';
    const keyOf = n => n.nodeRef || `${defaultPrefix}/n${Number(n.id)}`;
    let html = '';
    let run = [];
    const flush = () => {
        if (run.length) { html += bpExtRowHtml(run, freshKeys, defaultPrefix); run = []; }
    };
    for (const n of nodes) {
        if (n.op === 'external') { run.push(n); continue; }
        flush();
        html += bpCardHtml(n, freshKeys.has(keyOf(n)), todoMap, opts);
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
    const cache = BP_CACHE.get(cKey) || { byBatch: new Map(), rendered: new Set(), booted: false };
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
        const lanesHtml = groupLanes.map(lane => {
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
                    '<span>数据源：跨账本联合工程编组实时合流（SHA-256 因果拓扑排序 + 仓库相对路径归一）。</span>' +
                    '<span>成员：' + escapeHtml((detail.members || []).map(m => `${m.ledgerBadge || m.ledgerId}:${m.id}`).join(' · ')) + '</span>' +
                '</div>' +
            '</div>';

        allNodes.forEach(n => cache.rendered.add(n.nodeRef || `${n.ledgerId}/${n.projectId}/n${n.id}`));
        cache.booted = true;
        bpBindCardEvents(host);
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

    const st = detail.project?.stats || {};
    const rollbackCount = flat.filter(n => n.op === 'rollback').length;
    const externalCount = flat.filter(n => n.op === 'external').length;
    const created = detail.project?.created_at;
    const durationTxt = created && st.lastAt ? bpDuration(new Date(st.lastAt) - new Date(created)) : '-';
    const statusTxt = STATUS_LABEL[detail.project?.status] || detail.project?.status || '-';
    const sourceLabel = detail.ledger?.label || (ledgerId === 'vchat' ? 'VChat 主施工库' : ledgerId);

    const lanesHtml = [...lanes.entries()].map(([file, nodes]) => {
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
                defaultPrefix,
            }) + '</div>' +
        '</div>';
    }).join('');

    host.innerHTML =
        '<div class="bp-dyn">' +
            '<div class="bp-stats">' +
                '<span class="bp-chip">账本<b>' + escapeHtml(sourceLabel) + '</b></span>' +
                '<span class="bp-chip">节点<b>' + flat.length + '</b></span>' +
                '<span class="bp-chip">文件<b>' + lanes.size + '</b></span>' +
                '<span class="bp-chip">' + bpDeltaHtml(st.added, st.removed) + '</span>' +
                '<span class="bp-chip">返工<b>' + rollbackCount + '</b></span>' +
                (externalCount ? '<span class="bp-chip bp-warn-chip">外部动刀<b>' + externalCount + '</b></span>' : '') +
                '<span class="bp-chip">耗时<b>' + escapeHtml(durationTxt) + '</b></span>' +
                '<span class="bp-live"><span class="bp-live-dot"></span>实时投影 · 施工变动自动生长</span>' +
            '</div>' +
            '<div class="bp-canvas">' + lanesHtml + '</div>' +
            '<div class="bp-foot">' +
                '<span>数据源：' + escapeHtml(sourceLabel) + ' 实时投影（GetProject + GetBatchNodesBulk），零编造。</span>' +
                '<span>验收状态：' + escapeHtml(statusTxt) + '</span>' +
            '</div>' +
        '</div>';

    flat.forEach(n => cache.rendered.add(n.nodeRef));
    cache.booted = true;
    bpBindCardEvents(host);
}