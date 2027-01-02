// 单聊的请求体由聊天核心自己组装、发出；窗口只剩一件事：核心判断上下文放不下时，替它先把话题压缩好。

// request.replaces：重新回复要换掉的消息。核心在请求发出时才把它们从历史里移除，压缩时当它们不存在。
const readableHistory = (history, request) => {
    const replaced = new Set(request?.replaces || []);
    return history.filter(message => !message.isThinking && !replaced.has(message.id));
};

/**
 * 按核心的要求压缩话题上下文，做完告诉它。request.through 是压缩到哪条消息为止，null 表示整段历史。
 * 话题不在前台也照常进行；压缩不了就抛错，由调用方报给核心，排队暂停并显示原因。
 */
export async function compactForCore({ request, api, compact }) {
    const { ownerId: agentId, topicId } = request.topic;
    const history = await api.getChatHistory(agentId, topicId);
    if (!Array.isArray(history)) throw new Error(history?.error || '无法读取目标话题');
    if (typeof compact !== 'function') throw new Error('上下文需要先压缩，但当前窗口无法压缩');
    try {
        await compact({
            agentId,
            topicId,
            history: readableHistory(history, request),
            throughMessageId: request.through ?? null,
            replaces: Array.isArray(request?.replaces) ? [...request.replaces] : [],
        });
    } catch (error) {
        throw new Error(`自动压缩失败：${error.message}`, { cause: error });
    }
    const answer = await api.chatCoreCompacted(request.topic, request.id);
    // 核心没收到：压缩已经做完，再报一次失败也到不了，只留日志；核心等到时限后自己暂停排队。
    if (answer?.success === false) console.warn('[ChatCore] compaction not acknowledged', answer.error);
}

/**
 * 答复核心的 prepare。单聊只有 kind: compact 归窗口处理，别的（群聊等由各自的模块组装）不理会。
 * 同一请求在压缩期间可能被再次给出（重连、刷新后补问），只做一次；失败时把原因报给核心，排队随之暂停。
 */
export function createCorePrepareResponder({ api, prepare, reportError = () => {} }) {
    const inFlight = new Map();
    return request => {
        if (request?.kind !== 'compact') return undefined;
        const running = inFlight.get(request.id);
        if (running) return running;
        const task = Promise.resolve().then(() => prepare(request)).catch(error => {
            reportError('[ChatCore] context not compacted', error);
            return api.chatCorePrepareFailed(request.topic, request.id, error.message || String(error));
        }).catch(error => reportError('[ChatCore] failure not reported', error))
            .finally(() => { if (inFlight.get(request.id) === task) inFlight.delete(request.id); });
        inFlight.set(request.id, task);
        return task;
    };
}
