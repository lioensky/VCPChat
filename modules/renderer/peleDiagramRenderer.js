import {
    normalizePeleSource,
    patchMessageMermaidContent,
    repairMermaidDiagram,
} from './peleRepair.js';
import { enhanceMermaidDiagram } from './peleDiagramViewer.js';

export function createPeleDiagramRenderer({ getReferences, isDisposed, streamManager, isRenderSessionActive, hashSource }) {
    const activeMermaidRepairControllers = new Set();
    const autoRepairedMermaidKeys = new Set();

    function cancelDiagramRepairs({ resetAttempts = true } = {}) {
        for (const controller of activeMermaidRepairControllers) controller.abort();
        activeMermaidRepairControllers.clear();
        if (resetAttempts) autoRepairedMermaidKeys.clear();
    }

    async function persistRepairedMermaidInHistory({ messageId, originalCode, fixedCode, targetContext, messageDom, isAutoRepair = false }) {
        if (!messageId || !originalCode || !fixedCode) return;

        if (isDisposed()) return;

        if (messageDom?._vcpMessageModel && messageDom._vcpMessageModel.id === messageId) {
            const modelPatch = patchMessageMermaidContent(messageDom._vcpMessageModel, originalCode, fixedCode);
            if (modelPatch.updated) {
                messageDom._vcpMessageModel = modelPatch.message;
            }
        }

        const activeItem = getReferences()?.currentSelectedItemRef?.get?.();
        const activeTopicId = getReferences()?.currentTopicIdRef?.get?.();
        if (!targetContext || (activeItem?.id === targetContext.itemId && activeTopicId === targetContext.topicId)) {
            const currentHistory = [...(getReferences()?.currentChatHistoryRef?.get?.() || [])];
            const idx = currentHistory.findIndex(m => m && m.id === messageId);
            if (idx > -1) {
                const memoryPatch = patchMessageMermaidContent(currentHistory[idx], originalCode, fixedCode);
                if (memoryPatch.updated) {
                    currentHistory[idx] = memoryPatch.message;
                    getReferences().currentChatHistoryRef.set(currentHistory);
                }
            }
        }

        if (targetContext?.itemId && targetContext?.topicId && getReferences()?.historyMutationAuthority) {
            const tryMutateDisk = async () => {
                let foundInLatest = false;
                await getReferences().historyMutationAuthority.mutate({
                    itemId: targetContext.itemId,
                    itemType: targetContext.itemType || 'agent',
                    topicId: targetContext.topicId,
                    category: 'mermaid-repair',
                }, (latest) => {
                    let changed = false;
                    const next = latest.map((msg) => {
                        if (!msg || msg.id !== messageId) return msg;
                        foundInLatest = true;
                        const patch = patchMessageMermaidContent(msg, originalCode, fixedCode);
                        if (!patch.updated) return msg;
                        changed = true;
                        return patch.message;
                    });
                    return changed ? next : latest;
                });
                return foundInLatest;
            };

            try {
                const found = await tryMutateDisk();
                // Auxiliary windows may settle persistTerminal right after DOM projection.
                if (!found && isAutoRepair && !isDisposed()) {
                    await new Promise((resolve) => setTimeout(resolve, 150));
                    if (!isDisposed()) {
                        await tryMutateDisk();
                    }
                }
            } catch (error) {
                console.warn('[MessageRenderer] Failed to persist repaired Mermaid diagram:', error);
            }
        }
    }

    function renderMermaidErrorCard(el, { originalCode, errorMessage, messageId, renderSessionId, allowAutoRepair }) {
        const doc = el.ownerDocument || document;
        el.classList.add('mermaid-error');

        const header = doc.createElement('div');
        header.className = 'mermaid-error-header';

        const messageSpan = doc.createElement('span');
        messageSpan.className = 'mermaid-error-text';
        messageSpan.textContent = `Pele 图表渲染失败: ${errorMessage}`;
        header.append(messageSpan);

        const getSettings = () => getReferences()?.globalSettingsRef?.get?.() || {};
        const repairModel = String(getSettings().mermaidRepairModel || '').trim();
        const cardMessageDom = el.closest?.('.message-item');
        const cardMessageId = messageId || cardMessageDom?.dataset?.messageId || '';
        const isMessageStreaming = Boolean(
            cardMessageDom?.classList?.contains('streaming')
            || cardMessageDom?.classList?.contains('thinking')
            || (cardMessageId && streamManager?.isMessageActive?.(cardMessageId))
        );
        let repairBtn = null;
        let statusLine = null;

        const setStatusText = (text) => {
            if (!text) {
                statusLine?.remove();
                statusLine = null;
                return;
            }
            if (!statusLine) {
                statusLine = doc.createElement('div');
                statusLine.className = 'mermaid-repair-status';
                header.after(statusLine);
            }
            statusLine.textContent = text;
        };

        const runRepair = async ({ manual = false } = {}) => {
            const messageDom = el.closest?.('.message-item');
            const resolvedMessageId = messageId || messageDom?.dataset?.messageId || null;
            if (messageDom?.classList?.contains('streaming')
                || messageDom?.classList?.contains('thinking')
                || (resolvedMessageId && streamManager?.isMessageActive?.(resolvedMessageId))) {
                if (manual) {
                    getReferences()?.uiHelper?.showToastNotification?.('消息仍在生成中，请待完成后再修复图表', 'info');
                }
                return;
            }

            const liveSettings = getSettings();
            const activeModel = String(liveSettings.mermaidRepairModel || '').trim();
            if (!activeModel) {
                if (manual) {
                    repairBtn?.remove();
                    repairBtn = null;
                    const msg = '未选择图表修复模型，请先在全局设置 -> 高级功能中选择模型。';
                    setStatusText(msg);
                    getReferences()?.uiHelper?.showToastNotification?.('请先在全局设置中选择图表修复模型', 'warning');
                }
                return;
            }
            if (el._vcpMermaidRepairRunning) return;

            el._vcpMermaidRepairRunning = true;
            if (repairBtn) {
                repairBtn.disabled = true;
                repairBtn.textContent = 'AI 修复中...';
            }
            setStatusText(manual ? `正在使用 ${activeModel} 修复图表语法...` : `检测到图表语法异常，正使用 ${activeModel} 自动修复...`);

            const controller = new AbortController();
            el._vcpMermaidRepairAbort = controller;
            activeMermaidRepairControllers.add(controller);

            const selectedItem = getReferences()?.currentSelectedItemRef?.get?.();
            const topicId = getReferences()?.currentTopicIdRef?.get?.();
            const targetContext = selectedItem?.id && topicId
                ? { itemId: selectedItem.id, itemType: selectedItem.type, topicId }
                : null;

            try {
                const result = await repairMermaidDiagram({
                    code: originalCode,
                    errorMessage,
                    settings: liveSettings,
                    signal: controller.signal,
                });

                if (controller.signal.aborted || isDisposed()) return;
                if (renderSessionId !== null && renderSessionId !== undefined && !isRenderSessionActive(renderSessionId)) {
                    return;
                }

                if (result.ok) {
                    if (el.isConnected) {
                        el.classList.remove('mermaid-error');
                        el.dataset.mermaidSource = result.code;
                        el.innerHTML = result.svg;
                        enhanceMermaidDiagram(el);
                    }
                    if (resolvedMessageId) {
                        await persistRepairedMermaidInHistory({
                            messageId: resolvedMessageId,
                            originalCode,
                            fixedCode: result.code,
                            targetContext,
                            messageDom,
                            isAutoRepair: !manual,
                        });
                    }
                    return;
                }

                if (result.reason !== 'aborted') {
                    const failText = `AI 自动修复未通过：${result.error || '请点击重试'}`;
                    setStatusText(failText);
                    if (manual) {
                        getReferences()?.uiHelper?.showToastNotification?.(failText, 'warning');
                    }
                }
            } catch (unexpectedError) {
                console.error('[MessageRenderer] Unexpected Mermaid AI repair failure:', unexpectedError);
                const failText = `AI 修复失败：${unexpectedError?.message || '未知错误'}`;
                setStatusText(failText);
                if (manual) {
                    getReferences()?.uiHelper?.showToastNotification?.(failText, 'warning');
                }
            } finally {
                el._vcpMermaidRepairRunning = false;
                if (el._vcpMermaidRepairAbort === controller) {
                    el._vcpMermaidRepairAbort = null;
                }
                activeMermaidRepairControllers.delete(controller);
                if (repairBtn && el.classList.contains('mermaid-error')) {
                    repairBtn.disabled = false;
                    repairBtn.textContent = 'AI 修复';
                }
            }
        };

        if (repairModel && !isMessageStreaming) {
            repairBtn = doc.createElement('button');
            repairBtn.type = 'button';
            repairBtn.className = 'mermaid-repair-btn';
            repairBtn.textContent = 'AI 修复';
            repairBtn.title = `使用小模型 (${repairModel}) 修复图表语法`;
            repairBtn.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                void runRepair({ manual: true });
            });
            header.append(repairBtn);
        }

        const pre = doc.createElement('pre');
        pre.textContent = originalCode;
        el.replaceChildren(header, pre);

        if (allowAutoRepair && repairModel && !isMessageStreaming) {
            const dedupeKey = cardMessageId ? `${cardMessageId}::${hashSource(originalCode)}` : '';
            if (!dedupeKey || !autoRepairedMermaidKeys.has(dedupeKey)) {
                if (dedupeKey) autoRepairedMermaidKeys.add(dedupeKey);
                void runRepair({ manual: false });
            }
        }
    }

    async function renderMermaidDiagrams(container, diagramOptions = {}) {
        const window = container.ownerDocument?.defaultView || getReferences().window || globalThis;
        const placeholders = Array.from(container.querySelectorAll('.mermaid-placeholder'));
        if (placeholders.length === 0) return;

        const {
            messageId = null,
            renderSessionId = null,
            allowAutoMermaidRepair = false,
        } = diagramOptions;

        // Prepare elements for rendering
        placeholders.forEach(placeholder => {
            const code = placeholder.dataset.mermaidCode;
            if (code) {
                try {
                    // The placeholder div itself will become the mermaid container
                    let decodedCode = decodeURIComponent(code);
                    // 修复 AI 常用的“智能字符”导致的 Mermaid 语法错误
                    decodedCode = decodedCode.replace(/[—–－]/g, '--');

                    placeholder.textContent = decodedCode;
                    placeholder.classList.remove('mermaid-placeholder');
                    placeholder.classList.add('mermaid');
                    placeholder.dataset.mermaidSource = decodedCode;
                } catch (e) {
                    console.error('Failed to decode mermaid code', e);
                    placeholder.textContent = '[Mermaid code decoding error]';
                }
            }
        });

        // Get the list of actual .mermaid elements to render
        const elementsToRender = placeholders.filter(el => el.classList.contains('mermaid'));

        for (const el of elementsToRender) {
            el.classList.add('pele-diagram');
            const originalCode = el.dataset.mermaidSource || el.textContent;
            try {
                if (typeof window.pele === 'undefined' || typeof window.pele.render !== 'function') {
                    throw new Error('本地 Pele 渲染依赖未加载。');
                }
                if (originalCode.length > 100000) {
                    throw new Error('图表源码超过 100,000 字符限制。');
                }
                const { svg } = window.pele.render(originalCode);
                el.innerHTML = svg;
                enhanceMermaidDiagram(el);
            } catch (error) {
                const normalizedCode = normalizePeleSource(originalCode);
                if (normalizedCode !== originalCode && typeof window.pele?.render === 'function' && normalizedCode.length <= 100000) {
                    try {
                        const { svg } = window.pele.render(normalizedCode);
                        el.dataset.mermaidSource = normalizedCode;
                        el.innerHTML = svg;
                        enhanceMermaidDiagram(el);
                        continue;
                    } catch {
                        // Fall through to error card & opt-in AI repair using original source.
                    }
                }
                console.error("Error rendering diagram with Pele:", error);
                renderMermaidErrorCard(el, {
                    originalCode,
                    errorMessage: error.message || String(error),
                    messageId,
                    renderSessionId,
                    allowAutoRepair: allowAutoMermaidRepair === true,
                });
            }
        }
    }

    return { renderMermaidDiagrams, cancelDiagramRepairs };
}
