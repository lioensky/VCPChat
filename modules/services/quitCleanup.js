'use strict';
const { within } = require('./quitReplies');

/**
 * 退出时停掉各项服务，设计见 docs/VChat-Stream-Core-P2-Host.md“退出”。在回复和历史写完之后调用。
 * steps：[{ name, stop, forceStop }]，依次停；一步出错不影响后面的。
 * 合计到点还没停完就不再等：没停下和没轮到的都调用 forceStop（可选），只结束该服务自己启动的进程。
 */
const QUIT_CLEANUP_LIMIT_MS = 10000;
const FORCE_STOP_MS = 1000; // 留给强制结束的时间，算在总时限里

async function runQuitSteps(steps, { limitMs = QUIT_CLEANUP_LIMIT_MS, forceMs = FORCE_STOP_MS, onOverdue = null, logger = console } = {}) {
    let current = 0, expired = false;
    const run = async () => {
        for (; current < steps.length && !expired; current++) {
            try { await steps[current].stop(); }
            catch (error) { logger.warn(`[Quit] ${steps[current].name} 停止时出错:`, error?.message || error); }
        }
    };
    if (await within(run(), limitMs - forceMs)) return null;
    expired = true;
    const [stuck, ...rest] = steps.slice(current);
    const overdue = { step: stuck.name, skipped: rest.map(step => step.name) };
    logger.error(`[Quit] 退出清理超过 ${limitMs / 1000} 秒，没停下的是 ${overdue.step}，没轮到的是 ${overdue.skipped.join('、') || '无'}，强制结束后退出`);
    onOverdue?.(overdue);
    await within(Promise.all([stuck, ...rest].map(async step => {
        try { await step.forceStop?.(); }
        catch (error) { logger.warn(`[Quit] ${step.name} 强制结束时出错:`, error?.message || error); }
    })), forceMs);
    return overdue;
}

/**
 * 划词助手和语音窗口关闭时先隐藏，把对话存成话题后才真正关掉。退出时等还在存的存完，到点放行。
 * 在应用自己隐藏全部窗口之前调用，此时隐藏着的就是用户已经关掉的。返回的函数用来等待。
 */
const WINDOW_SAVE_LIMIT_MS = 3000;
function trackSavingWindows(windows) {
    const saving = windows.filter(window => !window.isDestroyed() && !window.isVisible() && !window.isMinimized()
        && /\/(assistant|voicechat)\.html/.test(window.webContents.getURL()));
    const closed = Promise.all(saving.map(window => new Promise(resolve => window.once('closed', resolve))));
    return (limitMs = WINDOW_SAVE_LIMIT_MS) => (saving.length ? within(closed, limitMs) : Promise.resolve(true));
}

module.exports = { QUIT_CLEANUP_LIMIT_MS, runQuitSteps, trackSavingWindows };
