'use strict';

// 单聊话题的历史只由聊天核心写。这里把主进程里“读—算—写”的改动化成核心的 history 命令：
// 读文件时记下版本（内容的 SHA-256），写时带上；其间核心若写过文件，命令以冲突拒绝，不会盖掉它的内容。
const { createHash } = require('crypto');
const fs = require('fs-extra');

const MUTATE_ATTEMPTS = 5;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fault = (code, message) => Object.assign(new Error(message), { code });

/**
 * 把“当前 → 目标”化成一条命令：能按标识表达的用 remove / upsert（回复进行中也能做，窗口收到的也是逐条改动），
 * 否则整体替换。没有改动时返回 null。
 */
function planHistoryEdit(current, next) {
    const ids = list => {
        const seen = new Set();
        for (const message of list) {
            const id = message?.id;
            if (typeof id !== 'string' || !id || seen.has(id)) return null;
            seen.add(id);
        }
        return seen;
    };
    const before = ids(current);
    const after = ids(next);
    if (!before || !after) return same(current, next) ? null : { replace: next };

    const index = new Map(current.map((message, at) => [message.id, at]));
    let last = -1;
    const upsert = [];
    const added = [];
    for (let at = 0; at < next.length; at++) {
        const message = next[at];
        const was = index.get(message.id);
        if (was === undefined) {
            added.push(at);
            continue;
        }
        if (was < last) return { replace: next }; // 调了次序
        last = was;
        if (!same(current[was], message)) upsert.push(message);
    }
    const remove = current.filter(message => !after.has(message.id)).map(message => message.id);
    let anchor;
    if (added.length) {
        // 一条命令只能放一段连续的新消息；放在最前面的只有历史清空后才表达得了。
        const contiguous = added[added.length - 1] - added[0] === added.length - 1;
        if (!contiguous || (added[0] === 0 && added.length !== next.length)) return { replace: next };
        if (added[0] > 0) anchor = next[added[0] - 1].id;
        for (const at of added) upsert.push(next[at]);
    }
    if (!upsert.length && !remove.length) return null;
    return {
        ...(remove.length ? { remove } : {}),
        ...(upsert.length ? { upsert } : {}),
        ...(anchor ? { after: anchor } : {}),
    };
}

/**
 * @param {{ command: (name: string, body: object) => Promise<object> }} options
 *   command 即 chatCoreHost.command：成功 { success: true, revision }，失败 { success: false, error, code }。
 */
function createCoreHistoryWriter({ command }) {
    if (typeof command !== 'function') throw new TypeError('核心历史写入需要 command');

    const topicOf = scope => ({ ownerType: 'agent', ownerId: scope.itemId, topicId: scope.topicId });

    async function load(historyPath) {
        let bytes;
        try { bytes = await fs.readFile(historyPath); }
        catch (error) {
            if (error.code === 'ENOENT') throw fault('HISTORY_DELETED', 'HISTORY_DELETED');
            throw error;
        }
        const revision = createHash('sha256').update(bytes).digest('hex');
        const text = bytes.toString('utf8');
        const history = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
        if (!Array.isArray(history)) throw new Error(`历史记录不是数组: ${historyPath}`);
        return { revision, history };
    }

    /** 直接发一条 history 命令；核心的拒绝换成调用方已经认识的失败码。 */
    async function edit(scope, body = {}) {
        const result = await command('history', { topic: topicOf(scope), ...body });
        if (result?.success) return result.revision;
        if (result?.code === 'CONFLICT') throw fault('HISTORY_CONFLICT', result.error || '历史已被其他操作修改，请刷新后重试');
        if (result?.code === 'NOT_FOUND') throw fault('HISTORY_DELETED', 'HISTORY_DELETED');
        throw fault(result?.code || 'CORE_HISTORY_FAILED', result?.error || '聊天核心未能保存历史');
    }

    /** 整份目标：给了 expectedHistory 时先核对调用方读到的基线，再带版本提交。 */
    async function replace(scope, historyPath, next, { expectedHistory } = {}) {
        const { revision, history } = await load(historyPath);
        if (expectedHistory !== undefined && !same(history, expectedHistory)) {
            throw fault('HISTORY_CONFLICT', '历史已被其他操作修改，请刷新后重试');
        }
        const plan = planHistoryEdit(history, next);
        return plan ? edit(scope, { expect: revision, ...plan }) : revision;
    }

    /** 在最新历史上变换；核心在读与写之间写过文件时重读重算，transform 因此可能多次执行。 */
    async function mutate(scope, historyPath, transform) {
        for (let attempt = 1; ; attempt++) {
            const { revision, history } = await load(historyPath);
            const next = await transform(structuredClone(history));
            if (!Array.isArray(next)) throw new TypeError('History must be an array');
            const plan = planHistoryEdit(history, next);
            if (!plan) return { revision, history: next };
            try {
                return { revision: await edit(scope, { expect: revision, ...plan }), history: next };
            } catch (error) {
                // 版本没变却被拒绝的（话题正在回复等）重试也没用。
                if (error.code !== 'HISTORY_CONFLICT' || attempt >= MUTATE_ATTEMPTS) throw error;
                if ((await load(historyPath)).revision === revision) throw error;
            }
        }
    }

    /** 还没进历史的消息（排队中、待退回）；不给话题时是全部话题的。 */
    async function waiting(scope = null) {
        const result = await command('waiting', scope ? { topic: topicOf(scope) } : {});
        if (!result?.success) throw fault(result?.code || 'CORE_HISTORY_FAILED', result?.error || '聊天核心未能列出排队消息');
        return result.waiting || [];
    }

    /**
     * 排队中、待退回的消息的附件就地改写，约定同 TopicMessageAdmission.mutateQueuedMessageAttachments：
     * 用 waiting 找到消息，改完用 upsert 写回；之后入场或退回的就是改过的那份。
     */
    async function mutateQueuedMessageAttachments({ mode = 'single', target = null, oldHash = '', mapAttachment } = {}) {
        const outcome = { updatedEntries: 0, updatedAttachments: 0, touchedScopes: [] };
        if (typeof mapAttachment !== 'function') return outcome;
        const scope = target?.scope?.itemId && target.scope.topicId ? target.scope : null;
        if (mode === 'single' && scope && (scope.itemType || 'agent') !== 'agent') return outcome;
        const hash = typeof oldHash === 'string' ? oldHash.trim().toLowerCase() : '';
        const edits = new Map(); // 话题 -> 改过的消息
        for (const entry of await waiting(mode === 'single' ? scope : null)) {
            const message = entry?.message;
            if (!entry?.topic || !Array.isArray(message?.attachments) || !message.attachments.length) continue;
            if (mode === 'single' && target?.messageId && message.id !== target.messageId) continue;
            const entryScope = { itemType: 'agent', itemId: entry.topic.ownerId, topicId: entry.topic.topicId };
            let changed = false;
            const attachments = message.attachments.map((attachment, at) => {
                if (mode === 'single' && changed) return attachment;
                if (mode === 'cascade') {
                    if (attachment?.isLiveReference === true || attachment?._fileManagerData?.isLiveReference === true) return attachment;
                    const own = String(attachment?.hash || attachment?._fileManagerData?.hash || '').toLowerCase();
                    if (!hash || own !== hash) return attachment;
                }
                const next = mapAttachment(attachment, at, { scope: entryScope, message });
                if (!next || next === attachment) return attachment;
                changed = true;
                outcome.updatedAttachments += 1;
                return next;
            });
            if (!changed) continue;
            const key = `${entryScope.itemId}/${entryScope.topicId}`;
            if (!edits.has(key)) edits.set(key, { scope: entryScope, upsert: [] });
            edits.get(key).upsert.push({ ...message, attachments });
        }
        for (const { scope: entryScope, upsert } of edits.values()) {
            await edit(entryScope, { upsert });
            outcome.updatedEntries += upsert.length;
            outcome.touchedScopes.push(entryScope);
        }
        return outcome;
    }

    return { edit, replace, mutate, waiting, mutateQueuedMessageAttachments };
}

/**
 * 附件编辑眼里“还没进历史的消息”的来源：群聊等仍在 JS 入场队列里，单聊的在聊天核心里，两处都看。
 */
function createQueuedMessageSource({ admission = null, core }) {
    const sum = (a, b) => ({
        updatedEntries: (a?.updatedEntries || 0) + (b?.updatedEntries || 0),
        updatedAttachments: (a?.updatedAttachments || 0) + (b?.updatedAttachments || 0),
        touchedScopes: [...(a?.touchedScopes || []), ...(b?.touchedScopes || [])],
    });
    return {
        async snapshot() {
            const local = admission?.snapshot?.() || [];
            const held = await core.waiting().catch(() => []); // 核心没起来时只按 JS 一侧的算
            return [...local, ...held.filter(entry => entry?.topic && entry.message).map(entry => ({
                scope: { itemType: 'agent', itemId: entry.topic.ownerId, topicId: entry.topic.topicId },
                message: entry.message,
            }))];
        },
        async mutateQueuedMessageAttachments(request) {
            const local = admission?.mutateQueuedMessageAttachments
                ? await admission.mutateQueuedMessageAttachments(request) : null;
            return sum(local, await core.mutateQueuedMessageAttachments(request));
        },
    };
}

module.exports = { createCoreHistoryWriter, createQueuedMessageSource, planHistoryEdit };
