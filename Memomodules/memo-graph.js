/**
 * Memomodules/memo-graph.js
 * 神经元云图 (Neural Graph) & 高性能事件脉络图谱引擎
 */

// ========== 神经联想网络状态 ==========
let graphState = {
    sourceMemo: null,
    nodes: [],
    links: [],
    groupHeaders: [], // 脉络分组底框与标题
    transform: { x: 0, y: 0, scale: 1 },
    homeTransform: { x: 0, y: 0, scale: 1 },
    selectedNode: null,
    selectedNodes: new Set(),
    hoveredNode: null,
    isDragging: false,
    dragNode: null,
    lastMousePos: { x: 0, y: 0 },
    animationId: null,
    threadLayoutMode: 'timeline', // 'timeline' | 'layered'
    threadEdgeMode: 'focus', // 'focus' | 'all'
    config: {
        k: 10,
        boost: '0.6+',
        range: []
    }
};

let graphGeneration = 0;
let graphResizeBinding;
let graphNeedsRender = false;
let graphRenderFn = null;

function requestGraphRender() {
    if (!graphRenderFn) return;
    if (graphState.nodes[0]?.queryRoot) {
        if (!graphNeedsRender) {
            graphNeedsRender = true;
            graphState.animationId = requestAnimationFrame(() => {
                graphNeedsRender = false;
                graphState.animationId = null;
                if (graphRenderFn) graphRenderFn();
            });
        }
    }
}

function updateGraphZoomLabel() {
    const label = document.getElementById('graph-zoom-label');
    if (label) {
        label.textContent = `${Math.round((graphState.transform?.scale || 1) * 100)}%`;
    }
    requestGraphRender();
}

function syncAssocV8Toggle() {
    const boostInput = document.getElementById('input-assoc-boost');
    const toggleBtn = document.getElementById('assoc-v8-toggle');
    if (!boostInput || !toggleBtn) return;
    const isV8 = boostInput.value.trim().endsWith('+');
    toggleBtn.classList.toggle('active', isV8);
    toggleBtn.setAttribute('aria-pressed', String(isV8));
}

function updateAssocSelectionHint() {
    const hintEl = document.getElementById('assoc-selected-hint');
    if (!hintEl) return;
    const count = document.querySelectorAll('#assoc-folder-tags .folder-tag.active').length;
    if (count === 0) {
        const fallback = graphState.sourceMemo?.folderName || currentFolder || '当前文件夹';
        hintEl.textContent = `未手动选择时默认检索源日记所在文件夹（${fallback}）`;
    } else {
        hintEl.textContent = `已选择 ${count} 个目标文件夹`;
    }
}

function bindAssocModalHelpers() {
    const boostInput = document.getElementById('input-assoc-boost');
    const toggleBtn = document.getElementById('assoc-v8-toggle');
    const selectAllBtn = document.getElementById('assoc-select-all-btn');
    const clearAllBtn = document.getElementById('assoc-clear-all-btn');

    if (boostInput && !boostInput.dataset.boundV8) {
        boostInput.dataset.boundV8 = 'true';
        boostInput.addEventListener('input', syncAssocV8Toggle);
    }

    if (toggleBtn && !toggleBtn.dataset.boundV8) {
        toggleBtn.dataset.boundV8 = 'true';
        toggleBtn.addEventListener('click', () => {
            if (!boostInput) return;
            const raw = boostInput.value.trim() || '0.6';
            boostInput.value = raw.endsWith('+') ? raw.slice(0, -1) : `${raw}+`;
            syncAssocV8Toggle();
        });
    }

    if (selectAllBtn && !selectAllBtn.dataset.boundScope) {
        selectAllBtn.dataset.boundScope = 'true';
        selectAllBtn.addEventListener('click', () => {
            document.querySelectorAll('#assoc-folder-tags .folder-tag').forEach(tag => {
                if (tag.style.display !== 'none') tag.classList.add('active');
            });
            updateAssocSelectionHint();
        });
    }

    if (clearAllBtn && !clearAllBtn.dataset.boundScope) {
        clearAllBtn.dataset.boundScope = 'true';
        clearAllBtn.addEventListener('click', () => {
            document.querySelectorAll('#assoc-folder-tags .folder-tag.active').forEach(tag => {
                tag.classList.remove('active');
            });
            updateAssocSelectionHint();
        });
    }
}

function bindThreadGraphControls() {
    const layoutBtn = document.getElementById('graph-layout-toggle');
    const edgeBtn = document.getElementById('graph-edge-toggle');

    if (layoutBtn && !layoutBtn.dataset.bound) {
        layoutBtn.dataset.bound = 'true';
        layoutBtn.addEventListener('click', () => {
            if (!graphState.nodes[0]?.queryRoot) return;
            graphState.threadLayoutMode = graphState.threadLayoutMode === 'timeline' ? 'layered' : 'timeline';
            applyThreadLayout(graphState.nodes, graphState.threadLayoutMode);
            fitThreadCamera(graphState.nodes, graphState.groupHeaders);
            updateThreadGraphToolLabels();
            requestGraphRender();
        });
    }

    if (edgeBtn && !edgeBtn.dataset.bound) {
        edgeBtn.dataset.bound = 'true';
        edgeBtn.addEventListener('click', () => {
            if (!graphState.nodes[0]?.queryRoot) return;
            graphState.threadEdgeMode = graphState.threadEdgeMode === 'focus' ? 'all' : 'focus';
            updateThreadGraphToolLabels();
            requestGraphRender();
        });
    }
}

function updateThreadGraphToolLabels() {
    const toolsWrap = document.getElementById('graph-thread-tools');
    const layoutBtn = document.getElementById('graph-layout-toggle');
    const edgeBtn = document.getElementById('graph-edge-toggle');
    const isThread = Boolean(graphState.nodes[0]?.queryRoot);

    if (toolsWrap) toolsWrap.hidden = !isThread;
    if (!isThread) return;

    if (layoutBtn) {
        layoutBtn.textContent = graphState.threadLayoutMode === 'timeline' ? '布局：时间轴' : '布局：召回层级';
        layoutBtn.classList.toggle('active', graphState.threadLayoutMode === 'timeline');
    }
    if (edgeBtn) {
        const total = graphState.links.length;
        edgeBtn.textContent = graphState.threadEdgeMode === 'focus'
            ? '连线：聚焦主干'
            : `连线：全部 (${total})`;
        edgeBtn.classList.toggle('active', graphState.threadEdgeMode === 'all');
    }
}

function dismissAssociationConfig() {
    graphGeneration++;
    document.getElementById('assoc-config-modal').style.display = 'none';
    if (document.getElementById('neural-graph-overlay').style.display !== 'flex') {
        document.dispatchEvent(new Event('memo:graph-closed'));
    }
}

async function openAssociationConfig(memo, isAppend = false) {
    bindAssocModalHelpers();
    syncAssocV8Toggle();

    graphState.sourceMemo = memo;
    graphState.isAppend = isAppend;
    graphState.targetNodeId = isAppend ? memo.id : null;

    const modal = document.getElementById('assoc-config-modal');
    const tagCloud = document.getElementById('assoc-folder-tags');
    const searchInput = document.getElementById('assoc-folder-search');
    tagCloud.innerHTML = '';

    if (searchInput) searchInput.value = '';

    const generation = ++graphGeneration;
    const start = document.getElementById('start-assoc-btn');
    start.disabled = true;
    modal.style.display = 'flex';
    updateAssocSelectionHint();
    document.getElementById('close-assoc-config-btn').focus();

    try {
        const data = await apiFetch('/folders', { signal: AbortSignal.timeout(30000) });
        if (generation !== graphGeneration) return;
        const folders = data.folders.filter(f => f !== 'MusicDiary' && !hiddenFolders.has(f));

        const folderTags = folders.map(folder => {
            const tag = document.createElement('div');
            tag.className = 'folder-tag';
            tag.textContent = folder;
            tag.onclick = () => {
                tag.classList.toggle('active');
                updateAssocSelectionHint();
            };
            tagCloud.appendChild(tag);
            return tag;
        });

        if (searchInput) {
            searchInput.oninput = (e) => {
                const term = e.target.value.toLowerCase().trim();
                folderTags.forEach(tag => {
                    const visible = tag.textContent.toLowerCase().includes(term);
                    tag.style.display = visible ? 'inline-flex' : 'none';
                });
            };
        }

        updateAssocSelectionHint();
        start.disabled = false;
    } catch (e) {
        if (generation !== graphGeneration) return;
        dismissAssociationConfig();
        alert('加载文件夹列表失败: ' + e.message);
    }
}

async function startAssociation() {
    const generation = ++graphGeneration;
    const k = parseInt(document.getElementById('input-assoc-k').value, 10);
    const boost = document.getElementById('input-assoc-boost').value.trim();
    let selectedTags = Array.from(document.querySelectorAll('#assoc-folder-tags .folder-tag.active')).map(t => t.textContent);

    if (selectedTags.length === 0 && graphState.sourceMemo) {
        const sourceFolder = graphState.sourceMemo.folderName || currentFolder;
        if (sourceFolder) {
            selectedTags = [sourceFolder];
        }
    }

    document.getElementById('assoc-config-modal').style.display = 'none';

    const overlay = document.getElementById('neural-graph-overlay');
    delete overlay.dataset.empty;
    overlay.style.display = 'flex';
    const canvas = document.getElementById('neural-canvas');
    const ctx = canvas.getContext('2d');

    const modeLabel = document.getElementById('graph-mode-label');
    if (modeLabel) modeLabel.textContent = '记忆探索 / 日记联想';
    const viewTabs = document.getElementById('thread-view-tabs');
    if (viewTabs) viewTabs.hidden = true;
    const drawerBtn = document.getElementById('network-thread-drawer-btn');
    if (drawerBtn) drawerBtn.hidden = true;
    const toolsWrap = document.getElementById('graph-thread-tools');
    if (toolsWrap) toolsWrap.hidden = true;

    const sourceTitle = graphState.sourceMemo.name;
    document.getElementById('graph-source-title').textContent = sourceTitle;
    document.getElementById('node-count-stat').textContent = '正在联想中...';

    const sourceMemo = graphState.sourceMemo;
    const folder = (sourceMemo.folderName || (sourceMemo.path ? '' : currentFolder)).trim();
    const sourceFilePath = (sourceMemo.path || (folder ? `${folder}/${sourceMemo.name}` : sourceMemo.name)).trim().replace(/\\/g, '/');

    const loader = document.getElementById('neural-loading-overlay');
    const loaderText = document.getElementById('loader-source-name');
    if (loader) {
        loader.style.display = 'flex';
        loader.style.opacity = '1';
        if (loaderText) loaderText.textContent = `神经网络正在遍历 "${sourceMemo.name}" 的记忆星图`;
    }

    try {
        const payload = {
            sourceFilePath,
            k,
            range: selectedTags,
            tagBoost: boost
        };

        const data = await apiFetch('/associative-discovery', {
            signal: AbortSignal.timeout(90000),
            method: 'POST',
            body: JSON.stringify(payload)
        });

        if (generation !== graphGeneration) return;

        if (loader) {
            loader.style.opacity = '0';
            loader.style.display = 'none';
        }

        if (data.warning) {
            console.warn(data.warning);
        }

        initGraphData(data.results, graphState.isAppend);
        startGraphEngine(canvas, ctx);
    } catch (e) {
        if (generation !== graphGeneration) return;
        if (loader) loader.style.display = 'none';
        console.error('[Association Error]', e);
        alert(`联想失败: ${e.message}\n请求路径: [${sourceFilePath}]`);
        if (!graphState.isAppend) closeNeuralGraph();
    }
}

// ========== 脉络图谱构建与智能分组布局 ==========

function extractPeriodKey(recordedAt, useDayGranularity = false) {
    if (!recordedAt || typeof recordedAt !== 'string') return '未标日期';
    const m = recordedAt.match(/(\d{4})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?/);
    if (!m) return '未标日期';
    const y = m[1];
    const mo = m[2].padStart(2, '0');
    if (useDayGranularity && m[3]) {
        return `${y}-${mo}-${m[3].padStart(2, '0')}`;
    }
    return `${y}-${mo}`;
}

function buildThreadGraph(title, result) {
    const root = {
        id: 'thread-root',
        name: title,
        queryRoot: true,
        isSource: true,
        chunks: ['点击此节点或顶栏「全景阅读」完整遍历所有记忆块'],
        depth: 0,
        x: 0,
        y: 0
    };
    const hits = new Map();
    for (const c of result.chunks ?? []) {
        if (c.id == null || hits.has(c.id)) continue;
        const raw = typeof c.path === 'string' ? c.path.trim().replace(/\\/g, '/') : '';
        const parts = raw.includes('/') ? raw.split('/') : [c.index, raw];
        const file = parts.length === 2 && parts[0] === c.index && parts.every(p =>
            typeof p === 'string' && p && p !== '.' && p !== '..' && !/[:\\/]/.test(p));
        if (!file) continue;
        hits.set(c.id, {
            id: c.id,
            path: parts.join('/'),
            name: parts[1],
            folder: parts[0],
            queryHit: true,
            recordedAt: c.recordedAt || '',
            ordinal: c.ordinal,
            chunks: [String(c.text ?? '')],
            _inLinks: [],
            _outLinks: []
        });
    }
    root._inLinks = [];
    root._outLinks = [];

    const links = [];
    const outgoing = new Map();
    for (const entry of result.diagnostics?.nodes ?? []) {
        const target = hits.get(entry.id);
        if (!target) continue;
        for (const e of entry.edges ?? []) {
            const source = e.parentId != null ? hits.get(e.parentId) : (e.mode?.startsWith('query:') ? root : null);
            if (!source || source === target) continue;
            let neighbors = outgoing.get(source);
            if (!neighbors) outgoing.set(source, neighbors = new Map());
            let link = neighbors.get(target);
            if (!link) {
                link = { source, target, thread: true, isBackbone: false };
                neighbors.set(target, link);
                links.push(link);
                source._outLinks.push(link);
                target._inLinks.push(link);
            }
        }
    }

    // BFS 计算深度并标记主干生成树边 (Backbone)
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
        const source = queue[i];
        const neighbors = outgoing.get(source);
        if (!neighbors) continue;
        for (const [target, link] of neighbors.entries()) {
            if (target.depth !== undefined) continue;
            target.depth = source.depth + 1;
            link.isBackbone = true;
            queue.push(target);
        }
    }

    return { nodes: [root, ...hits.values()], links };
}

function applyThreadLayout(nodes, mode = 'timeline') {
    const root = nodes[0];
    const hits = nodes.slice(1);
    const CARD_W = 216;
    const CARD_H = 106;
    const COL_GAP = 26;
    const ROW_GAP = 22;
    const GROUP_GAP = 64;
    const GROUP_PAD_X = 22;
    const GROUP_PAD_TOP = 46;
    const GROUP_PAD_BOTTOM = 22;
    const MAX_ROWS = 6;

    const groups = new Map();

    if (mode === 'timeline') {
        // 检测是否所有有日期的块都在同一个月内，若是则按天分组
        const monthSet = new Set();
        for (const h of hits) {
            const m = extractPeriodKey(h.recordedAt, false);
            if (m !== '未标日期') monthSet.add(m);
        }
        const useDay = monthSet.size === 1 && hits.length > 8;

        for (const h of hits) {
            const key = extractPeriodKey(h.recordedAt, useDay);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(h);
        }

        // 按时间正序排组，“未标日期”放最后
        const sortedKeys = [...groups.keys()].sort((a, b) => {
            if (a === '未标日期') return 1;
            if (b === '未标日期') return -1;
            return a.localeCompare(b);
        });

        const ordered = new Map();
        for (const k of sortedKeys) {
            const list = groups.get(k);
            list.sort((a, b) => (a.recordedAt || '9999').localeCompare(b.recordedAt || '9999'));
            ordered.set(k, list);
        }
        groups.clear();
        for (const [k, v] of ordered) groups.set(k, v);
    } else {
        // 召回层级分组，同样自动多列折行避免 5000px 竖长条
        const maxDepth = hits.reduce((m, h) => Math.max(m, h.depth ?? 0), 0);
        for (const h of hits) {
            const d = h.depth ?? (maxDepth + 1);
            const label = h.depth != null ? `第 ${d} 跳召回` : '未连通块';
            if (!groups.has(label)) groups.set(label, []);
            groups.get(label).push(h);
        }
    }

    const groupHeaders = [];
    let cursorX = 0;

    // 根节点放在最左侧居中位置
    root.x = -310;
    root.y = 0;

    for (const [label, items] of groups.entries()) {
        const cols = Math.max(1, Math.ceil(items.length / MAX_ROWS));
        const rows = Math.min(items.length, MAX_ROWS);
        const contentW = cols * CARD_W + (cols - 1) * COL_GAP;
        const contentH = rows * CARD_H + (rows - 1) * ROW_GAP;
        const boxW = contentW + GROUP_PAD_X * 2;
        const boxH = contentH + GROUP_PAD_TOP + GROUP_PAD_BOTTOM;

        const boxLeft = cursorX;
        const boxTop = -boxH / 2;

        groupHeaders.push({
            label,
            count: items.length,
            x: boxLeft,
            y: boxTop,
            width: boxW,
            height: boxH
        });

        items.forEach((hit, idx) => {
            const col = Math.floor(idx / MAX_ROWS);
            const row = idx % MAX_ROWS;
            hit.x = boxLeft + GROUP_PAD_X + col * (CARD_W + COL_GAP) + CARD_W / 2;
            hit.y = boxTop + GROUP_PAD_TOP + row * (CARD_H + ROW_GAP) + CARD_H / 2;
        });

        cursorX += boxW + GROUP_GAP;
    }

    graphState.groupHeaders = groupHeaders;
}

function fitThreadCamera(nodes, groupHeaders) {
    if (!nodes.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of nodes) {
        if (n.x - 120 < minX) minX = n.x - 120;
        if (n.x + 120 > maxX) maxX = n.x + 120;
        if (n.y - 70 < minY) minY = n.y - 70;
        if (n.y + 70 > maxY) maxY = n.y + 70;
    }
    for (const g of groupHeaders || []) {
        if (g.x < minX) minX = g.x;
        if (g.x + g.width > maxX) maxX = g.x + g.width;
        if (g.y < minY) minY = g.y;
        if (g.y + g.height > maxY) maxY = g.y + g.height;
    }

    const totalW = Math.max(400, maxX - minX);
    const totalH = Math.max(300, maxY - minY);
    const fitScale = Math.min(
        (window.innerWidth - 80) / totalW,
        (window.innerHeight - 160) / totalH,
        1
    );

    // 复杂脉络不强制缩到 21% 看不清：保持可读下限 0.52，聚焦前段内容，用户可自由缩放或拖拽
    const scale = nodes.length > 24 ? Math.max(0.52, fitScale) : Math.max(0.35, fitScale);
    const centerX = nodes.length > 24 && fitScale < 0.52
        ? minX + (window.innerWidth - 100) / (2 * scale)
        : (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    graphState.homeTransform = {
        x: -centerX * scale,
        y: -centerY * scale + 16,
        scale
    };
    graphState.transform = { ...graphState.homeTransform };
    updateGraphZoomLabel();
}

function renderThreadNetwork(title, result) {
    bindThreadGraphControls();
    const { nodes, links } = buildThreadGraph(title, result);
    if (nodes.length === 1) return false;
    const canvas = document.getElementById('neural-canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    graphGeneration++;
    document.getElementById('neural-loading-overlay').style.display = 'none';
    document.getElementById('node-detail-panel').classList.add('hidden');
    Object.assign(graphState, {
        nodes,
        links,
        selectedNode: null,
        hoveredNode: null,
        dragNode: null,
        isDragging: false,
        threadLayoutMode: 'timeline',
        threadEdgeMode: links.length > 60 ? 'focus' : 'all'
    });
    graphState.selectedNodes.clear();

    applyThreadLayout(nodes, graphState.threadLayoutMode);
    fitThreadCamera(nodes, graphState.groupHeaders);

    const net = document.getElementById('neural-graph-overlay');
    delete net.dataset.empty;

    const modeLabel = document.getElementById('graph-mode-label');
    if (modeLabel) modeLabel.textContent = '记忆探索 / 事件脉络';

    const viewTabs = document.getElementById('thread-view-tabs');
    if (viewTabs) viewTabs.hidden = false;

    const drawerBtn = document.getElementById('network-thread-drawer-btn');
    if (drawerBtn) drawerBtn.hidden = true;

    document.getElementById('graph-source-title').textContent = title;
    document.getElementById('node-count-stat').textContent = `${nodes.length - 1} 块 / ${links.length} 条召回边`;
    updateThreadGraphToolLabels();

    startGraphEngine(canvas, ctx);
    return true;
}

function focusGraphNodeById(chunkId) {
    const target = graphState.nodes.find(n => String(n.id) === String(chunkId));
    if (!target) return false;
    const targetScale = Math.max(0.88, Math.min(1.15, graphState.transform.scale || 0.92));
    graphState.transform = {
        x: -target.x * targetScale - 140, // 稍微左移避开右侧详情面板
        y: -target.y * targetScale + 12,
        scale: targetScale
    };
    graphState.selectedNodes.clear();
    graphState.selectedNodes.add(target);
    selectGraphNode(target);
    updateGraphZoomLabel();
    requestGraphRender();
    return true;
}

function initGraphData(results, isAppend = false) {
    const source = graphState.sourceMemo;
    let centerNode;
    graphState.groupHeaders = [];

    if (!isAppend) {
        const path = source.path || [source.folderName || currentFolder, source.name].filter(Boolean).join('/');
        centerNode = {
            id: 'SOURCE',
            path,
            name: source.name,
            folder: source.folderName || currentFolder,
            x: 0,
            y: 0,
            vx: 0,
            vy: 0,
            fx: 0,
            fy: 0,
            isSource: true,
            score: 1.0,
            chunks: [source.preview || '核心源节点内容加载中...'],
            tags: []
        };
        graphState.selectedNodes.clear();
        graphState.selectedNode = null;
        graphState.nodes = [centerNode];
        graphState.links = [];
        graphState.homeTransform = { x: 0, y: 0, scale: 1 };
        graphState.transform = { ...graphState.homeTransform };
        updateGraphZoomLabel();
    } else {
        centerNode = graphState.nodes.find(n => n.id === graphState.targetNodeId);
        if (!centerNode) {
            let currentPath = source.path || (
                (source.folderName || currentFolder)
                    ? `${source.folderName || currentFolder}/${source.name}`
                    : source.name
            );
            currentPath = currentPath.trim().replace(/\\/g, '/');
            centerNode = graphState.nodes.find(n => n.path === currentPath);
        }
        if (!centerNode) {
            return initGraphData(results, false);
        }
    }

    results.forEach((res, i) => {
        const resPath = res.path ? res.path.trim() : '';
        let existingNode = graphState.nodes.find(n => n.path === resPath);

        if (!existingNode) {
            const angle = (i / Math.max(results.length, 1)) * Math.PI * 2;
            const dist = 300 + Math.random() * 100;
            const newNode = {
                id: `node-${Date.now()}-${i}`,
                name: res.name,
                folder: resPath.includes('/') ? resPath.split('/')[0] : (resPath.includes('\\') ? resPath.split('\\')[0] : ''),
                path: resPath,
                score: res.score,
                chunks: res.chunks,
                tags: res.matchedTags,
                x: centerNode.x + Math.cos(angle) * dist,
                y: centerNode.y + Math.sin(angle) * dist,
                vx: 0,
                vy: 0
            };
            graphState.nodes.push(newNode);
            existingNode = newNode;
        }

        const alreadyLinked = graphState.links.find(l =>
            (l.source === centerNode && l.target === existingNode) ||
            (l.source === existingNode && l.target === centerNode)
        );

        if (!alreadyLinked) {
            graphState.links.push({
                source: centerNode,
                target: existingNode,
                score: res.score
            });
        }
    });

    updateGraphStats();
    document.getElementById('node-detail-panel').classList.add('hidden');
}

// ========== 文本缓存与绘制辅助 ==========

function truncateCanvasText(ctx, text, maxWidth) {
    if (!text) return '';
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(out + '…').width > maxWidth) {
        out = out.slice(0, -1);
    }
    return out + '…';
}

function wrapCanvasLines(ctx, text, maxWidth, maxLines) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const chars = Array.from(clean);
    const lines = [];
    let current = '';

    for (let i = 0; i < chars.length; i++) {
        const next = current + chars[i];
        if (ctx.measureText(next).width > maxWidth && current) {
            lines.push(current);
            if (lines.length === maxLines - 1) {
                const rest = chars.slice(i).join('');
                lines.push(truncateCanvasText(ctx, rest, maxWidth));
                return lines;
            }
            current = chars[i];
        } else {
            current = next;
        }
    }
    if (current) lines.push(current);
    return lines.slice(0, maxLines);
}

function ensureNodeTextCache(ctx, node, width) {
    if (node._textCache && node._textCache.w === width) return node._textCache;

    ctx.font = "600 9.5px 'Segoe UI', system-ui, sans-serif";
    const rawTopLeft = node.queryRoot
        ? '事件脉络起点'
        : node.isSource
            ? `核心源 · ${node.folder || '根目录'}`
            : (node.folder || '未分类');
    const topLeft = truncateCanvasText(ctx, rawTopLeft, width - 92);

    const badge = node.isSource
        ? ''
        : node.queryHit
            ? `${node.recordedAt || '未标日期'} · L${node.depth ?? '?'}`
            : `${Math.round(node.score * 100)}%`;

    ctx.font = `700 ${node.isSource ? '12.5px' : '11.5px'} 'Segoe UI', system-ui, sans-serif`;
    const title = truncateCanvasText(ctx, node.name, width - 26);

    ctx.font = "400 9.5px 'Segoe UI', system-ui, sans-serif";
    const rawSummary = (node.chunks && node.chunks[0])
        ? node.chunks[0].slice(0, 160)
        : (node.isSource ? '核心源节点内容加载中...' : '暂无摘要内容...');
    const lines = wrapCanvasLines(ctx, rawSummary, width - 26, 3);

    node._textCache = { w: width, topLeft, badge, title, lines };
    return node._textCache;
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) {
        ctx.roundRect(x, y, w, h, r);
    } else {
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h - r);
        ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        ctx.lineTo(x + r, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
    }
}

// ========== 高性能渲染引擎（视口裁剪 + LOD + 静态按需渲染） ==========

function startGraphEngine(canvas, ctx) {
    if (graphState.animationId) {
        cancelAnimationFrame(graphState.animationId);
        graphState.animationId = null;
    }
    graphNeedsRender = false;

    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    const resize = () => {
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(window.innerWidth * dpr);
        canvas.height = Math.floor(window.innerHeight * dpr);
        canvas.style.width = `${window.innerWidth}px`;
        canvas.style.height = `${window.innerHeight}px`;
        requestGraphRender();
    };
    graphResizeBinding?.abort();
    graphResizeBinding = new AbortController();
    window.addEventListener('resize', resize, { signal: graphResizeBinding.signal });
    resize();

    let canvasPressed = false;
    canvas.onmousedown = (e) => {
        if (e.button !== 0) return;
        canvasPressed = true;
        graphState.lastMousePos = { x: e.clientX, y: e.clientY };

        const pos = getGraphCoords(e.clientX, e.clientY);
        const node = findNodeAt(pos.x, pos.y);
        if (node?.queryRoot) {
            canvasPressed = false;
            document.getElementById('thread-tab-reader')?.click();
            return;
        }

        if (node) {
            graphState.dragNode = node;
            graphState.isDragging = true;

            if (e.ctrlKey || e.metaKey) {
                if (graphState.selectedNodes.has(node)) {
                    graphState.selectedNodes.delete(node);
                } else {
                    graphState.selectedNodes.add(node);
                }
                updateGraphStats();
                requestGraphRender();
            } else {
                if (!graphState.selectedNodes.has(node)) {
                    graphState.selectedNodes.clear();
                    graphState.selectedNodes.add(node);
                }
                selectGraphNode(node);
                requestGraphRender();
            }
        } else {
            graphState.isDragging = false;
            if (!e.ctrlKey && !e.metaKey) {
                if (graphState.selectedNodes.size > 0 || graphState.selectedNode) {
                    graphState.selectedNodes.clear();
                    graphState.selectedNode = null;
                    document.getElementById('node-detail-panel').classList.add('hidden');
                    updateGraphStats();
                    requestGraphRender();
                }
            }
        }
    };

    window.onmousemove = (e) => {
        const dx = e.clientX - graphState.lastMousePos.x;
        const dy = e.clientY - graphState.lastMousePos.y;
        let dirty = false;

        if (canvasPressed && e.buttons === 1 && graphState.isDragging && graphState.dragNode) {
            const worldPos = getGraphCoords(e.clientX, e.clientY);
            if (graphState.nodes[0]?.queryRoot) {
                graphState.dragNode.x += dx / graphState.transform.scale;
                graphState.dragNode.y += dy / graphState.transform.scale;
            } else {
                graphState.dragNode.fx = worldPos.x;
                graphState.dragNode.fy = worldPos.y;
            }
            dirty = true;
        } else if (canvasPressed && e.buttons === 1) {
            graphState.transform.x += dx;
            graphState.transform.y += dy;
            dirty = true;
        }

        const pos = getGraphCoords(e.clientX, e.clientY);
        const nextHover = findNodeAt(pos.x, pos.y);
        if (nextHover !== graphState.hoveredNode) {
            graphState.hoveredNode = nextHover;
            dirty = true;
        }
        canvas.style.cursor = graphState.hoveredNode ? 'pointer' : (e.buttons === 1 ? 'grabbing' : 'grab');
        graphState.lastMousePos = { x: e.clientX, y: e.clientY };

        if (dirty) requestGraphRender();
    };

    window.onmouseup = () => {
        canvasPressed = false;
        if (graphState.dragNode && !graphState.dragNode.isSource) {
            graphState.dragNode.fx = undefined;
            graphState.dragNode.fy = undefined;
        }
        graphState.dragNode = null;
        graphState.isDragging = false;
    };

    canvas.onwheel = (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.9 : 1.1;
        const mouseX = e.clientX;
        const mouseY = e.clientY;

        const beforeX = (mouseX - graphState.transform.x) / graphState.transform.scale;
        const beforeY = (mouseY - graphState.transform.y) / graphState.transform.scale;

        graphState.transform.scale = Math.max(0.12, Math.min(4, graphState.transform.scale * factor));

        const afterX = (mouseX - graphState.transform.x) / graphState.transform.scale;
        const afterY = (mouseY - graphState.transform.y) / graphState.transform.scale;

        graphState.transform.x += (afterX - beforeX) * graphState.transform.scale;
        graphState.transform.y += (afterY - beforeY) * graphState.transform.scale;
        updateGraphZoomLabel();
    };

    function updatePhysics() {
        if (graphState.nodes[0]?.queryRoot) return;
        const strength = 0.5;

        for (let i = 0; i < graphState.nodes.length; i++) {
            for (let j = i + 1; j < graphState.nodes.length; j++) {
                const n1 = graphState.nodes[i];
                const n2 = graphState.nodes[j];
                const dx = n2.x - n1.x;
                const dy = n2.y - n1.y;
                const distSq = dx * dx + dy * dy || 1;
                const force = 14000 / distSq;

                const dist = Math.sqrt(distSq);
                const fx = (dx / dist) * force;
                const fy = (dy / dist) * force;

                n1.vx -= fx; n1.vy -= fy;
                n2.vx += fx; n2.vy += fy;
            }
        }

        graphState.links.forEach(link => {
            const s = link.source;
            const t = link.target;
            const dx = t.x - s.x;
            const dy = t.y - s.y;
            const dist = Math.sqrt(dx * dx + dy * dy) || 1;

            const targetDist = 230 + (1 - link.score) * 380;
            const force = (dist - targetDist) * strength * 0.1;

            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;

            s.vx += fx; s.vy += fy;
            t.vx -= fx; t.vy -= fy;
        });

        graphState.nodes.forEach(node => {
            if (node.fx !== undefined) {
                node.x = node.fx;
                node.y = node.fy;
                node.vx = 0;
                node.vy = 0;
            } else {
                node.vx *= 0.88;
                node.vy *= 0.88;
                node.x += node.vx;
                node.y += node.vy;
            }
        });
    }

    function renderFrame() {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, vw, vh);

        const style = getComputedStyle(document.documentElement);
        const accentColor = style.getPropertyValue('--accent-color').trim() || '#4a90e2';
        const accentColorRGB = style.getPropertyValue('--accent-color-rgb').trim() || '74, 144, 226';
        const textPrimary = style.getPropertyValue('--primary-text').trim() || style.getPropertyValue('--text-primary').trim() || '#f1f5f9';
        const textSecondary = style.getPropertyValue('--secondary-text').trim() || style.getPropertyValue('--text-secondary').trim() || 'rgba(226,232,240,0.68)';
        const isLightTheme = document.body.classList.contains('light-theme');
        const goldColor = isLightTheme ? '#d97706' : '#f5b942';

        const scale = graphState.transform.scale;
        const ox = vw / 2 + graphState.transform.x;
        const oy = vh / 2 + graphState.transform.y;

        // 视口裁剪边界（世界坐标系，加一点安全边距）
        const pad = 160;
        const viewMinX = (-ox - pad) / scale;
        const viewMaxX = (vw - ox + pad) / scale;
        const viewMinY = (-oy - pad) / scale;
        const viewMaxY = (vh - oy + pad) / scale;

        const isThread = Boolean(graphState.nodes[0]?.queryRoot);
        const focusNode = graphState.hoveredNode || graphState.selectedNode;
        const neighborSet = new Set();
        if (isThread && focusNode && !focusNode.queryRoot) {
            neighborSet.add(focusNode);
            for (const l of focusNode._inLinks || []) neighborSet.add(l.source);
            for (const l of focusNode._outLinks || []) neighborSet.add(l.target);
        }

        ctx.save();
        ctx.translate(ox, oy);
        ctx.scale(scale, scale);

        // 0. 绘制时间轴 / 召回层级分组底框
        if (isThread && graphState.groupHeaders?.length) {
            for (const g of graphState.groupHeaders) {
                if (g.x + g.width < viewMinX || g.x > viewMaxX || g.y + g.height < viewMinY || g.y > viewMaxY) {
                    continue;
                }
                drawRoundedRectPath(ctx, g.x, g.y, g.width, g.height, 16);
                ctx.fillStyle = isLightTheme ? 'rgba(15, 23, 42, 0.035)' : 'rgba(255, 255, 255, 0.025)';
                ctx.fill();
                ctx.lineWidth = 1;
                ctx.strokeStyle = isLightTheme ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.07)';
                ctx.stroke();

                // 分组标题
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.font = "700 13px 'Segoe UI', system-ui, sans-serif";
                ctx.fillStyle = accentColor;
                ctx.fillText(g.label, g.x + 18, g.y + 14);

                ctx.textAlign = 'right';
                ctx.font = "600 11px 'Segoe UI', system-ui, sans-serif";
                ctx.fillStyle = textSecondary;
                ctx.fillText(`${g.count} 块`, g.x + g.width - 18, g.y + 15);
            }
        }

        // 1. 绘制连线（脉络模式支持聚焦主干边稀疏化 + 视口裁剪）
        if (isThread) {
            const showAll = graphState.threadEdgeMode === 'all';
            const hasFocus = Boolean(focusNode && !focusNode.queryRoot);

            if (showAll) {
                ctx.save();
                ctx.lineWidth = 1.2;
                ctx.strokeStyle = `rgba(${accentColorRGB}, ${hasFocus ? 0.06 : 0.14})`;
                ctx.beginPath();
                for (const link of graphState.links) {
                    const s = link.source, t = link.target;
                    if (Math.max(s.x, t.x) < viewMinX || Math.min(s.x, t.x) > viewMaxX ||
                        Math.max(s.y, t.y) < viewMinY || Math.min(s.y, t.y) > viewMaxY) continue;
                    const midX = (s.x + t.x) / 2;
                    ctx.moveTo(s.x, s.y);
                    ctx.bezierCurveTo(midX, s.y, midX, t.y, t.x, t.y);
                }
                ctx.stroke();
                ctx.restore();
            } else {
                // 仅绘制主干生成树边（最多 N-1 条，清爽零卡顿）
                ctx.save();
                ctx.lineWidth = 1.4;
                ctx.strokeStyle = `rgba(${accentColorRGB}, ${hasFocus ? 0.08 : 0.24})`;
                ctx.beginPath();
                for (const link of graphState.links) {
                    if (!link.isBackbone) continue;
                    const s = link.source, t = link.target;
                    if (Math.max(s.x, t.x) < viewMinX || Math.min(s.x, t.x) > viewMaxX ||
                        Math.max(s.y, t.y) < viewMinY || Math.min(s.y, t.y) > viewMaxY) continue;
                    const midX = (s.x + t.x) / 2;
                    ctx.moveTo(s.x, s.y);
                    ctx.bezierCurveTo(midX, s.y, midX, t.y, t.x, t.y);
                }
                ctx.stroke();
                ctx.restore();
            }

            // 当悬停或选中某个节点时，高亮其全部入边（琥珀金）与出边（主题蓝）
            if (hasFocus) {
                for (const link of focusNode._inLinks || []) {
                    drawThreadEdge(ctx, link, goldColor, 0.82, 2.1);
                }
                for (const link of focusNode._outLinks || []) {
                    drawThreadEdge(ctx, link, accentColor, 0.85, 2.1);
                }
            }
        } else {
            // 日记联想模式连线
            const time = Date.now() / 1000;
            const progress = (time % 2.4) / 2.4;
            graphState.links.forEach(link => {
                const isHighlighted =
                    graphState.selectedNode === link.source ||
                    graphState.selectedNode === link.target ||
                    graphState.hoveredNode === link.source ||
                    graphState.hoveredNode === link.target;

                const grad = ctx.createLinearGradient(link.source.x, link.source.y, link.target.x, link.target.y);
                const intensity = (isHighlighted ? 0.48 : 0.18) + link.score * 0.52;
                grad.addColorStop(0, `rgba(${accentColorRGB}, ${intensity * 0.5})`);
                grad.addColorStop(1, `rgba(${accentColorRGB}, ${intensity})`);

                ctx.beginPath();
                ctx.moveTo(link.source.x, link.source.y);
                ctx.lineTo(link.target.x, link.target.y);
                ctx.lineWidth = (isHighlighted ? 2 : 1) + link.score * 2.2;
                ctx.strokeStyle = grad;
                ctx.stroke();

                const lx = link.source.x + (link.target.x - link.source.x) * progress;
                const ly = link.source.y + (link.target.y - link.source.y) * progress;
                ctx.beginPath();
                ctx.arc(lx, ly, isHighlighted ? 3 : 2, 0, Math.PI * 2);
                ctx.fillStyle = isLightTheme ? accentColor : '#ffffff';
                ctx.fill();
            });
        }

        // 2. 绘制节点卡片（视口裁剪 + LOD）
        const isLowDetail = scale < 0.38;
        const hasDimming = isThread && neighborSet.size > 0;

        for (const node of graphState.nodes) {
            const width = node.isSource ? 236 : 216;
            const height = node.isSource ? 116 : 106;
            const x = node.x - width / 2;
            const y = node.y - height / 2;

            // 视口裁剪
            if (x + width < viewMinX || x > viewMaxX || y + height < viewMinY || y > viewMaxY) {
                continue;
            }

            const isHovered = graphState.hoveredNode === node;
            const isSelected = graphState.selectedNode === node || graphState.selectedNodes.has(node);
            const isDimmed = hasDimming && !neighborSet.has(node) && !isSelected;

            ctx.save();
            if (isDimmed) ctx.globalAlpha = 0.25;

            const radius = 12;

            // 外晕光仅在交互/源节点上绘制
            if ((isHovered || isSelected || node.isSource) && !isLowDetail) {
                drawRoundedRectPath(ctx, x - 4, y - 4, width + 8, height + 8, radius + 4);
                ctx.fillStyle = node.isSource
                    ? (isLightTheme ? 'rgba(217, 119, 6, 0.14)' : 'rgba(245, 185, 66, 0.15)')
                    : `rgba(${accentColorRGB}, ${isSelected ? 0.24 : 0.15})`;
                ctx.fill();
            }

            // 卡片底色
            drawRoundedRectPath(ctx, x, y, width, height, radius);
            if (isLightTheme) {
                ctx.fillStyle = isSelected ? '#ffffff' : 'rgba(255, 255, 255, 0.94)';
            } else {
                ctx.fillStyle = isSelected ? 'rgba(32, 40, 52, 0.98)' : 'rgba(20, 24, 31, 0.92)';
            }
            if ((isHovered || isSelected) && !isLowDetail) {
                ctx.shadowBlur = 16;
                ctx.shadowColor = isLightTheme ? 'rgba(15, 23, 42, 0.14)' : 'rgba(0, 0, 0, 0.5)';
            }
            ctx.fill();
            ctx.shadowBlur = 0;

            // 边框
            ctx.lineWidth = isSelected || node.isSource ? 2 : 1;
            ctx.strokeStyle = node.isSource
                ? goldColor
                : isSelected
                    ? accentColor
                    : (isLightTheme ? 'rgba(15, 23, 42, 0.13)' : 'rgba(255, 255, 255, 0.12)');
            ctx.stroke();

            // 左侧强调色条
            ctx.fillStyle = node.isSource ? goldColor : (isSelected ? accentColor : `rgba(${accentColorRGB}, 0.65)`);
            ctx.fillRect(x + 1, y + 8, 3.5, height - 16);

            const cached = ensureNodeTextCache(ctx, node, width);

            if (isLowDetail) {
                // LOD 简化模式：缩放很小时只画大标题和日期，清晰且极速
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.fillStyle = node.isSource ? goldColor : textPrimary;
                ctx.font = "700 15px 'Segoe UI', system-ui, sans-serif";
                ctx.fillText(cached.title, x + 13, y + 18);

                ctx.fillStyle = accentColor;
                ctx.font = "600 12px 'Segoe UI', system-ui, sans-serif";
                ctx.fillText(cached.badge || cached.topLeft, x + 13, y + 48);
            } else {
                // 完整卡片模式（全部使用预缓存文本，零 measureText 开销）
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.font = "600 9.5px 'Segoe UI', system-ui, sans-serif";
                ctx.fillStyle = node.isSource ? goldColor : accentColor;
                ctx.fillText(cached.topLeft, x + 13, y + 10);

                if (cached.badge) {
                    ctx.textAlign = 'right';
                    ctx.fillStyle = textSecondary;
                    ctx.fillText(cached.badge, x + width - 12, y + 10);
                }

                ctx.textAlign = 'left';
                ctx.fillStyle = textPrimary;
                ctx.font = `700 ${node.isSource ? '12.5px' : '11.5px'} 'Segoe UI', system-ui, sans-serif`;
                ctx.fillText(cached.title, x + 13, y + 27);

                ctx.fillStyle = textSecondary;
                ctx.font = "400 9.5px 'Segoe UI', system-ui, sans-serif";
                let lineY = y + 48;
                for (const line of cached.lines) {
                    ctx.fillText(line, x + 13, lineY);
                    lineY += 14.5;
                }

                if (node.isSource) {
                    ctx.fillStyle = isLightTheme ? 'rgba(180, 83, 9, 0.78)' : 'rgba(245, 185, 66, 0.78)';
                    ctx.font = "500 8.5px 'Segoe UI', system-ui, sans-serif";
                    ctx.fillText(
                        node.queryRoot ? '点击进入全景阅读 · 悬停节点高亮关联边' : '拖拽固定 · 点击查看全文与联想操作',
                        x + 13,
                        y + height - 16
                    );
                }
            }

            // 多选勾选角标
            if (graphState.selectedNodes.has(node) && graphState.selectedNodes.size > 1) {
                const bx = x + width - 12;
                const by = y + height - 12;
                ctx.beginPath();
                ctx.arc(bx, by, 7, 0, Math.PI * 2);
                ctx.fillStyle = accentColor;
                ctx.fill();
                ctx.fillStyle = '#ffffff';
                ctx.font = "700 9px 'Segoe UI', sans-serif";
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText('✓', bx, by + 0.5);
            }

            ctx.restore();
        }

        ctx.restore();
    }

    graphRenderFn = renderFrame;

    if (graphState.nodes[0]?.queryRoot) {
        // 脉络静态图谱：仅按需渲染，零空转 CPU 占用！
        requestGraphRender();
    } else {
        // 日记联想力导向图谱：持续运行物理动画
        const loop = () => {
            if (!graphRenderFn) return;
            updatePhysics();
            renderFrame();
            graphState.animationId = requestAnimationFrame(loop);
        };
        loop();
    }
}

function drawThreadEdge(ctx, { source, target }, color, alpha = 0.75, lineWidth = 2) {
    const sameCol = Math.abs(target.x - source.x) < 230;
    const side = sameCol || target.x >= source.x ? 1 : -1;
    const sx = source.x + side * (source.isSource ? 118 : 108);
    const tx = target.x + (sameCol ? side : -side) * 108;
    const bend = sameCol ? sx + 54 * side : (sx + tx) / 2;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.moveTo(sx, source.y);
    ctx.bezierCurveTo(bend, source.y, bend, target.y, tx, target.y);
    ctx.stroke();

    const arrowDir = sameCol ? side : -side;
    const arrow = tx + arrowDir * 8;
    ctx.beginPath();
    ctx.moveTo(arrow, target.y - 4.5);
    ctx.lineTo(tx, target.y);
    ctx.lineTo(arrow, target.y + 4.5);
    ctx.stroke();
    ctx.restore();
}

function getGraphCoords(clientX, clientY) {
    return {
        x: (clientX - (window.innerWidth / 2 + graphState.transform.x)) / graphState.transform.scale,
        y: (clientY - (window.innerHeight / 2 + graphState.transform.y)) / graphState.transform.scale
    };
}

function findNodeAt(x, y) {
    for (let i = graphState.nodes.length - 1; i >= 0; i--) {
        const node = graphState.nodes[i];
        const width = node.isSource ? 236 : 216;
        const height = node.isSource ? 116 : 106;
        if (
            x >= node.x - width / 2 &&
            x <= node.x + width / 2 &&
            y >= node.y - height / 2 &&
            y <= node.y + height / 2
        ) {
            return node;
        }
    }
    return undefined;
}

function updateGraphStats() {
    const nodeCount = graphState.nodes.length;
    const linkCount = graphState.links.length;
    const selectedCount = graphState.selectedNodes.size;

    const thread = graphState.nodes[0]?.queryRoot;
    let statText = thread
        ? `${graphState.nodes.filter(n => n.queryHit).length} 块 / ${graphState.links.filter(l => l.thread).length} 条召回边`
        : `${nodeCount} 节点 / ${linkCount} 连线`;
    if (selectedCount > 0) {
        statText += ` · 已选 ${selectedCount}`;
    }
    document.getElementById('node-count-stat').textContent = statText;

    const addBtn = document.getElementById('node-add-workbench-btn');
    if (addBtn) {
        addBtn.textContent = selectedCount > 1 ? `加入工作台 (${selectedCount})` : '加入工作台';
        addBtn.onclick = async () => {
            if (window.DiaryWorkbench) {
                const nodesToAdd = (graphState.selectedNodes.size ? [...graphState.selectedNodes] : [graphState.selectedNode]).filter(Boolean);
                if (!nodesToAdd.length) return;
                await window.DiaryWorkbench.addMemos(nodesToAdd);
                window.DiaryWorkbench.overlay.style.display = 'flex';
            }
        };
    }
}

async function selectGraphNode(node) {
    const changed = graphState.selectedNode !== node;
    graphState.selectedNode = node;
    updateGraphStats();

    document.getElementById('detail-title').textContent = node.name;
    document.getElementById('detail-path').textContent = node.path || '';
    document.getElementById('detail-score-label').textContent = node.queryHit ? '来源' : '关联度';
    document.getElementById('detail-score').textContent = node.queryHit
        ? `查询命中${node.recordedAt ? ` · ${node.recordedAt}` : ''}`
        : node.isSource
            ? '1.000 (核心源)'
            : node.score.toFixed(3);

    const locateBtn = document.getElementById('node-locate-reader-btn');
    if (locateBtn) {
        locateBtn.hidden = !node.queryHit;
        locateBtn.onclick = () => {
            if (typeof window.locateThreadChunkInReader === 'function') {
                window.locateThreadChunkInReader(node.id);
            }
        };
    }

    const tagList = document.getElementById('detail-tags');
    tagList.innerHTML = '';
    if (node.tags && node.tags.length > 0) {
        const maxVisibleTags = 15;
        const showAll = node.tags.length <= maxVisibleTags;

        node.tags.forEach((t, index) => {
            const span = document.createElement('span');
            span.className = 'tag-item';
            span.textContent = t;
            if (!showAll && index >= maxVisibleTags) {
                span.style.display = 'none';
                span.classList.add('hidden-tag');
            }
            tagList.appendChild(span);
        });

        if (!showAll) {
            const moreBtn = document.createElement('span');
            moreBtn.className = 'tag-item more-tags-btn';
            moreBtn.style.cursor = 'pointer';
            moreBtn.style.background = 'var(--accent-color)';
            moreBtn.style.color = '#fff';
            moreBtn.textContent = `+ 展开更多 (${node.tags.length - maxVisibleTags})`;
            moreBtn.onclick = () => {
                tagList.querySelectorAll('.hidden-tag').forEach(el => { el.style.display = 'inline-block'; });
                moreBtn.style.display = 'none';
            };
            tagList.appendChild(moreBtn);
        }
    } else {
        tagList.innerHTML = `<span class="small-text">${node.isSource ? '核心源节点' : '无标签匹配'}</span>`;
    }

    const chunkList = document.getElementById('detail-chunks');
    chunkList.innerHTML = '<div class="small-text">加载中...</div>';

    const detailPanel = document.getElementById('node-detail-panel');
    detailPanel.classList.remove('hidden');
    if (changed) detailPanel.querySelector('.panel-content').scrollTop = 0;

    try {
        if (node.isSource || !node.chunks || node.chunks.length === 0 || (node.chunks.length === 1 && node.chunks[0].endsWith('...'))) {
            const folder = node.folder || '';
            const data = await apiFetch(`/note/${encodeURIComponent(folder)}/${encodeURIComponent(node.name)}`);
            node.chunks = [data.content];
            delete node._textCache;
            requestGraphRender();
        }

        if (graphState.selectedNode !== node) return;
        chunkList.innerHTML = '';
        if (node.chunks && node.chunks.length > 0) {
            node.chunks.forEach(c => {
                const div = document.createElement('div');
                div.className = 'chunk-item';
                div.textContent = c;
                chunkList.appendChild(div);
            });
        } else {
            chunkList.innerHTML = '<span class="small-text">无关联文本片段</span>';
        }
    } catch (e) {
        if (graphState.selectedNode !== node) return;
        console.error('加载节点详情失败:', e);
        const error = document.createElement('span');
        error.className = 'small-text';
        error.style.color = 'var(--danger-color)';
        error.textContent = `加载失败: ${e.message}`;
        chunkList.replaceChildren(error);
    }
}

function closeNeuralGraph() {
    document.getElementById('neural-loading-overlay').style.display = 'none';
    graphResizeBinding?.abort();
    graphResizeBinding = null;
    graphGeneration++;
    graphRenderFn = null;
    graphNeedsRender = false;
    document.getElementById('node-detail-panel').classList.add('hidden');
    const viewTabs = document.getElementById('thread-view-tabs');
    if (viewTabs) viewTabs.hidden = true;
    const toolsWrap = document.getElementById('graph-thread-tools');
    if (toolsWrap) toolsWrap.hidden = true;
    const drawerBtn = document.getElementById('network-thread-drawer-btn');
    if (drawerBtn) drawerBtn.hidden = true;
    graphState.selectedNode = null;
    document.getElementById('neural-graph-overlay').style.display = 'none';
    if (graphState.animationId) cancelAnimationFrame(graphState.animationId);
    graphState.animationId = null;
    document.dispatchEvent(new Event('memo:graph-closed'));
}
