// VCPHumanToolBox/renderer_modules/workflow-lens.js
// 纯 SVG + CSS 盒模型自动分层 DAG 拓扑观测镜（< 11KB，零第三方图形库依赖）
// 直接消费后端 compileTopology 产出的 layers: string[][] 与 dependencies 边表，渲染三次贝塞尔流光有向图。

import { formatDurationLabel } from '../../modules/renderer/toolPayloadViewerCore.js';

export const LENS_GEOMETRY = Object.freeze({
    CARD_WIDTH: 224,
    CARD_HEIGHT: 94,
    COL_GAP: 78,
    ROW_GAP: 26,
    PAD_X: 28,
    PAD_Y: 28
});

const OP_BADGE_META = {
    tool: { icon: '🔧', label: 'Tool' },
    transform: { icon: '⚗️', label: 'Transform' },
    map: { icon: '🔁', label: 'Map' },
    switch: { icon: '🔀', label: 'Switch' },
    llm: { icon: '🧠', label: 'LLM' }
};

export const STATUS_LABELS = {
    idle: '待命',
    standby: '候命备用',
    queued: '排队中',
    running: '运行中',
    retrying: '重试中',
    cached: '命中断点',
    rescued: '已降级救场',
    succeeded: '已完成',
    pruned: '已剪枝',
    cancelled: '已取消',
    disconnected: '连接中断',
    incomplete: '流未完整结束',
    failed: '失败'
};

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 生成平滑的水平流向三次贝塞尔曲线 SVG Path d 字符串
 */
export function buildCubicBezierPath(x1, y1, x2, y2) {
    const dx = Math.max(38, Math.round(Math.abs(x2 - x1) * 0.48));
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

/**
 * 若未附带后端预编译拓扑，做纯只读保底扫描提取层与边（不执行任何调度）
 */
function deriveFallbackTopology(stepsMap) {
    const stepIds = Object.keys(stepsMap);
    const stepSet = new Set(stepIds);
    const deps = {};
    const refRe = /\$steps\.([A-Za-z_][A-Za-z0-9_-]*)/g;

    for (const sId of stepIds) {
        const serialized = JSON.stringify(stepsMap[sId] || {});
        const found = new Set();
        let m;
        refRe.lastIndex = 0;
        while ((m = refRe.exec(serialized)) !== null) {
            if (m[1] !== sId && stepSet.has(m[1])) found.add(m[1]);
        }
        deps[sId] = [...found];
    }

    const remaining = new Set(stepIds);
    const layers = [];
    while (remaining.size > 0) {
        const currentLayer = [];
        for (const sId of remaining) {
            if ((deps[sId] || []).every(d => !remaining.has(d))) {
                currentLayer.push(sId);
            }
        }
        if (currentLayer.length === 0) {
            layers.push([...remaining]);
            break;
        }
        for (const sId of currentLayer) remaining.delete(sId);
        layers.push(currentLayer);
    }
    return { layers, dependencies: deps, fallbackOnlySteps: [] };
}

/**
 * 纯几何函数：根据 workflow 定义与后端分层拓扑计算所有节点盒模型坐标与贝塞尔有向边
 */
export function computeWorkflowDagLayout(definition = {}, compiled = null) {
    const rawSteps = isPlainObject(definition?.steps) ? definition.steps : {};
    const stepIds = Object.keys(rawSteps);
    if (stepIds.length === 0) {
        return { width: 360, height: 180, nodes: [], edges: [] };
    }

    const topo = (compiled && Array.isArray(compiled.layers) && compiled.layers.length > 0)
        ? compiled
        : deriveFallbackTopology(rawSteps);

    const layers = topo.layers.filter(layer => Array.isArray(layer) && layer.length > 0);
    const fallbackOnly = Array.isArray(topo.fallbackOnlySteps)
        ? topo.fallbackOnlySteps.filter(id => Object.hasOwn(rawSteps, id))
        : [];

    // 若存在未出现在主 layers 中的降级备用节点，追加到最末辅助列以便可视化检视
    const placedSet = new Set(layers.flat());
    const unplaced = stepIds.filter(id => !placedSet.has(id));
    const effectiveLayers = unplaced.length > 0 ? [...layers, unplaced] : layers;
    const fallbackSet = new Set(fallbackOnly.concat(unplaced));

    const { CARD_WIDTH, CARD_HEIGHT, COL_GAP, ROW_GAP, PAD_X, PAD_Y } = LENS_GEOMETRY;
    const maxRows = Math.max(1, ...effectiveLayers.map(col => col.length));
    const innerHeight = maxRows * CARD_HEIGHT + (maxRows - 1) * ROW_GAP;
    const totalHeight = Math.max(220, innerHeight + PAD_Y * 2);
    const totalWidth = Math.max(
        420,
        effectiveLayers.length * CARD_WIDTH + Math.max(0, effectiveLayers.length - 1) * COL_GAP + PAD_X * 2
    );

    const nodeMap = new Map();
    const nodes = [];

    effectiveLayers.forEach((colIds, colIdx) => {
        const colHeight = colIds.length * CARD_HEIGHT + Math.max(0, colIds.length - 1) * ROW_GAP;
        const startY = Math.round((totalHeight - colHeight) / 2);
        const x = PAD_X + colIdx * (CARD_WIDTH + COL_GAP);

        colIds.forEach((stepId, rowIdx) => {
            const spec = rawSteps[stepId] || { op: 'tool' };
            const y = startY + rowIdx * (CARD_HEIGHT + ROW_GAP);
            const node = {
                stepId,
                stepSpec: spec,
                col: colIdx,
                row: rowIdx,
                x,
                y,
                width: CARD_WIDTH,
                height: CARD_HEIGHT,
                isFallback: fallbackSet.has(stepId)
            };
            nodeMap.set(stepId, node);
            nodes.push(node);
        });
    });

    const edges = [];
    const depsMap = isPlainObject(topo.dependencies) ? topo.dependencies : {};

    for (const targetNode of nodes) {
        const upstreamIds = Array.isArray(depsMap[targetNode.stepId]) ? depsMap[targetNode.stepId] : [];
        for (const sourceId of upstreamIds) {
            const srcNode = nodeMap.get(sourceId);
            if (!srcNode) continue;
            const x1 = srcNode.x + srcNode.width;
            const y1 = Math.round(srcNode.y + srcNode.height / 2);
            const x2 = targetNode.x;
            const y2 = Math.round(targetNode.y + targetNode.height / 2);
            edges.push({
                id: `${sourceId}->${targetNode.stepId}`,
                from: sourceId,
                to: targetNode.stepId,
                kind: 'data',
                path: buildCubicBezierPath(x1, y1, x2, y2)
            });
        }

        const fbId = targetNode.stepSpec?.fallbackStepId;
        if (typeof fbId === 'string' && nodeMap.has(fbId)) {
            const fbNode = nodeMap.get(fbId);
            const x1 = targetNode.x + targetNode.width;
            const y1 = Math.round(targetNode.y + targetNode.height * 0.72);
            const x2 = fbNode.x;
            const y2 = Math.round(fbNode.y + fbNode.height / 2);
            edges.push({
                id: `${targetNode.stepId}~>${fbId}`,
                from: targetNode.stepId,
                to: fbId,
                kind: 'fallback',
                path: buildCubicBezierPath(x1, y1, x2, y2)
            });
        }
    }

    return {
        width: totalWidth,
        height: totalHeight,
        nodes,
        edges
    };
}

function summarizeStepSubtitle(stepSpec = {}) {
    if (stepSpec.op === 'tool') {
        return stepSpec.command ? `${stepSpec.tool}#${stepSpec.command}` : (stepSpec.tool || 'tool');
    }
    if (stepSpec.op === 'transform') return `transform · ${stepSpec.transformOp || 'map'}`;
    if (stepSpec.op === 'map') return `map · concurrency=${stepSpec.concurrency || 4}`;
    if (stepSpec.op === 'switch') return 'switch · 条件分支路由';
    if (stepSpec.op === 'llm') return `llm · ${stepSpec.model || 'default'}`;
    return stepSpec.op || 'step';
}

/**
 * 挂载可交互纯 SVG DAG 拓扑镜实例
 */
export function createWorkflowLens(container, { onSelectStep = null, onOpenRecord = null } = {}) {
    const doc = container.ownerDocument;
    const SVG_NS = 'http://www.w3.org/2000/svg';
    container.replaceChildren();

    const viewport = doc.createElement('div');
    viewport.className = 'ht-lens-viewport';

    const stage = doc.createElement('div');
    stage.className = 'ht-lens-stage';

    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'ht-lens-svg');

    const nodesLayer = doc.createElement('div');
    nodesLayer.className = 'ht-lens-nodes';

    stage.append(svg, nodesLayer);
    viewport.appendChild(stage);
    container.appendChild(viewport);

    let nodeDomMap = new Map();
    let edgeDomList = [];
    let currentSelectedId = null;

    function buildArrowDefs() {
        const defs = doc.createElementNS(SVG_NS, 'defs');
        const markers = [
            ['ht-arrow-idle', 'rgba(148, 163, 184, 0.55)'],
            ['ht-arrow-run', '#3b82f6'],
            ['ht-arrow-done', '#10b981'],
            ['ht-arrow-cached', '#f59e0b']
        ];
        for (const [id, color] of markers) {
            const marker = doc.createElementNS(SVG_NS, 'marker');
            marker.setAttribute('id', id);
            marker.setAttribute('viewBox', '0 0 10 10');
            marker.setAttribute('refX', '8');
            marker.setAttribute('refY', '5');
            marker.setAttribute('markerWidth', '6');
            marker.setAttribute('markerHeight', '6');
            marker.setAttribute('orient', 'auto-start-reverse');
            const arrowPath = doc.createElementNS(SVG_NS, 'path');
            arrowPath.setAttribute('d', 'M 0 1.5 L 9 5 L 0 8.5 z');
            arrowPath.setAttribute('fill', color);
            marker.appendChild(arrowPath);
            defs.appendChild(marker);
        }
        return defs;
    }

    function renderGraph(definition, compiled = null) {
        nodeDomMap = new Map();
        edgeDomList = [];
        svg.replaceChildren(buildArrowDefs());
        nodesLayer.replaceChildren();

        const layout = computeWorkflowDagLayout(definition, compiled);
        stage.style.width = `${layout.width}px`;
        stage.style.height = `${layout.height}px`;
        svg.setAttribute('width', String(layout.width));
        svg.setAttribute('height', String(layout.height));
        svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);

        for (const edge of layout.edges) {
            const pathEl = doc.createElementNS(SVG_NS, 'path');
            pathEl.setAttribute('d', edge.path);
            pathEl.setAttribute('class', `ht-dag-edge ${edge.kind === 'fallback' ? 'ht-edge-fallback' : ''}`);
            pathEl.setAttribute('marker-end', 'url(#ht-arrow-idle)');
            svg.appendChild(pathEl);
            edgeDomList.push({ edge, pathEl });
        }

        for (const node of layout.nodes) {
            const card = doc.createElement('div');
            card.className = `ht-dag-node ht-node-idle ${node.isFallback ? 'ht-node-fallback' : ''}`;
            card.style.left = `${node.x}px`;
            card.style.top = `${node.y}px`;
            card.style.width = `${node.width}px`;
            card.style.height = `${node.height}px`;
            card.dataset.stepId = node.stepId;

            const topRow = doc.createElement('div');
            topRow.className = 'ht-dag-node-top';

            const opMeta = OP_BADGE_META[node.stepSpec.op] || { icon: '⚙️', label: node.stepSpec.op };
            const opBadge = doc.createElement('span');
            opBadge.className = 'ht-dag-op-badge';
            opBadge.textContent = `${opMeta.icon} ${opMeta.label}`;

            const statusSpan = doc.createElement('span');
            statusSpan.className = 'ht-dag-status-text';
            statusSpan.textContent = node.isFallback ? '降级备用' : STATUS_LABELS.idle;

            const pinFlag = doc.createElement('span');
            pinFlag.className = 'ht-dag-pin-flag ht-hidden';
            pinFlag.textContent = '📌';
            pinFlag.title = '已钉住历史 tcr-* 断点';

            const rightBadges = doc.createElement('div');
            rightBadges.className = 'ht-dag-top-right';
            rightBadges.append(pinFlag, statusSpan);
            topRow.append(opBadge, rightBadges);

            const title = doc.createElement('div');
            title.className = 'ht-dag-node-title';
            const displayTitle = node.stepSpec.label || node.stepSpec.name || node.stepId;
            title.textContent = displayTitle;
            title.title = `${node.stepId}: ${displayTitle}`;

            const subtitle = doc.createElement('div');
            subtitle.className = 'ht-dag-node-sub';
            subtitle.textContent = summarizeStepSubtitle(node.stepSpec);

            const bottomRow = doc.createElement('div');
            bottomRow.className = 'ht-dag-node-bottom';

            const durSpan = doc.createElement('span');
            durSpan.className = 'ht-dag-dur';
            durSpan.textContent = '';

            const tcrBtn = doc.createElement('button');
            tcrBtn.type = 'button';
            tcrBtn.className = 'ht-dag-tcr-btn ht-hidden';
            tcrBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const tcrId = tcrBtn.dataset.tcrId;
                if (tcrId && typeof onOpenRecord === 'function') {
                    onOpenRecord(tcrId);
                }
            });

            bottomRow.append(durSpan, tcrBtn);
            card.append(topRow, title, subtitle, bottomRow);

            card.addEventListener('click', () => {
                currentSelectedId = node.stepId;
                for (const [id, entry] of nodeDomMap.entries()) {
                    entry.card.classList.toggle('selected', id === currentSelectedId);
                }
                if (typeof onSelectStep === 'function') {
                    onSelectStep(node.stepId, node.stepSpec);
                }
            });

            nodesLayer.appendChild(card);
            nodeDomMap.set(node.stepId, {
                node,
                card,
                statusSpan,
                pinFlag,
                durSpan,
                tcrBtn
            });
        }
    }

    function updateStates({ stepStates = {}, pinnedSteps = {}, selectedStepId = undefined } = {}) {
        if (selectedStepId !== undefined) {
            currentSelectedId = selectedStepId;
        }

        for (const [stepId, entry] of nodeDomMap.entries()) {
            const st = stepStates[stepId] || {};
            const status = st.status || 'idle';
            const isPinned = Boolean(pinnedSteps && pinnedSteps[stepId]);

            entry.card.className = [
                'ht-dag-node',
                `ht-node-${status}`,
                entry.node.isFallback ? 'ht-node-fallback' : '',
                stepId === currentSelectedId ? 'selected' : ''
            ].filter(Boolean).join(' ');

            entry.pinFlag.classList.toggle('ht-hidden', !isPinned);
            const effectiveStatus = (status === 'idle' && entry.node.isFallback) ? 'standby' : status;
            entry.statusSpan.textContent = STATUS_LABELS[effectiveStatus] || effectiveStatus;
            entry.durSpan.textContent = status === 'cached'
                ? '0ms (Pin)'
                : (formatDurationLabel(st.durationMs) || '');

            if (st.tcrId) {
                entry.tcrBtn.dataset.tcrId = st.tcrId;
                entry.tcrBtn.textContent = st.tcrId.slice(0, 12);
                entry.tcrBtn.title = `点击查阅 ${st.tcrId}`;
                entry.tcrBtn.classList.remove('ht-hidden');
            } else {
                entry.tcrBtn.classList.add('ht-hidden');
            }
        }

        for (const { edge, pathEl } of edgeDomList) {
            const targetStatus = stepStates[edge.to]?.status || 'idle';
            const classes = ['ht-dag-edge'];
            if (edge.kind === 'fallback') classes.push('ht-edge-fallback');
            let marker = 'url(#ht-arrow-idle)';

            if (targetStatus === 'running' || targetStatus === 'retrying') {
                classes.push('ht-edge-running');
                marker = 'url(#ht-arrow-run)';
            } else if (targetStatus === 'succeeded' || targetStatus === 'rescued') {
                classes.push('ht-edge-done');
                marker = 'url(#ht-arrow-done)';
            } else if (targetStatus === 'cached') {
                classes.push('ht-edge-cached');
                marker = 'url(#ht-arrow-cached)';
            } else if (targetStatus === 'pruned') {
                classes.push('ht-edge-pruned');
            }

            pathEl.setAttribute('class', classes.join(' '));
            pathEl.setAttribute('marker-end', marker);
        }
    }

    return {
        renderGraph,
        updateStates
    };
}
