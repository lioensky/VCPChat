export function updateDrafts(drafts, preview) {
    if (preview === null) drafts.clear();
    else if (!Array.isArray(preview?.parts)) return false;
    for (const part of preview?.parts ?? []) {
        const index = part?.index;
        if (!Number.isSafeInteger(index) || index < 0 || index >= 1024) continue;
        const draft = drafts.get(index) ?? { index, name: '', arguments: '' };
        for (const key of ['name', 'arguments']) if (typeof part[key] === 'string') {
            draft[key] = preview.replace ? part[key] : draft[key] + part[key];
        }
        drafts.set(index, draft);
    }
    return true;
}

export function buildTerminalPayload(terminal, snapshot, drafts, streamOperationId) {
    let assistantSegments = snapshot?.assistantSegments;
    const text = snapshot?.text || '';
    if (drafts.size) {
        assistantSegments = [...(assistantSegments ?? (text ? [{ content: text }] : [])),
            { tool_call_draft: [...drafts.values()].sort((a,b) => a.index - b.index), status: 'interrupted' }];
    }
    let fullResponse = assistantSegments ? text : (terminal.fullResponse || text);
    if (terminal.kind === 'cancelled' && terminal.reason === 'user-stop' && !fullResponse.trim() && !assistantSegments) fullResponse = '用户已中止消息';
    const error = terminal.error?.message || terminal.error || '';
    if (terminal.kind === 'failed' && (fullResponse.trim() || assistantSegments)) {
        const warning = `\n\n> [!WARNING]\n> **流式响应中断**: ${error || '未知连接错误'}。已保存已接收的部分内容。`;
        fullResponse += warning;
        if (assistantSegments) assistantSegments = [...assistantSegments, { content: warning }];
    }
    return { fullResponse, error, streamOperationId, usage: terminal.kind === 'completed' ? terminal.usage : undefined,
        ...(assistantSegments ? { assistantSegments } : {}) };
}
