'use strict';
const fs = require('fs-extra');
const path = require('path');
const { randomUUID } = require('crypto');
const { mergeStoppedReply } = require('./quitReplies');

/**
 * 退出时历史文件改不了名（别的程序或主进程自己正读着），没写上的回复另存一份，下次启动并回。
 * 只存回复，不碰原来的历史：关机时进程随时会被结束，写到一半会毁掉整份历史。
 *
 * 放在 UserData 旁边的 UserData.pending，不进话题目录：手机同步、索引等直接扫目录的都看不到，
 * 启动时也只需看这一个目录。每个文件是 { scope, replies, replaced }，只新建和删除，不改写；
 * replaced 是被这些回复换掉的旧回答的 ID（重新回复），并回时去掉。
 */
class PendingReplies {
    constructor({ userDataDir, getHistoryPath, logger }) {
        this.dir = `${path.resolve(userDataDir)}.pending`;
        this.logger = logger;
        this.items = new Map(); // 历史文件路径 → [{ file, scope, replies, replaced, served, merged }]
        for (const name of this.list()) {
            const file = path.join(this.dir, name);
            try {
                const text = name.endsWith('.tmp') ? '' : fs.readFileSync(file, 'utf8');
                if (!text) { fs.unlinkSync(file); continue; } // 没写完的临时文件，或已并回、当时删不掉的
                const { scope, replies, replaced = [] } = JSON.parse(text);
                if (!Array.isArray(replies) || !Array.isArray(replaced) || !(replies.length + replaced.length) || replies.some(reply => typeof reply?.id !== 'string' || reply.role !== 'assistant')) {
                    throw new Error('内容不是待并回的回复');
                }
                this.register(getHistoryPath(scope.itemId, scope.topicId), { file, scope, replies, replaced, served: false });
            } catch (error) {
                logger.warn(`[PendingReplies] 读不了 ${name}，原样留着:`, error.message);
            }
        }
    }

    list() {
        try { return fs.readdirSync(this.dir).sort(); } catch { return []; }
    }

    /** served：读者已见过它；之后没有它的整份保存，就是用户删掉了。 */
    register(historyPath, item) {
        this.items.set(historyPath, [...this.of(historyPath), { ...item, merged: false }]);
    }

    of(historyPath) {
        return this.items.get(historyPath) ?? [];
    }

    /** 原子写入，已经存过的不重复。 */
    add(historyPath, { itemId, itemType = 'agent', topicId }, replies, replaced = []) {
        if (!replies.length) return; // 只删没写的不另存
        const waiting = this.of(historyPath).filter(item => !item.merged);
        const fresh = replies.filter(reply => !waiting.some(item => item.replies.some(known => known.id === reply.id)));
        replaced = replaced.filter(id => !waiting.some(item => item.replaced.includes(id)));
        if (!fresh.length && !replaced.length) return;
        const scope = { itemId, itemType, topicId };
        const file = path.join(this.dir, `${Date.now()}-${randomUUID()}.json`), temp = `${file}.tmp`;
        fs.ensureDirSync(this.dir);
        const handle = fs.openSync(temp, 'w');
        try {
            fs.writeFileSync(handle, JSON.stringify({ scope, replies: fresh, replaced }));
            fs.fsyncSync(handle);
        } finally { fs.closeSync(handle); }
        fs.renameSync(temp, file);
        this.register(historyPath, { file, scope, replies: fresh, replaced, served: true });
    }

    merge(historyPath, history, wanted = () => true) {
        for (const item of this.of(historyPath)) {
            if (item.merged || !wanted(item)) continue;
            if (history.some(message => item.replaced.includes(message?.id))) history = history.filter(message => !item.replaced.includes(message?.id));
            for (const reply of item.replies) history = mergeStoppedReply(history, reply, item.scope);
        }
        return history;
    }

    /** 交给读者的历史，带上还没并回的。 */
    view(historyPath, history) {
        for (const item of this.of(historyPath)) item.served = true;
        return this.merge(historyPath, history);
    }

    /** 要写的历史：读者没见过的补上，见过的以读者为准。 */
    fill(historyPath, history) {
        return this.merge(historyPath, history, item => !item.served);
    }

    /** 历史已写好（或话题已删除）。删不掉就清空，免得用户之后删掉的回复下次又回来。 */
    settle(historyPath, items = this.of(historyPath)) {
        if (!items.length) return;
        const discarded = items.filter(item => {
            item.merged = true;
            for (const discard of [() => fs.unlinkSync(item.file), () => fs.writeFileSync(item.file, '')]) {
                try { discard(); return true; } catch (error) { if (error.code === 'ENOENT') return true; }
            }
            this.logger.warn('[PendingReplies] 已并回的文件暂时删不掉，之后再试:', path.basename(item.file));
            return false;
        });
        const left = this.of(historyPath).filter(item => !discarded.includes(item));
        if (left.length) this.items.set(historyPath, left);
        else this.items.delete(historyPath);
    }
}

module.exports = { PendingReplies };
