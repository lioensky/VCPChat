'use strict';

/*
 * 终端池。原来 Windows 下只有一个 PTY，用户、侧栏和所有 Agent 共用一个全局 FIFO 队列，
 * 一条命令超时或出错就清空整个队列，无关的调用被连坐取消；一个 Agent cd，所有人的目录都跟着变。
 * 现在按“哪条活在用”分终端：
 * - 不带 terminalId 的调用拿一个空闲的 Agent 终端；都忙就新开一个，上限 maxAgentTerminals；到上限就在池上排队等。
 * - 带 terminalId 的调用复用那个终端（目录、环境变量都还在），只排在这个终端自己的队列里。
 * - 每个终端一把执行租约：拿到租约才能往它的 PTY 里写命令，命令的回执回来（或会话被重建）才还。
 * - 失败只影响出事的那个终端：排队超时、取消都只移除自己；别的终端照常。
 * - 用户手动用的终端（id 为 user）单独一个，不进 Agent 的自动分配，也不回收。
 * - 空闲的 Agent 终端到时回收。
 * 本模块只管调度，不碰 PTY：创建和销毁由调用方（PowerShellExecutor.js）传进来，单元测试可以直接用假的。
 * 参考上游 VCPToolBox SSHManager（按 hostId::terminalId 分槽排队、租约计数）与 LinuxShellExecutor。
 */

const USER_TERMINAL_ID = 'user';

const DEFAULT_POOL_OPTIONS = Object.freeze({
    maxAgentTerminals: 5,
    queueLimit: 5,
    queueWaitMs: 60000,
    idleReclaimMs: 15 * 60 * 1000,
    sweepIntervalMs: 60000,
});

class TerminalPoolError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
        if (['QUEUE_TIMEOUT', 'QUEUE_FULL', 'BLOCKED'].includes(code)) {
            this[Symbol.for('vcp.audit.outcome')] = `terminal_${code.toLowerCase()}`;
        }
    }
}

function createTerminalPool(options = {}) {
    const config = { ...DEFAULT_POOL_OPTIONS, ...options };
    const createTerminal = config.createTerminal || ((terminal) => terminal);
    const destroyTerminal = config.destroyTerminal || (() => {});
    const describeBusy = config.describeBusy || (() => '');
    const now = config.now || Date.now;
    const timers = {
        setTimeout: config.setTimeout || setTimeout,
        clearTimeout: config.clearTimeout || clearTimeout,
        setInterval: config.setInterval || setInterval,
        clearInterval: config.clearInterval || clearInterval,
    };

    /** @type {Map<string, object>} */
    const terminals = new Map();
    const poolWaiters = [];
    const listeners = new Set();
    let sequence = 0;
    let sweepTimer = null;
    let disposed = false;

    function emitChange(reason, terminal = null) {
        for (const listener of listeners) {
            try {
                listener({ reason, terminalId: terminal ? terminal.id : null });
            } catch (error) {
                console.error('[TerminalPool] listener failed:', error);
            }
        }
    }

    function newRecord(id, kind) {
        const at = now();
        return {
            id,
            kind,
            lease: null,
            queue: [],
            interactive: false,
            interaction: null,
            broken: false,
            // 两类终端共用一个编辑状态。held 兼容原有的池状态读取。
            manualInputPending: false,
            get held() { return this.kind === 'agent' && this.manualInputPending; },
            createdAt: at,
            lastActivityAt: at,
            removed: false,
        };
    }

    function addTerminal(id, kind) {
        const record = newRecord(id, kind);
        terminals.set(id, record);
        createTerminal(record);
        emitChange('created', record);
        return record;
    }

    function get(id) {
        if (typeof id !== 'string' || !id) return null;
        return terminals.get(id) || null;
    }

    function ensureUserTerminal() {
        return get(USER_TERMINAL_ID) || addTerminal(USER_TERMINAL_ID, 'user');
    }

    function agentTerminals() {
        return [...terminals.values()].filter(terminal => terminal.kind === 'agent');
    }

    function isFree(terminal) {
        return !terminal.removed && !terminal.lease && terminal.queue.length === 0
            && !terminal.interactive && !terminal.broken && !terminal.manualInputPending;
    }

    function touch(terminal) {
        if (terminal) terminal.lastActivityAt = now();
    }

    function blockedReason(terminal) {
        if (terminal.broken) {
            return `终端 ${terminal.id} 上一条命令的执行回执异常，仍按占用处理；用 newSession:true 重建它，或不带 terminalId 换一个终端。`;
        }
        if (terminal.lease && terminal.lease.background) {
            const detail = describeBusy(terminal);
            return `终端 ${terminal.id} 正在运行后台任务${detail ? ` ${detail}` : ''}；等它结束（QueryBackgroundTask），`
                + '或不带 terminalId 用另一个终端。';
        }
        return '';
    }

    function grant(terminal, owner) {
        const lease = {
            terminal,
            owner,
            background: false,
            released: false,
            release() {
                if (lease.released) return;
                lease.released = true;
                if (terminal.lease === lease) terminal.lease = null;
                touch(terminal);
                dispatch(terminal);
                emitChange('released', terminal);
            },
        };
        terminal.lease = lease;
        touch(terminal);
        emitChange('leased', terminal);
        return lease;
    }

    function settleWaiter(waiter) {
        if (waiter.timer) timers.clearTimeout(waiter.timer);
        waiter.timer = null;
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener?.('abort', waiter.onAbort);
    }

    /** 终端空出来后：先给它自己队列里的人，再给池上等着的人（只有 Agent 终端） */
    function dispatch(terminal) {
        if (terminal.removed || terminal.lease || terminal.broken || terminal.manualInputPending) return;
        const next = terminal.queue.shift();
        if (next) {
            if (next.manual) {
                next.deliver(next.data);
                emitChange('input', terminal);
                return;
            }
            settleWaiter(next);
            next.resolve(grant(terminal, next.owner));
            return;
        }
        if (terminal.kind === 'agent' && !terminal.interactive) servePoolWaiters();
    }

    function servePoolWaiters() {
        while (poolWaiters.length > 0) {
            const terminal = pickFreeAgentTerminal() || (agentTerminals().length < config.maxAgentTerminals
                ? addTerminal(`t${++sequence}`, 'agent')
                : null);
            if (!terminal) return;
            const waiter = poolWaiters.shift();
            settleWaiter(waiter);
            waiter.resolve(grant(terminal, waiter.owner));
        }
    }

    function pickFreeAgentTerminal() {
        // 编号小的先用：同一段时间里反复出现的总是那几个终端，侧栏不会一直冒新标签
        return agentTerminals().find(isFree) || null;
    }

    function waitFor(list, owner, { signal, timeoutMessage, terminal, label }) {
        return new Promise((resolve, reject) => {
            const waiter = { owner, label, resolve, reject, timer: null, signal, onAbort: null };
            const leave = (error) => {
                const index = list.indexOf(waiter);
                if (index === -1) return;
                list.splice(index, 1);
                settleWaiter(waiter);
                reject(error);
                if (terminal) emitChange('dequeued', terminal);
            };
            waiter.leave = leave;
            if (signal && signal.aborted) {
                reject(new TerminalPoolError('CANCELLED', '调用已取消。'));
                return;
            }
            waiter.timer = timers.setTimeout(() => leave(new TerminalPoolError('QUEUE_TIMEOUT', timeoutMessage)),
                config.queueWaitMs);
            if (signal) {
                waiter.onAbort = () => leave(new TerminalPoolError('CANCELLED', '调用已取消，已从排队中移除。'));
                signal.addEventListener?.('abort', waiter.onAbort, { once: true });
            }
            // 还在输入的草稿不占提交顺序，回车后才排在后续点名调用前。
            const draft = list.findIndex(item => item.manual && !item.complete);
            if (draft === -1) list.push(waiter);
            else list.splice(draft, 0, waiter);
            if (terminal) emitChange('queued', terminal);
        });
    }

    /**
     * 拿一个终端的执行租约。
     * @param {{ terminalId?: string, owner?: string, signal?: AbortSignal, allowBlocked?: boolean }} request
     * @returns {Promise<object>} lease：{ terminal, release(), background }
     */
    function acquire(request = {}) {
        if (disposed) return Promise.reject(new TerminalPoolError('DISPOSED', '终端池已关闭。'));
        const owner = request.owner || '';
        if (request.terminalId) {
            const terminal = get(request.terminalId)
                || (request.terminalId === USER_TERMINAL_ID ? ensureUserTerminal() : null);
            if (!terminal) {
                return Promise.reject(new TerminalPoolError('NOT_FOUND',
                    `终端 ${request.terminalId} 不存在（可能已空闲回收或 Chat 重启过）。不带 terminalId 调用会分配一个终端，`
                    + '目录和环境变量需要重新设置。'));
            }
            const reason = request.allowBlocked ? '' : blockedReason(terminal);
            if (reason) return Promise.reject(new TerminalPoolError('BLOCKED', reason));
            if (!terminal.lease && !terminal.queue.length && !terminal.broken
                && !terminal.manualInputPending) {
                return Promise.resolve(grant(terminal, owner));
            }
            if (terminal.queue.filter(item => !item.manual).length >= config.queueLimit) {
                return Promise.reject(new TerminalPoolError('QUEUE_FULL',
                    `终端 ${terminal.id} 已有 ${terminal.queue.length} 个调用在排队（上限 ${config.queueLimit}）。`
                    + '不带 terminalId 可以用别的终端。'));
            }
            return waitFor(terminal.queue, owner, {
                label: request.label,
                signal: request.signal,
                terminal,
                timeoutMessage: `在终端 ${terminal.id} 排队超过 ${Math.round(config.queueWaitMs / 1000)} 秒仍没轮到，`
                    + '本次调用已移出队列（其他排队的调用不受影响）。',
            });
        }

        const free = pickFreeAgentTerminal();
        if (free) return Promise.resolve(grant(free, owner));
        if (agentTerminals().length < config.maxAgentTerminals) {
            return Promise.resolve(grant(addTerminal(`t${++sequence}`, 'agent'), owner));
        }
        return waitFor(poolWaiters, owner, {
            signal: request.signal,
            timeoutMessage: `${config.maxAgentTerminals} 个 Agent 终端都在忙，等了 `
                + `${Math.round(config.queueWaitMs / 1000)} 秒仍没有空出来。可以用 ListTerminals 看各终端在做什么，`
                + '取消不需要的后台任务（CancelBackgroundTask），或在插件 config.env 调大 TERMINAL_POOL_MAX。',
        });
    }

    /** 租约转成后台：终端继续被它占着，排在这个终端后面的调用立刻退回（等下去也轮不到），别的终端不受影响 */
    function markBackground(lease, message) {
        if (!lease || lease.released) return;
        lease.background = true;
        const terminal = lease.terminal;
        for (const waiter of terminal.queue.slice()) {
            if (waiter.manual) continue;
            terminal.queue.splice(terminal.queue.indexOf(waiter), 1);
            settleWaiter(waiter);
            waiter.reject(new TerminalPoolError('BLOCKED', message || blockedReason(terminal)));
        }
        emitChange('background', terminal);
    }

    function setInteractive(terminal, value) {
        if (!terminal) return;
        // 进程可跨交互复用。交互结束即作废旧输入，不改变分配顺序。
        if (!value) terminal.interaction = null;
        else if (!terminal.interactive) terminal.interaction = {};
        terminal.interactive = Boolean(value);
        touch(terminal);
        if (!terminal.interactive) dispatch(terminal);
        emitChange('interactive', terminal);
    }

    // 人工按键和点名调用共用顺序。未结束的按键组不能被后来的调用拆开。
    function enqueueInput(terminal, data, deliver) {
        const queue = terminal.queue;
        let draft = queue.find(item => item.manual && !item.complete);
        if (!draft) {
            draft = { manual: true, data: '', deliver };
            queue.push(draft);
        }
        draft.data += data;
        draft.complete = /[\r\n]$/.test(data);
        touch(terminal);
        emitChange('input', terminal);
    }

    // 续行属于已开始的人工输入。即使中间有点名调用也不能让出编辑器。
    function continueInput(terminal) {
        if (terminal.removed || terminal.lease || !terminal.manualInputPending) return;
        const index = terminal.queue.findIndex(item => item.manual);
        if (index < 0) return;
        const [next] = terminal.queue.splice(index, 1);
        next.deliver(next.data);
        emitChange('input', terminal);
    }

    function setHeld(terminal, value) {
        if (!terminal) return;
        if (terminal.manualInputPending === Boolean(value)) return;
        terminal.manualInputPending = Boolean(value);
        touch(terminal);
        if (!value) dispatch(terminal);
        emitChange('held', terminal);
    }

    function setBroken(terminal, value) {
        if (!terminal) return;
        terminal.broken = Boolean(value);
        if (!terminal.broken) dispatch(terminal);
        emitChange('broken', terminal);
    }

    /** 会话重建后：未决占用解除，持有的租约作废，队列照常往下走 */
    function resetTerminal(terminal) {
        if (!terminal) return;
        terminal.broken = false;
        terminal.manualInputPending = false;
        // 不能换数组，超时和取消还引用原队列。按键不得投给重建后的进程。
        for (let i = terminal.queue.length - 1; i >= 0; i--) {
            if (terminal.queue[i].manual) terminal.queue.splice(i, 1);
        }
        terminal.interactive = false;
        terminal.interaction = null;
        if (terminal.lease) {
            const lease = terminal.lease;
            terminal.lease = null;
            lease.released = true;
        }
        touch(terminal);
        dispatch(terminal);
        emitChange('reset', terminal);
    }

    function remove(terminal, reason = 'removed') {
        if (!terminal || terminal.removed) return;
        terminal.removed = true;
        terminals.delete(terminal.id);
        for (const waiter of terminal.queue.splice(0)) {
            if (waiter.manual) continue;
            settleWaiter(waiter);
            waiter.reject(new TerminalPoolError('REMOVED', `终端 ${terminal.id} 已关闭（${reason}）。`));
        }
        if (terminal.lease) {
            terminal.lease.released = true;
            terminal.lease = null;
        }
        try {
            destroyTerminal(terminal, reason);
        } catch (error) {
            console.error('[TerminalPool] destroy failed:', error);
        }
        emitChange('removed', terminal);
        // 腾出了名额：池上等着的调用可以开新终端
        servePoolWaiters();
    }

    function sweepIdle() {
        const cutoff = now() - config.idleReclaimMs;
        for (const terminal of agentTerminals()) {
            // 交互程序、人工输入和排队中的终端不按空闲回收。
            // 回执异常的终端谁也用不了，闲置到期同样回收，免得占满名额
            const stale = terminal.broken && !terminal.held && terminal.queue.length === 0;
            if ((isFree(terminal) || stale) && terminal.lastActivityAt <= cutoff) remove(terminal, 'idle');
        }
    }

    function startSweeper() {
        if (sweepTimer || config.sweepIntervalMs <= 0) return;
        sweepTimer = timers.setInterval(sweepIdle, config.sweepIntervalMs);
        sweepTimer?.unref?.();
    }

    function list() {
        return [...terminals.values()];
    }

    function snapshot(terminal) {
        let state = 'idle';
        if (terminal.broken) state = 'broken';
        else if (terminal.lease?.background) state = 'background';
        else if (terminal.lease) state = 'busy';
        else if (terminal.interactive) state = 'interactive';
        else if (terminal.manualInputPending) state = 'held';
        return {
            id: terminal.id,
            kind: terminal.kind,
            state,
            queued: terminal.queue.length,
            createdAt: terminal.createdAt,
            lastActivityAt: terminal.lastActivityAt,
        };
    }

    function subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    function dispose() {
        disposed = true;
        if (sweepTimer) timers.clearInterval(sweepTimer);
        sweepTimer = null;
        for (const waiter of poolWaiters.splice(0)) {
            settleWaiter(waiter);
            waiter.reject(new TerminalPoolError('DISPOSED', '终端池已关闭。'));
        }
        for (const terminal of list()) remove(terminal, 'dispose');
        listeners.clear();
    }

    return {
        config,
        acquire,
        get,
        list,
        snapshot,
        // 仅通知视图刷新用途，调度和空闲计时不受影响。
        notifyActivity: terminal => emitChange('activity', terminal),
        ensureUserTerminal,
        markBackground,
        setInteractive,
        setHeld,
        enqueueInput,
        continueInput,
        setBroken,
        resetTerminal,
        remove,
        touch,
        isFree,
        sweepIdle,
        startSweeper,
        subscribe,
        dispose,
        poolWaiting: () => poolWaiters.length,
    };
}

module.exports = { createTerminalPool, TerminalPoolError, USER_TERMINAL_ID, DEFAULT_POOL_OPTIONS };
