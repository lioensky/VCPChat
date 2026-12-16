const DEFAULT_SUMMARY_MAX_LENGTH = 80;
const DEFAULT_DEDUP_LIMIT = 200;
const SIDECHAT_TOPIC_PATTERN = /^sidechat_[0-9]+_[0-9a-f]+$/;

export function cleanDesktopNotificationSummary(rawText, maxLength = DEFAULT_SUMMARY_MAX_LENGTH) {
    let source = '';
    if (typeof rawText === 'string') {
        source = rawText;
    } else if (Array.isArray(rawText)) {
        source = rawText
            .map(part => (typeof part === 'string' ? part : (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')))
            .filter(Boolean)
            .join(' ');
    }
    if (!source) return '';
    let text = source;
    // 剥离思考链与工具块
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, ' ');
    text = text.replace(/<thinking>[\s\S]*?<\/thinking>/gi, ' ');
    text = text.replace(/<(think|thinking)>[\s\S]*$/gi, ' ');
    text = text.replace(/<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g, ' ');
    // 剥离 HTML 标签与常见 Markdown 修饰（保留 x < 10 这类数学比较）
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' [图片] ');
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    text = text.replace(/```[\s\S]*?```/g, ' [代码块] ');
    text = text.replace(/`([^`]*)`/g, '$1');
    text = text.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g, ' ');
    text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
    text = text.replace(/^[ \t]*>[ \t]?/gm, '');
    text = text.replace(/[*_~]+/g, '');
    text = text.replace(/\s+/g, ' ').trim();

    if (!text) return '';
    const chars = Array.from(text);
    if (chars.length <= maxLength) return text;
    return `${chars.slice(0, Math.max(1, maxLength - 1)).join('').trimEnd()}…`;
}

export function createDesktopTaskNotificationDeduper(maxSize = DEFAULT_DEDUP_LIMIT) {
    const seenIds = new Set();
    return {
        shouldAccept(messageId) {
            if (!messageId || typeof messageId !== 'string') return true;
            if (seenIds.has(messageId)) return false;
            if (seenIds.size >= maxSize) {
                const oldest = seenIds.values().next().value;
                if (oldest !== undefined) seenIds.delete(oldest);
            }
            seenIds.add(messageId);
            return true;
        },
        has(messageId) {
            return Boolean(messageId && seenIds.has(messageId));
        },
    };
}

const sharedDeduper = createDesktopTaskNotificationDeduper();

export function isEligibleSingleChatNotification(context) {
    if (!context || typeof context !== 'object') return false;
    if (context.isGroupMessage || context.groupId) return false;
    if (context.itemType === 'group') return false;
    if (typeof context.topicId === 'string' && SIDECHAT_TOPIC_PATTERN.test(context.topicId)) {
        return false;
    }
    return Boolean(context.agentId);
}

export async function resolveAgentAndTopicNames({
    context,
    selectedItem = null,
    getAgentConfig = null,
} = {}) {
    let agentName = typeof context?.agentName === 'string' ? context.agentName.trim() : '';
    let topicTitle = typeof context?.topicTitle === 'string' ? context.topicTitle.trim() : '';

    if (selectedItem && selectedItem.id === context?.agentId && !agentName) {
        agentName = typeof selectedItem.name === 'string' ? selectedItem.name.trim() : '';
    }

    if (typeof getAgentConfig === 'function' && context?.agentId && (!agentName || !topicTitle)) {
        try {
            const config = await getAgentConfig(context.agentId);
            if (!agentName && typeof config?.name === 'string') {
                agentName = config.name.trim();
            }
            if (!topicTitle && context.topicId && Array.isArray(config?.topics)) {
                const matchedTopic = config.topics.find(topic => topic?.id === context.topicId);
                if (typeof matchedTopic?.name === 'string') {
                    topicTitle = matchedTopic.name.trim();
                }
            }
        } catch {
            // 忽略读取助手配置异常，使用已有回退名称
        }
    }

    return {
        agentName: agentName || 'AI 助手',
        topicTitle,
    };
}

function formatErrorSummary(errorValue) {
    if (!errorValue) return '生成回复时发生错误';
    const raw = typeof errorValue === 'string'
        ? errorValue
        : (errorValue?.message || String(errorValue));
    return cleanDesktopNotificationSummary(raw) || '生成回复时发生错误';
}

export async function notifyDesktopTaskOutcome({
    api = null,
    deduper = sharedDeduper,
    status,
    messageId = '',
    context = null,
    content = '',
    error = null,
    isActiveTopic = false,
    selectedItem = null,
    getAgentConfig = null,
} = {}) {
    if (typeof api?.desktopTaskNotify !== 'function') {
        return { sent: false, reason: 'unavailable' };
    }
    if (status === 'cancelled') {
        return { sent: false, reason: 'cancelled' };
    }
    if (!isEligibleSingleChatNotification(context)) {
        return { sent: false, reason: 'ineligible' };
    }

    const normalizedStatus = status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : null;
    if (!normalizedStatus) {
        return { sent: false, reason: 'invalid-status' };
    }

    const summary = normalizedStatus === 'failed'
        ? formatErrorSummary(error)
        : cleanDesktopNotificationSummary(content);

    if (normalizedStatus === 'completed' && !summary) {
        return { sent: false, reason: 'empty' };
    }

    if (deduper && typeof deduper.shouldAccept === 'function' && !deduper.shouldAccept(messageId)) {
        return { sent: false, reason: 'duplicate' };
    }

    const resolvedNames = await resolveAgentAndTopicNames({
        context,
        selectedItem,
        getAgentConfig: getAgentConfig || (typeof api?.getAgentConfig === 'function' ? id => api.getAgentConfig(id) : null),
    });

    try {
        return await api.desktopTaskNotify({
            messageId: typeof messageId === 'string' ? messageId : '',
            status: normalizedStatus,
            agentName: resolvedNames.agentName,
            topicTitle: resolvedNames.topicTitle,
            summary,
            isActiveTopic: Boolean(isActiveTopic),
        });
    } catch {
        return { sent: false, reason: 'ipc-error' };
    }
}
