/**
 * 聊天核心进程的现状在窗口的一端：启动时问一次，之后听主进程的通知。
 * 核心不在运行时，输入框上方要有一行说明，发送先拦下（草稿留在输入框里）；它恢复后说明自行撤掉，窗口不用重新加载。
 */
const DOWN = new Set(['restarting', 'blocked', 'stopped']);

export const isCoreDown = state => DOWN.has(state?.status);

/** 输入框上方那一行：没有可说的返回 null。起不来的故障带“重试”。 */
export function describeCoreNotice(state) {
    if (!isCoreDown(state)) return null;
    return {
        text: state.message || '聊天核心未运行，正在重新启动',
        ...(state.status === 'blocked' ? { action: '重试' } : {}),
    };
}

/**
 * 核心不在运行时，画面上还在回复中的气泡不会再有新内容：让它停在原处，不再显得仍在生成。
 * 沿用滚动优化停住屏幕外消息的那个类（vcp-paused，动画定格），不另立样式；自己停下的另记一笔，
 * 恢复时只放开这些，滚动优化在此期间也不放开它们（见 visibilityOptimizer 的 resumeMessageAnimations）。
 * 核心恢复后视图重连，这些气泡照第一帧接着画或按历史重画。
 */
export function showCorePause(root, down) {
    if (!root?.querySelectorAll) return;
    if (down) {
        for (const item of root.querySelectorAll('.message-item.streaming, .message-item.thinking')) {
            if (item.classList.contains('vcp-paused')) continue; // 已被滚动优化停下，归它管
            item.dataset.vcpCorePaused = 'true';
            item.classList.add('vcp-paused');
        }
        return;
    }
    for (const item of root.querySelectorAll('[data-vcp-core-paused]')) {
        delete item.dataset.vcpCorePaused;
        item.classList.remove('vcp-paused');
    }
}

export function createChatCoreStatus({ api, onChange, reportError = console.error }) {
    let state = null;
    let disposed = false;
    const apply = next => {
        if (disposed || !next?.status) return;
        state = next;
        try { onChange?.(state); }
        catch (error) { reportError('[ChatCore] state listener failed', error); }
    };
    const stop = api.onChatCoreState?.(apply);
    // 通知先到的以通知为准：问到的那一份可能已经过时。
    Promise.resolve(api.getChatCoreState?.()).then(first => { if (!state) apply(first); })
        .catch(error => reportError('[ChatCore] state', error));
    return {
        get: () => state,
        isDown: () => isCoreDown(state),
        /** 发送前问一句：核心不在运行时返回原因，否则为 null。 */
        sendRefusal: () => (isCoreDown(state) ? '聊天核心未运行' : null),
        async retry() {
            try { apply(await api.retryChatCore?.()); }
            catch (error) { reportError('[ChatCore] retry', error); }
        },
        dispose() {
            disposed = true;
            stop?.();
        },
    };
}
