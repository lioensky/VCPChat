'use strict';

function parseItem({ command = 'Mark', seq, color }) {
    if (typeof seq === 'string') seq = seq.trim();
    if (typeof seq === 'string' && /^[1-9]\d*$/.test(seq)) seq = Number(seq);
    if (seq !== 'latest' && (!Number.isSafeInteger(seq) || seq < 1)) {
        throw new Error('seq 请填 TopicMemo 的正整数楼号或 latest');
    }
    if (command === 'Unmark' && color === undefined) return { seq, color: null };
    if (command !== 'Mark') throw new Error('只支持 Mark 或 Unmark；取消时不要传 color');
    const { bookmarkColors } = require('../TopicMemo/TopicMemo');
    if (color === undefined) color = '金';
    if (typeof color === 'string') {
        color = color.trim().toLowerCase();
        for (const [hex, name] of bookmarkColors) {
            if (color === name) return { seq, color: hex };
        }
        if (/^#[0-9a-f]{6}$/.test(color)) return { seq, color };
    }
    throw new Error('color 请填红、橙、金、绿、蓝、紫或 #RRGGBB');
}

function operations(args) {
    if (args.command === 'Mark' || args.command === 'Unmark') return [parseItem(args)];
    if (args.command !== 'Batch') throw new Error('请指定 Mark、Unmark 或 Batch；查看书签用 TopicMemo / OutlineTopic / bookmarks=all');
    let items = args.items;
    if (typeof items === 'string') {
        try { items = JSON.parse(items); }
        catch { throw new Error('items 必须是合法 JSON 数组'); }
    }
    if (!Array.isArray(items) || !items.length || items.length > 100) throw new Error('items 需要 1–100 条操作');
    return items.map((item, i) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`items[${i}] 需要对象`);
        try { return parseItem(item); }
        catch (error) { throw new Error(`items[${i}]: ${error.message}`); }
    });
}

// Same effective seq and whole-history ID uniqueness as TopicMemo's bookmark filter.
function resolveTurns(history, ops) {
    const { prepareTurns } = require('../TopicMemo/TopicMemo');
    const turns = prepareTurns(history, {}, '');
    let question;
    for (const turn of turns) {
        if (turn.role === 'user') question = turn;
        else if (turn.role === 'assistant') turn.question = question;
    }
    const targets = new Set();
    const changes = ops.map(({ seq, color }) => {
        const turn = seq === 'latest' ? question : turns[seq - 1];
        const anchor = turn?.role === 'user' ? turn : turn?.question;
        if (!anchor) throw new Error(`#${seq} 无对应提问，请用 TopicMemo / OutlineTopic 核对楼号`);
        const raw = anchor.entry.id;
        const id = typeof raw === 'string' || Number.isSafeInteger(raw) ? String(raw) : '';
        if (!id.trim() || /^(outline:|mounted:|idx-\d+$)/.test(id)) throw new Error(`#${anchor.seq} 缺少稳定消息 ID`);
        if (targets.has(id)) throw new Error(`重复目标 #${anchor.seq}，请合并同一提问的操作`);
        targets.add(id);
        return { seq: anchor.seq, id, color };
    });
    const seen = new Set();
    for (const msg of history) {
        if (msg?.id == null) continue;
        const id = String(msg.id);
        if (!targets.has(id)) continue;
        if (seen.has(id)) throw new Error('历史中消息 ID 不唯一，未写入');
        seen.add(id);
    }
    return changes;
}

async function updateBookmarks(target, ops, resolver, queue, notify) {
    const { scope } = await resolver.resolve(target, { intent: 'write' });
    const store = require('../../../modules/services/turnBookmarks').createTurnBookmarks(queue);
    const result = await store.updateTurns(scope, history => resolveTurns(history, ops));
    if (result.changed) {
        try { notify(scope); }
        catch { result.warning = '已保存，通知失败，请重新打开话题'; }
    }
    return { topic_id: scope.topicId, ...result };
}

let update;
function initialize({ services }) {
    if (typeof services.updateTurnBookmarks !== 'function') throw new Error('缺少桌面书签服务');
    update = services.updateTurnBookmarks;
}
async function processToolCall(args = {}) {
    if (!update) throw new Error('TopicBookmark 未初始化');
    const ops = operations(args);
    const { topic_id: topicId, item_id: itemId, item_type: itemType } = args;
    if (typeof topicId !== 'string' || !topicId.trim()) throw new Error('请指定 topic_id');
    if (topicId.startsWith('sidechat_')) throw new Error('不支持旁聊书签');
    if ((itemId !== undefined || itemType !== undefined) &&
        (typeof itemId !== 'string' || !itemId.trim() || !['agent', 'group'].includes(itemType))) {
        throw new Error('item_id 与 item_type (agent / group) 需同时指定');
    }
    return update({ topicId, itemId, itemType }, ops);
}
function cleanup() { update = null; }

module.exports = { initialize, processToolCall, cleanup, updateBookmarks };