/**
 * 输入框内的推理强度选择，位于模型选择器右侧。
 * 与模型一样写在当前 Agent 的配置里（reasoningEffort），并绑定选择时的模型，规则见 modules/chat/reasoningEffort.js。
 * 档位来自模型列表（/v1/models 每行的 reasoning_levels）；列表没给档位的模型只能选“默认”，即不发送参数。
 */
import { mountMenu } from '../uiux/generated/primitives/menu.js';
import {
    REASONING_EFFORT_LEVELS,
    createReasoningLevelCatalog,
    reasoningEffortAfterModelChange,
    reasoningEffortFor,
} from '../chat/reasoningEffort.js';

const STYLE_ID = 'vcp-composer-reasoning-effort-style';
const DEFAULT_ID = 'default';
const NO_LEVELS_NOTE = '模型列表未提供此模型的推理档位';
// 菜单列表边框 1px + 紧凑内边距 2px + 菜单项内边距 7px：按钮左内边距取同样的 10px，档名与“推理”二字左端对齐。
const CSS = `
.vcp-reasoning-effort { position: relative; display: inline-flex; flex: 0 0 auto; margin-right: 2px; }
.vcp-reasoning-effort[hidden] { display: none !important; }
.vcp-reasoning-effort .vcp-uiux-menu-list { min-width: 0; width: max-content; }
.vcp-reasoning-effort-trigger {
    display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 4px 4px 4px 10px;
    border: 0; border-radius: 8px; background: transparent; cursor: pointer; white-space: nowrap;
    color: var(--vcp-ui-text-2, #a7afb1); font: inherit; font-size: 13px; line-height: 20px;
}
.vcp-reasoning-effort-trigger:hover, .vcp-reasoning-effort-trigger[aria-expanded="true"] {
    background: var(--vcp-ui-interactive-hover, rgba(127,127,127,.16)); color: var(--vcp-ui-text-0, currentColor);
}
`;

const rowsOf = models => (Array.isArray(models) ? models : models?.data || models?.models || []);

export function mountComposerReasoningEffort({
    electronAPI,
    selectedItemRef,
    modelSelect,
    chatManager = null,
    LifecycleScope = globalThis.VCPLifecycle?.LifecycleScope,
    catalog = createReasoningLevelCatalog(),
    notify = (message, type) => window.uiHelperFunctions?.showToastNotification?.(message, type),
} = {}) {
    const inert = { refresh() {}, patchForModel: () => ({}), dispose() {} };
    if (!electronAPI?.saveAgentConfig || !selectedItemRef || !modelSelect?.parentNode || !LifecycleScope) return inert;
    const doc = modelSelect.ownerDocument;
    const scope = new LifecycleScope('composer-reasoning-effort');
    let disposed = false;

    if (!doc.getElementById(STYLE_ID)) {
        const style = doc.createElement('style');
        style.id = STYLE_ID;
        style.textContent = CSS;
        doc.head.appendChild(style);
    }

    const wrap = doc.createElement('div');
    wrap.className = 'vcp-reasoning-effort';
    wrap.hidden = true;
    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.className = 'vcp-reasoning-effort-trigger';
    const valueEl = doc.createElement('span');
    valueEl.className = 'vcp-reasoning-effort-label';
    const chevron = doc.createElement('span');
    chevron.className = 'vcp-ui-icon';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = 'chevron-down';
    trigger.append(valueEl, chevron);
    wrap.appendChild(trigger);
    modelSelect.after(wrap);

    const currentAgent = () => {
        const item = selectedItemRef.get?.() || null;
        return item && item.type === 'agent' && item.id ? item : null;
    };
    const configOf = item => item?.config || item || {};
    const modelOf = item => String(configOf(item).model || '').trim();

    // Menu 原语挂载后选项不可改：所用模型或它的档位变了就卸掉重挂。
    let menu = null;
    let menuScope = null;
    let menuKey = null;
    let menuReady = Promise.resolve();

    const rebuildMenu = (item) => {
        const model = modelOf(item);
        const levels = catalog.levelsFor(model);
        const key = JSON.stringify([model, levels.map(level => level.id)]);
        if (key === menuKey) return menuReady;
        menuKey = key;
        const previous = menuScope;
        menu = null;
        menuScope = null;
        menuReady = menuReady.then(async () => {
            await previous?.dispose('reasoning-effort-options-changed');
            if (disposed || key !== menuKey) return;
            menuScope = scope.child('reasoning-effort-menu');
            menu = mountMenu(trigger, {
                items: levels.length
                    ? [{ id: DEFAULT_ID, label: '默认' }, ...levels.map(level => ({ id: level.id, label: level.label }))]
                    : [{ type: 'label', text: NO_LEVELS_NOTE }, { id: DEFAULT_ID, label: '默认' }],
                selectedId: reasoningEffortFor(configOf(item)) || DEFAULT_ID,
                side: 'top',
                compact: true,
                onSelect: id => {
                    menu?.setOpen(false);
                    void choose(id);
                },
            }, menuScope);
        });
        return menuReady;
    };

    const refresh = () => {
        if (disposed) return;
        const item = currentAgent();
        wrap.hidden = !item || modelSelect.hidden;
        if (wrap.hidden) {
            menu?.setOpen(false);
            return;
        }
        const level = reasoningEffortFor(configOf(item));
        const label = REASONING_EFFORT_LEVELS.find(entry => entry.id === level)?.label || '默认';
        valueEl.textContent = `推理 ${label}`;
        trigger.setAttribute('aria-label', `推理强度：${label}`);
        void rebuildMenu(item).then(() => menu?.setSelected(level || DEFAULT_ID));
    };

    const applyLocally = (agentId, patch) => {
        window.itemListManager?.updateLoadedItemConfig?.(agentId, 'agent', patch);
        const latest = currentAgent();
        if (latest?.id !== agentId) return;
        const next = { ...latest, ...(latest.config ? { config: { ...latest.config, ...patch } } : patch) };
        selectedItemRef.set?.(next);
    };

    let saving = Promise.resolve();
    function choose(id) {
        const item = currentAgent();
        if (disposed || !item) return saving;
        const model = modelOf(item);
        const levels = catalog.levelsFor(model);
        if (id !== DEFAULT_ID && !levels.some(level => level.id === id)) return saving;
        const value = id === DEFAULT_ID ? null : { model, level: id };
        if ((reasoningEffortFor(configOf(item)) || DEFAULT_ID) === id) return saving;
        const patch = { reasoningEffort: value };
        saving = saving.then(async () => {
            try {
                const result = await electronAPI.saveAgentConfig(item.id, patch);
                if (!result?.success) throw new Error(result?.error || 'save-failed');
                if (!disposed) applyLocally(item.id, patch);
            } catch (error) {
                console.error('[ComposerReasoningEffort] 保存推理强度失败:', error);
                if (!disposed) notify?.(`保存推理强度失败: ${error.message || error}`, 'error');
            } finally {
                refresh();
            }
        });
        return saving;
    }

    scope.listen(trigger, 'click', async () => {
        const item = currentAgent();
        if (!item) return;
        const wasOpen = menu?.open;
        await rebuildMenu(item);
        menu?.setOpen(!wasOpen);
    });

    // 模型列表：启动时主进程在后台拉取，窗口读到的缓存可能是空的；每次 models-updated 都重记一遍，缓存为空时主动刷新一次。
    const learn = models => {
        if (disposed) return false;
        const learned = catalog.learn(models);
        refresh();
        return learned;
    };
    const stopModelsUpdated = electronAPI.onModelsUpdated?.(learn);
    const ready = (async () => {
        try {
            if (learn(rowsOf(await electronAPI.getCachedModels?.()))) return;
            if (disposed || typeof electronAPI.refreshModels !== 'function') return;
            const refreshed = await electronAPI.refreshModels();
            learn(rowsOf(refreshed?.models ?? await electronAPI.getCachedModels?.()));
        } catch (error) {
            console.warn('[ComposerReasoningEffort] 获取模型列表失败', error);
        }
    })();

    // 模型选择器显隐（切换 Agent）、换模型时它的按钮会变；同模型的 Agent 之间切换另由选择事件补上。
    const scheduleRefresh = () => {
        if (disposed) return;
        refresh();
        setTimeout(refresh, 200);
    };
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(refresh) : null;
    observer?.observe(modelSelect, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
    const offSelectionChange = chatManager?.onSelectionChange?.(scheduleRefresh) || null;
    doc.addEventListener('vcp-settings-surface-updated', scheduleRefresh);
    refresh();

    return {
        ready,
        refresh,
        choose,
        /** 供模型选择器换模型时一起保存：新模型支持当前档位就带过去，否则回到默认。 */
        patchForModel(agentId, modelId) {
            const item = currentAgent();
            if (!item || item.id !== agentId) return {};
            return reasoningEffortAfterModelChange(configOf(item), modelId, catalog.levelsFor(modelId)) || {};
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            if (typeof stopModelsUpdated === 'function') stopModelsUpdated();
            else stopModelsUpdated?.dispose?.();
            offSelectionChange?.();
            observer?.disconnect();
            doc.removeEventListener('vcp-settings-surface-updated', scheduleRefresh);
            void scope.dispose('composer-reasoning-effort-disposed').finally(() => wrap.remove());
        },
    };
}
