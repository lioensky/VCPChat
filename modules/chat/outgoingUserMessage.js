/**
 * 输入框里的内容化成一条待提交的用户消息。主聊天与辅助对话共用，存进历史的形状因此一致。
 */
export function toMessageAttachments(files = []) {
    return files.map(file => {
        const data = file._fileManagerData || {};
        const editUid = file._clientEditUid || data._clientEditUid;
        return {
            type: data.type || file.file.type,
            src: file.localPath,
            name: file.originalName,
            size: file.file.size,
            ...(file.isLiveReference || data.isLiveReference ? { isLiveReference: true } : {}),
            ...(editUid ? { _clientEditUid: editUid } : {}),
            _fileManagerData: data,
        };
    });
}

export function createOutgoingUserMessage({ content, files = [], userName }) {
    return {
        role: 'user',
        name: userName || '用户',
        content,
        timestamp: Date.now(),
        id: `msg_${Date.now()}_user_${Math.random().toString(36).substring(2, 9)}`,
        attachments: toMessageAttachments(files),
    };
}

/** 退回或重发时，把消息里的附件还原成输入框里的样子。 */
export function toComposerAttachments(attachments = []) {
    return attachments.map(attachment => ({
        file: { name: attachment.name, type: attachment.type, size: attachment.size },
        localPath: attachment.src,
        originalName: attachment.name,
        isLiveReference: attachment.isLiveReference === true || attachment._fileManagerData?.isLiveReference === true,
        ...(attachment._clientEditUid ? { _clientEditUid: attachment._clientEditUid } : {}),
        _fileManagerData: attachment._fileManagerData || {},
    }));
}
