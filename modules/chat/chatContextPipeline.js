import '../tavernRulesEngine.js';
import { stripHiddenToolResults } from '../renderer/toolResultRegions.js';
import { effectiveContextHistory, isContextCheckpoint } from './contextCompactionState.js';
import { expandHostedHistoryMessage } from './hostedToolHistory.js';

function requireDependency(value, name) {
    if (!value) throw new Error(`SingleChatRequestOrchestrator requires ${name}`);
    return value;
}

function normalizeText(value) {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

function normalizeContentParts(content) {
    if (Array.isArray(content)) {
        return content.map(part => ({ ...part }));
    }
    if (content && typeof content === 'object' && typeof content.text === 'string') {
        return [{ type: 'text', text: content.text }];
    }
    return [{ type: 'text', text: normalizeText(content) }];
}

function updateFirstTextPart(content, transform) {
    const parts = normalizeContentParts(content);
    const textIndex = parts.findIndex(part => part?.type === 'text');
    if (textIndex >= 0) {
        parts[textIndex] = {
            ...parts[textIndex],
            text: transform(normalizeText(parts[textIndex].text)),
        };
    } else {
        parts.unshift({ type: 'text', text: transform('') });
    }
    return parts;
}

function attachTimestampMetadata(vcpMessage, historyMessage) {
    if (
        !historyMessage?.id
        || typeof historyMessage.timestamp !== 'number'
        || !Number.isFinite(historyMessage.timestamp)
    ) {
        return vcpMessage;
    }

    const isPluginIntent = historyMessage.role === 'assistant'
        && historyMessage._metadata?.isPluginIntent === true;
    const rawSpeakerName = historyMessage._metadata?.speaker_name;
    const speakerName = typeof rawSpeakerName === 'string' && rawSpeakerName.trim()
        ? rawSpeakerName
        : null;

    return {
        ...vcpMessage,
        __vcpchatTimestampMeta: {
            messageId: historyMessage.id,
            role: historyMessage.role,
            timestamp: historyMessage.timestamp,
            // 条件展开，保持普通消息 __vcpchatTimestampMeta 仅含 3 个基础键。
            ...(isPluginIntent ? { isPluginIntent: true, ...(speakerName ? { speakerName } : {}) } : {}),
        },
    };
}

function getAttachmentData(attachment) {
    return {
        ...(attachment || {}),
        ...((attachment && attachment._fileManagerData) || {}),
    };
}

function getAttachmentPath(attachment, data) {
    // Every stored attachment receives a complete file:// internalPath from
    // fileManager. Preserve that URL regardless of attachment type so Agent
    // tools can locate images, documents, presentations, media and unknown
    // files alike. `src` is the UI-facing alias of the same capability.
    return attachment?.src
        || attachment?.internalPath
        || data?.internalPath
        || attachment?.name
        || data?.name
        || '未知文件';
}

function getAttachmentType(attachment, data) {
    return attachment?.type || data?.type || 'application/octet-stream';
}

function isLiveReferenceAttachment(attachment, data) {
    return attachment?.isLiveReference === true || data?.isLiveReference === true;
}

// 实时引用标签：工作区文件附带工作区别名与相对路径，外部文件注明源文件实时引用。
function describeLiveReference(data) {
    const ref = data?.workspaceRef;
    if (data?.liveSource === 'workspace' || ref) {
        const location = ref?.alias && ref?.relPath ? ` ${ref.alias}: ${ref.relPath}` : '';
        return `工作区${location}，实时文件，可直接修改`;
    }
    if (data?.liveSource === 'external') {
        return '外部源文件实时引用，可直接修改';
    }
    return '笔记区实时文件，可直接修改';
}

function describeLiveReferenceOrigin(data) {
    const ref = data?.workspaceRef;
    if (data?.liveSource === 'workspace' || ref) {
        const location = ref?.alias && ref?.relPath ? ` ${ref.alias}: ${ref.relPath}` : '';
        return `工作区${location}`;
    }
    if (data?.liveSource === 'external') {
        return '外部源文件引用';
    }
    return '笔记区实时文件';
}

// 实时引用状态快照刷新：优先走主进程 readLiveReference（含工作区搬家重定位与存在性判定），向后兼容单测 getTextContent 桩。
async function refreshLiveReferenceSnapshot(electronAPI, attachment, data) {
    if (!isLiveReferenceAttachment(attachment, data)) return null;
    if (data?.binarySkipped === true) {
        return { status: 'binary_skipped', text: null };
    }
    if (data?.oversizePathOnly === true) {
        return { status: 'oversize_path_only', text: null };
    }
    if (electronAPI && typeof electronAPI.readLiveReference === 'function') {
        try {
            const snap = await electronAPI.readLiveReference({ ...attachment, ...data, isLiveReference: true });
            if (snap && typeof snap.status === 'string') {
                return snap;
            }
        } catch (error) {
            console.warn('[SingleChatRequestOrchestrator] readLiveReference 调用异常，回退快照:', error);
            return { status: 'missing', text: null };
        }
    }
    if (!electronAPI || typeof electronAPI.getTextContent !== 'function') return null;
    const source = data?.sourcePath || data?.internalPath || attachment?.internalPath || attachment?.src;
    if (!source) return { status: 'missing', text: null };
    try {
        const result = await electronAPI.getTextContent(source, getAttachmentType(attachment, data));
        if (result && typeof result.text === 'string') {
            return { status: 'live', text: result.text };
        }
        return { status: 'missing', text: null };
    } catch (error) {
        console.warn(
            `[SingleChatRequestOrchestrator] 刷新实时引用 ${attachment?.name || source} 失败，使用快照内容:`,
            error
        );
        return { status: 'missing', text: null };
    }
}

async function refreshLiveReferenceText(electronAPI, attachment, data) {
    const snap = await refreshLiveReferenceSnapshot(electronAPI, attachment, data);
    return snap?.status === 'live' && typeof snap.text === 'string' ? snap.text : null;
}

function appendAttachmentContext(text, attachment, data, liveSnapshotOrText = null) {
    const path = getAttachmentPath(attachment, data);
    const name = attachment?.name || data?.name || '未知文件';
    const type = getAttachmentType(attachment, data);
    const imageFrames = data?.imageFrames || attachment?.imageFrames;
    const liveSnapshot = (liveSnapshotOrText && typeof liveSnapshotOrText === 'object')
        ? liveSnapshotOrText
        : (typeof liveSnapshotOrText === 'string' ? { status: 'live', text: liveSnapshotOrText } : null);
    const fallbackSnapshot = data?.extractedText || attachment?.extractedText || '';
    const extractedText = typeof liveSnapshot?.text === 'string'
        ? liveSnapshot.text
        : fallbackSnapshot;

    if (isLiveReferenceAttachment(attachment, data)) {
        const status = liveSnapshot?.status || (data?.binarySkipped ? 'binary_skipped' : (data?.oversizePathOnly ? 'oversize_path_only' : 'live'));
        const origin = describeLiveReferenceOrigin(data);
        if (status === 'binary_skipped' || data?.binarySkipped === true) {
            return `${text}\n\n[附加文件: ${path} (${origin} · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]`;
        }
        if (status === 'oversize_path_only' || data?.oversizePathOnly === true) {
            return `${text}\n\n[附加文件: ${path} (${origin} · 超大文件未内联全文，可按需通过工具分片读取该路径)]`;
        }
        if (status === 'missing') {
            if (fallbackSnapshot) {
                return `${text}\n\n[附加文件: ${path} (${origin} · 源文件当前未在原路径找到，以下为附加时的历史快照)]\n${fallbackSnapshot}\n[/附加文件结束: ${name}]`;
            }
            return `${text}\n\n[附加文件: ${path} (${origin} · 源文件当前未在原路径找到，无可用文本快照)]`;
        }
        return `${text}\n\n[附加文件: ${path} (${describeLiveReference(data)})]\n${extractedText || ''}\n[/附加文件结束: ${name}]`;
    }

    if (Array.isArray(imageFrames) && imageFrames.length > 0) {
        const totalPages = data?.pdfMeta?.totalPages;
        const pageHint = totalPages
            ? `(扫描版/图像型PDF，已内联 ${imageFrames.length} 页高清多模态图像/共 ${totalPages} 页)`
            : `(扫描版/图像型PDF，已提供 ${imageFrames.length} 页多模态图像)`;
        const summary = extractedText ? `\n${extractedText}` : '';
        return `${text}\n\n[附加文件: ${path} ${pageHint}]${summary}`;
    }
    if (extractedText) {
        return `${text}\n\n[附加文件: ${path}]\n${extractedText}\n[/附加文件结束: ${name}]`;
    }
    if (type.startsWith('image/')) {
        return `${text}\n\n[附加图片: ${path}]`;
    }
    return `${text}\n\n[附加文件: ${path}]`;
}

async function readAttachmentFrames(electronAPI, attachment, data, attachmentReads) {
    const embeddedFrames = data?.imageFrames || attachment?.imageFrames;
    if (Array.isArray(embeddedFrames) && embeddedFrames.length > 0) {
        return {
            type: 'image/jpeg',
            frames: embeddedFrames,
        };
    }

    const type = getAttachmentType(attachment, data);
    const supportsInlinePayload = type.startsWith('image/')
        || type.startsWith('audio/')
        || type.startsWith('video/');
    if (!supportsInlinePayload || typeof electronAPI.getFileAsBase64 !== 'function') {
        return null;
    }

    const source = attachment?.src || attachment?.internalPath || data?.internalPath;
    if (!source) return null;

    // Only content-addressed files from the managed attachment store qualify.
    const { hash, internalFileName, internalPath } = data;
    const cacheable = attachmentReads && !isLiveReferenceAttachment(attachment, data)
        && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
        && source === internalPath && typeof source === 'string' && source.startsWith('file://')
        && typeof internalFileName === 'string'
        && source.replaceAll('\\', '/').endsWith(`/attachments/${internalFileName}`)
        && (internalFileName === hash || internalFileName.startsWith(`${hash}.`));
    try {
        const result = (cacheable ? attachmentReads.get(source) : undefined)
            ?? await electronAPI.getFileAsBase64(source);
        if (!result?.success || !Array.isArray(result.base64Frames)) {
            console.warn(
                `[SingleChatRequestOrchestrator] 跳过无法读取的附件 ${attachment?.name || source}:`,
                result?.error || '无法读取附件内容'
            );
            return null;
        }
        if (cacheable) attachmentReads.set(source, result);
        return {
            type: type.startsWith('image/') ? 'image/jpeg' : type,
            frames: result.base64Frames,
        };
    } catch (error) {
        console.warn(
            `[SingleChatRequestOrchestrator] 读取附件 ${attachment?.name || source} 时发生异常，已跳过:`,
            error
        );
        return null;
    }
}

// The draft optimizer gets readable content, not the paths or tool hints used by chat Agents.
export async function buildDraftAttachmentParts(attachments, electronAPI, signal) {
    const parts = [];
    for (const attachment of attachments) {
        signal.throwIfAborted();
        if (attachment?.hiddenInContext === true) continue;
        const data = getAttachmentData(attachment);
        const type = getAttachmentType(attachment, data);
        if (/^(audio|video)\//.test(type)) continue;
        const text = (await refreshLiveReferenceText(electronAPI, attachment, data)) ?? data.extractedText;
        signal.throwIfAborted();
        const payload = await readAttachmentFrames(electronAPI, attachment, data);
        signal.throwIfAborted();
        const frames = payload?.type.startsWith('image/') ? payload.frames : [];
        const name = data.name || attachment.originalName || attachment.file?.name || '未知文件';
        parts.push({ type: 'text', text: JSON.stringify({
            attachment: name,
            ...(typeof text === 'string' && text ? { text } : {}),
            ...(frames.length ? { images: frames.length } : {}),
            ...(!text && !frames.length ? { status: '无可读取内容' } : {}),
        }) });
        for (const frame of frames) {
            parts.push({ type: 'image_url', image_url: { url: `data:${payload.type};base64,${frame}` } });
        }
    }
    return parts;
}

async function buildDefaultMessageContent({ message, electronAPI, includeAttachmentFrames = true, attachmentReads }) {
    const originalParts = normalizeContentParts(message?.content);
    let text = stripHiddenToolResults(originalParts.filter(part => part?.type === 'text').map(part => normalizeText(part.text)).join('\n'));
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    const mediaParts = originalParts.filter(part => part?.type !== 'text');

    const allAttachmentsHidden = attachments.length > 0 && attachments.every(att => att?.hiddenInContext === true);
    for (const attachment of attachments) {
        if (attachment?.hiddenInContext === true) continue;
        const data = getAttachmentData(attachment);
        const liveSnap = await refreshLiveReferenceSnapshot(electronAPI, attachment, data);
        text = appendAttachmentContext(text, attachment, data, liveSnap);
        if (!includeAttachmentFrames) continue;
        const framePayload = await readAttachmentFrames(electronAPI, attachment, data, attachmentReads);
        if (!framePayload) continue;

        for (const frame of framePayload.frames) {
            mediaParts.push({
                type: 'image_url',
                image_url: {
                    url: `data:${framePayload.type};base64,${frame}`,
                },
            });
        }
    }

    const parts = [];
    if (text.trim()) parts.push({ type: 'text', text });
    parts.push(...mediaParts);
    if (parts.length === 0 && message?.role === 'user') {
        parts.push({
            type: 'text',
            text: attachments.length === 0
                ? '(空消息)'
                : (allAttachmentsHidden
                    ? '(用户消息中的附件已从上下文隐藏)'
                    : '(用户发送了附件，但无文本或可内联内容)'),
        });
    }
    return parts;
}

function buildModelConfig(agentConfig = {}, overrides = {}) {
    const streamSetting = agentConfig.streamOutput;
    const stream = streamSetting === undefined
        ? true
        : streamSetting === true || streamSetting === 'true';

    return {
        model: agentConfig.model || 'gemini-pro',
        ...(agentConfig.temperature !== undefined
            && agentConfig.temperature !== null
            && agentConfig.temperature !== ''
            ? { temperature: Number.parseFloat(agentConfig.temperature) }
            : {}),
        ...(agentConfig.maxOutputTokens
            ? { max_tokens: Number.parseInt(agentConfig.maxOutputTokens, 10) }
            : {}),
        ...(agentConfig.contextTokenLimit !== undefined
            && agentConfig.contextTokenLimit !== null
            && agentConfig.contextTokenLimit !== ''
            ? { contextTokenLimit: Number.parseInt(agentConfig.contextTokenLimit, 10) }
            : {}),
        ...(agentConfig.top_p !== undefined
            && agentConfig.top_p !== null
            && agentConfig.top_p !== ''
            ? { top_p: Number.parseFloat(agentConfig.top_p) }
            : {}),
        ...(agentConfig.top_k !== undefined
            && agentConfig.top_k !== null
            && agentConfig.top_k !== ''
            ? { top_k: Number.parseInt(agentConfig.top_k, 10) }
            : {}),
        stream,
        ...overrides,
    };
}

async function loadTavernRules(electronAPI) {
    if (typeof electronAPI.tavernGetRules !== 'function') return [];
    try {
        const result = await electronAPI.tavernGetRules();
        if (!result?.success || !Array.isArray(result.store?.rules)) {
            if (result?.error) {
                console.warn('[SingleChatRequestOrchestrator] Failed to load Tavern rules:', result.error);
            }
            return [];
        }
        return result.store.rules;
    } catch (error) {
        console.warn(
            '[SingleChatRequestOrchestrator] Tavern rules unavailable; continuing without injection:',
            error
        );
        return [];
    }
}

function resolveTavernEngine(explicitEngine) {
    return explicitEngine || globalThis.TavernRulesEngine || null;
}

function applySystemRules(systemPrompt, rules, engine) {
    if (!engine || rules.length === 0) return systemPrompt;
    return engine.applySystemSuffix(systemPrompt, rules, 'agent');
}

function applyUserRules(content, rules, engine) {
    if (!engine || rules.length === 0) return normalizeContentParts(content);
    return updateFirstTextPart(content, text => engine.applyUserSuffix(text, rules, 'agent'));
}

function applyContextRules(messages, rules, engine) {
    if (!engine || rules.length === 0) return messages;
    const systemMessages = messages.filter(message => message.role === 'system');
    const conversationMessages = messages.filter(message => message.role !== 'system');
    const injected = engine.applyContextInject(conversationMessages, rules, 'agent', {
        makeMessage: (role, text) => ({
            role,
            content: [{ type: 'text', text }],
            __tavernInjected: true,
        }),
    });
    return [...systemMessages, ...injected];
}

// {{VCPChatWorkSpace}} / {{VCPChatWorkSpace:文件夹名}}：由主进程按工作区索引展开为目录树。
// 无占位符时不发 IPC；展开失败保留原文，不阻断发送。
const WORKSPACE_PLACEHOLDER_HINT = '{{VCPChatWorkSpace';

async function expandWorkspacePlaceholdersInPrompt(electronAPI, text, snapshot = null) {
    if (typeof text !== 'string' || !text.includes(WORKSPACE_PLACEHOLDER_HINT)) return text;
    if (typeof electronAPI?.expandWorkspacePlaceholders !== 'function') return text;
    try {
        const result = await electronAPI.expandWorkspacePlaceholders(text, snapshot);
        if (result?.success && typeof result.text === 'string') return result.text;
        console.warn('[SingleChatRequestOrchestrator] 工作区占位符展开失败，保留原文:', result?.error);
    } catch (error) {
        console.warn('[SingleChatRequestOrchestrator] 工作区占位符展开异常，保留原文:', error);
    }
    return text;
}

export function normalizeAgentContextWindowSize(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const size = Number(value);
    return Number.isInteger(size) && size >= 1 && size <= 10000 ? size : null;
}

export function selectAgentContextHistory(history, agentConfig) {
    const size = normalizeAgentContextWindowSize(agentConfig.contextMessageWindowSize);
    if (size === null || history.length <= size) return history;
    let start = history.length - size;
    // A tool-result suffix cannot be sent without the assistant call that precedes it.
    while (start < history.length && (history[start].role === 'tool' || history[start].tool_call_id)) start++;
    return history.slice(start);
}

// The entry point is intentionally mode-independent: intent chooses history, not prompt bytes.
async function assembleRequestMessages({
    electronAPI, tavernEngine = null, agentConfig = {}, history,
    context = {}, currentUserMessageId, currentUserMessage = null,
    temporaryPrompt, conversationSnapshot,
    systemPromptAppend, systemPromptPrefix,
    transformMessageText = null, buildMessageContent = null,
    postProcessMessageContent = null, tavernRules = null,
} = {}) {
    requireDependency(electronAPI, 'electronAPI');
    if (!Array.isArray(history)) throw new TypeError('Single chat history must be an array');
    if (!context.agentId) throw new Error('Context assembly requires agentId');
    const retainedHistory = selectAgentContextHistory(effectiveContextHistory(history), agentConfig);
    const hasTemporaryPrompt = Boolean(temporaryPrompt?.trim());
    if (hasTemporaryPrompt) currentUserMessage = { role: 'user', content: temporaryPrompt };
    const outboundHistory = retainedHistory.flatMap(message => expandHostedHistoryMessage(message));
    const effectiveHistory = hasTemporaryPrompt ? [...outboundHistory, currentUserMessage] : outboundHistory;
        let snapshot = conversationSnapshot;
        if (snapshot === undefined && typeof electronAPI.resolveConversationContext === 'function') {
            snapshot = await electronAPI.resolveConversationContext({ type: 'agent', id: context.agentId });
            if (!snapshot?.success) throw new Error(snapshot?.error || '无法解析会话配置');
        }
        if (snapshot !== undefined && snapshot !== null && !snapshot.success) {
            throw new Error(snapshot.error || '无法解析会话配置');
        }
        const engine = resolveTavernEngine(tavernEngine);
        const rules = Array.isArray(tavernRules)
            ? tavernRules
            : snapshot ? (Array.isArray(snapshot.rules) ? snapshot.rules : []) : await loadTavernRules(electronAPI);
        const contentBuilder = buildMessageContent || buildDefaultMessageContent;
        const attachmentReads = contentBuilder === buildDefaultMessageContent ? new Map() : undefined;
        const messages = [];

        for (let index = 0; index < effectiveHistory.length; index += 1) {
            const historyMessage = effectiveHistory[index];
            let content = isContextCheckpoint(historyMessage)
                ? [{ type: 'text', text: normalizeText(historyMessage.content) }]
                : await contentBuilder({
                message: historyMessage,
                index,
                history: effectiveHistory,
                electronAPI,
                ...(attachmentReads ? { attachmentReads } : {}),
            });
            content = normalizeContentParts(content);

            if (!isContextCheckpoint(historyMessage) && typeof transformMessageText === 'function') {
                content = updateFirstTextPart(content, text => transformMessageText({
                    text,
                    message: historyMessage,
                    index,
                    history: effectiveHistory,
                }));
            }
            if (!isContextCheckpoint(historyMessage) && historyMessage.role === 'user' && (historyMessage === currentUserMessage || (currentUserMessageId != null && historyMessage.id === currentUserMessageId))) {
                content = applyUserRules(content, rules, engine);
            }
            if (!isContextCheckpoint(historyMessage) && typeof postProcessMessageContent === 'function') {
                content = normalizeContentParts(await postProcessMessageContent({
                    content,
                    message: historyMessage,
                    index,
                    history: effectiveHistory,
                    electronAPI,
                }));
            }

            messages.push(attachTimestampMetadata({
                role: historyMessage.role,
                content: historyMessage.role === 'assistant' && historyMessage.tool_calls?.length
                    && content.every(part => part.type === 'text' && !part.text?.trim()) ? null : content,
                ...(isContextCheckpoint(historyMessage) ? { __vcpContextCheckpoint: true } : {}),
                ...(historyMessage.name ? { name: historyMessage.name } : {}),
                ...(historyMessage.tool_calls ? { tool_calls: historyMessage.tool_calls } : {}),
                ...(historyMessage.tool_call_id ? { tool_call_id: historyMessage.tool_call_id } : {}),
            }, historyMessage));
        }

        const agentName = agentConfig.name || context.agentName || context.agentId;
        const baseSystemPrompt = normalizeText(agentConfig.systemPrompt)
            .replace(/\{\{AgentName\}\}/g, agentName);
        const explicitPrefix = systemPromptPrefix === undefined ? '' : systemPromptPrefix;
        const conversationMeta = systemPromptPrefix === undefined
            ? buildConversationSystemPrefix(agentConfig, context.topicId) : '';
        const append = systemPromptAppend === undefined
            ? await resolveRequestEmotionPrompt(electronAPI, context.agentId, agentConfig) : systemPromptAppend;
        // 将静态 baseSystemPrompt 置于第 0 字节，每话题变化的路径与创建时间放至其后，保护跨话题上游 KV 前缀缓存。
        const systemParts = [
            normalizeText(explicitPrefix).trim(),
            baseSystemPrompt.trim(),
            normalizeText(conversationMeta).trim(),
            normalizeText(append).trim(),
        ].filter(Boolean);
        // 先追加 Tavern system_suffix，再展开工作区占位符，使预设规则中的占位符同样生效。
        const systemPrompt = await expandWorkspacePlaceholdersInPrompt(
            electronAPI,
            applySystemRules(systemParts.join('\n\n'), rules, engine),
            snapshot
        );
        if (systemPrompt.trim()) {
            messages.unshift({ role: 'system', content: systemPrompt });
        }

        const messagesForVCP = applyContextRules(messages, rules, engine);
        const fcRule = snapshot?.rules?.find?.(rule => rule?.runtimeSwitch === true &&
            rule.id === 'builtin_hosted_native_fc' && rule.source === 'official' && rule.enabled === true);
        const hostedNativeFc = fcRule ? (fcRule.functionDescription || true) : false;
        return { messagesForVCP, conversationSnapshot: snapshot, retainedHistory, hostedNativeFc };
}

function joinAgentTopicHistoryPath(agentDataPath, topicId) {
    const base = String(agentDataPath || '').replace(/[\\/]+$/, '');
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    return `${base}${sep}topics${sep}${topicId}${sep}history.json`;
}

function buildConversationSystemPrefix(agentConfig, topicId) {
    if (!agentConfig.systemPrompt) return '';
    const lines = [];
    if (agentConfig.agentDataPath && topicId) {
        lines.push(`当前聊天记录文件路径: ${joinAgentTopicHistoryPath(agentConfig.agentDataPath, topicId)}`);
    }
    const topic = agentConfig.topics?.find(item => item.id === topicId);
    if (topic?.createdAt) {
        const date = new Date(topic.createdAt);
        if (Number.isFinite(date.getTime())) {
            const pad = value => String(value).padStart(2, '0');
            lines.push(`当前话题创建于: ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`);
        }
    }
    return lines.join('\n');
}

async function resolveRequestEmotionPrompt(api, agentId, agentConfig) {
    if (typeof api.getAgentPortraits !== 'function') return '';
    try {
        const features = await import('../ui-system/side-pane/portrait-features.js');
        if (!features.PORTRAIT_EXPRESSIONS_ENABLED) return '';
        const { resolveEmotionTagPrompt } = await import('../emotion/emotionPrompt.js');
        return await resolveEmotionTagPrompt(api, agentId, agentConfig);
    } catch (error) {
        console.warn('[ChatContextPipeline] Failed to prepare emotion prompt:', error);
        return '';
    }
}

export {
    attachTimestampMetadata,
    expandWorkspacePlaceholdersInPrompt,
    describeLiveReference,
    buildDefaultMessageContent,
    buildModelConfig,
    assembleRequestMessages,
    buildConversationSystemPrefix,
    joinAgentTopicHistoryPath,
    normalizeContentParts,
    updateFirstTextPart,
};