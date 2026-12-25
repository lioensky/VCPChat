'use strict';

const CHECK_MS = 1000;
const GRACE_MS = 10000; // 做完后再留一会儿，等摘要等收尾写完
const LIMIT_MS = 2 * 60 * 60 * 1000;

/**
 * 关窗后的驻留。原来到了该退出的地方先问 hold()：还有回复在生成，或还有已授权的连接，就不退出，隐到托盘继续。
 * 之后：窗口又显示出来 → 结束驻留；没有任务也没有连接满 graceMs，或驻留满 limitMs → 走正常退出流程。
 */
function createResidency({ busy, connections = () => 0, visible, quit, quitting = () => false, log = () => {}, logger = console,
    graceMs = GRACE_MS, limitMs = LIMIT_MS, checkMs = CHECK_MS, now = Date.now, setTimer = setInterval, clearTimer = clearInterval }) {
    let timer = null, since = 0, idleSince = null, hidden = [];

    const working = () => {
        try { return busy() || connections() > 0; }
        catch (error) { logger.warn('[StreamRuntime] 无法判断是否还有回复在生成:', error?.message || error); return false; }
    };

    function stop() {
        clearTimer(timer);
        timer = null;
        const restore = hidden;
        hidden = [];
        return restore;
    }

    function check() {
        if (quitting()) { stop(); return; }
        const shown = visible();
        if (shown.main) { // 用户回来了：一起隐藏的窗口也还给他
            for (const window of stop()) if (!window.isDestroyed()) window.showInactive();
            log('resident-end', { reason: 'window' });
            return;
        }
        if (shown.other) { since = now(); idleSince = null; return; } // 别的窗口还开着，应用本来就不该退出
        const at = now();
        if (working()) idleSince = null;
        else idleSince ??= at;
        const reason = at - since >= limitMs ? 'limit' : idleSince !== null && at - idleSince >= graceMs ? 'idle' : null;
        if (!reason) return;
        stop();
        log('resident-end', { reason });
        quit();
    }

    return Object.freeze({
        /** 返回 true 表示先不退出。windows 是这次要一起隐藏、回来时再显示的窗口。 */
        hold(windows = []) {
            if (quitting()) return false;
            if (timer === null) {
                if (!working()) return false;
                since = now();
                idleSince = null;
                timer = setTimer(check, checkMs);
                log('resident-start', {});
            }
            for (const window of windows) {
                if (window.isDestroyed() || !window.isVisible()) continue;
                window.hide();
                hidden.push(window);
            }
            return true;
        },
        get active() { return timer !== null; },
        dispose() { stop(); },
    });
}

module.exports = { createResidency };
