'use strict';
const fs = require('node:fs/promises');
const { rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { renameOver } = require('../../utils/atomicReplace');
const { buildTerminalPayload } = require('../../chat/streamTerminalPayload.js');

const INTERRUPTED = '应用意外退出，这条回复没有完成';
const SAVE_EVERY_MS = 5000;
const MAX_CHARS = 2 * 1024 * 1024;

/** 与正常收尾同样的消息。还没有终态的按生成失败写，用户在原处就能看到它中断了。 */
function buildMessage(run) {
    if (run.message) return run.message; // 已经收完、只是没写进历史的，原样留着
    const { snapshot } = run.session, { context } = run;
    const terminal = snapshot.terminal ?? { kind: 'failed', error: INTERRUPTED };
    const empty = !snapshot.text.trim() && !snapshot.assistantSegments;
    if (empty && terminal.kind !== 'failed') return null; // 一个字都没收到就停止的不写
    const payload = buildTerminalPayload(terminal, snapshot, new Map(), run.operationId);
    return {
        id: run.messageId, role: 'assistant', name: run.name, agentId: context?.agentId ?? run.itemId, topicId: run.topicId,
        ...(run.itemType === 'group' ? { groupId: run.itemId, isGroupMessage: true } : {}),
        timestamp: run.startedAt, isThinking: false, content: empty ? `[系统错误] ${payload.error}` : payload.fullResponse,
        finishReason: snapshot.terminal ? terminal.kind : 'interrupted',
        ...(payload.assistantSegments ? { assistantSegments: payload.assistantSegments } : {}),
        avatarUrl: context?.avatarUrl, avatarColor: context?.avatarColor,
    };
}

/**
 * 已收到的部分每隔几秒另存一份，存上历史后删掉。放在退出时另存回复的同一个目录（pendingReplies.js），
 * 应用被强制结束时，下次启动由历史队列按消息 ID 并回：历史里已有终稿的不动，重复并回结果相同。
 * 文件名排在退出时另存的后面：两份都在时以那份为准，它更完整。
 */
function createPartialReplies({ dir, saveEveryMs = SAVE_EVERY_MS, maxChars = MAX_CHARS, logger = console, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let stopped = false;
    const closing = new Set(); // 不再更新、还没写完或删完的
    const kept = new Map(); // operationId → 没写进历史、留着的
    const files = new Map(); // operationId → { file, timer, next, writing, closed }
    const fileOf = run => path.join(dir, `z-${createHash('sha256').update(run.operationId).digest('hex').slice(0, 32)}.json`);

    function warn(entry, error) {
        if (!entry.warned) logger.warn('[StreamRuntime] 另存已收到的部分失败:', error.message);
        entry.warned = true;
    }

    async function write(entry, body) {
        await fs.mkdir(dir, { recursive: true });
        const temp = `${entry.file}.tmp`, handle = await fs.open(temp, 'w');
        try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
        if (entry.dropped) await fs.rm(temp, { force: true });
        else await renameOver(temp, entry.file);
    }

    /** 一次写一份；写的途中又来的只留最新的，磁盘慢时不积压全文。 */
    async function drain(entry) {
        await entry.after;
        while (entry.next) {
            const body = entry.next;
            entry.next = null;
            try { await write(entry, body); } catch (error) { warn(entry, error); }
        }
        if (entry.dropped) {
            // 删不掉就清空，免得用户之后删掉的回复下次又回来。
            try { await fs.unlink(entry.file); }
            catch (error) { if (error.code !== 'ENOENT') await fs.writeFile(entry.file, '').catch(failure => warn(entry, failure)); }
        }
        entry.writing = null;
    }
    const start = entry => { entry.writing ??= Promise.resolve().then(() => drain(entry)); };

    function save(run) {
        const entry = files.get(run.operationId);
        if (!entry || entry.closed) return;
        clearTimer(entry.timer);
        entry.timer = null;
        const message = buildMessage(run);
        if (!message) return remove(run);
        if (String(message.content ?? '').length > maxChars) return; // 太长的留着上一份
        entry.next = JSON.stringify({ scope: { itemId: run.itemId, itemType: run.itemType, topicId: run.topicId }, replies: [message] });
        start(entry);
    }

    function finish(run) {
        const entry = files.get(run.operationId);
        if (!entry || entry.closed) return null;
        entry.closed = true;
        clearTimer(entry.timer);
        entry.timer = null;
        files.delete(run.operationId);
        return entry;
    }

    const remove = run => discard(finish(run));
    function discard(entry) {
        if (!entry) return;
        entry.next = null;
        entry.dropped = true;
        closing.add(entry);
        start(entry);
        entry.writing.then(() => closing.delete(entry));
    }

    return Object.freeze({
        /** 已有终态，历史马上就会写好：不再定时另存；没有内容可留的当场删掉。 */
        settle(run) {
            const entry = files.get(run.operationId);
            if (!entry || entry.closed) return;
            clearTimer(entry.timer);
            entry.timer = null;
            if (!buildMessage(run)) remove(run);
        },
        open(run) {
            const before = kept.get(run.operationId); // 交给窗口后又接回的，接着用同一份
            kept.delete(run.operationId);
            files.set(run.operationId, { file: fileOf(run), timer: null, next: null, writing: null, after: before?.writing, closed: false, dropped: false, warned: false });
            save(run);
        },
        text(run) {
            const entry = files.get(run.operationId);
            if (stopped || !entry || entry.closed || entry.timer !== null) return;
            entry.timer = setTimer(() => { entry.timer = null; save(run); }, saveEveryMs);
        },
        save, remove,
        /**
         * 没能写进历史，也不会再试：最后存一份留着，下次启动并回。
         * 给了 onKept：存完交给它，之后由它删掉文件；没给：release 时删掉。
         */
        keep(run, onKept) {
            save(run);
            const message = buildMessage(run), entry = finish(run);
            if (!entry) return;
            if (!onKept) kept.set(run.operationId, entry);
            const { itemId, itemType, topicId } = run;
            closing.add(entry);
            void Promise.resolve(entry.writing).then(() => {
                closing.delete(entry);
                if (message && !entry.dropped) onKept?.({ scope: { itemId, itemType, topicId }, message, file: entry.file });
            });
        },
        /** keep 留着的那条后来写进了历史，或用户不要了。 */
        release(run) {
            discard(kept.get(run.operationId));
            kept.delete(run.operationId);
        },
        /** 系统关机时用：该删还没删完的当场删掉，等不了异步。 */
        flushRemovedSync() {
            for (const { dropped, file: saved } of closing) {
                for (const file of dropped ? [saved, `${saved}.tmp`] : []) {
                    try { rmSync(file, { force: true }); }
                    catch { try { writeFileSync(file, ''); } catch { /* 正在写；进程还在的话由它自己删 */ } }
                }
            }
        },
        /** 不再定时另存，等已经在写的写完；已另存的文件留着。 */
        async stop() {
            stopped = true;
            for (const entry of files.values()) { clearTimer(entry.timer); entry.timer = null; }
            await Promise.all([...files.values(), ...closing].map(entry => entry.writing));
        },
    });
}

module.exports = { createPartialReplies, INTERRUPTED };
