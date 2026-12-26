'use strict';

// 回复结束后的附带功能（通知、自动命名、心流锁）每条回复只做一次：这里是落盘的账。
// open：见到了、还没处理结局的回复；done：结局已经处理过的回复标识（只留最近若干条）。
// 聊天核心只在结束后 30 秒内重给结束帧，程序重启后既不能再做一遍，也不能把没来得及处理的漏掉，所以记在文件里。
const fs = require('fs-extra');
const path = require('path');

const DONE_LIMIT = 500;
const OPEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function createReplyEffectsLedger({ file, limit = DONE_LIMIT, now = Date.now, logger = console }) {
    const open = new Map(); // 回复标识 -> { topic, at }
    const done = new Set();
    let inherited = []; // 上次运行留下的 open：[{ id, topic, at }]
    let writing = Promise.resolve();

    const loaded = (async () => {
        try {
            const saved = await fs.readJson(file);
            for (const id of Array.isArray(saved?.done) ? saved.done : []) if (typeof id === 'string') done.add(id);
            for (const [id, entry] of Object.entries(saved?.open || {})) {
                if (done.has(id) || !entry?.topic || now() - (entry.at || 0) > OPEN_MAX_AGE_MS) continue;
                open.set(id, { topic: entry.topic, at: entry.at || now() });
            }
            inherited = [...open].map(([id, entry]) => ({ id, ...entry }));
        } catch (error) {
            // 没有文件是常态；读坏了就从空账开始，最坏是重启前后那几条回复重复通知一次。
            if (error?.code !== 'ENOENT') logger.warn('[ReplyEffectsLedger] 账本读取失败，从空账开始', error?.message || error);
        }
    })();

    function persist() {
        const snapshot = JSON.stringify({ done: [...done], open: Object.fromEntries(open) });
        writing = writing.then(async () => {
            const temporary = `${file}.${process.pid}.tmp`;
            await fs.ensureDir(path.dirname(file));
            await fs.writeFile(temporary, snapshot);
            await fs.move(temporary, file, { overwrite: true });
        }).catch(error => logger.error('[ReplyEffectsLedger] 账本写入失败', error?.message || error));
        return writing;
    }

    return {
        /** 上次运行见过、却没处理到结局的回复。只在启动后读一次有意义。 */
        async inherited() {
            await loaded;
            return inherited.filter(entry => open.has(entry.id));
        },
        /** 见到一条回复：记下它属于哪个话题。 */
        async open(id, topic) {
            await loaded;
            if (!id || !topic || done.has(id) || open.has(id)) return;
            open.set(id, { topic, at: now() });
            await persist();
        },
        /**
         * 认领一条回复的结局。返回 true 表示这是第一次，账已落盘，可以做附带功能；false 表示做过了。
         * 先记账再做事：中途崩溃宁可少一次通知，不重复通知。
         */
        async claim(id) {
            await loaded;
            if (!id || done.has(id)) return false;
            done.add(id);
            open.delete(id);
            while (done.size > limit) done.delete(done.values().next().value);
            await persist();
            return true;
        },
        /** 这条回复不会有结局了（什么都没留下）：不再记着。 */
        async forget(id) {
            await loaded;
            if (open.delete(id)) await persist();
        },
        isDone: id => done.has(id),
        flush: () => loaded.then(() => writing),
    };
}

module.exports = { createReplyEffectsLedger };
