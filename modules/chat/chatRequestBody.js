'use strict';
// 发给 VCP 的请求体的最后一段加工：消息规范化、音乐信息、思维链与隐藏工具结果清理、
// 上下文净化、vcpchatExtensions、话题首页、原生函数调用。
// 聊天核心的组装（chatHandlers 的 sendToVCP）与一次性请求（services/vcpComplete.js）共用，
// 两边发出的字节由同一份代码决定；tests/core-request-fixtures.test.mjs 逐字节验收。
const path = require('path');
const crypto = require('crypto');
const contextSanitizer = require('../contextSanitizer');
const { applyHostedNativeFc } = require('./hostedNativeFc');

function extractTextForHash(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n');
    }
    if (content && typeof content.text === 'string') {
        return content.text;
    }
    return '';
}

function hashSentMessage(message) {
    return `sha256:${crypto.createHash('sha256').update(extractTextForHash(message.content), 'utf8').digest('hex')}`;
}

function buildVcpChatExtensionsFromMessages(messages, context = null, requestId = null, options = {}) {
    const allowPluginIntent = options.allowPluginIntent !== false && context?.isGroupMessage !== true;
    const messageTimestampBindings = [];
    messages.forEach((message, index) => {
        const meta = message && message.__vcpchatTimestampMeta;
        if (!meta || !meta.messageId || typeof meta.timestamp !== 'number') {
            return;
        }
        const role = message.role || meta.role;
        const isPluginIntent = allowPluginIntent && meta.isPluginIntent === true && role === 'assistant';
        const speakerName = typeof meta.speakerName === 'string' && meta.speakerName.trim()
            ? meta.speakerName
            : null;
        messageTimestampBindings.push({
            messageId: meta.messageId,
            role,
            timestamp: meta.timestamp,
            timestampIso: new Date(meta.timestamp).toISOString(),
            source: 'client_history',
            sentMessageHash: hashSentMessage(message),
            sentMessageIndex: index,
            // 仅对单聊且经派工/心流创建标记的 assistant 消息透传可选意图字段；非 VChat 客户端缺省时后端安全退回原行为。
            ...(isPluginIntent ? { isPluginIntent: true, ...(speakerName ? { speakerName } : {}) } : {})
        });
    });

    const requestContext = buildRequestContext(context, requestId);
    if (messageTimestampBindings.length === 0 && !requestContext) {
        return null;
    }

    return {
        schemaVersion: 1,
        messageMetadataMode: 'hash_only',
        ...(messageTimestampBindings.length > 0 ? { messageTimestampBindings } : {}),
        ...(requestContext ? { requestContext } : {})
    };
}

const PROJECT_FORGE_SERVICE = path.join(__dirname, '..', '..', 'VCPDistributedServer', 'Plugin', 'ProjectForge', 'ProjectForgeService.js');

/**
 * 话题主工作的首页（ProjectForge UpdateHome 写的），随请求带给后端做方向卡和压缩存档附页。
 * 只在 ProjectForge 已加载时读，读不到就不带，不影响请求。
 */
async function readTopicProjectHome(context) {
    const topicId = typeof context?.topicId === 'string' ? context.topicId.trim() : '';
    if (!topicId || !require.cache[PROJECT_FORGE_SERVICE]) return null;
    try {
        return await require(PROJECT_FORGE_SERVICE).topicHome(topicId);
    } catch {
        return null;
    }
}

/** ProjectForge 已加载时订阅它的变化（首页、待办）；还没加载返回 null，调用方下次再试。 */
function watchProjectForge(listener) {
    if (!require.cache[PROJECT_FORGE_SERVICE]) return null;
    const { events } = require(PROJECT_FORGE_SERVICE);
    events.on('changed', listener);
    return () => events.off('changed', listener);
}

function buildRequestContext(context, requestId) {
    if (!context || typeof context !== 'object') return null;
    const agentId = typeof context.agentId === 'string' ? context.agentId.trim() : '';
    const agentName = typeof context.agentName === 'string' ? context.agentName.trim() : '';
    const topicId = typeof context.topicId === 'string' ? context.topicId.trim() : '';
    if (!agentId && !topicId) return null;

    return {
        requestId: typeof requestId === 'string' ? requestId : undefined,
        agentId: agentId || undefined,
        agentName: agentName || undefined,
        topicId: topicId || undefined,
        ownerType: context.isGroupMessage === true ? 'group' : 'agent',
        isGroupMessage: context.isGroupMessage === true
    };
}

function stripInternalMessageMetadata(messages) {
    return messages.map(message => {
        if (!message || typeof message !== 'object') return message;
        const { __vcpchatTimestampMeta, __vcpContextCheckpoint, ...cleanMessage } = message;
        return cleanMessage;
    });
}

function omitUnsetOptionalModelParams(modelConfig = {}) {
    const normalizedConfig = { ...modelConfig };
    const optionalParamKeys = [
        'temperature',
        'contextTokenLimit',
        'max_tokens',
        'top_p',
        'top_k'
    ];

    optionalParamKeys.forEach(key => {
        const value = normalizedConfig[key];
        if (
            value === null ||
            value === undefined ||
            value === '' ||
            (typeof value === 'number' && !Number.isFinite(value))
        ) {
            delete normalizedConfig[key];
        }
    });

    return normalizedConfig;
}

/**
 * 确保 messages 数组中的 content 都是正确的格式，并只留下 API 规范定义的字段。
 * 纯函数；遇到无法处理的输入会抛错，由调用方报“消息格式验证失败”。
 */
function normalizeRequestMessages(messages) {
    return messages.map(msg => {
        if (!msg || typeof msg !== 'object') {
            console.error('[Main - sendToVCP] Invalid message object:', msg);
            return { role: 'system', content: '[Invalid message]' };
        }

        let processedContent = msg.content;

        // 如果content是对象，尝试提取text字段或转为JSON字符串
        if (msg.content && typeof msg.content === 'object') {
            if (msg.content.text) {
                processedContent = String(msg.content.text);
            } else if (Array.isArray(msg.content)) {
                // 如果是仅包含一个文本部分的多模态消息，则将其简化为纯字符串，保持兼容
                if (msg.content.length === 1 && msg.content[0].type === 'text' && typeof msg.content[0].text === 'string') {
                    processedContent = msg.content[0].text;
                } else {
                    // 保持多模态数组原样
                    processedContent = msg.content;
                }
            } else {
                // 否则转为JSON字符串
                console.warn('[Main - sendToVCP] Message content is object without text field, stringifying:', msg.content);
                processedContent = JSON.stringify(msg.content);
            }
        }

        // 强制转换为字符串（除非是多模态数组）
        if (processedContent && !Array.isArray(processedContent) && typeof processedContent !== 'string') {
            processedContent = String(processedContent);
        }

        // 🛡️ 严格脱敏：只返回由 OpenAI/Gemini/Anthropic 等 API 规范定义的合法字段
        // 剔除 attachments, isThinking 等非标私有元数据，防止泄露给模型
        const sanitizedMsg = {
            role: msg.role,
            content: processedContent
        };
        if (msg.name) sanitizedMsg.name = msg.name;
        if (msg.tool_calls) sanitizedMsg.tool_calls = msg.tool_calls;
        if (msg.tool_call_id) sanitizedMsg.tool_call_id = msg.tool_call_id;
        // 内部元数据仅用于最终请求体生成 vcpchatExtensions，不会进入 messages[]。
        if (msg.__vcpchatTimestampMeta) sanitizedMsg.__vcpchatTimestampMeta = msg.__vcpchatTimestampMeta;

        if (msg.role === 'user' && msg.__vcpContextCheckpoint === true) sanitizedMsg.__vcpContextCheckpoint = true;

        return sanitizedMsg;
    });
}

/**
 * 把当前曲目、播放列表和点歌权限写进系统提示。会就地改 messages（没有系统消息时补一条）。
 * 唯一读运行态的一步：getMusicState 给出当前曲目，播放列表读 songlist.json。
 */
async function injectMusicInfo(messages, { settings, getMusicState, appDataRoot }) {
    if (!getMusicState) return;
    try {
        const { musicWindow, currentSongInfo } = getMusicState();
        const topParts = [];
        const bottomParts = [];

        // 1. 音乐标签右键可关闭当前曲目信息，不影响 Agent 点歌权限。
        if (settings.musicInfoInjectionEnabled !== false && currentSongInfo) {
            bottomParts.push(`[当前播放音乐：${currentSongInfo.title} - ${currentSongInfo.artist} (${currentSongInfo.album || '未知专辑'})]`);
        }

        // 2. 如果启用了音乐控制，则注入播放列表和控制器
        if (settings.agentMusicControl) {
            // 2a. 构建播放列表信息 (注入到顶部)
            // 曲库没变就用上次的结果；几千首时整份列表会占掉几万 token，超出部分截断并说明。
            const { playlistPrompt } = require('../musicPlaylistPrompt');
            const playlistText = await playlistPrompt(path.join(appDataRoot, 'songlist.json'));
            if (playlistText) topParts.push(playlistText);

            // 2b. 注入插件权限
            bottomParts.push(`点歌台{{VCPMusicController}}`);
        }

        // 3. 组合并注入到消息数组
        if (topParts.length > 0 || bottomParts.length > 0) {
            let systemMsgIndex = messages.findIndex(m => m.role === 'system');
            let originalContent = '';

            if (systemMsgIndex !== -1) {
                originalContent = messages[systemMsgIndex].content;
            } else {
                messages.unshift({ role: 'system', content: '' });
                systemMsgIndex = 0;
            }

            const finalParts = [];
            if (topParts.length > 0) finalParts.push(topParts.join('\n'));
            if (originalContent) finalParts.push(originalContent);
            if (bottomParts.length > 0) finalParts.push(bottomParts.join('\n'));

            messages[systemMsgIndex].content = finalParts.join('\n\n').trim();
        }
    } catch (e) {
        console.error('[Agent Music Control] Failed to inject music info:', e);
    }
}

/**
 * 按设置清理消息正文：思维链、隐藏的工具结果、上下文净化。纯函数，任何一步出错都沿用上一步的结果。
 */
function cleanRequestMessages(messages, settings) {
    // --- VCP Thought Chain Stripping ---
    try {
        // 默认不注入元思考链，除非明确开启
        if (settings.enableThoughtChainInjection !== true) {
            messages = messages.map(msg => {
                if (msg.__vcpContextCheckpoint === true) return msg;
                if (typeof msg.content === 'string') {
                    return { ...msg, content: contextSanitizer.stripThoughtChains(msg.content) };
                } else if (Array.isArray(msg.content)) {
                    return {
                        ...msg,
                        content: msg.content.map(part => {
                            if (part.type === 'text' && typeof part.text === 'string') {
                                return { ...part, text: contextSanitizer.stripThoughtChains(part.text) };
                            }
                            return part;
                        })
                    };
                }
                return msg;
            });
            console.log(`[ThoughtChain] Thought chains stripped from context`);
        }
    } catch (e) {
        console.error('[ThoughtChain] Failed to strip thought chains:', e);
    }
    // --- VCP Hidden Tool Results Stripping ---
    try {
        messages = messages.map(msg => {
            if (msg.__vcpContextCheckpoint === true) return msg;
            if (typeof msg.content === 'string') {
                return { ...msg, content: contextSanitizer.stripHiddenToolResults(msg.content) };
            } else if (Array.isArray(msg.content)) {
                return {
                    ...msg,
                    content: msg.content.map(part => {
                        if (part.type === 'text' && typeof part.text === 'string') {
                            return { ...part, text: contextSanitizer.stripHiddenToolResults(part.text) };
                        }
                        return part;
                    })
                };
            }
            return msg;
        });
    } catch (e) {
        console.error('[HiddenToolResult] Failed to strip hidden tool results:', e);
    }

    // --- Context Sanitizer Integration ---
    try {
        if (settings.enableContextSanitizer === true) {
            const sanitizerDepth = settings.contextSanitizerDepth !== undefined ? settings.contextSanitizerDepth : 2;
            console.log(`[Context Sanitizer] Enabled with depth: ${sanitizerDepth}`);

            // 只处理非系统消息（排除 system role）
            const systemMessages = messages.filter(m => m.role === 'system');
            const nonSystemMessages = messages.filter(m => m.role !== 'system');

            // 对非系统消息应用净化
            const sanitizedNonSystemMessages = contextSanitizer.sanitizeMessages(
                nonSystemMessages,
                sanitizerDepth,
                settings.enableThoughtChainInjection === true
            );

            // 重新组合消息数组（保持系统消息在最前面）
            messages = [...systemMessages, ...sanitizedNonSystemMessages.map((message, index) => {
                const original = nonSystemMessages[index];
                if (original?.__vcpContextCheckpoint === true) {
                    return original;
                }
                if (
                    original?.__vcpchatTimestampMeta
                    && message
                    && typeof message === 'object'
                    && !message.__vcpchatTimestampMeta
                ) {
                    return { ...message, __vcpchatTimestampMeta: original.__vcpchatTimestampMeta };
                }
                return message;
            })];

            console.log(`[Context Sanitizer] Messages processed successfully`);
        }
    } catch (sanitizerError) {
        console.error('[Context Sanitizer] Error during sanitization, proceeding with original messages:', sanitizerError);
        // 出错时继续使用原始消息，不影响正常流程
    }
    // --- End of Context Sanitizer Integration ---
    return messages;
}

/**
 * 由规范化后的消息（normalizeRequestMessages 的结果，挂钩可在其后追加系统提示）得到最终请求体。
 * 返回的 modelConfig 已去掉未设置的可选参数，messages 是请求体里的那一份。
 */
async function buildChatRequestBody({
    messages, modelConfig, requestId, context = null, settings = {}, isGroupCall = false,
    getMusicState = null, appDataRoot = null,
}) {
    await injectMusicInfo(messages, { settings, getMusicState, appDataRoot });
    messages = cleanRequestMessages(messages, settings);

    modelConfig = omitUnsetOptionalModelParams(modelConfig);

    const vcpchatExtensions = buildVcpChatExtensionsFromMessages(messages, context, requestId, {
        allowPluginIntent: !isGroupCall
    });
    messages = stripInternalMessageMetadata(messages);

    const body = {
        messages: messages,
        ...modelConfig,
        stream: modelConfig.stream === true,
        requestId
    };
    if (vcpchatExtensions) {
        body.vcpchatExtensions = vcpchatExtensions;
    }
    const projectHome = isGroupCall ? null : await readTopicProjectHome(context);
    if (projectHome) {
        body.vcpchatExtensions = { schemaVersion: 1, ...body.vcpchatExtensions, projectHome };
    }
    if (!isGroupCall && context?.agentId && (context.hostedNativeFc === true || typeof context.hostedNativeFc === 'string')) {
        applyHostedNativeFc(body, context.hostedNativeFc);
    }
    return { body, messages, modelConfig };
}

module.exports = {
    normalizeRequestMessages,
    injectMusicInfo,
    cleanRequestMessages,
    buildChatRequestBody,
    readTopicProjectHome,
    watchProjectForge,
    buildVcpChatExtensionsFromMessages,
    buildRequestContext,
    stripInternalMessageMetadata,
    omitUnsetOptionalModelParams,
};
