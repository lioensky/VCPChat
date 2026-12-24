'use strict';
const fs = require('fs');

/**
 * 退出时保存正在生成的回复，设计见 docs/VChat-Stream-Core-P2-Host.md“退出”。
 * 每个来源提供：
 *   saveRepliesForQuit()  停下自己的全部回复，写完已生成的部分后兑现；此后不再接受新请求
 *   partialReplies()      停下并交出还没写进历史的部分：[{ scope, message }]
 */
const QUIT_SAVE_TIMEOUT_MS = 5000;

/** 到点就放行，返回是否做完；失败也算做完，由来源自己记日志。 */
async function within(promise, timeoutMs = QUIT_SAVE_TIMEOUT_MS) {
    let timer;
    const done = Promise.resolve(promise).then(() => true, () => true);
    try { return await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false); })]); }
    finally { clearTimeout(timer); }
}

/** 停下的回复按 ID 写入一次；历史里已有终稿时原样返回。 */
function mergeStoppedReply(history, reply) {
    const index = history.findIndex(item => item?.id === reply.id);
    if (index < 0) return [...history, reply];
    if (!history[index].isThinking) return history;
    return history.with(index, { ...history[index], ...reply });
}

async function saveRepliesForQuit({ admission, sources, timeoutMs = QUIT_SAVE_TIMEOUT_MS, logger = console }) {
    admission?.freeze(); // 停下的回复会归还话题，排队的消息不能趁这时推进
    const saving = sources.map(async source => {
        try { await source.saveRepliesForQuit(); }
        catch (error) { logger.warn('[Quit] 保存正在生成的回复失败:', error?.message || error); }
    });
    const complete = await within(Promise.all(saving), timeoutMs);
    if (!complete) logger.warn('[Quit] 保存正在生成的回复超时，继续退出');
    return { complete };
}

/** 系统关机、注销时进程随时会被结束，等不了异步写入，当场写完。 */
function saveRepliesSync({ admission, historyQueue, sources, logger = console }) {
    admission?.freeze();
    for (const source of sources) {
        let replies = [];
        try { replies = source.partialReplies(); }
        catch (error) { logger.warn('[Quit] 取回正在生成的回复失败:', error?.message || error); }
        for (const { scope, message } of replies) {
            const file = historyQueue.getHistoryPath(scope.itemId, scope.topicId);
            const temp = `${file}.${process.pid}.quit.tmp`;
            try {
                const history = JSON.parse(fs.readFileSync(file, 'utf8'));
                const next = mergeStoppedReply(history, message);
                if (next === history) continue;
                fs.writeFileSync(temp, JSON.stringify(next, null, 2));
                fs.renameSync(temp, file);
            } catch (error) {
                fs.rmSync(temp, { force: true });
                logger.warn('[Quit] 关机时保存回复失败:', error?.message || error);
            }
        }
    }
}

module.exports = { QUIT_SAVE_TIMEOUT_MS, within, mergeStoppedReply, saveRepliesForQuit, saveRepliesSync };
