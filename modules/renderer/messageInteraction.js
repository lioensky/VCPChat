// 隐藏图标（Eye-Off：当前正常注入，点击后在上下文中隐藏）
export const TOOL_RESULT_HIDE_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;

// 显示/恢复图标（Eye：当前已被隐藏，点击后恢复注入上下文）
export const TOOL_RESULT_SHOW_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;

export function currentAttachmentScope(refs) {
    const item = refs.currentSelectedItemRef?.get?.();
    return { itemType: item?.type || 'agent', itemId: item?.id || null, topicId: refs.currentTopicIdRef?.get?.() || null };
}

export function isMessageBusy(item, streams, id = item?.dataset?.messageId) {
    return Boolean(item?.matches?.('.streaming, .thinking, .editing, .message-item-editing, .side-chat-editing') || streams?.isMessageActive?.(id));
}
