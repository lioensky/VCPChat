import { reconcileEditedAssistantSegments } from '../chat/hostedToolHistory.js';
import { identifyToolCard, removeToolCard, toolCardRevision } from './toolCardHistoryEdit.js';
// modules/renderer/messageContextMenu.js
import { effectiveContextHistory, isContextCheckpoint } from '../chat/contextCompactionState.js';
import { joinAgentTopicHistoryPath } from '../chat/chatContextPipeline.js';
import { extractCopyableMessageText } from '../shared/messagePlainText.mjs';
import { createMessageEditAttachmentSession } from './messageEditAttachmentBar.js';
import { ingestPickedFiles, ingestSystemClipboardAsAttachment } from './attachmentIngestPipeline.js';

/** Creates one context-menu state owner for one MessageRenderer instance. */
export function createMessageContextMenu() {
let mainRefs = {};
let contextMenuDependencies = {};
let ownerDocument = null;
let ownerWindow = null;

/**
 * Initializes the context menu module with necessary references and dependencies.
 * @param {object} refs - Core references (electronAPI, uiHelper, etc.).
 * @param {object} dependencies - Functions from other modules (e.g., from messageRenderer).
 */
function initializeContextMenu(refs, dependencies) {
    ownerDocument?.removeEventListener('click', closeContextMenuOnClickOutside, true);
    mainRefs = refs;
    contextMenuDependencies = dependencies;
    ownerDocument = refs.chatMessagesDiv?.ownerDocument || document;
    ownerWindow = ownerDocument.defaultView || window;

    // 防止重复初始化时叠加全局点击监听，造成右键菜单关闭逻辑重复触发
    ownerDocument.addEventListener('click', closeContextMenuOnClickOutside, true);
}

function closeContextMenu() {
    const existingMenu = ownerDocument?.getElementById('chatContextMenu');
    if (existingMenu) {
        existingMenu.remove();
    }
}

// Separate closer for topic context menu to avoid interference
function closeTopicContextMenu() {
    const existingMenu = ownerDocument?.getElementById('topicContextMenu');
    if (existingMenu) existingMenu.remove();
}

function closeContextMenuOnClickOutside(event) {
    const menu = ownerDocument?.getElementById('chatContextMenu');
    if (menu && !menu.contains(event.target)) {
        closeContextMenu();
    }
    const topicMenu = ownerDocument?.getElementById('topicContextMenu');
    if (topicMenu && !topicMenu.contains(event.target)) {
        closeTopicContextMenu();
    }
}

function showContextMenu(event, messageItem, message) {
    closeContextMenu();
    closeTopicContextMenu();

    const { electronAPI, uiHelper } = mainRefs;
    const currentChatHistoryArray = mainRefs.currentChatHistoryRef.get();
    const currentSelectedItemVal = mainRefs.currentSelectedItemRef.get();
    const currentTopicIdVal = mainRefs.currentTopicIdRef.get();

    const menu = ownerDocument.createElement('div');
    menu.id = 'chatContextMenu';
    menu.classList.add('context-menu');

    const activeSel = ownerWindow?.getSelection ? ownerWindow.getSelection() : null;
    let selectedTextSnapshot = '';
    if (activeSel && !activeSel.isCollapsed && activeSel.rangeCount > 0) {
        try {
            const range = activeSel.getRangeAt(0);
            if (messageItem.contains(range.commonAncestorContainer) || messageItem.contains(range.startContainer)) {
                selectedTextSnapshot = activeSel.toString().trim();
            }
        } catch {
            // ignore range errors
        }
    }

    const isThinkingOrStreaming = message.isThinking || messageItem.classList.contains('streaming');
    const isError = message.finishReason === 'error';

    const createInterruptGroupQueueOption = () => {
        if (currentSelectedItemVal.type !== 'group') return null;
        const interruptGroupQueueOption = ownerDocument.createElement('div');
        interruptGroupQueueOption.classList.add('context-menu-item', 'danger-item');
        interruptGroupQueueOption.innerHTML = `<i class="fas fa-stop"></i> 中止群聊`;
        interruptGroupQueueOption.onclick = async () => {
            closeContextMenu();

            if (!currentSelectedItemVal.id || !currentTopicIdVal) {
                uiHelper.showToastNotification('无法中止群聊队列：群组或话题上下文不完整。', 'error');
                return;
            }

            // 只停后续：当前回复说完，这一轮余下的发言取消。带上窗口看着的这一轮，迟到的停止不动后来的一轮。
            try {
                const round = ownerWindow?.chatCoreClient?.roundOf?.({
                    itemType: 'group', itemId: currentSelectedItemVal.id, topicId: currentTopicIdVal,
                })?.id;
                const result = await mainRefs.electronAPI.chatCoreCommand('stop', {
                    topic: { ownerType: 'group', ownerId: currentSelectedItemVal.id, topicId: currentTopicIdVal },
                    scope: 'round',
                    ...(round ? { round } : {}),
                });
                if (!result?.success) throw new Error(result?.error || result?.code || '未知错误');
                uiHelper.showToastNotification('已停止本轮后续发言。', 'success');
            } catch (error) {
                uiHelper.showToastNotification(`中止群聊失败：${error.message}`, 'error');
            }
        };
        return interruptGroupQueueOption;
    };

    if (isThinkingOrStreaming) {
        const interruptOption = ownerDocument.createElement('div');
        interruptOption.classList.add('context-menu-item', 'danger-item');
        interruptOption.innerHTML = `<i class="fas fa-stop-circle"></i> 中止回复`;
        interruptOption.onclick = async () => {
            closeContextMenu();
            const { electronAPI, uiHelper } = mainRefs;
            const activeMessageId = message.id;

            if (!activeMessageId) return;

            // 停止交给聊天核心：保留已收到的内容，排队中的消息退回输入框。群聊同时清空这一轮余下的发言。
            const topic = message.isGroupMessage ? {
                ownerType: 'group',
                ownerId: message.context?.groupId || message.groupId || currentSelectedItemVal.id,
                topicId: message.context?.topicId || message.topicId || currentTopicIdVal,
            } : {
                ownerType: 'agent',
                ownerId: message.context?.agentId || message.agentId || currentSelectedItemVal.id,
                topicId: message.context?.topicId || message.topicId || currentTopicIdVal,
            };
            try {
                // 带上点的这条回复的标识：停止到达核心时它若已经结束，不会误停话题里的下一条回复（群聊里是下一位成员）。
                const result = await electronAPI.chatCoreCommand('stop', { topic, reply: activeMessageId });
                if (!result?.success) throw new Error(result?.error || result?.code || '未知错误');
            } catch (error) {
                uiHelper.showToastNotification(`中止未确认：${error.message}`, 'error');
            }
        };
        menu.appendChild(interruptOption);

        const interruptGroupQueueOption = createInterruptGroupQueueOption();
        if (interruptGroupQueueOption) {
            menu.appendChild(interruptGroupQueueOption);
        }
    }

    const createDeleteToolCardOption = (toolCard) => {
        if (!toolCard) return null;
        const { hashToolCard, isMessageActive, updateMessageContent } = contextMenuDependencies;
        const { historyMutationAuthority } = mainRefs;
        const itemId = currentSelectedItemVal?.id;
        const itemType = currentSelectedItemVal?.type;
        const topicId = currentTopicIdVal;
        const revision = toolCardRevision(message);
        const scopeIsCurrent = () => {
            const active = mainRefs.currentSelectedItemRef?.get();
            return active?.id === itemId && active?.type === itemType && mainRefs.currentTopicIdRef?.get() === topicId;
        };
        const isEditable = () => scopeIsCurrent() && messageItem.isConnected
            && !['streaming', 'thinking', 'message-item-editing'].some(state => messageItem.classList.contains(state))
            && !isMessageActive?.(message.id);
        const displayIsCurrent = () => toolCardRevision(messageItem._vcpMessageModel) === revision;
        const result = toolCard.kind === 'result';
        const option = ownerDocument.createElement('div');
        option.classList.add('context-menu-item', 'danger-item');
        option.innerHTML = `<i class="fas fa-eraser" aria-hidden="true"></i> ${result ? '仅删结果' : '仅删工具'}`;
        option.title = result ? '仅删除此工具结果（保留工具调用及其他结果）' : '仅删除此工具调用（保留工具结果；不会撤销工具已执行的操作）';
        option.addEventListener('click', async () => {
            closeContextMenu();
            try {
                if (!itemId || !topicId || !historyMutationAuthority || !hashToolCard || !updateMessageContent) {
                    throw new Error('当前会话不支持工具卡删除');
                }
                if (!isEditable() || !displayIsCurrent()) throw new Error('消息已变化，请重新打开菜单');
                const commit = await historyMutationAuthority.mutate({ itemId, itemType, topicId, category: 'tool-card-delete' }, history => {
                    const index = history.findIndex(entry => entry?.id === message.id);
                    if (!isEditable() || index < 0 || toolCardRevision(history[index]) !== revision) {
                        throw new Error('消息已变化，请重新打开菜单');
                    }
                    const replacement = removeToolCard(history[index], toolCard, hashToolCard);
                    if (!replacement) throw new Error('无法唯一定位这张卡片，未删除任何内容');
                    const next = history.slice();
                    next[index] = { ...replacement, updatedAt: Date.now() };
                    return next;
                });
                if (!scopeIsCurrent()) return;
                const saved = commit.history.find(entry => entry?.id === message.id);
                mainRefs.currentChatHistoryRef.set([...commit.history]);
                if (saved && messageItem.isConnected) messageItem._vcpMessageModel = saved;
                if (saved) updateMessageContent(message.id, saved.content);
                uiHelper?.showToastNotification?.(result ? '已删除此工具结果' : '已删除此工具调用', 'success');
            } catch (error) {
                uiHelper?.showToastNotification?.(error.message, 'warning');
            }
        });
        return option;
    };

    // For non-thinking/non-streaming messages (including errors and completed messages)
    if (!isThinkingOrStreaming) {
        const isEditing = messageItem.classList.contains('message-item-editing');
        const textarea = isEditing ? messageItem.querySelector('.message-edit-textarea') : null;

        if (!isEditing) {
            const editOption = ownerDocument.createElement('div');
            editOption.classList.add('context-menu-item');
            editOption.innerHTML = `<i class="fas fa-edit"></i> 编辑消息`;
            editOption.onclick = () => {
                toggleEditMode(messageItem, message);
                closeContextMenu();
            };
            menu.appendChild(editOption);

            const liveMessage = (message.id && Array.isArray(currentChatHistoryArray)
                ? currentChatHistoryArray.find(entry => entry?.id === message.id)
                : null) || messageItem._vcpMessageModel || message;
            const isMutatingLocked = messageItem.dataset?.vcpAttachmentSorting === 'true'
                || Boolean(contextMenuDependencies.isMessageActive?.(message.id))
                || Boolean(mainRefs.messageCommands?.isMessageAttachmentLocked?.(message.id)?.locked);
            const insertAttachmentsCmd = mainRefs.messageCommands?.insertAttachmentsToMessage;
            if (liveMessage?.role === 'user'
                && !isMutatingLocked
                && !isContextCheckpoint(liveMessage)
                && message.id
                && typeof insertAttachmentsCmd === 'function') {
                const addAttOption = ownerDocument.createElement('div');
                addAttOption.classList.add('context-menu-item');
                addAttOption.dataset.contextAction = 'add-message-attachments';
                addAttOption.title = '为本条消息增添新附件（按住 Alt 或 Shift 点击可以源文件实时链路引用）';
                addAttOption.innerHTML = '<i class="fas fa-paperclip" aria-hidden="true"></i> 添加附件';
                addAttOption.onclick = async (clickEvt) => {
                    const linkMode = (clickEvt?.altKey || clickEvt?.shiftKey) ? 'source' : 'default';
                    closeContextMenu();
                    const picked = await ingestPickedFiles({
                        linkMode,
                        chatAPI: electronAPI,
                        agentId: currentSelectedItemVal?.id,
                        topicId: currentTopicIdVal,
                        itemType: currentSelectedItemVal?.type || 'agent',
                        doc: ownerDocument,
                        onItemError: err => uiHelper?.showToastNotification?.(
                            `处理文件 ${err?.name || ''} 失败: ${err?.error || '未知错误'}`,
                            'error'
                        ),
                    });
                    if (picked?.error) {
                        uiHelper?.showToastNotification?.(`选择文件失败: ${picked.error}`, 'error');
                        return;
                    }
                    if (Array.isArray(picked?.attachments) && picked.attachments.length > 0) {
                        await insertAttachmentsCmd(message.id, picked.attachments, { preserveUid: false });
                    }
                };
                menu.appendChild(addAttOption);

                const pasteAttOption = ownerDocument.createElement('div');
                pasteAttOption.classList.add('context-menu-item');
                pasteAttOption.dataset.contextAction = 'paste-clipboard-attachment';
                pasteAttOption.title = '将系统剪贴板中的图片或文本直接作为附件追加到本条消息';
                pasteAttOption.innerHTML = '<i class="fas fa-paste" aria-hidden="true"></i> 剪贴板粘贴';
                pasteAttOption.onclick = async () => {
                    closeContextMenu();
                    const pasted = await ingestSystemClipboardAsAttachment({
                        chatAPI: electronAPI,
                        agentId: currentSelectedItemVal?.id,
                        topicId: currentTopicIdVal,
                    });
                    if (pasted?.empty) {
                        uiHelper?.showToastNotification?.('剪贴板中没有可转为附件的图片或文本', 'info');
                        return;
                    }
                    if (pasted?.error) {
                        uiHelper?.showToastNotification?.(`读取剪贴板失败: ${pasted.error}`, 'error');
                        return;
                    }
                    if (Array.isArray(pasted?.attachments) && pasted.attachments.length > 0) {
                        await insertAttachmentsCmd(message.id, pasted.attachments, { preserveUid: false });
                    }
                };
                menu.appendChild(pasteAttOption);
            }
            const visibilityInspection = (!isMutatingLocked && message.id && typeof contextMenuDependencies.inspectMessageContextVisibility === 'function')
                ? contextMenuDependencies.inspectMessageContextVisibility(liveMessage)
                : null;
            if (visibilityInspection?.action && typeof contextMenuDependencies.setMessageContextItemsVisibility === 'function') {
                const { targetHidden, label, icon, title } = visibilityInspection.action;
                const batchVisibilityOption = ownerDocument.createElement('div');
                batchVisibilityOption.classList.add('context-menu-item');
                batchVisibilityOption.dataset.contextAction = targetHidden ? 'batch-hide-context-items' : 'batch-show-context-items';
                batchVisibilityOption.title = title;
                batchVisibilityOption.innerHTML = `<i class="fas ${icon}" aria-hidden="true"></i> ${label}`;
                batchVisibilityOption.onclick = async () => {
                    closeContextMenu();
                    await contextMenuDependencies.setMessageContextItemsVisibility(messageItem, targetHidden);
                };
                menu.appendChild(batchVisibilityOption);
            }
        }

        if (currentSelectedItemVal.type === 'agent' && contextMenuDependencies.compactContext) {
            const compactOption = ownerDocument.createElement('div');
            compactOption.className = 'context-menu-item';
            compactOption.innerHTML = '<i class="fas fa-compress-alt" aria-hidden="true"></i> 压缩前文';
            compactOption.title = '压缩截至本楼层（含本条）的前文，在本楼层后插入压缩点，后续消息保持不变';
            compactOption.onclick = async () => {
                closeContextMenu();
                try {
                    if (!message.id) throw new Error('该楼层缺少消息标识，无法定位压缩点');
                    await contextMenuDependencies.compactContext({
                        scope: { itemId: currentSelectedItemVal.id, itemType: currentSelectedItemVal.type, topicId: currentTopicIdVal },
                        throughMessageId: message.id,
                    });
                }
                catch (error) {
                    uiHelper.showToastNotification(`压缩失败：${error.message}`, 'error');
                    if (error.compactionDiagnostic && typeof electronAPI?.openTextInNewWindow === 'function') {
                        try {
                            await electronAPI.openTextInNewWindow(
                                error.compactionDiagnostic,
                                '上下文压缩失败：模型返回原文',
                                ownerDocument.body.classList.contains('light-theme') ? 'light' : 'dark'
                            );
                        } catch (diagnosticError) {
                            console.error('[ContextCompaction] Failed to open response diagnostic:', diagnosticError);
                        }
                    }
                }
            };
            menu.appendChild(compactOption);
        }
        const copyOption = ownerDocument.createElement('div');
        copyOption.classList.add('context-menu-item');
        copyOption.innerHTML = `<i class="fas fa-copy"></i> 复制文本`;
        copyOption.onclick = async () => {
            const { uiHelper } = mainRefs;
            const contentDiv = messageItem.querySelector('.md-content');
            const textToCopy = extractCopyableMessageText({
                contentElement: contentDiv,
                rawContent: message.content
            });

            closeContextMenu();
            try {
                await navigator.clipboard.writeText(textToCopy);
                uiHelper.showToastNotification("已复制渲染后的文本。", "success");
            } catch (error) {
                console.error('[MessageContextMenu] Copy failed:', error);
                uiHelper.showToastNotification("复制失败，请重试。", "error");
            }
        };
        menu.appendChild(copyOption);
        const ownerCommands = ownerWindow?.VCPContributions?.commands;
        for (const command of ownerCommands?.list(entry => entry.id.startsWith('message-menu.') && entry.label) || []) {
            const option = ownerDocument.createElement('div');
            option.classList.add('context-menu-item');
            const icon = ownerDocument.createElement('i');
            icon.className = /^[\w -]+$/.test(command.icon || '') ? command.icon : 'fas fa-puzzle-piece';
            option.append(icon, ` ${command.label}`);
            option.onclick = () => { closeContextMenu(); command.handler({ message, messageItem }); };
            menu.appendChild(option);
        }

        if (isEditing && textarea) {
            const cutOption = ownerDocument.createElement('div');
            cutOption.classList.add('context-menu-item');
            cutOption.innerHTML = `<i class="fas fa-cut"></i> 剪切文本`;
            cutOption.onclick = () => {
                textarea.focus(); ownerDocument.execCommand('cut'); closeContextMenu();
            };
            menu.appendChild(cutOption);

            const pasteOption = ownerDocument.createElement('div');
            pasteOption.classList.add('context-menu-item');
            pasteOption.innerHTML = `<i class="fas fa-paste"></i> 粘贴文本`;
            pasteOption.onclick = async () => {
                textarea.focus();
                try {
                    const text = await electronAPI.readTextFromClipboard();
                    if (text) {
                        const start = textarea.selectionStart; const end = textarea.selectionEnd;
                        textarea.value = textarea.value.substring(0, start) + text + textarea.value.substring(end);
                        textarea.selectionStart = textarea.selectionEnd = start + text.length;
                        textarea.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
                    }
                } catch (err) { console.error('Failed to paste text:', err); }
                closeContextMenu();
            };
            menu.appendChild(pasteOption);
        }

        if (currentSelectedItemVal.type === 'agent' || currentSelectedItemVal.type === 'group') {
            const createBranchOption = ownerDocument.createElement('div');
            createBranchOption.classList.add('context-menu-item');
            createBranchOption.innerHTML = `<i class="fas fa-code-branch"></i> 创建分支`;
            createBranchOption.onclick = () => {
                if (typeof mainRefs.handleCreateBranch === 'function') {
                     mainRefs.handleCreateBranch(message);
                }
                closeContextMenu();
            };
            menu.appendChild(createBranchOption);
        }

        if (currentSelectedItemVal.type === 'agent' && typeof ownerWindow?.openSideChatWithSelection === 'function') {
            const sideChatOption = ownerDocument.createElement('div');
            sideChatOption.classList.add('context-menu-item');
            sideChatOption.innerHTML = `<i class="fas fa-columns"></i> 侧栏提问`;
            sideChatOption.onclick = async () => {
                closeContextMenu();
                if (typeof ownerWindow?.openSideChatWithSelection === 'function') {
                    await ownerWindow.openSideChatWithSelection({
                        messageItem,
                        message,
                        selectedText: selectedTextSnapshot || null
                    });
                }
            };
            menu.appendChild(sideChatOption);
        }

        const forwardOption = ownerDocument.createElement('div');
        forwardOption.classList.add('context-menu-item');
        forwardOption.innerHTML = `<i class="fas fa-share"></i> 转发消息`;
        forwardOption.onclick = () => {
            if (contextMenuDependencies.showForwardModal && typeof contextMenuDependencies.showForwardModal === 'function') {
                contextMenuDependencies.showForwardModal(message);
            }
            closeContextMenu();
        };
        menu.appendChild(forwardOption);

        // Add "Read Aloud" option for assistant messages
        if (message.role === 'assistant') {
            const readAloudOption = ownerDocument.createElement('div');
            readAloudOption.classList.add('context-menu-item', 'context-menu-item-speak');
            readAloudOption.innerHTML = `<i class="fas fa-volume-up"></i> 朗读气泡`;
            readAloudOption.onclick = async () => {
                // **关键修复：在发送请求前，确保音频上下文已激活**
                if (typeof contextMenuDependencies.ensureAudioContext === 'function') {
                    contextMenuDependencies.ensureAudioContext();
                }

                const agentId = message.agentId || currentSelectedItemVal.id;
                if (!agentId) {
                    uiHelper.showToastNotification("无法确定Agent身份，无法朗读。", "error");
                    closeContextMenu();
                    return;
                }

                try {
                    const agentConfig = await electronAPI.getAgentConfig(agentId);

                    // 检查是否获取配置失败
                    if (agentConfig && agentConfig.error) {
                        console.error('[MessageContextMenu] Failed to get agent config for TTS:', agentConfig.error);
                        uiHelper.showToastNotification('获取Agent配置失败，无法朗读。', 'error');
                        closeContextMenu();
                        return;
                    }

                    if (agentConfig && agentConfig.ttsVoicePrimary) {
                        const contentDiv = messageItem.querySelector('.md-content');
                        const textToRead = contextMenuDependencies.extractSpeakableTextFromContentElement
                            ? contextMenuDependencies.extractSpeakableTextFromContentElement(contentDiv)
                            : '';

                        if (textToRead.trim()) {
                            // Pass bilingual TTS settings
                            electronAPI.sovitsSpeak({
                                text: textToRead,
                                voice: agentConfig.ttsVoicePrimary, // Legacy 'voice' is now primary
                                speed: agentConfig.ttsSpeed || 1.0,
                                msgId: message.id,
                                ttsRegex: agentConfig.ttsRegexPrimary, // Legacy 'ttsRegex' is now primary
                                directorPrompts: agentConfig.ttsDirectorPrompts,
                                // New bilingual fields
                                voiceSecondary: agentConfig.ttsVoiceSecondary,
                                ttsRegexSecondary: agentConfig.ttsRegexSecondary
                            });
                        } else {
                            uiHelper.showToastNotification("此消息没有可朗读的文本内容。", "info");
                        }
                    } else {
                        uiHelper.showToastNotification("此Agent未配置语音模型。", "warning");
                    }
                } catch (error) {
                    console.error("获取Agent配置以进行朗读时出错:", error);
                    uiHelper.showToastNotification("获取Agent配置失败。", "error");
                }
                closeContextMenu();
            };
            menu.appendChild(readAloudOption);
        }

        const readModeOption = ownerDocument.createElement('div');
        readModeOption.classList.add('context-menu-item', 'info-item');
        readModeOption.innerHTML = `<i class="fas fa-book-reader"></i> 阅读模式`;
        readModeOption.onclick = async () => { // Make it async
            const { electronAPI, uiHelper } = mainRefs;
            const currentSelectedItemVal = mainRefs.currentSelectedItemRef.get();
            const currentTopicIdVal = mainRefs.currentTopicIdRef.get();

            if (!currentSelectedItemVal.id || !currentTopicIdVal || !message.id) {
                console.error("无法打开阅读模式: 缺少项目、话题或消息ID。");
                uiHelper.showToastNotification("无法打开阅读模式: 上下文信息不完整。", "error");
                closeContextMenu();
                return;
            }

            try {
                // A new IPC call to get the raw, original content from the history file
                const result = await electronAPI.getOriginalMessageContent(
                    currentSelectedItemVal.id,
                    currentSelectedItemVal.type,
                    currentTopicIdVal,
                    message.id
                );

                if (result.success && result.content !== undefined) {
                    // The content from history can be a string or an object like { text: "..." }
                    const rawContent = result.content;
                    const contentString = (typeof rawContent === 'string') ? rawContent : (rawContent?.text || '');

                    const windowTitle = `阅读: ${message.id.substring(0, 10)}...`;
                    const currentTheme = ownerDocument.body.classList.contains('light-theme') ? 'light' : 'dark';

                    if (electronAPI && typeof electronAPI.openTextInNewWindow === 'function') {
                        await electronAPI.openTextInNewWindow(contentString, windowTitle, currentTheme, result.assistantSegments);
                    }
                } else {
                    console.error("获取原始消息内容失败:", result.error);
                    uiHelper.showToastNotification(`无法加载原始消息: ${result.error || '未知错误'}`, "error");
                }
            } catch (error) {
                console.error("调用 getOriginalMessageContent 时出错:", error);
                uiHelper.showToastNotification("加载阅读模式时发生IPC错误。", "error");
            }

            closeContextMenu();
        };
        menu.appendChild(readModeOption);

        const deleteOption = ownerDocument.createElement('div');
        deleteOption.classList.add('context-menu-item', 'danger-item');
        deleteOption.innerHTML = `<i class="fas fa-trash-alt"></i> 删除消息`;
        deleteOption.onclick = async () => {
            let textForConfirm = "";
            if (typeof message.content === 'string') {
                textForConfirm = message.content;
            } else if (message.content && typeof message.content.text === 'string') {
                textForConfirm = message.content.text;
            } else {
                textForConfirm = '[消息内容无法预览]';
            }

            if (await uiHelper.showConfirmDialog(`确定要删除此消息吗？\n"${textForConfirm.substring(0, 50)}${textForConfirm.length > 50 ? '...' : ''}"`, '删除确认', '删除', '取消', true)) {
                contextMenuDependencies.removeMessageById(message.id, true); // Pass true to save history
            }
            closeContextMenu();
        };

        // Regenerate option should be here to maintain order
        if (message.role === 'assistant' && !message.isGroupMessage && currentSelectedItemVal.type === 'agent') {
            const regenerateOption = ownerDocument.createElement('div');
            regenerateOption.classList.add('context-menu-item', 'regenerate-text');
            regenerateOption.innerHTML = `<i class="fas fa-sync-alt"></i> 重新回复`;
            regenerateOption.onclick = () => {
                closeContextMenu();
                handleRegenerateResponse(message);
            };
            menu.appendChild(regenerateOption);
        }

        // 新增：群聊中的“重新回复”功能
        if (message.role === 'assistant' && message.isGroupMessage) {
            const redoGroupOption = ownerDocument.createElement('div');
            redoGroupOption.classList.add('context-menu-item', 'regenerate-text');
            redoGroupOption.innerHTML = `<i class="fas fa-sync-alt"></i> 重新回复`;
            redoGroupOption.onclick = () => {
                closeContextMenu();
                handleGroupRedo(message);
            };
            menu.appendChild(redoGroupOption);
        }

        // 这条回复对应的模型调用：在侧栏「调用轨迹」里定位到发出它的那次请求
        if (message.role === 'assistant' && message.id && ownerCommands?.get('sidepane.open-trajectory')) {
            const trajectoryOption = ownerDocument.createElement('div');
            trajectoryOption.classList.add('context-menu-item');
            trajectoryOption.innerHTML = `<i class="fas fa-route"></i> 调用轨迹`;
            trajectoryOption.onclick = () => {
                closeContextMenu();
                ownerCommands.execute('sidepane.open-trajectory', { requestId: message.id });
            };
            menu.appendChild(trajectoryOption);
        }

        const interruptGroupQueueOption = createInterruptGroupQueueOption();
        if (interruptGroupQueueOption) {
            menu.appendChild(interruptGroupQueueOption);
        }

        menu.appendChild(deleteOption);

        const toolCard = message.role === 'assistant'
            && !isEditing
            && identifyToolCard(event.target, messageItem);
        const deleteToolCardOption = createDeleteToolCardOption(toolCard);
        if (deleteToolCardOption) {
            menu.appendChild(deleteToolCardOption);
        }
    }

    // 超过 8 个选项时使用双列布局，先应用布局再测量，确保边缘避让尺寸正确。
    if (menu.querySelectorAll('.context-menu-item').length > 8) {
        menu.classList.add('context-menu--two-columns');
    }

    menu.style.visibility = 'hidden';
    menu.style.position = 'absolute';
    ownerDocument.body.appendChild(menu);

    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    const windowWidth = ownerWindow.innerWidth;
    const windowHeight = ownerWindow.innerHeight;

    let top = event.clientY;
    let left = event.clientX;

    if (top + menuHeight > windowHeight) {
        top = event.clientY - menuHeight;
        if (top < 0) top = 5;
    }

    if (left + menuWidth > windowWidth) {
        left = event.clientX - menuWidth;
        if (left < 0) left = 5;
    }

    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
    menu.style.visibility = 'visible';
}

function toggleEditMode(messageItem, message) {
    const { electronAPI, markedInstance, uiHelper } = mainRefs;
    if (isContextCheckpoint(message)) {
        uiHelper.showToastNotification('压缩快照为只读状态，请通过阅读模式查看原文', 'info');
        return;
    }
    const currentSelectedItemVal = mainRefs.currentSelectedItemRef.get();
    const currentTopicIdVal = mainRefs.currentTopicIdRef.get();

    const contentDiv = messageItem.querySelector('.md-content');
    if (!contentDiv) return;

    const existingTextarea = messageItem.querySelector('.message-edit-textarea');
    const existingControls = messageItem.querySelector('.message-edit-controls');

    if (existingTextarea) { // Revert to display mode
        if (messageItem._vcpEditAttachmentSession) {
            try { messageItem._vcpEditAttachmentSession.dispose(); } catch { /* ignore */ }
            delete messageItem._vcpEditAttachmentSession;
        }
        let textToDisplay = "";
        if (typeof message.content === 'string') {
            textToDisplay = message.content;
        } else if (message.content && typeof message.content.text === 'string') {
            textToDisplay = message.content.text;
        } else {
            textToDisplay = '[内容错误]';
        }

        // 🟢 修复：使用 updateMessageContent 确保正则规则被应用
        if (contextMenuDependencies.updateMessageContent) {
            contextMenuDependencies.updateMessageContent(message.id, textToDisplay);
        } else {
            // Fallback for safety, though updateMessageContent should be available now
            const ppResult = contextMenuDependencies.preprocessFullContent(textToDisplay);
            const rawHtml = markedInstance.parse(ppResult.text || ppResult);
            contextMenuDependencies.setContentAndProcessImages(contentDiv, rawHtml, message.id);
            contextMenuDependencies.processRenderedContent(contentDiv);
            setTimeout(() => {
                if (contentDiv && contentDiv.isConnected) {
                    contextMenuDependencies.runTextHighlights(contentDiv);
                }
            }, 0);
        }

        messageItem.classList.remove('message-item-editing');
        existingTextarea.remove();
        if (existingControls) existingControls.remove();
        contentDiv.style.display = '';
        const avatarEl = messageItem.querySelector('.chat-avatar');
        const nameTimeEl = messageItem.querySelector('.name-time-block');
        if(avatarEl) avatarEl.style.display = '';
        if(nameTimeEl) nameTimeEl.style.display = '';
    } else { // Switch to edit mode
        const originalContentHeight = contentDiv.offsetHeight;
        contentDiv.style.display = 'none';
        const avatarEl = messageItem.querySelector('.chat-avatar');
        const nameTimeEl = messageItem.querySelector('.name-time-block');
        if(avatarEl) avatarEl.style.display = 'none';
        if(nameTimeEl) nameTimeEl.style.display = 'none';

        messageItem.classList.add('message-item-editing');

        const textarea = ownerDocument.createElement('textarea');
        textarea.classList.add('message-edit-textarea');

        let textForEditing = "";
        if (typeof message.content === 'string') {
            textForEditing = message.content;
        } else if (message.content && typeof message.content.text === 'string') {
            textForEditing = message.content.text;
        } else {
            textForEditing = '[内容加载错误]';
        }
        textarea.value = textForEditing;
        textarea.style.minHeight = `${Math.max(originalContentHeight, 50)}px`;
        textarea.style.width = '100%';

        const latestHistoryForSeed = mainRefs.currentChatHistoryRef?.get?.();
        const editSeedMessage = (Array.isArray(latestHistoryForSeed)
            ? latestHistoryForSeed.find(entry => entry?.id === message?.id)
            : null) || messageItem._vcpMessageModel || message;
        let attachmentSession = null;
        if (editSeedMessage?.role === 'user' && !isContextCheckpoint(editSeedMessage)) {
            attachmentSession = createMessageEditAttachmentSession({
                doc: ownerDocument,
                messageItem,
                textarea,
                initialAttachments: Array.isArray(editSeedMessage.attachments) ? editSeedMessage.attachments : [],
                chatAPI: electronAPI,
                uiHelper,
                getScope: () => ({
                    itemId: currentSelectedItemVal?.id || null,
                    itemType: currentSelectedItemVal?.type || 'agent',
                    topicId: currentTopicIdVal || null,
                }),
                getConversationOwner: () => ({
                    type: currentSelectedItemVal?.type || 'agent',
                    id: currentSelectedItemVal?.id || null,
                }),
            });
            messageItem._vcpEditAttachmentSession = attachmentSession;
        }

        const controlsDiv = ownerDocument.createElement('div');
        controlsDiv.classList.add('message-edit-controls');

        const saveButton = ownerDocument.createElement('button');
        saveButton.innerHTML = `<i class="fas fa-save"></i> 保存`;
        // 点保存先收起编辑框、显示新内容，存盘在后面做；没存成就带着改过的文字重新打开编辑框。
        saveButton.onclick = () => {
            const saving = saveEdit();
            if (currentSelectedItemVal?.id && currentTopicIdVal) {
                mainRefs.historyMutationAuthority?.track?.({
                    itemId: currentSelectedItemVal.id, itemType: currentSelectedItemVal.type, topicId: currentTopicIdVal,
                }, saving);
            }
            return saving;
        };
        const saveEdit = async () => {
            const rawDraftContent = textarea.value;
            let newContent = rawDraftContent;
            let nextAttachments = null;
            let attachmentsChanged = false;
            if (attachmentSession) {
                const syncPrepared = attachmentSession.tryPrepareCommitSync(rawDraftContent);
                const prepared = syncPrepared !== null
                    ? syncPrepared
                    : await attachmentSession.prepareCommit(rawDraftContent);
                if (prepared?.aborted) {
                    return false;
                }
                newContent = prepared.cleanedText;
                nextAttachments = prepared.attachments;
                attachmentsChanged = Boolean(prepared.attachmentsChanged);
            }

            // 编辑器打开后，删除操作、JEV 投影或文件同步都可能原子替换历史数组。
            // 只要原气泡仍连接在当前 Surface，它就继续拥有编辑权；历史暂时缺少
            // 该 ID 时使用气泡模型恢复，而不是把同步空窗误判成“消息已变化”。
            const latestHistory = mainRefs.currentChatHistoryRef.get();
            const liveMessage = latestHistory.find(msg => msg.id === message.id)
                || messageItem._vcpMessageModel
                || message;

            if (!messageItem.isConnected || !liveMessage?.id) {
                uiHelper.showToastNotification("该消息已离开当前聊天，无法保存编辑。", "warning");
                return;
            }

            const visibleItems = Array.from(
                mainRefs.chatMessagesDiv?.querySelectorAll?.('.message-item[data-message-id]') || []
            );
            const visibleIndex = visibleItems.indexOf(messageItem);
            const previousMessageId = visibleIndex > 0
                ? visibleItems[visibleIndex - 1]?.dataset?.messageId
                : null;
            const nextMessageId = visibleIndex >= 0 && visibleIndex < visibleItems.length - 1
                ? visibleItems[visibleIndex + 1]?.dataset?.messageId
                : null;

            let originalTextContent = "";
            if (typeof liveMessage.content === 'string') {
                originalTextContent = liveMessage.content;
            } else if (liveMessage.content && typeof liveMessage.content.text === 'string') {
                originalTextContent = liveMessage.content.text;
            }

            // If neither text nor attachments changed, just exit edit mode without saving.
            if (newContent === originalTextContent && !attachmentsChanged) {
                toggleEditMode(messageItem, liveMessage);
                return;
            }

            const originalMessage = { ...liveMessage };
            const shownMessage = {
                ...liveMessage,
                content: newContent,
                ...(attachmentsChanged && Array.isArray(nextAttachments) ? { attachments: nextAttachments } : {}),
                ...(Array.isArray(liveMessage.assistantSegments) ? {
                    assistantSegments: reconcileEditedAssistantSegments(liveMessage.assistantSegments, newContent),
                } : {}),
            };
            const isTopicCurrent = () => {
                const activeItem = mainRefs.currentSelectedItemRef.get();
                return activeItem?.id === currentSelectedItemVal?.id
                    && activeItem?.type === currentSelectedItemVal?.type
                    && mainRefs.currentTopicIdRef.get() === currentTopicIdVal;
            };
            const showEntry = entry => {
                // 存过盘的历史是冻结的，只能换引用
                if (!Object.isFrozen(message)) {
                    message.content = entry.content;
                    if (entry.attachments !== undefined) {
                        message.attachments = entry.attachments;
                    }
                }
                messageItem._vcpMessageModel = entry;
                if (isTopicCurrent()) {
                    mainRefs.currentChatHistoryRef.set(mainRefs.currentChatHistoryRef.get()
                        .map(item => (item?.id === message.id ? entry : item)));
                }
            };
            showEntry(shownMessage);
            toggleEditMode(messageItem, shownMessage);
            const reopenEditor = () => {
                // 等存盘时又改过一次的，以后一次为准
                if (messageItem._vcpMessageModel !== shownMessage) return;
                showEntry(originalMessage);
                const item = messageItem.isConnected || !isTopicCurrent() ? messageItem
                    : [...(mainRefs.chatMessagesDiv?.children || [])].find(node => node.dataset?.messageId === message.id);
                if (!item?.isConnected) {
                    // 已经切走，编辑框开不回来：把改过的文字交给剪贴板，不丢
                    Promise.resolve().then(() => ownerWindow.navigator.clipboard.writeText(rawDraftContent))
                        .then(() => uiHelper.showToastNotification('改过的文字已复制到剪贴板', 'warning'))
                        .catch(() => electronAPI.openTextInNewWindow?.(rawDraftContent, '未保存的编辑内容',
                            ownerDocument.body.classList.contains('light-theme') ? 'light' : 'dark'));
                    return;
                }
                if (item.querySelector('.message-edit-textarea')) return;
                toggleEditMode(item, originalMessage);
                const editor = item.querySelector('.message-edit-textarea');
                if (!editor) return;
                editor.value = rawDraftContent;
                uiHelper.autoResizeTextarea?.(editor);
                if (attachmentsChanged && Array.isArray(nextAttachments)) {
                    item._vcpEditAttachmentSession?.restoreDraftFromMessageAttachments?.(nextAttachments);
                }
            };

            let watcherLeaseToken = null;
            let watcherTaken = false;
            let committedHistory = null;
            let committedMessage = null;

            // Watching is ancillary to the edit transaction. Failure to pause
            // or resume it must not turn a durable save into an apparent
            // failure or roll the renderer back behind disk state.
            try {
                if (electronAPI.watcherBegin) {
                    console.log('[EditMode] Claiming file watcher lease to prevent race condition');
                    const lease = await electronAPI.watcherBegin();
                    // 期间切了话题，监听已由后来的一方接管；编辑仍要存进原话题。
                    watcherTaken = lease?.stale === true;
                    if (!watcherTaken && lease?.success === false) {
                        console.warn('[EditMode] History watcher unavailable; continuing with edit:', lease.error || lease);
                    } else {
                        watcherLeaseToken = lease?.token || null;
                    }
                } else if (electronAPI.watcherStop) {
                    console.log('[EditMode] Temporarily stopping file watcher to prevent race condition');
                    await electronAPI.watcherStop();
                }
            } catch (watcherError) {
                console.warn('[EditMode] Failed to pause history watcher; continuing with edit:', watcherError);
            }

            try {
                if (currentSelectedItemVal.id && currentTopicIdVal) {
                    if (!mainRefs.historyMutationAuthority) throw new Error('History mutation authority is required for message edits');
                    const updatedAt = Date.now();
                    const commit = await mainRefs.historyMutationAuthority.mutate({
                        itemId: currentSelectedItemVal.id,
                        itemType: currentSelectedItemVal.type,
                        topicId: currentTopicIdVal,
                        category: 'message-edit',
                    }, historyForSave => {
                        const nextHistory = [...historyForSave];
                        let liveIndex = nextHistory.findIndex(entry => entry?.id === message.id);

                        if (liveIndex === -1) {
                            // 可见气泡仍在，但 JEV/删除写盘竞态使持久历史暂时漏掉它。
                            // 依据当前 DOM 邻居恢复原楼层；邻居也已变化时按时间戳插入。
                            const restoredMessage = {
                                ...liveMessage,
                                id: message.id
                            };
                            const previousIndex = previousMessageId
                                ? nextHistory.findIndex(entry => entry?.id === previousMessageId)
                                : -1;
                            const nextIndex = nextMessageId
                                ? nextHistory.findIndex(entry => entry?.id === nextMessageId)
                                : -1;

                            if (previousIndex >= 0) {
                                liveIndex = previousIndex + 1;
                            } else if (nextIndex >= 0) {
                                liveIndex = nextIndex;
                            } else {
                                const restoredTimestamp = Number(restoredMessage.timestamp) || 0;
                                liveIndex = nextHistory.findIndex(entry => (
                                    (Number(entry?.timestamp) || 0) > restoredTimestamp
                                ));
                                if (liveIndex < 0) liveIndex = nextHistory.length;
                            }
                            nextHistory.splice(liveIndex, 0, restoredMessage);
                        }

                        const previous = nextHistory[liveIndex];
                        nextHistory[liveIndex] = {
                            ...previous,
                            content: newContent,
                            ...(attachmentsChanged && Array.isArray(nextAttachments) ? {
                                attachments: nextAttachments,
                            } : {}),
                            ...(Array.isArray(previous.assistantSegments) ? {
                                assistantSegments: reconcileEditedAssistantSegments(previous.assistantSegments, newContent),
                            } : {}),
                            updatedAt
                        };
                        return nextHistory;
                    });
                    committedHistory = [...commit.history];
                    committedMessage = committedHistory.find(entry => entry?.id === message.id) || null;
                }
            } catch (error) {
                console.error('[EditMode] Save failed:', error);

                // 重新启动文件监控（即使保存失败）
                if (!watcherTaken && electronAPI.watcherStart && currentSelectedItemVal.config?.agentDataPath) {
                    try {
                        const historyFilePath = joinAgentTopicHistoryPath(currentSelectedItemVal.config.agentDataPath, currentTopicIdVal);
                        await electronAPI.watcherStart(historyFilePath, currentSelectedItemVal.id, currentTopicIdVal, watcherLeaseToken);
                    } catch (watcherError) {
                        console.error('[EditMode] Failed to restart watcher after save failure:', watcherError);
                    }
                }

                if (uiHelper && typeof uiHelper.showToastNotification === 'function') {
                    uiHelper.showToastNotification(`编辑保存失败: ${error.message}`, "error");
                }
                reopenEditor(); // 保存错误回到编辑模式，让用户重试
                return false;
            }

            if (committedMessage && messageItem._vcpMessageModel === shownMessage) {
                if (!Object.isFrozen(message)) message.updatedAt = committedMessage.updatedAt;
                messageItem._vcpMessageModel = committedMessage;
                if (isTopicCurrent()) {
                    // 存盘期间界面可能已多出刚发的消息，只换这一条；界面里没有这条时才整份换
                    const shownHistory = mainRefs.currentChatHistoryRef.get();
                    const shownEntry = shownHistory.find(entry => entry?.id === message.id);
                    const shownText = typeof shownEntry?.content === 'string' ? shownEntry.content : shownEntry?.content?.text;
                    if (!shownEntry) {
                        mainRefs.currentChatHistoryRef.set(committedHistory);
                    } else if (shownText === newContent || shownText === originalTextContent) {
                        mainRefs.currentChatHistoryRef.set(shownHistory.map(entry => (entry === shownEntry ? committedMessage : entry)));
                        // 期间重新载入或同步过，显示的还是存盘前的旧内容
                        if (shownText !== newContent || (attachmentsChanged && shownEntry?.attachments !== committedMessage?.attachments)) {
                            contextMenuDependencies.updateMessageContent?.(message.id, newContent);
                        }
                    }
                }
            }

            if (!watcherTaken && electronAPI.watcherStart && currentSelectedItemVal.config?.agentDataPath) {
                try {
                    const historyFilePath = joinAgentTopicHistoryPath(currentSelectedItemVal.config.agentDataPath, currentTopicIdVal);
                    const watcherResult = await electronAPI.watcherStart(
                        historyFilePath,
                        currentSelectedItemVal.id,
                        currentTopicIdVal,
                        watcherLeaseToken
                    );
                    if (watcherResult?.success === false && !watcherResult?.stale) {
                        console.warn('[EditMode] Failed to restart watcher after successful save:', watcherResult.error || watcherResult);
                    }
                } catch (watcherError) {
                    console.warn('[EditMode] Failed to restart watcher after successful save:', watcherError);
                }
            }

            if (uiHelper && typeof uiHelper.showToastNotification === 'function') {
                uiHelper.showToastNotification("消息编辑已保存。", "success");
            }
            return true;
        };

        const cancelButton = ownerDocument.createElement('button');
        cancelButton.innerHTML = `<i class="fas fa-times"></i> 取消`;
        cancelButton.onclick = () => {
             toggleEditMode(messageItem, message);
        };

        controlsDiv.appendChild(saveButton);
        controlsDiv.appendChild(cancelButton);

        messageItem.appendChild(textarea);
        if (attachmentSession?.element) {
            messageItem.appendChild(attachmentSession.element);
        }
        messageItem.appendChild(controlsDiv);

        if (uiHelper.autoResizeTextarea) uiHelper.autoResizeTextarea(textarea);
        try {
            textarea.focus({ preventScroll: true });
        } catch {
            textarea.focus();
        }
        textarea.addEventListener('input', () => uiHelper.autoResizeTextarea(textarea));
        textarea.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                cancelButton.click();
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) {
                event.preventDefault();
                saveButton.click();
            } else if (event.ctrlKey && event.key === 'Enter') {
                saveButton.click();
            }
        });
    }
}

function evaluateRegenerateTailState(historyArray, targetMessageId) {
    if (!Array.isArray(historyArray) || !targetMessageId) {
        return { found: false, index: -1, isLatestSubstantive: true, subsequentCount: 0 };
    }
    const index = historyArray.findIndex(msg => msg && msg.id === targetMessageId);
    if (index === -1) {
        return { found: false, index: -1, isLatestSubstantive: true, subsequentCount: 0 };
    }

    let subsequentCount = 0;
    for (let i = index + 1; i < historyArray.length; i++) {
        const msg = historyArray[i];
        if (!msg) continue;
        subsequentCount++;
    }

    return {
        found: true,
        index,
        isLatestSubstantive: subsequentCount === 0,
        subsequentCount,
    };
}

// 聊天核心收下后迟迟没有回复气泡（例如历史没写成、排队暂停）：把预览撤掉，按历史原样显示。
const REGENERATE_PREVIEW_MS = 10000;
let regenerateSubmitting = false;

// 点下“重新回复”先收起旧回复、放出“思考中”，让点击立刻有反应；历史只由聊天核心改。
// 旧气泡只是隐藏：核心拒绝就原样放回；核心收下后，历史同步会把它们移除。
// 占位不进历史，核心的回复气泡一出现就撤掉，同一帧内交接，不会并排出现两个。
function beginRegeneratePreview(originalMessageId) {
    const history = mainRefs.currentChatHistoryRef.get();
    const index = history.findIndex(message => message?.id === originalMessageId);
    const chat = contextMenuDependencies.chatContainer || mainRefs.chatMessagesDiv;
    const findBubble = id => [...(chat?.children || [])].find(node => node.dataset?.messageId === id);
    if (index === -1 || !findBubble(originalMessageId)) return null;
    const item = mainRefs.currentSelectedItemRef.get();
    const message = {
        role: 'assistant',
        name: item.name || 'AI',
        content: '',
        timestamp: Date.now(),
        id: `regenerate_preview_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
        isThinking: true,
        avatarUrl: item.avatarUrl,
        avatarColor: item.config?.avatarCalculatedColor,
    };
    const scrollContainer = chat.closest('.chat-messages-container');
    const scrollTop = scrollContainer?.scrollTop;
    const hiddenItems = history.slice(index).map(entry => findBubble(entry?.id)).filter(Boolean);
    hiddenItems.forEach(node => node.classList.add('regenerate-hidden'));
    let ended = false;
    let timer = null;
    const end = () => {
        if (ended) return false;
        ended = true;
        observer?.disconnect();
        ownerWindow?.clearTimeout(timer);
        findBubble(message.id)?.remove();
        // 还留在页面上的旧气泡仍在历史里，照常显示。
        hiddenItems.forEach(node => {
            if (!node.dataset.pendingReplacement) node.classList.remove('regenerate-hidden');
        });
        return true;
    };
    // 视图帧可能比提交的答复先到，所以从点下起就留意新气泡。
    const observer = ownerWindow?.MutationObserver ? new ownerWindow.MutationObserver(records => {
        const arrived = records.some(record => [...record.addedNodes].some(node => (
            node.classList?.contains('message-item') && node.dataset?.messageId !== message.id
        )));
        if (arrived) end();
    }) : null;
    observer?.observe(chat, { childList: true });
    Promise.resolve(contextMenuDependencies.renderMessage(message, false)).then(node => {
        if (ended) node?.remove();
    }).catch(error => console.error('[Regenerate] preview failed', error));
    return {
        /** 核心已收下：等它的回复气泡来接手。 */
        accepted() {
            if (!ended) timer = ownerWindow?.setTimeout(end, REGENERATE_PREVIEW_MS);
        },
        /** 没有交给核心：旧回复原样放回。 */
        restore() {
            if (end() && scrollContainer && hiddenItems.some(node => node.isConnected)) scrollContainer.scrollTop = scrollTop;
        },
    };
}

/** 主窗口单聊的“重新回复”：只向聊天核心提交意图，截断历史、请求、收流与保存都在核心。 */
/**
 * 群聊里重做一位成员的回复：右键菜单与中键快捷操作都走这里。
 * 重做是交给聊天核心的一项意图：这位成员的请求发出时换下旧的一条，新回复落在末尾。
 */
async function handleGroupRedo(message) {
    const { electronAPI, uiHelper } = mainRefs;
    const selected = mainRefs.currentSelectedItemRef.get();
    const topicId = mainRefs.currentTopicIdRef.get();
    if (selected?.type !== 'group' || !topicId || !message?.id || !message.agentId) {
        uiHelper.showToastNotification('无法重新回复：缺少群聊上下文信息。', 'error');
        return;
    }
    const tailState = evaluateRegenerateTailState(mainRefs.currentChatHistoryRef?.get?.() || [], message.id);
    const enableConfirmation = mainRefs.globalSettingsRef?.get?.()?.enableRegenerateConfirmation !== false;
    if (enableConfirmation && tailState.found && !tailState.isLatestSubstantive) {
        const confirmed = await uiHelper.showConfirmDialog(
            `该消息后已有 ${tailState.subsequentCount} 条后续发言，重新回复将移除当前消息并在群聊末尾重新生成。是否继续？`,
            '重新回复确认',
            '继续',
            '取消',
            false
        );
        if (!confirmed) return;
        // 确认期间换了群或话题：不再提交
        const active = mainRefs.currentSelectedItemRef?.get?.();
        if (active?.type !== 'group' || active.id !== selected.id || mainRefs.currentTopicIdRef?.get?.() !== topicId) return;
    }
    // 刚编辑的内容先存完，主进程读到的才是新内容
    if (await mainRefs.historyMutationAuthority?.settled?.({ itemId: selected.id, itemType: 'group', topicId }) === false) {
        uiHelper.showToastNotification('刚才的编辑没有保存成功，未重新回复', 'warning');
        return;
    }
    try {
        const result = await electronAPI.chatCoreCommand('submit', {
            topic: { ownerType: 'group', ownerId: selected.id, topicId },
            trigger: 'reply', remove: message.id, speakers: [message.agentId],
        });
        if (!result?.success) throw new Error(result?.error || result?.code || '未知错误');
    } catch (error) {
        uiHelper.showToastNotification(`无法重新回复：${error.message}`, 'error');
    }
}

async function handleRegenerateResponse(originalAssistantMessage) {
    const { electronAPI, uiHelper } = mainRefs;
    const selected = mainRefs.currentSelectedItemRef.get();
    const topicId = mainRefs.currentTopicIdRef.get();
    if (!selected?.id || selected.type !== 'agent' || !topicId || originalAssistantMessage?.role !== 'assistant') {
        uiHelper.showToastNotification('只能为 Agent 的回复进行重新生成。', 'warning');
        return;
    }
    if (regenerateSubmitting) return;
    if (contextMenuDependencies.isContextCompacting?.()) {
        uiHelper.showToastNotification('上下文正在压缩，请稍候', 'warning');
        return;
    }
    const isCurrent = () => {
        const active = mainRefs.currentSelectedItemRef.get();
        return active?.id === selected.id && active.type === 'agent' && mainRefs.currentTopicIdRef.get() === topicId;
    };
    const history = mainRefs.currentChatHistoryRef.get();
    const target = history.find(message => message?.id === originalAssistantMessage.id);
    if (!target) return;
    if (!effectiveContextHistory(history).includes(target)) {
        uiHelper.showToastNotification('该回复已归入压缩快照；如需重新回复，请先从该消息创建分支', 'warning');
        return;
    }

    regenerateSubmitting = true;
    let preview = null;
    try {
        const tailState = evaluateRegenerateTailState(history, target.id);
        if (mainRefs.globalSettingsRef.get()?.enableRegenerateConfirmation !== false && !tailState.isLatestSubstantive) {
            // 后面还有对话：确认之后再收起。
            const confirmed = await uiHelper.showConfirmDialog(
                `该消息后还有 ${tailState.subsequentCount} 条对话记录，重新回复将一并清除后续内容并重新生成。是否继续？`,
                '重新回复确认',
                '继续',
                '取消',
                false
            );
            if (!confirmed || !isCurrent()) return;
        }
        preview = beginRegeneratePreview(target.id);

        // 刚编辑的内容先存完，核心才读得到。
        if (await mainRefs.historyMutationAuthority?.settled?.({
            itemId: selected.id, itemType: 'agent', topicId,
        }) === false) {
            preview?.restore();
            uiHelper.showToastNotification('刚才的编辑没有保存成功，未重新回复', 'warning');
            return;
        }
        if (!isCurrent()) {
            preview?.restore();
            return;
        }

        let accepted;
        try {
            // 语音、划词窗口的组装参数（语音提示词等）：重新回复与发送用同一份。
            const options = contextMenuDependencies.coreSubmitOptions?.();
            // immediate：话题正在回复或有排队时核心直接拒绝，不把重新回复排进队里。
            accepted = await electronAPI.chatCoreCommand('submit', {
                topic: { ownerType: 'agent', ownerId: selected.id, topicId },
                removeFrom: target.id,
                trigger: 'reply',
                immediate: true,
                ...(options ? { options } : {}),
            });
        } catch (error) {
            accepted = { success: false, error: error?.message || String(error) };
        }
        if (!accepted?.success) {
            preview?.restore();
            uiHelper.showToastNotification(`话题暂不可重新回复：${accepted?.error || accepted?.code || '占用中'}`, 'info');
            return;
        }
        preview?.accepted();
    } finally {
        regenerateSubmitting = false;
    }
}

function setContextMenuDependencies(newDependencies) {
    contextMenuDependencies = { ...contextMenuDependencies, ...newDependencies };
}

function dispose() {
    ownerDocument?.removeEventListener('click', closeContextMenuOnClickOutside, true);
    closeContextMenu();
    closeTopicContextMenu();
    mainRefs = {};
    contextMenuDependencies = {};
    ownerDocument = null;
    ownerWindow = null;
}

return Object.freeze({
    initializeContextMenu,
    showContextMenu,
    closeContextMenu,
    toggleEditMode,
    handleRegenerateResponse,
    handleGroupRedo,
    setContextMenuDependencies,
    dispose,
});
}
