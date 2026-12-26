const fs = require('fs');
const path = require('path');

const MAX_SUMMARY_LENGTH = 80;
const MAX_TITLE_LENGTH = 64;
const CLEANUP_TIMEOUT_MS = 60 * 1000;

function collapseText(value, maxLength) {
    if (typeof value !== 'string') return '';
    const collapsed = value.replace(/\s+/g, ' ').trim();
    if (!collapsed) return '';
    const chars = Array.from(collapsed);
    if (chars.length <= maxLength) return collapsed;
    return `${chars.slice(0, Math.max(1, maxLength - 1)).join('').trimEnd()}…`;
}

function isMainWindowForeground(win) {
    if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) {
        return false;
    }
    try {
        const visible = typeof win.isVisible === 'function' ? win.isVisible() : false;
        const minimized = typeof win.isMinimized === 'function' ? win.isMinimized() : false;
        const focused = typeof win.isFocused === 'function' ? win.isFocused() : false;
        return Boolean(visible && !minimized && focused);
    } catch {
        return false;
    }
}

function focusMainWindowSafely(win) {
    if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) {
        return false;
    }
    try {
        if (typeof win.isMinimized === 'function' && win.isMinimized() && typeof win.restore === 'function') {
            win.restore();
        }
        if (typeof win.isVisible === 'function' && !win.isVisible() && typeof win.show === 'function') {
            win.show();
        }
        if (typeof win.focus === 'function') {
            win.focus();
        }
        return true;
    } catch {
        return false;
    }
}

function formatDesktopNotificationContent(payload) {
    if (!payload || typeof payload !== 'object') return null;

    const status = payload.status === 'failed' ? 'failed' : payload.status === 'completed' ? 'completed' : null;
    if (!status) return null;

    const agentName = collapseText(payload.agentName, 32) || 'AI 助手';
    const topicTitle = collapseText(payload.topicTitle, 32);
    const summary = collapseText(payload.summary, MAX_SUMMARY_LENGTH);

    if (status === 'completed' && !summary) {
        return null;
    }

    const rawTitle = status === 'failed'
        ? `${agentName} 回复失败`
        : `${agentName} 已完成回复`;
    const title = collapseText(rawTitle, MAX_TITLE_LENGTH);
    const bodyText = summary || (status === 'failed' ? '生成回复时发生错误' : '');
    const body = topicTitle ? `[${topicTitle}] ${bodyText}` : bodyText;

    if (!body) return null;
    return { title, body };
}

function resolveNotificationIcon(projectRoot) {
    if (!projectRoot || typeof projectRoot !== 'string') return undefined;
    try {
        const candidate = path.join(projectRoot, 'assets', 'icon.png');
        return fs.existsSync(candidate) ? candidate : undefined;
    } catch {
        return undefined;
    }
}

function createDesktopTaskNotificationService({
    getMainWindow,
    settingsManager,
    projectRoot = '',
    NotificationClass = null,
    isSupported = null,
} = {}) {
    const activeNotifications = new Set();
    const iconPath = resolveNotificationIcon(projectRoot);

    function getNotificationConstructor() {
        if (NotificationClass) return NotificationClass;
        try {
            return require('electron')?.Notification || null;
        } catch {
            return null;
        }
    }

    async function notify(payload) {
        if (!payload || typeof payload !== 'object') {
            return { sent: false, reason: 'invalid-payload' };
        }
        if (payload.status === 'cancelled') {
            return { sent: false, reason: 'cancelled' };
        }

        let settings = null;
        try {
            settings = typeof settingsManager?.readSettings === 'function'
                ? await settingsManager.readSettings()
                : null;
        } catch (error) {
            console.warn('[DesktopTaskNotification] 读取全局设置失败:', error?.message || error);
            return { sent: false, reason: 'settings-error' };
        }

        if (settings?.enableDesktopTaskNotification !== true) {
            return { sent: false, reason: 'disabled' };
        }

        const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
        if (payload.isActiveTopic === true && isMainWindowForeground(mainWindow)) {
            return { sent: false, reason: 'foreground' };
        }

        const formatted = formatDesktopNotificationContent(payload);
        if (!formatted) {
            return { sent: false, reason: 'empty' };
        }

        const Notif = getNotificationConstructor();
        const supported = typeof isSupported === 'function'
            ? Boolean(isSupported(Notif))
            : Boolean(Notif && typeof Notif.isSupported === 'function' && Notif.isSupported());

        if (!Notif || !supported) {
            return { sent: false, reason: 'unsupported' };
        }

        let release = null;
        try {
            const options = {
                title: formatted.title,
                body: formatted.body,
                ...(iconPath ? { icon: iconPath } : {}),
            };
            const notification = new Notif(options);
            activeNotifications.add(notification);

            let released = false;
            let cleanupTimer = null;
            release = () => {
                if (released) return;
                released = true;
                if (cleanupTimer) {
                    clearTimeout(cleanupTimer);
                    cleanupTimer = null;
                }
                activeNotifications.delete(notification);
            };

            cleanupTimer = setTimeout(release, CLEANUP_TIMEOUT_MS);
            if (typeof cleanupTimer.unref === 'function') {
                cleanupTimer.unref();
            }

            if (typeof notification.on === 'function') {
                notification.on('click', () => {
                    release();
                    const currentWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
                    focusMainWindowSafely(currentWindow);
                });
                notification.on('close', release);
                notification.on('failed', release);
            }

            if (typeof notification.show === 'function') {
                notification.show();
            }
            return { sent: true };
        } catch (error) {
            if (typeof release === 'function') release();
            console.warn('[DesktopTaskNotification] 发送系统通知失败:', error?.message || error);
            return { sent: false, reason: 'error' };
        }
    }

    return {
        notify,
        _activeCount: () => activeNotifications.size,
    };
}

const SIDECHAT_TOPIC_PATTERN = /^sidechat_[0-9]+_[0-9a-f]+$/;

/** 回复正文清成一行通知摘要：去掉思考链、工具块、HTML 与 Markdown 修饰。 */
function cleanDesktopNotificationSummary(rawText, maxLength = MAX_SUMMARY_LENGTH) {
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

/** 只通知单聊主话题的回复：群聊与辅助对话的子话题不通知。 */
function isEligibleSingleChatNotification(context) {
    if (!context || typeof context !== 'object') return false;
    if (context.isGroupMessage || context.groupId) return false;
    if (context.itemType === 'group') return false;
    if (typeof context.topicId === 'string' && SIDECHAT_TOPIC_PATTERN.test(context.topicId)) {
        return false;
    }
    return Boolean(context.agentId);
}

async function resolveAgentAndTopicNames({ context, getAgentConfig = null } = {}) {
    let agentName = typeof context?.agentName === 'string' ? context.agentName.trim() : '';
    let topicTitle = typeof context?.topicTitle === 'string' ? context.topicTitle.trim() : '';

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

/**
 * 一条单聊回复的结局化成系统通知。在主进程里做，不需要窗口；
 * “每条回复只通知一次”由调用方保证（chatReplyFinish 的落盘账）。
 * @param {object} deps
 * @param {{ notify: Function }} deps.service createDesktopTaskNotificationService 的结果
 * @param {(agentId: string) => Promise<object>} [deps.getAgentConfig] 用来取助手名与话题标题
 */
function createReplyOutcomeNotifier({ service, getAgentConfig = null }) {
    return async function notifyReplyOutcome({
        status, messageId = '', context = null, content = '', error = null, isActiveTopic = false,
    } = {}) {
        if (status === 'cancelled') return { sent: false, reason: 'cancelled' };
        if (!isEligibleSingleChatNotification(context)) return { sent: false, reason: 'ineligible' };
        const normalizedStatus = status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : null;
        if (!normalizedStatus) return { sent: false, reason: 'invalid-status' };

        const summary = normalizedStatus === 'failed' ? formatErrorSummary(error) : cleanDesktopNotificationSummary(content);
        if (normalizedStatus === 'completed' && !summary) return { sent: false, reason: 'empty' };

        const names = await resolveAgentAndTopicNames({ context, getAgentConfig });
        return service.notify({
            messageId: typeof messageId === 'string' ? messageId : '',
            status: normalizedStatus,
            agentName: names.agentName,
            topicTitle: names.topicTitle,
            summary,
            isActiveTopic: Boolean(isActiveTopic),
        });
    };
}

module.exports = {
    cleanDesktopNotificationSummary,
    isEligibleSingleChatNotification,
    resolveAgentAndTopicNames,
    createReplyOutcomeNotifier,
    collapseText,
    isMainWindowForeground,
    focusMainWindowSafely,
    formatDesktopNotificationContent,
    resolveNotificationIcon,
    createDesktopTaskNotificationService,
};
