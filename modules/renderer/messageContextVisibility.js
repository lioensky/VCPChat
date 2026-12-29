import { createMessageVisibilityTransaction } from './messageVisibilityTransaction.js';
import { TOOL_RESULT_HIDE_ICON, TOOL_RESULT_SHOW_ICON, isMessageBusy } from './messageInteraction.js';
import { syncAttachmentVisibilityDom } from './messageAttachmentRenderer.js';
import { isContextCheckpoint } from '../chat/contextCompactionState.js';
import {
    collectClosedToolResultRanges, setToolResultHidden, setAllToolResultsHidden,
    applyTextReplacementsToAssistantSegments, inspectMessageContextVisibility as inspectRawMessageContextVisibility,
} from './toolResultRegions.js';

export function createMessageContextVisibility({ getReferences, isDisposed, streamManager, hashStringFNV1a,
    lazyToolContents, refreshSignature, updateMessageUI, updateMessageContent }) {
    const transaction = createMessageVisibilityTransaction({ getReferences, isDisposed, refreshSignature, updateMessageUI });

    /**
     * 原地无损同步单个工具结果气泡的显隐 DOM 状态与原文哈希，
     * 避免因调用 updateMessageContent 重绘整条消息而导致高度瞬时塌缩与视口上抬回弹。
     */
    function syncToolResultBubbleVisibilityDom(bubble, button, updatedRawBlock, targetHidden) {
        if (!bubble || !bubble.isConnected) return false;

        const nextHash = hashStringFNV1a(updatedRawBlock);
        bubble.dataset.vcpToolResultHash = nextHash;
        bubble.classList.toggle('vcp-tool-result-bubble--hidden', targetHidden);

        const lazyId = bubble.dataset.vcpLazyToolId;
        if (lazyId && lazyToolContents.has(lazyId)) {
            const entry = lazyToolContents.get(lazyId);
            if (entry) entry.raw = updatedRawBlock;
        }

        const toggleBtn = button || bubble.querySelector('.vcp-tool-result-delete-btn, .vcp-tool-result-toggle-btn');
        if (toggleBtn) {
            const btnTitle = targetHidden
                ? '当前已从上下文中隐藏（点击恢复注入）'
                : '当前已注入上下文（点击在上下文中隐藏）';
            toggleBtn.classList.toggle('is-hidden', targetHidden);
            toggleBtn.dataset.vcpHidden = targetHidden ? 'true' : 'false';
            toggleBtn.title = btnTitle;
            toggleBtn.setAttribute('aria-label', btnTitle);
            toggleBtn.innerHTML = targetHidden ? TOOL_RESULT_HIDE_ICON : TOOL_RESULT_SHOW_ICON;
        }

        const header = bubble.querySelector(':scope > .vcp-tool-result-header');
        if (header && !bubble.classList.contains('vcp-tool-presented')) {
            let badge = header.querySelector(':scope > .vcp-tool-result-hidden-badge');
            if (targetHidden && !badge) {
                badge = header.ownerDocument.createElement('span');
                badge.className = 'vcp-tool-result-hidden-badge';
                badge.title = '当前工具结果已排除，后续对话不会注入到AI上下文中';
                badge.textContent = '已隐藏';
                const toggleIcon = header.querySelector(':scope > .vcp-result-toggle-icon');
                if (toggleIcon) {
                    header.insertBefore(badge, toggleIcon);
                } else if (toggleBtn && toggleBtn.parentElement === header) {
                    header.insertBefore(badge, toggleBtn);
                } else {
                    header.appendChild(badge);
                }
            } else if (!targetHidden && badge) {
                badge.remove();
            }
        }

        return true;
    }

    /**
     * 切换工具结果的显隐状态（从上下文中隐藏或恢复）。
     */
    function handleToolResultDeleteClick(button) {
        const bubble = button.closest('.vcp-tool-result-bubble');
        const messageItem = button.closest('.message-item');
        if (!bubble || !messageItem) return;

        const ordinal = Number.parseInt(bubble.dataset.vcpToolResultIndex, 10);
        const isCurrentlyHidden = button.dataset.vcpHidden === 'true';
        const targetHidden = !isCurrentlyHidden;

        return toggleToolResultVisibilityInMessage(
            messageItem,
            Number.isInteger(ordinal) ? ordinal : -1,
            bubble.dataset.vcpToolResultHash || '',
            targetHidden,
            bubble,
            button
        );
    }

    /**
     * 在消息原始内容中切换工具结果的隐藏状态并持久化。
     * 隐藏后其效果与原先垃圾桶删除一致（在发给 AI 的上下文中完全剔除，节省 Token 且不干扰对话），
     * 且具备完全无损性，用户随时可以再次点击恢复注入。
     */
    function collectRenderedToolResultBubbles(messageItem) {
        const contentRoot = messageItem?.querySelector?.('.md-content') || messageItem;
        if (!contentRoot?.querySelectorAll) return [];
        return [...contentRoot.querySelectorAll('.vcp-tool-result-bubble')].filter(bubble =>
            !bubble.parentElement?.closest?.('.vcp-tool-result-bubble'));
    }

    function inspectMessageContextVisibility(message) {
        return inspectRawMessageContextVisibility(message, {
            isCheckpoint: isContextCheckpoint(message),
        });
    }

    function toggleToolResultVisibilityInMessage(messageItem, ordinal, hash, targetHidden, bubbleElement = null, buttonElement = null) {
        const notify = (text, type = 'info') => getReferences().uiHelper?.showToastNotification?.(text, type);
        const messageId = messageItem?.dataset?.messageId;
        if (!messageId) return false;

        if (isMessageBusy(messageItem, streamManager, messageId)
            || messageItem.dataset.vcpAttachmentSorting === 'true' || transaction.isPending(messageId, true)) {
            notify('消息正在生成、编辑或批量保存中，暂时无法修改工具结果状态', 'warning');
            return false;
        }

        const history = [...getReferences().currentChatHistoryRef.get()];
        const messageIndex = history.findIndex(m => m.id === messageId);
        if (messageIndex === -1) {
            notify('未在历史记录中找到该消息', 'error');
            return false;
        }

        const message = history[messageIndex];
        const isTextObject = !!message.content && typeof message.content === 'object' && typeof message.content.text === 'string';
        const content = typeof message.content === 'string' ? message.content : (isTextObject ? message.content.text : null);
        if (typeof content !== 'string') {
            notify('消息内容格式异常，无法修改工具结果状态', 'error');
            return false;
        }

        const renderedBubbles = collectRenderedToolResultBubbles(messageItem);
        const domOrdinal = (bubbleElement && messageItem.contains(bubbleElement))
            ? renderedBubbles.indexOf(bubbleElement)
            : -1;
        const effectiveOrdinal = domOrdinal >= 0 ? domOrdinal : ordinal;

        const matches = collectClosedToolResultRanges(content).map((range, index) => {
            const raw = content.slice(range.start, range.end);
            return {
                start: range.start,
                end: range.end,
                ordinal: index,
                hash: hashStringFNV1a(raw),
                raw
            };
        });

        let target = null;
        const hashMatches = hash ? matches.filter(item => item.hash === hash) : [];
        if (hashMatches.length > 0) {
            target = hashMatches.reduce((best, cur) =>
                Math.abs(cur.ordinal - effectiveOrdinal) < Math.abs(best.ordinal - effectiveOrdinal) ? cur : best);
        } else if (effectiveOrdinal >= 0 && effectiveOrdinal < matches.length) {
            target = matches[effectiveOrdinal];
        }

        if (!target) {
            notify('未能在原始内容中定位该工具结果', 'error');
            return false;
        }

        const updatedRawBlock = setToolResultHidden(target.raw, targetHidden);
        const newText = content.slice(0, target.start) + updatedRawBlock + content.slice(target.end);
        const nextSegments = Array.isArray(message.assistantSegments)
            ? applyTextReplacementsToAssistantSegments(message.assistantSegments, content, [
                { start: target.start, end: target.end, raw: updatedRawBlock }
            ])
            : undefined;

        const updatedMessage = {
            ...message,
            content: isTextObject ? { ...message.content, text: newText } : newText,
            ...(nextSegments !== undefined ? { assistantSegments: nextSegments } : {}),
        };
        return transaction.commit({
            messageItem, previousMessage: message, updatedMessage,
            category: targetHidden ? 'tool-result-hide' : 'tool-result-show',
            successText: targetHidden ? '已在上下文中隐藏此工具结果（不会注入给后续AI）' : '已恢复此工具结果，后续对话将重新包含此上下文',
            project() {
                const resolvedBubble = (bubbleElement && messageItem.contains(bubbleElement))
                    ? bubbleElement
                    : (renderedBubbles.length === matches.length
                        ? renderedBubbles[target.ordinal]
                        : messageItem.querySelector(`.vcp-tool-result-bubble[data-vcp-tool-result-index="${target.ordinal}"]`));
                if (!syncToolResultBubbleVisibilityDom(resolvedBubble, buttonElement, updatedRawBlock, targetHidden)) {
                    updateMessageContent(messageId, updatedMessage.content);
                }
            },
        });
    }

    /**
     * 单次原子事务批量切换本消息块全部已闭合工具结果与附件的上下文显隐状态，
     * 并原地无损同步 DOM（零整楼闪烁、保留工具折叠态、同步 FC assistantSegments）。
     */
    async function setMessageContextItemsVisibility(messageItem, explicitTargetHidden = null) {
        const notify = (text, type = 'info') => getReferences().uiHelper?.showToastNotification?.(text, type);
        const messageId = messageItem?.dataset?.messageId;
        if (!messageId) return { success: false, reason: 'missing-message-id' };

        if (isMessageBusy(messageItem, streamManager, messageId)
            || messageItem.dataset.vcpAttachmentSorting === 'true' || transaction.isPending(messageId)) {
            notify('消息正在生成或编辑中，暂时无法修改上下文显隐状态', 'warning');
            return { success: false, reason: 'message-busy' };
        }

        const history = [...getReferences().currentChatHistoryRef.get()];
        const messageIndex = history.findIndex(m => m?.id === messageId);
        if (messageIndex === -1) {
            notify('未在历史记录中找到该消息', 'error');
            return { success: false, reason: 'message-not-found' };
        }

        const previousMessage = history[messageIndex];
        const inspection = inspectMessageContextVisibility(previousMessage);
        if (!inspection.action) {
            return { success: false, reason: 'no-controllable-items' };
        }

        const targetHidden = typeof explicitTargetHidden === 'boolean'
            ? explicitTargetHidden
            : inspection.action.targetHidden;

        const isTextObject = Boolean(previousMessage.content && typeof previousMessage.content === 'object' && typeof previousMessage.content.text === 'string');
        const sourceText = typeof previousMessage.content === 'string'
            ? previousMessage.content
            : (isTextObject ? previousMessage.content.text : null);
        const batchTools = typeof sourceText === 'string'
            ? setAllToolResultsHidden(sourceText, targetHidden)
            : { text: '', total: 0, changedCount: 0, blocks: [] };

        const nextContent = batchTools.changedCount > 0
            ? (isTextObject ? { ...previousMessage.content, text: batchTools.text } : batchTools.text)
            : previousMessage.content;
        const nextSegments = (batchTools.changedCount > 0 && Array.isArray(previousMessage.assistantSegments))
            ? applyTextReplacementsToAssistantSegments(previousMessage.assistantSegments, sourceText, batchTools.blocks)
            : previousMessage.assistantSegments;

        let attachmentsChangedCount = 0;
        const nextAttachments = Array.isArray(previousMessage.attachments)
            ? previousMessage.attachments.map(att => {
                if (!att || typeof att !== 'object') return att;
                const currentlyHidden = att.hiddenInContext === true;
                if (currentlyHidden === targetHidden) return att;
                attachmentsChangedCount += 1;
                const patched = { ...att };
                if (targetHidden) patched.hiddenInContext = true;
                else delete patched.hiddenInContext;
                return patched;
            })
            : previousMessage.attachments;

        const totalChanged = batchTools.changedCount + attachmentsChangedCount;
        if (totalChanged === 0) {
            return { success: true, targetHidden, changedCount: 0 };
        }

        const updatedMessage = {
            ...previousMessage,
            ...(batchTools.changedCount > 0 ? { content: nextContent } : {}),
            ...(Array.isArray(previousMessage.assistantSegments) && nextSegments !== previousMessage.assistantSegments
                ? { assistantSegments: nextSegments }
                : {}),
            ...(attachmentsChangedCount > 0 ? { attachments: nextAttachments } : {}),
        };
        const result = await transaction.commit({
            messageItem, previousMessage, updatedMessage,
            category: targetHidden ? 'message-context-batch-hide' : 'message-context-batch-show',
            successText: (targetHidden ? '已在上下文中隐藏本消息全部 ' : '已恢复开启本消息全部 ') + inspection.action.summary,
            project() {
                if (messageItem.dataset.vcpDomEvicted !== 'true') {
                    if (batchTools.changedCount > 0) {
                        const renderedBubbles = collectRenderedToolResultBubbles(messageItem);
                        let syncedAllToolBubbles = renderedBubbles.length === batchTools.blocks.length;
                        if (syncedAllToolBubbles) {
                            for (let i = 0; i < batchTools.blocks.length; i++) {
                                if (!syncToolResultBubbleVisibilityDom(renderedBubbles[i], null, batchTools.blocks[i].raw, targetHidden)) {
                                    syncedAllToolBubbles = false;
                                    break;
                                }
                            }
                        }
                        if (!syncedAllToolBubbles) {
                            updateMessageContent(messageId, updatedMessage.content);
                        }
                    }
                    if (attachmentsChangedCount > 0) {
                        const wrappers = messageItem.querySelectorAll('.message-attachments > .message-attachment-wrapper');
                        wrappers.forEach(wrapper => {
                            const eyeBtn = wrapper.querySelector(':scope > .message-attachment-eye-btn');
                            syncAttachmentVisibilityDom(wrapper, eyeBtn, targetHidden);
                        });
                    }
                }
            },
        });
        if (!result.success) return result;
        return {
            success: true,
            targetHidden,
            changedCount: totalChanged,
            toolChangedCount: batchTools.changedCount,
            attachmentChangedCount: attachmentsChangedCount,
        };
    }

    return { handleToolResultDeleteClick, inspectMessageContextVisibility, setMessageContextItemsVisibility };
}
