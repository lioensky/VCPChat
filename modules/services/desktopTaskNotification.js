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

module.exports = {
    collapseText,
    isMainWindowForeground,
    focusMainWindowSafely,
    formatDesktopNotificationContent,
    resolveNotificationIcon,
    createDesktopTaskNotificationService,
};
