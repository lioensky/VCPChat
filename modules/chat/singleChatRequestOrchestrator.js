import { assembleRequestMessages, buildModelConfig } from './chatContextPipeline.js';
export {
    attachTimestampMetadata, expandWorkspacePlaceholdersInPrompt, describeLiveReference,
    buildDefaultMessageContent, buildModelConfig, normalizeContentParts, updateFirstTextPart,
} from './chatContextPipeline.js';

// 只剩学术任务（modules/scholar/taskDispatch.js）用它组装一次性请求；聊天回复的请求由聊天核心组装。
export function createSingleChatRequestOrchestrator({ electronAPI, tavernEngine = null } = {}) {
    if (!electronAPI) throw new Error('SingleChatRequestOrchestrator requires electronAPI');
    async function buildRequest(options) {
        const { settings, agentConfig, history, messageId, context, modelConfigOverrides = {} } = options;
        if (!settings || !agentConfig) throw new Error('Single chat requires settings and agentConfig');
        if (!messageId) throw new Error('Single chat messageId is required');
        if (!context?.agentId || !context?.topicId) throw new Error('Single chat context requires agentId and topicId');
        const { messagesForVCP, hostedNativeFc } = await assembleRequestMessages({
            ...options, electronAPI, tavernEngine, history,
        });
        return {
            messages: messagesForVCP,
            modelConfig: buildModelConfig(agentConfig, modelConfigOverrides),
            messageId,
            context: {
                ...context,
                agentName: agentConfig.name || context.agentName || context.agentId,
                isGroupMessage: false,
                ...(hostedNativeFc ? { hostedNativeFc } : {}),
            },
        };
    }
    return Object.freeze({ buildRequest });
}