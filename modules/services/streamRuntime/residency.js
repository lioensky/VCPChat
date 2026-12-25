'use strict';

const CHECK_MS = 1000;
const GRACE_MS = 10000; // 做完后再留一会儿，等摘要等收尾写完
const LIMIT_MS = 2 * 60 * 60 * 1000;

/**
 * 关窗后的驻留。原来到了该退出的地方先问 hold()：还有回复在主进程里生成，或自动续聊已排好下一轮，就不退出，隐到托盘继续。
 * 还开着别的窗口时也只隐藏：主窗口销毁后，从托盘和再次启动都打不开它，桌宠也会跟着消失。
 * 之后：主窗口又显示出来 → 结束驻留；没有任务也没有已授权的连接满 graceMs，或没有别的窗口开着满 limitMs → 走正常退出流程。
 * 用户明确退出（托盘“退出”、右上角关闭后确认、系统关机）不经过这里。
 */
function createResidency({ generating, upcoming = null, busy, connections = () => 0, visible, quit, quitting = () => false, log = () => {}, logger = console,
    graceMs = GRACE_MS, limitMs = LIMIT_MS, checkMs = CHECK_MS, now = Date.now, setTimer = setInterval, clearTimer = clearInterval }) {
    let timer = null, since = 0, idleSince = null, asking = false;
    let closing = false, declined = false; // 关窗时正在问有没有下一轮；问过了，没有

    const working = () => {
        try { return busy() || connections() > 0; }
        catch (error) { logger.warn('[StreamRuntime] 无法判断是否还有回复在生成:', error?.message || error); return false; }
    };

    function stop() {
        clearTimer(timer);
        timer = null;
    }

    /** 自动续聊两轮之间没有回复在生成，但下一轮已经排好。 */
    async function waiting() {
        try { return Boolean(await upcoming?.()); }
        catch (error) { logger.warn('[StreamRuntime] 无法判断是否还有待触发的任务:', error?.message || error); return false; }
    }

    function start() {
        since = now();
        idleSince = null;
        timer = setTimer(check, checkMs);
        log('resident-start', {});
    }

    async function check() {
        if (quitting()) { stop(); return; }
        const shown = visible();
        if (shown.main) { // 用户回来了
            stop();
            log('resident-end', { reason: 'window' });
            return;
        }
        const at = now();
        if (shown.other) { since = at; idleSince = null; return; } // 别的窗口还开着，应用本来就不该退出，上限也从头算
        if (working()) idleSince = null;
        else idleSince ??= at;
        const reason = at - since >= limitMs ? 'limit' : idleSince !== null && at - idleSince >= graceMs ? 'idle' : null;
        if (!reason || asking) return;
        if (reason === 'idle') {
            asking = true;
            const more = await waiting();
            asking = false;
            if (more) idleSince = null;
            if (more || timer === null || quitting() || working() || visible().main || visible().other) return;
        }
        stop();
        log('resident-end', { reason });
        quit();
    }

    const replying = () => generating() && working(); // 只有排队、只有连接都不驻留

    /** 有没有下一轮只有窗口知道：先不关，问到了再隐藏或照原样关闭。 */
    async function askBeforeClosing(window) {
        closing = true;
        const more = await waiting();
        closing = false;
        if (quitting() || window.isDestroyed()) return;
        if (more || replying()) {
            if (timer === null) start();
            window.hide();
        } else {
            declined = true;
            window.close();
        }
    }

    return Object.freeze({
        /** 返回 true 表示先不关。window 是这次要隐到托盘的窗口。 */
        hold(window) {
            if (quitting()) return false;
            const asked = declined;
            declined = false;
            if (timer === null) {
                if (!replying() && !visible().other) {
                    if (asked || !upcoming) return false;
                    if (!closing) void askBeforeClosing(window);
                    return true;
                }
                start();
            }
            window.hide();
            return true;
        },
        get active() { return timer !== null; },
        dispose() { stop(); },
    });
}

module.exports = { createResidency };
