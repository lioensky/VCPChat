import { createSingleChatRequestOrchestrator } from './singleChatRequestOrchestrator.js';

export const DEFAULT_TOPIC_REPLY_INVITE = '[系统提示:] 话题中有新的伙伴留言，现在请结合上下文回应。需要回信时可自行调用 TopicSponsor；无需回信时正常回复即可。';
export const CONTINUE_TASK_PROMPT = '[系统提示:] 请结合最新上下文继续刚才的任务。';

/**
 * 聊天核心要发请求时，为它组装请求体并交回。只读配置与历史，不改界面、不保存。
 * 请求体的组装移入核心后，这个文件随之删除。
 */
export async function prepareCoreReply({ request, api, settings, createRequestTextOptions }) {
    const { ownerId: agentId, topicId } = request.topic;
    const [agentConfig, history] = await Promise.all([
        api.getAgentConfig(agentId), api.getChatHistory(agentId, topicId),
    ]);
    if (!agentConfig || agentConfig.error || !Array.isArray(history)) {
        throw new Error(agentConfig?.error || '无法读取目标话题');
    }
    if (!settings.vcpServerUrl) throw new Error('VCP 服务器 URL 未配置');
    const orchestrator = createSingleChatRequestOrchestrator({ electronAPI: api });
    const requestHistory = history.filter(message => !message.isThinking);
    const answers = request.automatic || request.continuation ? undefined : request.answers || undefined;
    const prepared = await orchestrator.buildRequest({
        ...createRequestTextOptions?.(agentConfig, requestHistory, answers),
        settings, agentConfig, history: requestHistory,
        messageId: request.id,
        context: {
            agentId, topicId, itemType: 'agent', agentName: agentConfig.name,
            avatarUrl: agentConfig.avatarUrl,
            avatarColor: agentConfig.avatarCalculatedColor || agentConfig.avatarColor,
            coreReply: request.id,
        },
        currentUserMessageId: answers,
        temporaryPrompt: request.continuation ? CONTINUE_TASK_PROMPT
            : request.automatic ? request.prompt || DEFAULT_TOPIC_REPLY_INVITE
                : request.prompt || undefined,
    });
    // 核心只收流式响应；是否逐字显示由界面决定。
    prepared.modelConfig = { ...prepared.modelConfig, stream: true };
    const result = await orchestrator.sendPrepared(prepared, settings);
    if (!result?.streamingStarted) throw new Error(result?.error || '请求未能交给聊天核心');
}
