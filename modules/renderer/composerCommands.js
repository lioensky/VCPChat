/*
 * 主输入框对外提供的动作，登记成命令：
 *   composer.insert-text   往主输入框末尾追加一段文字
 * 侧栏的代码查看、辅助对话等只认命令 id，不再自己去 document 里找 #messageInput；
 * 「主聊天是不是还停在来源会话」这类检查也收在这里，由主输入框的主人判断。
 */
import '../ui-system/lifecycle-scope.js';
import '../shared/code-context-format.js';
import '../shared/oversize-file-modal.js';
import '../shared/source-link-helper.js';

/**
 * @param {object} options
 * @param {HTMLTextAreaElement} options.messageInput
 * @param {{ get(): any }} options.selectedItemRef
 * @param {{ get(): string|null }} options.topicIdRef
 * @param {object} [options.uiHelper]
 * @param {object} [options.chatAPI]
 * @param {{ get(): Array, append(item: object): void }} [options.attachedFilesRef]
 * @param {Function} [options.updateAttachmentPreview]
 * @param {Function} [options.getSidePaneController]
 * @returns {{ dispose(): void }}
 */
export function registerComposerCommands({
    win,
    messageInput,
    selectedItemRef,
    topicIdRef,
    uiHelper,
    chatAPI = null,
    attachedFilesRef = null,
    updateAttachmentPreview = null,
    getSidePaneController = null,
    commands = win?.VCPContributions?.commands,
}) {
    const LifecycleScope = globalThis.VCPLifecycle?.LifecycleScope;
    if (!commands || !LifecycleScope) return { dispose() {} };
    const owner = new LifecycleScope('composer-commands');

    /**
     * @param {string} text
     * @param {{ gap?: 'line'|'paragraph', expect?: { itemId?: string, topicId?: string }, focus?: boolean }} [options]
     *   gap: 'line' 换一行接上（已经以换行结尾就直接接）；'paragraph' 去掉末尾空白后空一行接上。
     *   expect: 来源会话。主聊天已经切走或正在切换时不插入，免得把内容填进别的话题。
     * @returns {{ inserted: true } | { inserted: false, reason: 'no-composer'|'item-mismatch'|'topic-mismatch'|'empty' }}
     */
    const insertText = (text, { gap = 'line', expect = null, focus = true } = {}) => {
        if (typeof text !== 'string' || !text) return { inserted: false, reason: 'empty' };
        if (!messageInput?.isConnected || messageInput.disabled) return { inserted: false, reason: 'no-composer' };
        const currentItemId = selectedItemRef?.get?.()?.id || null;
        if (expect?.itemId && currentItemId !== expect.itemId) return { inserted: false, reason: 'item-mismatch' };
        const currentTopicId = topicIdRef?.get?.() || null;
        if (expect?.topicId && currentTopicId !== expect.topicId) return { inserted: false, reason: 'topic-mismatch' };

        const current = messageInput.value || '';
        if (gap === 'paragraph') {
            const trimmed = current.trim();
            messageInput.value = trimmed ? `${trimmed}\n\n${text}` : text;
        } else {
            const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
            messageInput.value = current + separator + text;
        }
        uiHelper?.autoResizeTextarea?.(messageInput);
        const EventClass = messageInput.ownerDocument?.defaultView?.Event || globalThis.Event;
        messageInput.dispatchEvent(new EventClass('input', { bubbles: true }));
        if (focus !== false) messageInput.focus();
        return { inserted: true };
    };

    const normalizePathKey = (raw) => {
        const fn = globalThis.VCPCodeContextFormat?.normalizePathKey;
        return typeof fn === 'function' ? fn(raw) : String(raw || '').trim().toLowerCase();
    };

    const resolveActiveSideChatHandle = () => {
        const controller = typeof getSidePaneController === 'function' ? getSidePaneController() : null;
        if (!controller) return null;
        const snapshot = controller.getSnapshot?.();
        const tabs = Array.isArray(snapshot?.tabs) ? snapshot.tabs : [];
        const chatTabs = tabs.filter(tab => tab?.kind === 'chat');
        if (chatTabs.length === 0) return null;
        const preferred = chatTabs.find(tab => tab.id === snapshot.activeTabId) || chatTabs[chatTabs.length - 1];
        const handle = preferred ? controller.getTabHandle?.(preferred.id) : null;
        return handle ? { controller, tab: preferred, handle } : null;
    };

    const revealHomeChatTab = () => {
        try {
            const tabMgr = win?.topTabManager;
            if (typeof tabMgr?.setView !== 'function') return;
            const activeViewId = tabMgr.getSnapshot?.()?.activeViewId;
            if (!activeViewId || activeViewId !== 'home') {
                tabMgr.setView('home');
            }
        } catch { /* ignore top tab switch errors */ }
    };

    const resolveMainConversationTarget = () => {
        const selected = selectedItemRef?.get?.();
        const topicId = topicIdRef?.get?.();
        if (!selected?.id || !topicId || !['agent', 'group'].includes(selected.type)) {
            return null;
        }
        const title = selected.name || selected.config?.name || selected.id;
        return {
            itemId: selected.id,
            itemType: selected.type === 'group' ? 'group' : 'agent',
            topicId,
            title,
        };
    };

    /**
     * 统一接收来自 ProjectForge 施工台（跨进程 IPC）或主窗口侧栏（同进程命令）的代码上下文信封。
     */
    const acceptCodeContext = async (envelope = {}) => {
        if (!envelope || typeof envelope !== 'object') {
            return { ok: false, code: 'INVALID_ENVELOPE', error: '无效的代码上下文投递数据。' };
        }
        const kind = envelope.kind || 'code-selection';
        const targetMode = envelope.target === 'side-chat' ? 'side-chat' : 'main';
        const focusComposer = envelope.focusComposer === true;
        const items = Array.isArray(envelope.items) ? envelope.items : [];
        if (items.length === 0) {
            return { ok: false, code: 'EMPTY_ITEMS', error: '没有可投递的文件或代码片段。' };
        }

        const formatter = globalThis.VCPCodeContextFormat;
        let sideCtx = null;
        let mainTarget = null;

        if (targetMode === 'side-chat') {
            sideCtx = resolveActiveSideChatHandle();
            if (!sideCtx) {
                return { ok: false, code: 'NO_ACTIVE_SIDE_CHAT', error: '请先在主窗口右侧打开一个辅助对话（Side-Chat）标签页。' };
            }
        } else {
            mainTarget = resolveMainConversationTarget();
            if (!mainTarget) {
                return { ok: false, code: 'NO_ACTIVE_CONVERSATION', error: '请先在主窗口选择一个助手或群聊话题。' };
            }
        }

        if (kind === 'file-live-ref') {
            const api = chatAPI || win?.chatAPI || win?.electronAPI;
            if (typeof api?.resolveSourceLinks !== 'function') {
                return { ok: false, code: 'MISSING_API', error: '当前环境缺少源文件引用解析接口。' };
            }

            const existingList = targetMode === 'side-chat'
                ? (sideCtx.handle.getAttachmentFiles?.() || [])
                : (attachedFilesRef?.get?.() || []);
            const existingKeys = new Set(existingList.map(af => normalizePathKey(
                af?._fileManagerData?.sourcePath || af?._fileManagerData?.internalPath || af?.localPath || ''
            )).filter(Boolean));

            const pendingPaths = [];
            let skippedDuplicates = 0;
            let allowOversizeAll = envelope.allowOversize === true;
            for (const item of items) {
                const rawPath = item?.absPath || item?.path || item?.relPath;
                if (!rawPath) continue;
                const key = normalizePathKey(rawPath);
                if (key && existingKeys.has(key)) {
                    skippedDuplicates += 1;
                    continue;
                }
                if (key) existingKeys.add(key);
                if (item?.allowOversize === true) allowOversizeAll = true;
                pendingPaths.push(rawPath);
            }

            if (pendingPaths.length === 0) {
                const totalPending = existingList.length;
                const targetTitle = targetMode === 'side-chat'
                    ? (sideCtx.handle.getChildTarget?.()?.title || '辅助对话')
                    : mainTarget.title;
                return {
                    ok: true,
                    target: targetMode,
                    targetTitle,
                    attachedCount: 0,
                    skippedDuplicates,
                    totalPending,
                };
            }

            const childTarget = targetMode === 'side-chat' ? sideCtx.handle.getChildTarget?.() : null;
            const agentId = targetMode === 'side-chat' ? childTarget?.itemId : mainTarget.itemId;
            const topicId = targetMode === 'side-chat' ? childTarget?.topicId : mainTarget.topicId;
            const itemType = targetMode === 'side-chat' ? 'agent' : mainTarget.itemType;

            if (!agentId || !topicId) {
                return { ok: false, code: 'NO_ACTIVE_CONVERSATION', error: '目标对话尚未就绪，请稍后再试。' };
            }

            // 解析路径和选择超大文件都要等待，期间目标对话可能已经切走
            const targetChanged = () => {
                const current = targetMode === 'side-chat' ? sideCtx.handle.getChildTarget?.() : resolveMainConversationTarget();
                return owner.disposed || current?.itemId !== agentId || current?.topicId !== topicId;
            };
            const changedResult = { ok: false, code: 'TARGET_CHANGED', error: '目标对话已切换，未添加文件。' };

            const resolved = await api.resolveSourceLinks(agentId, topicId, pendingPaths, {
                linkMode: 'source',
                itemType,
                allowOversize: allowOversizeAll,
                interactiveOversize: !allowOversizeAll,
            });
            if (targetChanged()) return changedResult;
            if (resolved?.error) {
                return { ok: false, code: 'RESOLVE_ERROR', error: resolved.error };
            }

            const readyAttachments = Array.isArray(resolved?.attachments) ? [...resolved.attachments] : [];
            if (Array.isArray(resolved?.oversizeCandidates) && resolved.oversizeCandidates.length > 0) {
                const helper = globalThis.VCPSourceLinkHelper;
                const oversizeRes = helper?.resolveOversizeBatch
                    ? await helper.resolveOversizeBatch({
                        chatAPI: api,
                        agentId,
                        topicId,
                        itemType,
                        candidates: resolved.oversizeCandidates,
                        defaultLinkMode: 'source',
                        doc: messageInput?.ownerDocument || win?.document || null,
                    })
                    : { cancelled: false, attachments: [], errors: [] };
                if (targetChanged()) return changedResult;
                if (oversizeRes.cancelled && readyAttachments.length === 0) {
                    return { ok: false, code: 'CANCELLED', cancelled: true, error: '已取消发送超大文件。' };
                }
                if (Array.isArray(oversizeRes.attachments)) {
                    readyAttachments.push(...oversizeRes.attachments);
                }
            }

            if (readyAttachments.length === 0 && Array.isArray(resolved?.errors) && resolved.errors.length > 0) {
                return {
                    ok: false,
                    code: 'FILE_ERROR',
                    error: resolved.errors.map(e => e.error || e.path).join('；'),
                };
            }

            let attachedCount = 0;
            let totalPending = existingList.length;
            let targetTitle = '';

            if (targetMode === 'side-chat') {
                const res = sideCtx.handle.attachStoredFiles?.(readyAttachments) || { attached: 0, skipped: 0, total: 0 };
                attachedCount = res.attached;
                skippedDuplicates += res.skipped;
                totalPending = res.total;
                targetTitle = childTarget?.title || '辅助对话';
                if (focusComposer) {
                    revealHomeChatTab();
                    sideCtx.controller.setVisible?.(true);
                    sideCtx.controller.activateTab?.(sideCtx.tab.id);
                    sideCtx.handle.focus?.();
                }
            } else {
                const toComposer = globalThis.VCPSourceLinkHelper?.toComposerAttachment;
                for (const att of readyAttachments) {
                    const entry = typeof toComposer === 'function'
                        ? toComposer(att)
                        : {
                            file: { name: att.name, type: att.type, size: att.size },
                            localPath: att.internalPath,
                            originalName: att.name,
                            isLiveReference: att.isLiveReference === true,
                            _fileManagerData: att,
                        };
                    attachedFilesRef?.append?.(entry);
                    attachedCount += 1;
                }
                if (attachedCount > 0) {
                    updateAttachmentPreview?.();
                }
                totalPending = attachedFilesRef?.get?.()?.length ?? (existingList.length + attachedCount);
                targetTitle = mainTarget.title;
                if (focusComposer) {
                    revealHomeChatTab();
                    if (messageInput?.isConnected && !messageInput.disabled) {
                        messageInput.focus();
                    }
                }
            }

            return {
                ok: true,
                target: targetMode,
                targetTitle,
                attachedCount,
                skippedDuplicates,
                totalPending,
            };
        }

        // 代码选区 / 诊断问诊 / Diff 片段：格式化为带溯源锚点与防逃逸围栏的文本
        const blocks = [];
        for (const item of items) {
            if (kind === 'diagnostic-context' && formatter?.formatDiagnosticPrompt) {
                blocks.push(formatter.formatDiagnosticPrompt({
                    workspaceAlias: envelope.workspaceAlias || '',
                    relPath: item.relPath || item.name || '',
                    language: item.language || '',
                    diagnostic: item.diagnostic || {},
                    snippetText: item.snippetText || '',
                    startLine: item.startLine,
                    endLine: item.endLine,
                    bufferState: item.bufferState || 'clean',
                }));
            } else if (formatter?.formatCodeSnippetBlock) {
                blocks.push(formatter.formatCodeSnippetBlock({
                    workspaceAlias: envelope.workspaceAlias || '',
                    relPath: item.relPath || item.name || '',
                    startLine: item.startLine,
                    endLine: item.endLine,
                    language: item.language || '',
                    snippetText: item.snippetText || '',
                    bufferState: item.bufferState || 'clean',
                }));
            } else {
                blocks.push(`\`\`\`${item.language || ''}\n${item.snippetText || ''}\n\`\`\``);
            }
        }
        const formatted = blocks.filter(Boolean).join('\n\n');
        if (!formatted) {
            return { ok: false, code: 'EMPTY_SNIPPET', error: '代码片段内容为空。' };
        }

        if (targetMode === 'side-chat') {
            const ins = sideCtx.handle.insertText?.(formatted, { gap: 'paragraph', focus: focusComposer });
            if (!ins?.inserted) {
                return { ok: false, code: 'NO_COMPOSER', error: '辅助对话输入框当前不可用。' };
            }
            if (focusComposer) {
                revealHomeChatTab();
                sideCtx.controller.setVisible?.(true);
                sideCtx.controller.activateTab?.(sideCtx.tab.id);
                sideCtx.handle.focus?.();
            }
            return {
                ok: true,
                target: 'side-chat',
                targetTitle: sideCtx.handle.getChildTarget?.()?.title || '辅助对话',
                inserted: true,
                snippetCount: blocks.length,
            };
        }

        if (focusComposer) revealHomeChatTab();
        const ins = insertText(formatted, { gap: 'paragraph', focus: focusComposer });
        if (!ins?.inserted) {
            return { ok: false, code: 'NO_COMPOSER', error: '主聊天输入框当前不可用，请先打开一个话题。' };
        }
        return {
            ok: true,
            target: 'main',
            targetTitle: mainTarget.title,
            inserted: true,
            snippetCount: blocks.length,
        };
    };

    if (commands.get('composer.insert-text')) {
        console.warn('[Composer] command composer.insert-text is already registered');
    } else {
        commands.register({ id: 'composer.insert-text', title: '插入到主输入框', handler: insertText }, { owner, ownerId: 'main-composer' });
    }
    if (commands.get('composer.accept-code-context')) {
        console.warn('[Composer] command composer.accept-code-context is already registered');
    } else {
        commands.register({ id: 'composer.accept-code-context', title: '接收代码上下文', handler: acceptCodeContext }, { owner, ownerId: 'main-composer' });
    }
    return Object.freeze({ dispose: () => owner.dispose('composer-disposed') });
}
