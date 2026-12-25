'use strict';

const SIDE_CHAT = /^sidechat_\d+_[0-9a-f]+$/;

/**
 * 退出时保存正在生成的回复，设计见 docs/VChat-Stream-Core-P2-Host.md“退出”。
 * 每个来源提供：
 *   partialReplies()      停下自己的全部回复，交出当时还没写进历史的部分：[{ scope, message }]；
 *                         此后不再接受新请求，再问给同一份
 *   saveRepliesForQuit()  可选。自己的写入和收尾做完后兑现
 * 交出的回复由历史队列收着（historyMutationQueue.js 的 keep），之后每次写入都会带上，直到写进磁盘。
 */
const QUIT_SAVE_TIMEOUT_MS = 5000;

/** 到点就放行，返回是否做完；失败也算做完，由来源自己记日志。 */
async function within(promise, timeoutMs = QUIT_SAVE_TIMEOUT_MS) {
    let timer;
    const done = Promise.resolve(promise).then(() => true, () => true);
    try { return await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false); })]); }
    finally { clearTimeout(timer); }
}

/** 新回复放在哪：主聊放在末尾；侧聊没有占用，群聊没存上也会往下走，补存都可能晚于后来的发言，按时间放回原位。 */
function replyIndex(history, reply, { itemType, topicId }) {
    if (itemType !== 'group' && !SIDE_CHAT.test(topicId)) return history.length;
    return history.findLastIndex(item => !(Number(item.timestamp) > reply.timestamp)) + 1;
}

/** 停下的回复按 ID 写入一次；历史里已有终稿时原样返回。 */
function mergeStoppedReply(history, reply, scope) {
    const index = history.findIndex(item => item?.id === reply.id);
    if (index < 0) return history.toSpliced(replyIndex(history, reply, scope), 0, reply);
    if (!history[index].isThinking) return history;
    return history.with(index, { ...history[index], ...reply });
}

function stopReplies({ admission, historyQueue, sources, logger }) {
    admission?.freeze(); // 停下的回复会归还话题，排队的消息不能趁这时推进
    const replies = sources.flatMap(source => {
        try { return source.partialReplies(); }
        catch (error) { logger.warn('[Quit] 取回正在生成的回复失败:', error?.message || error); return []; }
    });
    historyQueue.beginQuit(replies);
}

async function saveRepliesForQuit({ admission, historyQueue, sources, timeoutMs = QUIT_SAVE_TIMEOUT_MS, logger = console }) {
    stopReplies({ admission, historyQueue, sources, logger });
    const attempt = async save => {
        try { await save(); }
        catch (error) { logger.warn('[Quit] 保存正在生成的回复失败:', error?.message || error); }
    };
    const saving = [...sources, {}].map(async source => {
        await attempt(() => source.saveRepliesForQuit?.());
        await attempt(() => historyQueue.saveKept());
    });
    // 窗口刚交来的终稿也在队列里，一起等。
    const complete = await within(Promise.all(saving).then(() => historyQueue.idle()), timeoutMs);
    if (!complete) {
        logger.warn('[Quit] 保存正在生成的回复超时，同步补写后继续退出');
        historyQueue.flushForQuit();
    }
    return { complete };
}

/** 系统关机、注销时进程随时会被结束，等不了异步写入，当场写完；正常退出途中也可以调用。 */
function saveRepliesSync({ admission, historyQueue, sources, retryMs = 500, logger = console }) {
    stopReplies({ admission, historyQueue, sources, logger });
    historyQueue.flushForQuit({ retryMs });
}

module.exports = { QUIT_SAVE_TIMEOUT_MS, within, replyIndex, mergeStoppedReply, saveRepliesForQuit, saveRepliesSync };
