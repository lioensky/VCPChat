'use strict';
const fs = require('node:fs/promises');
const { appendFileSync } = require('node:fs');
const path = require('node:path');
const { renameOver } = require('../../utils/atomicReplace');

const MAX_BYTES = 256 * 1024;
const MAX_INTERRUPTED = 50;

/**
 * 崩溃日志：每行一条运行事实，只有编号、时间和状态，没有正文。
 *   open  开始了一次运行        done  存上了，或已放弃
 *   lost  上次没做完、已核对过的，每次启动都给出同样的结果
 * 超过上限就只留还没结束的和 lost，重写一份。
 */
function createRunJournal({ file, maxBytes = MAX_BYTES, logger = console }) {
    const open = new Map(); // operationId → open 记录
    let lost = [], bytes = 0, tail = Promise.resolve(), warned = false;

    const lines = () => [...lost, ...open.values()].map(entry => `${JSON.stringify(entry)}\n`).join('');

    async function rewrite() {
        const text = lines(), temp = `${file}.tmp`;
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(temp, text);
        await renameOver(temp, file);
        bytes = Buffer.byteLength(text);
    }

    function enqueue(action) {
        tail = tail.then(action).catch(error => {
            if (!warned) logger.warn('[StreamRuntime] 崩溃日志写不进去:', error.message);
            warned = true;
        });
        return tail;
    }

    function append(entry) {
        const line = `${JSON.stringify(entry)}\n`, size = Buffer.byteLength(line);
        return enqueue(async () => {
            if (bytes + size > maxBytes) return rewrite();
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.appendFile(file, line);
            bytes += size;
        });
    }

    return Object.freeze({
        /** 读出上次没结束的；写到一半的行跳过。 */
        async load() {
            const text = await fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
            const pending = new Map();
            lost = [];
            for (const line of text.split('\n')) {
                let entry;
                try { entry = JSON.parse(line); } catch { continue; }
                if (typeof entry?.operationId !== 'string') continue;
                if (entry.event === 'open') pending.set(entry.operationId, entry);
                else if (entry.event === 'done') pending.delete(entry.operationId);
                else if (entry.event === 'lost') { pending.delete(entry.operationId); lost.push(entry); }
            }
            return { pending: [...pending.values()], lost: [...lost] };
        },
        /** 核对完一次性换上新的一份；中途退出，下次从原来那份重新核对。 */
        settle(interrupted) {
            lost = interrupted.slice(-MAX_INTERRUPTED).map(entry => ({ ...entry, event: 'lost' }));
            return enqueue(rewrite);
        },
        open({ operationId, messageId, itemType, itemId, topicId, startedAt }) {
            const entry = { event: 'open', operationId, messageId, itemType, itemId, topicId, startedAt };
            open.set(operationId, entry);
            void append(entry);
        },
        done(operationId) {
            if (open.delete(operationId)) void append({ event: 'done', operationId, at: Date.now() });
        },
        /** 系统关机时用，等不了异步。 */
        doneSync(operationId) {
            if (!open.delete(operationId)) return;
            try { appendFileSync(file, `${JSON.stringify({ event: 'done', operationId, at: Date.now() })}\n`); }
            catch (error) { logger.warn('[StreamRuntime] 崩溃日志写不进去:', error.message); }
        },
        get interrupted() { return lost.map(({ event, ...entry }) => entry); },
        flush: () => tail,
    });
}

module.exports = { createRunJournal, MAX_BYTES, MAX_INTERRUPTED };
