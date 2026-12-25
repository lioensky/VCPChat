'use strict';
const fs = require('fs-extra');
const path = require('path');
const { randomUUID } = require('crypto');
const { mergeStoppedReply } = require('./quitReplies');
const { renameOverSync } = require('../utils/atomicReplace');

/**
 * 退出时历史文件改不了名（别的程序或主进程自己正读着），没写上的回复另存一份，下次启动并回。
 * 只存回复，不碰原来的历史：关机时进程随时会被结束，写到一半会毁掉整份历史。
 *
 * 放在 UserData 旁边的 UserData.pending，不进话题目录：手机同步、索引等直接扫目录的都看不到，
 * 启动时也只需看这一个目录。每个文件是 { scope, replies }，只新建和删除，不改写。
 * z- 开头的是生成途中的另存（streamRuntime/partialReplies.js），没存上时由 HistoryMutationQueue.adopt 当场登记进来。shared：几个实例共用一份数据时，它们和临时文件
 * 可能是别的实例正在写的，不读也不删。
 * 并回时只添不删：磁盘上多出来的可能是手机同步等外部写入的。
 */
class PendingReplies {
    constructor({ userDataDir, getHistoryPath, logger, shared = false }) {
        this.dir = `${path.resolve(userDataDir)}.pending`;
        this.logger = logger;
        this.items = new Map(); // 历史文件路径 → [{ file, scope, replies, served, sequence, merged }]
        for (const name of this.list()) {
            if (shared && (name.startsWith('z-') || name.endsWith('.tmp'))) continue;
            const file = path.join(this.dir, name);
            try {
                const text = name.endsWith('.tmp') ? '' : fs.readFileSync(file, 'utf8');
                if (!text) { fs.unlinkSync(file); continue; } // 没写完的临时文件，或已并回、当时删不掉的
                const { scope, replies } = JSON.parse(text);
                if (!Array.isArray(replies) || !replies.length || replies.some(reply => typeof reply?.id !== 'string' || reply.role !== 'assistant')) {
                    throw new Error('内容不是待并回的回复');
                }
                this.register(getHistoryPath(scope.itemId, scope.topicId), { file, scope, replies, served: false });
            } catch (error) {
                logger.warn(`[PendingReplies] 读不了 ${name}，原样留着:`, error.message);
            }
        }
    }

    list() {
        try { return fs.readdirSync(this.dir).sort(); } catch { return []; }
    }

    /** served：读者已见过它；之后没有它的整份保存，就是用户删掉了。sequence：登记时的先后号，更早算好的保存不算。 */
    register(historyPath, item) {
        this.items.set(historyPath, [...this.of(historyPath), { sequence: 0, ...item, merged: false }]);
    }

    of(historyPath) {
        return this.items.get(historyPath) ?? [];
    }

    /** 这份文件还没并回的内容已登记在这里。 */
    unmerged(historyPath) {
        return this.of(historyPath).some(item => !item.merged);
    }

    /** 文件里确实是登记的内容。生成途中的另存可能没写成，或只到一半。 */
    intact({ file, replies }) {
        try { return JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).replies) === JSON.stringify(replies); }
        catch { return false; }
    }

    /** 原子写入，已经存过的不重复。文件被占时等到 deadline。 */
    add(historyPath, { itemId, itemType = 'agent', topicId }, replies, deadline = 0) {
        const known = this.of(historyPath).filter(item => !item.merged && this.intact(item)).flatMap(item => item.replies.map(reply => reply.id));
        const fresh = replies.filter(reply => !known.includes(reply.id));
        if (!fresh.length) return;
        const scope = { itemId, itemType, topicId };
        const file = path.join(this.dir, `${Date.now()}-${randomUUID()}.json`), temp = `${file}.tmp`;
        fs.ensureDirSync(this.dir);
        const handle = fs.openSync(temp, 'w');
        try {
            fs.writeFileSync(handle, JSON.stringify({ scope, replies: fresh }));
            fs.fsyncSync(handle);
        } finally { fs.closeSync(handle); }
        try { renameOverSync(temp, file, deadline); }
        catch (error) { fs.rmSync(temp, { force: true }); throw error; }
        this.register(historyPath, { file, scope, replies: fresh, served: true });
    }

    merge(historyPath, history, wanted = () => true) {
        for (const item of this.of(historyPath)) {
            if (item.merged || !wanted(item)) continue;
            for (const reply of item.replies) history = mergeStoppedReply(history, reply, item.scope);
        }
        return history;
    }

    /** 交给读者的历史，带上还没并回的。 */
    view(historyPath, history) {
        for (const item of this.of(historyPath)) item.served = true;
        return this.merge(historyPath, history);
    }

    /** 要写的历史：读者没见过的、在 seen 之后才登记的补上，其余以读者为准。 */
    fill(historyPath, history, seen) {
        return this.merge(historyPath, history, item => !item.served || item.sequence > seen);
    }

    /** 历史已写好（或话题已删除）。删不掉就清空，免得用户之后删掉的回复下次又回来。 */
    settle(historyPath, items = this.of(historyPath)) {
        if (!items.length) return;
        const discarded = items.filter(item => {
            if (!item.merged) item.onSettled?.();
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
