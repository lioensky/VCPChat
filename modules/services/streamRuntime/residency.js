'use strict';

const CHECK_MS = 1000;
const GRACE_MS = 10000; // 做完后再留一会儿，等摘要等收尾写完
const LIMIT_MS = 2 * 60 * 60 * 1000;

/**
 * 关窗后的驻留。原来到了该退出的地方先问 hold()：还有回复在主进程里生成就不退出，隐到托盘继续。
 * 之后：主窗口又显示出来 → 结束驻留；没有任务也没有已授权的连接满 graceMs，或驻留满 limitMs → 走正常退出流程。
 * 用户明确退出（托盘“退出”、右上角关闭后确认、系统关机）不经过这里。
 */
function createResidency({ generating, busy, connections = () => 0, visible, quit, quitting = () => false, log = () => {}, logger = console,
    graceMs = GRACE_MS, limitMs = LIMIT_MS, checkMs = CHECK_MS, now = Date.now, setTimer = setInterval, clearTimer = clearInterval }) {
    let timer = null, since = 0, idleSince = null;

    const working = () => {
        try { return busy() || connections() > 0; }
        catch (error) { logger.warn('[StreamRuntime] 无法判断是否还有回复在生成:', error?.message || error); return false; }
    };

    function stop() {
        clearTimer(timer);
        timer = null;
    }

    function check() {
        if (quitting()) { stop(); return; }
        const shown = visible();
        if (shown.main) { // 用户回来了
            stop();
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
        /** 返回 true 表示先不退出。window 是这次要隐到托盘的窗口。 */
        hold(window = null) {
            if (quitting()) return false;
            if (timer === null) {
                if (!generating() || !working()) return false; // 只有排队、只有连接都不驻留
                since = now();
                idleSince = null;
                timer = setTimer(check, checkMs);
                log('resident-start', {});
            }
            window?.hide();
            return true;
        },
        get active() { return timer !== null; },
        dispose() { stop(); },
    });
}

module.exports = { createResidency };
