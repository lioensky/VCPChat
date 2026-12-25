import { createSingleChatRequestOrchestrator } from './singleChatRequestOrchestrator.js';
import { preflightContextSend } from './contextCompactionService.js';
import { isContextCheckpoint } from './contextCompactionState.js';

export const DEFAULT_TOPIC_REPLY_INVITE = '[系统提示:] 话题中有新的伙伴留言，现在请结合上下文回应。需要回信时可自行调用 TopicSponsor；无需回信时正常回复即可。';
export const CONTINUE_TASK_PROMPT = '[系统提示:] 请结合最新上下文继续刚才的任务。';

// request.replaces：重新回复要换掉的消息。核心在请求发出时才把它们从历史里移除，组装时当它们不存在。
const readableHistory = (history, request) => {
    const replaced = new Set(request?.replaces || []);
    return history.filter(message => !message.isThinking && !replaced.has(message.id));
};

/**
 * 组装前核对上下文预算：核心要求压缩（compress），或估算接近上限时，先压缩再组装。
 * 压缩后仍放不下就抛错，由调用方报给核心，排队暂停并显示原因。
 */
async function fitContext({ request, api, settings, agentConfig, context, history, extraContextHistory, temporaryPrompt, createRequestTextOptions, compact }) {
    if (settings.enableContextCompaction !== true) return history;
    const { ownerId: agentId, topicId } = request.topic;
    // 核心已把要回应的用户消息写进历史；它留在快照之后原样发出，不并入摘要。
    const split = messages => {
        const last = messages.at(-1);
        const stored = last?.role === 'user' && !isContextCheckpoint(last);
        return {
            stored,
            earlier: stored ? messages.slice(0, -1) : messages,
            pending: stored ? last : { id: `${request.id}_prompt`, role: 'user', content: temporaryPrompt || '' },
        };
    };
    const preflight = (messages, afterCompaction) => {
        const { earlier, pending } = split(messages);
        return preflightContextSend({
            electronAPI: api, agentConfig, context, createRequestTextOptions, afterCompaction,
            history: earlier, pendingMessage: pending, extraContextHistory,
        });
    };
    const { stored, earlier } = split(history);
    if (!earlier.length) return history;
    if (request.compress !== true) {
        if (!(await preflight(history, false)).shouldCompact) return history;
        // 核心对普通的组装只等 60 秒；压缩要更久，先告诉它。
        await api.chatCorePreparing?.(request.topic, request.id);
    }
    if (typeof compact !== 'function') throw new Error('上下文需要先压缩，但当前窗口无法压缩');
    try {
        await compact({ agentId, topicId, history, throughMessageId: stored ? earlier.at(-1).id : null });
    } catch (error) {
        throw new Error(`自动压缩失败：${error.message}`, { cause: error });
    }
    const compacted = await api.getChatHistory(agentId, topicId);
    if (!Array.isArray(compacted)) throw new Error(compacted?.error || '压缩后无法读取话题历史');
    const next = readableHistory(compacted, request);
    await preflight(next, true);
    return next;
}

// 辅助窗口（语音、划词）随提交带来的组装参数；别的提交方不带，结果为空。
const auxRequestOptions = options => ({
    ...(typeof options?.systemPromptAppend === 'string' ? { systemPromptAppend: options.systemPromptAppend } : {}),
    ...(options?.stream === true ? { modelConfigOverrides: { stream: true } } : {}),
});

/**
 * 辅助对话的父话题快照：建子话题时固化在它的目录里，排在子话题自己的历史之前进请求，不进子话题的历史。
 * 读不到时抛错（排队暂停并显示原因），不悄悄丢掉上下文。
 */
async function sideChatContext(api, agentId, topicId, sideChat) {
    if (sideChat?.contextMode !== 'parent-snapshot') return [];
    const listed = await api.listSideChatMetadata(agentId, sideChat.parentTopicId || null);
    const child = listed?.success ? listed.items?.find(item => item?.child?.topicId === topicId) : null;
    if (!child) throw new Error(listed?.error || '无法读取辅助对话的父话题快照');
    return Array.isArray(child.parentSnapshot) ? child.parentSnapshot : [];
}

/**
 * 聊天核心要发请求时，为它组装请求体并交回。除必要时压缩上下文外，只读配置与历史，不改界面、不保存。
 * request.options 是提交方随 submit 带来的参数（对象或 null），核心原样带回：
 * model 换掉助手配置里的模型，systemPromptAppend 追加到系统提示，sideChat 指明辅助对话的父话题快照。
 * 语音、划词窗口另带 stream: true（不论 Agent 设置都流式）。
 * 请求体的组装移入核心后，这个文件随之删除。
 */
export async function prepareCoreReply({ request, api, settings, createRequestTextOptions, compact }) {
    const { ownerId: agentId, topicId } = request.topic;
    const options = request.options && typeof request.options === 'object' ? request.options : {};
    const [storedConfig, history] = await Promise.all([
        api.getAgentConfig(agentId), api.getChatHistory(agentId, topicId),
    ]);
    if (!storedConfig || storedConfig.error || !Array.isArray(history)) {
        throw new Error(storedConfig?.error || '无法读取目标话题');
    }
    const agentConfig = typeof options.model === 'string' && options.model
        ? { ...storedConfig, model: options.model } : storedConfig;
    const extraContextHistory = await sideChatContext(api, agentId, topicId, options.sideChat);
    if (!settings.vcpServerUrl) throw new Error('VCP 服务器 URL 未配置');
    const orchestrator = createSingleChatRequestOrchestrator({ electronAPI: api });
    const answers = request.automatic || request.continuation ? undefined : request.answers || undefined;
    const temporaryPrompt = request.continuation ? CONTINUE_TASK_PROMPT
        : request.automatic ? request.prompt || DEFAULT_TOPIC_REPLY_INVITE
            : request.prompt || undefined;
    const context = {
        agentId, topicId, itemType: 'agent', agentName: agentConfig.name,
        avatarUrl: agentConfig.avatarUrl,
        avatarColor: agentConfig.avatarCalculatedColor || agentConfig.avatarColor,
        coreReply: request.id,
    };
    const requestHistory = await fitContext({
        request, api, settings, agentConfig, context, temporaryPrompt, createRequestTextOptions, compact,
        history: readableHistory(history, request), extraContextHistory,
    });
    const sentHistory = extraContextHistory.length ? [...extraContextHistory, ...requestHistory] : requestHistory;
    const prepared = await orchestrator.buildRequest({
        ...createRequestTextOptions?.(agentConfig, sentHistory, answers),
        ...(typeof options.systemPromptAppend === 'string' ? { systemPromptAppend: options.systemPromptAppend } : {}),
        settings, agentConfig, history: sentHistory,
        messageId: request.id,
        context,
        currentUserMessageId: answers,
        temporaryPrompt,
        ...auxRequestOptions(request.options),
    });
    const result = await orchestrator.sendPrepared(prepared, settings);
    if (!result?.streamingStarted) throw new Error(result?.error || '请求未能交给聊天核心');
}

/**
 * 答复核心的 prepare。同一请求在组装（含压缩）期间可能被再次给出（重连、刷新后补问），只做一次；
 * 失败时把原因报给核心，排队随之暂停。
 */
export function createCorePrepareResponder({ api, prepare, reportError = () => {} }) {
    const inFlight = new Map();
    return request => {
        const running = inFlight.get(request.id);
        if (running) return running;
        const task = Promise.resolve().then(() => prepare(request)).catch(error => {
            reportError('[ChatCore] request not prepared', error);
            return api.chatCorePrepareFailed(request.topic, request.id, error.message || String(error));
        }).catch(error => reportError('[ChatCore] failure not reported', error))
            .finally(() => { if (inFlight.get(request.id) === task) inFlight.delete(request.id); });
        inFlight.set(request.id, task);
        return task;
    };
}
