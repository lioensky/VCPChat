// VCPHumanToolBox/renderer.js — HumanToolBox V2 原生子应用主协调器
// 彻底清退手写 config.js 与正则猜参 tool-manager.js，100% 消费后端 GET /v1/human/catalog 同源契约。

import { createPreferencesStore } from './renderer_modules/preferences-store.js';
import { buildSchemaForm } from './renderer_modules/schema-form-builder.js';
import { createToolboxResultSurface, openRecordInspectorModal, createPinToDesktopAction } from './renderer_modules/result-surface.js';
import { setMaxFilenameLength, showNotification } from './renderer_modules/ui/canvas-handler.js';
import { formatDurationLabel } from '../modules/renderer/toolPayloadViewerCore.js';

const api = window.utilityAPI || window.electronAPI || {};

const CATEGORY_META = {
    all: { label: '全部工具', icon: '✨' },
    favorites: { label: '收藏置顶', icon: '⭐' },
    media: { label: '多媒体创作', icon: '🎨' },
    search: { label: '搜索与抓取', icon: '🔍' },
    memory: { label: '记忆与日记', icon: '🧠' },
    engineering: { label: '代码与工程', icon: '🛠️' },
    collaboration: { label: '协同与社区', icon: '🤝' },
    utility: { label: '实用工具', icon: '📦' }
};

function formatCategoryLabel(cat) {
    const entry = CATEGORY_META[cat];
    return entry ? `${entry.icon} ${entry.label}` : `📦 ${cat || '实用工具'}`;
}

document.addEventListener('DOMContentLoaded', async () => {
    const prefs = createPreferencesStore(api);

    // --- DOM 节点引用 ---
    const navTabs = Array.from(document.querySelectorAll('.ht-nav-tab'));
    const navToolsCount = document.getElementById('nav-tools-count');
    const navWorkflowsCount = document.getElementById('nav-workflows-count');

    const viewPanes = {
        tools: document.getElementById('view-tools'),
        workflows: document.getElementById('view-workflows'),
        records: document.getElementById('view-records')
    };

    const connectionBanner = document.getElementById('ht-connection-banner');
    const callerMaidBtn = document.getElementById('caller-maid-btn');
    const callerMaidLabel = document.getElementById('caller-maid-label');
    const callerMaidPopover = document.getElementById('caller-maid-popover');
    const callerMaidInput = document.getElementById('caller-maid-input');
    const callerMaidSaveBtn = document.getElementById('caller-maid-save-btn');
    const callerMaidResetBtn = document.getElementById('caller-maid-reset-btn');

    const refreshCatalogBtn = document.getElementById('refresh-catalog-btn');
    const openPluginMgrBtn = document.getElementById('open-plugin-mgr-btn');
    const themeToggleBtn = document.getElementById('theme-toggle-btn');
    const minimizeBtn = document.getElementById('minimize-btn');
    const maximizeBtn = document.getElementById('maximize-btn');
    const closeBtn = document.getElementById('close-btn');

    // 工具甲板视图
    const deckGridView = document.getElementById('tools-deck-grid-view');
    const toolSearchInput = document.getElementById('tool-search-input');
    const toolVisibleCount = document.getElementById('tool-visible-count');
    const toolCategoryStrip = document.getElementById('tool-category-strip');
    const toolCardsGrid = document.getElementById('tool-cards-grid');

    // 工具详情视图
    const toolDetailView = document.getElementById('tool-detail-view');
    const backToDeckBtn = document.getElementById('back-to-deck-btn');
    const detailToolTitle = document.getElementById('detail-tool-title');
    const detailToolId = document.getElementById('detail-tool-id');
    const detailToolCategory = document.getElementById('detail-tool-category');
    const detailPinBtn = document.getElementById('detail-pin-btn');
    const detailToolDesc = document.getElementById('detail-tool-desc');
    const detailCommandBar = document.getElementById('detail-command-bar');
    const detailCommandTabs = document.getElementById('detail-command-tabs');
    const detailCommandDesc = document.getElementById('detail-command-desc');
    const toolFormMount = document.getElementById('tool-form-mount');
    const toolResultMount = document.getElementById('tool-result-mount');
    const detailRefreshRecordsBtn = document.getElementById('detail-refresh-records-btn');
    const detailRecentRecordsList = document.getElementById('detail-recent-records-list');

    // 工作流舱与执行账本视图
    const workflowWorkspaceMount = document.getElementById('workflow-workspace-mount');
    const recordsFilterTool = document.getElementById('records-filter-tool');
    const recordsFilterStatus = document.getElementById('records-filter-status');
    const recordsRefreshBtn = document.getElementById('records-refresh-btn');
    const recordsListMount = document.getElementById('records-list-mount');

    // --- 运行时状态 ---
    let appSettings = {};
    let defaultUserName = 'Human';
    let catalog = { tools: [], workflows: [] };
    let activeView = 'tools';
    let activeCategory = 'all';
    let searchQuery = '';
    let currentTool = null;
    let currentCommand = null;
    let activeFormController = null;
    let workflowController = null;

    const resultSurface = createToolboxResultSurface(toolResultMount, {
        api,
        onOpenRecord: (tcrId) => openRecordInspectorModal(tcrId, {
            api,
            onRefillArgs: (args) => activeFormController?.applyValues(args)
        })
    });
    window.addEventListener('pagehide', () => {
        resultSurface.dispose();
        workflowController?.dispose?.();
        prefs.flushSave();
    }, { once: true });

    // --- 主题管理 ---
    function applyTheme(themeName) {
        const isLight = themeName === 'light';
        document.body.classList.toggle('light-theme', isLight);
        themeToggleBtn.textContent = isLight ? '☀️' : '🌙';
        const hlStyle = document.getElementById('highlight-theme-style');
        if (hlStyle) {
            hlStyle.href = isLight
                ? '../vendor/atom-one-light.min.css'
                : '../vendor/atom-one-dark.min.css';
        }
    }

    // --- 窗口控制与身份切换 ---
    minimizeBtn.addEventListener('click', () => api.minimizeWindow?.());
    maximizeBtn.addEventListener('click', () => api.maximizeWindow?.());
    closeBtn.addEventListener('click', () => api.closeWindow?.());

    openPluginMgrBtn.addEventListener('click', async () => {
        const res = await api.htOpenPluginManager?.();
        if (res && !res.success) {
            showNotification(`打开插件管理器失败: ${res.error || ''}`, 'error');
        }
    });

    themeToggleBtn.addEventListener('click', () => {
        const nextTheme = document.body.classList.contains('light-theme') ? 'dark' : 'light';
        applyTheme(nextTheme);
        prefs.setThemeOverride(nextTheme);
    });

    function getActiveCallerMaid() {
        return prefs.getEffectiveCallerMaid(defaultUserName);
    }

    function syncCallerMaidDisplay() {
        const effective = getActiveCallerMaid();
        callerMaidLabel.textContent = effective;
        callerMaidInput.value = prefs.getSnapshot().callerMaid;
    }

    callerMaidBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        callerMaidPopover.classList.toggle('ht-hidden');
        if (!callerMaidPopover.classList.contains('ht-hidden')) {
            callerMaidInput.focus();
        }
    });

    document.addEventListener('click', (e) => {
        if (!callerMaidPopover.classList.contains('ht-hidden') &&
            !document.getElementById('maid-switcher-wrap').contains(e.target)) {
            callerMaidPopover.classList.add('ht-hidden');
        }
    });

    callerMaidSaveBtn.addEventListener('click', () => {
        prefs.setCallerMaid(callerMaidInput.value);
        syncCallerMaidDisplay();
        callerMaidPopover.classList.add('ht-hidden');
        if (currentTool && currentCommand) {
            mountCurrentCommandForm();
        }
        showNotification(`当前默认调用身份已设为: ${getActiveCallerMaid()}`, 'success');
    });

    callerMaidResetBtn.addEventListener('click', () => {
        prefs.setCallerMaid('');
        syncCallerMaidDisplay();
        callerMaidPopover.classList.add('ht-hidden');
        if (currentTool && currentCommand) {
            mountCurrentCommandForm();
        }
        showNotification(`已恢复跟随主设置用户名: ${defaultUserName}`, 'info');
    });

    // --- 主导航切换 ---
    async function switchMainView(viewName, { focusWorkflowId = null } = {}) {
        activeView = viewName;
        for (const btn of navTabs) {
            btn.classList.toggle('active', btn.dataset.view === viewName);
        }
        for (const [key, pane] of Object.entries(viewPanes)) {
            pane.classList.toggle('ht-hidden', key !== viewName);
        }

        if (viewName === 'workflows') {
            await ensureWorkflowWorkspaceMounted();
            if (focusWorkflowId) {
                workflowController?.selectWorkflow?.(focusWorkflowId);
            } else {
                workflowController?.refresh?.();
            }
        } else if (viewName === 'records') {
            await loadGlobalRecords();
        }
    }

    for (const btn of navTabs) {
        btn.addEventListener('click', () => switchMainView(btn.dataset.view));
    }

    // --- 分类条与工具卡片矩阵渲染 ---
    function renderCategoryStrip() {
        toolCategoryStrip.replaceChildren();
        for (const [catKey, meta] of Object.entries(CATEGORY_META)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `ht-cat-filter-btn ${activeCategory === catKey ? 'active' : ''}`;
            btn.textContent = `${meta.icon} ${meta.label}`;
            btn.addEventListener('click', () => {
                activeCategory = catKey;
                renderCategoryStrip();
                renderToolCards();
            });
            toolCategoryStrip.appendChild(btn);
        }
    }

    function matchesSearch(tool) {
        if (!searchQuery) return true;
        const q = searchQuery.toLowerCase();
        if (tool.name.toLowerCase().includes(q)) return true;
        if ((tool.displayName || '').toLowerCase().includes(q)) return true;
        if ((tool.shortDescription || '').toLowerCase().includes(q)) return true;
        return (tool.commands || []).some(cmd =>
            (cmd.commandIdentifier || '').toLowerCase().includes(q) ||
            (cmd.label || '').toLowerCase().includes(q) ||
            (cmd.shortDescription || '').toLowerCase().includes(q)
        );
    }

    function renderToolCards() {
        toolCardsGrid.replaceChildren();
        const tools = Array.isArray(catalog.tools) ? catalog.tools : [];
        const workflows = Array.isArray(catalog.workflows) ? catalog.workflows : [];

        // 若处于「全部」或「收藏置顶」，同时展示已收藏的工作流微应用快捷入口
        const pinnedWorkflowCards = workflows.filter((wf) => {
            const pinKey = `wf:${wf.id}`;
            if (!prefs.isPinned(pinKey)) return false;
            if (activeCategory !== 'all' && activeCategory !== 'favorites') return false;
            if (!searchQuery) return true;
            const q = searchQuery.toLowerCase();
            return (wf.id || '').toLowerCase().includes(q) ||
                (wf.name || '').toLowerCase().includes(q) ||
                (wf.description || '').toLowerCase().includes(q);
        });

        const filteredTools = tools
            .filter((tool) => {
                if (activeCategory === 'favorites' && !prefs.isPinned(tool.name)) return false;
                if (activeCategory !== 'all' && activeCategory !== 'favorites' && tool.category !== activeCategory) {
                    return false;
                }
                return matchesSearch(tool);
            })
            .sort((a, b) => {
                const pinA = prefs.isPinned(a.name) ? 1 : 0;
                const pinB = prefs.isPinned(b.name) ? 1 : 0;
                if (pinA !== pinB) return pinB - pinA;
                return a.name.localeCompare(b.name);
            });

        toolVisibleCount.textContent = `${filteredTools.length} 个工具`;

        for (const wf of pinnedWorkflowCards) {
            const card = document.createElement('article');
            card.className = 'ht-tool-card ht-card-workflow';
            const top = document.createElement('div');
            top.className = 'ht-card-top';

            const titleWrap = document.createElement('div');
            const h3 = document.createElement('h3');
            h3.className = 'ht-card-title';
            h3.textContent = `⚡ ${wf.name || wf.id}`;
            const sub = document.createElement('div');
            sub.className = 'ht-card-subid';
            sub.textContent = `workflow/${wf.id}`;
            titleWrap.append(h3, sub);

            const starBtn = document.createElement('button');
            starBtn.type = 'button';
            starBtn.className = 'ht-pin-star-btn pinned';
            starBtn.textContent = '★';
            starBtn.title = '取消置顶此工作流';
            starBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                prefs.togglePinned(`wf:${wf.id}`);
                renderToolCards();
            });
            top.append(titleWrap, starBtn);

            const desc = document.createElement('p');
            desc.className = 'ht-card-desc';
            desc.textContent = wf.description || '已置顶的确定性多步工作流微应用';

            const footer = document.createElement('div');
            footer.className = 'ht-card-footer';
            const stepChip = document.createElement('span');
            stepChip.className = 'ht-cat-chip';
            stepChip.textContent = `${wf.stepCount || 0} 步 DAG`;
            footer.appendChild(stepChip);

            card.append(top, desc, footer);
            card.addEventListener('click', () => switchMainView('workflows', { focusWorkflowId: wf.id }));
            toolCardsGrid.appendChild(card);
        }

        if (filteredTools.length === 0 && pinnedWorkflowCards.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ht-result-placeholder';
            empty.style.gridColumn = '1 / -1';
            empty.textContent = tools.length === 0
                ? '尚未加载到可用工具，请确认后端 VCPToolBox 已启动并点击右上角 🔄 同步。'
                : '没有匹配当前筛选条件的工具。';
            toolCardsGrid.appendChild(empty);
            return;
        }

        for (const tool of filteredTools) {
            const card = document.createElement('article');
            card.className = 'ht-tool-card';

            const top = document.createElement('div');
            top.className = 'ht-card-top';

            const titleWrap = document.createElement('div');
            const h3 = document.createElement('h3');
            h3.className = 'ht-card-title';
            h3.textContent = tool.displayName || tool.name;
            const sub = document.createElement('div');
            sub.className = 'ht-card-subid';
            sub.textContent = tool.name;
            titleWrap.append(h3, sub);

            const pinned = prefs.isPinned(tool.name);
            const starBtn = document.createElement('button');
            starBtn.type = 'button';
            starBtn.className = `ht-pin-star-btn ${pinned ? 'pinned' : ''}`;
            starBtn.textContent = pinned ? '★' : '☆';
            starBtn.title = pinned ? '取消收藏' : '收藏置顶';
            starBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                prefs.togglePinned(tool.name);
                renderToolCards();
            });

            top.append(titleWrap, starBtn);

            const desc = document.createElement('p');
            desc.className = 'ht-card-desc';
            desc.textContent = tool.shortDescription || tool.commands?.[0]?.shortDescription || '无描述';

            const footer = document.createElement('div');
            footer.className = 'ht-card-footer';

            const catChip = document.createElement('span');
            catChip.className = 'ht-cat-chip';
            catChip.textContent = formatCategoryLabel(tool.category);
            footer.appendChild(catChip);

            const cmdCount = Array.isArray(tool.commands) ? tool.commands.length : 0;
            if (cmdCount > 1) {
                const cmdChip = document.createElement('span');
                cmdChip.className = 'ht-code-chip';
                cmdChip.textContent = `${cmdCount} 个命令`;
                footer.appendChild(cmdChip);
            }

            if (tool.source === 'distributed') {
                const distChip = document.createElement('span');
                distChip.className = 'ht-meta-chip';
                distChip.textContent = '🌐 分布式';
                footer.appendChild(distChip);
            }

            card.append(top, desc, footer);
            card.addEventListener('click', () => openToolDetail(tool));
            toolCardsGrid.appendChild(card);
        }
    }

    toolSearchInput.addEventListener('input', () => {
        searchQuery = toolSearchInput.value.trim();
        renderToolCards();
    });

    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
            if (activeView === 'tools' && !deckGridView.classList.contains('ht-hidden')) {
                e.preventDefault();
                toolSearchInput.focus();
                toolSearchInput.select();
            }
        }
    });

    // --- 单个工具详情与表单执行 ---
    function syncDetailPinButton() {
        if (!currentTool) return;
        const pinned = prefs.isPinned(currentTool.name);
        detailPinBtn.textContent = pinned ? '★ 已收藏' : '☆ 收藏';
    }

    detailPinBtn.addEventListener('click', () => {
        if (!currentTool) return;
        prefs.togglePinned(currentTool.name);
        syncDetailPinButton();
        renderToolCards();
    });

    backToDeckBtn.addEventListener('click', () => {
        currentTool = null;
        currentCommand = null;
        toolDetailView.classList.add('ht-hidden');
        deckGridView.classList.remove('ht-hidden');
    });

    function openToolDetail(tool, preferredCommandId = null) {
        currentTool = tool;
        const commands = Array.isArray(tool.commands) ? tool.commands : [];
        currentCommand = commands.find(c => c.id === preferredCommandId) || commands[0] || null;

        deckGridView.classList.add('ht-hidden');
        toolDetailView.classList.remove('ht-hidden');

        detailToolTitle.textContent = tool.displayName || tool.name;
        detailToolId.textContent = tool.name;
        detailToolCategory.textContent = formatCategoryLabel(tool.category);
        detailToolDesc.textContent = tool.shortDescription || '';
        syncDetailPinButton();

        if (commands.length > 1) {
            detailCommandBar.classList.remove('ht-hidden');
            renderCommandTabs(commands);
        } else {
            detailCommandBar.classList.add('ht-hidden');
        }

        resultSurface.showPlaceholder();
        mountCurrentCommandForm();
        loadToolRecentRecords(tool.name);
    }

    function renderCommandTabs(commands) {
        detailCommandTabs.replaceChildren();
        for (const cmd of commands) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = `ht-cmd-tab ${currentCommand?.id === cmd.id ? 'active' : ''}`;
            tab.textContent = cmd.label && cmd.label !== currentTool.displayName
                ? `${cmd.label} (${cmd.commandIdentifier})`
                : cmd.commandIdentifier;
            tab.addEventListener('click', () => {
                currentCommand = cmd;
                renderCommandTabs(commands);
                mountCurrentCommandForm();
            });
            detailCommandTabs.appendChild(tab);
        }
        detailCommandDesc.textContent = currentCommand?.shortDescription || '';
    }

    function mountCurrentCommandForm() {
        if (!currentTool || !currentCommand) return;
        const draftKey = `${currentTool.name}#${currentCommand.id}`;
        const savedDraft = prefs.getDraft(draftKey);

        const cmdId = currentCommand?.commandIdentifier || '';
        const extraActions = [...createPinToDesktopAction(api, () => activeFormController, () => ({ title: `${currentTool.displayName || currentTool.name}${cmdId ? ` · ${cmdId}` : ''}`, tool: currentTool.name, ...(cmdId ? { command: cmdId } : {}) }), showNotification)];
        // 珍珠 ⑤：ComfyUIGen 专属模板与连接配置抽屉
        if (currentTool.name === 'ComfyUIGen') {
            extraActions.push({
                label: '⚙️ ComfyUI 模板与连接配置',
                alignRight: true,
                onClick: () => openComfyUISettings()
            });
        }

        activeFormController = buildSchemaForm(toolFormMount, currentCommand, {
            toolName: currentTool.name,
            category: currentTool.category,
            callerMaid: getActiveCallerMaid(),
            injectImplicitMaid: true,
            initialDraft: savedDraft,
            api,
            submitLabel: `▶ 执行 ${currentCommand.commandIdentifier || currentTool.name}`,
            extraActions,
            onDraftChange: (rawSnapshot) => {
                prefs.setDraft(draftKey, rawSnapshot);
            },
            onSubmit: async (compiledArgs) => {
                await executeCurrentTool(compiledArgs);
            }
        });
    }

    let toolExecEpoch = 0;

    async function executeCurrentTool(compiledArgs) {
        if (!currentTool || !activeFormController) return;
        const localTool = currentTool;
        const localCommand = currentCommand;
        const localFormCtrl = activeFormController;
        const myExecEpoch = ++toolExecEpoch;
        const toolName = localTool.name;
        const startedAt = performance.now();
        let tickTimer = null;

        localFormCtrl.setBusy(true, '⏳ 执行中 (0.0s)…');
        resultSurface.showLoading(`正在执行 ${toolName}…`);

        tickTimer = setInterval(() => {
            const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(1);
            localFormCtrl?.setBusy(true, `⏳ 执行中 (${elapsedSec}s)…`);
        }, 200);

        const isStillActiveContext = () => (
            myExecEpoch === toolExecEpoch &&
            currentTool === localTool &&
            currentCommand === localCommand
        );

        try {
            const resp = await api.htExecuteTool({
                toolName,
                args: compiledArgs
            });
            if (!isStillActiveContext()) return;
            const durationMs = Math.round(performance.now() - startedAt);
            const envelope = resp?.normalized || {
                ok: Boolean(resp?.success),
                status: resp?.success ? 'succeeded' : 'failed',
                text: resp?.error || JSON.stringify(resp ?? {}, null, 2),
                data: resp?.raw ?? null,
                media: [],
                meta: {}
            };
            resultSurface.renderEnvelope(envelope, { durationMs });
            loadToolRecentRecords(toolName);
        } catch (err) {
            if (!isStillActiveContext()) return;
            const durationMs = Math.round(performance.now() - startedAt);
            resultSurface.renderEnvelope({
                ok: false,
                status: 'failed',
                text: err.message,
                data: null,
                media: [],
                meta: { errorMessage: err.message }
            }, { durationMs });
        } finally {
            if (tickTimer) clearInterval(tickTimer);
            localFormCtrl?.setBusy(false);
        }
    }

    // --- 工具详情右侧近期账本 & 全局执行账本 ---
    async function loadToolRecentRecords(toolName) {
        detailRecentRecordsList.replaceChildren();
        if (typeof api.htQueryRecords !== 'function') return;
        const resp = await api.htQueryRecords({ toolName, limit: 8 });
        const records = resp?.data?.records || (Array.isArray(resp?.data) ? resp.data : []);
        if (!resp?.success || records.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ht-field-desc';
            empty.textContent = '暂无该工具的历史调用记录。';
            detailRecentRecordsList.appendChild(empty);
            return;
        }
        for (const rec of records) {
            detailRecentRecordsList.appendChild(buildRecordRow(rec, {
                compact: true,
                onRefill: (args) => activeFormController?.applyValues(args)
            }));
        }
    }

    detailRefreshRecordsBtn.addEventListener('click', () => {
        if (currentTool) loadToolRecentRecords(currentTool.name);
    });

    function buildRecordRow(rec, { compact = false, onRefill = null } = {}) {
        const row = document.createElement('div');
        row.className = 'ht-mini-record-row';

        const left = document.createElement('div');
        left.style.display = 'flex';
        left.style.alignItems = 'center';
        left.style.gap = '8px';
        left.style.flexWrap = 'wrap';

        const ok = rec.status === 'succeeded' || rec.status === 'success' || rec.ok === true;
        const dot = document.createElement('span');
        dot.textContent = ok ? '✅' : '❌';

        const idCode = document.createElement('code');
        idCode.className = 'ht-code-chip';
        idCode.textContent = rec.id;

        left.append(dot, idCode);

        if (!compact) {
            const toolTag = document.createElement('strong');
            toolTag.textContent = rec.command ? `${rec.toolName || rec.tool_name}#${rec.command}` : (rec.toolName || rec.tool_name || '-');
            left.appendChild(toolTag);
        } else if (rec.command) {
            const cmdSpan = document.createElement('span');
            cmdSpan.textContent = rec.command;
            left.appendChild(cmdSpan);
        }

        const callerName = rec.callerSignature || rec.caller || rec.maid;
        if (callerName) {
            const callerChip = document.createElement('span');
            callerChip.className = 'ht-meta-chip';
            callerChip.textContent = `👤 ${callerName}`;
            left.appendChild(callerChip);
        }

        const right = document.createElement('div');
        right.style.display = 'flex';
        right.style.alignItems = 'center';
        right.style.gap = '8px';
        right.style.color = 'var(--ht-text-muted)';

        const dur = formatDurationLabel(rec.durationMs ?? rec.duration_ms);
        if (dur) {
            const dSpan = document.createElement('span');
            dSpan.textContent = dur;
            right.appendChild(dSpan);
        }

        const ts = rec.startedAt || rec.createdAt || rec.timestamp;
        if (ts) {
            const tSpan = document.createElement('span');
            tSpan.textContent = String(ts).replace('T', ' ').slice(0, 19);
            right.appendChild(tSpan);
        }

        row.append(left, right);
        row.addEventListener('click', () => {
            openRecordInspectorModal(rec.id, { api, onRefillArgs: onRefill });
        });
        return row;
    }

    async function loadGlobalRecords() {
        recordsListMount.replaceChildren();
        const loading = document.createElement('div');
        loading.className = 'ht-result-placeholder';
        loading.textContent = '正在查询后端 SQLite 工具账本…';
        recordsListMount.appendChild(loading);

        const resp = await api.htQueryRecords?.({
            toolName: recordsFilterTool.value.trim() || undefined,
            status: recordsFilterStatus.value || undefined,
            limit: 60
        });
        recordsListMount.replaceChildren();

        const records = resp?.data?.records || (Array.isArray(resp?.data) ? resp.data : []);
        if (!resp?.success || records.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'ht-result-placeholder';
            empty.textContent = resp?.success ? '没有符合筛选条件的调用记录。' : `查询账本失败: ${resp?.error || ''}`;
            recordsListMount.appendChild(empty);
            return;
        }
        for (const rec of records) {
            recordsListMount.appendChild(buildRecordRow(rec));
        }
    }

    recordsRefreshBtn.addEventListener('click', loadGlobalRecords);
    recordsFilterStatus.addEventListener('change', loadGlobalRecords);
    recordsFilterTool.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') loadGlobalRecords();
    });

    // --- 工作流观测与调优舱按需挂载 ---
    async function ensureWorkflowWorkspaceMounted() {
        if (workflowController) return workflowController;
        try {
            const mod = await import('./renderer_modules/workflow-panel.js');
            if (typeof mod.mountWorkflowWorkspace === 'function') {
                workflowController = mod.mountWorkflowWorkspace(workflowWorkspaceMount, {
                    api,
                    prefs,
                    getCallerMaid: getActiveCallerMaid,
                    onWorkflowsChanged: () => refreshCatalog(true)
                });
                return workflowController;
            }
        } catch (err) {
            workflowWorkspaceMount.replaceChildren();
            const info = document.createElement('div');
            info.className = 'ht-result-placeholder';
            info.style.margin = 'auto';
            info.textContent = `工作流观测舱尚未就绪 (${err.message})`;
            workflowWorkspaceMount.appendChild(info);
        }
        return null;
    }

    // --- ComfyUI 专属配置抽屉（按需懒加载） ---
    let comfyUIDrawer = null;
    let comfyUILoaded = false;

    function createComfyUIDrawer() {
        const overlay = document.createElement('div');
        overlay.className = 'drawer-overlay hidden';
        overlay.addEventListener('click', closeComfyUISettings);

        const drawer = document.createElement('div');
        drawer.className = 'comfyui-drawer hidden';
        const content = document.createElement('div');
        content.id = 'comfyui-drawer-content';
        content.textContent = '正在加载 ComfyUI 配置…';
        drawer.appendChild(content);

        document.body.append(overlay, drawer);
        return { overlay, drawer, content };
    }

    async function openComfyUISettings() {
        if (!comfyUIDrawer) comfyUIDrawer = createComfyUIDrawer();
        comfyUIDrawer.overlay.classList.remove('hidden');
        comfyUIDrawer.drawer.classList.remove('hidden');

        if (!comfyUILoaded) {
            try {
                if (!window.ComfyUILoader) {
                    await new Promise((resolve, reject) => {
                        const s = document.createElement('script');
                        s.src = 'ComfyUImodules/ComfyUILoader.js';
                        s.onload = resolve;
                        s.onerror = () => reject(new Error('无法加载 ComfyUILoader.js'));
                        document.head.appendChild(s);
                    });
                }
                await window.ComfyUILoader.load();
                window.comfyUI?.createUI?.(comfyUIDrawer.content, {
                    defaultTab: 'connection',
                    onClose: closeComfyUISettings
                });
                comfyUILoaded = true;
            } catch (err) {
                comfyUIDrawer.content.textContent = `加载 ComfyUI 配置失败: ${err.message}`;
            }
        }
    }

    function closeComfyUISettings() {
        if (!comfyUIDrawer) return;
        comfyUIDrawer.overlay.classList.add('hidden');
        comfyUIDrawer.drawer.classList.add('hidden');
    }

    // --- 同步后端同源 Catalog ---
    async function refreshCatalog(forceRefresh = false) {
        refreshCatalogBtn.classList.add('spinning');
        try {
            const resp = await api.htFetchCatalog?.(forceRefresh);
            if (!resp?.success || !resp.data) {
                throw new Error(resp?.error || '未能从后端获取 /v1/human/catalog');
            }
            connectionBanner.classList.add('ht-hidden');
            catalog = {
                tools: Array.isArray(resp.data.tools) ? resp.data.tools : [],
                workflows: Array.isArray(resp.data.workflows) ? resp.data.workflows : []
            };
            navToolsCount.textContent = String(catalog.tools.length);
            navWorkflowsCount.textContent = String(catalog.workflows.length);
            renderToolCards();
            if (currentTool) {
                const updatedTool = catalog.tools.find(t => t.name === currentTool.name);
                if (updatedTool) openToolDetail(updatedTool, currentCommand?.id);
            }
        } catch (err) {
            connectionBanner.textContent = `⚠️ 无法连接 VCPToolBox 同源目录接口 (${err.message})。请确认 VChat「VCP 连接」已配置正确的服务器地址与 VcpToolKey。`;
            connectionBanner.classList.remove('ht-hidden');
            renderToolCards();
        } finally {
            refreshCatalogBtn.classList.remove('spinning');
        }
    }

    refreshCatalogBtn.addEventListener('click', () => refreshCatalog(true));

    // --- 启动引导流程 ---
    try {
        const [loadedSettings] = await Promise.all([
            typeof api.loadSettings === 'function' ? api.loadSettings() : Promise.resolve({}),
            prefs.load()
        ]);
        appSettings = loadedSettings || {};
        defaultUserName = appSettings.userName || 'Human';
        if (appSettings.maxFilenameLength) {
            setMaxFilenameLength(appSettings.maxFilenameLength);
        }
        const preferredTheme = prefs.getSnapshot().themeOverride || appSettings.theme || 'dark';
        applyTheme(preferredTheme);
        syncCallerMaidDisplay();
    } catch (err) {
        console.warn('[HumanToolBox] Initial bootstrap warning:', err);
    }

    renderCategoryStrip();
    await refreshCatalog(false);
    api.windowReady?.('human-toolbox');
});
