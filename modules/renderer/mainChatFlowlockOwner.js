import { createOwnedPreloadSubscription } from './ownedPreloadSubscription.js';

/**
 * Owns the plugin commands that read or edit the main composer, and their request/response lifecycle.
 * 心流锁的启停、提示词与状态查询在主进程处理（desktopRemoteHandlers → flowlockService），不经过这里。
 */
export function createMainChatFlowlockOwner({ subscriptions = {}, messageInput, uiHelperFunctions, sendResponse, reportError = console.error } = {}) {
    const receipts = []; let mounted = false; let disposed = false;
    const respond = (data, result, lifecycle = null) => {
        if (disposed || lifecycle?.isActive?.() === false || !data?.requestId || typeof sendResponse !== 'function') return;
        try { sendResponse(data, result); } catch (error) { reportError('[MainChatFlowlockOwner] response failed', error); }
    };
    const resize = () => uiHelperFunctions?.autoResizeTextarea?.(messageInput);
    const handle = async (data = {}, lifecycle = null) => {
        if (disposed || lifecycle?.isActive?.() === false) return;
        const { command, promptSource, target, oldText, newText } = data;
        try {
            switch (command) {
                case 'prompter': if (!promptSource) throw new Error('Missing promptSource for prompter command'); if (messageInput) { const value = messageInput.value || ''; messageInput.value = value + (value ? ' ' : '') + `[来自: ${promptSource}]`; resize(); } break;
                case 'clear': if (messageInput) { messageInput.value = ''; resize(); } break;
                case 'remove': if (!target) throw new Error('Missing target for remove command'); if (messageInput) { messageInput.value = (messageInput.value || '').split(target).join(''); resize(); } break;
                case 'edit': if (!oldText || newText === undefined) throw new Error('Missing oldText or newText for edit command'); if (messageInput) { const value = messageInput.value || ''; const index = value.indexOf(oldText); if (index !== -1) messageInput.value = value.slice(0, index) + newText + value.slice(index + oldText.length); resize(); } break;
                case 'get': if (!messageInput) throw new Error('Message input element not found'); respond(data, { command: 'get', success: true, content: messageInput.value || '' }, lifecycle); return;
                default: throw new Error(`Unknown flowlock command: ${command}`);
            }
            respond(data, { command, success: true }, lifecycle);
        } catch (error) { reportError('[MainChatFlowlockOwner] command failed', error); respond(data, { command, success: false, error: error?.message || String(error) }, lifecycle); }
    };
    const mount = () => { if (disposed) throw new Error('MainChatFlowlockOwner is disposed'); if (mounted) return; mounted = true; for (const subscribe of [subscriptions.command, subscriptions.request]) if (typeof subscribe === 'function') receipts.push(createOwnedPreloadSubscription({ subscribe, consume: handle, reportError })); };
    const dispose = async () => { if (disposed) return; disposed = true; await Promise.allSettled(receipts.splice(0).map(receipt => receipt.dispose())); };
    return Object.freeze({ mount, dispose, handle });
}
