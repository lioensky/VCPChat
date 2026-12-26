'use strict';

// 聊天核心组装请求体时按需向主进程取的材料：附件帧、文档附件的正文、实时引用、工作区占位符、Canvas、HTML → Markdown。
// 都是大的、易变的，或只有 JS 能算的；核心在事件流上发 materials 请求，这里用主进程现成的代码算出来，
// 以 POST /v1/chat/materials 答复。不经过任何窗口。约定见 docs/VChat-Core-Context.md §4。
// 同一条回复可能先后问几次（先要工作区，再要附件帧）：每次问有自己的凭据 ask，答复原样带回，去重也按它，不按回复标识。

const ANSWERED_LIMIT = 256;

/** 主进程里今天给窗口用的那几份实现。用到时才加载，测试可以换掉其中任意一项。 */
function mainSources() {
    return {
        frames: source => require('./attachmentFrames').readFileAsBase64Frames(source),
        text: (source, type, name) => require('../fileManager').getTextContent(source, type, name),
        liveReference: attachment => require('../fileManager').readLiveReferenceSnapshot(attachment),
        conversation: owner => require('./conversationContext').resolve(owner),
        workspace: (text, snapshot) => require('../ipc/workspaceHandlers').expandPlaceholders(text, snapshot),
        canvas: () => require('../ipc/canvasHandlers').handleGetLatestCanvasContent(),
        sanitize: (text, keepThoughtChains) => require('../contextSanitizer').sanitizeContent(text, keepThoughtChains),
    };
}

/**
 * 一项需求的答复。单项取不到时的结果与今天窗口一侧的处理相同（跳过附件、保留原文等），不让整次请求失败；
 * 只有会话配置读不出来才抛错，那是今天组装也会失败的情形。
 */
async function gather(need, { sources, conversation, logger }) {
    switch (need?.kind) {
    case 'attachmentFrames': {
        const result = await Promise.resolve().then(() => sources.frames(need.source)).catch(error => ({ success: false, error: error?.message }));
        const readable = result?.success && Array.isArray(result.base64Frames);
        if (!readable) logger.warn('[ChatCore] 跳过无法读取的附件', need.source, result?.error || '');
        return { frames: readable ? result.base64Frames : null };
    }
    case 'attachmentText': {
        // 文档附件的正文（文本、PDF、docx），与附加文件时 storeFile 取的是同一份；扫描版 PDF 另有页面图像。
        const result = await Promise.resolve().then(() => sources.text(need.source, need.type, need.name)).catch(error => ({ pdfMeta: { error: error?.message } }));
        const text = typeof result?.text === 'string' && result.text ? result.text : null;
        const imageFrames = Array.isArray(result?.imageFrames) && result.imageFrames.length > 0 ? result.imageFrames : null;
        const answer = { text, imageFrames, pdfMeta: result?.pdfMeta || null };
        if (!text && !imageFrames) {
            answer.error = result?.pdfMeta?.error || '未能取出正文，文件可能已不在原处、没有文字或格式不受支持';
            logger.warn('[ChatCore] 附件正文没有取到', need.source, answer.error);
        }
        return answer;
    }
    case 'liveReference':
        try {
            return { snapshot: await sources.liveReference(need.attachment) };
        } catch (error) {
            return { snapshot: { status: 'missing', text: null, resolvedPath: null, error: error?.message } };
        }
    case 'workspace': {
        // 会话指定的工作区与提示设置：与窗口一侧一样先解析会话配置。
        const snapshot = await conversation();
        try {
            const expanded = await sources.workspace(need.text, snapshot);
            if (typeof expanded === 'string') return { expanded };
        } catch (error) {
            logger.warn('[ChatCore] 工作区占位符展开失败，保留原文', error?.message || error);
        }
        return { expanded: need.text };
    }
    case 'canvas':
        try {
            return { canvas: await sources.canvas() };
        } catch (error) {
            return { canvas: { error: error?.message || String(error) } };
        }
    case 'sanitize':
        return { markdown: sources.sanitize(need.text, need.keepThoughtChains === true) };
    default:
        throw new Error(`不认识的材料：${need?.kind}`);
    }
}

/** 一次 materials 请求的全部答复，顺序与 needs 相同。 */
async function gatherAll(request, { sources = mainSources(), logger = console } = {}) {
    let resolved = null;
    // 群话题的工作区与规则按群来取。
    const type = request.topic?.ownerType === 'group' ? 'group' : 'agent';
    const conversation = () => (resolved ??= Promise.resolve(sources.conversation({ type, id: request.topic?.ownerId })));
    const materials = [];
    // 逐项来：图片重编码很占内存，不并行。
    for (const need of Array.isArray(request.needs) ? request.needs : []) {
        materials.push(await gather(need, { sources, conversation, logger }));
    }
    return materials;
}

/**
 * @param {object} options
 * @param {() => Promise<{ chatMaterials(answer: object): Promise<unknown> }>} options.client 核心的客户端
 * @param {ReturnType<typeof mainSources>} [options.sources]
 */
function createChatCoreMaterials({ client, sources = mainSources(), logger = console }) {
    const working = new Set(); // 正在取材的那一次问：重连后核心会再给一遍，不重复算
    const answered = new Set(); // 已经交付的：重连后补给的旧帧不必再算，核心也不会再收
    let warned = false;

    async function answer(request) {
        const ask = request?.ask;
        if (!request?.id || !ask || working.has(ask) || answered.has(ask)) return;
        working.add(ask);
        const reply = { topic: request.topic, id: request.id, ask };
        try {
            reply.materials = await gatherAll(request, { sources, logger });
        } catch (error) {
            reply.error = error?.message || String(error);
        }
        try {
            await (await client()).chatMaterials(reply);
            answered.add(ask);
            if (answered.size > ANSWERED_LIMIT) answered.delete(answered.values().next().value);
        } catch (error) {
            // 不重试：核心等不到答复会按超时处理，重连后还在等的会再问。
            if (error?.status === 404) {
                if (!warned) logger.warn('[ChatCore] 核心还没有 /v1/chat/materials，材料无法交付');
                warned = true;
            } else {
                logger.warn('[ChatCore] materials answer failed', error?.message || error);
            }
        } finally {
            working.delete(ask);
        }
    }

    return {
        /** 主进程事件流的一帧。 */
        accept(frame) {
            for (const request of frame.materials || []) void answer(request);
        },
        answer,
    };
}

module.exports = { createChatCoreMaterials, gatherAll, mainSources };
