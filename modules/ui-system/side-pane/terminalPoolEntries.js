// 终端池里的 Agent 终端（t1、t2…）在「新标签页」列表里各占一行。
// 关掉的 Agent 终端标签从这里重新打开；标签已开时点它切过去。终端被回收后这一行随之消失。
// 主进程只在终端新建、回收时推送（terminal:pool-changed）；第一次用到终端之前不加载执行器，也不登记。
import { USER_TERMINAL_ID, normalizeTerminalId, terminalTabId, terminalTabTitle } from './terminalTabIds.js';

const ENTRY_ORDER = 51; // 紧跟「终端」（50）

const agentNumber = id => Number.parseInt(String(id).slice(1), 10) || 0;

export function createTerminalPoolEntries({ chatAPI, registerEntry, openTerminal, onTerminalGone }) {
    const entries = new Map(); // terminalId → 注销函数
    let watching = null;
    let offPush = null;
    let disposed = false;

    function apply(list) {
        if (disposed) return;
        const ids = new Set((Array.isArray(list) ? list : [])
            .map(item => item?.id)
            .filter(id => typeof id === 'string' && normalizeTerminalId(id) === id && id !== USER_TERMINAL_ID));
        for (const [id, unregister] of entries) {
            if (ids.has(id)) continue;
            unregister();
            entries.delete(id);
            try { onTerminalGone?.(id); } catch (error) { console.warn('[SideTerminal] 关闭回收终端的标签失败:', error); }
        }
        for (const id of [...ids].sort((a, b) => agentNumber(a) - agentNumber(b))) {
            if (entries.has(id)) continue;
            entries.set(id, registerEntry({
                id: terminalTabId(id),
                label: terminalTabTitle(id),
                icon: 'terminal',
                order: ENTRY_ORDER,
                open: () => openTerminal(id),
            }));
        }
    }

    /** 第一次有终端在用时调用（Agent 跑命令、用户打开终端）；之后靠主进程推送 */
    function ensureWatching() {
        if (disposed || watching || typeof chatAPI?.terminalList !== 'function') return watching;
        if (typeof chatAPI.onTerminalPoolChanged === 'function') offPush = chatAPI.onTerminalPoolChanged(apply);
        const current = chatAPI.terminalList()
            .then(result => {
                if (!result?.success) throw new Error(result?.error || 'terminalList 失败');
                apply(result.data);
            })
            .catch(error => {
                // 没读到就当没开始：下次用到终端时再试
                console.warn('[SideTerminal] 读取终端列表失败:', error);
                if (watching === current) watching = null;
                if (typeof offPush === 'function') offPush();
                offPush = null;
            });
        watching = current;
        return watching;
    }

    function dispose() {
        disposed = true;
        if (typeof offPush === 'function') offPush();
        for (const unregister of entries.values()) unregister();
        entries.clear();
    }

    return Object.freeze({ ensureWatching, apply, dispose });
}
