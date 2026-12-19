// 切换器只保留存活的终端。话题按最近一次命令定位，状态刷新不重复切屏。
import { USER_TERMINAL_ID, normalizeTerminalId } from './terminalTabIds.js';

const validId = id => typeof id === 'string' && normalizeTerminalId(id) === id;
const personal = { id: USER_TERMINAL_ID, label: '终端', state: 'idle' };

export function createTerminalPoolEntries({ chatAPI }) {
    let entries = new Map();
    let watching = null;
    let offPush = null;
    let disposed = false;
    let topic = null;
    let lastOrder = 0;
    const listeners = new Set();

    function matches(item) {
        // 首次挂载、切题和回收后的自动选择都让独立窗口保有尺寸。仍可手动查看。
        if (item?.inWindow || !topic?.topicId || !topic.itemId || item?.topicId !== topic.topicId) return false;
        return topic.itemType === 'group' ? item.groupId === topic.itemId
            : !item.groupId && item.agentId === topic.itemId;
    }

    function recent() {
        let result = null;
        for (const item of entries.values()) {
            if (matches(item) && item.useOrder > (result?.useOrder || 0)) result = item;
        }
        return result;
    }

    function list() {
        const agents = [...entries.values()].filter(item => item.id !== USER_TERMINAL_ID);
        agents.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
        return [{ ...personal, ...entries.get(USER_TERMINAL_ID), label: personal.label }, ...agents];
    }

    function notify(follow = null) {
        for (const fn of listeners) fn(list(), follow?.id);
    }

    function setTopic(parent) {
        if (topic?.topicId === parent?.topicId && topic?.itemId === parent?.itemId
            && topic?.itemType === parent?.itemType) return;
        topic = parent;
        notify(recent());
    }

    function apply(items) {
        if (disposed || !Array.isArray(items)) return;
        const next = new Map();
        for (const item of items) {
            if (!validId(item?.id)) continue;
            const previous = entries.get(item.id);
            next.set(item.id, previous?.useOrder > (item.useOrder || 0) ? previous : item);
        }
        entries = next;
        const latest = recent();
        const follow = latest?.useOrder > lastOrder ? latest : null;
        for (const item of entries.values()) lastOrder = Math.max(lastOrder, item.useOrder || 0);
        notify(follow);
    }

    // open 比合并后的状态推送早。只更新本次命令，不把延迟的 open 当成新一次执行。
    function started(id, activity) {
        if (!activity?.useOrder || !validId(id) || disposed) return false;
        const current = entries.get(id);
        if (current?.useOrder > activity.useOrder) return false;
        if (current?.useOrder !== activity.useOrder) {
            if (activity.useOrder <= lastOrder) return false;
            entries.set(id, { ...activity, id, state: 'busy' });
            lastOrder = activity.useOrder;
            notify(matches(activity) ? { id } : null);
        }
        return matches(activity) && recent()?.id === id;
    }

    function remove(id) {
        if (entries.delete(id)) notify();
    }

    function ensureWatching() {
        if (disposed || watching || typeof chatAPI?.terminalList !== 'function') return watching;
        let receivedPush = false;
        offPush = chatAPI.onTerminalPoolChanged?.(items => {
            receivedPush = true;
            apply(items);
        });
        const current = chatAPI.terminalList()
            .then(result => {
                if (receivedPush) return;
                if (!result?.success) throw new Error(result?.error || 'terminalList 失败');
                apply(result.data);
            })
            .catch(error => {
                if (receivedPush || disposed) return;
                console.warn('[SideTerminal] 读取终端列表失败:', error);
                if (watching === current) watching = null;
                offPush?.();
                offPush = null;
            });
        watching = current;
        return watching;
    }

    function subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
    }

    function dispose() {
        disposed = true;
        offPush?.();
        listeners.clear();
        entries.clear();
    }

    return { ensureWatching, apply, list, setTopic, recent, started, remove, subscribe, dispose };
}
