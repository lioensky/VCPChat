import { createLiveCalls } from './liveFcCards.js';
import { frameBudget, createPreviewQueue } from './streamBudget.js';
import { claimStreamFrame, createStreamViewport } from './streamFrameScheduler.js';
import { createHostedToolCallCard, renderHostedAssistantSegments } from './hostedToolCallRendering.js';
import { appendAssistantSegmentText } from '../chat/hostedToolHistory.js';
import { collectToolBatchRanges } from './toolBatchRegions.js';
import { createStreamIslandGate } from './streamIslandGate.js';
import { findExplicitStablePrefix, createStableBoundaryState } from './streamStableBoundary.js';
// modules/renderer/streamManager.js
import { formatMessageTimestamp } from './domBuilder.js';
import { prepareChatMediaHtml, cleanupChatMedia } from './mediaLifecycle.js';
import { createContentPipeline, PIPELINE_MODES } from './contentPipeline.js';
import { createContentRuntime } from '../chat/contentRuntime.js';
import { createDesktopPushConsumer } from './desktopPushConsumer.js';
import { createStreamProjectionRuntime } from './streamProjectionRuntime.js';
import {
    collectToolResultRanges,
    collectCodeDomainsOutsideToolResults,
    findToolResultEnd,
    findToolResultRangeAt,
    indexOfOutsideToolResults,
} from './toolResultRegions.js';

/**
 * Creates one DOM stream projection owner for one renderer Surface.
 * viewportScheduling: false 恢复每帧渲染全部流、离屏照常绘制的旧行为。
 */
export function createStreamProjection({ onFrameActivityChanged, viewportScheduling = true } = {}) {
const runtime = createStreamProjectionRuntime();
const {
    messageRuntimeKeys, streamingChunkQueues, streamingTimers, accumulatedStreamText,
    streamSegmentStates, activeStreamingMessages, elementContentLengthCache,
} = runtime;
// Renderer-local active stream facts. This is not durable history.
const streamMessageModels = new Map();
const STREAM_CODE_LINE_SWEEP_DURATION_MS = 2400;
const STREAM_CODE_MAX_ACTIVE_SWEEPS = 3;
// 高级匀速流式的突发块阈值：模型逐 token 输出的网络 chunk 通常只有几十字符，
// 超过该长度的单块基本是后端一次性注入的内容（持久化上下文返回的 VCPToolResult 等），
// 强行切片匀速播放只会让半截工具结果以原文形式慢慢“流”出来。
const SMOOTH_STREAM_BURST_CHUNK_CHARS = 1024;

const TOOL_REQUEST_START = '<<<[TOOL_REQUEST]>>>';
const TOOL_REQUEST_END = '<<<[END_TOOL_REQUEST]>>>';
const TOOL_RESULT_START = '[[VCP调用结果信息汇总:';
const TOOL_RESULT_END = 'VCP调用结果结束]]';
const TOOL_CALL_SUMMARY_START = '[本轮工具调用摘要:]';
const TOOL_CALL_SUMMARY_END = '[本轮工具调用摘要结束]';
const ROLE_DIVIDER_REGEX = /<<<\[(END_)?ROLE_DIVIDE_(SYSTEM|ASSISTANT|USER)\]>>>/g;
const DESKTOP_PUSH_START = '<<<[DESKTOP_PUSH]>>>';
const DESKTOP_PUSH_END = '<<<[DESKTOP_PUSH_END]>>>';
const THOUGHT_CHAIN_START = '[--- VCP元思考链';
const THOUGHT_CHAIN_END = '[--- 元思考链结束 ---]';
const THOUGHT_CHAIN_START_LINE_REGEX = /^[ \t]*\[--- VCP元思考链(?::\s*"[^"]*")?\s*---\][ \t]*(?:\r?\n|$)/gm;
const THOUGHT_CHAIN_END_LINE_REGEX = /^[ \t]*\[--- 元思考链结束 ---\][ \t]*(?:\r?\n|$)/gm;
const THINK_START_REGEX = /^[ \t]*<(?:think(?:ing)?|thought(?:s)?)>[ \t]*(?:\r?\n|$)/gim;
const THINK_END_REGEX = /^[ \t]*<\/(?:think(?:ing)?|thought(?:s)?)>[ \t]*(?:\r?\n|$)/gim;
const DAILY_NOTE_START = '<<<DailyNoteStart>>>';
const DAILY_NOTE_END = '<<<DailyNoteEnd>>>';
const MARKDOWN_SECTION_BREAK_TOKEN = '---';
const STREAM_PARAGRAPH_SAFETY_BLOCKS = 1;
const HTML_ISLAND_MAX_STACK_DEPTH = 128;
const HTML_ISLAND_MAX_CHARS = 256 * 1024;
const HTML_RAWTEXT_TAGS = new Set(['script', 'style']);
const HTML_VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const HTML_ISLAND_STACK_TAGS = new Set([
    'a', 'article', 'aside', 'b', 'blockquote', 'button', 'canvas', 'code',
    'defs', 'div', 'em', 'figcaption', 'figure', 'filter', 'footer', 'form',
    'g', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'i', 'label', 'li',
    'lineargradient', 'main', 'nav', 'ol', 'p', 'path', 'pre', 'radialgradient',
    'section', 'select', 'span', 'strong', 'svg', 'table', 'tbody', 'td',
    'textarea', 'th', 'thead', 'tr', 'ul', ...HTML_RAWTEXT_TAGS
]);

const STREAM_BLOCK_TAG_REGEX = /^(P|DIV|UL|OL|LI|PRE|BLOCKQUOTE|H[1-6]|TABLE|TR|FIGURE)$/;
const STREAM_PRESERVED_BLOCK_CLASSES = [
    'vcp-tool-use-bubble',
    'vcp-tool-result-bubble',
    'maid-diary-bubble',
    'vcp-thought-chain-bubble',
    'vcp-role-divider',
    'mermaid',
    'katex',
    'vcp-html-preview-container',
    'vcp-flowlock-bubble'
];
const STREAM_PRESERVED_CHILD_ATTRS = [
    'data-vcp-preserve-children',
    'data-vcp-rendered',
    'data-vcp-html-preview'
];

function hasAnyClass(el, classNames) {
    return !!el?.classList && classNames.some(className => el.classList.contains(className));
}

function hasAnyAttribute(el, attrNames) {
    return !!el?.hasAttribute && attrNames.some(attrName => el.hasAttribute(attrName));
}

function shouldPreserveStreamElement(fromEl, toEl) {
    if (!fromEl || fromEl.nodeType !== 1) return false;

    if (hasAnyClass(fromEl, STREAM_PRESERVED_BLOCK_CLASSES)) {
        return true;
    }

    if (hasAnyAttribute(fromEl, STREAM_PRESERVED_CHILD_ATTRS)) {
        return true;
    }

    // 后处理后的代码高亮节点会带 hljs 类，流式下一帧不应反复重写其内部结构。
    if (fromEl.tagName === 'CODE' && fromEl.classList.contains('hljs')) {
        return true;
    }

    // 已完成且只高亮过一次的流式代码行是稳定子树。
    // 保留 Highlight.js 生成的 span，避免下一帧被流式预览中的纯文本覆盖。
    if (
        fromEl.classList.contains('vcp-stream-code-line') &&
        fromEl.dataset.vcpStreamCodeHighlighted === 'true' &&
        toEl?.dataset?.vcpStreamCodeCompleted === 'true'
    ) {
        return true;
    }

    // KaTeX 通常会生成复杂嵌套 DOM，保留已处理结果，等待最终完整渲染统一刷新。
    if (fromEl.closest?.('.katex')) {
        return true;
    }

    return false;
}

function shouldSkipStreamChildren(fromEl, toEl) {
    if (!fromEl || fromEl.nodeType !== 1) return false;

    if (hasAnyClass(fromEl, STREAM_PRESERVED_BLOCK_CLASSES)) {
        return true;
    }

    if (hasAnyAttribute(fromEl, STREAM_PRESERVED_CHILD_ATTRS)) {
        return true;
    }

    if (fromEl.tagName === 'PRE' && fromEl.dataset.rawContent) {
        return true;
    }

    return false;
}

function preserveDynamicStreamState(fromEl, toEl) {
    if (!fromEl || !toEl || fromEl.nodeType !== 1 || toEl.nodeType !== 1) return;

    if (fromEl.classList.contains('expanded')) {
        toEl.classList.add('expanded');
    }

    if (fromEl.classList.contains('preview-mode')) {
        toEl.classList.add('preview-mode');
    }

    if (fromEl.dataset.vcpInteractive === 'true') {
        toEl.dataset.vcpInteractive = 'true';
    }

    if (fromEl.dataset.vcpBlockType) {
        toEl.dataset.vcpBlockType = fromEl.dataset.vcpBlockType;
    }

    if (fromEl.dataset.vcpKey) {
        toEl.dataset.vcpKey = fromEl.dataset.vcpKey;
    }

    if (fromEl.dataset.vcpStreamCodeAnimated === 'true') {
        toEl.dataset.vcpStreamCodeAnimated = 'true';
    }

    if (fromEl.dataset.vcpStreamCodeHighlighted === 'true') {
        toEl.dataset.vcpStreamCodeHighlighted = 'true';
    }
}

// --- Surface-owned runtime projections ---
const {
    messageDomCache, scrollThrottleTimers, viewContextCache,
    pendingDirectRenderMessages, preBufferedChunks, messageInitializationStatus,
    messageInitializationWaiters, messageContextMap,
} = runtime;
const SCROLL_THROTTLE_MS = 100; // 100ms 节流
const SOURCE_OBSERVE_INTERVAL_MS = 200;
let currentViewSignature = null; // 当前视图的签名
let globalRenderLoopRunning = false;
let globalRenderLoopFrameHandle = null;
let frameRound = []; // 本轮还没轮到的消息；一轮可以跨几帧，每条消息每轮最多渲染一次。
let streamViewport = null;
let floorSequence = 0;
const streamFloors = new WeakMap(); // 消息节点 → 开始流式的先后
// 终态投影期间禁止流式帧重新创建 stable/tail 根或覆盖最终 DOM。
// value 是本次终态调用的唯一令牌，防止重复调用的 finally 释放其他调用持有的锁。
const terminalProjectingMessages = new Map();

// --- Local Reference Store ---
let refs = {};
let contentPipeline = null;
let contentRuntime = null;
let transientCleanupRegistered = false;
let transientCleanupWindow = null;
let desktopPushConsumer = null;
let disposed = false;
const pendingAsyncOperations = new Set();
// 活动流的运行态仍在、但当前 Surface 的消息 DOM 丢失时，只允许一个补建任务。
// 该状态只拥有 UI 投影，不修改 durable/transient history。
const streamDomRecoveryOperations = new Map();
const ownedTimeouts = new Set();
const scheduledAnimationFrames = new Set();

function trackAsyncOperation(operation) {
    const promise = Promise.resolve(operation);
    pendingAsyncOperations.add(promise);
    promise.finally(() => pendingAsyncOperations.delete(promise)).catch(() => {});
    return promise;
}

function scheduleOwnedTimeout(callback, delay = 0) {
    const environment = ownerWindow?.() || globalThis;
    const set = environment.setTimeout?.bind(environment) || setTimeout;
    const clear = environment.clearTimeout?.bind(environment) || clearTimeout;
    const record = { id: null, clear };
    record.id = set(() => {
        ownedTimeouts.delete(record);
        if (!disposed) callback();
    }, delay);
    ownedTimeouts.add(record);
    return record;
}

function clearOwnedTimeout(record) {
    if (!record) return;
    record.clear(record.id);
    ownedTimeouts.delete(record);
}

const ownerDocument = () => refs.document || refs.chatMessagesDiv?.ownerDocument || null;
const ownerWindow = () => refs.window || ownerDocument()?.defaultView || null;

// 隐藏（最小化 / 被完全遮挡）的页面里 requestAnimationFrame 不会触发。流式帧在那种状态下改走定时器：
// Chromium 会把它节流到 ≥1 Hz，但队列仍在前进；页面重新可见时立刻换回 rAF，不留追帧欠账。
// 这取代了以前对整个应用关闭后台节流的全局开关。
const HIDDEN_FRAME_DELAY_MS = 1000 / 30;
// 刚从隐藏回到可见的一小段时间里，把隐藏期间攒下的文本一次排空，而不是按逐字节奏慢慢追。
const VISIBLE_CATCH_UP_WINDOW_MS = 100;
let frameTokenSequence = 0;
let visibleCatchUpUntil = 0;

function documentIsHidden() {
    const doc = ownerDocument();
    return Boolean(doc && doc.visibilityState === 'hidden');
}

function frameTimestamp(environment) {
    const clock = environment?.performance;
    return typeof clock?.now === 'function' ? clock.now() : Date.now();
}

function armAnimationFrame(entry, environment) {
    const invoke = timestamp => {
        scheduledAnimationFrames.delete(entry);
        if (!disposed) entry.callback(timestamp);
    };
    const useTimer = typeof environment.requestAnimationFrame !== 'function' || documentIsHidden();
    if (useTimer) {
        entry.viaTimer = true;
        const nativeHandle = environment.setTimeout(() => invoke(frameTimestamp(environment)), HIDDEN_FRAME_DELAY_MS);
        entry.cancel = () => environment.clearTimeout?.(nativeHandle);
    } else {
        entry.viaTimer = false;
        const nativeHandle = environment.requestAnimationFrame(invoke);
        entry.cancel = () => environment.cancelAnimationFrame?.(nativeHandle);
    }
}

function scheduleAnimationFrame(callback) {
    if (disposed) return null;
    const environment = ownerWindow();
    if (!environment) return null;
    // 对外的句柄是本模块自己的序号，不随可见性切换而改变。
    const entry = { handle: ++frameTokenSequence, callback, environment, viaTimer: false, cancel: null };
    armAnimationFrame(entry, environment);
    scheduledAnimationFrames.add(entry);
    return entry.handle;
}

function rescheduleAnimationFramesForVisibility() {
    if (disposed) return;
    const hidden = documentIsHidden();
    for (const entry of scheduledAnimationFrames) {
        const hasRaf = typeof entry.environment.requestAnimationFrame === 'function';
        const wantTimer = !hasRaf || hidden;
        if (entry.viaTimer === wantTimer) continue;
        entry.cancel?.();
        armAnimationFrame(entry, entry.environment);
    }
}

function handleDocumentVisibilityChange() {
    if (!documentIsHidden()) visibleCatchUpUntil = Date.now() + VISIBLE_CATCH_UP_WINDOW_MS;
    rescheduleAnimationFramesForVisibility();
}

function shouldDrainWholeBacklog() {
    return documentIsHidden() || Date.now() < visibleCatchUpUntil;
}

function cancelScheduledAnimationFrame(handle) {
    if (handle === null || handle === undefined) return;
    for (const entry of scheduledAnimationFrames) {
        if (entry.handle !== handle) continue;
        entry.cancel?.();
        scheduledAnimationFrames.delete(entry);
        break;
    }
}

function cancelScheduledAnimationFrames() {
    for (const entry of scheduledAnimationFrames) entry.cancel?.();
    scheduledAnimationFrames.clear();
    globalRenderLoopFrameHandle = null;
}

// --- Pre-compiled Regular Expressions for Performance ---

/**
 * Initializes the Stream Manager with necessary dependencies from the main renderer.
 * @param {object} dependencies - An object containing all required functions and references.
 */
function attachStreamProjection(dependencies) {
    if (disposed) throw new Error('StreamProjection is disposed');
    refs = dependencies;
    if (!dependencies?.chatMessagesDiv?.querySelector) {
        throw new TypeError('StreamProjection requires an owning Surface root');
    }
    if (typeof dependencies?.viewAuthority?.isCurrent !== 'function') {
        throw new TypeError('StreamProjection requires an explicit view authority');
    }
    if (!dependencies.transientStreamHistory || typeof dependencies.transientStreamHistory.prepare !== 'function' || typeof dependencies.transientStreamHistory.finalize !== 'function') {
        throw new TypeError('StreamProjection requires an explicit transient history capability');
    }

    // App 级兜底扫帚：页面卸载时释放孤儿流的预缓冲、上下文映射、桌面推送 interval 等 transient 状态。
    // 不挂到 clearChat，避免切换话题时误伤同窗口内其他 agent 的后台流式聊天。
    if (!transientCleanupRegistered) {
        transientCleanupWindow = dependencies.window || dependencies.chatMessagesDiv?.ownerDocument?.defaultView || null;
        if (!transientCleanupWindow) throw new TypeError('StreamProjection requires an owning window capability');
        transientCleanupWindow.addEventListener('beforeunload', dispose);
        transientCleanupWindow.document?.addEventListener?.('visibilitychange', handleDocumentVisibilityChange);
        transientCleanupRegistered = true;
    }

    contentPipeline = createContentPipeline({
        fixEmoticonUrlsInMarkdown: (text) => {
            if (!text || typeof text !== 'string' || !refs.emoticonUrlFixer) return text;

            let processedText = text;

            processedText = processedText.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, alt, url) => {
                const fixedUrl = refs.emoticonUrlFixer.fixEmoticonUrl(url);
                return `![${alt}](${fixedUrl})`;
            });

            processedText = processedText.replace(/<img([^>]*?)src=["']([^"']+)["']([^>]*?)>/gi, (match, before, url, after) => {
                const fixedUrl = refs.emoticonUrlFixer.fixEmoticonUrl(url);
                return `<img${before}src="${fixedUrl}"${after}>`;
            });

            return processedText;
        },
        processStartEndMarkers: (text) => refs.processStartEndMarkers ? refs.processStartEndMarkers(text) : text,
        deIndentMisinterpretedCodeBlocks: (text) => refs.deIndentMisinterpretedCodeBlocks ? refs.deIndentMisinterpretedCodeBlocks(text) : text,
        applyContentProcessors: (text) => {
            let processedText = text;
            if (refs.removeSpeakerTags) {
                processedText = refs.removeSpeakerTags(processedText);
            }
            if (refs.ensureNewlineAfterCodeBlock) {
                processedText = refs.ensureNewlineAfterCodeBlock(processedText);
            }

            if (refs.ensureSeparatorBetweenImgAndCode) {
                processedText = refs.ensureSeparatorBetweenImgAndCode(processedText);
            }
            return processedText;
        }
    });
    contentRuntime = typeof createContentRuntime === 'function'
        ? createContentRuntime({ pipeline: contentPipeline })
        : {
            processStream: (text, options = {}) => contentPipeline.process(text, { ...options, mode: PIPELINE_MODES.STREAM_FAST }),
            extractChunkText: (chunk) => {
                if (chunk?.error === 'json_parse_error') return '';
                return chunk?.choices?.[0]?.delta?.content || chunk?.delta?.content || chunk?.content || (typeof chunk === 'string' ? chunk : '') || (chunk?.raw && !chunk?.error ? chunk.raw : '');
            }
        };

    // Assume morphdom is passed in dependencies, warn if not present.
    if (!refs.morphdom) {
        console.warn('[StreamManager] `morphdom` not provided. Streaming rendering will fall back to inefficient innerHTML updates.');
    }

    desktopPushConsumer?.dispose();
    desktopPushConsumer = createDesktopPushConsumer({ electronAPI: refs.electronAPI });
    desktopPushConsumer.start();
    streamViewport?.dispose();
    streamViewport = viewportScheduling ? createStreamViewport(ownerWindow(), thawPlayback) : null;
}

function shouldEnableSmoothStreaming() {
    const globalSettings = refs.globalSettingsRef.get();
    return globalSettings.enableSmoothStreaming === true;
}

function messageIsFinalized(messageId) {
    // Don't rely on current history, check accumulated state
    const initStatus = messageInitializationStatus.get(messageId);
    return initStatus === 'finalized';
}

/**
 * 判断请求是否仍处于等待首块或流式处理中。
 * 该 Map 是跨 Agent/话题异步请求的运行态真源，不能只依赖单一的 activeStreamingMessageId。
 */
function isMessageActive(messageId) {
    const initStatus = messageInitializationStatus.get(messageId);
    return initStatus === 'pending' || initStatus === 'ready';
}

function isThinkingPlaceholderText(text) {
    if (typeof text !== 'string') return false;
    const normalized = text.trim();
    return normalized === '思考中' || normalized === '思考中' || normalized === 'Thinking...' || normalized === 'thinking...';
}

/**
 * 🟢 生成当前视图的唯一签名
 */
function getCurrentViewSignature() {
    const currentSelectedItem = refs.currentSelectedItemRef.get();
    const currentTopicId = refs.currentTopicIdRef.get();
    return `${currentSelectedItem?.id || 'none'}-${currentTopicId || 'none'}`;
}

/**
 * 🟢 带缓存的视图检查
 */
function isMessageForCurrentView(context) {
    if (!context) return false;
    return refs.viewAuthority.isCurrent(context) === true;
}

/**
 * 批量应用流式渲染所需的轻量级预处理。
 * P0-1 后仅作为 parseTail 缺失时的兜底；正常路径由 messageRenderer 注入的 parseTail 统一处理。
 */
function applyStreamingPreprocessors(text) {
    if (!text) return '';
    if (!contentRuntime) return text;
    return contentRuntime.createRenderModel({ content: text, role: 'assistant' }, { mode: PIPELINE_MODES.STREAM_FAST }).text;
}

function parseStreamTail(text, options) {
    if (typeof refs.parseTail === 'function') {
        return refs.parseTail(text, options);
    }

    const processedText = applyStreamingPreprocessors(text);
    return refs.markedInstance?.parse ? refs.markedInstance.parse(processedText) : processedText;
}

function parseFullStreamContent(text, options = {}) {
    if (typeof refs.parseFull === 'function') {
        return refs.parseFull(text, options);
    }

    return refs.markedInstance?.parse ? refs.markedInstance.parse(text) : text;
}

function ensureStreamingRoots(contentDiv) {
    let stableRoot = contentDiv.querySelector('.vcp-stream-stable-root');
    let stableBlocksRoot = contentDiv.querySelector('.vcp-stream-stable-blocks-root');
    let tailRoot = contentDiv.querySelector('.vcp-stream-tail-root');

    if (!stableRoot || !tailRoot) {
        cleanupChatMedia(contentDiv);
        contentDiv.innerHTML = '';
        stableRoot = ownerDocument().createElement('div');
        stableRoot.className = 'vcp-stream-stable-root';
        stableBlocksRoot = ownerDocument().createElement('div');
        stableBlocksRoot.className = 'vcp-stream-stable-blocks-root';
        stableRoot.appendChild(stableBlocksRoot);
        tailRoot = ownerDocument().createElement('div');
        tailRoot.className = 'vcp-stream-tail-root';
        contentDiv.appendChild(stableRoot);
        contentDiv.appendChild(tailRoot);
    } else if (!stableBlocksRoot) {
        // 兼容旧的 stableRoot 结构：后续追加式固化只写入 stableBlocksRoot。
        // 如果 stableRoot 已有旧内容，先原样搬入 blocksRoot，避免切换实现时丢失已渲染 DOM。
        stableBlocksRoot = ownerDocument().createElement('div');
        stableBlocksRoot.className = 'vcp-stream-stable-blocks-root';
        while (stableRoot.firstChild) {
            stableBlocksRoot.appendChild(stableRoot.firstChild);
        }
        stableRoot.appendChild(stableBlocksRoot);
    }

    return { stableRoot, stableBlocksRoot, tailRoot };
}

function getOrCreateStreamSegmentState(messageId) {
    let state = streamSegmentStates.get(messageId);
    if (!state) {
        state = {
            // 已判定为稳定的源码前缀终点；tail 从这里开始渲染。
            stableCutoff: 0,
            boundaryScanner: createStableBoundaryState(),
            islandGate: createStreamIslandGate(),
            islandGateTimer: null,
            // Only this owner writes accumulatedStreamText. Appends retain the
            // identity; seed replacement changes it before the next visible scan.
            sourceEpoch: {},
            // 平滑模式只展示已由队列消费的文本前缀；非平滑模式会直接推进到接收文本末尾。
            visibleTextLength: 0,
            // O(1) 维护待展示字符数，避免每帧 reduce 扫描完整队列。
            queuedChars: 0,
            // 已实际追加固化到 stableBlocksRoot 的源码终点。
            // 下一步切换为追加式固化时，只渲染 [stableRenderedCutoff, stableCutoff)。
            stableRenderedCutoff: 0,
            // 追加式 stable block 元数据：{ id, start, end, source, html, element }。
            stableBlocks: [],
            stableBlockSeq: 0,
            lastTailText: '',
            stableCssChunks: [],
            scopedCssScopeId: null,
            scopedCssMessageItem: null,
            scopedCssDirty: true,
            tailCssChunks: [],
            lastRenderedTailText: null,
            lastRenderedTailRoot: null,
            lastRenderedScopeId: null,
            lastParagraphBoundary: 0,
            // 高级匀速流式的工具结果区间追踪（嵌套感知）：
            // toolResultDepth 为当前未闭合工具结果的嵌套深度，0 表示不在区间内；
            // toolResultScannedTo 为已计数标记的末尾偏移，防止回看窗口重复计数同一标记。
            toolResultDepth: 0,
            toolResultScannedTo: 0
        };
        streamSegmentStates.set(messageId, state);
    }
    return state;
}

function createStableBlockRecord(segmentState, start, end, source, html, element = null) {
    const id = `stream-stable-block-${segmentState.stableBlockSeq++}`;
    return {
        id,
        start,
        end,
        source,
        html,
        element
    };
}

function resetStableBlockState(segmentState) {
    segmentState.stableRenderedCutoff = 0;
    segmentState.stableBlocks = [];
    segmentState.mountedBlocksRoot = null;
    segmentState.stableBlockSeq = 0;
}

function appendStableBlockFragment(stableBlocksRoot, segmentState, sourceText, html, options = {}) {
    if (!stableBlocksRoot || !sourceText) return null;

    const {
        messageId = null,
        settings = null
    } = options;

    const blockEl = ownerDocument().createElement('div');
    const blockRecord = createStableBlockRecord(
        segmentState,
        segmentState.stableRenderedCutoff,
        segmentState.stableRenderedCutoff + sourceText.length,
        sourceText,
        html,
        blockEl
    );

    blockEl.className = 'vcp-stream-stable-block';
    blockEl.dataset.vcpStreamStableBlock = 'true';
    blockEl.dataset.vcpBlockKey = blockRecord.id;
    blockEl.dataset.vcpStableStart = String(blockRecord.start);
    blockEl.dataset.vcpStableEnd = String(blockRecord.end);

    stableBlocksRoot.appendChild(blockEl);
    segmentState.stableBlocks.push(blockRecord);
    segmentState.mountedBlocksRoot = stableBlocksRoot;
    segmentState.stableRenderedCutoff = blockRecord.end;

    if (typeof refs.renderPostProcessedHtml === 'function') {
        const enrichResult = refs.renderPostProcessedHtml(blockEl, html, {
            messageId,
            settings,
            runHeavy: true,
            includeAttachments: false,
            // Strictly closed islands own independent mounts; other scripts wait.
            processScripts: false,
            mountStableIslands: true
        });
        if (enrichResult && typeof enrichResult.catch === 'function') {
            enrichResult.catch(error => console.error('[StreamManager] Stable block enrichment failed:', error));
        }
    } else {
        blockEl.innerHTML = html;
    }

    return blockRecord;
}

function appendNewStableRange(stableBlocksRoot, segmentState, textForRendering, nextStableCutoff, options = {}) {
    if (nextStableCutoff <= segmentState.stableRenderedCutoff) return [];

    // 如果外部状态异常回退，宁可重置追加缓存，也不要产生重叠 block。
    if (segmentState.stableRenderedCutoff > nextStableCutoff) {
        cleanupChatMedia(stableBlocksRoot);
        stableBlocksRoot.textContent = '';
        resetStableBlockState(segmentState);
    }

    const sourceText = textForRendering.slice(segmentState.stableRenderedCutoff, nextStableCutoff);
    if (!sourceText) return [];

    const cssChunks = [];
    const islandSource = refs.prepareAnimationIslands?.(sourceText, options.messageItem) ?? sourceText;
    const renderSourceText = typeof refs.processAssistantScopedHtmlContent === 'function'
        ? refs.processAssistantScopedHtmlContent(
            islandSource,
            options.scopeId || null,
            options.messageItem || null,
            { injectStyles: false, cssChunks }
        )
        : islandSource;
    if (cssChunks.length) {
        segmentState.stableCssChunks.push(...cssChunks);
        segmentState.scopedCssDirty = true;
    }
    const html = parseFullStreamContent(renderSourceText);
    const blockRecord = appendStableBlockFragment(stableBlocksRoot, segmentState, sourceText, html, options);
    return blockRecord ? [blockRecord] : [];
}

/**
 * 切换 Agent/话题会重建消息 DOM，但 streamSegmentStates 会继续保留后台流的稳定区状态。
 * 此时不能重新解析稳定源码，也不能把 stableRenderedCutoff 误当作“新 DOM 已经渲染”；
 * 直接从每个 block 缓存的 raw HTML 恢复即可，Markdown/AST 解析次数保持不变。
 */
function restoreStableBlocksForRecreatedDom(stableBlocksRoot, segmentState, options = {}) {
    if (!stableBlocksRoot || segmentState.stableBlocks.length === 0) return false;

    const records = segmentState.stableBlocks;
    if (segmentState.mountedBlocksRoot === stableBlocksRoot
        && stableBlocksRoot.childElementCount === records.length
        && stableBlocksRoot.lastElementChild === records.at(-1).element) return false;

    // 当前 root 属于新视图。先一次性清空，避免历史批量渲染与首个流式帧交错时留下半恢复结构。
    cleanupChatMedia(stableBlocksRoot);
    stableBlocksRoot.replaceChildren();

    for (const record of segmentState.stableBlocks) {
        // Tool payload registries are view-owned and cleared on navigation.
        // Rebuild only payload-bearing blocks; plain Markdown keeps its HTML cache.
        if (/data-vcp-lazy-tool-id=|data-content-id=|data-vcp-animation-island=/.test(record.html)) {
            let source = refs.prepareAnimationIslands?.(record.source, options.messageItem) ?? record.source;
            source = refs.processAssistantScopedHtmlContent?.(
                source, options.scopeId, options.messageItem, { injectStyles: false, cssChunks: [] }
            ) ?? source;
            record.html = parseFullStreamContent(source);
        }
        const blockEl = ownerDocument().createElement('div');
        blockEl.className = 'vcp-stream-stable-block';
        blockEl.dataset.vcpStreamStableBlock = 'true';
        blockEl.dataset.vcpBlockKey = record.id;
        blockEl.dataset.vcpStableStart = String(record.start);
        blockEl.dataset.vcpStableEnd = String(record.end);
        stableBlocksRoot.appendChild(blockEl);
        record.element = blockEl;

        if (typeof refs.renderPostProcessedHtml === 'function') {
            const enrichResult = refs.renderPostProcessedHtml(blockEl, record.html, {
                messageId: options.messageId || null,
                settings: options.settings || null,
                runHeavy: true,
                includeAttachments: false,
                processScripts: false,
                mountStableIslands: true
            });
            if (enrichResult && typeof enrichResult.catch === 'function') {
                enrichResult.catch(error => console.error('[StreamManager] Restored stable block enrichment failed:', error));
            }
        } else {
            blockEl.innerHTML = record.html;
        }
    }

    segmentState.mountedBlocksRoot = stableBlocksRoot;
    return true;
}

/**
 * 获取或缓存消息的 DOM 引用
 */
function getCachedMessageDom(messageId) {
    let cached = messageDomCache.get(messageId);

    if (cached) {
        // 验证缓存是否仍然有效（元素还在 DOM 中）
        if (cached.messageItem.isConnected) {
            return cached;
        }
        // 缓存失效，删除
        messageDomCache.delete(messageId);
    }

    // 重新查询并缓存
    const messageItem = refs.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${messageId}"]`);

    if (!messageItem) return null;

    const contentDiv = messageItem.querySelector('.md-content');
    if (!contentDiv) return null;

    cached = { messageItem, contentDiv };
    messageDomCache.set(messageId, cached);
    const floor = streamSegmentStates.get(messageId)?.floor;
    if (floor) streamFloors.set(messageItem, floor); // 重建的节点沿用原来的先后

    return cached;
}

function requestStreamDomRecovery(messageId) {
    const recoveryKey = String(messageId);
    const existingRecovery = streamDomRecoveryOperations.get(recoveryKey);
    if (existingRecovery) return existingRecovery;

    const context = messageContextMap.get(messageId);
    const streamMessageModel = streamMessageModels.get(messageId);
    const expectedRuntimeKey = messageRuntimeKeys.get(recoveryKey);
    if (
        disposed
        || !context
        || !streamMessageModel
        || !expectedRuntimeKey
        || !isMessageActive(messageId)
        || !isMessageForCurrentView(context)
        || terminalProjectingMessages.has(recoveryKey)
    ) {
        return null;
    }

    const recovery = (async () => {
        // 历史加载或其他投影可能已经在本微任务开始前恢复了节点。
        const alreadyRestored = getCachedMessageDom(messageId);
        if (alreadyRestored) return alreadyRestored.messageItem;

        const accumulatedText = accumulatedStreamText.get(messageId) || '';
        const hasVisibleContent = accumulatedText.trim() !== '';
        const recoveryMessage = {
            ...streamMessageModel,
            ...context,
            id: messageId,
            content: hasVisibleContent ? accumulatedText : (streamMessageModel.content || '思考中'),
            isThinking: !hasVisibleContent,
            timestamp: streamMessageModel.timestamp || Date.now(),
            streamOperationId: context.streamOperationId || streamMessageModel.streamOperationId || null,
        };
        const render = refs.chatDomRenderer?.renderMessage
            ? refs.chatDomRenderer.renderMessage.bind(refs.chatDomRenderer)
            : refs.renderMessage;
        if (typeof render !== 'function') return null;

        const recoveredItem = await render(recoveryMessage, false);
        const stillOwnsRecovery = (
            !disposed
            && messageRuntimeKeys.get(recoveryKey) === expectedRuntimeKey
            && isMessageActive(messageId)
            && isMessageForCurrentView(messageContextMap.get(messageId) || context)
            && !terminalProjectingMessages.has(recoveryKey)
        );

        if (!stillOwnsRecovery) {
            // 异步补建期间发生导航、重试或终态切换；该任务不再拥有当前投影。
            recoveredItem?.remove?.();
            messageDomCache.delete(messageId);
            return null;
        }

        // 补建期间历史批次也可能投影同一个活动消息。以补建返回节点为优先，
        // 否则采用最后一个（最新楼层）节点，并原子移除其余副本。这样后续
        // stable/tail 恢复始终只绑定一个外层气泡，不会散落到历史上方。
        const matchingItems = Array.from(
            refs.chatMessagesDiv?.querySelectorAll?.(`.message-item[data-message-id="${messageId}"]`) || []
        );
        const messageItem = recoveredItem?.isConnected
            ? recoveredItem
            : matchingItems.at(-1);
        if (!messageItem) return null;

        streamFloors.set(messageItem, streamSegmentStates.get(messageId)?.floor ?? ++floorSequence);
        for (const duplicate of matchingItems) {
            if (duplicate !== messageItem) duplicate.remove();
        }

        const contentDiv = messageItem.querySelector?.('.md-content');
        if (!contentDiv) return null;

        messageItem.classList.add('streaming');
        messageItem.classList.toggle('thinking', !hasVisibleContent);
        messageDomCache.set(messageId, { messageItem, contentDiv });
        return messageItem;
    })();

    const trackedRecovery = trackAsyncOperation(recovery);
    streamDomRecoveryOperations.set(recoveryKey, trackedRecovery);
    trackedRecovery
        .then(messageItem => {
            if (messageItem?.isConnected && !terminalProjectingMessages.has(recoveryKey)) {
                renderStreamFrame(messageId);
            }
        })
        .catch(error => {
            console.error(`[StreamManager] Failed to recover stream DOM for ${messageId}:`, error);
        })
        .finally(() => {
            if (streamDomRecoveryOperations.get(recoveryKey) === trackedRecovery) {
                streamDomRecoveryOperations.delete(recoveryKey);
            }
        });
    return trackedRecovery;
}

/**
 * Sets up onload and onerror handlers for an emoticon image to fix its URL on error
 * and prevent flickering by controlling its visibility.
 * @param {HTMLImageElement} img The image element.
 */
function setupEmoticonHandlers(img) {
    img.onload = function() {
        this.style.visibility = 'visible';
        this.onload = null;
        this.onerror = null;
    };

    img.onerror = function() {
        // If a fix was already attempted, make it visible (as a broken image) and stop.
        if (this.dataset.emoticonFixAttempted === 'true') {
            this.style.visibility = 'visible';
            this.onload = null;
            this.onerror = null;
            return;
        }
        this.dataset.emoticonFixAttempted = 'true';

        const fixedSrc = refs.emoticonUrlFixer.fixEmoticonUrl(this.src);
        if (fixedSrc !== this.src) {
            this.src = fixedSrc; // This will re-trigger either onload or onerror
        } else {
            // If the URL can't be fixed, show the broken image and clean up handlers.
            this.style.visibility = 'visible';
            this.onload = null;
            this.onerror = null;
        }
    };
}

function processStreamTailImages(container) {
    if (!refs.emoticonUrlFixer || !container) return;

    const newImages = container.querySelectorAll('img[src*="表情包"]:not([data-emoticon-handler-attached])');

    newImages.forEach(img => {
        img.dataset.emoticonHandlerAttached = 'true';
        img.style.visibility = 'hidden';

        if (img.complete && img.naturalWidth > 0) {
            img.style.visibility = 'visible';
        } else {
            setupEmoticonHandlers(img);
        }
    });
}

function highlightCompletedStreamingCodeLine(lineElement) {
    if (!lineElement || lineElement.dataset.vcpStreamCodeHighlighted === 'true') return;
    const syntaxHighlighter = refs.hljs || ownerWindow()?.hljs;
    if (!syntaxHighlighter) return;

    const codeElement = lineElement.closest('code');
    const languageClass = codeElement
        ? Array.from(codeElement.classList).find(className => className.startsWith('language-'))
        : '';
    const language = languageClass ? languageClass.slice('language-'.length) : '';
    const lineText = lineElement.textContent === '\u200b'
        ? ''
        : (lineElement.textContent || '');

    try {
        let highlightedHtml = '';

        if (lineText && language && syntaxHighlighter.getLanguage?.(language)) {
            highlightedHtml = syntaxHighlighter.highlight(lineText, {
                language,
                ignoreIllegals: true
            }).value;
        } else if (lineText) {
            // 没有语言标记时也只在该行完成时自动检测一次，而不是每帧重复检测。
            highlightedHtml = syntaxHighlighter.highlightAuto(lineText).value;
        }

        if (highlightedHtml) {
            lineElement.innerHTML = highlightedHtml;
        }

        lineElement.dataset.vcpStreamCodeHighlighted = 'true';
    } catch (error) {
        // 高亮失败不影响流式显示；仍标记为已尝试，避免每帧重复抛错。
        lineElement.dataset.vcpStreamCodeHighlighted = 'true';
    }
}

function playStreamingCodeLineSweep(lineElement, delayMs = 0) {
    if (!lineElement || typeof lineElement.animate !== 'function') return;
    if (ownerWindow()?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    const isLightTheme = ownerDocument()?.body?.classList.contains('light-theme');
    const baseColor = isLightTheme ? '#333333' : '#abb2bf';
    const colorSweep = isLightTheme
        ? `linear-gradient(90deg, transparent 0%, transparent 24%, #0077b6 37%, #6f42c1 46%, #d63384 54%, #b26a00 63%, #238636 70%, transparent 82%, transparent 100%)`
        : `linear-gradient(90deg, transparent 0%, transparent 24%, #61dafb 37%, #c678dd 46%, #ff79c6 54%, #e5c07b 63%, #98c379 70%, transparent 82%, transparent 100%)`;
    const baseLayer = `linear-gradient(${baseColor}, ${baseColor})`;

    // 双层文字背景：彩色层移动，基色层始终铺满文字。
    // 不使用 background-color，避免 Chromium 在嵌套 hljs span 上短暂绘制矩形色块。
    lineElement.style.backgroundImage = `${colorSweep}, ${baseLayer}`;
    lineElement.style.backgroundSize = '210% 100%, 100% 100%';
    lineElement.style.backgroundRepeat = 'no-repeat, no-repeat';
    lineElement.classList.add('vcp-stream-code-line--sweeping');
    lineElement.style.webkitBackgroundClip = 'text';
    lineElement.style.backgroundClip = 'text';
    lineElement.style.webkitTextFillColor = 'transparent';
    lineElement.style.color = 'transparent';

    const animation = lineElement.animate([
        { backgroundPosition: '110% 50%, 0 0' },
        { backgroundPosition: '78% 50%, 0 0', offset: 0.16 },
        { backgroundPosition: '52% 50%, 0 0', offset: 0.36 },
        { backgroundPosition: '18% 50%, 0 0', offset: 0.64 },
        { backgroundPosition: '-12% 50%, 0 0', offset: 0.84 },
        { backgroundPosition: '-45% 50%, 0 0' }
    ], {
        duration: STREAM_CODE_LINE_SWEEP_DURATION_MS,
        delay: delayMs,
        easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
        fill: 'both'
    });

    animation.addEventListener('finish', () => {
        if (!lineElement.isConnected) return;
        lineElement.style.removeProperty('background-image');
        lineElement.style.removeProperty('background-size');
        lineElement.style.removeProperty('background-repeat');
        lineElement.style.removeProperty('-webkit-background-clip');
        lineElement.style.removeProperty('background-clip');
        lineElement.style.removeProperty('-webkit-text-fill-color');
        lineElement.style.removeProperty('color');
        lineElement.classList.remove('vcp-stream-code-line--sweeping');
    }, { once: true });
}

/**
 * 只处理刚由“输入中”变为“已完成”的稳定行节点。
 * 行 DOM 已由 parseStreamTailMarkdown 生成并由 morphdom 按 key 复用，这里不再重建 DOM 或运行 hljs。
 */
function decorateStreamingCodeLines(container) {
    if (!container) return;

    const newCompletedLines = Array.from(container.querySelectorAll(
        '.vcp-stream-code-line[data-vcp-stream-code-completed="true"]:not([data-vcp-stream-code-animated="true"])'
    ));

    if (newCompletedLines.length === 0) return;

    // 每条新完成行只执行一次语法高亮，并保留其高亮子树。
    // 所有行立即标记为已处理；突发大块只动画最新几行，避免同时创建大量长动画。
    newCompletedLines.forEach(lineElement => {
        highlightCompletedStreamingCodeLine(lineElement);
        lineElement.dataset.vcpStreamCodeAnimated = 'true';
    });

    const linesToAnimate = newCompletedLines.slice(-STREAM_CODE_MAX_ACTIVE_SWEEPS);

    // 输出速度很快时，结束更旧的扫光并立即露出其语法色，避免动画队列落后于代码。
    const activeSweeps = Array.from(container.querySelectorAll('.vcp-stream-code-line--sweeping'));
    const excessActiveCount = Math.max(
        0,
        activeSweeps.length + linesToAnimate.length - STREAM_CODE_MAX_ACTIVE_SWEEPS
    );
    activeSweeps.slice(0, excessActiveCount).forEach(lineElement => {
        lineElement.getAnimations().forEach(animation => animation.finish());
    });

    // 不再逐行延迟；所有本帧新完成行立即开始，最多并发三条。
    linesToAnimate.forEach(lineElement => {
        playStreamingCodeLineSweep(lineElement, 0);
    });
}

function ensureStreamMessageAtFinalFloor(messageItem) {
    const root = refs.chatMessagesDiv;
    if (!messageItem?.isConnected || messageItem.parentNode !== root) return;

    // 话题时间气泡不是消息楼层；活动 assistant 流必须位于所有已投影
    // message-item 之后。历史渐进批次可能在任意异步边界继续挂载，
    // 因此每个有效流帧都重新声明这一顺序不变量。
    // 例外是比它更晚开始的流：并行的流若都抢最后一层，会每帧互相挪位。
    const floor = streamFloors.get(messageItem) ?? 0;
    let misplaced = false;
    let before = null;
    for (let next = messageItem.nextElementSibling; next; next = next.nextElementSibling) {
        if (!next.classList?.contains('message-item')) continue;
        if (streamFloors.get(next) > floor) before ??= next;
        else { misplaced = true; before = null; }
    }
    if (misplaced) root.insertBefore(messageItem, before);
}

/** Publish only after a CSS result or its mounted owner changes. Extraction is
 * deliberately not skipped: later input can release previously opaque source.
 */
function publishStreamScopedCss(segmentState, scopeId, messageItem) {
    if (!segmentState.scopedCssDirty) return;
    refs.updateStreamScopedCss?.(
        [...(segmentState.hostedCss || []), ...segmentState.stableCssChunks, ...segmentState.tailCssChunks],
        scopeId, messageItem
    );
    segmentState.scopedCssDirty = false;
}

/**
 * Renders a single frame of the streaming message using morphdom for efficient DOM updates.
 * This version performs minimal processing to keep it fast and avoid destroying JS state.
 * @param {string} messageId The ID of the message.
 */
function renderStreamFrame(messageId) {
    if (terminalProjectingMessages.has(String(messageId))) return;

    // 导航会改变整个 Surface 的投影权威。签名变化时统一失效缓存，
    // 避免后台流在 reconcile 前沿用旧话题命中结果写入当前 root。
    const nextViewSignature = getCurrentViewSignature();
    if (currentViewSignature !== nextViewSignature) {
        currentViewSignature = nextViewSignature;
        viewContextCache.clear();
    }

    // 🟢 优先使用缓存
    let isForCurrentView = viewContextCache.get(messageId);

    // 如果没有缓存（可能是旧消息），回退到实时检查
    if (isForCurrentView === undefined) {
        const context = messageContextMap.get(messageId);
        isForCurrentView = isMessageForCurrentView(context);
        viewContextCache.set(messageId, isForCurrentView);
    }

    if (!isForCurrentView) return;

    // 🟢 使用缓存的 DOM 引用。活动流属于当前视图但 DOM 丢失时，
    // 启动单实例异步补建；后续网络块不必等待导航或刷新才能重新出现。
    const cachedDom = getCachedMessageDom(messageId);
    if (!cachedDom) {
        requestStreamDomRecovery(messageId);
        return;
    }

    let { contentDiv, messageItem } = cachedDom;
    streamViewport?.observe(messageId, messageItem);
    ensureStreamMessageAtFinalFloor(messageItem);
    const receivedText = accumulatedStreamText.get(messageId) || "";
    const segmentState = getOrCreateStreamSegmentState(messageId);
    segmentState.frozen = false;
    let frameText = receivedText;
    let frameOffset = 0;
    if (segmentState.hostedSegments) {
        observeStreamSource(segmentState, receivedText, messageItem);
        const messageRoot = contentDiv;
        if (segmentState.hostedRoot !== contentDiv) {
            refs.cleanupStreamContent?.(contentDiv);
            cleanupChatMedia(contentDiv);
            contentDiv.replaceChildren();
            segmentState.hostedRoot = contentDiv;
            segmentState.hostedNodes = [];
            segmentState.hostedSealedCount = 0;
            segmentState.hostedSealedChars = 0;
            segmentState.hostedCss = [];
        }
        const settings = refs.globalSettingsRef?.get?.();
        let toolsChanged = false;
        let activeTail = null;
        for (let index = segmentState.hostedSealedCount; index < segmentState.hostedSegments.length; index++) {
            const segment = segmentState.hostedSegments[index];
            const previous = segmentState.hostedNodes[index];
            const source = segment.content ?? segment.tool_calls;
            const sealed = Boolean(segment.tool_calls || segment.receipt || index < segmentState.hostedSegments.length - 1);
            
            const node = previous?.node ?? contentDiv.ownerDocument.createElement('div');
            if (!previous) contentDiv.append(node);
            if (!sealed) {
                activeTail = node;
                frameOffset = segmentState.hostedSealedChars;
                frameText = source;
                segmentState.hostedNodes[index] = { node };
                break;
            }
            segmentState.hostedSealedCount++;
            segmentState.hostedSealedChars += segment.content?.length || 0;
            if (segment.tool_calls) {
                const batch = createHostedToolCallCard(contentDiv.ownerDocument, segment.tool_calls);
                const live = segmentState.liveBatches?.get(segment.tool_calls);
                if (live) {
                    live.commit(batch, segment.tool_calls);
                    segmentState.liveBatches.delete(segment.tool_calls);
                }
                node.replaceWith(...batch.childNodes);
                toolsChanged = true;
            } else {
                const scoped = refs.processAssistantScopedHtmlContent?.(source, messageItem.id || null, messageItem, {
                    injectStyles: false, mode: 'stream', cssChunks: segmentState.hostedCss,
                }) ?? source;
                const model = streamMessageModels.get(messageId);
                const html = parseFullStreamContent(scoped, { messageRole: 'assistant', depth: model?.depth || 0 });
                if (segment.receipt) {
                    // A sealed receipt never grows. Publish its full result cards next to the FC
                    // cards so the message-level presenter can group them and mount lazy details.
                    refs.setContentAndProcessImages(node, html, messageId);
                    node.replaceWith(...node.childNodes);
                    toolsChanged = true;
                } else if (typeof refs.renderPostProcessedHtml === 'function') {
                    void refs.renderPostProcessedHtml(node, html, {
                        messageId, settings, runHeavy: false, includeAttachments: false, processScripts: false,
                    }).catch(error => console.error('[HostedFC] Stream render failed:', error));
                } else refs.setContentAndProcessImages(node, html, messageId);
            }
            segmentState.hostedNodes[index] = { source, node, sealed };
        }
        messageItem.classList.add('streaming');
        messageItem.classList.remove('thinking');
        const previews = segmentState.previewQueue;
        if (previews?.chars || segmentState.parkedPreview?.size) {
            const view = segmentState.previewView ??= createLiveCalls(contentDiv.ownerDocument);
            if (messageRoot.lastChild !== view.root) messageRoot.append(view.root);
            const immediate = !shouldEnableSmoothStreaming() || shouldDrainWholeBacklog();
            if (segmentState.parkedPreview) {
                const packets = [];
                for (const { index, id, name, arguments: args } of segmentState.parkedPreview.values()) {
                    packets.push({ replace: name?.replace, parts: [{ index, id, name: name?.value }] });
                    if (args) packets.push({ replace: args.replace, parts: [{ index, arguments: args.value }] });
                }
                if (view.append(packets, false)) toolsChanged = true;
                segmentState.parkedPreview = null;
            }
            const budget = frameBudget(previews?.chars || 0, settings?.minChunkBufferSize, messageIsFinalized(messageId), immediate);
            const animate = !immediate && settings?.streamAnimationPreset !== 'none';
            if (previews?.chars && view.append(previews.take(budget), animate)) toolsChanged = true;
            if (previews?.chars) pendingDirectRenderMessages.add(messageId);
        }
        if (toolsChanged) refs.presentStreamTools?.(messageRoot);
        if (!activeTail) return true;
        contentDiv = activeTail;
        if (segmentState.activeHostedTail !== activeTail) {
            segmentState.activeHostedTail = activeTail;
            clearOwnedTimeout(segmentState.islandGateTimer);
            segmentState.islandGateTimer = null;
            segmentState.islandGate = createStreamIslandGate();
            segmentState.boundaryScanner = createStableBoundaryState();
            segmentState.sourceEpoch = {};
            resetStableBlockState(segmentState);
            segmentState.stableCutoff = 0;
            segmentState.stableCssChunks = [];
            segmentState.tailCssChunks = [];
            segmentState.scopedCssDirty = true;
            segmentState.openCode = null;
        }
    }
    const visibleTextLength = shouldEnableSmoothStreaming()
        ? Math.max(0, segmentState.visibleTextLength - frameOffset)
        : frameText.length;
    let textForRendering = frameText.slice(0, visibleTextLength);
    if (segmentState.hostedSegments && !textForRendering.trim()) return true;
    const gate = segmentState.islandGate.update(textForRendering, {
        epoch: segmentState.sourceEpoch,
        owner: contentDiv,
        now: Date.now(),
    });
    if (gate.commit || gate.delay === null) {
        clearOwnedTimeout(segmentState.islandGateTimer);
        segmentState.islandGateTimer = null;
    } else if (!segmentState.islandGateTimer) {
        segmentState.islandGateTimer = scheduleOwnedTimeout(() => {
            segmentState.islandGateTimer = null;
            if (streamSegmentStates.get(messageId) !== segmentState
                || terminalProjectingMessages.has(String(messageId))
                || !isMessageActive(messageId)) return;
            pendingDirectRenderMessages.add(messageId);
            processAndRenderSmoothChunk(messageId);
        }, gate.delay);
    }
    if (!gate.commit) return false;
    textForRendering = textForRendering.slice(0, gate.length);

    const boundary = segmentState.boundaryScanner.update(textForRendering, {
        appendEpoch: segmentState.sourceEpoch,
    });
    if (boundary.revised) {
        refs.cleanupStreamContent?.(contentDiv);
        cleanupChatMedia(contentDiv);
        contentDiv.replaceChildren();
        resetStableBlockState(segmentState);
        segmentState.stableCutoff = 0;
        segmentState.stableCssChunks = [];
        segmentState.tailCssChunks = [];
        segmentState.lastRenderedTailText = null;
        segmentState.lastRenderedTailRoot = null;
        segmentState.scopedCssScopeId = messageItem.id || null;
        segmentState.scopedCssMessageItem = messageItem;
        segmentState.scopedCssDirty = true;
        publishStreamScopedCss(segmentState, messageItem.id || null, messageItem);
    }

    // 等待首个可见 token 时，“思考中”是活动流的规范投影，不能为了建立
    // 空 stable/tail 根而清空它。切回会话及高速切换后的 reconcile 都会
    // 经过这里，因此必须在任何 innerHTML 替换之前短路。
    if (textForRendering.trim() === '') {
        let thinkingIndicator = contentDiv.querySelector('.thinking-indicator');
        if (!thinkingIndicator) {
            cleanupChatMedia(contentDiv);
            contentDiv.replaceChildren();
            thinkingIndicator = ownerDocument().createElement('span');
            thinkingIndicator.className = 'thinking-indicator';
            thinkingIndicator.append('思考中');
            const dots = ownerDocument().createElement('span');
            dots.className = 'thinking-indicator-dots';
            dots.textContent = '...';
            thinkingIndicator.appendChild(dots);
            contentDiv.appendChild(thinkingIndicator);
        }
        messageItem.classList.add('streaming', 'thinking');
        return;
    }

    messageItem.classList.add('streaming');
    messageItem.classList.remove('thinking');
    const { stableRoot, stableBlocksRoot, tailRoot } = ensureStreamingRoots(contentDiv);
    const streamMessageModel = streamMessageModels.get(messageId);
    const streamRenderOptions = {
        messageId,
        settings: refs.globalSettingsRef?.get?.(),
        messageRole: streamMessageModel?.role || 'assistant',
        depth: Number.isFinite(streamMessageModel?.depth) ? streamMessageModel.depth : 0,
        scopeId: messageItem.id || null,
        messageItem
    };

    // 切回仍在流式输出的会话时，消息 DOM 已重建而稳定区状态仍在。
    // 在计算/追加新稳定范围前恢复旧 blocks，避免只看得到新的 tail。
    restoreStableBlocksForRecreatedDom(stableBlocksRoot, segmentState, streamRenderOptions);

    if (!segmentState.hostedSegments) observeStreamSource(segmentState, textForRendering, messageItem);

    // CSS 已包含作用域选择器；重建 DOM 时仅重新提取稳定片段的 CSS，不重跑 Markdown。
    if (segmentState.scopedCssScopeId !== streamRenderOptions.scopeId
        || segmentState.scopedCssMessageItem !== messageItem) {
        segmentState.stableCssChunks = [];
        for (const record of segmentState.stableBlocks) {
            refs.processAssistantScopedHtmlContent?.(record.source, streamRenderOptions.scopeId, messageItem, {
                injectStyles: false, cssChunks: segmentState.stableCssChunks,
            });
        }
        segmentState.scopedCssScopeId = streamRenderOptions.scopeId;
        segmentState.scopedCssMessageItem = messageItem;
        segmentState.scopedCssDirty = true;
    }
    const nextStableCutoff = boundary.cutoff;

    // 移除思考指示器
    const streamingIndicator = contentDiv.querySelector('.streaming-indicator, .thinking-indicator');
    if (streamingIndicator) streamingIndicator.remove();

    if (nextStableCutoff > segmentState.stableCutoff) {
        segmentState.stableCutoff = nextStableCutoff;
        appendNewStableRange(
            stableBlocksRoot,
            segmentState,
            textForRendering,
            nextStableCutoff,
            streamRenderOptions
        );
    }

    const tailText = textForRendering.slice(segmentState.stableCutoff);
    if (tailText === segmentState.lastRenderedTailText
        && tailRoot === segmentState.lastRenderedTailRoot
        && streamRenderOptions.scopeId === segmentState.lastRenderedScopeId) {
        // 相同尾文本仍可能新增稳定 CSS，但未变时不再汇总/发布旧样式。
        publishStreamScopedCss(segmentState, streamRenderOptions.scopeId, messageItem);
        return;
    }

    const tailCssChunks = [];
    const renderTailText = typeof refs.processAssistantScopedHtmlContent === 'function'
        ? refs.processAssistantScopedHtmlContent(
            tailText,
            streamRenderOptions.scopeId,
            streamRenderOptions.messageItem,
            { injectStyles: false, cssChunks: tailCssChunks, mode: 'stream' }
        )
        : tailText;
    if (tailCssChunks.length !== segmentState.tailCssChunks.length
        || tailCssChunks.some((css, index) => css !== segmentState.tailCssChunks[index])) {
        segmentState.tailCssChunks = tailCssChunks;
        segmentState.scopedCssDirty = true;
    }
    publishStreamScopedCss(segmentState, streamRenderOptions.scopeId, messageItem);
    let openCode = null;
    let patched = false;
    const previous = segmentState.openCode;
    const parsed = parseStreamTail(renderTailText, {
        patchOpenCode(source, language) {
            openCode = { source, language, root: tailRoot, cutoff: segmentState.stableCutoff, epoch: segmentState.sourceEpoch };
            if (!previous || previous.root !== tailRoot || previous.language !== language
                || previous.cutoff !== openCode.cutoff || previous.epoch !== openCode.epoch
                || !previous.code || previous.code.parentElement?.parentElement !== tailRoot
                || previous.code.lastElementChild !== previous.last || !previous.last
                || !source.startsWith(previous.source)) return false;
            const delta = source.slice(previous.source.length);
            if (source.includes('\u0000')) return false;
            const parts = delta.split('\n');
            let line = previous.last;
            let index = Number(line.dataset.vcpStreamCodeLine);
            const oldTail = previous.source.slice(previous.source.lastIndexOf('\n') + 1);
            line.textContent = oldTail + parts[0] || '\u200b';
            const fragment = tailRoot.ownerDocument.createDocumentFragment();
            for (let i = 1; i < parts.length; i++) {
                line.dataset.vcpStreamCodeCompleted = 'true';
                line = tailRoot.ownerDocument.createElement('span');
                line.className = 'vcp-stream-code-line';
                line.dataset.vcpKey = `stream-code-line-${++index}`;
                line.dataset.vcpStreamCodeLine = String(index);
                line.textContent = parts[i] || '\u200b';
                fragment.appendChild(line);
            }
            previous.code.appendChild(fragment);
            patched = true;
            return true;
        },
    });
    const rawHtml = patched ? null : prepareChatMediaHtml(parsed, ownerDocument());

    if (!patched && refs.morphdom) {
        try {
            refs.morphdom(tailRoot, `<div>${rawHtml}</div>`, {
                childrenOnly: true,

                getNodeKey: function(node) {
                    if (!node || node.nodeType !== 1) return undefined;
                    return node.id || node.dataset?.vcpKey || node.dataset?.vcpBlockKey || undefined;
                },

                skipFromChildren: function(fromEl, toEl) {
                    return shouldSkipStreamChildren(fromEl, toEl);
                },

                onBeforeElUpdated: function(fromEl, toEl) {
                // 跳过相同节点
                if (fromEl.isEqualNode(toEl)) {
                    return false;
                }

                preserveDynamicStreamState(fromEl, toEl);

                // 跳过已完成后处理或需要保留内部状态的复杂块，避免流式尾部 diff 反复重写子树。
                if (shouldPreserveStreamElement(fromEl, toEl)) {
                    return false;
                }

                // 🟢 关键修复：保留正在进行的动画类，防止 morphdom 在下一帧将其移除
                // 因为 toEl 是从 marked 重新生成的，不包含这些动态添加的动画类
                if (fromEl.classList.contains('vcp-stream-element-fade-in')) {
                    toEl.classList.add('vcp-stream-element-fade-in');
                }
                if (fromEl.classList.contains('vcp-stream-content-pulse')) {
                    toEl.classList.add('vcp-stream-content-pulse');
                }

                // 🟢 检测块级元素的显著内容增长
                if (STREAM_BLOCK_TAG_REGEX.test(fromEl.tagName)
                    && (!toEl.children.length || toEl.tagName === 'P' || toEl.tagName === 'LI')) {
                    const oldLength = elementContentLengthCache.get(fromEl) ?? fromEl.textContent.length;
                    const newLength = toEl.textContent.length;
                    const lengthDiff = newLength - oldLength;

                    // 如果内容增长超过阈值（比如20个字符），触发微动画
                    if (lengthDiff > 20) {
                        // 使用脉冲动画而不是滑入动画
                        fromEl.classList.add('vcp-stream-content-pulse');
                        scheduleOwnedTimeout(() => {
                            fromEl.classList.remove('vcp-stream-content-pulse');
                        }, 300);
                    }

                    // 更新缓存
                    elementContentLengthCache.set(fromEl, newLength);
                }

                // 🟢 保留按钮状态
                if (fromEl.tagName === 'BUTTON' && fromEl.dataset.vcpInteractive === 'true') {
                    if (fromEl.disabled) {
                        toEl.disabled = true;
                        toEl.style.opacity = fromEl.style.opacity;
                        toEl.textContent = fromEl.textContent; // 保留"✓"标记
                    }
                }

                // 🟢 保留媒体播放状态
                if ((fromEl.tagName === 'VIDEO' || fromEl.tagName === 'AUDIO') && !fromEl.paused) {
                    return false; // 不更新正在播放的媒体
                }

                // 🟢 保留输入焦点
                if (fromEl === ownerDocument()?.activeElement) {
                    scheduleAnimationFrame(() => toEl.focus());
                }

                // 🟢 简化图片逻辑：只保留状态，不再做 URL 对比
                if (fromEl.tagName === 'IMG') {
                    // 保留加载状态标记
                    if (fromEl.dataset.emoticonHandlerAttached) {
                        toEl.dataset.emoticonHandlerAttached = 'true';
                    }
                    if (fromEl.dataset.emoticonFixAttempted) {
                        toEl.dataset.emoticonFixAttempted = 'true';
                    }

                    // 保留事件处理器
                    if (fromEl.onerror && !toEl.onerror) {
                        toEl.onerror = fromEl.onerror;
                    }
                    if (fromEl.onload && !toEl.onload) {
                        toEl.onload = fromEl.onload;
                    }

                    // 保留可见性状态
                    if (fromEl.style.visibility) {
                        toEl.style.visibility = fromEl.style.visibility;
                    }

                    // 🟢 如果图片已成功加载，不要更新它
                    if (fromEl.complete && fromEl.naturalWidth > 0) {
                        return false;
                    }
                }

                return true;
            },

            onBeforeNodeDiscarded: function(node) {
                // 防止删除标记为永久保留的元素
                if (node.classList?.contains('keep-alive')) {
                    return false;
                }
                cleanupChatMedia(node);
                return true;
            },

            onNodeAdded: function(node) {
                // 新块级节点使用当前全局动效预设；关闭动效时不创建动画层。
                if (node.nodeType === 1 && STREAM_BLOCK_TAG_REGEX.test(node.tagName)) {
                    const animationSettings = refs.globalSettingsRef?.get?.() || {};
                    const animationPreset = animationSettings.streamAnimationPreset || 'slide-left';
                    const rawDuration = Number(animationSettings.streamAnimationDurationMs);
                    const animationDuration = Number.isFinite(rawDuration)
                        ? Math.min(2000, Math.max(100, rawDuration))
                        : 500;

                    if (animationPreset !== 'none') {
                        node.classList.add('vcp-stream-element-fade-in');

                        // 清理时间跟随设置时长，额外保留一帧级缓冲供 morphdom 继承动态类。
                        scheduleOwnedTimeout(() => {
                            node?.classList?.remove('vcp-stream-element-fade-in');
                        }, animationDuration + 100);
                    }

                    // 初始化长度缓存用于后续的脉冲检测。
                    if (!node.children.length || node.tagName === 'P' || node.tagName === 'LI') {
                        elementContentLengthCache.set(node, node.textContent.length);
                    }
                }
                return node;
            }
        });
        } catch (error) {
            // 增量 diff 失败时不能只等待下一 chunk：当前帧的 dirty 标记已经被消费，
            // 而工具请求后端可能长时间等待回执，不会继续产生可触发重绘的新文本。
            // 直接使用同一份已经过流式隔离/HTML 封印的 rawHtml 重建 tail，
            // 保证首块为 TOOL_REQUEST 时不会保持空白直到导航或终态。
            cleanupChatMedia(tailRoot);
            tailRoot.innerHTML = rawHtml;
            console.debug('[StreamManager] morphdom rejected a stream frame; replaced the sealed tail directly.', error);
        }
    } else if (!patched) {
        cleanupChatMedia(tailRoot);
        tailRoot.innerHTML = rawHtml;
    }

    if (openCode) {
        openCode.code = patched ? previous.code : tailRoot.querySelector(':scope > pre.vcp-stream-code-block > code.vcp-stream-code-lines');
        openCode.last = openCode.code?.lastElementChild;
    }
    segmentState.openCode = openCode;
    if (!patched) processStreamTailImages(tailRoot);
    decorateStreamingCodeLines(tailRoot);
    segmentState.lastTailText = tailText;
    segmentState.lastRenderedTailText = tailText;
    segmentState.lastRenderedTailRoot = tailRoot;
    segmentState.lastRenderedScopeId = streamRenderOptions.scopeId;
}

/**
 * 🟢 节流版本的滚动函数
 */
function throttledScrollToBottom(messageId) {
    if (scrollThrottleTimers.has(messageId)) {
        return; // 节流期间，跳过
    }

    refs.uiHelper.scrollToBottom();

    const timerId = scheduleOwnedTimeout(() => {
        scrollThrottleTimers.delete(messageId);
    }, SCROLL_THROTTLE_MS);

    scrollThrottleTimers.set(messageId, timerId);
}

// Only retain the unplayed suffix. Replacement is per field, not per packet.
function foldParkedPreview(state, packet) {
    const slots = state.parkedPreview ??= new Map();
    for (const part of packet.parts) {
        const index = part?.index;
        if (!Number.isSafeInteger(index) || index < 0 || index >= 1024) continue;
        const slot = slots.get(index) ?? { index };
        if (part.id) slot.id = part.id;
        for (const key of ['name', 'arguments']) {
            if (typeof part[key] !== 'string') continue;
            if (packet.replace) slot[key] = { replace: true, value: part[key] };
            else (slot[key] ??= { replace: false, value: '' }).value += part[key];
        }
        slots.set(index, slot);
    }
}

function parkPlayback(messageId, state) {
    const queue = streamingChunkQueues.get(messageId);
    if (queue) queue.length = 0;
    state.queuedChars = 0;
    state.visibleTextLength = (accumulatedStreamText.get(messageId) || '').length;
    if (state.previewQueue) {
        for (const packet of state.previewQueue.take(Infinity)) foldParkedPreview(state, packet);
        state.previewQueue = null;
    }
    clearOwnedTimeout(state.islandGateTimer);
    state.islandGateTimer = null;
    pendingDirectRenderMessages.delete(messageId);
    if (!streamingTimers.delete(messageId)) return;
    if (!streamingTimers.size && globalRenderLoopFrameHandle !== null) {
        cancelScheduledAnimationFrame(globalRenderLoopFrameHandle);
        globalRenderLoopFrameHandle = null;
        globalRenderLoopRunning = false;
    }
    onFrameActivityChanged?.();
}

/** 离屏冻结只停画面：文本、工具段和工程观察照常；重新接近视口时一次追平。 */
function freezePlayback(messageId, state) {
    if (!streamViewport) return false;
    const messageItem = getCachedMessageDom(messageId)?.messageItem;
    if (!messageItem || messageItem.classList.contains('thinking')) return false;
    // 等级属于节点而不是消息：气泡重建后先绑定新节点，并至少完整画一次。
    if (streamViewport.observe(messageId, messageItem)) pendingDirectRenderMessages.add(messageId);
    if (streamViewport.tier(messageId) !== 2) return false;
    parkPlayback(messageId, state);
    state.frozen = true;
    ensureStreamMessageAtFinalFloor(messageItem);
    if (!observeStreamSource(state, accumulatedStreamText.get(messageId) || '', messageItem) && !state.observeTimer) {
        // 离屏没有后续帧来补上被节流的最后一段，例如工具开始等待时。
        state.observeTimer = scheduleOwnedTimeout(() => {
            state.observeTimer = null;
            if (state.frozen && streamSegmentStates.get(messageId) === state
                && !terminalProjectingMessages.has(String(messageId))) freezePlayback(messageId, state);
        }, SOURCE_OBSERVE_INTERVAL_MS);
    }
    return true;
}

function thawPlayback(messageId) {
    const state = streamSegmentStates.get(messageId);
    if (!state?.frozen || !isMessageActive(messageId) || terminalProjectingMessages.has(String(messageId))) return;
    state.frozen = false;
    pendingDirectRenderMessages.add(messageId);
    wakeStreamFrames(messageId);
}

/** 工程话题观察独立于 CSS 提取，普通 HTML 不再触发全量保护/AST 扫描。 */
function observeStreamSource(state, text, messageItem) {
    const now = Date.now();
    if (state.observedMessageItem === messageItem && !state.hostedObservationDirty
        && now - (state.sourceObservedAt || 0) < SOURCE_OBSERVE_INTERVAL_MS) return false;
    state.observedMessageItem = messageItem;
    state.sourceObservedAt = now;
    state.hostedObservationDirty = false;
    if (state.hostedSegments) refs.observeStreamSource?.(text, messageItem, state.hostedSegments);
    else refs.observeStreamSource?.(text, messageItem);
    return true;
}

function commitScrollFollow(snapshot) {
    refs.uiHelper.scrollToBottom({ force: true, immediate: true, expectedGeneration: snapshot.generation });
}

// batch：同一帧里先渲染完所有消息，再统一读一次高度、滚一次，避免每条消息各触发一次排版。
function processAndRenderSmoothChunk(messageId, batch = null) {
    const queue = streamingChunkQueues.get(messageId);
    const segmentState = getOrCreateStreamSegmentState(messageId);
    if (!isMessageForCurrentView(messageContextMap.get(messageId))) return parkPlayback(messageId, segmentState);
    if (freezePlayback(messageId, segmentState)) return;
    let shouldRender = false;

    if (queue && queue.length > 0) {
        const drainTarget = frameBudget(segmentState.queuedChars, refs.globalSettingsRef.get()?.minChunkBufferSize,
            messageIsFinalized(messageId), shouldDrainWholeBacklog());

        // 自适应排空：队列越深，每帧消费越多；finalize 后加速追平，避免剩余文本瞬移。
        // 使用 head 批量 splice，避免逐项 shift 导致数组反复搬移。
        let processedChars = 0;
        let consumedChunks = 0;
        while (consumedChunks < queue.length && processedChars < drainTarget) {
            processedChars += queue[consumedChunks].length;
            consumedChunks += 1;
        }
        if (consumedChunks > 0) queue.splice(0, consumedChunks);
        segmentState.queuedChars = Math.max(0, segmentState.queuedChars - processedChars);
        segmentState.visibleTextLength += processedChars;

        shouldRender = true;
    }

    if (pendingDirectRenderMessages.has(messageId)) {
        pendingDirectRenderMessages.delete(messageId);
        shouldRender = true;
    }

    if (!shouldRender) return;

    // Capture bottom-follow before the DOM mutation. Measuring only after the
    // tail grows confuses a large stream frame with deliberate user scrolling.
    const context = messageContextMap.get(messageId);
    const isForCurrentView = isMessageForCurrentView(context);
    const scrollFollowSnapshot = isForCurrentView
        ? batch?.follow ?? refs.uiHelper.captureChatScrollFollow?.()
        : null;
    if (batch) batch.follow = scrollFollowSnapshot;

    // Render the current state of the accumulated text using our lightweight method.
    const rendered = renderStreamFrame(messageId);

    if (rendered !== false && isForCurrentView && scrollFollowSnapshot?.followBottom) {
        if (batch) batch.scroll = true;
        else commitScrollFollow(scrollFollowSnapshot);
    }
}

function isStreamFrameParked(messageId) {
    if (disposed || !activeStreamingMessages.has(messageId) || terminalProjectingMessages.has(String(messageId))
        || streamingTimers.has(messageId)) return false;
    const segment = streamSegmentStates.get(messageId);
    // No scheduled frame before the first content is not a parked stream.
    return Boolean(segment?.visibleTextLength || segment?.hostedSegments?.length);
}

function wakeStreamFrames(messageId) {
    if (streamingTimers.has(messageId)) return;
    streamingTimers.set(messageId, true);
    startGlobalRenderLoop();
    onFrameActivityChanged?.();
}

function renderChunkDirectlyToDOM(messageId, textToAppend) {
    // 非平滑流式不再每个网络 chunk 立即渲染；只标记为 dirty，由全局 rAF 循环按 TARGET_FPS 合帧。
    const segmentState = getOrCreateStreamSegmentState(messageId);
    segmentState.visibleTextLength = (accumulatedStreamText.get(messageId) || '').length;
    pendingDirectRenderMessages.add(messageId);
    wakeStreamFrames(messageId);
}

function conversationIdentityMatches(context, identity = {}) {
    if (!context || !identity) return false;
    const itemType = context.isGroupMessage ? 'group' : 'agent';
    const itemId = context.isGroupMessage ? context.groupId : context.agentId;
    return itemType === identity.itemType
        && itemId === identity.itemId
        && context.topicId === identity.topicId;
}

async function startStreamingMessage(message, passedMessageItem = null) {
    if (disposed) return null;
    const messageId = message.id;
    const streamOperationId = message.streamOperationId || message.context?.streamOperationId || null;
    const previousRuntimeKey = messageRuntimeKeys.get(String(messageId));
    const nextRuntimeKey = streamOperationId ? `${streamOperationId}::${messageId}` : String(messageId);
    const stillOwnsOperation = () => (
        !disposed && messageRuntimeKeys.get(String(messageId)) === nextRuntimeKey
    );
    if (previousRuntimeKey && previousRuntimeKey !== nextRuntimeKey) {
        // Keep the old key active while discardStreamingMessage clears every
        // operation-owned map; only then publish the retry's new owner key.
        discardStreamingMessage(messageId);
    }
    messageRuntimeKeys.set(String(messageId), nextRuntimeKey);
    const floor = streamSegmentStates.get(messageId)?.floor ?? ++floorSequence;

    // 🟢 修复：如果消息已在处理中，且 isThinking 状态没变，直接返回现有状态
    const currentStatus = messageInitializationStatus.get(messageId);
    const cached = getCachedMessageDom(messageId);
    const isCurrentlyThinking = cached?.messageItem?.classList.contains('thinking');

    if ((currentStatus === 'pending' || currentStatus === 'ready') && cached
        && (isCurrentlyThinking === !!message.isThinking)) {
        console.debug(`[StreamManager] Message ${messageId} already initialized (${currentStatus}) with same thinking state, skipping re-init`);
        return cached?.messageItem || null;
    }

    // Store the context for this message - ensure proper context structure
    const context = {
        agentId: message.agentId || message.context?.agentId || (message.isGroupMessage ? undefined : refs.currentSelectedItemRef.get()?.id),
        groupId: message.groupId || message.context?.groupId || (message.isGroupMessage ? refs.currentSelectedItemRef.get()?.id : undefined),
        topicId: message.topicId || message.context?.topicId || refs.currentTopicIdRef.get(),
        isGroupMessage: message.isGroupMessage || message.context?.isGroupMessage || false,
        agentName: message.name || message.context?.agentName,
        admissionToken: message.admissionToken || message.context?.admissionToken,
        avatarUrl: message.avatarUrl || message.context?.avatarUrl,
        avatarColor: message.avatarColor || message.context?.avatarColor,
        streamOperationId,
    };

    // Validate context
    if (!context.topicId || (!context.agentId && !context.groupId)) {
        console.error(`[StreamManager] Invalid context for message ${messageId}`, context);
        return null;
    }

    messageContextMap.set(messageId, context);
    streamMessageModels.set(messageId, {
        ...message,
        id: messageId,
        agentId: context.agentId,
        groupId: context.groupId,
        topicId: context.topicId,
        isGroupMessage: context.isGroupMessage,
        streamOperationId,
    });

    // 🟢 关键修复：如果消息已经初始化过，不要重新设为 pending，避免阻塞后续 chunk
    if (!currentStatus || currentStatus === 'finalized') {
        messageInitializationStatus.set(messageId, 'pending');
    }

    activeStreamingMessages.set(messageId, context);

    const { chatMessagesDiv, electronAPI, uiHelper } = refs;
    const nextViewSignature = getCurrentViewSignature();
    if (currentViewSignature !== nextViewSignature) {
        currentViewSignature = nextViewSignature;
        viewContextCache.clear();
    }
    const isForCurrentView = isMessageForCurrentView(context);
    const shouldProjectToDom = isForCurrentView;
    // 🟢 缓存视图检查结果
    viewContextCache.set(messageId, shouldProjectToDom);

    try {
        await refs.transientStreamHistory.prepare(message, context, { visible: isForCurrentView });
    } catch (error) {
        console.error(`[StreamManager] Could not prepare transient history for ${messageId}`, context, error);
        if (stillOwnsOperation()) discardStreamingMessage(messageId);
        return null;
    }
    // 同消息重试可能在历史读取期间替换 operation。旧初始化恢复后不得写入新 operation 的动态键空间。
    if (!stillOwnsOperation()) return null;

    // Only manipulate DOM for current view
    let messageItem = null;
    if (shouldProjectToDom && isMessageForCurrentView(context)) {
        messageItem = passedMessageItem || chatMessagesDiv.querySelector(`.message-item[data-message-id="${message.id}"]`);
        if (!messageItem) {
            const placeholderMessage = {
                ...message,
                content: message.content || '思考中', // Show thinking text initially
                isThinking: true, // Mark as thinking
                timestamp: message.timestamp || Date.now(),
                isGroupMessage: message.isGroupMessage || false
            };
            try {
                messageItem = await (refs.chatDomRenderer
                    ? refs.chatDomRenderer.renderMessage(placeholderMessage, false)
                    : refs.renderMessage(placeholderMessage, false));
            } catch (error) {
                if (stillOwnsOperation()) discardStreamingMessage(messageId);
                console.error(`[StreamManager] Placeholder render failed for ${messageId}:`, error);
                return null;
            }
            if (!stillOwnsOperation()) return null;
            if (!messageItem) {
                console.error(`[StreamManager] Failed to render message item for ${message.id}`);
                discardStreamingMessage(messageId);
                return null;
            }
        }
        // 流所有权建立后保持准确的等待态。首个可见 token 到达时，
        // renderStreamFrame 才会原子移除 thinking 并建立 stable/tail 根。
        if (messageItem && messageItem.classList) {
            streamFloors.set(messageItem, floor);
            messageItem.classList.add('streaming');
            const initialVisibleText = accumulatedStreamText.get(messageId) || '';
            messageItem.classList.toggle('thinking', initialVisibleText.trim() === '');
            const contentDiv = messageItem.querySelector('.md-content');
            if (contentDiv) messageDomCache.set(messageId, { messageItem, contentDiv });
        }
    }

    // Initialize streaming state
    if (shouldEnableSmoothStreaming()) {
        if (!streamingChunkQueues.has(messageId)) {
            streamingChunkQueues.set(messageId, []);
        }
    }

    // 🟢 使用更明确的覆盖逻辑
    const existingText = accumulatedStreamText.get(messageId);
    const shouldSkipGroupThinkingSeed = context.isGroupMessage === true && message.isThinking === true;
    const newText = shouldSkipGroupThinkingSeed ? '' : (message.content || '');
    const shouldOverwrite = !existingText
        || existingText === '思考中'
        || newText.length > existingText.length;

    const initialSegmentState = getOrCreateStreamSegmentState(messageId);
    initialSegmentState.floor = floor;
    if (shouldOverwrite) {
        accumulatedStreamText.set(messageId, newText);
        initialSegmentState.sourceEpoch = {};
    }
    if (!shouldEnableSmoothStreaming()) {
        initialSegmentState.visibleTextLength = (accumulatedStreamText.get(messageId) || '').length;
    } else if (initialSegmentState.visibleTextLength === 0 && newText) {
        // 初始化种子属于已展示内容，不应重新进入平滑队列。
        initialSegmentState.visibleTextLength = newText.length;
    }

    // Initialization is complete, message is ready to process chunks.
    // 如果 end/error 事件在异步初始化期间已经到达，不能把状态从 finalized 回退到 ready。
    if (messageInitializationStatus.get(messageId) !== 'finalized') {
        messageInitializationStatus.set(messageId, 'ready');
    }

    // Process any chunks that were pre-buffered during initialization.
    const bufferedChunks = preBufferedChunks.get(messageId);
    if (bufferedChunks && bufferedChunks.length > 0 && messageInitializationStatus.get(messageId) === 'ready') {
        console.debug(`[StreamManager] Processing ${bufferedChunks.length} pre-buffered chunks for message ${messageId}`);
        for (const chunkData of bufferedChunks) {
            appendStreamChunk(messageId, chunkData.chunk, chunkData.context, chunkData.streamOperationId);
        }
        preBufferedChunks.delete(messageId);
    }

    const initializationWaiters = messageInitializationWaiters.get(messageId) || [];
    messageInitializationWaiters.delete(messageId);
    initializationWaiters.forEach(resolve => resolve(true));

    if (shouldProjectToDom && isMessageForCurrentView(context)) {
        // 如果从思考转为非思考，立即触发一次渲染以清理占位符
        if (!message.isThinking && isCurrentlyThinking) {
            renderStreamFrame(messageId);
        }
        uiHelper.scrollToBottom();
    }

    return messageItem;
}

// 🟢 全局渲染循环（替代每个消息一个 interval）
let lastFrameTime = 0;
const TARGET_FPS = 30; // 流式渲染30fps足够
const FRAME_INTERVAL = 1000 / TARGET_FPS;

function startGlobalRenderLoop() {
    if (globalRenderLoopRunning) return;

    globalRenderLoopRunning = true;
    frameRound = [];
    // Keep the last paint timestamp across short parks: frequent wakeups
    // still share one FPS budget, while a long tool wait renders immediately.

    const scheduleNextRenderLoopFrame = () => {
        globalRenderLoopFrameHandle = scheduleAnimationFrame((timestamp) => {
            globalRenderLoopFrameHandle = null;
            renderLoop(timestamp);
        });
    };

    function renderLoop(currentTime) {
        if (streamingTimers.size === 0) {
            globalRenderLoopRunning = false;
            globalRenderLoopFrameHandle = null;
            return;
        }

        // 🟢 帧率限制
        if (!currentTime) { // Fallback for browsers that don't pass currentTime
            currentTime = performance.now();
        }
        if (!frameRound.length) {
            // Only the very first paint has no preceding frame to throttle against.
            const elapsed = lastFrameTime ? currentTime - lastFrameTime : FRAME_INTERVAL;
            if (elapsed < FRAME_INTERVAL) {
                scheduleNextRenderLoopFrame();
                return;
            }

            lastFrameTime = currentTime - (elapsed % FRAME_INTERVAL); // More accurate timing
            frameRound = [...streamingTimers.keys()];
            if (streamViewport) {
                const tiers = new Map(frameRound.map(id => [id, streamViewport.tier(id)]));
                frameRound.sort((a, b) => tiers.get(a) - tiers.get(b));
            }
        }

        // 每帧至少推进一条，超出预算的留到下一帧接着走；一轮走完才开新一轮，谁都不会被饿死。
        // 隐藏页面靠被节流的定时器推进，每次都走完整轮。
        const win = ownerWindow();
        const budget = viewportScheduling && !documentIsHidden() ? claimStreamFrame(win, currentTime) : null;
        const batch = { follow: null, scroll: false };
        while (frameRound.length) {
            const messageId = frameRound.shift();
            if (!streamingTimers.has(messageId)) continue;
            if (terminalProjectingMessages.has(String(messageId))) {
                streamingTimers.delete(messageId);
                continue;
            }
            const startedAt = frameTimestamp(win);
            try {
                processAndRenderSmoothChunk(messageId, batch);
            } catch (error) {
                // Pause this writer until new input. Do not spin on a bad frame
                // or block unrelated streams; terminal still has the full text.
                streamingTimers.delete(messageId);
                console.error(`[StreamManager] Failed to render frame for ${messageId}:`, error);
            }

            if (streamingTimers.has(messageId) && !streamingChunkQueues.get(messageId)?.length && !pendingDirectRenderMessages.has(messageId)) {
                // A tool wait is idle, not terminal. Preserve the empty smooth
                // queue, operation identity, DOM and visible prefix for wakeup.
                streamingTimers.delete(messageId);
                onFrameActivityChanged?.();
            }
            budget?.spend(frameTimestamp(win) - startedAt);
            if (budget?.exhausted) break;
        }
        if (batch.scroll) commitScrollFollow(batch.follow);

        if (streamingTimers.size) scheduleNextRenderLoopFrame();
        else globalRenderLoopRunning = false;
    }

    scheduleNextRenderLoopFrame();
}

/**
 * 🟢 智能分块策略：按语义单位（词/短语）拆分，而非字符
 */
function intelligentChunkSplit(text) {
    const MIN_SPLIT_SIZE = 20;
    const MAX_CHUNK_SIZE = 10; // 每个语义块最大字符数

    if (text.length < MIN_SPLIT_SIZE) {
        return [text];
    }

    const regex = /[\u4e00-\u9fa5]+|[a-zA-Z0-9]+|[^\u4e00-\u9fa5a-zA-Z0-9\s]+|\s+/g;

    // 单遍扫描并直接合并，避免 matchAll 先展开完整匹配数组。
    const chunks = [];
    let currentChunk = '';
    let match;
    while ((match = regex.exec(text)) !== null) {
        const unit = match[0];
        if (currentChunk.length + unit.length > MAX_CHUNK_SIZE) {
            if (currentChunk) chunks.push(currentChunk);
            currentChunk = unit;
        } else {
            currentChunk += unit;
        }
    }

    if (currentChunk) chunks.push(currentChunk);

    return chunks;
}

// 新 chunk 之前回看的字符数，用于捕获被网络分片切开的起止标记。
const TOOL_RESULT_MARKER_OVERLAP = Math.max(TOOL_RESULT_START.length, TOOL_RESULT_END.length) - 1;

/**
 * 增量追踪工具结果区间，返回本 chunk 是否落在某个工具结果内（含开启与闭合它的 chunk）。
 * 工具结果可能被后端分成多个网络写入，尾片可能很小；只看单块长度或单块是否含起始标记，
 * 会让尾片重新进入匀速队列。每次只扫描新增文本及标记长度的回看窗口，整体 O(n)。
 *
 * 嵌套感知（与 findToolResultEnd 同一规则）：起始标记深度 +1，结束标记深度 -1，
 * 深度回到 0 才离开区间；深度为 0 时的孤立结束标记忽略。
 */
function trackToolResultRegion(messageId, accumulatedText, chunkLength) {
    const segmentState = getOrCreateStreamSegmentState(messageId);
    const previousLength = accumulatedText.length - chunkLength;
    let touched = segmentState.toolResultDepth > 0;
    // 回看窗口捕获跨分片的标记；已计数的标记末尾之前不再扫描，避免重复计数。
    let cursor = Math.max(0, segmentState.toolResultScannedTo, previousLength - TOOL_RESULT_MARKER_OVERLAP);

    while (cursor < accumulatedText.length) {
        const nextStart = accumulatedText.indexOf(TOOL_RESULT_START, cursor);
        const nextEnd = segmentState.toolResultDepth > 0
            ? accumulatedText.indexOf(TOOL_RESULT_END, cursor)
            : -1;
        if (nextStart === -1 && nextEnd === -1) break;

        if (nextStart !== -1 && (nextEnd === -1 || nextStart < nextEnd)) {
            segmentState.toolResultDepth += 1;
            touched = true;
            cursor = nextStart + TOOL_RESULT_START.length;
        } else {
            segmentState.toolResultDepth -= 1;
            cursor = nextEnd + TOOL_RESULT_END.length;
        }
        segmentState.toolResultScannedTo = cursor;
    }

    return touched;
}

/**
 * 判断一个网络 chunk 是否应绕过匀速队列整块投影。
 * - 工具结果区间内的 chunk：工具结果由后端一次性拼接，不是模型逐 token 生成。
 * - 超大块：后端注入或上游批量缓冲，按字符匀速播放没有意义。
 * 区间追踪必须对每个 chunk 都执行，不能被长度判断短路，否则会漏记起始标记。
 */
function shouldBypassSmoothQueue(messageId, textToAppend, accumulatedText) {
    if (collectToolBatchRanges(textToAppend).length > 0) {
        const state = getOrCreateStreamSegmentState(messageId);
        state.toolResultDepth = 0;
        state.toolResultScannedTo = accumulatedText.length;
        return true;
    }
    const touchesToolResult = trackToolResultRegion(messageId, accumulatedText, textToAppend.length);
    return touchesToolResult || textToAppend.length >= SMOOTH_STREAM_BURST_CHUNK_CHARS;
}

/**
 * 突发块到达时，把队列中尚未展示的前文与该块一起立即追平。
 * 必须连同前文一起推进 visibleTextLength，否则可见前缀会跳过前文、破坏文本顺序。
 * 实际场景中工具执行存在等待间隙，前文队列此时通常已排空。
 */
function flushSmoothQueueForBurst(messageId, queue) {
    const segmentState = getOrCreateStreamSegmentState(messageId);
    queue.length = 0;
    segmentState.queuedChars = 0;
    segmentState.visibleTextLength = (accumulatedStreamText.get(messageId) || '').length;
    // 由全局 rAF 循环在下一帧渲染，沿用 processAndRenderSmoothChunk 的滚动跟随逻辑。
    pendingDirectRenderMessages.add(messageId);
}

/**
 * VCPdesktop 流式推送处理器
 * 在token流中拦截 <<<[DESKTOP_PUSH]>>> 语法，实时转发到桌面画布
 *
 * 工具调用结果块 ([[VCP调用结果信息汇总:...VCP调用结果结束]]) 优先级高于推送语法：
 * 工具读取的文件/网页可能恰好包含推送标签，它们只是数据，不能真的推送到桌面。
 * desktopPushConsumer 以滑动窗口追踪工具结果区间（可跨网络分片），区间内不识别推送标签。
 * 两种标记首字符不同（`[` vs `<`），不会与推送标签前缀缓冲产生字符竞争。
 */
function processDesktopPushToken(messageId, textToAppend) {
    return desktopPushConsumer?.processToken(messageId, textToAppend) ?? textToAppend;
}

/** Releases the Desktop canvas state owned by one stream message. */
function cleanupDesktopPushState(messageId) {
    desktopPushConsumer?.cleanupMessage(messageId);
}

function appendStreamChunk(messageId, chunkData, context, streamOperationId = null) {
    if (disposed) return false;
    const publishedRuntimeKey = messageRuntimeKeys.get(String(messageId));
    const incomingRuntimeKey = streamOperationId
        ? `${streamOperationId}::${messageId}`
        : String(messageId);
    // 必须在预缓冲之前验证生产者；否则旧 operation 的迟到块会进入新重试的缓冲区。
    if (streamOperationId && publishedRuntimeKey && publishedRuntimeKey !== incomingRuntimeKey) {
        return false;
    }
    const initStatus = messageInitializationStatus.get(messageId);

    if (!initStatus || initStatus === 'pending') {
        if (!preBufferedChunks.has(messageId)) {
            preBufferedChunks.set(messageId, []);
            // 只在第一次创建缓冲区时打印日志
            console.debug(`[StreamManager] Started pre-buffering for message ${messageId}`);
        }
        const buffer = preBufferedChunks.get(messageId);
        buffer.push({ chunk: chunkData, context, streamOperationId });

        // 防止缓冲区无限增长 - 如果超过1000个chunks，可能有问题
        if (buffer.length > 1000) {
            console.warn(`[StreamManager] Pre-buffer overflow for ${messageId}, discarding old chunks.`);
            buffer.splice(0, buffer.length - 1000); // 只保留最新1000个
            return;
        }
        return;
    }

    if (initStatus === 'finalized') {
        console.warn(`[StreamManager] Received chunk for already finalized message ${messageId}. Ignoring.`);
        return;
    }

    const activeContext = messageContextMap.get(messageId);
    if (streamOperationId && activeContext?.streamOperationId && activeContext.streamOperationId !== streamOperationId) return false;
    const hostedCalls = chunkData?.vcpHostedToolCalls;
    const preview = chunkData?.vcpFcPreview;
    if (preview !== undefined || (Array.isArray(hostedCalls) && hostedCalls.length)) {
        const state = getOrCreateStreamSegmentState(messageId);
        if (preview) {
            const text = accumulatedStreamText.get(messageId);
            state.hostedSegments ??= text ? [{ content: text }] : [];
            if (!isMessageForCurrentView(activeContext)) {
                parkPlayback(messageId, state);
                foldParkedPreview(state, preview);
                return;
            }
            (state.previewQueue ??= createPreviewQueue()).push(preview);
            pendingDirectRenderMessages.add(messageId);
            wakeStreamFrames(messageId);
            return;
        }
        state.parkedPreview = null;
        const visible = isMessageForCurrentView(activeContext);
        if (!visible) parkPlayback(messageId, state);
        if (preview === null) state.previewView?.root.remove();
        else if (state.previewView) {
            (state.liveBatches ??= new Map()).set(hostedCalls, state.previewView);
        }
        state.previewView = null;
        state.previewQueue = null;
        if (preview === null) return;
        const text = accumulatedStreamText.get(messageId);
        state.hostedSegments ??= text ? [{ content: text }] : [];
        state.hostedSegments.push({ tool_calls: hostedCalls });
        state.hostedObservationDirty = true;
        const queue = streamingChunkQueues.get(messageId);
        if (queue) queue.length = 0;
        state.queuedChars = 0;
        if (visible) renderChunkDirectlyToDOM(messageId);
        return;
    }
    // Extract text from chunk
    // 如果检测到 JSON 解析错误，直接过滤掉，不显示给用户
    if (chunkData?.error === 'json_parse_error') {
        console.warn(`[StreamManager] 过滤掉 JSON 解析错误的 chunk for messageId: ${messageId}`, chunkData.raw);
        return;
    }

    let textToAppend = contentRuntime
        ? contentRuntime.extractChunkText(chunkData)
        : '';

    if (!textToAppend) return;

    // --- VCPdesktop 流式推送拦截 ---
    // 在累积到 accumulatedStreamText 之前，先过滤桌面推送语法
    // 返回不属于推送块的正常文本（推送块内容被拦截转发到桌面画布）
    textToAppend = processDesktopPushToken(messageId, textToAppend);

    // Always maintain accumulated text（只累积正常文本，推送块内容不进入聊天气泡）
    // 但开始/结束标签本身会被累积（用于transformSpecialBlocks的转义封印显示占位符）
    let currentAccumulated = accumulatedStreamText.get(messageId) || "";
    currentAccumulated += textToAppend; // 保留完整文本用于最终渲染
    accumulatedStreamText.set(messageId, currentAccumulated);
    const hostedState = streamSegmentStates.get(messageId);
    if (hostedState?.hostedSegments) {
        hostedState.hostedSegments = appendAssistantSegmentText(hostedState.hostedSegments, textToAppend);
    }
    if (!isMessageForCurrentView(activeContext)) {
        // Keep the tool-region cursor valid across a view change mid-receipt.
        if (shouldEnableSmoothStreaming()) shouldBypassSmoothQueue(messageId, textToAppend, currentAccumulated);
        parkPlayback(messageId, getOrCreateStreamSegmentState(messageId));
        return;
    }
    if (hostedState?.hostedSegments) {
        // A single network chunk can close a receipt AND begin ordinary prose.
        // Catch up only through the atomic boundary, then enqueue the remainder.
        const tail = hostedState.hostedSegments.at(-1);
        const queue = streamingChunkQueues.get(messageId);
        if (queue && tail.receipt) {
            flushSmoothQueueForBurst(messageId, queue);
            hostedState.toolResultDepth = 0;
            hostedState.toolResultScannedTo = currentAccumulated.length;
            renderChunkDirectlyToDOM(messageId);
            return;
        }
        if (queue && hostedState.hostedSegments.at(-2)?.receipt && tail.content.length < textToAppend.length) {
            queue.length = 0;
            hostedState.queuedChars = 0;
            hostedState.visibleTextLength = currentAccumulated.length - tail.content.length;
            hostedState.toolResultDepth = 0;
            hostedState.toolResultScannedTo = hostedState.visibleTextLength;
            pendingDirectRenderMessages.add(messageId);
            textToAppend = tail.content;
        }
    }

    // Update context if provided
    if (context) {
        const storedContext = messageContextMap.get(messageId);
        if (storedContext) {
            if (context.agentName) storedContext.agentName = context.agentName;
            if (context.agentId) storedContext.agentId = context.agentId;
            messageContextMap.set(messageId, storedContext);
        }
    }

    if (shouldEnableSmoothStreaming()) {
        const queue = streamingChunkQueues.get(messageId);
        if (!queue) {
            renderChunkDirectlyToDOM(messageId, textToAppend);
            return;
        }

        if (shouldBypassSmoothQueue(messageId, textToAppend, currentAccumulated)) {
            // 超大块 / 工具结果：整块一次性投影，不切片匀速播放。
            flushSmoothQueueForBurst(messageId, queue);
        } else {
            // 🟢 智能分块
            const semanticChunks = intelligentChunkSplit(textToAppend);
            const segmentState = getOrCreateStreamSegmentState(messageId);
            for (const chunk of semanticChunks) {
                queue.push(chunk);
                segmentState.queuedChars += chunk.length;
            }
        }

        // 🟢 使用全局循环替代单独的定时器
        wakeStreamFrames(messageId);
    } else {
        renderChunkDirectlyToDOM(messageId, textToAppend);
    }
}

/**
 * Applies the terminal message model and DOM projection without writing durable history.
 * The StreamCoordinator owns the production commit point.
 */
async function projectStreamTerminalInternal(messageId, finishReason, context, finalPayload, publishModel) {
    if (disposed) return null;
    const expectedOperationId = finalPayload?.streamOperationId || context?.streamOperationId || null;
    const activeContext = messageContextMap.get(messageId);
    const runtimeKey = messageRuntimeKeys.get(String(messageId));
    const stillOwnsTerminal = () => !disposed && messageRuntimeKeys.get(String(messageId)) === runtimeKey;
    if (expectedOperationId && activeContext?.streamOperationId && activeContext.streamOperationId !== expectedOperationId) return null;
    // 原子停止流式帧；最终 DOM 投影期间不允许旧帧重新创建 stable/tail 根。
    streamingTimers.delete(messageId);
    pendingDirectRenderMessages.delete(messageId);
    if (streamingTimers.size === 0 && globalRenderLoopFrameHandle !== null) {
        cancelScheduledAnimationFrame(globalRenderLoopFrameHandle);
        globalRenderLoopFrameHandle = null;
        globalRenderLoopRunning = false;
    }
    let initStatusAtFinalize = messageInitializationStatus.get(messageId);
    if (initStatusAtFinalize === 'pending') {
        console.warn(`[StreamManager] Finalization is waiting for message initialization: ${messageId}`);
        const initialized = await new Promise(resolve => {
            const waiters = messageInitializationWaiters.get(messageId) || [];
            waiters.push(resolve);
            messageInitializationWaiters.set(messageId, waiters);
        });
        if (!initialized) return null;
        initStatusAtFinalize = messageInitializationStatus.get(messageId);
    }
    if (!stillOwnsTerminal()) return null;
    // 初始化回放预缓冲 chunk 可能重新注册帧；唤醒后必须再撤销一次。
    streamingTimers.delete(messageId);
    pendingDirectRenderMessages.delete(messageId);
    if (streamingTimers.size === 0 && globalRenderLoopFrameHandle !== null) {
        cancelScheduledAnimationFrame(globalRenderLoopFrameHandle);
        globalRenderLoopFrameHandle = null;
        globalRenderLoopRunning = false;
    }
    if (!initStatusAtFinalize) {
        console.warn(`[StreamManager] Finalization ignored because message initialization is absent: ${messageId}`);
        discardStreamingMessage(messageId);
        return null;
    }

    // 终态入口已原子停止该消息的帧调度；不再排空平滑队列。
    // 下方直接使用生产端规范终稿（缺失时才回退累计文本）完成最终 DOM 投影。
    activeStreamingMessages.delete(messageId);

    // 🟢 清理节流定时器
    const scrollTimer = scrollThrottleTimers.get(messageId);
    if (scrollTimer) {
        clearOwnedTimeout(scrollTimer);
        scrollThrottleTimers.delete(messageId);
    }

    messageInitializationStatus.set(messageId, 'finalized');

    // Get the stored context for this message
    const storedContext = messageContextMap.get(messageId) || context;
    if (!storedContext) {
        console.error(`[StreamManager] No context available for message ${messageId}`);
        discardStreamingMessage(messageId);
        return;
    }

    const { chatMessagesDiv, uiHelper } = refs;
    const isForCurrentView = isMessageForCurrentView(storedContext);
    const shouldProjectToDom = isForCurrentView;

    const accumulatedText = accumulatedStreamText.get(messageId) || "";
    const payloadFullResponse = typeof finalPayload?.fullResponse === 'string' ? finalPayload.fullResponse : "";
    const payloadError = typeof finalPayload?.error === 'string' ? finalPayload.error.trim() : "";
    const streamedTextIsUsable = accumulatedText.trim() !== "" && !isThinkingPlaceholderText(accumulatedText);
    const payloadResponseIsUsable = payloadFullResponse.trim() !== "" && !isThinkingPlaceholderText(payloadFullResponse);

    // 终态 payload 是生产端给出的规范完整响应；有可用 payload 时不再按长度猜测权威来源。
    // payload 缺失时才回退到渲染端累计文本。
    const assistantSegments = finalPayload?.assistantSegments;
    let finalFullText = Array.isArray(assistantSegments) || payloadResponseIsUsable
        ? payloadFullResponse
        : (streamedTextIsUsable ? accumulatedText : "");

    if (!Array.isArray(assistantSegments) && (!finalFullText || isThinkingPlaceholderText(finalFullText))) {
        if (payloadError) {
            finalFullText = `[系统错误] ${payloadError}`;
        } else {
            finalFullText = "";
        }
    }
    let transientModel;
    try {
        transientModel = await refs.transientStreamHistory.finalize({
            messageId,
            context: storedContext,
            content: finalFullText,
            assistantSegments,
            finishReason,
            usage: finalPayload?.usage,
            terminalMessage: finalPayload?.terminalMessage,
            visible: isForCurrentView,
            stillVisible: () => stillOwnsTerminal() && isMessageForCurrentView(storedContext),
        });
    } catch (error) {
        console.error(`[StreamManager] Could not finalize transient history for ${messageId}`, storedContext, error);
        if (stillOwnsTerminal()) discardStreamingMessage(messageId);
        return null;
    }
    if (!stillOwnsTerminal()) return null;
    if (!transientModel) {
        // If it's an assistant chat and the message is not found,
        // it's likely the window was reset. Ignore gracefully.
        if (storedContext && storedContext.topicId === 'assistant_chat') {
            console.warn(`[StreamManager] Message ${messageId} not found in assistant history, likely due to reset. Ignoring.`);
            discardStreamingMessage(messageId);
            return;
        }
        console.error(`[StreamManager] Message ${messageId} not found in history`, storedContext);
        discardStreamingMessage(messageId);
        return;
    }

    const { message, history: historyForThisMessage } = transientModel;

    // Persistence owns this candidate even if the user navigates away during paint.
    const model = { messageId, context: storedContext, content: finalFullText, finishReason, history: historyForThisMessage };
    publishModel(model);
    async function paintTerminal() {
        if (!shouldProjectToDom || !isMessageForCurrentView(storedContext)) return;
        // 如果流帧补建已在终态到达前启动，先等待它退出。终态锁会使旧补建
        // 放弃其节点，随后由这里使用规范终稿建立唯一的最终投影。
        const pendingRecovery = streamDomRecoveryOperations.get(String(messageId));
        if (pendingRecovery) await Promise.allSettled([pendingRecovery]);

        if (!stillOwnsTerminal() || !isMessageForCurrentView(storedContext)) return null;
        let messageItem = messageDomCache.get(messageId)?.messageItem;
        if (!messageItem?.isConnected) {
            messageDomCache.delete(messageId);
            messageItem = chatMessagesDiv.querySelector(`.message-item[data-message-id="${messageId}"]`);
        }

        if (!messageItem) {
            const finalMessage = {
                ...message,
                ...storedContext,
                id: messageId,
                content: finalFullText,
                isThinking: false,
                finishReason,
                streamOperationId: storedContext.streamOperationId || expectedOperationId || null,
            };
            const render = refs.chatDomRenderer?.renderMessage
                ? refs.chatDomRenderer.renderMessage.bind(refs.chatDomRenderer)
                : refs.renderMessage;
            if (typeof render === 'function') {
                messageItem = await render(finalMessage, false);
            }
        }

        if (!stillOwnsTerminal()) return null;
        if (messageItem && isMessageForCurrentView(storedContext)) {
            messageItem.classList.remove('streaming', 'thinking');

            const contentDiv = messageItem.querySelector('.md-content');
            if (contentDiv) {
                // Replacement owns cleanup, including island-instance preservation.

                const renderText = source => {
                    const prepared = refs.prepareFinalTextForRender?.(messageId, source, message.role || 'assistant', historyForThisMessage)
                        ?? { text: source, role: message.role || 'assistant', depth: 0 };
                    let text = prepared.text;
                    if (prepared.role === 'assistant') {
                        text = refs.prepareAnimationIslands?.(text, messageItem, { terminal: true }) ?? text;
                        text = refs.processAssistantScopedHtmlContent?.(text, messageItem.id || null, messageItem, { observeProjectForge: !Array.isArray(assistantSegments) }) ?? text;
                    }
                    return parseFullStreamContent(text, { messageRole: prepared.role, depth: prepared.depth });
                };
                if (Array.isArray(assistantSegments)) refs.observeStreamSource?.(finalFullText, messageItem, assistantSegments);
                const rawHtml = Array.isArray(assistantSegments)
                    ? renderHostedAssistantSegments(assistantSegments, renderText, contentDiv.ownerDocument)
                    : renderText(finalFullText);

                if ((message?.role || 'assistant') === 'assistant') {
                    messageItem.dataset.vcpTerminalPersisting = 'true';
                }

                if (typeof refs.renderPostProcessedHtml === 'function') {
                    await refs.renderPostProcessedHtml(contentDiv, rawHtml, {
                        messageId,
                        message,
                        settings: refs.globalSettingsRef?.get?.(),
                        runHeavy: true,
                        includeAttachments: true,
                        allowAutoMermaidRepair: (message?.role || 'assistant') === 'assistant'
                    });
                } else {
                    // Perform the final, high-quality render using the original global refresh method.
                    // This ensures images, KaTeX, code highlighting, etc., are all processed correctly.
                    refs.setContentAndProcessImages(contentDiv, rawHtml, messageId);

                    // Step 1: Run synchronous processors (KaTeX, hljs, etc.)
                    refs.processRenderedContent(contentDiv);

                    if (typeof refs.renderMermaidDiagrams === 'function') {
                        await refs.renderMermaidDiagrams(contentDiv, {
                            messageId,
                            allowAutoMermaidRepair: (message?.role || 'assistant') === 'assistant'
                        });
                    }

                    // Step 2: Defer TreeWalker-based highlighters to ensure DOM is stable
                    scheduleOwnedTimeout(() => {
                        if (contentDiv && contentDiv.isConnected) {
                            refs.runTextHighlights(contentDiv);
                        }
                    }, 0);

                    // Step 3: Process animations, scripts, and 3D scenes
                    if (refs.processAnimationsInContent) {
                        refs.processAnimationsInContent(contentDiv);
                    }
                }
            }

            if (!stillOwnsTerminal() || !isMessageForCurrentView(storedContext)) return null;
            const nameTimeBlock = messageItem.querySelector('.name-time-block');
            if (nameTimeBlock && !nameTimeBlock.querySelector('.message-timestamp')) {
                const timestampDiv = ownerDocument().createElement('div');
                timestampDiv.classList.add('message-timestamp');
                timestampDiv.textContent = formatMessageTimestamp(message.timestamp || Date.now());
                nameTimeBlock.appendChild(timestampDiv);
            }

            uiHelper.scrollToBottom();
        }

    }

    try { await paintTerminal(); }
    catch (error) { console.error('[StreamManager] terminal decoration failed', messageId, error); }
    // Shared finally releases runtime resources under the operation fence.
    return stillOwnsTerminal() ? model : null;
}

function projectStreamTerminal(messageId, finishReason, context, finalPayload = null, modelOnly = false) {
    const terminalKey = String(messageId);
    const operationId = finalPayload?.streamOperationId || context?.streamOperationId
        || messageContextMap.get(messageId)?.streamOperationId || null;
    const activeOperationId = messageContextMap.get(messageId)?.streamOperationId || null;
    if (operationId && activeOperationId && operationId !== activeOperationId) return Promise.resolve(null);
    const gateState = streamSegmentStates.get(messageId);
    clearOwnedTimeout(gateState?.islandGateTimer);
    if (gateState) gateState.islandGateTimer = null;
    const existing = terminalProjectingMessages.get(terminalKey);
    if (existing) return existing.operationId === operationId
        ? (modelOnly ? existing.model : existing.promise) : Promise.resolve(null);
    let publishModel;
    const model = new Promise(resolve => { publishModel = resolve; });
    const entry = { operationId, runtimeKey: messageRuntimeKeys.get(terminalKey), promise: null, model };
    // 微任务启动确保锁与共享 Promise 在任何异步路径执行之前发布。
    entry.promise = Promise.resolve().then(() => {
        if (disposed || messageRuntimeKeys.get(terminalKey) !== entry.runtimeKey) return null;
        return projectStreamTerminalInternal(messageId, finishReason, context, finalPayload, publishModel);
    }).finally(() => {
        // 导航早退、后处理失败也必须回收运行态；旧终态不得清理同 ID 的新重试。
        if (entry.runtimeKey && messageRuntimeKeys.get(terminalKey) === entry.runtimeKey) {
            discardStreamingMessage(messageId);
        }
        if (terminalProjectingMessages.get(terminalKey) === entry) terminalProjectingMessages.delete(terminalKey);
    });
    terminalProjectingMessages.set(terminalKey, entry);
    // Early model failures and stale operations also settle the model waiter.
    entry.model = Promise.race([model, entry.promise]);
    entry.model.catch(() => {});
    trackAsyncOperation(entry.promise);
    return modelOnly ? entry.model : entry.promise;
}

function discardStreamingMessage(messageId) {
    if (disposed) return false;
    const gateState = streamSegmentStates.get(messageId);
    clearOwnedTimeout(gateState?.islandGateTimer);
    terminalProjectingMessages.delete(String(messageId));
    streamDomRecoveryOperations.delete(String(messageId));
    const scrollTimer = scrollThrottleTimers.get(messageId);
    if (scrollTimer) clearOwnedTimeout(scrollTimer);
    scrollThrottleTimers.delete(messageId);
    streamingChunkQueues.delete(messageId);
    streamingTimers.delete(messageId);
    pendingDirectRenderMessages.delete(messageId);
    if (streamingTimers.size === 0 && globalRenderLoopFrameHandle !== null) {
        cancelScheduledAnimationFrame(globalRenderLoopFrameHandle);
        globalRenderLoopFrameHandle = null;
        globalRenderLoopRunning = false;
    }
    accumulatedStreamText.delete(messageId);
    streamViewport?.release(messageId);
    streamSegmentStates.delete(messageId);
    messageDomCache.delete(messageId);
    preBufferedChunks.delete(messageId);
    messageInitializationStatus.delete(messageId);
    const initializationWaiters = messageInitializationWaiters.get(messageId) || [];
    messageInitializationWaiters.delete(messageId);
    initializationWaiters.forEach(resolve => resolve(false));
    refs.transientStreamHistory.discard?.(messageId);
    messageContextMap.delete(messageId);
    viewContextCache.delete(messageId);
    cleanupDesktopPushState(messageId);
    const wasActive = activeStreamingMessages.has(messageId);
    activeStreamingMessages.delete(messageId);
    messageRuntimeKeys.delete(String(messageId));
    streamMessageModels.delete(messageId);
    if (wasActive) onFrameActivityChanged?.();
}

async function dispose() {
        if (disposed) return;
        disposed = true;
        if (transientCleanupRegistered) {
            transientCleanupWindow?.removeEventListener('beforeunload', dispose);
            transientCleanupWindow?.document?.removeEventListener?.('visibilitychange', handleDocumentVisibilityChange);
            transientCleanupRegistered = false;
            transientCleanupWindow = null;
        }
        cancelScheduledAnimationFrames();
        streamViewport?.dispose();
        // 清理所有流式消息相关状态
        for (const timerId of scrollThrottleTimers.values()) {
            clearOwnedTimeout(timerId);
        }
        scrollThrottleTimers.clear();
        for (const timeout of ownedTimeouts) clearOwnedTimeout(timeout);
        cancelScheduledAnimationFrames();

        desktopPushConsumer?.dispose();
        desktopPushConsumer = null;


        streamingChunkQueues.clear();
        streamingTimers.clear();
        pendingDirectRenderMessages.clear();
        accumulatedStreamText.clear();
        streamSegmentStates.clear();
        streamDomRecoveryOperations.clear();
        messageDomCache.clear();
        preBufferedChunks.clear();
        messageInitializationStatus.clear();
        for (const waiters of messageInitializationWaiters.values()) waiters.forEach(resolve => resolve(false));
        messageInitializationWaiters.clear();
        refs.transientStreamHistory.dispose?.();
        messageContextMap.clear();
        viewContextCache.clear();
        streamMessageModels.clear();

        activeStreamingMessages.clear();
        messageRuntimeKeys.clear();
        terminalProjectingMessages.clear();
        currentViewSignature = null;
        globalRenderLoopRunning = false;
        await Promise.allSettled([...pendingAsyncOperations]);

        console.debug('[StreamManager] Transient state cleared');
    }

function getActiveStreamingMessageId() {
    const active = [...activeStreamingMessages.entries()];
    for (let index = active.length - 1; index >= 0; index -= 1) {
        const [messageId, context] = active[index];
        if (isMessageForCurrentView(context)) return messageId;
    }
    return null;
}

function getActiveStreamingContext() {
    const messageId = getActiveStreamingMessageId();
    return messageId ? activeStreamingMessages.get(messageId) || null : null;
}

function snapshotConversation(identity) {
    if (disposed) return Object.freeze([]);
    const snapshots = [];
    for (const [messageId, context] of activeStreamingMessages.entries()) {
        if (!conversationIdentityMatches(context, identity)) continue;
        snapshots.push(Object.freeze({
            conversation: Object.freeze({
                itemType: context.isGroupMessage ? 'group' : 'agent',
                itemId: context.isGroupMessage ? context.groupId : context.agentId,
                topicId: context.topicId,
            }),
            message: Object.freeze({ ...(streamMessageModels.get(messageId) || { id: messageId }) }),
            messageId,
            streamOperationId: context.streamOperationId || null,
            context: Object.freeze({ ...context }),
            phase: messageInitializationStatus.get(messageId) || 'active',
            accumulatedText: accumulatedStreamText.get(messageId) || '',
        }));
    }
    return Object.freeze(snapshots);
}

async function reconcileConversation(identity) {
    if (disposed) return Object.freeze([]);
    for (const [id, context] of activeStreamingMessages) {
        if (isMessageForCurrentView(context)) continue;
        const state = streamSegmentStates.get(id);
        if (state) parkPlayback(id, state);
        viewContextCache.set(id, false);
    }
    const snapshots = snapshotConversation(identity);
    // Capture object identities before yielding, including legacy producers
    // without operation IDs. Reconciliation is a reader, never an admission.
    const owners = snapshots.map(({ messageId }) => messageContextMap.get(messageId));
    for (const [index, { messageId }] of snapshots.entries()) {
        const context = owners[index];
        const current = () => !disposed && context && messageContextMap.get(messageId) === context
            && isMessageActive(messageId) && !terminalProjectingMessages.has(String(messageId))
            && isMessageForCurrentView(context);
        if (!current()) continue;
        if (messageInitializationStatus.get(messageId) === 'pending') {
            await new Promise(resolve => {
                const waiters = messageInitializationWaiters.get(messageId) || [];
                waiters.push(resolve);
                messageInitializationWaiters.set(messageId, waiters);
            });
            if (!current()) continue;
        }
        refs.transientStreamHistory.restoreVisible?.(messageId, accumulatedStreamText.get(messageId) || '');
        viewContextCache.set(messageId, true);
        if (getCachedMessageDom(messageId)) renderStreamFrame(messageId);
        else await requestStreamDomRecovery(messageId); // recovery owns its first frame
    }
    return snapshots;
}

function getStreamDiagnostics() {
    const activeMessageId = getActiveStreamingMessageId();
    return Object.freeze({
        activeMessageId,
        activeMessageIds: Object.freeze(activeStreamingMessages.displayKeys()),
        initialization: messageInitializationStatus.size,
        activeInitializations: [...messageInitializationStatus.values()]
            .filter(status => status === 'pending' || status === 'ready').length,
        contexts: messageContextMap.size,
        pendingHistory: refs.transientStreamHistory?.pendingCount || 0,
        prebuffered: preBufferedChunks.size,
        pendingFinalizations: messageInitializationWaiters.size,
        chunkQueues: streamingChunkQueues.size,
        renderTimers: streamingTimers.size,
        delayedCleanupTimers: ownedTimeouts.size + scheduledAnimationFrames.size,
        desktopPushStates: desktopPushConsumer?.getStateCount() || 0,
    });
}

return Object.freeze({
    attachStreamProjection,
    dispose,
    startStreamingMessage: (...args) => trackAsyncOperation(startStreamingMessage(...args)),
    appendStreamChunk,
    projectStreamTerminal,
    prepareStreamTerminal: (id, reason, context, payload) => projectStreamTerminal(id, reason, context, payload, true),
    discardStreamingMessage,
    getDiagnostics: getStreamDiagnostics,
    isMessageActive,
    getActiveStreamingMessageId,
    getActiveStreamingContext,
    isStreamFrameParked,
    snapshotConversation,
    reconcileConversation: (...args) => trackAsyncOperation(reconcileConversation(...args)),
    isMessageInitialized: (messageId) => {
        // Check if message is being tracked by streamManager
        return messageInitializationStatus.has(messageId);
    }
});
}
