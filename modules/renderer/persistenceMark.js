/** 在气泡上标出保存状态：saving / saved / unsaved；unsaved 带原因提示。 */
export function markPersistence(root, messageId, state, error = '') {
    const ownerDocument = root.ownerDocument;
    const messageItem = root.querySelector(`.message-item[data-message-id="${messageId}"]`)
        || ownerDocument.querySelector(`.message-item[data-message-id="${messageId}"]`);
    if (!messageItem) return false;
    if (state) messageItem.dataset.vcpPersistenceState = state;
    else if (!messageItem.dataset.vcpPersistenceState) return true;
    else delete messageItem.dataset.vcpPersistenceState;
    if (state === 'saved' || state === 'unsaved') {
        delete messageItem.dataset.vcpTerminalPersisting;
        const Event = ownerDocument.defaultView?.CustomEvent ?? globalThis.CustomEvent;
        if (typeof Event === 'function') {
            messageItem.dispatchEvent(new Event('vcp:persistence-settled', { detail: { state } }));
        }
    }
    if (state === 'unsaved') {
        messageItem.dataset.vcpPersistenceError = String(error || '持久化失败');
        messageItem.setAttribute('aria-label', '消息尚未保存');
        messageItem.title = `消息尚未保存：${error || '持久化失败'}`;
    } else {
        delete messageItem.dataset.vcpPersistenceError;
        messageItem.removeAttribute('aria-label');
        messageItem.removeAttribute('title');
    }
    return true;
}
