/* side-chat/history-merge.js
 * 侧聊归应用级宿主后，主进程和界面都会写同一份历史。界面保存时只把自己的改动落到磁盘当前的历史上。
 */
'use strict';

/** 把另一份历史里的这几条并入，各自放在原来的前一条之后。 */
export function withMessages(history, other, ids) {
    if (!Array.isArray(other)) return history;
    return other.reduce((merged, message, index) => {
        if (!ids.has(message?.id) || merged.some(entry => entry?.id === message.id)) return merged;
        const before = new Set(other.slice(0, index).map(entry => entry?.id));
        return merged.toSpliced(merged.findLastIndex(entry => before.has(entry?.id)) + 1, 0, message);
    }, history);
}

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** 只把 was → now 真正改动的字段写到 target 上；附件逐个比对，两次改附件互不还原。 */
export function applyChange(was, now, target) {
    if (was === now) return target;
    const next = { ...target };
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
        if (same(was[key], now[key])) continue;
        if (!(key in now)) { delete next[key]; continue; }
        const [from, to, current] = [was[key], now[key], target[key]];
        next[key] = [from, to, current].every(Array.isArray) && from.length === to.length && from.length === current.length
            && from.every((item, index) => same(item, to[index]) || same(item, current[index]))
            ? current.map((item, index) => (same(from[index], to[index]) ? item : to[index])) : to;
    }
    return next;
}

/**
 * before → history 是界面这次的改动，unsaved 是界面自己还没存上的消息。
 * 界面里有、磁盘上没有的，只有 unsaved 里的才写回，其余视为已删除或还没写完。
 * 返回合并结果和界面没见过的消息 ID。
 */
export function mergeOntoDisk(history, before, disk, unsaved) {
    const previous = new Map(before.map(message => [message?.id, message])), saved = new Map(disk.map(message => [message?.id, message]));
    const mine = history.flatMap(message => {
        const was = message?.id == null ? null : previous.get(message.id);
        if (!was) return [message];
        const durable = saved.get(message.id);
        return durable ? [applyChange(was, message, durable)] : unsaved.has(message.id) ? [message] : [];
    });
    const seen = new Set([...before, ...history].map(message => message?.id));
    const unseen = disk.map(message => message?.id).filter(id => id != null && !seen.has(id));
    return { merged: withMessages(mine, disk, new Set(unseen)), unseen };
}
