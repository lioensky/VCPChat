import {
    getAttachmentIdentityKey,
    toMessageAttachment,
    cloneAttachmentForCopy,
} from './attachmentSortable.js';

const fileKey = att => att?.src || att?.internalPath || att?.path || att?.id || att?.name || '';

/** 有持久化 UID 时不能退回到另一个同名附件。旧历史可能尚未写入 UID。 */
export function resolveTargetAttachmentSlot(list, attachment, index, explicitUid = null) {
    if (!Array.isArray(list) || !attachment) return -1;
    const uid = explicitUid || getAttachmentIdentityKey(attachment);
    if (uid) {
        const slot = list.findIndex(item => getAttachmentIdentityKey(item) === uid);
        if (slot >= 0) return slot;
    }
    const key = fileKey(attachment);
    const eligible = item => item && (!uid || !getAttachmentIdentityKey(item));
    if (Number.isInteger(index) && eligible(list[index]) && (key ? fileKey(list[index]) === key : !uid)) {
        return index;
    }
    if (!key) return -1;
    const matches = item => eligible(item) && fileKey(item) === key;
    const slot = list.findIndex(matches);
    return slot >= 0 && list.findLastIndex(matches) === slot ? slot : -1;
}

function editable(message) {
    return message?.role === 'user' && !message.contextCompaction && !message.vcpContextCheckpoint;
}

/**
 * 在同一份最新历史上校验并构造两端变更。失败返回原引用，调用方据此判断是否变更。
 * 不持有视图、锁或提交状态；冲突重试必须重新解析源位置。
 */
export function transferMessageAttachment(history, {
    sourceMessageId, targetMessageId, sourceIndex, sourceUid, attachment,
    insertIndex, mode = 'move', preserveHiddenOnCopy = false,
}) {
    if (!sourceMessageId || !targetMessageId || sourceMessageId === targetMessageId ||
        !attachment || !['move', 'copy'].includes(mode)) return history;
    const target = history.find(message => message?.id === targetMessageId);
    if (!editable(target)) return history;
    const source = history.find(message => message?.id === sourceMessageId);
    let incoming;
    let remaining;
    if (mode === 'move') {
        if (!editable(source)) return history;
        const slot = resolveTargetAttachmentSlot(source.attachments, attachment, sourceIndex, sourceUid);
        if (slot < 0) return history;
        incoming = toMessageAttachment(source.attachments[slot], { preserveUid: true, preserveHidden: true });
        remaining = source.attachments.slice();
        remaining.splice(slot, 1);
    } else {
        incoming = cloneAttachmentForCopy(attachment, {
            targetShape: 'message', preserveHidden: preserveHiddenOnCopy,
        });
    }
    if (!incoming) return history;
    const attachments = Array.isArray(target.attachments) ? target.attachments.slice() : [];
    const at = Number.isInteger(insertIndex)
        ? Math.max(0, Math.min(attachments.length, insertIndex)) : attachments.length;
    attachments.splice(at, 0, incoming);
    return history.map(message => {
        if (message === target) return { ...message, attachments };
        if (remaining && message === source) return { ...message, attachments: remaining };
        return message;
    });
}