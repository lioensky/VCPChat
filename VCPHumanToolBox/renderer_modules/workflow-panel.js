// VCPHumanToolBox/renderer_modules/workflow-panel.js
// 无头工作流双态工作区（App View 微应用甲板 + Lens View 纯 SVG 拓扑透视、节点微调与 Pin-Data 断点重放舱）
// 严格遵循 View Projection 原则：渲染进程零拓扑调度计算，仅经 SSE 流与 wfr-* 快照做确定性视图投影。

import { buildSchemaForm } from './schema-form-builder.js';
import { createToolboxResultSurface, openRecordInspectorModal, createPinToDesktopAction } from './result-surface.js';
import { createWorkflowLens, STATUS_LABELS } from './workflow-lens.js';
import { showNotification } from './ui/canvas-handler.js';
import { formatDurationLabel } from '../../modules/renderer/toolPayloadViewerCore.js';

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

const STARTER_WORKFLOW_TEMPLATE = {
    id: 'quick_calc_note',
    name: '示例：表达式演算与格式化',
    version: '1.0.0',
    description: '演示 $inputs 与 $steps 单源拓扑推导的双步工作流',
    inputsSchema: {
        type: 'object',
        required: ['expression'],
        properties: {
            expression: {
                type: 'string',
                default: '(1024 / 16) + 36',
                description: '要计算的数学表达式'
            }
        }
    },
    steps: {
        calc_step: {
            name: '科学计算器求值',
            op: 'tool',
            tool: 'SciCalculator',
            args: {
                expression: '$inputs.expression'
            }
        },
        format_report: {
            name: '汇编 Markdown 报告',
            op: 'transform',
            transformOp: 'template',
            input: '$steps.calc_step.text',
            template: '### 演算结果\n\n- **输入表达式**：`{{$inputs.expression}}`\n- **输出值**：{{$steps.calc_step.text}}'
        }
    },
    outputs: {
        text: '$steps.format_report.text'
    }
};

function detectFallbackOnlyStepSet(definition = {}, compiled = null) {
    if (Array.isArray(compiled?.fallbackOnlySteps)) {
        return new Set(compiled.fallbackOnlySteps);
    }
    const stepsMap = isPlainObject(definition?.steps) ? definition.steps : {};
    const fallbackTargets = new Set();
    const referencedTargets = new Set();
    for (const spec of Object.values(stepsMap)) {
        if (!isPlainObject(spec)) continue;
        if (typeof spec.fallbackStepId === 'string' && spec.fallbackStepId.trim()) {
            fallbackTargets.add(spec.fallbackStepId.trim());
        }
        const serialized = JSON.stringify(spec);
        for (const m of serialized.matchAll(/\$steps\.([A-Za-z_][A-Za-z0-9_-]*)/g)) {
            referencedTargets.add(m[1]);
        }
    }
    for (const ref of referencedTargets) fallbackTargets.delete(ref);
    return fallbackTargets;
}

function createEmptyStepViewState(stepId, isFallback = false) {
    return {
        stepId,
        status: isFallback ? 'standby' : 'idle',
        durationMs: null,
        tcrId: null,
        rescuedBy: null,
        effectiveTcrId: null,
        rescueChain: null,
        originalError: null,
        fallbackFor: null,
        mapStats: null,
        preview: '',
        media: [],
        error: null
    };
}

/**
 * 纯函数：统一 SSE 增量帧与历史磁盘快照的节点投影转换（显式区分 null 清除与字段未传）
 */
export function normalizeStepView(prevRaw, patch) {
    const base = isPlainObject(prevRaw) ? prevRaw : createEmptyStepViewState(patch?.stepId || '');
    if (!isPlainObject(patch)) return base;
    return {
        ...base,
        stepId: patch.stepId || base.stepId,
        status: patch.status || base.status,
        durationMs: Object.hasOwn(patch, 'durationMs') ? (patch.durationMs ?? null) : base.durationMs,
        tcrId: Object.hasOwn(patch, 'tcrId') ? (patch.tcrId ?? null) : base.tcrId,
        rescuedBy: Object.hasOwn(patch, 'rescuedBy') ? (patch.rescuedBy ?? null) : base.rescuedBy,
        effectiveTcrId: Object.hasOwn(patch, 'effectiveTcrId') ? (patch.effectiveTcrId ?? null) : base.effectiveTcrId,
        rescueChain: Object.hasOwn(patch, 'rescueChain')
            ? (Array.isArray(patch.rescueChain) ? [...patch.rescueChain] : null)
            : base.rescueChain,
        originalError: Object.hasOwn(patch, 'originalError') ? (patch.originalError ?? null) : base.originalError,
        fallbackFor: Object.hasOwn(patch, 'fallbackFor') ? (patch.fallbackFor ?? null) : base.fallbackFor,
        mapStats: Object.hasOwn(patch, 'mapStats')
            ? (isPlainObject(patch.mapStats) ? patch.mapStats : null)
            : base.mapStats,
        preview: Object.hasOwn(patch, 'preview') ? (patch.preview ?? '') : base.preview,
        media: Array.isArray(patch.media) ? patch.media : (base.media || []),
        error: Object.hasOwn(patch, 'error') ? (patch.error ?? null) : base.error
    };
}

/**
 * 纯函数：创建初始只读运行投影视图状态
 */
export function createEmptyRunViewState(definition = {}, compiled = null) {
    const steps = {};
    const fallbackSet = detectFallbackOnlyStepSet(definition, compiled);
    if (isPlainObject(definition?.steps)) {
        for (const stepId of Object.keys(definition.steps)) {
            steps[stepId] = createEmptyStepViewState(stepId, fallbackSet.has(stepId));
        }
    }
    return {
        runId: null,
        workflowId: definition?.id || null,
        status: 'idle',
        durationMs: null,
        persisted: null,
        persistError: null,
        layers: [],
        fallbackOnlySteps: [...fallbackSet],
        steps,
        outputs: null,
        error: null
    };
}

/**
 * 纯函数：将单帧 SSE 数据包合并进运行投影状态
 */
export function applyWorkflowSsePacket(viewState, packet) {
    if (!packet || typeof packet !== 'object') return viewState;
    const next = {
        ...viewState,
        steps: { ...viewState.steps }
    };

    if (packet.runId) next.runId = packet.runId;
    if (packet.workflowId) next.workflowId = packet.workflowId;

    if (packet.event === 'run.started') {
        next.status = 'running';
        next.error = null;
        next.persisted = null;
        next.persistError = null;
        if (Array.isArray(packet.layers)) next.layers = packet.layers;
        const fallbackSet = new Set(
            Array.isArray(packet.fallbackOnlySteps)
                ? packet.fallbackOnlySteps
                : (Array.isArray(next.fallbackOnlySteps) ? next.fallbackOnlySteps : [])
        );
        if (fallbackSet.size > 0) next.fallbackOnlySteps = [...fallbackSet];
        for (const stepId of Object.keys(next.steps)) {
            const keepStandby = fallbackSet.has(stepId) || next.steps[stepId]?.status === 'standby';
            next.steps[stepId] = {
                ...createEmptyStepViewState(stepId, keepStandby),
                status: keepStandby ? 'standby' : 'queued'
            };
        }
    } else if (packet.event === 'step.state' && packet.stepId) {
        const prev = next.steps[packet.stepId] || createEmptyStepViewState(packet.stepId);
        next.steps[packet.stepId] = normalizeStepView(prev, packet);
    } else if (packet.event === 'run.finished') {
        const rawStatus = typeof packet.status === 'string' && packet.status.trim()
            ? packet.status.trim()
            : (packet.ok === true ? 'succeeded' : 'failed');
        const isCoherentSuccess = packet.ok === true && rawStatus === 'succeeded';
        next.status = isCoherentSuccess ? 'succeeded' : (rawStatus === 'succeeded' ? 'failed' : rawStatus);
        next.durationMs = packet.durationMs ?? next.durationMs;
        if (Object.hasOwn(packet, 'persisted')) next.persisted = packet.persisted;
        if (packet.persistError) next.persistError = packet.persistError;
        if (packet.outputs !== undefined) next.outputs = packet.outputs;
        if (Object.hasOwn(packet, 'error')) {
            next.error = packet.error ?? null;
        } else if (!isCoherentSuccess && !next.error) {
            next.error = Array.isArray(packet.errors) && packet.errors.length
                ? packet.errors.join('; ')
                : (next.status === 'cancelled' ? 'Workflow cancelled' : 'Workflow execution failed');
        }
        // Defensive terminal convergence: ensure no step remains visually stuck in running/retrying after run.finished
        if (next.status !== 'running') {
            const settleInterruptedAs = next.status === 'cancelled' ? 'cancelled' : 'failed';
            for (const [sId, st] of Object.entries(next.steps)) {
                if (st && (st.status === 'running' || st.status === 'retrying')) {
                    next.steps[sId] = {
                        ...st,
                        status: settleInterruptedAs,
                        error: st.error || packet.error || `Workflow ${settleInterruptedAs}`
                    };
                }
            }
        }
    } else if (packet.event === 'run.error') {
        next.status = 'failed';
        next.error = packet.error || (Array.isArray(packet.errors) ? packet.errors.join('; ') : 'Workflow error');
    }

    return next;
}

/**
 * 纯函数：从历史持久化 wfr-* 快照完整复原视图状态（支持关窗重连与历史复盘）
 */
export function restoreRunViewFromSnapshot(definition, runSnapshot) {
    const base = createEmptyRunViewState(definition);
    if (!isPlainObject(runSnapshot)) return base;
    base.runId = runSnapshot.runId || null;
    base.workflowId = runSnapshot.workflowId || base.workflowId;
    base.status = runSnapshot.status || 'idle';
    base.durationMs = runSnapshot.durationMs ?? null;
    base.persisted = runSnapshot.persisted ?? true;
    base.persistError = runSnapshot.persistError || null;
    base.layers = Array.isArray(runSnapshot.layers) ? runSnapshot.layers : [];
    base.outputs = runSnapshot.outputs ?? null;
    base.error = runSnapshot.error || null;

    if (isPlainObject(runSnapshot.steps)) {
        for (const [stepId, rec] of Object.entries(runSnapshot.steps)) {
            if (!isPlainObject(rec)) continue;
            base.steps[stepId] = normalizeStepView(
                base.steps[stepId] || createEmptyStepViewState(stepId),
                { stepId, ...rec }
            );
        }
    }
    return base;
}

/**
 * 纯函数：提取节点可作为合法缓存断点 (Pin-Data) 的有效成功凭证。
 * - succeeded / cached 节点：使用其自身 tcrId
 * - rescued 节点：严格仅使用最终救场成功的 effectiveTcrId（若由纯函数 transform 救场无 tcrId 则返回 null，绝不回落至主节点的失败 tcrId）
 * - failed / running / queued / standby / pruned / cancelled 节点：一律返回 null
 */
export function getValidPinnableTcrId(stepState) {
    if (!isPlainObject(stepState)) return null;
    if (stepState.status === 'rescued') {
        return typeof stepState.effectiveTcrId === 'string' && stepState.effectiveTcrId.trim()
            ? stepState.effectiveTcrId.trim()
            : null;
    }
    if (stepState.status === 'succeeded' || stepState.status === 'cached') {
        return typeof stepState.tcrId === 'string' && stepState.tcrId.trim()
            ? stepState.tcrId.trim()
            : null;
    }
    return null;
}

/**
 * 纯函数：过滤并生成发往后端的合法 pinnedSteps ({ [stepId]: "tcr-..." }) 载荷
 */
export function assemblePinnedStepsPayload(pinnedStepsMap = {}, definition = {}) {
    const validSteps = isPlainObject(definition?.steps) ? definition.steps : {};
    const out = {};
    if (!isPlainObject(pinnedStepsMap)) return out;
    for (const [stepId, tcrId] of Object.entries(pinnedStepsMap)) {
        if (!Object.hasOwn(validSteps, stepId)) continue;
        if (typeof tcrId === 'string' && tcrId.trim()) {
            out[stepId] = tcrId.trim();
        }
    }
    return out;
}

/**
 * 纯函数：将工作流运行结束态投影为 V6 NormalizedToolEnvelope 供 result-surface 统一渲染
 */
export function projectWorkflowOutputsToEnvelope(viewState) {
    const ok = viewState.status === 'succeeded';
    const media = [];
    let lastTcrId = null;

    for (const stepState of Object.values(viewState.steps || {})) {
        if (stepState.tcrId) lastTcrId = stepState.tcrId;
        if (Array.isArray(stepState.media)) {
            for (const m of stepState.media) {
                if (m?.url && !media.some(existing => existing.url === m.url)) {
                    media.push(m);
                }
            }
        }
    }

    let text = '';
    const outputs = viewState.outputs;
    if (!ok && viewState.error) {
        text = `### 工作流未完成 (${viewState.status})\n\n${viewState.error}`;
    } else if (typeof outputs === 'string') {
        text = outputs;
    } else if (isPlainObject(outputs)) {
        if (Array.isArray(outputs.media)) {
            for (const m of outputs.media) {
                if (m?.url && !media.some(existing => existing.url === m.url)) media.push(m);
            }
        }
        if (typeof outputs.text === 'string') {
            text = outputs.text;
        } else if (typeof outputs.markdown === 'string') {
            text = outputs.markdown;
        } else if (typeof outputs.result === 'string') {
            text = outputs.result;
        } else {
            const keys = Object.keys(outputs);
            if (keys.length === 1 && typeof outputs[keys[0]] === 'string') {
                text = outputs[keys[0]];
            } else if (keys.length > 0) {
                text = `\`\`\`json\n${JSON.stringify(outputs, null, 2)}\n\`\`\``;
            }
        }
    }

    return {
        ok,
        status: ok ? 'succeeded' : 'failed',
        text,
        data: outputs,
        media,
        meta: {
            tcrId: lastTcrId,
            durationMs: viewState.durationMs,
            approvalFeedback: viewState.runId ? `Run ${viewState.runId}` : null,
            errorMessage: viewState.error || null
        }
    };
}

/**
 * 挂载完整无头工作流观测与调优舱
 */
export function mountWorkflowWorkspace(container, {
    api,
    prefs,
    getCallerMaid = () => 'Human',
    onWorkflowsChanged = null
} = {}) {
    const doc = container.ownerDocument;
    container.replaceChildren();

    const layout = doc.createElement('div');
    layout.className = 'ht-wf-shell';

    // 1. 左侧边栏：工作流资产列表 + 最近运行恢复列表
    const sidebar = doc.createElement('aside');
    sidebar.className = 'ht-wf-sidebar';

    const sideTop = doc.createElement('div');
    sideTop.className = 'ht-wf-side-top';

    const newWfBtn = doc.createElement('button');
    newWfBtn.type = 'button';
    newWfBtn.className = 'ht-btn ht-btn-primary ht-btn-sm';
    newWfBtn.style.flex = '1';
    newWfBtn.textContent = '➕ 新建 / 导入 JSON';

    const refreshWfBtn = doc.createElement('button');
    refreshWfBtn.type = 'button';
    refreshWfBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
    refreshWfBtn.textContent = '🔄';
    refreshWfBtn.title = '刷新工作流与运行账本';

    sideTop.append(newWfBtn, refreshWfBtn);

    const wfListEl = doc.createElement('div');
    wfListEl.className = 'ht-wf-list';

    const recentRunsBox = doc.createElement('div');
    recentRunsBox.className = 'ht-wf-runs-box';
    const runsTitle = doc.createElement('div');
    runsTitle.className = 'ht-wf-runs-title';
    runsTitle.textContent = '🕒 最近运行快照 (关窗可恢复)';
    const runsListEl = doc.createElement('div');
    runsListEl.className = 'ht-wf-runs-list';
    recentRunsBox.append(runsTitle, runsListEl);

    sidebar.append(sideTop, wfListEl, recentRunsBox);

    // 2. 右侧主舞台
    const mainStage = doc.createElement('div');
    mainStage.className = 'ht-wf-main';

    layout.append(sidebar, mainStage);
    container.appendChild(layout);

    // 运行时状态
    let workflows = [];
    let recentRuns = [];
    let activeWorkflowId = null;
    let activeWorkflow = null; // { definition, compiled, recentRuns }
    let viewMode = 'app'; // 'app' | 'lens'
    let runView = createEmptyRunViewState();
    let pinnedSteps = {}; // { [stepId]: tcrId }
    let selectedStepId = null;
    let isRunning = false;
    let selectionEpoch = 0;
    let activeStreamingRunId = null;
    let viewingHistoricalRun = false;
    const stepEditDrafts = new Map(); // "${workflowId}::${stepId}" -> unsaved JSON string
    const stepDraftRevisions = new Map(); // "${workflowId}::${stepId}" -> monotonic integer revision
    let activeFormCtrl = null;
    let activeResultSurface = null;
    let activeLens = null;
    let inspectorHost = null;
    let inspectorStatusSlot = null;
    let inspectorEditorSlot = null;
    let mountedInspectorKey = null;
    let pinBannerEl = null;
    let stopRunBtn = null;
    let rafPending = false;

    const unsubscribeSse = typeof api?.onHtWorkflowEvent === 'function'
        ? api.onHtWorkflowEvent((packet) => {
            if (!activeWorkflow || (packet.workflowId && packet.workflowId !== activeWorkflow.definition.id)) {
                return;
            }
            if (viewingHistoricalRun && !isRunning && runView.runId && packet.runId && packet.runId !== runView.runId) {
                return;
            }
            if (isRunning) {
                if (!activeStreamingRunId && packet.runId) {
                    activeStreamingRunId = packet.runId;
                }
                if (activeStreamingRunId && packet.runId && packet.runId !== activeStreamingRunId) {
                    return;
                }
            } else if (runView.runId && packet.runId && packet.runId !== runView.runId) {
                return;
            }
            runView = applyWorkflowSsePacket(runView, packet);
            scheduleProjectionFlush();
        })
        : null;

    function scheduleProjectionFlush() {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            rafPending = false;
            flushProjectionToDom();
        });
    }

    function flushProjectionToDom() {
        if (stopRunBtn) {
            const runningNow = isRunning || runView.status === 'running';
            stopRunBtn.classList.toggle('ht-hidden', !runningNow || !runView.runId);
        }
        if (activeLens) {
            activeLens.updateStates({
                stepStates: runView.steps,
                pinnedSteps,
                selectedStepId
            });
        }
        if (selectedStepId && inspectorHost && viewMode === 'lens') {
            renderStepInspector();
        }
        if (
            runView.status === 'succeeded' ||
            runView.status === 'failed' ||
            runView.status === 'cancelled' ||
            runView.status === 'disconnected' ||
            runView.status === 'incomplete'
        ) {
            activeResultSurface?.renderEnvelope(projectWorkflowOutputsToEnvelope(runView), {
                durationMs: runView.durationMs
            });
        }
    }

    function renderSidebar() {
        wfListEl.replaceChildren();
        if (workflows.length === 0) {
            const empty = doc.createElement('div');
            empty.className = 'ht-field-desc';
            empty.style.padding = '12px';
            empty.textContent = '暂无工作流。你可在对话中让 Agent 调用 WorkflowManager 自动铸造或从 tcr-* 提炼，也可点击上方按钮导入 JSON。';
            wfListEl.appendChild(empty);
        } else {
            for (const wf of workflows) {
                const item = doc.createElement('div');
                item.className = `ht-wf-nav-item ${wf.id === activeWorkflowId ? 'active' : ''}`;

                const top = doc.createElement('div');
                top.className = 'ht-wf-nav-top';

                const nameSpan = doc.createElement('span');
                nameSpan.className = 'ht-wf-nav-name';
                nameSpan.textContent = wf.name || wf.id;

                const pinKey = `wf:${wf.id}`;
                const pinned = prefs?.isPinned?.(pinKey);
                const starBtn = doc.createElement('button');
                starBtn.type = 'button';
                starBtn.className = `ht-pin-star-btn ${pinned ? 'pinned' : ''}`;
                starBtn.textContent = pinned ? '★' : '☆';
                starBtn.title = '置顶到工具甲板首页';
                starBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    prefs?.togglePinned?.(pinKey);
                    renderSidebar();
                    onWorkflowsChanged?.();
                });

                top.append(nameSpan, starBtn);

                const sub = doc.createElement('div');
                sub.className = 'ht-wf-nav-meta';
                sub.textContent = `${wf.id} · ${wf.stepCount || 0} 步`;

                item.append(top, sub);
                item.addEventListener('click', () => selectWorkflow(wf.id));
                wfListEl.appendChild(item);
            }
        }

        runsListEl.replaceChildren();
        const scopedRuns = activeWorkflowId
            ? recentRuns.filter(r => r.workflowId === activeWorkflowId)
            : recentRuns;
        if (scopedRuns.length === 0) {
            const noRuns = doc.createElement('div');
            noRuns.className = 'ht-field-desc';
            noRuns.textContent = '暂无近期运行快照';
            runsListEl.appendChild(noRuns);
        } else {
            for (const run of scopedRuns.slice(0, 8)) {
                const rRow = doc.createElement('button');
                rRow.type = 'button';
                rRow.className = `ht-wf-run-chip ${runView.runId === run.runId ? 'active' : ''}`;
                const icon = run.status === 'succeeded' ? '✅' : (run.status === 'running' ? '⏳' : '❌');
                const dur = formatDurationLabel(run.durationMs);
                rRow.textContent = `${icon} ${run.runId.slice(0, 14)}${dur ? ` (${dur})` : ''}`;
                rRow.title = `点击复原运行快照 ${run.runId}`;
                rRow.addEventListener('click', async () => {
                    if (isRunning) return;
                    const myEpoch = ++selectionEpoch;
                    const targetWorkflowId = activeWorkflowId;
                    const resp = await api.htGetWorkflowRun?.(run.runId);
                    if (myEpoch !== selectionEpoch || activeWorkflowId !== targetWorkflowId) return;
                    if (resp?.success && resp.data && activeWorkflow) {
                        viewingHistoricalRun = true;
                        runView = restoreRunViewFromSnapshot(activeWorkflow.definition, resp.data);
                        flushProjectionToDom();
                        renderSidebar();
                    }
                });
                runsListEl.appendChild(rRow);
            }
        }
    }

    function updatePinBanner() {
        if (!pinBannerEl || !activeWorkflow) return;
        const activePins = assemblePinnedStepsPayload(pinnedSteps, activeWorkflow.definition);
        const count = Object.keys(activePins).length;
        if (count === 0) {
            pinBannerEl.classList.add('ht-hidden');
            pinBannerEl.replaceChildren();
            return;
        }
        pinBannerEl.classList.remove('ht-hidden');
        pinBannerEl.replaceChildren();

        const msg = doc.createElement('span');
        msg.textContent = `📌 已钉住 ${count} 个上游节点输出 (${Object.entries(activePins).map(([s, t]) => `${s}=${t.slice(0, 10)}`).join(', ')}) — 下次运行将 0ms 复用这些断点并仅重跑下游！`;

        const actions = doc.createElement('div');
        actions.style.display = 'flex';
        actions.style.gap = '6px';

        const replayBtn = doc.createElement('button');
        replayBtn.type = 'button';
        replayBtn.className = 'ht-btn ht-btn-primary ht-btn-sm';
        replayBtn.textContent = '⚡ 增量重跑下游';
        replayBtn.addEventListener('click', () => triggerRun());

        const clearPinsBtn = doc.createElement('button');
        clearPinsBtn.type = 'button';
        clearPinsBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
        clearPinsBtn.textContent = '清除图钉';
        clearPinsBtn.addEventListener('click', () => {
            pinnedSteps = {};
            updatePinBanner();
            flushProjectionToDom();
        });

        actions.append(replayBtn, clearPinsBtn);
        pinBannerEl.append(msg, actions);
    }

    async function triggerRun(explicitInputs = null) {
        if (!activeWorkflow || isRunning) return;
        isRunning = true;

        const targetWorkflow = activeWorkflow;
        const def = targetWorkflow.definition;
        const runWorkflowId = def.id;
        const localFormCtrl = activeFormCtrl;
        const localResultSurface = activeResultSurface;

        let inputs = explicitInputs;
        if (!inputs && localFormCtrl) {
            try {
                inputs = await localFormCtrl.collectArgs();
            } catch (err) {
                isRunning = false;
                localFormCtrl.showError(err.message);
                if (viewMode !== 'app') showNotification(err.message, 'error');
                return;
            }
        }

        if (!activeWorkflow || activeWorkflow.definition?.id !== runWorkflowId) {
            isRunning = false;
            return;
        }

        ++selectionEpoch;
        viewingHistoricalRun = false;
        activeStreamingRunId = null;
        const cleanPins = assemblePinnedStepsPayload(pinnedSteps, def);
        localFormCtrl?.setBusy(true, '⏳ 工作流并发执行中…');
        localResultSurface?.showLoading(`正在按 DAG 拓扑执行 ${def.name || def.id}…`);
        runView = createEmptyRunViewState(def, targetWorkflow.compiled);
        runView.status = 'running';
        flushProjectionToDom();

        try {
            const resp = await api.htStartWorkflowRun({
                workflowId: def.id,
                inputs: inputs || {},
                pinnedSteps: cleanPins,
                maid: getCallerMaid()
            });
            if (activeWorkflow?.definition?.id === runWorkflowId && (!activeStreamingRunId || !runView.runId || runView.runId === activeStreamingRunId)) {
                if (isPlainObject(resp?.recoveredSnapshot)) {
                    runView = restoreRunViewFromSnapshot(def, resp.recoveredSnapshot);
                    if (!resp.success && resp.status === 'incomplete') {
                        runView.status = 'incomplete';
                        runView.error = resp.error || 'SSE 流中断，工作流仍在后台执行';
                    }
                } else if (resp?.recoveredFromSnapshot && resp.finalPacket && runView.status === 'running') {
                    runView = applyWorkflowSsePacket(runView, resp.finalPacket);
                } else if (!resp?.success && runView.status === 'running') {
                    if (resp?.runId && !runView.runId) runView.runId = resp.runId;
                    runView.status = resp?.disconnected ? 'disconnected' : (resp?.status || 'failed');
                    runView.error = resp?.error || (resp?.disconnected ? 'SSE 视图流已断开（后台任务可能仍在运行，请刷新查看快照）' : '工作流未收到完成终帧');
                }
            }
        } catch (err) {
            if (activeWorkflow?.definition?.id === runWorkflowId) {
                runView.status = 'failed';
                runView.error = err.message;
            }
        } finally {
            isRunning = false;
            activeStreamingRunId = null;
            localFormCtrl?.setBusy(false);
            if (activeWorkflow?.definition?.id === runWorkflowId) {
                flushProjectionToDom();
            }
            await refreshListOnly();
        }
    }

    function updateStepInspectorStatusSlot() {
        if (!inspectorStatusSlot || !activeWorkflow || !selectedStepId) return;
        const def = activeWorkflow.definition;
        const stepSpec = def.steps?.[selectedStepId];
        if (!stepSpec) return;

        inspectorStatusSlot.replaceChildren();
        const st = runView.steps[selectedStepId] || createEmptyStepViewState(selectedStepId);
        const header = doc.createElement('div');
        header.className = 'ht-inspector-header';

        const title = doc.createElement('h4');
        title.className = 'ht-inspector-title';
        const stepTitle = stepSpec.label || stepSpec.name || selectedStepId;
        title.textContent = stepTitle === selectedStepId ? selectedStepId : `${stepTitle} (${selectedStepId})`;
        header.appendChild(title);

        const metaRow = doc.createElement('div');
        metaRow.className = 'ht-card-footer';
        const opChip = doc.createElement('span');
        opChip.className = 'ht-code-chip';
        opChip.textContent = `op: ${stepSpec.op}`;
        const statusChip = doc.createElement('span');
        statusChip.className = 'ht-cat-chip';
        statusChip.textContent = `状态: ${STATUS_LABELS[st.status] || st.status}`;
        metaRow.append(opChip, statusChip);

        if (st.mapStats) {
            const mapChip = doc.createElement('span');
            mapChip.className = 'ht-code-chip';
            const truncText = st.mapStats.truncated ? ` · 截断${st.mapStats.truncatedCount}` : '';
            mapChip.textContent = `Map: ${st.mapStats.succeededCount}/${st.mapStats.processed} 成功${truncText}`;
            metaRow.appendChild(mapChip);
        }

        inspectorStatusSlot.append(header, metaRow);

        if (st.rescuedBy) {
            const rescueNote = doc.createElement('div');
            rescueNote.className = 'ht-field-desc';
            rescueNote.style.padding = '8px 10px';
            rescueNote.style.marginBottom = '8px';
            rescueNote.style.borderRadius = '6px';
            rescueNote.style.background = 'var(--ht-accent-soft)';
            const chainLabel = Array.isArray(st.rescueChain) && st.rescueChain.length > 0
                ? st.rescueChain.join(' → ')
                : st.rescuedBy;
            rescueNote.textContent = `🛟 主节点执行失败${st.originalError ? `（${st.originalError}）` : ''}，已由降级链 "${chainLabel}" 无缝救场代偿。`;
            inspectorStatusSlot.appendChild(rescueNote);
        }

        // Pin-Data 与 tcr-* 溯源操作区
        const pinnableTcr = getValidPinnableTcrId(st);
        if (st.tcrId || pinnableTcr || pinnedSteps[selectedStepId]) {
            const inspectTcr = st.tcrId || pinnedSteps[selectedStepId] || pinnableTcr;
            const targetPinTcr = pinnedSteps[selectedStepId] || pinnableTcr;
            const pinCard = doc.createElement('div');
            pinCard.className = 'ht-inspector-pincard';

            const tcrOpenBtn = doc.createElement('button');
            tcrOpenBtn.type = 'button';
            tcrOpenBtn.className = 'ht-tcr-pill-btn';
            tcrOpenBtn.textContent = `📜 查阅账本 ${inspectTcr}`;
            tcrOpenBtn.addEventListener('click', () => openRecordInspectorModal(inspectTcr, { api }));

            const isCurrentlyPinned = Boolean(pinnedSteps[selectedStepId]);
            const canPin = isCurrentlyPinned || Boolean(pinnableTcr);
            const togglePinBtn = doc.createElement('button');
            togglePinBtn.type = 'button';
            togglePinBtn.className = isCurrentlyPinned ? 'ht-btn ht-btn-secondary ht-btn-sm' : 'ht-btn ht-btn-primary ht-btn-sm';
            togglePinBtn.disabled = !canPin;
            togglePinBtn.textContent = isCurrentlyPinned
                ? '📍 取消钉住此节点'
                : (!pinnableTcr ? '⚠️ 仅已成功工具凭证可作缓存源' : '📌 钉住此步结果 (Pin)');
            togglePinBtn.addEventListener('click', () => {
                if (!canPin) return;
                if (pinnedSteps[selectedStepId]) {
                    delete pinnedSteps[selectedStepId];
                } else {
                    pinnedSteps[selectedStepId] = targetPinTcr;
                }
                updatePinBanner();
                flushProjectionToDom();
            });

            pinCard.append(tcrOpenBtn, togglePinBtn);
            inspectorStatusSlot.appendChild(pinCard);
        } else if (stepSpec.op === 'tool') {
            const pinHint = doc.createElement('div');
            pinHint.className = 'ht-field-desc';
            pinHint.style.padding = '6px 2px 10px';
            pinHint.textContent = '💡 运行一次工作流（或点击左侧历史运行单）产出 tcr-* 账本后，即可在此一键钉住断点 0ms 跳过耗时上游。';
            inspectorStatusSlot.appendChild(pinHint);
        }

        if (st.preview || st.error) {
            const outBox = doc.createElement('div');
            outBox.className = 'ht-inspector-section';
            const outLabel = doc.createElement('div');
            outLabel.className = 'ht-field-label';
            outLabel.textContent = st.error ? '❌ 节点错误摘要' : '📤 节点输出预览';
            const pre = doc.createElement('pre');
            pre.className = 'ht-payload-pre';
            pre.style.maxHeight = '140px';
            pre.textContent = st.error || st.preview;
            outBox.append(outLabel, pre);
            inspectorStatusSlot.appendChild(outBox);
        }
    }

    function renderStepInspector({ forceEditorMount = false } = {}) {
        if (!inspectorHost || !activeWorkflow) return;

        const def = activeWorkflow.definition;
        const stepSpec = selectedStepId ? def.steps?.[selectedStepId] : null;
        if (!selectedStepId || !stepSpec) {
            mountedInspectorKey = null;
            inspectorStatusSlot = null;
            inspectorEditorSlot = null;
            inspectorHost.replaceChildren();
            const hint = doc.createElement('div');
            hint.className = 'ht-field-desc';
            hint.style.padding = '16px';
            hint.textContent = '👈 点击左侧 SVG 拓扑图中的任意节点，即可在此检视其实时输出、穿透 SQLite tcr-* 账本、钉住断点或微调节点参数。';
            inspectorHost.appendChild(hint);
            return;
        }

        const targetKey = `${def.id}::${selectedStepId}`;
        // D05: When SSE updates runtime state for the currently mounted step, update ONLY inspectorStatusSlot
        // without recreating inspectorEditorSlot / tuneTextarea, preserving unsaved drafts, focus, and cursor selection!
        if (
            !forceEditorMount &&
            mountedInspectorKey === targetKey &&
            inspectorStatusSlot &&
            inspectorEditorSlot &&
            inspectorHost.contains(inspectorEditorSlot)
        ) {
            updateStepInspectorStatusSlot();
            return;
        }

        mountedInspectorKey = targetKey;
        inspectorHost.replaceChildren();
        inspectorStatusSlot = doc.createElement('div');
        inspectorStatusSlot.className = 'ht-inspector-runtime-slot';
        inspectorEditorSlot = doc.createElement('div');
        inspectorEditorSlot.className = 'ht-inspector-editor-slot';
        inspectorHost.append(inspectorStatusSlot, inspectorEditorSlot);

        updateStepInspectorStatusSlot();

        // 节点静态参数微调器（独立挂载于 inspectorEditorSlot）
        const tuneBox = doc.createElement('div');
        tuneBox.className = 'ht-inspector-section';
        const tuneLabel = doc.createElement('div');
        tuneLabel.className = 'ht-field-label';
        tuneLabel.textContent = '🎛️ 微调此节点配置 (保存自动过静态门禁)';

        let canonicalJson = JSON.stringify(stepSpec, null, 2);
        const tuneTextarea = doc.createElement('textarea');
        tuneTextarea.className = 'ht-textarea ht-textarea-code';
        tuneTextarea.rows = 9;
        tuneTextarea.value = stepEditDrafts.has(targetKey)
            ? stepEditDrafts.get(targetKey)
            : canonicalJson;
        tuneTextarea.addEventListener('input', () => {
            stepDraftRevisions.set(targetKey, (stepDraftRevisions.get(targetKey) || 0) + 1);
            if (tuneTextarea.value === canonicalJson) {
                stepEditDrafts.delete(targetKey);
            } else {
                stepEditDrafts.set(targetKey, tuneTextarea.value);
            }
        });
        queueMicrotask(() => {
            globalThis.VCPTextZoom?.attach?.(tuneTextarea, {
                title: `节点配置 · ${selectedStepId}`,
                mode: 'json',
                trigger: 'corner'
            });
        });

        const editorBtnRow = doc.createElement('div');
        editorBtnRow.style.display = 'flex';
        editorBtnRow.style.gap = '6px';

        const saveStepBtn = doc.createElement('button');
        saveStepBtn.type = 'button';
        saveStepBtn.className = 'ht-btn ht-btn-secondary ht-btn-sm';
        saveStepBtn.textContent = '💾 保存节点微调至磁盘';
        saveStepBtn.addEventListener('click', async () => {
            const submittedRawText = tuneTextarea.value;
            let parsedStep;
            try {
                parsedStep = JSON.parse(submittedRawText);
            } catch (err) {
                showNotification(`节点 JSON 语法有误: ${err.message}`, 'error');
                return;
            }
            const savedWorkflowId = def.id;
            const savedStepId = selectedStepId;
            const submittedRev = stepDraftRevisions.get(targetKey) || 0;
            const capturedEpoch = selectionEpoch;
            const baseDef = activeWorkflow?.definition?.id === savedWorkflowId ? activeWorkflow.definition : def;
            const nextDef = {
                ...baseDef,
                steps: {
                    ...baseDef.steps,
                    [savedStepId]: parsedStep
                }
            };
            const resp = await api.htSaveWorkflow(nextDef);
            if (!resp?.success) {
                const detail = Array.isArray(resp?.errors) && resp.errors.length
                    ? resp.errors.join(' | ')
                    : (resp?.error || '保存失败');
                showNotification(`静态门禁拦截: ${detail}`, 'error');
                return;
            }

            let updatedWfData = (resp?.data?.definition && resp?.data?.compiled)
                ? {
                    ...(activeWorkflow || {}),
                    definition: resp.data.definition,
                    compiled: resp.data.compiled
                }
                : null;
            if (!updatedWfData && typeof api.htGetWorkflow === 'function' && activeWorkflowId === savedWorkflowId && selectionEpoch === capturedEpoch) {
                const reloaded = await api.htGetWorkflow(savedWorkflowId).catch(() => null);
                if (reloaded?.success && reloaded.data?.definition) {
                    updatedWfData = reloaded.data;
                }
            }

            const currentRev = stepDraftRevisions.get(targetKey) || 0;
            const stillUnmodifiedSinceSubmit = !stepEditDrafts.has(targetKey) || (
                currentRev === submittedRev && stepEditDrafts.get(targetKey) === submittedRawText
            );
            const resolvedDef = updatedWfData?.definition || nextDef;
            const resolvedStep = resolvedDef?.steps?.[savedStepId] ?? parsedStep;
            canonicalJson = JSON.stringify(resolvedStep, null, 2);
            if (stillUnmodifiedSinceSubmit) {
                stepEditDrafts.delete(targetKey);
            }

            showNotification(`节点 "${savedStepId}" 已更新落盘`, 'success');
            await refreshListOnly().catch(() => {});
            onWorkflowsChanged?.();

            if (activeWorkflowId !== savedWorkflowId || selectionEpoch !== capturedEpoch || !activeWorkflow) {
                return;
            }

            activeWorkflow = updatedWfData || {
                ...activeWorkflow,
                definition: resolvedDef
            };
            if (viewMode !== 'lens') {
                renderMainStage();
                return;
            }
            if (activeLens) {
                activeLens.renderGraph(activeWorkflow.definition, activeWorkflow.compiled);
            }
            if (stillUnmodifiedSinceSubmit && mountedInspectorKey === targetKey && doc.contains(tuneTextarea)) {
                if (doc.activeElement !== tuneTextarea && tuneTextarea.value !== canonicalJson) {
                    tuneTextarea.value = canonicalJson;
                }
            }
            flushProjectionToDom();
        });

        const revertDraftBtn = doc.createElement('button');
        revertDraftBtn.type = 'button';
        revertDraftBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
        revertDraftBtn.textContent = '↺ 还原草稿';
        revertDraftBtn.addEventListener('click', () => {
            stepDraftRevisions.set(targetKey, (stepDraftRevisions.get(targetKey) || 0) + 1);
            stepEditDrafts.delete(targetKey);
            tuneTextarea.value = canonicalJson;
        });

        editorBtnRow.append(saveStepBtn, revertDraftBtn);
        tuneBox.append(tuneLabel, tuneTextarea, editorBtnRow);
        inspectorEditorSlot.appendChild(tuneBox);
    }

    function renderMainStage() {
        activeResultSurface?.dispose?.();
        activeResultSurface = null;
        activeLens = null;
        inspectorStatusSlot = null;
        inspectorEditorSlot = null;
        mountedInspectorKey = null;
        mainStage.replaceChildren();

        if (!activeWorkflow) {
            const empty = doc.createElement('div');
            empty.className = 'ht-result-placeholder';
            empty.style.margin = 'auto';
            empty.textContent = '在左侧选择一个工作流，或点击「➕ 新建 / 导入 JSON」创建你的第一条确定性 DAG 管线。';
            mainStage.appendChild(empty);
            return;
        }

        const def = activeWorkflow.definition;
        const compiled = activeWorkflow.compiled;

        // 舞台顶栏
        const header = doc.createElement('header');
        header.className = 'ht-wf-header';

        const titleBlock = doc.createElement('div');
        titleBlock.className = 'ht-detail-title-group';
        const h2 = doc.createElement('h2');
        h2.className = 'ht-detail-title';
        h2.textContent = def.name || def.id;
        const idChip = doc.createElement('code');
        idChip.className = 'ht-code-chip';
        idChip.textContent = def.id;
        titleBlock.append(h2, idChip);

        // App View / Lens View 双模态段控
        const modeSwitch = doc.createElement('div');
        modeSwitch.className = 'ht-segmented-group';

        const appModeBtn = doc.createElement('button');
        appModeBtn.type = 'button';
        appModeBtn.className = `ht-seg-btn ${viewMode === 'app' ? 'active' : ''}`;
        appModeBtn.textContent = '🚀 微应用甲板 (App View)';
        appModeBtn.addEventListener('click', () => {
            viewMode = 'app';
            renderMainStage();
        });

        const lensModeBtn = doc.createElement('button');
        lensModeBtn.type = 'button';
        lensModeBtn.className = `ht-seg-btn ${viewMode === 'lens' ? 'active' : ''}`;
        lensModeBtn.textContent = '🔬 拓扑透视与调优 (Lens View)';
        lensModeBtn.addEventListener('click', () => {
            viewMode = 'lens';
            renderMainStage();
        });

        modeSwitch.append(appModeBtn, lensModeBtn);

        const headerActions = doc.createElement('div');
        headerActions.style.display = 'flex';
        headerActions.style.gap = '6px';

        stopRunBtn = doc.createElement('button');
        stopRunBtn.type = 'button';
        stopRunBtn.className = 'ht-btn ht-btn-danger ht-btn-sm ht-hidden';
        stopRunBtn.textContent = '⏹ 停止运行';
        stopRunBtn.addEventListener('click', async () => {
            if (runView.runId) {
                await api.htCancelWorkflowRun?.({ runId: runView.runId, reason: '用户在观测舱手动停止' });
            }
        });

        const editJsonBtn = doc.createElement('button');
        editJsonBtn.type = 'button';
        editJsonBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
        editJsonBtn.textContent = '📝 JSON 源码';
        editJsonBtn.addEventListener('click', () => openWorkflowJsonModal(activeWorkflow?.definition || def));

        const deleteBtn = doc.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'ht-btn ht-btn-danger ht-btn-sm';
        deleteBtn.textContent = '🗑️ 删除';
        deleteBtn.addEventListener('click', async () => {
            if (!confirm(`确定要从磁盘删除工作流 "${def.name || def.id}" 吗？`)) return;
            const resp = await api.htDeleteWorkflow(def.id);
            if (resp?.success) {
                showNotification(`已删除工作流 ${def.id}`, 'info');
                activeWorkflowId = null;
                activeWorkflow = null;
                await refresh();
                onWorkflowsChanged?.();
            } else {
                showNotification(`删除失败: ${resp?.error || ''}`, 'error');
            }
        });

        const quickPinSuccessBtn = doc.createElement('button');
        quickPinSuccessBtn.type = 'button';
        quickPinSuccessBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
        quickPinSuccessBtn.textContent = '📌 钉住已成功节点';
        quickPinSuccessBtn.title = '一键钉住当前运行单中所有已成功的工具节点（0ms 跳过上游，仅重跑失败或修改过的节点）';
        quickPinSuccessBtn.addEventListener('click', () => {
            let pinnedCount = 0;
            const curDef = activeWorkflow?.definition || def;
            const curCompiled = activeWorkflow?.compiled || compiled;
            const fallbackSet = detectFallbackOnlyStepSet(curDef, curCompiled);
            for (const [sId, st] of Object.entries(runView.steps || {})) {
                if (fallbackSet.has(sId)) continue;
                const tcr = getValidPinnableTcrId(st);
                if (tcr) {
                    pinnedSteps[sId] = tcr;
                    pinnedCount++;
                }
            }
            if (pinnedCount === 0) {
                showNotification('当前还没有可钉住的已成功工具节点（请先运行一次或点击左侧历史运行单）', 'warning');
                return;
            }
            updatePinBanner();
            flushProjectionToDom();
            showNotification(`已一键钉住 ${pinnedCount} 个成功节点，点击「⚡ 增量重跑下游」即可秒级重放`, 'success');
        });

        headerActions.append(stopRunBtn, quickPinSuccessBtn, editJsonBtn, deleteBtn);
        header.append(titleBlock, modeSwitch, headerActions);
        mainStage.appendChild(header);

        if (def.description) {
            const descP = doc.createElement('p');
            descP.className = 'ht-detail-desc';
            descP.style.padding = '0 18px';
            descP.textContent = def.description;
            mainStage.appendChild(descP);
        }

        // Pin-Data 断点重放提示横幅
        pinBannerEl = doc.createElement('div');
        pinBannerEl.className = 'ht-wf-pin-banner ht-hidden';
        mainStage.appendChild(pinBannerEl);
        updatePinBanner();

        // 主体区：顶层输入表单始终挂载在缓存或可见区，保持输入参数不丢失
        const draftKey = `wf_input:${def.id}`;
        const savedInputs = prefs?.getDraft?.(draftKey) || {};
        const pseudoCmdSpec = {
            hasExplicitMaid: false,
            invocation: { injectCommand: false },
            parametersSchema: isPlainObject(def.inputsSchema)
                ? def.inputsSchema
                : { type: 'object', properties: {} }
        };

        const pinWorkflowAction = createPinToDesktopAction(api, () => activeFormCtrl, () => ({ title: def.name || def.id, workflowId: def.id }), showNotification);

        if (viewMode === 'app') {
            const split = doc.createElement('div');
            split.className = 'ht-workbench-split ht-wf-app-split';

            const formPane = doc.createElement('div');
            formPane.className = 'ht-form-pane';
            const outPane = doc.createElement('div');
            outPane.className = 'ht-output-pane';

            activeFormCtrl = buildSchemaForm(formPane, pseudoCmdSpec, {
                toolName: def.name || def.id,
                category: 'workflow',
                callerMaid: getCallerMaid(),
                injectImplicitMaid: false,
                initialDraft: savedInputs,
                api,
                submitLabel: '▶ 一键并发运行工作流',
                extraActions: [...pinWorkflowAction, {
                    label: '🔬 展开 SVG 拓扑镜',
                    alignRight: true,
                    onClick: () => {
                        viewMode = 'lens';
                        renderMainStage();
                    }
                }],
                onDraftChange: (snap) => prefs?.setDraft?.(draftKey, snap),
                onSubmit: async (compiledInputs) => triggerRun(compiledInputs)
            });

            activeResultSurface = createToolboxResultSurface(outPane, { api });
            split.append(formPane, outPane);
            mainStage.appendChild(split);
        } else {
            // Lens View: 顶部紧凑运行条 + 左 SVG 分层拓扑镜 + 右侧节点微调/Pin 抽屉 + 下方 V6 结果表面
            const lensBody = doc.createElement('div');
            lensBody.className = 'ht-wf-lens-body';

            const leftCol = doc.createElement('div');
            leftCol.className = 'ht-wf-lens-left';

            const compactFormWrap = doc.createElement('details');
            compactFormWrap.className = 'ht-wf-lens-inputs';
            const hasInputs = Object.keys(pseudoCmdSpec.parametersSchema.properties || {}).length > 0;
            compactFormWrap.open = hasInputs;
            const summary = doc.createElement('summary');
            summary.className = 'ht-payload-summary';
            summary.textContent = hasInputs
                ? '🎛️ 工作流输入参数与触发器'
                : '▶ 触发工作流运行（无外部输入参数）';
            const formHost = doc.createElement('div');
            compactFormWrap.append(summary, formHost);

            activeFormCtrl = buildSchemaForm(formHost, pseudoCmdSpec, {
                toolName: def.name || def.id,
                category: 'workflow',
                callerMaid: getCallerMaid(),
                injectImplicitMaid: false,
                initialDraft: savedInputs,
                api,
                submitLabel: Object.keys(pinnedSteps).length > 0 ? '⚡ 携断点增量运行' : '▶ 运行并实时观测拓扑',
                extraActions: pinWorkflowAction,
                onDraftChange: (snap) => prefs?.setDraft?.(draftKey, snap),
                onSubmit: async (compiledInputs) => triggerRun(compiledInputs)
            });

            const canvasHost = doc.createElement('div');
            canvasHost.className = 'ht-wf-lens-canvas';
            activeLens = createWorkflowLens(canvasHost, {
                onSelectStep: (sId) => {
                    selectedStepId = sId;
                    renderStepInspector();
                },
                onOpenRecord: (tcrId) => openRecordInspectorModal(tcrId, { api })
            });
            activeLens.renderGraph(def, compiled);

            const lensResultHost = doc.createElement('div');
            activeResultSurface = createToolboxResultSurface(lensResultHost, { api });

            leftCol.append(compactFormWrap, canvasHost, lensResultHost);

            inspectorHost = doc.createElement('aside');
            inspectorHost.className = 'ht-step-inspector';

            lensBody.append(leftCol, inspectorHost);
            mainStage.appendChild(lensBody);

            if (!selectedStepId) {
                const firstStep = Object.keys(def.steps || {})[0];
                if (firstStep) selectedStepId = firstStep;
            }
            renderStepInspector();
        }

        flushProjectionToDom();
    }

    function openWorkflowJsonModal(initialDef = null) {
        const existing = doc.getElementById('ht-wf-json-modal');
        if (existing) existing.remove();

        const backdrop = doc.createElement('div');
        backdrop.id = 'ht-wf-json-modal';
        backdrop.className = 'ht-modal-backdrop';
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) backdrop.remove();
        });

        const card = doc.createElement('div');
        card.className = 'ht-modal-card';

        const header = doc.createElement('div');
        header.className = 'ht-modal-header';
        const h3 = doc.createElement('h3');
        h3.className = 'ht-modal-title';
        h3.textContent = initialDef ? `📝 编辑工作流定义 · ${initialDef.id}` : '➕ 新建 / 导入确定性工作流 JSON';
        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'ht-modal-close-btn';
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', () => backdrop.remove());
        header.append(h3, closeBtn);

        const body = doc.createElement('div');
        body.className = 'ht-modal-body';

        const textarea = doc.createElement('textarea');
        textarea.className = 'ht-textarea ht-textarea-code';
        textarea.rows = 18;
        textarea.value = JSON.stringify(initialDef || STARTER_WORKFLOW_TEMPLATE, null, 2);
        queueMicrotask(() => {
            globalThis.VCPTextZoom?.attach?.(textarea, {
                title: '工作流 JSON 定义',
                mode: 'json',
                trigger: 'corner'
            });
        });

        const errBox = doc.createElement('div');
        errBox.className = 'ht-form-error ht-hidden';

        const footer = doc.createElement('div');
        footer.className = 'ht-form-actions';
        const saveBtn = doc.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'ht-btn ht-btn-primary';
        saveBtn.textContent = '✅ 静态门禁校验并落盘保存';
        saveBtn.addEventListener('click', async () => {
            errBox.classList.add('ht-hidden');
            let parsed;
            try {
                parsed = JSON.parse(textarea.value);
            } catch (err) {
                errBox.textContent = `JSON 语法解析失败: ${err.message}`;
                errBox.classList.remove('ht-hidden');
                return;
            }
            const resp = await api.htSaveWorkflow(parsed);
            if (!resp?.success) {
                const errs = Array.isArray(resp?.errors) && resp.errors.length
                    ? resp.errors.map(e => `• ${e}`).join('\n')
                    : (resp?.error || '校验未通过');
                errBox.style.whiteSpace = 'pre-wrap';
                errBox.textContent = `静态门禁校验未通过：\n${errs}`;
                errBox.classList.remove('ht-hidden');
                return;
            }
            backdrop.remove();
            showNotification(`工作流 "${parsed.name || parsed.id}" 已保存`, 'success');
            await refresh();
            await selectWorkflow(parsed.id);
            onWorkflowsChanged?.();
        });

        footer.appendChild(saveBtn);
        body.append(textarea, errBox, footer);
        card.append(header, body);
        backdrop.appendChild(card);
        doc.body.appendChild(backdrop);
    }

    newWfBtn.addEventListener('click', () => openWorkflowJsonModal(null));
    refreshWfBtn.addEventListener('click', () => refresh());

    async function refreshListOnly() {
        const resp = await api.htListWorkflows?.();
        if (resp?.success && resp.data) {
            workflows = Array.isArray(resp.data.workflows) ? resp.data.workflows : [];
            recentRuns = Array.isArray(resp.data.recentRuns) ? resp.data.recentRuns : [];
            renderSidebar();
        }
    }

    async function selectWorkflow(workflowId, { preservePins = false } = {}) {
        if (!workflowId) return;
        const myEpoch = ++selectionEpoch;
        const resp = await api.htGetWorkflow?.(workflowId);
        if (myEpoch !== selectionEpoch) return;
        if (!resp?.success || !resp.data?.definition) {
            showNotification(`加载工作流失败: ${resp?.error || ''}`, 'error');
            return;
        }
        let restoredView;
        const wfRuns = Array.isArray(resp.data.recentRuns) ? resp.data.recentRuns : [];
        if (wfRuns.length > 0) {
            let latestSnap = wfRuns[0];
            if (!isPlainObject(latestSnap?.steps) && latestSnap?.runId && typeof api.htGetWorkflowRun === 'function') {
                const fullRunResp = await api.htGetWorkflowRun(latestSnap.runId).catch(() => null);
                if (myEpoch !== selectionEpoch) return;
                if (fullRunResp?.success && isPlainObject(fullRunResp.data)) {
                    latestSnap = fullRunResp.data;
                }
            }
            restoredView = restoreRunViewFromSnapshot(resp.data.definition, latestSnap);
        } else {
            restoredView = createEmptyRunViewState(resp.data.definition, resp.data.compiled);
        }
        activeWorkflowId = workflowId;
        activeWorkflow = resp.data;
        viewingHistoricalRun = false;
        if (!preservePins) {
            pinnedSteps = {};
            selectedStepId = Object.keys(activeWorkflow.definition.steps || {})[0] || null;
        }
        runView = restoredView;
        renderSidebar();
        renderMainStage();
    }

    async function refresh() {
        await refreshListOnly();
        if (activeWorkflowId && workflows.some(w => w.id === activeWorkflowId)) {
            await selectWorkflow(activeWorkflowId, { preservePins: true });
        } else if (workflows.length > 0) {
            await selectWorkflow(workflows[0].id);
        } else {
            activeWorkflowId = null;
            activeWorkflow = null;
            renderMainStage();
        }
    }

    function dispose() {
        unsubscribeSse?.();
        activeResultSurface?.dispose?.();
    }

    refresh();

    return {
        refresh,
        selectWorkflow,
        dispose
    };
}
