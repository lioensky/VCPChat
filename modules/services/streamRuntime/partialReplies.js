'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { buildTerminalPayload } = require('../../chat/streamTerminalPayload.js');

const INTERRUPTED = '应用意外退出，这条回复没有完成';
const SAVE_EVERY_MS = 5000;
const MAX_CHARS = 2 * 1024 * 1024;

/** 与正常收尾同样的消息。还没有终态的按生成失败写，用户在原处就能看到它中断了。 */
function buildMessage(run) {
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
    const files = new Map(); // operationId → { file, timer, tail, closed }
    const fileOf = run => path.join(dir, `z-${createHash('sha256').update(run.operationId).digest('hex').slice(0, 32)}.json`);

    function enqueue(entry, action) {
        entry.tail = entry.tail.then(action).catch(error => {
            if (!entry.warned) logger.warn('[StreamRuntime] 另存已收到的部分失败:', error.message);
            entry.warned = true;
        });
    }

    function save(run) {
        const entry = files.get(run.operationId);
        if (!entry || entry.closed) return;
        clearTimer(entry.timer);
        entry.timer = null;
        const message = buildMessage(run);
        if (!message) return remove(run);
        if (message.content.length > maxChars) return; // 太长的留着上一份
        const body = JSON.stringify({ scope: { itemId: run.itemId, itemType: run.itemType, topicId: run.topicId }, replies: [message] });
        enqueue(entry, async () => {
            if (entry.closed) return;
            await fs.mkdir(dir, { recursive: true });
            const temp = `${entry.file}.tmp`, handle = await fs.open(temp, 'w');
            try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
            await fs.rename(temp, entry.file);
        });
    }

    function remove(run) {
        const entry = files.get(run.operationId);
        if (!entry || entry.closed) return;
        entry.closed = true;
        clearTimer(entry.timer);
        enqueue(entry, async () => {
            // 删不掉就清空，免得用户之后删掉的回复下次又回来。
            try { await fs.unlink(entry.file); }
            catch (error) { if (error.code !== 'ENOENT') await fs.writeFile(entry.file, ''); }
            files.delete(run.operationId);
        });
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
            files.set(run.operationId, { file: fileOf(run), timer: null, tail: Promise.resolve(), closed: false, warned: false });
            save(run);
        },
        text(run) {
            const entry = files.get(run.operationId);
            if (stopped || !entry || entry.closed || entry.timer !== null) return;
            entry.timer = setTimer(() => { entry.timer = null; save(run); }, saveEveryMs);
        },
        save, remove,
        /** 不再定时另存，等已经在写的写完；已另存的文件留着。 */
        async stop() {
            stopped = true;
            for (const entry of files.values()) { clearTimer(entry.timer); entry.timer = null; }
            await Promise.all([...files.values()].map(entry => entry.tail));
        },
    });
}

module.exports = { createPartialReplies, INTERRUPTED };
