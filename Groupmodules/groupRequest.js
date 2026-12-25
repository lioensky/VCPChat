'use strict';
// 群成员一次发言的请求：系统提示、历史投影、邀请指令、模型参数与地址。
// 取代 groupchat.js 里“发言”与“邀请”两份几乎相同的组装；只读配置与历史，不发请求、不保存、不通知窗口。

const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { selectGroupContextHistory } = require('./groupContextWindow');
const { resolveGroupChatUrl } = require('./groupChatUrl');
const { projectGroupFloor } = require('./groupHostedHistory');
const { vcpServerEndpoint } = require('../modules/utils/vcpServerRoutes');

const CANVAS_PLACEHOLDER = '{{VCPChatCanvas}}';
const GROUP_SESSION_WATCHER_PLACEHOLDER = '{{VCPChatGroupSessionWatcher}}';
const WORKSPACE_PLACEHOLDER_HINT = '{{VCPChatWorkSpace';
const DEFAULT_INVITE_PROMPT = '[系统邀请指令:] 现在轮到你 {{VCPChatAgentName}} 发言了。';
// 核心给失败且没有正文的回复写的终稿（reply/mod.rs 的 write_content）。
const FAILED_REPLY_PREFIX = '[系统错误] ';

let configured = {};

/**
 * 主进程启动时给出依赖。loadAgent(agentId) 返回成员配置；settingsFile 是全局设置文件；
 * groupChat 缺省为 groupchat.js（只用它的 getAgentGroupConfig）。
 */
function configureGroupRequest({ loadAgent, settingsFile, groupChat } = {}) {
    configured = { loadAgent, settingsFile, groupChat };
}

async function readGlobalSettings(settingsFile) {
    const settings = await fs.pathExists(settingsFile) ? await fs.readJson(settingsFile) : {};
    return {
        vcpUrl: settings.vcpServerUrl,
        vcpApiKey: settings.vcpApiKey,
        userName: settings.userName || '用户',
        enableContextSanitizer: settings.enableContextSanitizer === true,
        contextSanitizerDepth: settings.contextSanitizerDepth,
        enableThoughtChainInjection: settings.enableThoughtChainInjection === true,
        enableVcpToolInjection: settings.enableVcpToolInjection === true,
    };
}

async function readSessionWatcher(historyPath, groupId, topicId) {
    const now = () => ({
        timestamp: new Date().toISOString(),
        displayTime: new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' }),
    });
    try {
        if (!await fs.pathExists(historyPath)) {
            return { status: 'no_session', message: `未找到群聊会话文件: ${historyPath}`, groupId, topicId, ...now() };
        }
        const stats = await fs.stat(historyPath);
        const history = await fs.readJson(historyPath);
        return {
            status: 'active',
            currentSession: {
                groupId,
                topicId,
                filePath: historyPath,
                lastModified: stats.mtime.toISOString(),
                lastModifiedDisplay: stats.mtime.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' }),
                modifiedTimestamp: stats.mtime.getTime(),
                size: stats.size,
                messageCount: history.length,
            },
            ...now(),
        };
    } catch (error) {
        return { status: 'error', error: error.message, groupId, topicId, ...now() };
    }
}

// 失败时保留原文，不阻断发言。
async function expandWorkspacePlaceholders(text, snapshot) {
    if (!text.includes(WORKSPACE_PLACEHOLDER_HINT)) return text;
    try {
        const { expandPlaceholders } = require('../modules/ipc/workspaceHandlers');
        return typeof expandPlaceholders === 'function' ? await expandPlaceholders(text, snapshot) : text;
    } catch (error) {
        console.warn('[GroupRequest] 工作区占位符展开失败，保留原文:', error?.message || error);
        return text;
    }
}

async function replaceCanvasPlaceholder(text) {
    const canvasHandlers = require('../modules/ipc/canvasHandlers');
    const all = new RegExp(CANVAS_PLACEHOLDER, 'g');
    try {
        const canvas = await canvasHandlers.handleGetLatestCanvasContent();
        if (!canvas || canvas.error) return text.replace(all, '\n[Canvas content could not be loaded]\n');
        return text.replace(all, `
[Canvas Content]
${canvas.content || ''}
[Canvas Path]
${canvas.path || 'No file path'}
[Canvas Errors]
${canvas.errors || 'No errors'}
`);
    } catch (error) {
        console.error('[GroupRequest] Canvas 内容读取失败:', error);
        return text.replace(all, '\n[Error processing canvas content]\n');
    }
}

// 附件的元数据可能在 _fileManagerData 里，也可能在顶层（上下文编辑、拖拽追加后）。
function attachmentFacts(att) {
    const data = att && att._fileManagerData ? att._fileManagerData : {};
    return {
        data,
        type: data.type || att?.type || '',
        frames: data.imageFrames || att?.imageFrames,
        text: data.extractedText || att?.extractedText || '',
        live: data.isLiveReference === true || att?.isLiveReference === true,
    };
}

async function attachmentText(att) {
    const fileManager = require('../modules/fileManager');
    const { data, type, frames, text, live } = attachmentFacts(att);
    const shown = data.internalPath || att?.internalPath || att?.localPath || att?.src || (att?.name || '未知文件');
    if (live) {
        // 实时引用：重读最新内容，失踪或二进制时由 fileManager 给出兜底说明。
        const merged = { ...att, ...data, isLiveReference: true };
        return `\n\n${fileManager.formatLiveReferenceContextBlock({
            filePath: shown,
            name: att?.name || data.name || '未知文件',
            data: merged,
            snapshot: await fileManager.readLiveReferenceSnapshot(merged),
            fallbackText: text,
        })}`;
    }
    if (Array.isArray(frames) && frames.length > 0) {
        return `\n\n[附加文件: ${shown} (扫描版/图像型PDF，已内联 ${frames.length} 页多模态图像)]\n${text || ''}`;
    }
    if (typeof text === 'string' && text.trim() !== '') {
        return `\n\n[附加文件: ${shown}]\n${text}\n[/附加文件结束: ${att?.name || '未知文件'}]`;
    }
    if (type.startsWith('audio/')) return `\n\n[附加音频: ${shown}]`;
    if (type.startsWith('video/')) return `\n\n[附加视频: ${shown}]`;
    if (type.startsWith('image/')) return `\n\n[附加图片: ${shown}]`;
    if (type) return `\n\n[附加文件: ${shown} (无法预览文本内容)]`;
    return '';
}

async function attachmentMedia(att) {
    const fileManager = require('../modules/fileManager');
    const { data, type, frames } = attachmentFacts(att);
    if (Array.isArray(frames) && frames.length > 0) {
        return frames.map(frame => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frame}` } }));
    }
    const source = data.internalPath || att?.internalPath || att?.src || att?.localPath;
    if (!source || !['image/', 'audio/', 'video/'].some(prefix => type.startsWith(prefix))) return [];
    try {
        const result = await fileManager.getFileAsBase64(source);
        // 多帧媒体（如 GIF）只取第一帧，避免上下文过长。
        if (result?.success && result.base64Frames?.length > 0) {
            return [{ type: 'image_url', image_url: { url: `data:${type};base64,${result.base64Frames[0]}` } }];
        }
        console.warn(`[GroupRequest] 媒体 ${att?.name || data.name || '未知文件'} 读取失败: ${result?.error}`);
    } catch (error) {
        console.error(`[GroupRequest] 媒体 ${att?.name || data.name || '未知文件'} 读取出错:`, error);
    }
    return [];
}

function stampTimestamp(vcpMessage, historyMessage) {
    if (!vcpMessage || !historyMessage || !historyMessage.id || typeof historyMessage.timestamp !== 'number') {
        return vcpMessage;
    }
    return {
        ...vcpMessage,
        __vcpchatTimestampMeta: {
            messageId: historyMessage.id,
            role: historyMessage.role,
            timestamp: historyMessage.timestamp,
        },
    };
}

function textForHash(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n');
    }
    return content && typeof content.text === 'string' ? content.text : '';
}

// 时间戳绑定按最终发出的消息位置与正文哈希记录，须在全部改写之后计算。
function buildExtensions(messages, { groupId, topicId, agentId, agentName }, requestId) {
    const bindings = [];
    messages.forEach((message, index) => {
        const meta = message && message.__vcpchatTimestampMeta;
        if (!meta || !meta.messageId || typeof meta.timestamp !== 'number') return;
        bindings.push({
            messageId: meta.messageId,
            role: message.role || meta.role,
            timestamp: meta.timestamp,
            timestampIso: new Date(meta.timestamp).toISOString(),
            source: 'client_history',
            sentMessageHash: `sha256:${crypto.createHash('sha256').update(textForHash(message.content), 'utf8').digest('hex')}`,
            sentMessageIndex: index,
        });
    });
    return {
        schemaVersion: 1,
        requestContext: {
            requestId: requestId.trim(),
            agentId: agentId.trim(),
            ...(typeof agentName === 'string' && agentName.trim() ? { agentName: agentName.trim() } : {}),
            groupId,
            topicId,
            ownerType: 'group',
            ownerId: groupId,
            isGroupMessage: true,
        },
        ...(bindings.length > 0 ? { messageMetadataMode: 'hash_only', messageTimestampBindings: bindings } : {}),
    };
}

function stripThoughtChains(messages) {
    const contextSanitizer = require('../modules/contextSanitizer');
    return messages.map(message => {
        if (typeof message.content === 'string') {
            return { ...message, content: contextSanitizer.stripThoughtChains(message.content) };
        }
        if (!Array.isArray(message.content)) return message;
        return {
            ...message,
            content: message.content.map(part => (part.type === 'text' && typeof part.text === 'string'
                ? { ...part, text: contextSanitizer.stripThoughtChains(part.text) }
                : part)),
        };
    });
}

/**
 * 为一位群成员组装一次发言的请求。
 * @param {object} request
 * @param {string} request.replyId 回复标识，写进请求体的 messageId 与 requestId
 * @param {string} [request.answers] 触发本轮的消息标识；邀请、开场、重做、游戏没有
 * @param {string} [request.invitePrompt] 本次的邀请指令；游戏群必须给出，其他群缺省用群配置
 * @param {object} [overrides] 只换这一次的依赖（游戏按座位改写成员配置）
 * @returns {Promise<{transport: {url: string, interruptUrl: string, apiKey: string}, body: object, name: string, author: object}>}
 */
async function buildGroupSpeakerRequest({ groupId, topicId, agentId, replyId, answers, invitePrompt } = {}, overrides = {}) {
    for (const [label, value] of Object.entries({ groupId, topicId, agentId, replyId })) {
        if (typeof value !== 'string' || !value.trim()) throw new TypeError(`群聊请求缺少 ${label}`);
    }
    const { loadAgent, settingsFile, groupChat = require('./groupchat') } = { ...configured, ...overrides };
    if (typeof loadAgent !== 'function') throw new Error('群聊请求组装尚未初始化：缺少成员配置的读取方法');

    const groupConfig = await groupChat.getAgentGroupConfig(groupId);
    if (!groupConfig || groupConfig.error) throw new Error(`未找到群组配置: ${groupId}`);
    const agentConfig = await loadAgent(agentId);
    if (!agentConfig || agentConfig.error) throw new Error(`未找到成员 ${agentId} 的配置。`);
    const agentName = agentConfig.name || agentId;

    const historyPath = path.join(groupConfig.agentDataPath, 'topics', topicId, 'history.json');
    if (!groupConfig.topics?.some(topic => topic.id === topicId) || !await fs.pathExists(historyPath)) {
        throw new Error('目标群聊话题或历史已不存在');
    }
    // 历史由核心写入，直接读文件，不经主进程的缓存。
    const groupHistory = await fs.readJson(historyPath);

    // 设置文件与 UserData 同在数据根目录下（main.js 的 SETTINGS_FILE、USER_DATA_DIR）。
    const settings = await readGlobalSettings(settingsFile || path.resolve(groupConfig.agentDataPath, '..', '..', 'settings.json'));
    const game = groupConfig.mode === 'game';
    if (game && (typeof invitePrompt !== 'string' || !invitePrompt.trim())) {
        throw new Error('游戏决策只能由对局运行时提供私有邀请。');
    }
    if (!settings.vcpUrl) throw new Error(`Agent ${agentName} (${agentId}) 无法响应：VCP URL 未配置。`);
    const usingUnifiedModel = groupConfig.useUnifiedModel === true;
    const configuredModel = usingUnifiedModel ? groupConfig.unifiedModel : agentConfig.model;
    const model = typeof configuredModel === 'string' ? configuredModel.trim() : '';
    if (!model) {
        throw new Error(`Agent ${agentName} (${agentId}) 无法响应：${usingUnifiedModel
            ? '已启用群组统一模型，但群组统一模型为空。' : '当前成员未配置模型。'}`);
    }

    const tavernEngine = require('../modules/tavernRulesEngine');
    const snapshot = await require('../modules/services/conversationContext').resolve({ type: 'group', id: groupId });
    const rules = Array.isArray(snapshot.rules) ? snapshot.rules : [];

    // 1. 系统提示：成员设定 + 群设定 + 游戏规则 + Tavern 后缀，最后展开工作区占位符。
    let systemPrompt = agentConfig.systemPrompt || `你是${agentName}。`;
    if (groupConfig.groupPrompt) {
        let groupPrompt = groupConfig.groupPrompt;
        if (groupPrompt.includes(GROUP_SESSION_WATCHER_PLACEHOLDER)) {
            groupPrompt = groupPrompt.replace(new RegExp(GROUP_SESSION_WATCHER_PLACEHOLDER, 'g'),
                JSON.stringify(await readSessionWatcher(historyPath, groupId, topicId)));
        }
        systemPrompt += `\n\n[群聊设定]:\n${groupPrompt}`;
    }
    if (game) {
        const { GAME_SYSTEM_PROMPT, DOUDIZHU_SYSTEM_PROMPT } = require('./modes/gamePrompts');
        systemPrompt += `\n\n[游戏模式]:\n${GAME_SYSTEM_PROMPT}`;
        if (groupConfig.modeSettings?.game?.gameTypeId === 'doudizhu') {
            systemPrompt += `\n\n[斗地主规则]:\n${DOUDIZHU_SYSTEM_PROMPT}`;
        }
    }
    if (rules.length > 0) systemPrompt = tavernEngine.applySystemSuffix(systemPrompt, rules, 'group');
    systemPrompt = await expandWorkspacePlaceholders(systemPrompt, snapshot);

    // 2. 历史投影。窗口只限制发给模型的楼层；核心写下的“失败且没有正文”的回复不是谁的发言，跳过。
    const context = selectGroupContextHistory(groupHistory, groupConfig).filter(message => !(
        message?.role === 'assistant' && message.finishReason === 'failed' && !message.assistantSegments
        && typeof message.content === 'string' && message.content.startsWith(FAILED_REPLY_PREFIX)));
    // 触发消息带着名字时沿用它（别处来信的名字是发信成员），否则用全局用户名。
    const answered = answers ? groupHistory.find(message => message?.id === answers) : null;
    const userName = answered?.name || settings.userName;
    const memberNames = new Map();
    const memberName = async id => {
        if (!groupConfig.members.includes(id)) return undefined;
        if (!memberNames.has(id)) memberNames.set(id, Promise.resolve(loadAgent(id)).then(config => (config?.error ? undefined : config?.name)));
        return memberNames.get(id);
    };
    const lastUser = context.findLast(message => message.role === 'user');
    const floors = await Promise.all(context.map(async message => {
        const speaker = message.name || (message.role === 'user' ? userName : (await memberName(message.agentId) || 'AI'));
        const attachments = (message.attachments || []).filter(att => att?.hiddenInContext !== true);
        // 正文一律由历史重拼，同一条消息在每次请求里都相同。
        let text = typeof message.content === 'string' ? message.content : (message.content?.text || '');
        for (const att of attachments) text += await attachmentText(att);
        if (message === lastUser) {
            // 游戏事件不是真人发言，不加用户后缀。
            if (!game && rules.length > 0) text = tavernEngine.applyUserSuffix(text, rules, 'group');
            if (text.includes(CANVAS_PLACEHOLDER)) text = await replaceCanvasPlaceholder(text);
        }
        const parts = [{ type: 'text', text: text.startsWith(`[${speaker}的发言]`) ? text : `[${speaker}的发言]: ${text}` }];
        for (const att of attachments) parts.push(...await attachmentMedia(att));
        return projectGroupFloor(message, parts, speaker, text, stampTimestamp);
    }));

    // 3. 邀请指令：末尾追加一条用户消息。
    const invite = ((typeof invitePrompt === 'string' && invitePrompt.trim() ? invitePrompt : groupConfig.invitePrompt) || DEFAULT_INVITE_PROMPT)
        .replace(/{{VCPChatAgentName}}/g, agentName);
    let messages = [
        ...(systemPrompt.trim() ? [{ role: 'system', content: systemPrompt }] : []),
        ...floors,
        { role: 'user', content: [{ type: 'text', text: invite }], name: userName },
    ];

    // 4. Tavern 按楼层深度插入（跳过 system）→ 去元思考链 → 上下文净化。
    if (rules.some(rule => rule.type === 'context_inject' && rule.enabled !== false)) {
        const injected = tavernEngine.applyContextInject(messages.filter(m => m.role !== 'system'), rules, 'group', {
            makeMessage: (role, text) => ({ role, content: [{ type: 'text', text }] }),
        });
        messages = [...messages.filter(m => m.role === 'system'), ...injected];
    }
    messages = messages.flat();
    if (!settings.enableThoughtChainInjection) {
        try {
            messages = stripThoughtChains(messages);
        } catch (error) {
            console.error('[GroupRequest] 去除元思考链失败:', error);
        }
    }
    if (settings.enableContextSanitizer) {
        const depth = settings.contextSanitizerDepth !== undefined ? settings.contextSanitizerDepth : 2;
        messages = [
            ...messages.filter(m => m.role === 'system'),
            ...require('../modules/contextSanitizer').sanitizeMessages(
                messages.filter(m => m.role !== 'system'), depth, settings.enableThoughtChainInjection),
        ];
    }

    // 5–6. 模型参数与请求体。输出上限一律带上；是否流式随成员配置，核心两种都收。
    const body = {
        messages: messages.map(message => {
            if (!message || typeof message !== 'object') return message;
            const { __vcpchatTimestampMeta, ...clean } = message;
            return clean;
        }),
        model,
        temperature: parseFloat(agentConfig.temperature),
        stream: agentConfig.streamOutput === true || String(agentConfig.streamOutput) === 'true',
        max_tokens: agentConfig.maxOutputTokens ? parseInt(agentConfig.maxOutputTokens) : undefined,
        messageId: replyId,
        requestId: replyId,
        vcpchatExtensions: buildExtensions(messages, { groupId, topicId, agentId, agentName }, replyId),
    };
    // 游戏请求不挂托管原生函数调用。
    const { HOSTED_NATIVE_FC_RULE, applyHostedNativeFc } = require('../modules/chat/hostedNativeFc');
    const fc = game ? null : rules.find(rule => rule.runtimeSwitch === true && rule.id === HOSTED_NATIVE_FC_RULE.id && rule.enabled === true);
    if (fc) applyHostedNativeFc(body, fc.functionDescription);

    return {
        // 7. 地址
        transport: {
            url: resolveGroupChatUrl(settings.vcpUrl, settings.enableVcpToolInjection),
            interruptUrl: vcpServerEndpoint(settings.vcpUrl, 'interrupt'),
            apiKey: settings.vcpApiKey || '',
        },
        body,
        name: agentName,
        author: {
            agentId,
            avatarUrl: agentConfig.avatarUrl ?? null,
            avatarColor: agentConfig.avatarCalculatedColor ?? null,
            model,
            modelSource: usingUnifiedModel ? 'group_unified' : 'agent',
        },
    };
}

module.exports = { buildGroupSpeakerRequest, configureGroupRequest };
