'use strict';

// 回复结束后的附带功能（通知、自动命名、心流锁）每条回复只做一次：这里是落盘的账，一步一记。
// open：见到了、结局还没处理完的回复，带着已经做完的步骤（steps）；done：全部处理完的回复标识（只留最近若干条）。
// 聊天核心只在结束后 30 秒内重给结束帧，程序重启后既不能把做过的再做一遍，也不能把没做完的漏掉，所以记在文件里。
// 哪一步先记后做、哪一步先做后记，由调用方按这一步能不能重做来定（见 chatReplyFinish.js）。
const fs = require('fs-extra');
const path = require('path');

const DONE_LIMIT = 500;
const OPEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [50, 250, 1000];

function createReplyEffectsLedger({
    file, limit = DONE_LIMIT, now = Date.now, logger = console, files = fs, retryDelaysMs = RETRY_DELAYS_MS,
}) {
    const open = new Map(); // 回复标识 -> { topic, at, phase?, error?, steps? }
    const done = new Set();
    const settling = new Set(); // 本次运行里正在处理结局的回复
    let inherited = []; // 上次运行留下的 open：[{ id, topic, at, phase?, error?, steps? }]
    let writing = Promise.resolve();
    let dirty = false;

    const loaded = (async () => {
        try {
            const saved = await files.readJson(file);
            for (const id of Array.isArray(saved?.done) ? saved.done : []) if (typeof id === 'string') done.add(id);
            for (const [id, entry] of Object.entries(saved?.open || {})) {
                if (done.has(id) || !entry?.topic || now() - (entry.at || 0) > OPEN_MAX_AGE_MS) continue;
                open.set(id, {
                    topic: entry.topic, at: entry.at || now(),
                    ...(typeof entry.phase === 'string' ? { phase: entry.phase, error: entry.error ?? null } : {}),
                    ...(Array.isArray(entry.steps) ? { steps: entry.steps.filter(step => typeof step === 'string') } : {}),
                });
            }
            inherited = [...open].map(([id, entry]) => ({ id, ...entry }));
        } catch (error) {
            // 没有文件是常态；读坏了就从空账开始，最坏是重启前后那几条回复重复通知一次。
            if (error?.code !== 'ENOENT') logger.warn('[ReplyEffectsLedger] 账本读取失败，从空账开始', error?.message || error);
        }
    })();

    /**
     * 把账写到磁盘。写不成不吞掉：记日志、隔一会儿重试，几次都不成就拒绝，由调用方决定怎么办。
     * 内存里的账照旧留着，下一次写入会把这次没写成的一并带上。
     */
    function persist() {
        dirty = true;
        const attempt = async () => {
            for (let tries = 0; dirty; tries++) {
                dirty = false;
                const snapshot = JSON.stringify({ done: [...done], open: Object.fromEntries(open) });
                try {
                    const temporary = `${file}.${process.pid}.tmp`;
                    await files.ensureDir(path.dirname(file));
                    await files.writeFile(temporary, snapshot);
                    await files.move(temporary, file, { overwrite: true });
                } catch (error) {
                    dirty = true;
                    logger.error(`[ReplyEffectsLedger] 账本写入失败（第 ${tries + 1} 次）`, error?.message || error);
                    if (tries >= retryDelaysMs.length) throw error;
                    await new Promise(resolve => setTimeout(resolve, retryDelaysMs[tries]));
                }
            }
        };
        writing = writing.then(attempt, attempt);
        writing.catch(() => {}); // 失败由等它的调用方处理；没人等的那一份不算未处理的拒绝
        return writing;
    }

    return {
        /** 上次运行见过、却没处理完结局的回复。只在启动后读一次有意义。 */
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
         * 开始处理一条回复的结局。返回已经做完的步骤（Set）；已经全部处理完、或本次运行里正有人在处理时返回 null。
         * 结局（phase、error）随账记下：重启后不靠历史也知道该接着做什么。写不成时拒绝，内存里仍算已开始。
         */
        async begin(id, topic, { phase = null, error = null } = {}) {
            await loaded;
            if (!id || done.has(id) || settling.has(id)) return null;
            settling.add(id);
            const entry = open.get(id) || { topic, at: now() };
            const steps = new Set(entry.steps || []);
            if (entry.phase === undefined) {
                open.set(id, { ...entry, phase, error, steps: [...steps] });
                await persist();
            }
            return steps;
        },
        /** 记下一步：先记后做的步骤在做之前调用，先做后记的在做完之后调用。写不成时拒绝。 */
        async step(id, name) {
            const entry = open.get(id);
            if (!entry || entry.steps?.includes(name)) return;
            open.set(id, { ...entry, steps: [...(entry.steps || []), name] });
            await persist();
        },
        /** 这条回复的结局全部处理完了。写不成时拒绝，内存里仍算做完（本次运行不会重做）。 */
        async complete(id) {
            if (!id) return;
            settling.delete(id);
            done.add(id);
            open.delete(id);
            while (done.size > limit) done.delete(done.values().next().value);
            await persist();
        },
        /** 这条回复不会有结局了（什么都没留下）：不再记着。 */
        async forget(id) {
            await loaded;
            settling.delete(id);
            if (open.delete(id)) await persist();
        },
        isDone: id => done.has(id),
        flush: () => loaded.then(() => (dirty ? persist() : writing)),
    };
}

module.exports = { createReplyEffectsLedger };
