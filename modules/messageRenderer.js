import { renderHostedAssistantSegments } from './renderer/hostedToolCallRendering.js';
import { reconcileEditedAssistantSegments } from './chat/hostedToolHistory.js';
import { collectStrictAnimationIslands } from './renderer/strictAnimationIsland.js';
import { createOffscreenDomWindow } from './renderer/offscreenDomWindow.js';
import { createRenderWorkerClient } from './renderer/renderWorkerClient.js';
import { createRenderTemplateCompiler } from './renderer/renderTemplateCompiler.js';
import { tokenizeVcpDocument } from './renderer/vcpDocumentScanner.js';
import { sanitizeToolDataHtml } from './renderer/toolDataHtml.js';
import { stripToolBatches, collectToolBatchRanges } from './renderer/toolBatchRegions.js';
import { splitToolBatchDomains, transformToolBatchText, composeToolBatchHtml } from './renderer/toolBatchDomains.js';
import { isContextCheckpoint } from './chat/contextCompactionState.js';
import { createProjectForgeTopicSurface } from './renderer/projectForgeTopicSurface.js';
import { applyMessageFloor, computeFloorMap, projectFloorNumbers } from './renderer/floorProjection.js';
import { createMessageSummaryViewer } from './renderer/messageSummaryViewer.js';
import { avatarColorCache, getDominantAvatarColor } from './renderer/colorUtils.js';
import { createImageHandler } from './renderer/imageHandler.js';
import { prepareChatMediaHtml, cleanupChatMedia } from './renderer/mediaLifecycle.js';
import { processAnimationsInContent as processOwnedAnimations, cleanupAnimationsInContent as cleanupOwnedAnimations } from './renderer/animation.js';
import { createVisibilityOptimizer } from './renderer/visibilityOptimizer.js';

import { createMessageSkeleton, formatMessageTimestamp } from './renderer/domBuilder.js';
import { createEmoticonUrlFixer } from './renderer/emoticonUrlFixer.js';
import {
    normalizePeleSource,
    patchMessageMermaidContent,
    repairMermaidDiagram,
} from './renderer/peleRepair.js';
import { applyMarkdownPolicy, hasOnlyMarkdownPolicyTokenizer, markdownWorkerOptions } from './renderer/markdownPolicy.js';
import { parseMarkdownWithInlineTagGuard } from './renderer/inlineCodeTagGuard.js';
import { createContentPipeline, findInterruptNotice, PIPELINE_MODES } from './renderer/contentPipeline.js';
import { createContentRuntime } from './chat/contentRuntime.js';
import { createMermaidPlaceholderTransform } from './chat/contentTransforms.js';
import { transformChartReferences } from './chat/chartEmbedTransform.js';
import { createChartEmbedHost } from './renderer/chartEmbedHost.js';
import { createChatDomRenderer } from './chat/chatDomRenderer.js';
import { createRenderDependencies } from './renderer/renderDependencies.js';
import {
    mountAttachmentSortable,
    ensureAttachmentClientEditUid,
    toMessageAttachment,
    cloneAttachmentForCopy,
} from './renderer/attachmentSortable.js';
import { getSharedAttachmentTransferCoordinator } from './renderer/attachmentTransferCoordinator.js';
import {
    carriesExternalFiles,
    ingestDroppedFiles,
    ingestPastedClipboard,
} from './renderer/attachmentIngestPipeline.js';
import { createRenderSessionAuthority } from './renderer/renderSessionAuthority.js';
import { createSurfaceTaskOwner } from './renderer/surfaceTaskOwner.js';
import {
    findEarliestUnclosedToolBlock,
    findToolRequestEnd,
    replaceToolRequestBlocks,
    readToolRequestField
} from './renderer/toolRequestScanner.js';
import { replaceMarkdownCodeDomains } from './renderer/markdownCodeDomainScanner.js';
import {
    collectToolResultRanges,
    collectClosedToolResultRanges,
    isToolResultHidden,
    setToolResultHidden,
    setAllToolResultsHidden,
    applyTextReplacementsToAssistantSegments,
    inspectMessageContextVisibility as inspectRawMessageContextVisibility,
} from './renderer/toolResultRegions.js';
import { createToolPresentation } from './renderer/toolPresentation.js';
import {
    findMalformedToolFields,
    describeToolRequestMarkerProblem
} from './renderer/toolRequestMarkers.js';

import { createContentProcessor } from './renderer/contentProcessor.js';
import { createMessageContextMenu } from './renderer/messageContextMenu.js';
import { readMessagePreviewText, retainMessagePreviewText } from './renderer/messagePreviewText.js';


import { createMiddleClickHandler } from './renderer/middleClickHandler.js';

// modules/messageRenderer.js

export function createMessageRenderer(options = {}) {
const surfaceId = String(options.surfaceId || `surface-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
const features = Object.freeze({
    contextMenu: options.enableContextMenu !== false,
    middleClick: options.enableMiddleClick !== false,
    streamProjection: options.initializeStreamProjection !== false,
    globalCommands: options.exposeGlobalCommands !== false,
});
const visibilityOptimizer = options.visibilityOptimizer || createVisibilityOptimizer();

const streamManager = options.streamManager;
if (!streamManager) throw new TypeError('MessageRenderer requires an owned StreamProjection');
const subscribeHistoryChange = typeof options.subscribeHistoryChange === 'function'
    ? options.subscribeHistoryChange
    : null;
const floorProjectionEnabled = Boolean(subscribeHistoryChange);
let floorSyncGeneration = 0;
let floorSyncScheduled = false;
const emoticonUrlFixer = options.emoticonUrlFixer || createEmoticonUrlFixer();
const contentProcessor = options.contentProcessor || createContentProcessor();
const contextMenu = options.contextMenu || createMessageContextMenu();
const middleClickHandler = options.middleClickHandler || createMiddleClickHandler();
const imageHandler = options.imageHandler || createImageHandler({ fixUrl: emoticonUrlFixer.fixEmoticonUrl });
const colorExtractionPromises = new Map();
const ownedStyleElements = new Set();
const persistedAvatarColorKeys = new Set();
const scopedCssCache = new Map();
const ownedAnimationContents = new Set();
const activeMermaidRepairControllers = new Set();
const autoRepairedMermaidKeys = new Set();
function processAnimationsInContent(content, optimizer, animationOptions = {}) {
    if (rendererDisposed) return;
    const controller = processOwnedAnimations(content, optimizer, animationOptions);
    if (controller && !ownedAnimationContents.has(content)) {
        ownedAnimationContents.add(content);
        controller.own(() => ownedAnimationContents.delete(content));
    }
    return controller;
}
function cleanupAnimationsInContent(content) {
    // Mount roots may be independent stable islands, not just .md-content.
    const records = animationIslandsByMessage.get(content?.closest?.('.message-item'));
    if (records) {
        for (const [key, record] of records) {
            if (record.node && (record.node === content || content?.contains?.(record.node))) records.delete(key);
        }
    }
    for (const root of [...ownedAnimationContents]) {
        if (root === content || content?.contains?.(root)) {
            ownedAnimationContents.delete(root);
            cleanupOwnedAnimations(root);
        }
    }
    cleanupOwnedAnimations(content);
}

const animationIslandsByMessage = new WeakMap();
let animationIslandSequence = 0;
function prepareAnimationIslands(source, messageItem, { terminal = false } = {}) {
    if (!messageItem) return source;
    let records = animationIslandsByMessage.get(messageItem);
    if (!records) animationIslandsByMessage.set(messageItem, records = new Map());
    const used = new Set();
    let output = '';
    let cursor = 0;
    for (const range of collectStrictAnimationIslands(source)) {
        const raw = source.slice(range.start, range.end);
        let record = terminal && [...records.values()].find(entry =>
            !used.has(entry.key) && entry.source === raw && entry.node?.isConnected
            && entry.controller?.isCurrent() && entry.controller.executionStatus === 'ready');
        if (!record) {
            // Terminal-only/failed islands continue through the normal script path.
            if (terminal) continue;
            const key = `${surfaceId}-island-${++animationIslandSequence}`;
            record = { key, source: raw, node: null, controller: null };
            records.set(key, record);
        }
        used.add(record.key);
        output += source.slice(cursor, range.start)
            + raw.replace(/^<div\b/i, match => `${match} data-vcp-animation-island="${record.key}"`);
        cursor = range.end;
    }
    return output + source.slice(cursor);
}

function mountStableAnimationIslands(contentDiv) {
    const item = contentDiv.closest('.message-item');
    const records = animationIslandsByMessage.get(item);
    if (!records) return;
    for (const node of contentDiv.querySelectorAll('[data-vcp-animation-island]')) {
        const record = records.get(node.dataset.vcpAnimationIsland);
        if (!record || record.node?.contains(node)) continue;
        // Scripts written for canonical message rendering query the authored
        // outer DIV as a descendant of `container`. Keep a real, per-island
        // container (not the shared stable block) alive through terminal adoption.
        const host = node.ownerDocument.createElement('div');
        host.style.display = 'contents';
        node.replaceWith(host);
        host.appendChild(node);
        record.node = host;
        record.controller = processAnimationsInContent(host, visibilityOptimizer, { strictExecution: true });
    }
}

function scopeCssCached(source, scopeId) {
    let cache = scopedCssCache.get(scopeId);
    if (!cache) scopedCssCache.set(scopeId, cache = new Map());
    if (cache.has(source)) return cache.get(source);
    const css = contentProcessor.scopeCss(source, scopeId);
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(source, css);
    return css;
}
const projectForgeTopicSurface = createProjectForgeTopicSurface();

async function getDominantAvatarColorCached(url) {
    if (!colorExtractionPromises.has(url)) {
        colorExtractionPromises.set(url, getDominantAvatarColor(url));
    }
    return colorExtractionPromises.get(url);
}

// --- Enhanced Rendering Constants ---
const ENHANCED_RENDER_DEBOUNCE_DELAY = 400; // ms, for general blocks during streaming
const DIARY_RENDER_DEBOUNCE_DELAY = 1000; // ms, potentially longer for diary if complex
const enhancedRenderDebounceTimers = new WeakMap(); // For debouncing prettify calls

// 🟢 大内容截断阈值与缓存
const TOOL_RESULT_TRUNCATE_THRESHOLD = 50000; // 50KB 以上触发截断
const TOOL_RESULT_TRUNCATE_LINES = 80; // 截断后只显示前80行
const toolResultFullContentMap = new Map(); // placeholderId -> { raw: string, fieldKey: string }
let toolResultContentIdCounter = 0;
const lazyToolContents = new Map();
let lazyToolSequence = 0;
// Only the synchronous template build owns this collector. Cached descriptors never
// contain DOM, owner callbacks or runtime IDs; each projection gets fresh bindings.
let lazyToolTemplate = null;

function registerLazyTool(entry) {
    if (lazyToolTemplate) {
        const id = `template-${lazyToolTemplate.length}-${hashStringFNV1a(entry.raw)}`;
        lazyToolTemplate.push({ id, ...entry });
        return id;
    }
    const id = `${surfaceId}-${++lazyToolSequence}`;
    lazyToolContents.set(id, entry);
    return id;
}

function buildRenderTemplate(text, options) {
    const previous = lazyToolTemplate;
    const tools = [];
    lazyToolTemplate = tools;
    try {
        return { html: renderMarkdownToHtmlUncached(text, options), tools };
    } finally {
        lazyToolTemplate = previous;
    }
}

function hydrateRenderTemplate(template) {
    // Allocate only IDs present in the final HTML (a malformed Markdown domain may
    // have swallowed a placeholder). Never register data for an unmounted token.
    const tools = new Map(template.tools.map(entry => [entry.id, entry]));
    const ids = new Map();
    return template.html.replace(/data-vcp-lazy-tool-id="([^"]+)"/g, (attribute, id) => {
        const entry = tools.get(id);
        if (!entry) return attribute;
        if (!ids.has(id)) ids.set(id, registerLazyTool(entry));
        return `data-vcp-lazy-tool-id="${ids.get(id)}"`;
    });
}

const deferToolRequest = (...args) => templateCompiler.deferToolRequest(...args);

function bindLazyTools(root) {
    root?.querySelectorAll?.('[data-vcp-lazy-tool-id]').forEach(block => {
        const entry = lazyToolContents.get(block.dataset.vcpLazyToolId);
        if (!entry) return;
        block._vcpLazyMeta = entry.meta;
        block._vcpMountTool = expanded => mountLazyTool(block, expanded);
    });
}

function mountLazyTool(block, expanded) {
    const entry = lazyToolContents.get(block.dataset.vcpLazyToolId);
    const body = block.querySelector(':scope > .vcp-tool-details, :scope > .vcp-tool-result-collapsible-content');
    if (!entry || !body) return;
    if (!expanded) {
        imageHandler.cleanupContent?.(body);
        cleanupToolResultFullContentForRoot(body);
        cleanupChatMedia(body);
        contentProcessor.cleanupPreviewsInContent(body);
        body.replaceChildren();
        delete body.dataset.vcpLazyMounted;
        return;
    }
    if (body.dataset.vcpLazyMounted === 'true') return;
    if (entry.type === 'request') {
        const pre = body.ownerDocument.createElement('pre');
        pre.textContent = entry.raw;
        body.appendChild(pre);
    } else {
        const template = body.ownerDocument.createElement('template');
        template.innerHTML = renderToolResultBlock(entry.raw, entry.ordinal, false);
        const rendered = template.content.querySelector('.vcp-tool-result-collapsible-content');
        setContentAndProcessImages(body, rendered?.innerHTML || '', block.closest('.message-item')?.dataset.messageId);
        contentProcessor.processRenderedContent(body, mainRendererReferences.globalSettingsRef.get());
    }
    body.dataset.vcpLazyMounted = 'true';
}

function releaseLazyTools(root, incomingHtml = '') {
    const keep = new Set();
    for (const match of incomingHtml.matchAll(/data-vcp-lazy-tool-id="([^"]+)"/g)) keep.add(match[1]);
    root?.querySelectorAll?.('[data-vcp-lazy-tool-id]').forEach(block => {
        mountLazyTool(block, false);
        if (!keep.has(block.dataset.vcpLazyToolId)) lazyToolContents.delete(block.dataset.vcpLazyToolId);
    });
}

// Cache inert HTML templates + lazy tool descriptors, never DOM / postprocessing /
// message objects. Runtime registrations are regenerated on every cache hit.
const RENDER_PIPELINE_VERSION = '2026-12-17-tcr-summary-chip-v6';
const DEFAULT_RENDER_HTML_CACHE_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_RENDER_HTML_CACHE_MAX_ENTRIES = 500;
const RENDER_HTML_CACHE_MAX_BYTES = Math.max(
    1024 * 1024,
    Number(options.renderHtmlCacheMaxBytes) || DEFAULT_RENDER_HTML_CACHE_MAX_BYTES
);
const RENDER_HTML_CACHE_MAX_ENTRIES = Math.max(
    10,
    Number(options.renderHtmlCacheMaxEntries) || DEFAULT_RENDER_HTML_CACHE_MAX_ENTRIES
);
const RENDER_HTML_CACHE_MAX_SINGLE_BYTES = 1024 * 1024;
const RENDER_HTML_CACHE_MAX_TEXT_LENGTH = 512 * 1024;
const renderHtmlCache = new Map();
let renderHtmlCacheBytes = 0;
const renderHtmlCacheStats = {
    hits: 0,
    misses: 0,
    skips: 0,
    evictions: 0
};


// --- LaTeX Protection ---
// 用于在 marked 解析前保护 LaTeX 块，防止 Markdown 解析器破坏 LaTeX 语法
// （如 \\ 被当作转义、_ 被当作斜体等）

/**
 * 在 marked 解析前保护 LaTeX 块，用占位符替换。
 * 必须在 preprocessFullContent 之后、markedInstance.parse 之前调用。
 * @param {string} text 预处理后的文本
 * @returns {{text: string, map: Map<string, string>}} 替换后的文本和映射表
 */
const protectLatexBlocks = (...args) => templateCompiler.protectLatexBlocks(...args);

/**
 * 在 marked 解析后恢复被保护的 LaTeX 块。
 * @param {string} html marked 解析后的 HTML
 * @param {Map<string, string>} map 占位符到原始 LaTeX 的映射
 * @returns {string} 恢复后的 HTML
 */
const restoreLatexBlocks = (...args) => templateCompiler.restoreLatexBlocks(...args);

// --- Pre-compiled Regular Expressions for Performance ---
const TOOL_REGEX = /(?<!`)<<<\[TOOL_REQUEST\]>>>(.*?)<<<\[END_TOOL_REQUEST\]>>>(?!`)/gs;
const NOTE_REGEX = /<<<DailyNoteStart>>>(.*?)<<<DailyNoteEnd>>>/gs;
const TOOL_RESULT_REGEX = /\[\[VCP调用结果信息汇总:(.*?)VCP调用结果结束\]\]/gs;
const TOOL_CALL_SUMMARY_REGEX = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/g;
const BUTTON_CLICK_REGEX = /\[\[点击按钮:(.*?)\]\]/gs;
const CANVAS_PLACEHOLDER_REGEX = /\{\{VCPChatCanvas\}\}/g;
const STYLE_REGEX = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const HTML_FENCE_CHECK_REGEX = /```\w*\n<!DOCTYPE html>/i;
const MERMAID_CODE_REGEX = /<code.*?>\s*(flowchart|graph|mermaid)\s+([\s\S]*?)<\/code>/gi;
const MERMAID_FENCE_REGEX = /```(mermaid|flowchart|graph)[^\S\n]*\n([\s\S]*?)```/g;
const CODE_FENCE_REGEX = /```[^\n]*([\s\S]*?)```/g;
const THOUGHT_CHAIN_REGEX = /^[ \t]*\[--- VCP元思考链(?::\s*"([^"]*)")?\s*---\][ \t]*\r?\n([\s\S]*?)^[ \t]*\[--- 元思考链结束 ---\][ \t]*(?:\r?\n|$)/gm;
const CONVENTIONAL_THOUGHT_REGEX = /^[ \t]*<(think(?:ing)?|thought(?:s)?)>[ \t]*(?:\r?\n)?([\s\S]*?)<\/(?:think(?:ing)?|thought(?:s)?)>[ \t]*(?:\r?\n|$)/gim;
const ROLE_DIVIDER_REGEX = /<<<\[(END_)?ROLE_DIVIDE_(SYSTEM|ASSISTANT|USER)\]>>>/g;
const DESKTOP_PUSH_REGEX = /(?<!`)<<<\[DESKTOP_PUSH\]>>>([\s\S]*?)<<<\[DESKTOP_PUSH_END\]>>>(?!`)/gs;
const DESKTOP_PUSH_PARTIAL_REGEX = /(?<!`)<<<\[DESKTOP_PUSH\]>>>([\s\S]*)$/s; // 流式传输中未闭合的情况


// --- Enhanced Rendering Styles (from UserScript) ---
function injectEnhancedStyles() {
    // The stylesheet is imported through style.css in the legacy cascade layer.
    // Keeping it there lets the next-UI system override only its own message surface.
}

// --- Core Logic ---

/**
 * A helper function to escape HTML special characters.
 * @param {string} text The text to escape.
 * @returns {string} The escaped text.
 */
function escapeHtml(text) {
    return contentProcessor.escapeHtml(text);
}

const ASSISTANT_HTML_SCOPE_TRIGGER_REGEX = /<\s*(?:style|html|head|body|main|section|article|header|footer|nav|aside|div|span|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|p|h[1-6]|form|button|input|textarea|select|option|label|svg|canvas|iframe|object|embed|video|audio|img|a)\b|style\s*=/i;
const TOOL_RESULT_RAW_HTML_LINE_REGEX = /<!doctype\b|<\/?[A-Za-z][A-Za-z0-9:-]*(?=[\s>/])|<!--|<\?xml\b/i;
const TOOL_RESULT_DANGEROUS_HTML_REGEX = /<\s*\/?\s*(?:style|script|iframe|object|embed|link|meta|base|form|input|button|textarea|select|option|svg|math|canvas|video|audio|source|track|frame|frameset|html|head|body)\b/i;
const TOOL_RESULT_COMPLETE_HTML_REGEX = /<!doctype\s+html\b|<\s*html\b|<\s*head\b|<\s*body\b/i;
const HTML_STYLE_TAG_REGEX = /<style\b/i;
const FENCE_LINE_REGEX = /^\s*(`{3,}|~{3,})/;
const FENCE_LANG_LINE_REGEX = /^\s*(`{3,}|~{3,})(.*)$/;
const TOOL_RESULT_SAFE_MARKDOWN_OPTIONS = Object.freeze({
    mangle: false,
    headerIds: false
});

/** 按区间替换工具结果；replacer 返回替换文本。区间须按源码顺序且互不重叠。 */
function replaceToolResultRanges(text, ranges, replacer) {
    let result = '';
    let cursor = 0;
    for (const range of ranges) {
        result += text.slice(cursor, range.start) + replacer(text.slice(range.start, range.end), range);
        cursor = range.end;
    }
    return result + text.slice(cursor);
}

function containsAssistantHtmlNeedingScope(text) {
    return typeof text === 'string' && ASSISTANT_HTML_SCOPE_TRIGGER_REGEX.test(text);
}

function containsStyleTag(text) {
    return typeof text === 'string' && HTML_STYLE_TAG_REGEX.test(text);
}

const escapeRawHtmlOutsideCodeFences = (...args) => templateCompiler.escapeRawHtmlOutsideCodeFences(...args);

const fenceCompleteHtmlToolResult = (...args) => templateCompiler.fenceCompleteHtmlToolResult(...args);

const sealToolResultMarkdownSource = (...args) => templateCompiler.sealToolResultMarkdownSource(...args);

const renderSafeToolResultMarkdown = (...args) => templateCompiler.renderSafeToolResultMarkdown(...args);

/**
 * Generates a unique ID for scoping CSS.
 * @returns {string} A unique ID string (e.g., 'vcp-bubble-1a2b3c4d').
 */
function generateUniqueId() {
    // Use a combination of timestamp and random string for uniqueness
    const timestampPart = Date.now().toString(36);
    const randomPart = Math.random().toString(36).substring(2, 9);
    return `vcp-bubble-${timestampPart}${randomPart}`;
}

/**
 * Renders Mermaid diagrams found within a given container.
 * Finds placeholders, replaces them with the actual Mermaid code,
 * and then calls the Mermaid API to render them.
 * @param {HTMLElement} container The container element to search within.
 */
async function persistRepairedMermaidInHistory({ messageId, originalCode, fixedCode, targetContext, messageDom, isAutoRepair = false, manual = false }) {
    if (!messageId || !originalCode || !fixedCode) return;

    if (rendererDisposed) return;

    if (messageDom?._vcpMessageModel && messageDom._vcpMessageModel.id === messageId) {
        const modelPatch = patchMessageMermaidContent(messageDom._vcpMessageModel, originalCode, fixedCode);
        if (modelPatch.updated) {
            messageDom._vcpMessageModel = modelPatch.message;
        }
    }

    const activeItem = mainRendererReferences?.currentSelectedItemRef?.get?.();
    const activeTopicId = mainRendererReferences?.currentTopicIdRef?.get?.();
    if (!targetContext || (activeItem?.id === targetContext.itemId && activeTopicId === targetContext.topicId)) {
        const currentHistory = [...(mainRendererReferences?.currentChatHistoryRef?.get?.() || [])];
        const idx = currentHistory.findIndex(m => m && m.id === messageId);
        if (idx > -1) {
            const memoryPatch = patchMessageMermaidContent(currentHistory[idx], originalCode, fixedCode);
            if (memoryPatch.updated) {
                currentHistory[idx] = memoryPatch.message;
                mainRendererReferences.currentChatHistoryRef.set(currentHistory);
            }
        }
    }

    if (targetContext?.itemId && targetContext?.topicId && mainRendererReferences?.historyMutationAuthority) {
        const tryMutateDisk = async () => {
            let foundInLatest = false;
            await mainRendererReferences.historyMutationAuthority.mutate({
                itemId: targetContext.itemId,
                itemType: targetContext.itemType || 'agent',
                topicId: targetContext.topicId,
                category: 'mermaid-repair',
            }, (latest) => {
                let changed = false;
                const next = latest.map((msg) => {
                    if (!msg || msg.id !== messageId) return msg;
                    foundInLatest = true;
                    const patch = patchMessageMermaidContent(msg, originalCode, fixedCode);
                    if (!patch.updated) return msg;
                    changed = true;
                    return patch.message;
                });
                return changed ? next : latest;
            });
            return foundInLatest;
        };

        try {
            const found = await tryMutateDisk();
            // Auxiliary windows may settle persistTerminal right after DOM projection.
            if (!found && isAutoRepair && !rendererDisposed) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                if (!rendererDisposed) {
                    await tryMutateDisk();
                }
            }
        } catch (error) {
            console.warn('[MessageRenderer] Failed to persist repaired Mermaid diagram:', error);
        }
    }
}

function renderMermaidErrorCard(el, { originalCode, errorMessage, messageId, renderSessionId, allowAutoRepair }) {
    const doc = el.ownerDocument || document;
    el.classList.add('mermaid-error');

    const header = doc.createElement('div');
    header.className = 'mermaid-error-header';

    const messageSpan = doc.createElement('span');
    messageSpan.className = 'mermaid-error-text';
    messageSpan.textContent = `Pele 图表渲染失败: ${errorMessage}`;
    header.append(messageSpan);

    const getSettings = () => mainRendererReferences?.globalSettingsRef?.get?.() || {};
    const repairModel = String(getSettings().mermaidRepairModel || '').trim();
    const cardMessageDom = el.closest?.('.message-item');
    const cardMessageId = messageId || cardMessageDom?.dataset?.messageId || '';
    const isMessageStreaming = Boolean(
        cardMessageDom?.classList?.contains('streaming')
        || cardMessageDom?.classList?.contains('thinking')
        || (cardMessageId && streamManager?.isMessageActive?.(cardMessageId))
    );
    let repairBtn = null;
    let statusLine = null;

    const setStatusText = (text) => {
        if (!text) {
            statusLine?.remove();
            statusLine = null;
            return;
        }
        if (!statusLine) {
            statusLine = doc.createElement('div');
            statusLine.className = 'mermaid-repair-status';
            header.after(statusLine);
        }
        statusLine.textContent = text;
    };

    const runRepair = async ({ manual = false } = {}) => {
        const messageDom = el.closest?.('.message-item');
        const resolvedMessageId = messageId || messageDom?.dataset?.messageId || null;
        if (messageDom?.classList?.contains('streaming')
            || messageDom?.classList?.contains('thinking')
            || (resolvedMessageId && streamManager?.isMessageActive?.(resolvedMessageId))) {
            if (manual) {
                mainRendererReferences?.uiHelper?.showToastNotification?.('消息仍在生成中，请待完成后再修复图表', 'info');
            }
            return;
        }

        const liveSettings = getSettings();
        const activeModel = String(liveSettings.mermaidRepairModel || '').trim();
        if (!activeModel) {
            if (manual) {
                repairBtn?.remove();
                repairBtn = null;
                const msg = '未选择图表修复模型，请先在全局设置 -> 高级功能中选择模型。';
                setStatusText(msg);
                mainRendererReferences?.uiHelper?.showToastNotification?.('请先在全局设置中选择图表修复模型', 'warning');
            }
            return;
        }
        if (el._vcpMermaidRepairRunning) return;

        el._vcpMermaidRepairRunning = true;
        if (repairBtn) {
            repairBtn.disabled = true;
            repairBtn.textContent = 'AI 修复中...';
        }
        setStatusText(manual ? `正在使用 ${activeModel} 修复图表语法...` : `检测到图表语法异常，正使用 ${activeModel} 自动修复...`);

        const controller = new AbortController();
        el._vcpMermaidRepairAbort = controller;
        activeMermaidRepairControllers.add(controller);

        const selectedItem = mainRendererReferences?.currentSelectedItemRef?.get?.();
        const topicId = mainRendererReferences?.currentTopicIdRef?.get?.();
        const targetContext = selectedItem?.id && topicId
            ? { itemId: selectedItem.id, itemType: selectedItem.type, topicId }
            : null;

        try {
            const result = await repairMermaidDiagram({
                code: originalCode,
                errorMessage,
                settings: liveSettings,
                signal: controller.signal,
            });

            if (controller.signal.aborted || rendererDisposed) return;
            if (renderSessionId !== null && renderSessionId !== undefined && !isRenderSessionActive(renderSessionId)) {
                return;
            }

            if (result.ok) {
                if (el.isConnected) {
                    el.classList.remove('mermaid-error');
                    el.dataset.mermaidSource = result.code;
                    el.innerHTML = result.svg;
                    enhanceMermaidDiagram(el);
                }
                if (resolvedMessageId) {
                    await persistRepairedMermaidInHistory({
                        messageId: resolvedMessageId,
                        originalCode,
                        fixedCode: result.code,
                        targetContext,
                        messageDom,
                        isAutoRepair: !manual,
                        manual,
                    });
                }
                return;
            }

            if (result.reason !== 'aborted') {
                const failText = `AI 自动修复未通过：${result.error || '请点击重试'}`;
                setStatusText(failText);
                if (manual) {
                    mainRendererReferences?.uiHelper?.showToastNotification?.(failText, 'warning');
                }
            }
        } catch (unexpectedError) {
            console.error('[MessageRenderer] Unexpected Mermaid AI repair failure:', unexpectedError);
            const failText = `AI 修复失败：${unexpectedError?.message || '未知错误'}`;
            setStatusText(failText);
            if (manual) {
                mainRendererReferences?.uiHelper?.showToastNotification?.(failText, 'warning');
            }
        } finally {
            el._vcpMermaidRepairRunning = false;
            if (el._vcpMermaidRepairAbort === controller) {
                el._vcpMermaidRepairAbort = null;
            }
            activeMermaidRepairControllers.delete(controller);
            if (repairBtn && el.classList.contains('mermaid-error')) {
                repairBtn.disabled = false;
                repairBtn.textContent = 'AI 修复';
            }
        }
    };

    if (repairModel && !isMessageStreaming) {
        repairBtn = doc.createElement('button');
        repairBtn.type = 'button';
        repairBtn.className = 'mermaid-repair-btn';
        repairBtn.textContent = 'AI 修复';
        repairBtn.title = `使用小模型 (${repairModel}) 修复图表语法`;
        repairBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            void runRepair({ manual: true });
        });
        header.append(repairBtn);
    }

    const pre = doc.createElement('pre');
    pre.textContent = originalCode;
    el.replaceChildren(header, pre);

    if (allowAutoRepair && repairModel && !isMessageStreaming) {
        const dedupeKey = cardMessageId ? `${cardMessageId}::${hashStringFNV1a(originalCode)}` : '';
        if (!dedupeKey || !autoRepairedMermaidKeys.has(dedupeKey)) {
            if (dedupeKey) autoRepairedMermaidKeys.add(dedupeKey);
            void runRepair({ manual: false });
        }
    }
}

async function renderMermaidDiagrams(container, diagramOptions = {}) {
    const placeholders = Array.from(container.querySelectorAll('.mermaid-placeholder'));
    if (placeholders.length === 0) return;

    const {
        messageId = null,
        renderSessionId = null,
        allowAutoMermaidRepair = false,
    } = diagramOptions;

    // Prepare elements for rendering
    placeholders.forEach(placeholder => {
        const code = placeholder.dataset.mermaidCode;
        if (code) {
            try {
                // The placeholder div itself will become the mermaid container
                let decodedCode = decodeURIComponent(code);
                // 修复 AI 常用的“智能字符”导致的 Mermaid 语法错误
                decodedCode = decodedCode.replace(/[—–－]/g, '--');

                placeholder.textContent = decodedCode;
                placeholder.classList.remove('mermaid-placeholder');
                placeholder.classList.add('mermaid');
                placeholder.dataset.mermaidSource = decodedCode;
            } catch (e) {
                console.error('Failed to decode mermaid code', e);
                placeholder.textContent = '[Mermaid code decoding error]';
            }
        }
    });

    // Get the list of actual .mermaid elements to render
    const elementsToRender = placeholders.filter(el => el.classList.contains('mermaid'));

    for (const el of elementsToRender) {
        el.classList.add('pele-diagram');
        const originalCode = el.dataset.mermaidSource || el.textContent;
        try {
            if (typeof window.pele === 'undefined' || typeof window.pele.render !== 'function') {
                throw new Error('本地 Pele 渲染依赖未加载。');
            }
            if (originalCode.length > 100000) {
                throw new Error('图表源码超过 100,000 字符限制。');
            }
            const { svg } = window.pele.render(originalCode);
            el.innerHTML = svg;
            enhanceMermaidDiagram(el);
        } catch (error) {
            const normalizedCode = normalizePeleSource(originalCode);
            if (normalizedCode !== originalCode && typeof window.pele?.render === 'function' && normalizedCode.length <= 100000) {
                try {
                    const { svg } = window.pele.render(normalizedCode);
                    el.dataset.mermaidSource = normalizedCode;
                    el.innerHTML = svg;
                    enhanceMermaidDiagram(el);
                    continue;
                } catch {
                    // Fall through to error card & opt-in AI repair using original source.
                }
            }
            console.error("Error rendering diagram with Pele:", error);
            renderMermaidErrorCard(el, {
                originalCode,
                errorMessage: error.message || String(error),
                messageId,
                renderSessionId,
                allowAutoRepair: allowAutoMermaidRepair === true,
            });
        }
    }
}

function enhanceMermaidDiagram(mermaidElement) {
    if (!mermaidElement || mermaidElement.dataset.vcpMermaidEnhanced === 'true') return;

    const svg = mermaidElement.querySelector('svg');
    if (!svg) return;

    mermaidElement.dataset.vcpMermaidEnhanced = 'true';

    const ownerDocument = mermaidElement.ownerDocument;
    if (!ownerDocument) return;
    const wrapper = ownerDocument.createElement('div');
    wrapper.className = 'mermaid-viewer';
    wrapper.dataset.scale = '1';
    wrapper.dataset.translateX = '0';
    wrapper.dataset.translateY = '0';
    const disposers = [];
    const listen = (target, type, handler, options) => {
        target.addEventListener(type, handler, options);
        disposers.push(() => target.removeEventListener(type, handler, options));
    };
    wrapper._vcpDisposers = disposers;

    const toolbar = ownerDocument.createElement('div');
    toolbar.className = 'mermaid-viewer-toolbar';
    toolbar.innerHTML = `
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="zoom-out" title="缩小">−</button>
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="reset" title="重置视图">100%</button>
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="zoom-in" title="放大">＋</button>
        <button type="button" class="mermaid-viewer-btn" data-mermaid-action="fit" title="自动适应宽高，完整显示图表">适应</button>
    `;

    const viewport = ownerDocument.createElement('div');
    viewport.className = 'mermaid-viewer-viewport';
    // 滚轮默认留给聊天滚动；点中图表（取得焦点）后滚轮才用来缩放。
    viewport.tabIndex = 0;
    viewport.title = '点击图表后滚轮缩放，按住鼠标左键拖拽平移，双击重置，Esc 或点别处退出';

    const canvas = ownerDocument.createElement('div');
    canvas.className = 'mermaid-viewer-canvas';

    // 保留 Pele 在 svg.style 中内联的 CSS 变量映射（如 --_s, --_b, --_fg），仅覆盖尺寸以便在视口中自由平移缩放
    svg.style.maxWidth = 'none';
    svg.style.height = 'auto';
    canvas.appendChild(svg);
    viewport.appendChild(canvas);

    mermaidElement.textContent = '';
    wrapper.appendChild(toolbar);
    wrapper.appendChild(viewport);
    mermaidElement.appendChild(wrapper);

    const clampScale = (scale) => Math.min(5, Math.max(0.2, scale));
    const getState = () => ({
        scale: parseFloat(wrapper.dataset.scale) || 1,
        translateX: parseFloat(wrapper.dataset.translateX) || 0,
        translateY: parseFloat(wrapper.dataset.translateY) || 0
    });
    const setState = (nextState, minimumScale = 0.2) => {
        const scale = Math.min(5, Math.max(minimumScale, nextState.scale));
        wrapper.dataset.scale = String(scale);
        wrapper.dataset.translateX = String(nextState.translateX || 0);
        wrapper.dataset.translateY = String(nextState.translateY || 0);
        canvas.style.transform = `translate(${nextState.translateX || 0}px, ${nextState.translateY || 0}px) scale(${scale})`;
        const resetButton = toolbar.querySelector('[data-mermaid-action="reset"]');
        if (resetButton) resetButton.textContent = `${Math.round(scale * 100)}%`;
    };
    const zoomAt = (targetScale, originX = viewport.clientWidth / 2, originY = viewport.clientHeight / 2) => {
        const current = getState();
        const scale = clampScale(targetScale);
        const ratio = scale / current.scale;
        setState({
            scale,
            translateX: originX - (originX - current.translateX) * ratio,
            translateY: originY - (originY - current.translateY) * ratio
        });
    };
    const resetView = () => setState({ scale: 1, translateX: 0, translateY: 0 });
    const fitToViewport = () => {
        // 按最终 DOM 的实际显示尺寸测量，而非 SVG 内部坐标；
        // 通过画布实际缩放消除当前缩放（包括过渡动画）的影响。
        const canvasRect = canvas.getBoundingClientRect();
        const svgRect = svg.getBoundingClientRect();
        const renderedScale = canvas.offsetWidth > 0 ? canvasRect.width / canvas.offsetWidth : 0;
        if (!(renderedScale > 0) || !(svgRect.width > 0) || !(svgRect.height > 0)
            || !(viewport.clientWidth > 0) || !(viewport.clientHeight > 0)) return;

        const svgWidth = svgRect.width / renderedScale;
        const svgHeight = svgRect.height / renderedScale;
        const offsetX = (svgRect.left - canvasRect.left) / renderedScale;
        const offsetY = (svgRect.top - canvasRect.top) / renderedScale;
        const availableWidth = Math.max(1, viewport.clientWidth - 32);
        const availableHeight = Math.max(1, viewport.clientHeight - 32);
        // 较小的比例自动决定适应宽度还是高度，超长图不受手动缩放的 20% 下限限制。
        const scale = Math.min(1.8, availableWidth / svgWidth, availableHeight / svgHeight);
        setState({
            scale,
            translateX: (viewport.clientWidth - svgWidth * scale) / 2 - offsetX * scale,
            translateY: (viewport.clientHeight - svgHeight * scale) / 2 - offsetY * scale
        }, Math.min(0.2, scale));
    };


    listen(toolbar, 'click', (event) => {
        const button = event.target.closest('[data-mermaid-action]');
        if (!button) return;

        event.preventDefault();
        event.stopPropagation();

        const { scale } = getState();
        const action = button.dataset.mermaidAction;
        if (action === 'zoom-in') zoomAt(scale * 1.2);
        else if (action === 'zoom-out') zoomAt(scale / 1.2);
        else if (action === 'reset') resetView();
        else if (action === 'fit') fitToViewport();
    });

    // 点到图表外面或按 Esc 就交还滚轮。
    listen(ownerDocument, 'pointerdown', (event) => {
        if (ownerDocument.activeElement === viewport && !viewport.contains(event.target)) viewport.blur();
    }, { capture: true });
    listen(viewport, 'keydown', (event) => {
        if (event.key === 'Escape') viewport.blur();
    });

    listen(viewport, 'wheel', (event) => {
        // 未点中时不拦截：翻聊天记录经过图表不会被当成缩放。
        if (ownerDocument.activeElement !== viewport || event.deltaY === 0) return;
        event.preventDefault();
        event.stopPropagation();

        const rect = viewport.getBoundingClientRect();
        const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
        zoomAt(getState().scale * factor, event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });

    let dragState = null;
    listen(viewport, 'pointerdown', (event) => {
        if (event.button !== 0) return;

        // 下面的 preventDefault 会挡掉默认的点击聚焦，这里显式聚焦。
        viewport.focus({ preventScroll: true });
        const state = getState();
        dragState = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: state.translateX,
            originY: state.translateY
        };
        wrapper._vcpPointerId = event.pointerId;
        viewport.classList.add('dragging');
        viewport.setPointerCapture?.(event.pointerId);
        event.preventDefault();
    });

    listen(viewport, 'pointermove', (event) => {
        if (!dragState || dragState.pointerId !== event.pointerId) return;

        setState({
            scale: getState().scale,
            translateX: dragState.originX + event.clientX - dragState.startX,
            translateY: dragState.originY + event.clientY - dragState.startY
        });
    });

    const endDrag = (event) => {
        if (!dragState || dragState.pointerId !== event.pointerId) return;
        dragState = null;
        delete wrapper._vcpPointerId;
        viewport.classList.remove('dragging');
        viewport.releasePointerCapture?.(event.pointerId);
    };
    listen(viewport, 'pointerup', endDrag);
    listen(viewport, 'pointercancel', endDrag);
    listen(viewport, 'dblclick', (event) => {
        event.preventDefault();
        resetView();
    });

    // 初始视图固定为 100%，仅在用户点击“适应”时自动匹配视口宽高。
    // 历史加载期间容器可能尚未完成布局，不应据此覆盖默认缩放。
    resetView();
}

function cleanupMermaidViewers(contentDiv) {
    contentDiv?.querySelectorAll?.('.pele-diagram, .mermaid-error').forEach(el => {
        if (el._vcpMermaidRepairAbort) {
            try { el._vcpMermaidRepairAbort.abort(); } catch { /* abort cleanup */ }
            delete el._vcpMermaidRepairAbort;
        }
    });
    contentDiv?.querySelectorAll?.('.mermaid-viewer').forEach(wrapper => {
        wrapper._vcpDisposers?.splice(0).forEach(dispose => {
            try { dispose(); } catch { /* listener already removed */ }
        });
        const viewport = wrapper.querySelector('.mermaid-viewer-viewport');
        const pointerId = wrapper._vcpPointerId;
        if (pointerId !== undefined && viewport?.hasPointerCapture?.(pointerId)) {
            try { viewport.releasePointerCapture(pointerId); } catch { /* pointer already released */ }
        }
        wrapper.replaceChildren();
        delete wrapper._vcpPointerId;
    });
}

function getCompiledRegex(rule) {
    if (!rule?.findPattern) {
        return null;
    }

    if (mainRendererReferences?.uiHelper?.getCompiledRegex) {
        const compiled = mainRendererReferences.uiHelper.getCompiledRegex(rule.findPattern);
        return compiled?.regex || null;
    }

    if (mainRendererReferences?.uiHelper?.regexFromString) {
        return mainRendererReferences.uiHelper.regexFromString(rule.findPattern);
    }

    const regexMatch = rule.findPattern.match(/^\/(.+?)\/([gimuy]*)$/);
    if (regexMatch) {
        return new RegExp(regexMatch[1], regexMatch[2]);
    }
    return new RegExp(rule.findPattern, 'g');
}

/**
 * 应用单个正则规则到文本
 * @param {string} text - 输入文本
 * @param {Object} rule - 正则规则对象
 * @returns {string} 处理后的文本
 */
function applyRegexRule(text, rule) {
    if (!rule || !rule.findPattern || typeof text !== 'string') {
        return text;
    }

    try {
        const regex = getCompiledRegex(rule);

        if (!regex) {
            console.error('无法解析正则表达式:', rule.findPattern);
            return text;
        }

        regex.lastIndex = 0;

        // 应用替换（如果没有替换内容，则默认替换为空字符串）
        return text.replace(regex, rule.replaceWith || '');
    } catch (error) {
        console.error('应用正则规则时出错:', rule.findPattern, error);
        return text;
    }
}

function getActiveFrontendRegexRules(rules, role, depth) {
    if (!rules || !Array.isArray(rules)) {
        return [];
    }

    return rules.filter(rule => {
        if (!rule || rule.enabled === false || !rule.findPattern || !rule.applyToFrontend) return false;

        const shouldApplyToRole = rule.applyToRoles && rule.applyToRoles.includes(role);
        if (!shouldApplyToRole) return false;

        const minDepthOk = rule.minDepth === undefined || rule.minDepth === -1 || depth >= rule.minDepth;
        const maxDepthOk = rule.maxDepth === undefined || rule.maxDepth === -1 || depth <= rule.maxDepth;
        return minDepthOk && maxDepthOk;
    });
}

/**
 * 应用所有匹配的正则规则到文本（前端版本）
 * @param {string} text - 输入文本
 * @param {Array} rules - 正则规则数组
 * @param {string} role - 消息角色 ('user' 或 'assistant')
 * @param {number} depth - 消息深度（0 = 最新消息）
 * @returns {string} 处理后的文本
 */
function applyFrontendRegexRules(text, rules, role, depth) {
    if (!rules || !Array.isArray(rules) || typeof text !== 'string') {
        return text;
    }

    const activeRules = getActiveFrontendRegexRules(rules, role, depth);
    if (activeRules.length === 0) {
        return text;
    }

    return transformToolBatchText(text, source => {
        let processedText = source;
        activeRules.forEach(rule => {
            processedText = applyRegexRule(processedText, rule);
        });
        return processedText;
    });
}

/**
 * Finds special VCP blocks (Tool Requests, Daily Notes) and transforms them
 * directly into styled HTML divs, bypassing the need for markdown code fences.
 * @param {string} text The text content.
 * @param {Map} [codeBlockMap] Map of code block placeholders to their original content.
 * @returns {string} The processed text with special blocks as HTML.
 */
const transformSpecialBlocks = (...args) => templateCompiler.transformSpecialBlocks(...args);

/**
 * Transforms user's "clicked button" indicators into styled bubbles.
 * @param {string} text The text content.
 * @returns {string} The processed text.
 */
function transformUserButtonClick(text) {
    return text.replace(BUTTON_CLICK_REGEX, (match, content) => {
        const escapedContent = escapeHtml(content.trim());
        return `<span class="user-clicked-button-bubble">${escapedContent}</span>`;
    });
}

function transformVCPChatCanvas(text) {
    return text.replace(CANVAS_PLACEHOLDER_REGEX, () => {
        // Use a div for better block-level layout and margin behavior
        return `<div class="vcp-chat-canvas-placeholder">Canvas协同中<span class="thinking-indicator-dots">...</span></div>`;
    });
}

function extractSpeakableTextFromContentElement(contentElement) {
    if (!contentElement) return '';

    const contentClone = contentElement.cloneNode(true);

    // data-vcp-block-type 是特殊协议渲染块的统一边界。保留显式类名作为
    // 旧历史 DOM / 第三方渲染结果的兼容兜底；@tag 是路由提示而非正文，
    // 无论后处理高亮是否已经完成，都不应进入 TTS。
    contentClone.querySelectorAll(
        '[data-vcp-block-type], .vcp-tool-use-bubble, .vcp-tool-result-bubble, .vcp-tool-call-summary-bubble, .vcp-flowlock-bubble, .maid-diary-bubble, .maid-diary-update-bubble, .vcp-role-divider, .vcp-thought-chain-bubble, .vcp-desktop-push-placeholder, .highlighted-tag, .highlighted-alert-tag, style, script'
    ).forEach(el => el.remove());

    let speakableText = stripToolBatches(contentClone.innerText || contentClone.textContent || '');

    // DOM 块删除是主路径；下面是协议文本残留的防御性兜底。
    // 工具结果优先级最高且嵌套感知，最先整体剥离；其内部的工具请求/推送标记随之移除。
    // 工具请求扫描器不依赖换行，支持“前文<<<[TOOL_REQUEST]>>>tool_name...结束标记后文”。
    // 因此即使 Markdown 没有生成独立气泡，也不会把完整工具载荷送入 TTS。
    // Speech is conservative: DOM text may concatenate line-oriented protocol
    // closers with prose. Match nested receipt literals without requiring lines.
    const speakableToolResultRanges = [];
    const receiptMarkers = /\[\[VCP调用结果信息汇总:|VCP调用结果结束\]\]/g;
    let receiptDepth = 0;
    let receiptStart = 0;
    let receiptMarker;
    while ((receiptMarker = receiptMarkers.exec(speakableText))) {
        if (receiptMarker[0].startsWith('[[')) {
            if (receiptDepth++ === 0) receiptStart = receiptMarker.index;
        } else if (receiptDepth > 0 && --receiptDepth === 0) {
            speakableToolResultRanges.push({ start: receiptStart, end: receiptMarkers.lastIndex });
        }
    }
    if (receiptDepth > 0) speakableToolResultRanges.push({ start: receiptStart, end: speakableText.length });
    if (speakableToolResultRanges.length > 0) {
        speakableText = replaceToolResultRanges(speakableText, speakableToolResultRanges, () => '');
    }
    speakableText = replaceToolRequestBlocks(speakableText, () => '');
    speakableText = speakableText
        .replace(TOOL_CALL_SUMMARY_REGEX, '')
        .replace(ROLE_DIVIDER_REGEX, '')
        .replace(DESKTOP_PUSH_REGEX, '');

    // 上述正则是带 global 状态的共享常量，显式复位，避免后续渲染调用受影响。
    TOOL_CALL_SUMMARY_REGEX.lastIndex = 0;
    ROLE_DIVIDER_REGEX.lastIndex = 0;
    DESKTOP_PUSH_REGEX.lastIndex = 0;

    return speakableText
        // 提取可能早于异步 @tag 高亮完成，因此还需清理纯文本形式。
        // 与前端高亮语法保持一致，支持 @name 和 @!name。
        .replace(/@!?[\u4e00-\u9fa5A-Za-z0-9_]+/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Extracts <style> tags from content, scopes the CSS, and injects it into the document head.
 * @param {string} content - The raw message content string.
 * @param {string} scopeId - The unique ID for scoping.
 * @returns {{processedContent: string, styleInjected: boolean}} The content with <style> tags removed, and a flag indicating if styles were injected.
 */
function processAndInjectScopedCss(content, scopeId, options = {}) {
    let cssContent = '';
    let styleInjected = false;
    const injectStyles = options.injectStyles !== false;

    const processedContent = content.replace(STYLE_REGEX, (match, css) => {
        cssContent += css.trim() + '\n';
        // style 位于 DIV 动画岛内部时不能替换为空字符串：空行会终止
        // CommonMark raw HTML block，导致岛内后续节点被重新分段。保留不可见
        // 注释作为硬边界，既移除可执行 style，又维持 HTML 岛结构连续。
        return '<!-- VCP-SCOPED-STYLE-EXTRACTED -->';
    });

    if (options.cssChunks) {
        if (cssContent.trim()) {
            try {
                options.cssChunks.push(scopeCssCached(cssContent, scopeId));
            } catch (error) {
                console.warn('[ScopedCSS] Rejected invalid domain CSS:', error);
            }
        }
        return { processedContent, styleInjected };
    }
    if (injectStyles && (cssContent.length > 0 || options.scopedCssOverride)) {
        try {
            const scopedCss = options.scopedCssOverride ?? scopeCssCached(cssContent, scopeId);
            if (!scopedCss.trim()) {
                if (options.messageItem) {
                    options.messageItem.dataset.vcpScopedStyleState = 'rejected';
                }
                throw new SyntaxError('Scoped CSS transform returned no safe rules');
            }
            // Scope IDs are generated per message, but include the surface namespace
            // in the lookup as a hard boundary when two renderers share a document.
            const styleSelector = `style[data-vcp-scope-id="${escapeCssAttributeValue(scopeId)}"][data-vcp-surface-id="${escapeCssAttributeValue(surfaceId)}"]${options.stray ? '[data-vcp-stray]' : ':not([data-vcp-stray])'}`;
            const ownerDocument = mainRendererReferences?.document || mainRendererReferences?.chatMessagesDiv?.ownerDocument;
            if (!ownerDocument?.head) throw new Error('MessageRenderer has no owning document head');
            let styleElement = [...ownedStyleElements].find((element) => element.matches?.(styleSelector));

            if (!styleElement) {
                styleElement = ownerDocument.createElement('style');
                styleElement.type = 'text/css';
                styleElement.setAttribute('data-vcp-scope-id', scopeId);
                styleElement.setAttribute('data-vcp-surface-id', surfaceId);
                if (options.stray) styleElement.setAttribute('data-vcp-stray', '');
                ownerDocument.head.appendChild(styleElement);
                ownedStyleElements.add(styleElement);
            }

            // 流式渲染会多次经过此函数：复用节点并原子替换文本，
            // 避免同一消息累积多个样式节点或出现旧规则覆盖新规则。
            if (styleElement.textContent !== scopedCss) styleElement.textContent = scopedCss;
            styleInjected = true;
            if (options.messageItem) {
                options.messageItem.dataset.vcpScopedStyleState = 'active';
            }

            console.debug(`[ScopedCSS] Updated scoped styles for ID: #${scopeId}`, {
                sourceLength: cssContent.length,
                scopedLength: scopedCss.length
            });
        } catch (error) {
            if (options.messageItem) {
                options.messageItem.dataset.vcpScopedStyleState = 'rejected';
            }
            console.error(`[ScopedCSS] Failed to scope or inject CSS for ID: ${scopeId}`, error);
        }
    }

    return { processedContent, styleInjected };
}


function removeOwnedMessageScopeStyle(scopeId, strayOnly = false) {
    if (!scopeId) return;
    for (const styleElement of ownedStyleElements) {
        if (
            styleElement.getAttribute('data-vcp-surface-id') === surfaceId
            && styleElement.getAttribute('data-vcp-scope-id') === scopeId
            && (!strayOnly || styleElement.hasAttribute('data-vcp-stray'))
        ) {
            styleElement.remove();
            ownedStyleElements.delete(styleElement);
        }
    }
}

/**
 * 最后一道兜底：编译后的 HTML 写入页面前，把仍残留的真实 <style> 取出来。
 * 前面按源码提取，难免和 Markdown 的解析结果有出入；这里直接看解析出的节点。
 * 整条消息定稿时限定在本条消息内，单独存放，不覆盖前面已提取的规则；流式片段只去掉。
 */
function detachStrayStyles(html, contentDiv = null) {
    if (typeof html !== 'string') return html;
    const messageItem = contentDiv?.classList.contains('md-content') ? contentDiv.closest('.message-item') : null;
    const css = [];
    if (/<style\b/i.test(html)) {
        const template = (contentDiv || mainRendererReferences.chatMessagesDiv).ownerDocument.createElement('template');
        template.innerHTML = html;
        const styles = template.content.querySelectorAll('style');
        if (styles.length) {
            for (const style of styles) {
                if (messageItem?.id) css.push(scopeCssCached(style.textContent, messageItem.id));
                style.remove();
            }
            // 模板里 noscript 会解析出节点，写进页面后却是纯文本，可能重新拼出 style；它本来就不显示。
            template.content.querySelectorAll('noscript').forEach(node => node.remove());
            html = template.innerHTML;
        }
    }
    if (messageItem?.id) {
        const scopedCss = css.filter(Boolean).join('\n');
        if (scopedCss) processAndInjectScopedCss('', messageItem.id, { stray: true, scopedCssOverride: scopedCss });
        else if (contentDiv._vcpHasStrayStyle) removeOwnedMessageScopeStyle(messageItem.id, true);
        contentDiv._vcpHasStrayStyle = Boolean(scopedCss);
    }
    return html;
}

function setContentAndProcessImages(contentDiv, rawHtml, messageId) {
    imageHandler.setContentAndProcessImages(contentDiv, detachStrayStyles(rawHtml, contentDiv), messageId);
}

function processAssistantScopedHtmlContent(content, scopeId, messageItem = null, options = {}) {
    // This path also receives authoritative visible stream source before CSS extraction.
    if (options.observeProjectForge !== false && options.injectStyles !== false && messageItem) {
        const root = messageItem.closest('[data-vcp-projectforge-root]') || mainRendererReferences?.chatMessagesDiv;
        projectForgeTopicSurface.observe(root, { id: messageItem.dataset.messageId, role: 'assistant', content });
    }
    if (scopeId && collectToolBatchRanges(content).length) {
        const cssChunks = [];
        const processed = transformToolBatchText(content, source =>
            processAssistantScopedHtmlContent(source, scopeId, null, {
                ...options, injectStyles: false, cssChunks,
            }));
        if (options.cssChunks) options.cssChunks.push(...cssChunks);
        if (options.injectStyles !== false) {
            removeOwnedMessageScopeStyle(scopeId);
            if (cssChunks.length) {
                processAndInjectScopedCss('', scopeId, {
                    ...options, messageItem, scopedCssOverride: cssChunks.join('\n'),
                });
            }
        }
        if (messageItem) {
            messageItem.dataset.vcpHtmlScopeCandidate = 'true';
            if (cssChunks.length) delete messageItem.dataset.vcpInlineHtmlScoped;
            else messageItem.dataset.vcpInlineHtmlScoped = 'true';
        }
        return processed;
    }
    if (!scopeId || !containsAssistantHtmlNeedingScope(content)) {
        // 规范终稿可能移除了流式预览阶段出现过的 style；此时必须撤销旧消息级样式。
        if (options.injectStyles !== false && messageItem?.dataset?.vcpHtmlScopeCandidate === 'true') {
            removeOwnedMessageScopeStyle(scopeId);
            delete messageItem.dataset.vcpHtmlScopeCandidate;
            delete messageItem.dataset.vcpInlineHtmlScoped;
        }
        return content;
    }

    if (messageItem) {
        messageItem.dataset.vcpHtmlScopeCandidate = 'true';
        if (!containsStyleTag(content)) {
            messageItem.dataset.vcpInlineHtmlScoped = 'true';
        }
    }

    if (!containsStyleTag(content)) {
        if (options.injectStyles !== false && messageItem) {
            removeOwnedMessageScopeStyle(scopeId);
            delete messageItem.dataset.vcpScopedStyleState;
        }
        return content;
    }

    const styles = [];
    const extractStyles = (source, inThought = false) => tokenizeVcpDocument(source, { mode: options.mode || 'final' }).map(region => {
        const raw = source.slice(region.start, region.end);
        // 没闭合的思维链定稿时按普通正文显示，其中的 style 同样要限定在本条消息内；流式时整段是纯文本，不用管。
        if (region.kind === 'thought-chain' && !region.closed && !inThought && options.mode !== 'stream') {
            const bodyStart = raw.indexOf('\n') + 1;
            return raw.slice(0, bodyStart) + extractStyles(raw.slice(bodyStart), true);
        }
        if (region.kind !== 'style') return raw;
        // 未闭合的 style（回复被打断）留在正文里会被浏览器自动补全，样式作用到整个窗口。
        // 流式片段和被工具回执隔开的片段（带 cssChunks）只隐藏；整条定稿时补上闭合标签，照常限定在本条消息内。
        const extracted = '<!-- VCP-SCOPED-STYLE-EXTRACTED -->';
        if (region.closed) {
            styles.push(raw);
            return extracted;
        }
        // 末尾换行要留下，后面的工具结果必须从行首开始才认得出来；断流提示也不属于样式。
        const notice = findInterruptNotice(raw);
        const css = (notice === -1 ? raw : raw.slice(0, notice)).trimEnd();
        if (!options.cssChunks) styles.push(`${css}</style>`);
        return extracted + raw.slice(css.length);
    }).join('');
    const restoredContent = extractStyles(content);
    processAndInjectScopedCss(styles.join('\n'), scopeId, { ...options, messageItem });

    return restoredContent;
}


/**
 * Wraps raw HTML documents in markdown code fences if they aren't already.
 * An HTML document is identified by the `<!DOCTYPE html>` declaration.
 * @param {string} text The text content.
 * @returns {string} The processed text.
 */
/**
 * Wraps raw HTML documents in markdown code fences if they aren't already.
 * 🟢 跳过「始」「末」标记内的 HTML，防止工具调用参数被错误封装
 */
const ensureHtmlFenced = (...args) => templateCompiler.ensureHtmlFenced(...args);


/**
 * Removes leading whitespace from lines that appear to be HTML tags,
 * as long as they are not inside a fenced code block. This prevents
 * the markdown parser from misinterpreting indented HTML as an indented code block.
 * @param {string} text The text content.
 * @returns {string} The processed text.
 */
const deIndentHtml = (...args) => templateCompiler.deIndentHtml(...args);


/**
 * 根据对话轮次计算消息的深度。
 * @param {string} messageId - 目标消息的ID。
 * @param {Array<Message>} history - 完整的聊天记录数组。
 * @returns {number} - 计算出的深度（0代表最新一轮）。
 */
function buildTurnDepthMap(history = []) {
    const turns = [];
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].role === 'assistant') {
            const turn = { assistant: history[i], user: null };
            if (i > 0 && history[i - 1].role === 'user') {
                turn.user = history[i - 1];
                i--;
            }
            turns.push(turn); // ✅ 使用 push
        } else if (history[i].role === 'user') {
            turns.push({ assistant: null, user: history[i] });
        }
    }
    turns.reverse(); // ✅ 最后反转一次

    const depthMap = new Map();
    turns.forEach((turn, turnIndex) => {
        const depth = turns.length - 1 - turnIndex;
        if (turn.assistant?.id) {
            depthMap.set(turn.assistant.id, depth);
        }
        if (turn.user?.id) {
            depthMap.set(turn.user.id, depth);
        }
    });
    return depthMap;
}

function calculateDepthByTurns(messageId, history) {
    return buildTurnDepthMap(history).get(messageId) ?? 0;
}


/**
 * A helper function to preprocess the full message content string before parsing.
 * @param {string} text The raw text content.
 * @returns {string} The processed text.
 */
const preprocessFullContent = (...args) => templateCompiler.preprocessFullContent(...args);

function preprocessStreamTailContent(text) {
    if (!contentPipeline) {
        console.warn('[MessageRenderer] contentPipeline not initialized for stream tail, falling back to raw text');
        return text;
    }

    return templateCompiler.processStream(text);
}

function estimateStringBytes(str) {
    return typeof str === 'string' ? str.length * 2 : 0;
}

const hashStringFNV1a = (...args) => templateCompiler.hashStringFNV1a(...args);

function buildRenderSettingsFingerprint(settings = {}) {
    // 仅纳入会影响 Markdown → raw HTML 或按钮标记处理的稳定设置；后续新增渲染相关设置时可 bump RENDER_PIPELINE_VERSION。
    return JSON.stringify({
        enableAiMessageButtons: settings.enableAiMessageButtons !== false
    });
}

function shouldBypassRenderHtmlCache(text) {
    return typeof text !== 'string' || !text || text.length > RENDER_HTML_CACHE_MAX_TEXT_LENGTH;
}

function buildRenderSourceFingerprint(text) {
    // Two 32-bit accumulators in one traversal. This is a probabilistic cache
    // fingerprint, not a cryptographic identity or a proof of source equality.
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
        const char = text.charCodeAt(i);
        first = Math.imul(first ^ char, 0x01000193);
        second = Math.imul(second ^ char, 0x5bd1e995);
        second ^= second >>> 13;
    }
    return JSON.stringify([
        first >>> 0, second >>> 0, text.length, text.slice(0, 64), text.slice(-64)
    ]);
}

function buildRenderHtmlCacheKey(text, options = {}) {
    const settings = options.settings || mainRendererReferences.globalSettingsRef.get();
    const messageRole = options.messageRole || 'assistant';
    const depth = options.depth ?? 0;

    return [
        RENDER_PIPELINE_VERSION,
        messageRole,
        depth,
        buildRenderSettingsFingerprint(settings),
        options.resultOrdinal || 0,
        Boolean(options.batchDomain),
        buildRenderSourceFingerprint(text)
    ].join('|');
}

function getRenderHtmlCache(key) {
    const entry = renderHtmlCache.get(key);
    if (!entry) return null;

    renderHtmlCache.delete(key);
    entry.lastUsed = Date.now();
    entry.hits += 1;
    renderHtmlCache.set(key, entry);
    renderHtmlCacheStats.hits += 1;

    return entry.template;
}

function trimRenderHtmlCache() {
    while (
        renderHtmlCacheBytes > RENDER_HTML_CACHE_MAX_BYTES ||
        renderHtmlCache.size > RENDER_HTML_CACHE_MAX_ENTRIES
    ) {
        const oldestKey = renderHtmlCache.keys().next().value;
        if (oldestKey === undefined) break;

        const oldest = renderHtmlCache.get(oldestKey);
        renderHtmlCacheBytes -= oldest?.size || 0;
        renderHtmlCache.delete(oldestKey);
        renderHtmlCacheStats.evictions += 1;
    }
}

function setRenderHtmlCache(key, template) {
    // Lazy payloads are necessary to restore tools after DOM cleanup; include them
    // and metadata in the budget rather than hiding them in an unbounded side map.
    const size = estimateStringBytes(key) + estimateStringBytes(template.html)
        + template.tools.reduce((bytes, entry) => bytes
            + estimateStringBytes(entry.id) + estimateStringBytes(entry.type)
            + estimateStringBytes(entry.raw) + estimateStringBytes(JSON.stringify(entry.meta)) + 8, 0);
    if (size <= 0 || size > RENDER_HTML_CACHE_MAX_SINGLE_BYTES) {
        return;
    }

    if (renderHtmlCache.has(key)) {
        const old = renderHtmlCache.get(key);
        renderHtmlCacheBytes -= old?.size || 0;
        renderHtmlCache.delete(key);
    }

    renderHtmlCache.set(key, {
        template,
        size,
        hits: 0,
        lastUsed: Date.now()
    });
    renderHtmlCacheBytes += size;

    trimRenderHtmlCache();
}

function clearRenderHtmlCache() {
    renderHtmlCache.clear();
    renderHtmlCacheBytes = 0;
    knownMessageHeights.clear();
    cachedShellWidth = 0;
    cachedOverflowShellWidth = 0;
    cachedScrollbarWidth = 0;
    cachedVerticalChrome = null;
}

const KNOWN_MESSAGE_HEIGHT_MAX_ENTRIES = 2500;
const knownMessageHeights = new Map();
let cachedShellWidth = 0;
let cachedOverflowShellWidth = 0;
let cachedScrollbarWidth = 0;
let cachedVerticalChrome = null;

function refreshCachedScrollbarMetrics(renderRoot = null) {
    const root = renderRoot || mainRendererReferences?.chatMessagesDiv;
    if (!root) return 0;
    const scrollContainer = root.closest?.('.chat-messages-container') || root;
    const rootWidth = root.clientWidth || 0;
    if (rootWidth > 0 && scrollContainer.scrollHeight > scrollContainer.clientHeight) {
        const sb = Math.max(0, (scrollContainer.offsetWidth || 0) - (scrollContainer.clientWidth || 0));
        if (sb >= 0 && sb <= 32) cachedScrollbarWidth = sb;
        cachedOverflowShellWidth = rootWidth;
        cachedShellWidth = rootWidth;
    }
    return rootWidth;
}

function resolveExpectedOverflowShellWidth(renderRoot = null, messageCount = 0) {
    const root = renderRoot || mainRendererReferences?.chatMessagesDiv;
    const liveWidth = root?.clientWidth || cachedShellWidth || 0;
    if (!(liveWidth > 0)) return cachedOverflowShellWidth || 0;
    const scrollContainer = root?.closest?.('.chat-messages-container') || root;
    if (scrollContainer && scrollContainer.scrollHeight > scrollContainer.clientHeight) {
        return liveWidth;
    }
    if (messageCount > 5 && cachedScrollbarWidth > 0) {
        const predicted = Math.max(1, liveWidth - cachedScrollbarWidth);
        if (cachedOverflowShellWidth > 0 && Math.abs(cachedOverflowShellWidth - predicted) <= 2) {
            return cachedOverflowShellWidth;
        }
        return predicted;
    }
    return liveWidth;
}

function matchesShellWidth(knownWidth, targetWidth, altWidth = 0) {
    if (!(knownWidth > 0)) return false;
    if (targetWidth > 0 && Math.abs(knownWidth - targetWidth) <= 2) return true;
    if (altWidth > 0 && Math.abs(knownWidth - altWidth) <= 2) return true;
    return false;
}

function readVerticalChromeOnce(item) {
    if (cachedVerticalChrome !== null) return cachedVerticalChrome;
    const view = item?.ownerDocument?.defaultView;
    if (!view?.getComputedStyle) return 0;
    const cs = view.getComputedStyle(item);
    const total = (Number.parseFloat(cs.paddingTop) || 0)
        + (Number.parseFloat(cs.paddingBottom) || 0)
        + (Number.parseFloat(cs.borderTopWidth) || 0)
        + (Number.parseFloat(cs.borderBottomWidth) || 0);
    cachedVerticalChrome = Number.isFinite(total) && total >= 0 ? total : 0;
    return cachedVerticalChrome;
}

function computeMessageSourceSignature(message) {
    if (!message || typeof message !== 'object') return '';
    const contentSig = typeof message.content === 'string'
        ? `s:${buildRenderSourceFingerprint(message.content)}`
        : `o:${typeof message.content?.text === 'string' ? buildRenderSourceFingerprint(message.content.text) : '0'}`;
    let segSig = 'g:0';
    if (Array.isArray(message.assistantSegments)) {
        const parts = [String(message.assistantSegments.length)];
        for (let i = 0; i < message.assistantSegments.length; i++) {
            const seg = message.assistantSegments[i];
            if (seg?.tool_call_draft) parts.push(`d:${buildRenderSourceFingerprint(JSON.stringify(seg.tool_call_draft))}`);
            if (typeof seg?.content === 'string') {
                parts.push(`c:${buildRenderSourceFingerprint(seg.content)}`);
            } else if (Array.isArray(seg?.tool_calls)) {
                const tcSig = seg.tool_calls.map(tc => {
                    const name = tc?.function?.name || tc?.name || '';
                    const args = typeof tc?.function?.arguments === 'string'
                        ? tc.function.arguments
                        : JSON.stringify(tc?.function?.arguments ?? tc?.arguments ?? '');
                    return `${tc?.id || ''}:${name}:${buildRenderSourceFingerprint(args)}`;
                }).join(',');
                parts.push(`t:${seg.tool_calls.length}:${tcSig}`);
            } else {
                parts.push(`k:${seg?.type || ''}`);
            }
        }
        segSig = `g:${parts.join(';')}`;
    }
    let attSig = 'a:0';
    if (Array.isArray(message.attachments) && message.attachments.length > 0) {
        const parts = message.attachments.map(att => {
            const fp = `${att?.id || ''}|${att?._clientEditUid || ''}|${att?.name || ''}|${att?.type || ''}|${att?.src || ''}|${att?.internalPath || ''}|${att?.size || ''}|${att?.hiddenInContext === true ? 1 : 0}|${att?.excludedFromContext === true ? 1 : 0}|${att?.isLiveReference === true ? 1 : 0}|${att?.updatedAt || ''}`;
            return buildRenderSourceFingerprint(fp);
        });
        attSig = `a:${message.attachments.length}:${parts.join(';')}`;
    }
    return `${message.role || ''}|${message.isThinking ? 1 : 0}|${message.excludedFromContext === true ? 1 : 0}|${contentSig}|${segSig}|${attSig}`;
}

function recordKnownMessageHeight(item, explicitDims = null) {
    const id = item?.dataset?.messageId;
    const renderRoot = mainRendererReferences?.chatMessagesDiv;
    const rootWidth = Number.isFinite(explicitDims?.shellWidth) && explicitDims.shellWidth > 0
        ? explicitDims.shellWidth
        : (renderRoot?.clientWidth || cachedShellWidth || (Number.isFinite(explicitDims?.rootWidth) ? explicitDims.rootWidth : 0));
    const containerWidth = Number.isFinite(explicitDims?.rootWidth) && explicitDims.rootWidth > 0
        ? explicitDims.rootWidth
        : (renderRoot?.closest?.('.chat-messages-container')?.clientWidth || rootWidth);
    if (!id || !(rootWidth > 0)) return;
    const explicitHeight = typeof explicitDims === 'number' ? explicitDims : explicitDims?.shellHeight;
    const explicitContent = typeof explicitDims === 'object' && explicitDims ? explicitDims.contentHeight : null;
    const height = Number.isFinite(explicitHeight) && explicitHeight > 0
        ? explicitHeight
        : Number.parseFloat(item.dataset?.vcpMeasuredHeight);
    if (!Number.isFinite(height) || !(height > 0)) return;
    const reliable = (Number.isFinite(explicitHeight) && explicitHeight > 0)
        || item.dataset?.vcpDomEvicted === 'true'
        || height > 120
        || visibilityOptimizer.isMessageInHotZone?.(item) === true;
    if (!reliable) return;
    const prev = knownMessageHeights.get(id);
    const sameWidthPrev = prev && Math.abs(prev.width - rootWidth) <= 2 ? prev : null;
    const contentHeight = Number.isFinite(explicitContent) && explicitContent > 0
        ? explicitContent
        : (sameWidthPrev?.contentHeight ?? null);
    const chrome = readVerticalChromeOnce(item);
    const intrinsicHeight = Math.max(1, height - chrome);
    const evictable = explicitDims?.evictable === true ? true : Boolean(sameWidthPrev?.evictable);
    const previewText = typeof explicitDims?.previewText === 'string'
        ? explicitDims.previewText
        : (sameWidthPrev?.previewText ?? null);
    const signature = typeof explicitDims?.signature === 'string'
        ? explicitDims.signature
        : (sameWidthPrev?.signature ?? null);
    if (knownMessageHeights.has(id)) knownMessageHeights.delete(id);
    knownMessageHeights.set(id, {
        shellHeight: height,
        contentHeight,
        intrinsicHeight,
        width: rootWidth,
        containerWidth,
        evictable,
        previewText,
        signature,
    });
    while (knownMessageHeights.size > KNOWN_MESSAGE_HEIGHT_MAX_ENTRIES) {
        const oldest = knownMessageHeights.keys().next().value;
        if (oldest === undefined) break;
        knownMessageHeights.delete(oldest);
    }
}

function applyKnownMessageHeight(messageItem, message, renderRoot, expectedWidthHint = 0) {
    const messageId = message?.id;
    if (!messageItem || !messageId) return;
    const known = knownMessageHeights.get(messageId);
    if (!known) return;
    const liveWidth = renderRoot?.clientWidth || cachedShellWidth || 0;
    const expectedWidth = expectedWidthHint > 0
        ? expectedWidthHint
        : resolveExpectedOverflowShellWidth(renderRoot, mainRendererReferences?.currentChatHistoryRef?.get?.()?.length || 0);
    if (!matchesShellWidth(known.width, expectedWidth, liveWidth)) return;
    knownMessageHeights.delete(messageId);
    knownMessageHeights.set(messageId, known);
    const intrinsic = known.intrinsicHeight > 0 ? known.intrinsicHeight : known.shellHeight;
    messageItem.style.containIntrinsicSize = `auto ${intrinsic}px`;
    messageItem.dataset.vcpMeasuredHeight = String(known.shellHeight);
    if (known.contentHeight > 0 && known.signature && known.signature === computeMessageSourceSignature(message)) {
        messageItem.dataset.vcpKnownShellHeight = String(known.shellHeight);
        messageItem.dataset.vcpKnownContentHeight = String(known.contentHeight);
        messageItem.dataset.vcpKnownWidth = String(known.containerWidth || known.width);
    }
}

const renderMarkdownToHtmlUncached = (...args) => templateCompiler.renderMarkdownToHtmlUncached(...args);

function renderMarkdownToHtml(text, options = {}) {
    if (isContextCheckpoint(options.message)) {
        const meta = options.message.contextCompaction;
        const fidelity = meta.fidelity;
        const fidelityBadge = fidelity && Number.isFinite(fidelity.total) && fidelity.total > 0
            ? ` · 标识符 ${fidelity.preserved}/${fidelity.total}${fidelity.total > fidelity.preserved ? ' ⚠' : ''}`
            : '';
        const continuity = meta.continuity;
        const continuityBadge = continuity?.applicable && continuity.windows > 0
            ? ` · 未决 ${continuity.anchors.preserved}/${continuity.anchors.total}${continuity.openIssuesDropped || continuity.anchors.preserved < continuity.anchors.total ? ' ⚠' : ''}`
            : '';
        const summary = `上下文智能压缩 · ${meta.sourceCount || 0} 条历史 · ${meta.diaries?.length || 0} 篇日记${fidelityBadge}${continuityBadge}`;
        const auditLines = [];
        if (fidelity && Number.isFinite(fidelity.total) && fidelity.total > fidelity.preserved) {
            const samples = [
                ...(fidelity.missing?.path || []),
                ...(fidelity.missing?.hash || []),
                ...(fidelity.missing?.url || []),
            ];
            auditLines.push(`标识符缺失 ${fidelity.total - fidelity.preserved}/${fidelity.total}：${samples.slice(0, 8).join('、')}${samples.length > 8 ? ' …' : ''}`);
        }
        if (continuity?.applicable && continuity.windows > 0) {
            if (continuity.openIssuesDropped) {
                auditLines.push(`旧快照有 ${continuity.windows} 个未决窗口，新快照未再出现未决标记（可能已解决或被丢弃）`);
            }
            if (continuity.anchors.total > continuity.anchors.preserved) {
                auditLines.push(`未决项标识符未承接：${continuity.anchors.missing.slice(0, 8).join('、')}`);
            }
        }
        const auditHtml = auditLines.length
            ? `<div class="vcp-context-checkpoint-audit">${auditLines.map(line => `<div class="vcp-context-checkpoint-audit-line">${escapeHtml(line)}</div>`).join('')}</div>`
            : '';
        const body = escapeHtml(String(options.message.content || '')).replace(/\r\n?|\n/g, '&#10;');
        return `<details class="vcp-context-checkpoint" data-vcp-block-type="context-checkpoint" data-vcp-preserve-children="true"><summary data-vcp-system-control="true">${escapeHtml(summary)}</summary><div class="vcp-context-checkpoint-body">${auditHtml}${body}</div></details>`;
    }
    const markedInstance = mainRendererReferences.markedInstance;
    if (!markedInstance) return escapeHtml(text);

    if (shouldBypassRenderHtmlCache(text)) {
        renderHtmlCacheStats.skips += 1;
        return renderMarkdownToHtmlUncached(text, options);
    }

    const cacheKey = buildRenderHtmlCacheKey(text, options);
    const cachedTemplate = getRenderHtmlCache(cacheKey);
    if (cachedTemplate !== null) {
        return hydrateRenderTemplate(cachedTemplate);
    }

    renderHtmlCacheStats.misses += 1;
    // Scoped CSS extraction/injection happens at the caller before this pure
    // template stage. Media, events and scripts are still processed after mount.
    const template = buildRenderTemplate(text, options);
    setRenderHtmlCache(cacheKey, template);
    return hydrateRenderTemplate(template);
}

function parseFullMarkdown(text, options = {}) {
    return renderMarkdownToHtml(text, options);
}

/**
 * 查找流式文本中最后一个尚未闭合的代码围栏。
 * 返回围栏前正文、语言名和原始代码，使流式渲染不再依赖 marked 对残缺围栏的容错行为。
 */
function findUnclosedStreamCodeFence(text) {
    if (typeof text !== 'string' || (!text.includes('```') && !text.includes('~~~'))) {
        return null;
    }

    const normalizedText = text.replace(/\r\n?/g, '\n');
    const lines = normalizedText.split('\n');
    let activeFence = null;
    let offset = 0;

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);

        if (match) {
            const marker = match[1];
            const markerChar = marker[0];
            const trailingText = match[2] || '';

            if (!activeFence) {
                const infoString = trailingText.trim();
                const language = (infoString.split(/\s+/)[0] || '')
                    .replace(/[^\w#+.-]/g, '');

                activeFence = {
                    char: markerChar,
                    length: marker.length,
                    startOffset: offset,
                    contentOffset: offset + line.length + (lineIndex < lines.length - 1 ? 1 : 0),
                    language
                };
            } else if (
                markerChar === activeFence.char &&
                marker.length >= activeFence.length &&
                trailingText.trim() === ''
            ) {
                activeFence = null;
            }
        }

        offset += line.length;
        if (lineIndex < lines.length - 1) offset += 1;
    }

    if (!activeFence) return null;

    return {
        prefix: normalizedText.slice(0, activeFence.startOffset),
        code: normalizedText.slice(activeFence.contentOffset),
        language: activeFence.language
    };
}

function findUnclosedStreamThoughtChain(text) {
    if (
        typeof text !== 'string' ||
        (!text.includes('[--- VCP元思考链') && !/<(?:think(?:ing)?|thought(?:s)?)>/i.test(text))
    ) {
        return null;
    }

    const normalizedText = text.replace(/\r\n?/g, '\n');
    const lines = normalizedText.split('\n');
    let activeFence = null;
    let activeThought = null;
    let offset = 0;

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);

        if (fenceMatch) {
            const marker = fenceMatch[1];
            const trailingText = fenceMatch[2] || '';

            if (!activeFence) {
                activeFence = { char: marker[0], length: marker.length };
            } else if (
                marker[0] === activeFence.char &&
                marker.length >= activeFence.length &&
                trailingText.trim() === ''
            ) {
                activeFence = null;
            }
        } else if (!activeFence) {
            if (!activeThought) {
                const customStart = line.match(
                    /^[ \t]*\[--- VCP元思考链(?::\s*"[^"]*")?\s*---\][ \t]*$/
                );
                const conventionalStart = line.match(
                    /^[ \t]*<(think(?:ing)?|thought(?:s)?)>[ \t]*(.*)$/i
                );

                if (customStart) {
                    activeThought = { startIndex: offset, type: 'custom' };
                } else if (conventionalStart) {
                    const type = conventionalStart[1].toLowerCase();
                    const trailingContent = conventionalStart[2] || '';
                    const sameLineEndRegex = /<\/(?:think(?:ing)?|thought(?:s)?)>[ \t]*$/i;
                    if (!sameLineEndRegex.test(trailingContent)) {
                        activeThought = { startIndex: offset, type };
                    }
                }
            } else {
                const isEnd = activeThought.type === 'custom'
                    ? /^[ \t]*\[--- 元思考链结束 ---\][ \t]*$/.test(line)
                    : /<\/(?:think(?:ing)?|thought(?:s)?)>[ \t]*$/i.test(line);

                if (isEnd) {
                    activeThought = null;
                }
            }
        }

        offset += line.length;
        if (lineIndex < lines.length - 1) offset += 1;
    }

    if (!activeThought) return null;

    return {
        prefix: normalizedText.slice(0, activeThought.startIndex),
        thought: normalizedText.slice(activeThought.startIndex),
        startIndex: activeThought.startIndex,
        type: activeThought.type
    };
}

function parseStreamTailMarkdown(text, options = {}) {
    if (collectToolBatchRanges(text).length) {
        return composeToolBatchHtml(splitToolBatchDomains(text), domain =>
            domain.type === 'text'
                ? parseStreamTailMarkdown(domain.source)
                : renderMarkdownToHtmlUncached(domain.source, { batchDomain: true }),
            mainRendererReferences.document || mainRendererReferences.chatMessagesDiv?.ownerDocument);
    }
    const markedInstance = mainRendererReferences.markedInstance;
    if (!markedInstance) return escapeHtml(text);

    // 工具结果优先级最高：完整工具结果先于任何流式预处理与协议扫描封存为占位符，
    // 其内部的 DESKTOP_PUSH / TOOL_REQUEST / <think> / 围栏等不能开启流尾隔离域，
    // 也不会被 marked 按原始 Markdown/HTML 解释。流尾只做安全的转义预览；
    // 规范气泡由稳定区或终态完整渲染生成（避免每帧登记大内容懒加载条目）。
    const streamToolResults = new Map();
    const closedToolResultRanges = collectClosedToolResultRanges(text);
    const sourceText = closedToolResultRanges.length > 0
        ? replaceToolResultRanges(text, closedToolResultRanges, (match) => {
            const placeholder = `<!--VCP_STREAM_TOOL_RESULT_${streamToolResults.size}-->`;
            streamToolResults.set(placeholder, match);
            return `\n\n${placeholder}\n\n`;
        })
        : text;
    const STREAM_TOOL_RESULT_PLACEHOLDER_REGEX = /<!--VCP_STREAM_TOOL_RESULT_\d+-->/g;
    // HTML 输出：占位符 → 转义后的封印预览。
    const restoreToolResultHtml = (html) => streamToolResults.size === 0 ? html : html.replace(
        STREAM_TOOL_RESULT_PLACEHOLDER_REGEX,
        (placeholder) => {
            const raw = streamToolResults.get(placeholder);
            return raw === undefined
                ? placeholder
                : `<pre class="vcp-stream-tool-result-sealed"><code>${escapeHtml(raw)}</code></pre>`;
        }
    );
    // 将要被整体转义显示的源码：占位符 → 原文，避免把占位符本身显示给用户。
    const restoreToolResultSource = (source) => streamToolResults.size === 0 ? source : source.replace(
        STREAM_TOOL_RESULT_PLACEHOLDER_REGEX,
        (placeholder) => streamToolResults.get(placeholder) ?? placeholder
    );

    const processedText = preprocessStreamTailContent(sourceText);

    // 工具请求、工具结果、桌面推送和思维链都属于流式隔离域。按源码中最早出现的入口决定
    // 封印边界，禁止后续协议扫描或 Markdown 原始 HTML 解释进入其不可信载荷。
    const unclosedToolBlock = findEarliestUnclosedToolBlock(processedText);
    const unclosedThoughtChain = findUnclosedStreamThoughtChain(processedText);
    const sealedBlock = [unclosedToolBlock, unclosedThoughtChain]
        .filter(Boolean)
        .sort((a, b) => a.startIndex - b.startIndex)[0];

    if (sealedBlock) {
        const prefixHtml = sealedBlock.prefix
            ? restoreToolResultHtml(parseMarkdownWithInlineTagGuard(markedInstance, sealedBlock.prefix))
            : '';
        const isThoughtChain = sealedBlock === unclosedThoughtChain;
        const sealedText = restoreToolResultSource(isThoughtChain ? sealedBlock.thought : sealedBlock.content);
        let sealClass = 'vcp-stream-tool-request-sealed';
        if (isThoughtChain) {
            sealClass = 'vcp-stream-thought-chain-sealed';
        } else if (sealedBlock.type === 'tool-result') {
            sealClass = 'vcp-stream-tool-result-sealed';
        } else if (sealedBlock.type === 'desktop-push') {
            sealClass = 'vcp-stream-desktop-push-sealed';
        }
        return `${prefixHtml}<pre class="${sealClass}"><code>${escapeHtml(sealedText)}</code></pre>`;
    }

    const unclosedFence = findUnclosedStreamCodeFence(processedText);

    if (!unclosedFence) {
        return restoreToolResultHtml(parseMarkdownWithInlineTagGuard(markedInstance, processedText));
    }

    const prefixHtml = unclosedFence.prefix
        ? restoreToolResultHtml(parseMarkdownWithInlineTagGuard(markedInstance, unclosedFence.prefix))
        : '';
    const languageClass = unclosedFence.language
        ? ` language-${escapeHtml(unclosedFence.language)}`
        : '';
    const codeSource = restoreToolResultSource(unclosedFence.code).replace(/\r\n?/g, '\n');
    // Only offer an already parsed, wholly literal tail. Protocol sealing,
    // prefix Markdown and complete fences always use their canonical path.
    if (!unclosedFence.prefix && options.patchOpenCode?.(codeSource, unclosedFence.language)) return null;
    const codeLines = codeSource.split('\n');
    const completedLineCount = Math.max(0, codeLines.length - 1);
    const lineHtml = codeLines.map((lineText, lineIndex) => {
        const escapedLine = lineText ? escapeHtml(lineText) : '&#8203;';
        const completedAttribute = lineIndex < completedLineCount
            ? ' data-vcp-stream-code-completed="true"'
            : '';
        return `<span class="vcp-stream-code-line" data-vcp-key="stream-code-line-${lineIndex}" data-vcp-stream-code-line="${lineIndex}"${completedAttribute}>${escapedLine}</span>`;
    }).join('');

    // 流式解析阶段直接输出稳定的逐行 DOM，避免每帧在 streamManager 中重建全部代码行。
    return `${prefixHtml}<pre class="vcp-stream-code-block"><code class="vcp-stream-code-lines${languageClass}">${lineHtml}</code></pre>`;
}

function prepareFinalTextForRender(messageId, rawText, role = 'assistant', historyOverride = null) {
    let textToRender = (typeof rawText === 'string') ? rawText : (rawText?.text || "[内容格式异常]");
    const history = Array.isArray(historyOverride) ? historyOverride : mainRendererReferences.currentChatHistoryRef.get();
    const messageInHistory = history.find(m => m.id === messageId);

    if ((messageInHistory?.role || role) === 'user') {
        textToRender = prepareUserMessageText(textToRender);
    }

    const depth = calculateDepthByTurns(messageId, history);
    const currentSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const agentConfigForRegex = currentSelectedItem?.config || currentSelectedItem;
    const effectiveRole = messageInHistory?.role || role;

    if (agentConfigForRegex?.stripRegexes && Array.isArray(agentConfigForRegex.stripRegexes)) {
        textToRender = applyFrontendRegexRules(textToRender, agentConfigForRegex.stripRegexes, effectiveRole, depth);
    }

    return { text: textToRender, depth, role: effectiveRole };
}

/**
 * 🟢 独立渲染单个工具结果块为 HTML
 * 从 transformSpecialBlocks 中提取出来，支持工具结果内部的完整 Markdown 渲染
 * （表格、代码围栏等），同时避免与外部 Markdown 解析器产生冲突。
 * @param {string} fullMatch - 完整的工具结果文本（含 [[VCP调用结果信息汇总: ... VCP调用结果结束]] 标记）
 * @returns {string} 渲染后的 HTML
 */
const renderToolResultBlock = (...args) => templateCompiler.renderToolResultBlock(...args);

/**
 * 🟢 在 Markdown 解析后恢复工具结果占位符为渲染好的 HTML
 * @param {string} html - marked.parse() 输出的 HTML
 * @param {Map|null} toolResultMap - 占位符到原始工具结果文本的映射
 * @returns {string} 恢复后的 HTML
 */
const renderToolCallSummaryHtml = (...args) => templateCompiler.renderToolCallSummaryHtml(...args);

const renderToolBatchBody = (...args) => templateCompiler.renderToolBatchBody(...args);

const restoreRenderedToolResults = (...args) => templateCompiler.restoreRenderedToolResults(...args);

// 隐藏图标（Eye-Off：当前正常注入，点击后在上下文中隐藏）
const TOOL_RESULT_HIDE_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;

// 显示/恢复图标（Eye：当前已被隐藏，点击后恢复注入上下文）
const TOOL_RESULT_SHOW_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;

const TOOL_RESULT_DELETE_ICON = TOOL_RESULT_HIDE_ICON; // 兼容旧引用

/**
 * 原地无损同步单个工具结果气泡的显隐 DOM 状态与原文哈希，
 * 避免因调用 updateMessageContent 重绘整条消息而导致高度瞬时塌缩与视口上抬回弹。
 */
function syncToolResultBubbleVisibilityDom(bubble, button, updatedRawBlock, targetHidden) {
    if (!bubble || !bubble.isConnected) return false;

    const nextHash = hashStringFNV1a(updatedRawBlock);
    bubble.dataset.vcpToolResultHash = nextHash;
    bubble.classList.toggle('vcp-tool-result-bubble--hidden', targetHidden);

    const lazyId = bubble.dataset.vcpLazyToolId;
    if (lazyId && lazyToolContents.has(lazyId)) {
        const entry = lazyToolContents.get(lazyId);
        if (entry) entry.raw = updatedRawBlock;
    }

    const toggleBtn = button || bubble.querySelector('.vcp-tool-result-delete-btn, .vcp-tool-result-toggle-btn');
    if (toggleBtn) {
        const btnTitle = targetHidden
            ? '当前已从上下文中隐藏（点击恢复注入）'
            : '当前已注入上下文（点击在上下文中隐藏）';
        toggleBtn.classList.toggle('is-hidden', targetHidden);
        toggleBtn.dataset.vcpHidden = targetHidden ? 'true' : 'false';
        toggleBtn.title = btnTitle;
        toggleBtn.setAttribute('aria-label', btnTitle);
        toggleBtn.innerHTML = targetHidden ? TOOL_RESULT_HIDE_ICON : TOOL_RESULT_SHOW_ICON;
    }

    const header = bubble.querySelector(':scope > .vcp-tool-result-header');
    if (header && !bubble.classList.contains('vcp-tool-presented')) {
        let badge = header.querySelector(':scope > .vcp-tool-result-hidden-badge');
        if (targetHidden && !badge) {
            badge = header.ownerDocument.createElement('span');
            badge.className = 'vcp-tool-result-hidden-badge';
            badge.title = '当前工具结果已排除，后续对话不会注入到AI上下文中';
            badge.textContent = '已隐藏';
            const toggleIcon = header.querySelector(':scope > .vcp-result-toggle-icon');
            if (toggleIcon) {
                header.insertBefore(badge, toggleIcon);
            } else if (toggleBtn && toggleBtn.parentElement === header) {
                header.insertBefore(badge, toggleBtn);
            } else {
                header.appendChild(badge);
            }
        } else if (!targetHidden && badge) {
            badge.remove();
        }
    }

    return true;
}

/**
 * 切换工具结果的显隐状态（从上下文中隐藏或恢复）。
 */
function handleToolResultDeleteClick(button) {
    const bubble = button.closest('.vcp-tool-result-bubble');
    const messageItem = button.closest('.message-item');
    if (!bubble || !messageItem) return;

    const ordinal = Number.parseInt(bubble.dataset.vcpToolResultIndex, 10);
    const isCurrentlyHidden = button.dataset.vcpHidden === 'true';
    const targetHidden = !isCurrentlyHidden;

    toggleToolResultVisibilityInMessage(
        messageItem,
        Number.isInteger(ordinal) ? ordinal : -1,
        bubble.dataset.vcpToolResultHash || '',
        targetHidden,
        bubble,
        button
    );
}

/**
 * 在消息原始内容中切换工具结果的隐藏状态并持久化。
 * 隐藏后其效果与原先垃圾桶删除一致（在发给 AI 的上下文中完全剔除，节省 Token 且不干扰对话），
 * 且具备完全无损性，用户随时可以再次点击恢复注入。
 */
function collectRenderedToolResultBubbles(messageItem) {
    const contentRoot = messageItem?.querySelector?.('.md-content') || messageItem;
    if (!contentRoot?.querySelectorAll) return [];
    return [...contentRoot.querySelectorAll('.vcp-tool-result-bubble')].filter(bubble =>
        !bubble.parentElement?.closest?.('.vcp-tool-result-bubble'));
}

function refreshKnownMessageSignature(messageId, updatedMessage) {
    if (!messageId || !updatedMessage || !knownMessageHeights.has(messageId)) return;
    const prev = knownMessageHeights.get(messageId);
    if (prev) {
        knownMessageHeights.set(messageId, {
            ...prev,
            signature: computeMessageSourceSignature(updatedMessage),
        });
    }
}

function inspectMessageContextVisibility(message) {
    return inspectRawMessageContextVisibility(message, {
        isCheckpoint: isContextCheckpoint(message),
    });
}

function toggleToolResultVisibilityInMessage(messageItem, ordinal, hash, targetHidden, bubbleElement = null, buttonElement = null) {
    const notify = (text, type = 'info') => mainRendererReferences.uiHelper?.showToastNotification?.(text, type);
    const messageId = messageItem?.dataset?.messageId;
    if (!messageId) return false;

    if (
        messageItem.classList.contains('streaming')
        || messageItem.classList.contains('thinking')
        || messageItem.classList.contains('editing')
        || messageItem.classList.contains('message-item-editing')
        || messageItem.classList.contains('side-chat-editing')
        || streamManager.isMessageActive?.(messageId)
    ) {
        notify('消息仍在生成或编辑中，暂时无法修改工具结果状态', 'warning');
        return false;
    }

    const history = [...mainRendererReferences.currentChatHistoryRef.get()];
    const messageIndex = history.findIndex(m => m.id === messageId);
    if (messageIndex === -1) {
        notify('未在历史记录中找到该消息', 'error');
        return false;
    }

    const message = history[messageIndex];
    const isTextObject = !!message.content && typeof message.content === 'object' && typeof message.content.text === 'string';
    const content = typeof message.content === 'string' ? message.content : (isTextObject ? message.content.text : null);
    if (typeof content !== 'string') {
        notify('消息内容格式异常，无法修改工具结果状态', 'error');
        return false;
    }

    const renderedBubbles = collectRenderedToolResultBubbles(messageItem);
    const domOrdinal = (bubbleElement && messageItem.contains(bubbleElement))
        ? renderedBubbles.indexOf(bubbleElement)
        : -1;
    const effectiveOrdinal = domOrdinal >= 0 ? domOrdinal : ordinal;

    const matches = collectClosedToolResultRanges(content).map((range, index) => {
        const raw = content.slice(range.start, range.end);
        return {
            start: range.start,
            end: range.end,
            ordinal: index,
            hash: hashStringFNV1a(raw),
            raw
        };
    });

    let target = null;
    const hashMatches = hash ? matches.filter(item => item.hash === hash) : [];
    if (hashMatches.length > 0) {
        target = hashMatches.reduce((best, cur) =>
            Math.abs(cur.ordinal - effectiveOrdinal) < Math.abs(best.ordinal - effectiveOrdinal) ? cur : best);
    } else if (effectiveOrdinal >= 0 && effectiveOrdinal < matches.length) {
        target = matches[effectiveOrdinal];
    }

    if (!target) {
        notify('未能在原始内容中定位该工具结果', 'error');
        return false;
    }

    const originalContentSnapshot = JSON.stringify(message.content);
    const updatedRawBlock = setToolResultHidden(target.raw, targetHidden);
    const newText = content.slice(0, target.start) + updatedRawBlock + content.slice(target.end);
    const nextSegments = Array.isArray(message.assistantSegments)
        ? applyTextReplacementsToAssistantSegments(message.assistantSegments, content, [
            { start: target.start, end: target.end, raw: updatedRawBlock }
        ])
        : undefined;

    const updatedMessage = {
        ...message,
        content: isTextObject ? { ...message.content, text: newText } : newText,
        ...(nextSegments !== undefined ? { assistantSegments: nextSegments } : {}),
    };
    const updatedContentSnapshot = JSON.stringify(updatedMessage.content);
    history[messageIndex] = updatedMessage;
    mainRendererReferences.currentChatHistoryRef.set(history);
    messageItem._vcpMessageModel = updatedMessage;
    refreshKnownMessageSignature(messageId, updatedMessage);

    const selectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const topicId = mainRendererReferences.currentTopicIdRef.get();
    if (selectedItem?.id && topicId && mainRendererReferences.historyMutationAuthority) {
        void mainRendererReferences.historyMutationAuthority.mutate({
            itemId: selectedItem.id,
            itemType: selectedItem.type,
            topicId,
            category: targetHidden ? 'tool-result-hide' : 'tool-result-show',
        }, latest => {
            const index = latest.findIndex(item => item.id === messageId);
            if (index < 0) throw new Error('消息已删除，请刷新');
            const latestSnapshot = JSON.stringify(latest[index].content);
            if (latestSnapshot !== originalContentSnapshot && latestSnapshot !== updatedContentSnapshot) {
                throw new Error('消息内容已变化，请刷新后重试');
            }
            latest[index] = {
                ...latest[index],
                content: updatedMessage.content,
                ...(nextSegments !== undefined ? { assistantSegments: updatedMessage.assistantSegments } : {}),
            };
            return latest;
        }).catch(error => {
            console.error('[MessageRenderer] Failed to persist tool result visibility state:', error);
            notify('工具结果状态已更新，但保存历史失败', 'error');
        });
    }
    const resolvedBubble = (bubbleElement && messageItem.contains(bubbleElement))
        ? bubbleElement
        : (renderedBubbles.length === matches.length
            ? renderedBubbles[target.ordinal]
            : messageItem.querySelector(`.vcp-tool-result-bubble[data-vcp-tool-result-index="${target.ordinal}"]`));
    if (!syncToolResultBubbleVisibilityDom(resolvedBubble, buttonElement, updatedRawBlock, targetHidden)) {
        updateMessageContent(messageId, updatedMessage.content);
    }
    if (targetHidden) {
        notify('已在上下文中隐藏此工具结果（不会注入给后续AI）', 'success');
    } else {
        notify('已恢复此工具结果，后续对话将重新包含此上下文', 'success');
    }
    return true;
}

/**
 * 单次原子事务批量切换本消息块全部已闭合工具结果与附件的上下文显隐状态，
 * 并原地无损同步 DOM（零整楼闪烁、保留工具折叠态、同步 FC assistantSegments）。
 */
async function setMessageContextItemsVisibility(messageItem, explicitTargetHidden = null) {
    const notify = (text, type = 'info') => mainRendererReferences.uiHelper?.showToastNotification?.(text, type);
    const messageId = messageItem?.dataset?.messageId;
    if (!messageId) return { success: false, reason: 'missing-message-id' };

    if (
        messageItem.classList.contains('streaming')
        || messageItem.classList.contains('thinking')
        || messageItem.classList.contains('editing')
        || messageItem.classList.contains('message-item-editing')
        || messageItem.classList.contains('side-chat-editing')
        || messageItem.dataset.vcpAttachmentSorting === 'true'
        || streamManager.isMessageActive?.(messageId)
    ) {
        notify('消息正在生成或编辑中，暂时无法修改上下文显隐状态', 'warning');
        return { success: false, reason: 'message-busy' };
    }

    const history = [...mainRendererReferences.currentChatHistoryRef.get()];
    const messageIndex = history.findIndex(m => m?.id === messageId);
    if (messageIndex === -1) {
        notify('未在历史记录中找到该消息', 'error');
        return { success: false, reason: 'message-not-found' };
    }

    const previousMessage = history[messageIndex];
    const inspection = inspectMessageContextVisibility(previousMessage);
    if (!inspection.action) {
        return { success: false, reason: 'no-controllable-items' };
    }

    const targetHidden = typeof explicitTargetHidden === 'boolean'
        ? explicitTargetHidden
        : inspection.action.targetHidden;

    const isTextObject = Boolean(previousMessage.content && typeof previousMessage.content === 'object' && typeof previousMessage.content.text === 'string');
    const sourceText = typeof previousMessage.content === 'string'
        ? previousMessage.content
        : (isTextObject ? previousMessage.content.text : null);
    const batchTools = typeof sourceText === 'string'
        ? setAllToolResultsHidden(sourceText, targetHidden)
        : { text: '', total: 0, changedCount: 0, blocks: [] };

    const nextContent = batchTools.changedCount > 0
        ? (isTextObject ? { ...previousMessage.content, text: batchTools.text } : batchTools.text)
        : previousMessage.content;
    const nextSegments = (batchTools.changedCount > 0 && Array.isArray(previousMessage.assistantSegments))
        ? applyTextReplacementsToAssistantSegments(previousMessage.assistantSegments, sourceText, batchTools.blocks)
        : previousMessage.assistantSegments;

    let attachmentsChangedCount = 0;
    const nextAttachments = Array.isArray(previousMessage.attachments)
        ? previousMessage.attachments.map(att => {
            if (!att || typeof att !== 'object') return att;
            const currentlyHidden = att.hiddenInContext === true;
            if (currentlyHidden === targetHidden) return att;
            attachmentsChangedCount += 1;
            const patched = { ...att };
            if (targetHidden) patched.hiddenInContext = true;
            else delete patched.hiddenInContext;
            return patched;
        })
        : previousMessage.attachments;

    const totalChanged = batchTools.changedCount + attachmentsChangedCount;
    if (totalChanged === 0) {
        return { success: true, targetHidden, changedCount: 0 };
    }

    const originalContentSnapshot = JSON.stringify(previousMessage.content);
    const originalAttachmentsSnapshot = JSON.stringify(previousMessage.attachments || []);
    const updatedMessage = {
        ...previousMessage,
        ...(batchTools.changedCount > 0 ? { content: nextContent } : {}),
        ...(Array.isArray(previousMessage.assistantSegments) && nextSegments !== previousMessage.assistantSegments
            ? { assistantSegments: nextSegments }
            : {}),
        ...(attachmentsChangedCount > 0 ? { attachments: nextAttachments } : {}),
    };
    const updatedContentSnapshot = JSON.stringify(updatedMessage.content);
    const updatedAttachmentsSnapshot = JSON.stringify(updatedMessage.attachments || []);

    history[messageIndex] = updatedMessage;
    mainRendererReferences.currentChatHistoryRef.set(history);
    messageItem._vcpMessageModel = updatedMessage;
    refreshKnownMessageSignature(messageId, updatedMessage);

    if (messageItem.dataset.vcpDomEvicted !== 'true') {
        if (batchTools.changedCount > 0) {
            const renderedBubbles = collectRenderedToolResultBubbles(messageItem);
            let syncedAllToolBubbles = renderedBubbles.length === batchTools.blocks.length;
            if (syncedAllToolBubbles) {
                for (let i = 0; i < batchTools.blocks.length; i++) {
                    if (!syncToolResultBubbleVisibilityDom(renderedBubbles[i], null, batchTools.blocks[i].raw, targetHidden)) {
                        syncedAllToolBubbles = false;
                        break;
                    }
                }
            }
            if (!syncedAllToolBubbles) {
                updateMessageContent(messageId, updatedMessage.content);
            }
        }
        if (attachmentsChangedCount > 0) {
            const wrappers = messageItem.querySelectorAll('.message-attachments > .message-attachment-wrapper');
            wrappers.forEach(wrapper => {
                const eyeBtn = wrapper.querySelector(':scope > .message-attachment-eye-btn');
                syncAttachmentVisibilityDom(wrapper, eyeBtn, targetHidden);
            });
        }
    }

    const selectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const topicId = mainRendererReferences.currentTopicIdRef.get();
    // 分支话题会沿用消息编号，等待写盘期间切走后不能再动当前界面
    const scopeIsCurrent = () => {
        const active = mainRendererReferences.currentSelectedItemRef.get();
        return active?.id === selectedItem?.id && active?.type === selectedItem?.type
            && mainRendererReferences.currentTopicIdRef.get() === topicId;
    };
    if (selectedItem?.id && topicId && mainRendererReferences.historyMutationAuthority?.mutate) {
        try {
            await mainRendererReferences.historyMutationAuthority.mutate({
                itemId: selectedItem.id,
                itemType: selectedItem.type,
                topicId,
                category: targetHidden ? 'message-context-batch-hide' : 'message-context-batch-show',
            }, latest => {
                const index = latest.findIndex(item => item?.id === messageId);
                if (index < 0) throw new Error('消息已删除，请刷新');
                const currentEntry = latest[index];
                if (batchTools.changedCount > 0) {
                    const latestContentSnap = JSON.stringify(currentEntry.content);
                    if (latestContentSnap !== originalContentSnapshot && latestContentSnap !== updatedContentSnapshot) {
                        throw new Error('消息内容已变化，请重新操作');
                    }
                }
                if (attachmentsChangedCount > 0) {
                    const latestAttSnap = JSON.stringify(currentEntry.attachments || []);
                    if (latestAttSnap !== originalAttachmentsSnapshot && latestAttSnap !== updatedAttachmentsSnapshot) {
                        throw new Error('消息附件已变化，请重新操作');
                    }
                }
                const nextList = latest.slice();
                nextList[index] = {
                    ...currentEntry,
                    ...(batchTools.changedCount > 0 ? { content: updatedMessage.content } : {}),
                    ...(Array.isArray(currentEntry.assistantSegments) && updatedMessage.assistantSegments
                        ? { assistantSegments: updatedMessage.assistantSegments }
                        : {}),
                    ...(attachmentsChangedCount > 0 ? { attachments: updatedMessage.attachments } : {}),
                };
                return nextList;
            });
        } catch (error) {
            console.error('[MessageRenderer] Failed to persist batch context visibility:', error);
            if (!scopeIsCurrent()) return { success: false, error: error.message };
            const rollbackHistory = mainRendererReferences.currentChatHistoryRef.get().map(entry =>
                entry?.id === messageId ? previousMessage : entry);
            mainRendererReferences.currentChatHistoryRef.set(rollbackHistory);
            if (messageItem.isConnected) {
                messageItem._vcpMessageModel = previousMessage;
                refreshKnownMessageSignature(messageId, previousMessage);
                await messageRenderer.updateMessageUI?.(messageId, previousMessage);
            }
            notify(`保存显隐状态失败：${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }

    const toastMessage = targetHidden
        ? `已在上下文中隐藏本消息全部 ${inspection.action.summary}`
        : `已恢复开启本消息全部 ${inspection.action.summary}`;
    if (scopeIsCurrent()) notify(toastMessage, 'success');
    return {
        success: true,
        targetHidden,
        changedCount: totalChanged,
        toolChangedCount: batchTools.changedCount,
        attachmentChangedCount: attachmentsChangedCount,
    };
}

// 保留旧函数名作为兼容别名
function removeToolResultFromMessage(messageItem, ordinal, hash) {
    return toggleToolResultVisibilityInMessage(messageItem, ordinal, hash, true);
}

/**
 * 🟢 在 Markdown 文本中修复表情包URL
 * 处理 ![alt](url) 和 <img src="url"> 两种形式
 */
function fixEmoticonUrlsInMarkdown(text) {
    if (!text || typeof text !== 'string') return text;

    // 1. 修复 Markdown 图片语法: ![alt](url)
    text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, alt, url) => {
        if (emoticonUrlFixer && emoticonUrlFixer.fixEmoticonUrl) {
            const fixedUrl = emoticonUrlFixer.fixEmoticonUrl(url);
            if (fixedUrl !== url) {
                console.debug(`[PreprocessFix] Markdown图片: ${url} → ${fixedUrl}`);
            }
            return `![${alt}](${fixedUrl})`;
        }
        return match;
    });

    // 2. 修复 HTML img 标签: <img src="url" ...>
    text = text.replace(/<img([^>]*?)src=["']([^"']+)["']([^>]*?)>/gi, (match, before, url, after) => {
        if (emoticonUrlFixer && emoticonUrlFixer.fixEmoticonUrl) {
            const fixedUrl = emoticonUrlFixer.fixEmoticonUrl(url);
            if (fixedUrl !== url) {
                console.debug(`[PreprocessFix] HTML图片: ${url} → ${fixedUrl}`);
            }
            return `<img${before}src="${fixedUrl}"${after}>`;
        }
        return match;
    });

    return text;
}

/**
 * @typedef {Object} Message
 * @property {'user'|'assistant'|'system'} role
 * @property {string} content
 * @property {number} timestamp
 * @property {string} [id]
 * @property {boolean} [isThinking]
 * @property {Array<{type: string, src: string, name: string}>} [attachments]
 * @property {string} [finishReason]
 * @property {boolean} [isGroupMessage] // New: Indicates if it's a group message
 * @property {string} [agentId] // New: ID of the speaking agent in a group
 * @property {string} [name] // New: Name of the speaking agent in a group (can override default role name)
 * @property {string} [avatarUrl] // New: Specific avatar for this message (e.g. group member)
 * @property {string} [avatarColor] // New: Specific avatar color for this message
 */


/**
 * @typedef {Object} CurrentSelectedItem
 * @property {string|null} id - Can be agentId or groupId
 * @property {'agent'|'group'|null} type
 * @property {string|null} name
 * @property {string|null} avatarUrl
 * @property {object|null} config - Full config of the selected item
 */


let mainRendererReferences = null;


let rendererDisposed = false;
let offscreenWindow = null;
function releaseUnMountedHtml(html) {
    if (typeof html !== 'string') return;
    for (const match of html.matchAll(/data-vcp-lazy-tool-id="([^"]+)"/g)) lazyToolContents.delete(match[1]);
}
let renderWorkerClient = null;

function observeRenderedMessage(item) {
    visibilityOptimizer.observeMessage(item);
    offscreenWindow?.observe(item);
}
const historyIndexByArray = new WeakMap();

function findMessageInHistory(history, id) {
    if (!Array.isArray(history) || !id) return undefined;
    let map = historyIndexByArray.get(history);
    if (!map || map.size !== history.length) {
        map = new Map();
        for (const msg of history) {
            if (msg?.id) map.set(msg.id, msg);
        }
        historyIndexByArray.set(history, map);
    }
    return map.get(id);
}

function canEvictMessage(item, evictContext = null) {
    const id = item.dataset.messageId;
    if (item.classList.contains('streaming')
        || item.classList.contains('thinking')
        || item.classList.contains('editing')
        || item.classList.contains('message-item-editing')
        || item.classList.contains('side-chat-editing')
        || item.dataset.vcpAttachmentSorting === 'true'
        || item.dataset.vcpHeavyActivating === 'true') return false;
    if (item.hasAttribute('contenteditable') && item.getAttribute('contenteditable') !== 'false') return false;
    const history = mainRendererReferences.currentChatHistoryRef.get();
    const model = findMessageInHistory(history, id);
    if (!model || model.isThinking || streamManager.isMessageActive?.(id)) return false;
    const content = item.getElementsByClassName('md-content')[0];
    if (!content || content.dataset.vcpOffscreenReady !== 'true') return false;
    if (content.hasAttribute('contenteditable') && content.getAttribute('contenteditable') !== 'false') return false;
    const activeEl = evictContext && 'activeElement' in evictContext
        ? evictContext.activeElement
        : (item.ownerDocument.activeElement !== item.ownerDocument.body ? item.ownerDocument.activeElement : null);
    if (activeEl && item.contains(activeEl)) return false;
    if (content.getElementsByTagName('textarea').length > 0
        || content.getElementsByTagName('input').length > 0
        || content.getElementsByTagName('select').length > 0
        || content.getElementsByTagName('iframe').length > 0
        || content.getElementsByTagName('canvas').length > 0
        || content.getElementsByTagName('video').length > 0
        || content.getElementsByTagName('audio').length > 0
        || content.getElementsByTagName('script').length > 0
        || content.getElementsByClassName('preview-mode').length > 0) return false;

    const details = content.getElementsByTagName('details');
    for (let i = 0; i < details.length; i++) {
        if (details[i].open) return false;
    }
    const thoughts = content.getElementsByClassName('vcp-thought-chain-bubble');
    for (let i = 0; i < thoughts.length; i++) {
        if (thoughts[i].classList.contains('expanded')) return false;
    }
    if (content.getElementsByClassName('vcp-tool-summary-microcard').length > 0) return false;
    const mermaids = content.getElementsByClassName('mermaid-viewer');
    for (let i = 0; i < mermaids.length; i++) {
        const scale = mermaids[i].dataset?.scale;
        if (scale && scale !== '1') return false;
    }

    if (content.dataset.vcpUnsafeSource === undefined) {
        const source = typeof model.content === 'string' ? model.content : model.content?.text || '';
        const unsafe = /<\s*(?:script|canvas|iframe|video|audio)\b/i.test(source) || /\son[a-z]+\s*=/i.test(source);
        content.dataset.vcpUnsafeSource = unsafe ? '1' : '0';
        content.dataset.vcpMaybeEditable = /contenteditable/i.test(source) ? '1' : '0';
    }
    if (content.dataset.vcpUnsafeSource === '1') return false;
    if (content.dataset.vcpMaybeEditable === '1'
        && item.querySelector('[contenteditable]:not([contenteditable="false"])')) return false;

    if (item.dataset.vcpHasInnerScroll === '1') {
        if (content.scrollTop || content.scrollLeft) return false;
        const pres = content.getElementsByTagName('pre');
        for (let i = 0; i < pres.length; i++) {
            if (pres[i].scrollTop || pres[i].scrollLeft) return false;
        }
        const viewports = content.getElementsByClassName('mermaid-viewer-viewport');
        for (let i = 0; i < viewports.length; i++) {
            if (viewports[i].scrollTop || viewports[i].scrollLeft) return false;
        }
    }
    // Legacy disclosures have no persisted presentation keys. Preserve their state.
    if (content.dataset.vcpToolPresentation === 'legacy' && content.getElementsByClassName('expanded').length > 0) return false;
    if (evictContext && 'selection' in evictContext) {
        const selection = evictContext.selection;
        if (selection) {
            for (let i = 0; i < selection.rangeCount; i++) {
                if (selection.getRangeAt(i).intersectsNode(item)) return false;
            }
        }
    } else {
        const selection = item.ownerDocument.defaultView.getSelection?.();
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
            for (let i = 0; i < selection.rangeCount; i++) {
                if (selection.getRangeAt(i).intersectsNode(item)) return false;
            }
        }
    }
    return true;
}
function evictMessageContent(item) {
    const content = item.querySelector('.md-content');
    toolPresentation?.capture(content);
    content._vcpRenderRevision = (Number(content._vcpRenderRevision) || 0) + 1;
    delete content.dataset.vcpOffscreenReady;
    delete item._vcp_activateHeavy;
    delete item._vcp_process;
    cleanupMessageDomResources(item, item.dataset.messageId, { preserveShell: true });
}
async function restoreMessageContent(item, isValid) {
    const content = item.querySelector('.md-content');
    const root = item.closest('[data-vcp-projectforge-root]') || mainRendererReferences.chatMessagesDiv;
    const session = getActiveRenderSessionId(root);
    const revision = content._vcpRenderRevision;
    const model = mainRendererReferences.currentChatHistoryRef.get().find(message => message.id === item.dataset.messageId);
    if (!model) throw new Error('Message no longer belongs to the current projection');
    const prepare = source => {
        const prepared = prepareFinalTextForRender(model.id, source, model.role);
        const text = model.role === 'assistant' ? processAssistantScopedHtmlContent(prepared.text, item.id, item, { observeProjectForge: !Array.isArray(model.assistantSegments) }) : prepared.text;
        return { ...prepared, text };
    };
    const valid = () => isValid() && content._vcpRenderRevision === revision && isRenderSessionActive(session);
    const settings = mainRendererReferences.globalSettingsRef.get();
    const html = Array.isArray(model.assistantSegments)
        ? await renderHostedHistoryTemplate(model.assistantSegments, source => prepare(source).text, item.ownerDocument,
            { message: model, settings, messageRole: model.role, depth: calculateDepthByTurns(model.id, mainRendererReferences.currentChatHistoryRef.get()) },
            root, session, model, valid)
        : await (async () => {
            const { text, role, depth } = prepare(model.content);
            return renderHistoryTemplate(text, { message: model, settings, messageRole: role, depth }, root, session, model, valid);
        })();
    if (!valid()) { releaseUnMountedHtml(html); return; }
    if (html === null) throw new Error('Render settings changed during offscreen restoration');
    delete item.dataset.vcpHeavyActivated;
    delete content.dataset.vcpHeavyActivated;
    visibilityOptimizer.observeMessage(item);
    await renderPostProcessedHtml(content, html, {
        messageId: model.id, message: model, renderSessionId: session,
        includeAttachments: true, runHeavy: true,
    });
    if (isValid()) {
        if (typeof visibilityOptimizer.recheckMessageVisibility === 'function') {
            visibilityOptimizer.recheckMessageVisibility(item);
        } else {
            visibilityOptimizer.recheckVisibility?.();
        }
    }
}
let templateCompiler = null;

function renderHostedHistoryTemplate(segments, prepare, document, renderOptions, root, session, message, isValid) {
    const prepared = segments.map(segment => {
        if (segment?.tool_call_draft || Array.isArray(segment?.tool_calls)) return segment;
        return { content: typeof segment?.content === 'string' && segment.content ? prepare(segment.content) : '' };
    });
    const sync = () => renderHostedAssistantSegments(prepared, text => renderMarkdownToHtml(text, renderOptions), document);
    if (prepared.some(s => s.tool_call_draft) || !prepared.some(segment => segment.content && !Array.isArray(segment.tool_calls))) return sync();
    const text = JSON.stringify(prepared.map(segment => Array.isArray(segment.tool_calls) ? null : segment.content));
    return renderHistoryTemplate(text, renderOptions, root, session, message, isValid, { prepared, document, sync });
}

async function renderHistoryTemplate(text, renderOptions, root, session, message, isValid = () => true, hosted = null) {
    const renderSync = hosted?.sync || (() => renderMarkdownToHtml(text, renderOptions));
    const parser = mainRendererReferences.markedInstance;
    // Only the shared policy has an explicit cross-thread equivalence contract.
    if (!renderWorkerClient || options.contentProcessor || options.emoticonUrlFixer
        || (mainRendererReferences.flowlockProtocol
            && mainRendererReferences.flowlockProtocol !== mainRendererReferences.realm.flowlockProtocol)
        || parser?.constructor?.name !== 'Marked'
        || parser.defaults?.renderer
        || (parser.defaults?.tokenizer && !hasOnlyMarkdownPolicyTokenizer(parser))
        || parser.defaults?.hooks
        || parser.defaults?.walkTokens || parser.defaults?.extensions
        || isContextCheckpoint(message)
        || shouldBypassRenderHtmlCache(text)) {
        return renderSync();
    }
    const key = hosted
        ? `hosted|${buildRenderHtmlCacheKey(text, renderOptions)}|${buildRenderSourceFingerprint(JSON.stringify(hosted.prepared.map(segment => segment.tool_calls ?? null)))}`
        : buildRenderHtmlCacheKey(text, renderOptions);
    const cached = getRenderHtmlCache(key);
    if (cached) {
        renderOptions.workerCompiled = true;
        return hydrateRenderTemplate(cached);
    }
    const settingsIdentity = JSON.stringify(mainRendererReferences.globalSettingsRef.get());
    const selectionIdentity = JSON.stringify(mainRendererReferences.currentSelectedItemRef.get());
    const wasPresent = mainRendererReferences.currentChatHistoryRef.get().some(item => item.id === message.id);
    const originalContent = JSON.stringify(message.content);
    const originalSegments = hosted && JSON.stringify(message.assistantSegments);
    const bridge = mainRendererReferences.pretextBridge;
    const width = hosted ? 0 : root.clientWidth;
    const measure = width > 0 ? bridge?.getMeasurementOptions?.('body', width) || null : null;
    const result = await renderWorkerClient.submit(root, {
        text, hosted: Boolean(hosted), settings: { enableAiMessageButtons: renderOptions.settings?.enableAiMessageButtons },
        role: renderOptions.messageRole,
        depth: renderOptions.depth, markdown: markdownWorkerOptions(parser),
        flowlock: Boolean(mainRendererReferences.flowlockProtocol),
        emoticons: /!\[|<img\b/i.test(text) ? emoticonUrlFixer.snapshot?.() || [] : [],
        measure,
    });
    const latest = mainRendererReferences.currentChatHistoryRef.get().find(item => item.id === message.id);
    if (rendererDisposed || !isValid() || !isRenderSessionActive(session)
        || settingsIdentity !== JSON.stringify(mainRendererReferences.globalSettingsRef.get())
        || selectionIdentity !== JSON.stringify(mainRendererReferences.currentSelectedItemRef.get())
        || (wasPresent && !latest)
        || (latest && (JSON.stringify(latest.content) !== originalContent
            || (hosted && JSON.stringify(latest.assistantSegments) !== originalSegments)))) return null;
    if (!result) return renderSync();
    const document = hosted?.document || root.ownerDocument;
    const compileParts = slot => slot.isolatedDomains
        ? composeToolBatchHtml(slot.parts, part => part, document)
        : slot.parts[0] || '';
    const html = hosted
        ? renderHostedAssistantSegments(hosted.prepared.map((segment, index) => result.slots[index] === null
            ? segment : { content: compileParts(result.slots[index]) }), part => part, document)
        : compileParts(result);
    const template = { html, tools: result.tools };
    renderOptions.workerCompiled = true;
    renderOptions.estimatedHeight = result.estimatedHeight;
    renderHtmlCacheStats.misses++;
    setRenderHtmlCache(key, template);
    return hydrateRenderTemplate(template);
}
let contentPipeline = null;
let contentRuntime = null;
let rendererListenerDisposers = [];
let toolPresentation = null;
let chartEmbedHost = null;
let summaryViewer = null;
let unregisterTransferDropZone = null;
function disposeRendererListeners() {
    floorSyncGeneration += 1;
    floorSyncScheduled = false;
    unregisterTransferDropZone?.();
    unregisterTransferDropZone = null;
    summaryViewer?.closeMicrocard?.();
    chartEmbedHost?.dispose();
    chartEmbedHost = null;
    toolPresentation?.dispose();
    toolPresentation = null;
    rendererListenerDisposers.splice(0).reverse().forEach(dispose => { try { dispose(); } catch (error) { console.warn('[MessageRenderer] listener dispose failed:', error); } });
}
function scheduleFloorProjection() {
    if (floorSyncScheduled || rendererDisposed) return;
    const generation = floorSyncGeneration;
    floorSyncScheduled = true;
    queueMicrotask(() => {
        if (generation !== floorSyncGeneration) return;
        floorSyncScheduled = false;
        if (rendererDisposed) return;
        const root = mainRendererReferences?.chatMessagesDiv;
        if (!root?.isConnected) return;
        projectFloorNumbers(root, mainRendererReferences.currentChatHistoryRef?.get());
    });
}
function disposeRendererResources() {
    rendererDisposed = true;
    for (const controller of [...activeMermaidRepairControllers]) {
        try { controller.abort(); } catch { /* abort cleanup */ }
    }
    activeMermaidRepairControllers.clear();
    autoRepairedMermaidKeys.clear();
    invalidateRenderSession();
    for (const content of [...ownedAnimationContents]) {
        try { cleanupAnimationsInContent(content); } catch (error) { console.warn('[Animation] renderer cleanup failed:', error); }
    }
    summaryViewer?.dispose?.();
    summaryViewer = null;
    offscreenWindow?.destroy();
    renderWorkerClient?.dispose();
    disposeRendererListeners();
    projectForgeTopicSurface.dispose();
    if (mainRendererReferences?.chatMessagesDiv) releaseLazyTools(mainRendererReferences.chatMessagesDiv);
    clearRenderHtmlCache();
    lazyToolContents.clear();
    contentProcessor.dispose?.();
    middleClickHandler.dispose?.();
    contextMenu.dispose?.();
    imageHandler.dispose?.();
    visibilityOptimizer.destroyVisibilityOptimizer?.();

    for (const styleElement of ownedStyleElements) {
        styleElement.remove();
    }
    ownedStyleElements.clear();
    scopedCssCache.clear();
    persistedAvatarColorKeys.clear();
}
async function disposeRootResources(root) {
    if (!root?.querySelectorAll) return;
    projectForgeTopicSurface.clear(root);
    invalidateRenderSession(root);
    await renderTaskOwner.dispose(root);
    root.querySelectorAll('.message-item').forEach(item => cleanupMessageDomResources(item, item.dataset?.messageId || null));
    root.replaceChildren();
}
function ownRendererListener(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    rendererListenerDisposers.push(() => target.removeEventListener(type, handler, options));
}

const renderSessionAuthority = createRenderSessionAuthority({
    resolveDefaultRoot: () => mainRendererReferences?.chatMessagesDiv || null,
});
const renderTaskOwner = createSurfaceTaskOwner();
const sessionRemovedIdsByRoot = new WeakMap();

function invalidateRenderSession(root = null) {
    const ownerRoot = root || mainRendererReferences?.chatMessagesDiv || null;
    if (ownerRoot) {
        sessionRemovedIdsByRoot.delete(ownerRoot);
        // Navigation/teardown must never leave a retained root visually hidden.
        delete ownerRoot.dataset.vcpHistoryPresentation;
        ownerRoot._vcpHistoryPhase?.spacer.remove();
        delete ownerRoot._vcpHistoryPhase;
        renderWorkerClient?.cancel(ownerRoot);
        renderTaskOwner.revoke(ownerRoot);
    }
    return renderSessionAuthority.invalidate(ownerRoot);
}

function getActiveRenderSessionId(root = null) {
    return renderSessionAuthority.capture(root);
}

function isRenderSessionActive(session) {
    return renderSessionAuthority.isActive(session);
}

function escapeCssAttributeValue(value) {
    const str = String(value);
    const ownerWindow = mainRendererReferences?.window || mainRendererReferences?.chatMessagesDiv?.ownerDocument?.defaultView;
    if (ownerWindow?.CSS && typeof ownerWindow.CSS.escape === 'function') {
        return ownerWindow.CSS.escape(str);
    }
    return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function queryMessageItemById(root, messageId) {
    if (messageId === undefined || messageId === null || messageId === '') return null;
    return root?.querySelector?.(`.message-item[data-message-id="${escapeCssAttributeValue(messageId)}"]`) || null;
}

function cleanupScopedStylesForMessage(messageItem, messageId = null) {
    if (!messageItem && !messageId) return;
    const scopeId = messageItem?.id;
    const chatScopeId = messageItem?.getAttribute?.('data-chat-scope') || (messageId ? `vcp-${surfaceId}-chat-${messageId}` : null);
    scopedCssCache.delete(scopeId);
    for (const styleElement of ownedStyleElements) {
        if ((styleElement.getAttribute('data-vcp-surface-id') === surfaceId)
            && ((scopeId && styleElement.getAttribute('data-vcp-scope-id') === scopeId)
                || (chatScopeId && styleElement.getAttribute('data-chat-scope-id') === chatScopeId))) {
            styleElement.remove();
            ownedStyleElements.delete(styleElement);
        }
    }
}

function cleanupToolResultFullContentForRoot(root) {
    root?.querySelectorAll?.('.vcp-tool-result-truncated-notice[data-content-id]').forEach(notice => {
        const contentId = Number.parseInt(notice.dataset.contentId, 10);
        if (Number.isInteger(contentId)) toolResultFullContentMap.delete(contentId);
    });
}

function cleanupMessageDomResources(messageItem, messageId = null, cleanupOptions = {}) {
    if (!messageItem) return;
    summaryViewer?.cleanupForMessage?.(messageItem);
    const release = action => {
        try { action(); } catch (error) { console.warn('[MessageRenderer] resource cleanup failed:', error); }
    };
    const contentDiv = messageItem.querySelector('.md-content');
    release(() => cleanupAnimationsInContent(contentDiv));
    if (!cleanupOptions.preserveShell) release(() => offscreenWindow?.unobserve(messageItem));
    release(() => releaseLazyTools(messageItem));
    release(() => cleanupToolResultFullContentForRoot(messageItem));
    if (contentDiv) {
        release(() => chartEmbedHost?.beforeReplace(contentDiv));
        release(() => imageHandler.cleanupContent?.(contentDiv));
        if (contentDiv._vcpDeferredHighlightTimer) {
            contentDiv.ownerDocument.defaultView.clearTimeout(contentDiv._vcpDeferredHighlightTimer);
            delete contentDiv._vcpDeferredHighlightTimer;
        }
        release(() => cancelPretextEstimate(contentDiv));
        release(() => cleanupMermaidViewers(contentDiv));
        release(() => contentProcessor.cleanupPreviewsInContent(contentDiv));
        contentDiv.querySelectorAll('[data-vcp-attachment-cleanup], .message-attachment-wrapper *').forEach(node => {
            release(() => node._vcpAttachmentCleanup?.());
            delete node._vcpAttachmentCleanup;
        });
        release(() => cleanupChatMedia(contentDiv));
    }
    if (!cleanupOptions.preserveShell) release(() => cleanupScopedStylesForMessage(messageItem, messageId || messageItem.dataset?.messageId || null));
    const ownedMessageId = messageId || messageItem.dataset?.messageId || null;
    if (ownedMessageId) release(() => mainRendererReferences?.pretextBridge?.evict?.(ownedMessageId));
    release(() => visibilityOptimizer.unobserveMessage(messageItem));
}

function removeMessageById(messageId, saveHistory = false, root = mainRendererReferences.chatMessagesDiv) {
    if (root && messageId !== undefined && messageId !== null) {
        sessionRemovedIdsByRoot.get(root)?.add(String(messageId));
    }
    projectForgeTopicSurface.remove(root, messageId);
    const item = queryMessageItemById(root, messageId);
    if (item) {
        // --- NEW: Cleanup dynamic content before removing from DOM ---
        cleanupMessageDomResources(item, messageId);
        // [Pretext集成] 释放高度缓存，防止内存泄漏
        if (mainRendererReferences.pretextBridge?.evict) {
            mainRendererReferences.pretextBridge.evict(messageId);
        }
        item.remove();
    }

    const currentChatHistoryArray = [...mainRendererReferences.currentChatHistoryRef.get()];
    const index = currentChatHistoryArray.findIndex(m => m.id === messageId);

    if (index > -1) {
        currentChatHistoryArray.splice(index, 1);
        mainRendererReferences.currentChatHistoryRef.set(currentChatHistoryArray);
        mainRendererReferences.messageCommands.updateSendButtonState?.();

        if (saveHistory) {
            const currentSelectedItemVal = mainRendererReferences.currentSelectedItemRef.get();
            const currentTopicIdVal = mainRendererReferences.currentTopicIdRef.get();
            if (currentSelectedItemVal.id && currentTopicIdVal) {
                void mainRendererReferences.historyMutationAuthority?.mutate({
                    itemId: currentSelectedItemVal.id,
                    itemType: currentSelectedItemVal.type,
                    topicId: currentTopicIdVal,
                    category: 'message-remove',
                }, latest => latest.filter(message => message.id !== messageId))
                    .catch(error => {
                        console.error('[MessageRenderer] history mutation failed:', error);
                        mainRendererReferences.uiHelper?.showToastNotification?.('消息删除未保存，请刷新后重试', 'error');
                    });
            }
        }
    }
}

function clearChat(root = mainRendererReferences.chatMessagesDiv) {
    if (root?.dataset?.vcpHistoryPresentation === 'stale') delete root.dataset.vcpHistoryPresentation;
    for (const controller of [...activeMermaidRepairControllers]) {
        try { controller.abort(); } catch { /* abort cleanup */ }
    }
    activeMermaidRepairControllers.clear();
    autoRepairedMermaidKeys.clear();
    summaryViewer?.closeAll?.();
    projectForgeTopicSurface.clear(root);
    invalidateRenderSession(root);
    chartEmbedHost?.clear();
    mainRendererReferences.uiHelper.resetChatScrollFollow?.();

    // Topic switches revoke mounted resources, not reusable templates. The bounded
    // cache survives navigation and is cleared explicitly or on renderer disposal.

    // 只清理当前视图的 DOM/渲染相关内容，不触碰底层异步流状态
    // 这样可避免切换话题时误伤同窗口内其他 agent 的后台流式聊天
    lazyToolContents.clear();
    toolResultFullContentMap.clear();
    toolResultContentIdCounter = 0;

    if (root) {
        // --- NEW: Cleanup all messages before clearing the container ---
        // Pass 1 (pure read while DOM is untouched): record layout metrics and heights.
        refreshCachedScrollbarMetrics(root);
        const shellWidth = root.clientWidth || cachedShellWidth;
        const containerWidth = root.closest?.('.chat-messages-container')?.clientWidth || shellWidth;
        cachedShellWidth = shellWidth;
        const allMessages = [...root.querySelectorAll('.message-item')];
        for (let i = 0; i < allMessages.length; i++) {
            recordKnownMessageHeight(allMessages[i], { shellWidth, rootWidth: containerWidth });
        }

        // Pass 2 (detach once, then release resources off-DOM without 80x reflow/restyle).
        root.replaceChildren();
        for (let i = 0; i < allMessages.length; i++) {
            const item = allMessages[i];
            cleanupMessageDomResources(item, item.dataset?.messageId || null);
        }
    }
    mainRendererReferences.currentChatHistoryRef.set([]); // Clear the history array via its ref
    mainRendererReferences.messageCommands.updateSendButtonState?.();
}


/**
 * 切换话题时旧内容先留在原位（设置「切话题直接显示」），等新历史首批挂载的那一帧由
 * replaceStaleHistory 整体换掉。这里先停掉旧话题的媒体和未完成的分批渲染。
 * 没有可留的内容时返回 false，调用方照常 clearChat。
 */
function markHistoryStale(root = mainRendererReferences.chatMessagesDiv) {
    if (!root?.querySelector?.('.message-item')) return false;
    invalidateRenderSession(root);
    for (const controller of [...activeMermaidRepairControllers]) {
        try { controller.abort(); } catch { /* abort cleanup */ }
    }
    activeMermaidRepairControllers.clear();
    summaryViewer?.closeAll?.();
    root.querySelectorAll('audio, video').forEach(media => { try { media.pause(); } catch { /* detached */ } });
    root.dataset.vcpHistoryPresentation = 'stale';
    return true;
}

function isHistoryStale(root = mainRendererReferences.chatMessagesDiv) {
    return root?.dataset?.vcpHistoryPresentation === 'stale';
}

// 新消息刚挂上的两帧按真实高度排版（chat.css 的 [data-vcp-history-swap]）：
// content-visibility: auto 的占位高度会让同一帧里的滚动定位算错。
function layoutAtRealHeight(root) {
    if (!root?.dataset) return;
    root.dataset.vcpHistorySwap = '';
    const view = root.ownerDocument?.defaultView;
    view?.requestAnimationFrame?.(() => view.requestAnimationFrame(() => { delete root.dataset.vcpHistorySwap; }));
}

/**
 * 与 clearChat 撤下旧消息的方式相同，但在新历史首批的 HTML 已生成之后才执行：
 * 不清懒加载工具内容和完整结果表（新消息已登记进去，旧消息的登记由逐条清理释放），
 * 不动内存历史，保留话题创建时间气泡。
 */
function replaceStaleHistory(root) {
    if (!root) return;
    refreshCachedScrollbarMetrics(root);
    const shellWidth = root.clientWidth || cachedShellWidth;
    const containerWidth = root.closest?.('.chat-messages-container')?.clientWidth || shellWidth;
    cachedShellWidth = shellWidth;
    const allMessages = [...root.querySelectorAll('.message-item')];
    for (const item of allMessages) recordKnownMessageHeight(item, { shellWidth, rootWidth: containerWidth });
    for (const node of [...root.childNodes]) {
        if (node.nodeType === 1 && node.id === 'topicTimestampBubble') continue;
        root.removeChild(node);
    }
    for (const item of allMessages) cleanupMessageDomResources(item, item.dataset?.messageId || null);
    chartEmbedHost?.clear();
    // 旧内容撤下和新内容挂上在同一帧，不再淡入。
    delete root.dataset.vcpHistoryPresentation;
    layoutAtRealHeight(root);
}

function initializeMessageRenderer(refs) {
    rendererDisposed = false;
    disposeRendererListeners();
    // Re-injection may replace Markdown/Flowlock dependencies.
    clearRenderHtmlCache();
    mainRendererReferences = createRenderDependencies(refs);
    renderWorkerClient?.dispose();
    const WorkerClass = mainRendererReferences.realm.Worker;
    renderWorkerClient = options.enableRenderWorker === false ? null : createRenderWorkerClient({
        createWorker: options.createRenderWorker || (WorkerClass
            ? () => new WorkerClass(new URL('./renderer/renderWorker.js', import.meta.url), { type: 'module' })
            : null),
    });
    chartEmbedHost = createChartEmbedHost({
        root: mainRendererReferences.chatMessagesDiv,
        api: mainRendererReferences.electronAPI,
    });
    mainRendererReferences.chatMessagesDiv.setAttribute('data-vcp-projectforge-root', '');
    projectForgeTopicSurface.replaceHistory(mainRendererReferences.chatMessagesDiv, mainRendererReferences.currentChatHistoryRef.get());
    if (floorProjectionEnabled) {
        projectFloorNumbers(mainRendererReferences.chatMessagesDiv, mainRendererReferences.currentChatHistoryRef.get());
        const unsubscribeFloorHistory = subscribeHistoryChange(scheduleFloorProjection);
        if (typeof unsubscribeFloorHistory === 'function') {
            rendererListenerDisposers.push(unsubscribeFloorHistory);
        }
    }

    applyMarkdownPolicy(mainRendererReferences.markedInstance);
    templateCompiler = createRenderTemplateCompiler({ mainRendererReferences, contentProcessor, fixEmoticonUrlsInMarkdown, deferToolRequest, registerLazyTool, toolResultFullContentMap });
    contentPipeline = templateCompiler;
    contentRuntime = createContentRuntime({ pipeline: { process: (text, options) => ({ text: templateCompiler.processStream(text), state: {} }) } });

    imageHandler.initialize({
        electronAPI: mainRendererReferences.electronAPI,
        uiHelper: mainRendererReferences.uiHelper,
        chatMessagesDiv: mainRendererReferences.chatMessagesDiv,
         document: mainRendererReferences.document || mainRendererReferences.chatMessagesDiv?.ownerDocument,
         window: mainRendererReferences.window || mainRendererReferences.chatMessagesDiv?.ownerDocument?.defaultView,
         hljs: mainRendererReferences.hljs,
    });

    // Start the emoticon fixer initialization, but don't wait for it here.
    // The await will happen inside renderMessage to ensure it's ready before rendering.
    emoticonUrlFixer.initialize(mainRendererReferences.electronAPI);

    // 初始化可见性优化器
    // 🟢 关键修复：IntersectionObserver 的 root 必须是产生滚动条的那个父容器
    const scrollContainer = mainRendererReferences.chatMessagesDiv.closest('.chat-messages-container');
    visibilityOptimizer.initializeVisibilityOptimizer(scrollContainer || mainRendererReferences.chatMessagesDiv);
    offscreenWindow?.destroy();
    offscreenWindow = options.enableOffscreenEviction === false ? null : createOffscreenDomWindow({
        canEvict: canEvictMessage,
        evict: evictMessageContent,
        restore: restoreMessageContent,
        evictBatchSize: options.offscreenEvictBatchSize ?? 12,
        onEvicted: (item, dims) => {
            const id = item?.dataset?.messageId;
            const history = mainRendererReferences.currentChatHistoryRef?.get?.();
            const model = findMessageInHistory(history, id);
            const renderRoot = mainRendererReferences?.chatMessagesDiv;
            if (!cachedOverflowShellWidth) refreshCachedScrollbarMetrics(renderRoot);
            recordKnownMessageHeight(item, {
                ...dims,
                shellWidth: cachedOverflowShellWidth || cachedShellWidth || dims?.rootWidth,
                evictable: true,
                previewText: readMessagePreviewText(item),
                signature: computeMessageSourceSignature(model),
            });
        },
    });
    offscreenWindow?.initialize(scrollContainer || mainRendererReferences.chatMessagesDiv);


    toolPresentation = createToolPresentation({
        root: mainRendererReferences.chatMessagesDiv,
        getLocalConfig: () => {
            const item = mainRendererReferences.currentSelectedItemRef.get();
            return item?.config || item;
        },
        getProfile: () => {
            const appearance = mainRendererReferences.realm?.VCPAppearance;
            return appearance?.getCurrent?.()
                || appearance?.normalize?.(mainRendererReferences.globalSettingsRef.get().appearanceProfile, 'next');
        }
    });

    summaryViewer?.dispose?.();
    summaryViewer = createMessageSummaryViewer(mainRendererReferences);

    // 旧话题内容留着等替换的那一会儿不接鼠标，免得点到旧话题的按钮。
    // 不用 CSS pointer-events：它会继承，挂标记时整棵旧内容要重算样式。
    const blockStaleHistoryPointer = (event) => {
        if (!event.target?.closest?.('[data-vcp-history-presentation="stale"]')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'auxclick', 'contextmenu']) {
        ownRendererListener(mainRendererReferences.chatMessagesDiv.ownerDocument, type, blockStaleHistoryPointer, true);
    }

    // --- Event Delegation ---
    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'scroll', (e) => {
        const target = e.target;
        if (!target || target === mainRendererReferences.chatMessagesDiv) return;
        const msg = target.closest?.('.message-item');
        if (msg && (target.scrollTop || target.scrollLeft)) {
            msg.dataset.vcpHasInnerScroll = '1';
        }
    }, { capture: true, passive: true });
    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'click', (e) => {
        // 0. 工具结果删除按钮（位于 header 内，必须先于折叠逻辑处理）
        const toolResultDeleteBtn = e.target.closest('.vcp-tool-result-delete-btn');
        if (toolResultDeleteBtn) {
            e.preventDefault();
            e.stopPropagation();
            handleToolResultDeleteClick(toolResultDeleteBtn);
            return;
        }

        const summaryChip = e.target.closest('.vcp-tool-call-summary-chip');
        if (summaryChip) {
            const messageItem = summaryChip.closest('.message-item');
            if (messageItem) {
                const messageId = messageItem.dataset.messageId;
                const message = mainRendererReferences.currentChatHistoryRef?.get?.()
                    ?.find?.(m => m.id === messageId)
                    || messageItem._vcpMessageModel
                    || null;
                if (summaryViewer?.openFromChip?.(summaryChip, { messageItem, message })) {
                    e.stopPropagation();
                }
            }
            return;
        }

        // 1. Handle collapsible tool calls, tool results and thought chains
        const toolSummary = e.target.closest('.vcp-tool-summary');
        if (toolSummary) {
            const bubble = toolSummary.closest('.vcp-tool-use-bubble');
            if (bubble) {
                if (bubble._vcpMountTool) {
                    const expanded = !bubble.classList.contains('expanded');
                    bubble.classList.toggle('expanded', expanded);
                    bubble._vcpMountTool(expanded);
                    return;
                }
                const details = bubble.querySelector(':scope > .vcp-tool-details');
                const template = bubble.querySelector(':scope > .vcp-tool-details-template');
                const willExpand = !bubble.classList.contains('expanded');
                if (bubble.dataset.fcPhase === 'streaming') {
                    bubble.dataset.vcpToolTouched = 'true';
                    bubble.classList.toggle('expanded', willExpand);
                    return;
                }

                if (willExpand) {
                    // 真正的懒挂载：折叠态不让完整工具载荷进入活动布局树。
                    if (details && template?.content && details.childNodes.length === 0) {
                        details.appendChild(template.content.cloneNode(true));
                    }
                    bubble.classList.add('expanded');
                } else {
                    bubble.classList.remove('expanded');
                    // 收起后释放活动 DOM；原始载荷仍安全保存在 inert template 中。
                    details?.replaceChildren();
                }
            }
            return;
        }

        const toolHeader = e.target.closest('.vcp-tool-result-header');
        if (toolHeader) {
            const bubble = toolHeader.closest('.vcp-tool-result-bubble.collapsible');
            if (bubble) {
                bubble.classList.toggle('expanded');
                bubble._vcpMountTool?.(bubble.classList.contains('expanded'));
            }
            return;
        }

        const thoughtHeader = e.target.closest('.vcp-thought-chain-header');
        if (thoughtHeader) {
            const bubble = thoughtHeader.closest('.vcp-thought-chain-bubble.collapsible');
            if (bubble) {
                bubble.classList.toggle('expanded');
            }
            return;
        }

        // 🟢 3. Handle "展开全部" button for truncated tool results
        const truncatedNotice = e.target.closest('.vcp-tool-result-truncated-notice');
        if (truncatedNotice) {
            const contentId = parseInt(truncatedNotice.dataset.contentId, 10);
            const fullData = toolResultFullContentMap.get(contentId);
            if (fullData) {
                // 找到对应的 markdown-content 容器（紧邻的前一个兄弟元素）
                const markdownContainer = truncatedNotice.previousElementSibling;
                if (markdownContainer && markdownContainer.classList.contains('vcp-tool-result-markdown-content')) {
                    // 渲染完整内容
                    const fullHtml = renderSafeToolResultMarkdown(fullData.raw);
                    if (TOOL_RESULT_DANGEROUS_HTML_REGEX.test(fullData.raw)) {
                        markdownContainer.classList.add('vcp-tool-result-markdown-content--sealed-html');
                    }
                    markdownContainer.innerHTML = fullHtml;
                    // 移除按钮
                    truncatedNotice.remove();
                    // 释放缓存
                    toolResultFullContentMap.delete(contentId);
                }
            }
            return;
        }

        // 4. Avatar 点击停止 TTS（也使用委托）。
        // createMessageSkeleton 当前使用 .chat-avatar；保留 .message-avatar
        // 兼容旧 DOM，避免出现头像动画正常但点击无法停止的情况。
        const avatar = e.target.closest('.chat-avatar, .message-avatar');
        if (avatar) {
            const messageItem = avatar.closest('.message-item');
            if (
                messageItem?.dataset.role === 'assistant'
                || messageItem?.classList.contains('assistant')
                || messageItem?.classList.contains('agent')
            ) {
                mainRendererReferences.electronAPI.sovitsStop();
            }
        }
    });

    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const summaryChip = e.target?.closest?.('.vcp-tool-call-summary-chip');
        if (!summaryChip) return;
        const messageItem = summaryChip.closest('.message-item');
        if (!messageItem) return;
        e.preventDefault();
        e.stopPropagation();
        const messageId = messageItem.dataset.messageId;
        const message = mainRendererReferences.currentChatHistoryRef?.get?.()
            ?.find?.(m => m.id === messageId)
            || messageItem._vcpMessageModel
            || null;
        summaryViewer?.openFromChip?.(summaryChip, { messageItem, message });
    });

    // Delegated context menu
    if (features.contextMenu) ownRendererListener(mainRendererReferences.chatMessagesDiv, 'contextmenu', (e) => {
        const messageItem = e.target.closest('.message-item');
        if (!messageItem) return;

        const messageId = messageItem.dataset.messageId;
        // 历史数组可能正被 JEV 文件同步原子替换。气泡自身保存其渲染模型，
        // 使右键交互不依赖某一瞬间的外部状态命中；历史仍是菜单修改操作的权威。
        const message = mainRendererReferences.currentChatHistoryRef.get()
            .find(m => m.id === messageId)
            || messageItem._vcpMessageModel;

        if (message && (message.role === 'assistant' || message.role === 'user')) {
            e.preventDefault();
            contextMenu.showContextMenu(e, messageItem, message);
        }
    });

    // Delegated middle mouse button click
    if (features.middleClick) ownRendererListener(mainRendererReferences.chatMessagesDiv, 'mousedown', (e) => {
        if (e.button !== 1) return; // 只处理中键

        const messageItem = e.target.closest('.message-item');
        if (!messageItem) return;

        const messageId = messageItem.dataset.messageId;
        const message = mainRendererReferences.currentChatHistoryRef.get()
            .find(m => m.id === messageId);

        if (message && (message.role === 'assistant' || message.role === 'user')) {
            e.preventDefault();
            e.stopPropagation();

            const globalSettings = mainRendererReferences.globalSettingsRef.get();
            if (globalSettings.enableMiddleClickQuickAction) {
                middleClickHandler.startMiddleClickTimer(e, messageItem, message, globalSettings.middleClickQuickAction);

                if (globalSettings.enableMiddleClickAdvanced) {
                    const delay = Math.max(1000, globalSettings.middleClickAdvancedDelay || 1000);
                    middleClickHandler.startAdvancedMiddleClickTimer(e, messageItem, message, globalSettings);
                }
            }
        }
    });
    // --- End Event Delegation ---

    contentProcessor.initializeContentProcessor(mainRendererReferences);

    const wrappedProcessRenderedContent = (contentDiv) => {
        const globalSettings = mainRendererReferences.globalSettingsRef.get();
        contentProcessor.processRenderedContent(contentDiv, globalSettings);
    };

    if (features.contextMenu) contextMenu.initializeContextMenu(mainRendererReferences, {
        removeMessageById: removeMessageById,
        renderMessage: renderMessage,
        discardStreamingMessage: streamManager.discardStreamingMessage,
        setContentAndProcessImages,
        processRenderedContent: wrappedProcessRenderedContent,
        runTextHighlights: contentProcessor.highlightAllPatternsInMessage,
        preprocessFullContent: preprocessFullContent,
        renderAttachments: renderAttachments,
        showForwardModal: mainRendererReferences.showForwardModal,
        ensureAudioContext: mainRendererReferences.ensureAudioContext,
        updateMessageContent,
        hashToolCard: hashStringFNV1a,
        isMessageActive: messageId => streamManager.isMessageActive?.(messageId),
        inspectMessageContextVisibility,
        setMessageContextItemsVisibility,
        extractSpeakableTextFromContentElement: extractSpeakableTextFromContentElement,
    });

    if (features.streamProjection) streamManager.attachStreamProjection({
        chatDomRenderer: mainRendererReferences.chatDomRenderer,
        globalSettingsRef: mainRendererReferences.globalSettingsRef,
        currentChatHistoryRef: mainRendererReferences.currentChatHistoryRef,
        currentSelectedItemRef: mainRendererReferences.currentSelectedItemRef,
        currentTopicIdRef: mainRendererReferences.currentTopicIdRef,
        transientStreamHistory: mainRendererReferences.transientStreamHistory,
        viewAuthority: {
            isCurrent: context => {
                const selected = mainRendererReferences.currentSelectedItemRef.get();
                const topicId = mainRendererReferences.currentTopicIdRef.get();
                const itemId = context?.groupId || context?.agentId;
                return Boolean(selected?.id && topicId && itemId === selected.id && context?.topicId === topicId);
            }
        },
        chatMessagesDiv: mainRendererReferences.chatMessagesDiv,
        presentStreamTools(content) {
            bindLazyTools(content);
            toolPresentation?.apply(content);
        },
        parseTail: (text, options) => detachStrayStyles(parseStreamTailMarkdown(text, options)),
        parseFull: parseFullMarkdown,
        prepareFinalTextForRender: prepareFinalTextForRender,
        renderMermaidDiagrams: renderMermaidDiagrams,
        electronAPI: mainRendererReferences.electronAPI,
        uiHelper: mainRendererReferences.uiHelper,
        morphdom: mainRendererReferences.morphdom,
        renderMessage: renderMessage,
        showContextMenu: contextMenu.showContextMenu,
        setContentAndProcessImages,
        processRenderedContent: wrappedProcessRenderedContent,
        runTextHighlights: contentProcessor.highlightAllPatternsInMessage,
        preprocessFullContent: preprocessFullContent,
        processAssistantScopedHtmlContent,
        prepareAnimationIslands,
        cleanupStreamContent: contentDiv => {
            cleanupAnimationsInContent(contentDiv);
            releaseLazyTools(contentDiv);
            cleanupToolResultFullContentForRoot(contentDiv);
            contentProcessor.cleanupPreviewsInContent(contentDiv);
            imageHandler.cleanupContent?.(contentDiv);
        },
        observeStreamSource: (content, messageItem, assistantSegments) => {
            const root = messageItem.closest('[data-vcp-projectforge-root]') || mainRendererReferences.chatMessagesDiv;
            projectForgeTopicSurface.observe(root, { id: messageItem.dataset.messageId, role: 'assistant', content, assistantSegments });
        },
        updateStreamScopedCss: (chunks, scopeId, messageItem) => {
            const css = chunks.filter(Boolean).join('\n');
            if (css) processAndInjectScopedCss('', scopeId, { scopedCssOverride: css, messageItem });
            else removeOwnedMessageScopeStyle(scopeId);
        },
        findToolRequestEnd: (text, startIndex) => findToolRequestEnd(text, startIndex),
        removeSpeakerTags: contentProcessor.removeSpeakerTags,
        ensureNewlineAfterCodeBlock: contentProcessor.ensureNewlineAfterCodeBlock,

        removeIndentationFromCodeBlockMarkers: contentProcessor.removeIndentationFromCodeBlockMarkers,
        deIndentMisinterpretedCodeBlocks: contentProcessor.deIndentMisinterpretedCodeBlocks, // 🟢 传递新函数
        processStartEndMarkers: contentProcessor.processStartEndMarkers, // 🟢 传递安全处理函数
        ensureSeparatorBetweenImgAndCode: contentProcessor.ensureSeparatorBetweenImgAndCode,
        processAnimationsInContent: contentDiv => processAnimationsInContent(contentDiv, visibilityOptimizer),
        renderPostProcessedHtml: renderPostProcessedHtml,
        emoticonUrlFixer: emoticonUrlFixer, // 🟢 Pass emoticon fixer for live updates
        enhancedRenderDebounceTimers: enhancedRenderDebounceTimers,
        ENHANCED_RENDER_DEBOUNCE_DELAY: ENHANCED_RENDER_DEBOUNCE_DELAY,
        DIARY_RENDER_DEBOUNCE_DELAY: DIARY_RENDER_DEBOUNCE_DELAY,
    });

    if (features.middleClick) middleClickHandler.initialize(mainRendererReferences, {
        removeMessageById: removeMessageById,
        streamManager,
        toggleEditMode: contextMenu.toggleEditMode,
        handleRegenerateResponse: contextMenu.handleRegenerateResponse,
        handleGroupRedo: contextMenu.handleGroupRedo,
        showForwardModal: mainRendererReferences.showForwardModal,
        ensureAudioContext: mainRendererReferences.ensureAudioContext,
        extractSpeakableTextFromContentElement,
    });

    // --- 跨容器附件卡片投递 DropZone（支持所有 user 块含 0 附件空泡、近邻磁吸热区、离屏冷壳唤醒与同会话单事务/跨端先增后删） ---
    function resolveNearestUserMessageByProximity(root, hitEl, clientX, clientY, excludedEndpointKey = '') {
        if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
        if (hitEl?.closest?.('.message-item.assistant, .message-item.system')) return null;
        const candidates = typeof root.querySelectorAll === 'function'
            ? root.querySelectorAll(':scope > .message-item.user')
            : [...(root.children || [])].filter(el => el?.classList?.contains?.('message-item') && el.classList.contains('user'));
        let bestItem = null;
        let bestScore = Infinity;
        for (const cand of candidates) {
            const candId = cand?.dataset?.messageId || '';
            if (!candId) continue;
            if (`${surfaceId}:msg:${candId}` === excludedEndpointKey) continue;
            const bubbleEl = cand.querySelector?.('.md-content') || cand;
            const rect = bubbleEl?.getBoundingClientRect?.();
            if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
            const dx = clientX < rect.left ? (rect.left - clientX) : (clientX > rect.right ? (clientX - rect.right) : 0);
            const dy = clientY < rect.top ? (rect.top - clientY) : (clientY > rect.bottom ? (clientY - rect.bottom) : 0);
            if (dy > 22) continue;
            const rowRect = cand.getBoundingClientRect?.();
            const inRowBand = Boolean(
                rowRect
                && clientX >= rowRect.left - 8
                && clientX <= rowRect.right + 8
                && dy <= 16
            );
            if (dx > 44 && !inRowBand) continue;
            const score = dy * 1.4 + Math.min(dx, 60) * 0.5;
            if (score < bestScore) {
                bestScore = score;
                bestItem = cand;
            }
        }
        return bestItem;
    }

    unregisterTransferDropZone?.();
    unregisterTransferDropZone = getSharedAttachmentTransferCoordinator().registerDropZone({
        resolveHit(hitEl, { clientX, clientY, sourceEndpoint } = {}) {
            const root = mainRendererReferences?.chatMessagesDiv;
            if (!root || !hitEl || !root.contains(hitEl)) return null;
            const excludedKey = sourceEndpoint?.endpointKey || '';
            let messageItem = hitEl.closest?.('.message-item.user');
            if (messageItem && root.contains(messageItem)) {
                const directId = messageItem.dataset?.messageId || '';
                if (!directId || `${surfaceId}:msg:${directId}` === excludedKey) {
                    return null;
                }
            } else {
                messageItem = resolveNearestUserMessageByProximity(root, hitEl, clientX, clientY, excludedKey);
            }
            if (!messageItem || !root.contains(messageItem)) return null;
            const targetMessageId = messageItem.dataset?.messageId || '';
            if (!targetMessageId) return null;
            const endpointKey = `${surfaceId}:msg:${targetMessageId}`;
            if (endpointKey === excludedKey) return null;
            const history = mainRendererReferences.currentChatHistoryRef?.get?.() || [];
            const liveTargetMsg = history.find(m => m?.id === targetMessageId) || messageItem._vcpMessageModel || null;
            const cmdLock = mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(targetMessageId);
            const isEditingOrStreaming = Boolean(
                messageItem.classList?.contains('streaming')
                || messageItem.classList?.contains('thinking')
                || messageItem.classList?.contains('editing')
                || messageItem.classList?.contains('message-item-editing')
                || messageItem.classList?.contains('side-chat-editing')
                || streamManager?.isMessageActive?.(targetMessageId)
            );
            const isCheckpoint = isContextCheckpoint(liveTargetMsg);
            const hasInsertCapability = typeof mainRendererReferences.messageCommands?.insertAttachmentsToMessage === 'function';
            const locked = Boolean(!hasInsertCapability || isEditingOrStreaming || isCheckpoint || cmdLock?.locked);
            const lockReason = !hasInsertCapability
                ? '当前视图不支持向消息投递附件'
                : (isCheckpoint
                    ? '上下文压缩锚点不支持拖入附件'
                    : (isEditingOrStreaming
                        ? '该消息处于编辑或生成状态，请先保存或退出编辑后再拖入附件卡片'
                        : (cmdLock?.reason || '')));

            const mdContent = messageItem.querySelector('.md-content');
            const attachmentsEl = mdContent?.querySelector?.(':scope > .message-attachments')
                || messageItem.querySelector('.message-attachments')
                || null;
            const isColdShell = messageItem.dataset?.vcpDomEvicted === 'true';

            return {
                endpointKey,
                surface: surfaceId,
                kind: 'message',
                messageId: targetMessageId,
                scope: {
                    itemType: mainRendererReferences.currentSelectedItemRef?.get?.()?.type || 'agent',
                    itemId: mainRendererReferences.currentSelectedItemRef?.get?.()?.id || null,
                    topicId: mainRendererReferences.currentTopicIdRef?.get?.() || null,
                },
                highlightElement: mdContent || messageItem,
                itemsContainer: attachmentsEl,
                itemSelector: '.message-attachment-wrapper',
                locked,
                lockReason,
                offscreenHoldKey: isColdShell ? endpointKey : '',
                acquireOffscreenHold: (isColdShell && offscreenWindow?.hold)
                    ? () => {
                        let releaseFn = null;
                        let cancelled = false;
                        Promise.resolve(offscreenWindow.hold([messageItem]))
                            .then((rel) => {
                                if (cancelled) rel?.();
                                else releaseFn = rel;
                            })
                            .catch(() => {});
                        return () => {
                            cancelled = true;
                            releaseFn?.();
                            releaseFn = null;
                        };
                    }
                    : null,
                onBlockedToast: msg => mainRendererReferences.uiHelper?.showToastNotification?.(msg, 'warning'),
                onErrorToast: msg => mainRendererReferences.uiHelper?.showToastNotification?.(msg, 'error'),
                async acceptTransfer({ mode, attachment, sourceIndex, sourceUid, sourceEndpoint: srcEp, insertIndex }) {
                    const myScope = {
                        itemType: mainRendererReferences.currentSelectedItemRef?.get?.()?.type || 'agent',
                        itemId: mainRendererReferences.currentSelectedItemRef?.get?.()?.id || null,
                        topicId: mainRendererReferences.currentTopicIdRef?.get?.() || null,
                    };
                    const srcScope = srcEp?.getScope?.() || {};
                    const sameConversation = Boolean(
                        srcEp?.kind === 'message'
                        && srcEp?.surface === surfaceId
                        && srcEp?.messageId
                        && myScope.itemId
                        && myScope.topicId
                        && srcScope.itemId === myScope.itemId
                        && srcScope.topicId === myScope.topicId
                        && (srcScope.itemType || 'agent') === (myScope.itemType || 'agent')
                    );
                    const transferBetweenCmd = mainRendererReferences.messageCommands?.transferAttachmentBetweenMessages;
                    if (sameConversation && typeof transferBetweenCmd === 'function') {
                        const res = await transferBetweenCmd({
                            sourceMessageId: srcEp.messageId,
                            targetMessageId,
                            sourceIndex,
                            sourceUid,
                            attachment,
                            insertIndex,
                            mode,
                        });
                        return Boolean(res?.success);
                    }

                    const prepared = mode === 'copy'
                        ? cloneAttachmentForCopy(attachment, { targetShape: 'message', preserveHidden: true })
                        : toMessageAttachment(attachment, { preserveUid: true, preserveHidden: true });
                    if (!prepared) return false;
                    const insertCmd = mainRendererReferences.messageCommands?.insertAttachmentsToMessage;
                    if (typeof insertCmd !== 'function') return false;
                    const addRes = await insertCmd(targetMessageId, [prepared], {
                        insertIndex,
                        preserveUid: true,
                        preserveHidden: true,
                        toastMessage: mode === 'copy'
                            ? '已复制附件到该消息'
                            : (srcEp?.kind === 'composer' ? '已从输入区移入附件' : '已跨会话转移附件'),
                    });
                    if (!addRes?.success) return false;
                    if (mode === 'move' && typeof srcEp?.removeSource === 'function') {
                        const removed = await srcEp.removeSource({ sourceIndex, sourceUid });
                        if (removed === false) {
                            await mainRendererReferences.messageCommands?.removeAttachmentFromMessage?.(
                                targetMessageId,
                                insertIndex,
                                prepared._clientEditUid
                            );
                            return false;
                        }
                    }
                    return true;
                },
            };
        },
    });

    // --- 用户气泡外部系统文件拖拽支持（阅读态直拖乐观占位落盘 + 编辑态转交事务缓冲） ---
    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'dragover', (e) => {
        if (!carriesExternalFiles(e.dataTransfer)) return;
        const messageItem = e.target?.closest?.('.message-item.user');
        if (!messageItem) return;

        if (typeof messageItem._vcpActiveEditAttachmentSink === 'function') {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'copy';
            const editBar = messageItem.querySelector('.message-edit-attachments-bar') || messageItem;
            editBar.classList.add('drag-over');
            return;
        }

        const mdContent = messageItem.querySelector('.md-content');
        if (!mdContent) return;

        const messageId = messageItem.dataset.messageId;
        const history = mainRendererReferences.currentChatHistoryRef?.get?.() || [];
        const liveMsg = history.find(m => m?.id === messageId) || messageItem._vcpMessageModel;
        const cmdLock = mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(messageId);
        if (isContextCheckpoint(liveMsg) || cmdLock?.locked) {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'none';
            return;
        }

        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';

        if (!mdContent.classList.contains('drag-over')) {
            mdContent.classList.add('drag-over');
        }
    });

    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'dragleave', (e) => {
        const messageItem = e.target?.closest?.('.message-item.user');
        if (!messageItem) return;

        const editBar = messageItem.querySelector('.message-edit-attachments-bar');
        if (editBar?.classList.contains('drag-over')) {
            const barRect = editBar.getBoundingClientRect();
            if (e.clientX <= barRect.left || e.clientX >= barRect.right || e.clientY <= barRect.top || e.clientY >= barRect.bottom) {
                editBar.classList.remove('drag-over');
            }
        }

        const mdContent = messageItem.querySelector('.md-content');
        if (!mdContent) return;

        const rect = mdContent.getBoundingClientRect();
        if (e.clientX <= rect.left || e.clientX >= rect.right || e.clientY <= rect.top || e.clientY >= rect.bottom) {
            mdContent.classList.remove('drag-over');
        }
    });

    ownRendererListener(mainRendererReferences.chatMessagesDiv, 'drop', async (e) => {
        if (!carriesExternalFiles(e.dataTransfer)) return;
        const messageItem = e.target?.closest?.('.message-item.user');
        if (!messageItem) return;

        e.preventDefault();
        e.stopPropagation();
        messageItem.querySelector('.message-edit-attachments-bar')?.classList.remove('drag-over');
        const mdContent = messageItem.querySelector('.md-content');
        mdContent?.classList.remove('drag-over');

        const files = e.dataTransfer?.files;
        if (!files || files.length === 0) return;

        // 编辑态：直接汇入当前楼层的草稿附件缓冲会话，保存时一并持久化
        if (typeof messageItem._vcpActiveEditAttachmentSink === 'function') {
            await messageItem._vcpActiveEditAttachmentSink(files, { altKey: Boolean(e.altKey) });
            return;
        }

        if (!mdContent) return;
        const messageId = messageItem.dataset.messageId;
        const history = mainRendererReferences.currentChatHistoryRef?.get?.() || [];
        const liveMsg = history.find(m => m?.id === messageId) || messageItem._vcpMessageModel;
        if (isContextCheckpoint(liveMsg)) {
            mainRendererReferences.uiHelper?.showToastNotification?.('上下文压缩锚点不支持添加附件', 'warning');
            return;
        }
        const lockState = mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(messageId);
        if (lockState?.locked) {
            mainRendererReferences.uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return;
        }

        const insertCmd = mainRendererReferences.messageCommands?.insertAttachmentsToMessage;
        const api = mainRendererReferences.electronAPI;
        const selectedItem = mainRendererReferences.currentSelectedItemRef?.get?.();
        const topicId = mainRendererReferences.currentTopicIdRef?.get?.();
        const canUseUnifiedPipeline = Boolean(
            typeof insertCmd === 'function'
            && selectedItem?.id
            && topicId
            && typeof api?.handleFileDrop === 'function'
        );

        if (canUseUnifiedPipeline) {
            const ownerDoc = messageItem.ownerDocument || document;
            const mountPendingPlaceholders = (descriptors) => {
                let hostContainer = mdContent.querySelector(':scope > .message-attachments');
                let createdHost = false;
                if (!hostContainer) {
                    hostContainer = ownerDoc.createElement('div');
                    hostContainer.className = 'message-attachments';
                    mdContent.appendChild(hostContainer);
                    createdHost = true;
                }
                const nodes = (Array.isArray(descriptors) ? descriptors : []).map((desc) => {
                    const card = ownerDoc.createElement('div');
                    card.className = 'message-attachment-pending-card';
                    card.setAttribute('aria-busy', 'true');
                    const spinner = ownerDoc.createElement('span');
                    spinner.className = 'file-preview-spinner';
                    const label = ownerDoc.createElement('span');
                    label.textContent = desc?.name || '正在读取附件…';
                    card.append(spinner, label);
                    hostContainer.appendChild(card);
                    return card;
                });
                return () => {
                    nodes.forEach(n => n.remove());
                    if (createdHost && hostContainer.children.length === 0) {
                        hostContainer.remove();
                    }
                };
            };

            const outcome = await ingestDroppedFiles({
                files,
                altKey: Boolean(e.altKey),
                chatAPI: api,
                agentId: selectedItem.id,
                topicId,
                itemType: selectedItem.type || 'agent',
                doc: ownerDoc,
                onPendingStart: mountPendingPlaceholders,
                onItemError: err => mainRendererReferences.uiHelper?.showToastNotification?.(
                    `读取文件失败: ${err?.error || '未知错误'}`,
                    'error'
                ),
            });
            if (Array.isArray(outcome?.attachments) && outcome.attachments.length > 0) {
                await insertCmd(messageId, outcome.attachments, { preserveUid: false });
            }
            return;
        }

        if (mainRendererReferences.messageCommands?.processFilesData) {
            const processedFiles = await mainRendererReferences.messageCommands.processFilesData(files);
            const successfulFiles = processedFiles.filter(f => !f.error);
            if (successfulFiles.length > 0) {
                mainRendererReferences.messageCommands.addAttachmentsToMessage?.(messageId, successfulFiles);
            } else if (processedFiles.length > 0) {
                const firstError = processedFiles.find(f => f.error)?.error;
                mainRendererReferences.uiHelper?.showToastNotification?.(`读取文件失败: ${firstError}`, 'error');
            }
        } else {
            console.error('[MessageRenderer] chat manager file capability is unavailable.');
        }
    });

    injectEnhancedStyles();
    console.log("[MessageRenderer] Initialized. Current selected item type on init:", mainRendererReferences.currentSelectedItemRef.get()?.type);
}


function setCurrentSelectedItem(item) {
    // This function is mainly for renderer.js to update the shared state.
    // messageRenderer will read from currentSelectedItemRef.get() when rendering.
    // console.log("[MessageRenderer] setCurrentSelectedItem called with:", item);
}

function setCurrentTopicId(topicId) {
    // console.log("[MessageRenderer] setCurrentTopicId called with:", topicId);
}

// These are for specific avatar of the current *context* (agent or user), not for individual group member messages
function setCurrentItemAvatar(avatarUrl) { // Renamed from setCurrentAgentAvatar
    // This updates the avatar for the main selected agent/group, not individual group members in a message.
    // The currentSelectedItemRef should hold the correct avatar for the overall context.
}

function setUserAvatar(avatarUrl) { // For the user's global avatar
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    const oldUrl = globalSettings.userAvatarUrl;
    if (oldUrl && oldUrl !== (avatarUrl || 'assets/default_user_avatar.png')) {
        avatarColorCache.delete(oldUrl.split('?')[0]);
    }
    mainRendererReferences.globalSettingsRef.set({ ...globalSettings, userAvatarUrl: avatarUrl || 'assets/default_user_avatar.png' });
}

function setCurrentItemAvatarColor(color) { // Renamed from setCurrentAgentAvatarColor
    // For the main selected agent/group
}

function setUserAvatarColor(color) { // For the user's global avatar
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    mainRendererReferences.globalSettingsRef.set({ ...globalSettings, userAvatarCalculatedColor: color });
}
function formatAudioTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';

    const totalSeconds = Math.floor(seconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const remainingSeconds = totalSeconds % 60;

    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
        : `${minutes}:${String(remainingSeconds).padStart(2, '0')}`;
}

function getAudioDisplayName(audio) {
    if (audio.dataset.audioTitle) return audio.dataset.audioTitle;

    const source = audio.currentSrc || audio.getAttribute('src') || audio.querySelector('source')?.src || '';
    if (!source) return '音频';

    try {
        const ownerWindow = audio.ownerDocument?.defaultView;
        const url = new URL(source, ownerWindow?.location?.href || 'about:blank');
        const fileName = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
        return fileName || '音频';
    } catch (error) {
        return source.split(/[\\/]/).pop()?.split('?')[0] || '音频';
    }
}

function createAudioControlButton(ownerDocument, className, label, iconMarkup) {
    const button = ownerDocument.createElement('button');
    button.type = 'button';
    button.className = `vcp-audio-button ${className}`;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = iconMarkup;
    return button;
}

function enhanceAudioPlayers(container) {
    if (!container) return;
    const ownerDocument = container.ownerDocument;
    if (!ownerDocument) return;

    const playIcon = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8 5.7v12.6a1 1 0 0 0 1.53.85l9.2-6.3a1 1 0 0 0 0-1.7l-9.2-6.3A1 1 0 0 0 8 5.7Z"></path>
        </svg>`;
    const pauseIcon = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 5.5A1.5 1.5 0 0 1 8.5 4h1A1.5 1.5 0 0 1 11 5.5v13A1.5 1.5 0 0 1 9.5 20h-1A1.5 1.5 0 0 1 7 18.5v-13Zm6 0A1.5 1.5 0 0 1 14.5 4h1A1.5 1.5 0 0 1 17 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-1a1.5 1.5 0 0 1-1.5-1.5v-13Z"></path>
        </svg>`;
    const volumeIcon = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 9.5v5A1.5 1.5 0 0 0 5.5 16H8l4.2 3.15A.5.5 0 0 0 13 18.75V5.25a.5.5 0 0 0-.8-.4L8 8H5.5A1.5 1.5 0 0 0 4 9.5Zm12.2-.7a1 1 0 0 1 1.4 0 4.5 4.5 0 0 1 0 6.4 1 1 0 1 1-1.4-1.4 2.5 2.5 0 0 0 0-3.6 1 1 0 0 1 0-1.4Zm2.65-2.65a1 1 0 0 1 1.4 0 8.25 8.25 0 0 1 0 11.7 1 1 0 0 1-1.4-1.4 6.25 6.25 0 0 0 0-8.9 1 1 0 0 1 0-1.4Z"></path>
        </svg>`;
    const mutedIcon = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 9.5v5A1.5 1.5 0 0 0 5.5 16H8l4.2 3.15a.5.5 0 0 0 .8-.4V5.25a.5.5 0 0 0-.8-.4L8 8H5.5A1.5 1.5 0 0 0 4 9.5Zm12.3.1a1 1 0 0 1 1.4 0l1.3 1.3 1.3-1.3a1 1 0 1 1 1.4 1.4l-1.3 1.3 1.3 1.3a1 1 0 0 1-1.4 1.4L19 13.7 17.7 15a1 1 0 0 1-1.4-1.4l1.3-1.3-1.3-1.3a1 1 0 0 1 0-1.4Z"></path>
        </svg>`;
    const downloadIcon = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3a1 1 0 0 1 1 1v8.6l2.3-2.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 1.4-1.4l2.3 2.3V4a1 1 0 0 1 1-1ZM5 18a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v1.5A1.5 1.5 0 0 1 18.5 22h-13A1.5 1.5 0 0 1 4 20.5V19a1 1 0 0 1 1-1Z"></path>
        </svg>`;

    container.querySelectorAll('audio[controls]:not([data-vcp-audio-enhanced])').forEach((audio) => {
        audio.dataset.vcpAudioEnhanced = 'true';
        audio.classList.add('vcp-audio-native');

        const player = ownerDocument.createElement('div');
        player.className = 'vcp-audio-player';
        player.setAttribute('role', 'group');
        player.setAttribute('aria-label', `音频播放器：${getAudioDisplayName(audio)}`);

        const playButton = createAudioControlButton(ownerDocument, 'vcp-audio-play', '播放', playIcon);
        const content = ownerDocument.createElement('div');
        content.className = 'vcp-audio-content';

        const header = ownerDocument.createElement('div');
        header.className = 'vcp-audio-header';
        const title = ownerDocument.createElement('span');
        title.className = 'vcp-audio-title';
        title.textContent = getAudioDisplayName(audio);
        title.title = title.textContent;
        const time = ownerDocument.createElement('span');
        time.className = 'vcp-audio-time';
        time.textContent = '0:00 / 0:00';
        header.append(title, time);

        const progress = ownerDocument.createElement('input');
        progress.type = 'range';
        progress.className = 'vcp-audio-range vcp-audio-progress';
        progress.min = '0';
        progress.max = '100';
        progress.step = 'any';
        progress.value = '0';
        progress.setAttribute('aria-label', '播放进度');

        const actions = ownerDocument.createElement('div');
        actions.className = 'vcp-audio-actions';
        const muteButton = createAudioControlButton(ownerDocument, 'vcp-audio-mute', '静音', volumeIcon);
        const volume = ownerDocument.createElement('input');
        volume.type = 'range';
        volume.className = 'vcp-audio-range vcp-audio-volume';
        volume.min = '0';
        volume.max = '1';
        volume.step = '0.05';
        volume.value = String(audio.volume);
        volume.setAttribute('aria-label', '音量');

        const download = ownerDocument.createElement('a');
        download.className = 'vcp-audio-button vcp-audio-download';
        download.href = audio.currentSrc || audio.getAttribute('src') || audio.querySelector('source')?.src || '#';
        download.download = title.textContent;
        download.target = '_blank';
        download.rel = 'noopener noreferrer';
        download.setAttribute('aria-label', '下载音频');
        download.title = '下载音频';
        download.innerHTML = downloadIcon;

        actions.append(muteButton, volume, download);
        content.append(header, progress, actions);

        const parent = audio.parentNode;
        parent.insertBefore(player, audio);
        player.append(audio, playButton, content);
        audio.controls = false;
        audio.preload = audio.preload || 'metadata';

        const setRangeFill = (range, value) => {
            range.style.setProperty('--vcp-range-value', `${Math.max(0, Math.min(100, value))}%`);
        };
        const updateProgress = () => {
            const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
            const ratio = duration > 0 ? (audio.currentTime / duration) * 100 : 0;
            progress.value = String(ratio);
            progress.setAttribute('aria-valuetext', `${formatAudioTime(audio.currentTime)} / ${formatAudioTime(duration)}`);
            time.textContent = `${formatAudioTime(audio.currentTime)} / ${formatAudioTime(duration)}`;
            setRangeFill(progress, ratio);
        };

        let progressAnimationFrame = null;
        const stopSmoothProgress = () => {
            if (progressAnimationFrame !== null) {
                if (ownerDocument.defaultView?.cancelAnimationFrame) {
                    ownerDocument.defaultView.cancelAnimationFrame(progressAnimationFrame);
                } else {
                    ownerDocument.defaultView?.clearTimeout?.(progressAnimationFrame);
                }
                progressAnimationFrame = null;
            }
        };
        const animateSmoothProgress = () => {
            updateProgress();
            if (!audio.paused && !audio.ended && player.isConnected) {
                progressAnimationFrame = ownerDocument.defaultView?.requestAnimationFrame?.(animateSmoothProgress)
                    ?? ownerDocument.defaultView?.setTimeout?.(() => animateSmoothProgress(Date.now()), 0);
            } else {
                progressAnimationFrame = null;
            }
        };
        const startSmoothProgress = () => {
            if (progressAnimationFrame === null) {
                progressAnimationFrame = ownerDocument.defaultView?.requestAnimationFrame?.(animateSmoothProgress)
                    ?? ownerDocument.defaultView?.setTimeout?.(() => animateSmoothProgress(Date.now()), 0);
            }
        };

        const updateVolume = () => {
            const effectiveVolume = audio.muted ? 0 : audio.volume;
            volume.value = String(effectiveVolume);
            setRangeFill(volume, effectiveVolume * 100);
            muteButton.innerHTML = effectiveVolume === 0 ? mutedIcon : volumeIcon;
            muteButton.setAttribute('aria-label', effectiveVolume === 0 ? '取消静音' : '静音');
            muteButton.title = effectiveVolume === 0 ? '取消静音' : '静音';
        };
        const updatePlaybackState = () => {
            const isPlaying = !audio.paused && !audio.ended;
            player.classList.toggle('is-playing', isPlaying);
            playButton.innerHTML = isPlaying ? pauseIcon : playIcon;
            playButton.setAttribute('aria-label', isPlaying ? '暂停' : '播放');
            playButton.title = isPlaying ? '暂停' : '播放';

            if (isPlaying) {
                startSmoothProgress();
            } else {
                stopSmoothProgress();
                updateProgress();
            }
        };

        const listenerDisposers = [];
        const listen = (target, type, handler, options) => {
            target.addEventListener(type, handler, options);
            listenerDisposers.push(() => target.removeEventListener(type, handler, options));
        };
        const onPlayControl = () => {
            if (audio.paused || audio.ended) {
                const audioRoot = mainRendererReferences?.chatMessagesDiv || audio.ownerDocument;
                audioRoot?.querySelectorAll?.('audio.vcp-audio-native').forEach((otherAudio) => {
                    if (otherAudio !== audio && !otherAudio.paused) otherAudio.pause();
                });
                audio.play().catch(() => player.classList.add('has-error'));
            } else {
                audio.pause();
            }
        };
        const onProgressInput = () => {
            if (Number.isFinite(audio.duration) && audio.duration > 0) {
                audio.currentTime = (Number(progress.value) / 100) * audio.duration;
            }
        };
        const onMute = () => {
            audio.muted = !audio.muted;
            if (!audio.muted && audio.volume === 0) audio.volume = 0.7;
            updateVolume();
        };
        const onVolumeInput = () => {
            audio.volume = Number(volume.value);
            audio.muted = audio.volume === 0;
            updateVolume();
        };
        const onWaiting = () => player.classList.add('is-buffering');
        const onPlaying = () => player.classList.remove('is-buffering', 'has-error');
        const onCanPlay = () => player.classList.remove('is-buffering');
        const onError = () => {
            player.classList.remove('is-buffering');
            player.classList.add('has-error');
            title.textContent = '音频加载失败';
        };
        player._vcpAudioCleanup = () => {
            stopSmoothProgress();
            listenerDisposers.splice(0).reverse().forEach(dispose => dispose());
            try { audio.pause(); } catch { /* detached media may already be closed */ }
            audio.removeAttribute('src');
            audio.querySelectorAll('source').forEach(source => source.removeAttribute('src'));
            try { audio.load(); } catch { /* detached media may already be closed */ }
        };

        listen(playButton, 'click', onPlayControl);
        listen(progress, 'input', onProgressInput);
        listen(muteButton, 'click', onMute);
        listen(volume, 'input', onVolumeInput);
        listen(audio, 'loadedmetadata', updateProgress);
        listen(audio, 'durationchange', updateProgress);
        listen(audio, 'timeupdate', updateProgress);
        listen(audio, 'play', updatePlaybackState);
        listen(audio, 'pause', updatePlaybackState);
        listen(audio, 'ended', updatePlaybackState);
        listen(audio, 'volumechange', updateVolume);
        listen(audio, 'waiting', onWaiting);
        listen(audio, 'playing', onPlaying);
        listen(audio, 'canplay', onCanPlay);
        listen(audio, 'error', onError);

        updateProgress();
        updateVolume();
        updatePlaybackState();
    });
}

function getAttachmentFileVisualDescriptor(name = '', type = '') {
    const resolver = mainRendererReferences.uiHelper?.resolveAttachmentFileVisual;
    if (typeof resolver === 'function') {
        return resolver(name, type);
    }
    return {
        kind: 'file',
        iconMarkup: `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
</svg>`
    };
}

const ATTACHMENT_HOLD_VISUAL_DELAY_MS = 180;
const ATTACHMENT_HOLD_DELETE_MS = 2000;
const ATTACHMENT_HOLD_RING_SVG = `<svg class="message-attachment-hold-ring" viewBox="0 0 28 28" aria-hidden="true"><circle class="hold-ring-track" cx="14" cy="14" r="12" /><circle class="hold-ring-progress" cx="14" cy="14" r="12" /></svg>`;

function syncAttachmentVisibilityDom(wrapper, eyeBtn, targetHidden) {
    if (!wrapper) return;
    const hidden = targetHidden === true;
    wrapper.classList.toggle('is-hidden', hidden);
    wrapper.dataset.vcpAttachmentHidden = hidden ? 'true' : 'false';

    if (eyeBtn) {
        const title = hidden
            ? '当前已从上下文隐藏（左键恢复注入 · 右键或长按2秒移除）'
            : '当前已注入上下文（左键隐藏 · 右键或长按2秒移除）';
        eyeBtn.classList.toggle('is-hidden', hidden);
        eyeBtn.dataset.vcpHidden = hidden ? 'true' : 'false';
        eyeBtn.title = title;
        eyeBtn.setAttribute('aria-label', title);
        eyeBtn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
        const iconSlot = eyeBtn.querySelector('.message-attachment-eye-icon');
        if (iconSlot) {
            iconSlot.innerHTML = hidden ? TOOL_RESULT_HIDE_ICON : TOOL_RESULT_SHOW_ICON;
        }
    }

    let badge = wrapper.querySelector(':scope > .message-attachment-hidden-badge');
    if (hidden && !badge) {
        badge = wrapper.ownerDocument.createElement('span');
        badge.className = 'message-attachment-hidden-badge';
        badge.textContent = '已隐藏';
        badge.title = '此附件已从上下文隐藏，不会发送给AI（点击小眼睛可随时恢复）';
        wrapper.appendChild(badge);
    } else if (!hidden && badge) {
        badge.remove();
    }
}

const ATTACHMENT_DRAG_HANDLE_SVG = `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"><circle cx="5.5" cy="3.5" r="1.3"/><circle cx="10.5" cy="3.5" r="1.3"/><circle cx="5.5" cy="8" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5.5" cy="12.5" r="1.3"/><circle cx="10.5" cy="12.5" r="1.3"/></svg>`;

async function renderAttachments(message, contentDiv) {
    const { electronAPI } = mainRendererReferences;
    if (message.attachments && message.attachments.length > 0) {
        const ownerDocument = contentDiv?.ownerDocument || mainRendererReferences.document;
        if (!ownerDocument) throw new TypeError('MessageRenderer attachment projection requires an owning document');
        const attachmentsContainer = ownerDocument.createElement('div');
        attachmentsContainer.classList.add('message-attachments');
        attachmentsContainer.dataset.vcpAttachmentCleanup = 'true';

        const resolveLiveMessage = () => mainRendererReferences.currentChatHistoryRef?.get?.()?.find?.(m => m.id === message.id)
            || contentDiv?.closest?.('.message-item')?._vcpMessageModel
            || message;

        const isContainerSortingLocked = () => {
            const msgEl = attachmentsContainer.closest?.('.message-item');
            return Boolean(
                msgEl?.classList?.contains('streaming')
                || msgEl?.classList?.contains('thinking')
                || msgEl?.classList?.contains('editing')
                || msgEl?.classList?.contains('message-item-editing')
                || msgEl?.classList?.contains('side-chat-editing')
                || isContextCheckpoint(resolveLiveMessage())
                || streamManager?.isMessageActive?.(message.id)
            );
        };

        message.attachments.forEach((att, index) => {
            const editUid = ensureAttachmentClientEditUid(att);
            const wrapper = ownerDocument.createElement('div');
            wrapper.classList.add('message-attachment-wrapper');
            wrapper.tabIndex = 0;
            wrapper.dataset.attachmentIndex = String(index);
            if (editUid) wrapper.dataset.clientEditUid = String(editUid);

            const getLiveIndex = () => {
                const parsed = Number.parseInt(wrapper.dataset.attachmentIndex, 10);
                return Number.isInteger(parsed) && parsed >= 0 ? parsed : index;
            };
            const getLiveAttachment = () => {
                const liveMsg = resolveLiveMessage();
                const list = Array.isArray(liveMsg?.attachments) ? liveMsg.attachments : [];
                if (editUid) {
                    const matched = list.find(item => (item?._clientEditUid || item?._fileManagerData?._clientEditUid) === editUid);
                    if (matched) return matched;
                }
                return list[getLiveIndex()] || att;
            };

            const isLiveRef = att.isLiveReference === true || att._fileManagerData?.isLiveReference === true;
            const liveSourcePath = att.sourcePath || att._fileManagerData?.sourcePath || '';
            const getCurrentScope = () => ({
                itemType: mainRendererReferences.currentSelectedItemRef?.get?.()?.type || 'agent',
                itemId: mainRendererReferences.currentSelectedItemRef?.get?.()?.id || null,
                topicId: mainRendererReferences.currentTopicIdRef?.get?.() || null,
            });
            const isMessageMutatingLocked = () => isContainerSortingLocked();

            let attachmentElement;
            let videoDragHandleBtn = null;
            if (att.type.startsWith('image/')) {
                attachmentElement = ownerDocument.createElement('img');
                attachmentElement.draggable = false;
                attachmentElement.src = att.src;
                attachmentElement.alt = `附件图片: ${att.name}`;
                attachmentElement.title = `点击预览或标注编辑: ${att.name}`;
                attachmentElement.classList.add('message-attachment-image-thumbnail');
                const releaseImageDims = imageHandler.prepareAttachmentImage?.(attachmentElement, att.src);
                const onImageClick = (e) => {
                    e.stopPropagation();
                    const liveAtt = getLiveAttachment();
                    const liveIdx = getLiveIndex();
                    const currentTheme = ownerDocument.body?.classList.contains('light-theme') ? 'light' : 'dark';
                    const editHelper = globalThis.VCPAttachmentEditHelper;
                    if (editHelper?.openImageAttachment) {
                        editHelper.openImageAttachment({
                            attachment: liveAtt,
                            targetKind: 'message',
                            messageId: message.id,
                            attachmentIndex: liveIdx,
                            scope: getCurrentScope(),
                            theme: currentTheme,
                            electronAPI,
                            uiHelper: mainRendererReferences.uiHelper,
                            doc: ownerDocument,
                        });
                        return;
                    }
                    electronAPI.openImageViewer({ src: liveAtt.src || att.src, title: liveAtt.name || att.name, theme: currentTheme });
                };
                const onImageContextMenu = (e) => {
                    e.preventDefault(); e.stopPropagation();
                    const liveAtt = getLiveAttachment();
                    electronAPI.showImageContextMenu(liveAtt.src || att.src);
                };
                attachmentElement.addEventListener('click', onImageClick);
                attachmentElement.addEventListener('contextmenu', onImageContextMenu);
                attachmentElement._vcpAttachmentCleanup = () => {
                    releaseImageDims?.();
                    attachmentElement.removeEventListener('click', onImageClick);
                    attachmentElement.removeEventListener('contextmenu', onImageContextMenu);
                };
            } else if (att.type.startsWith('audio/')) {
                attachmentElement = ownerDocument.createElement('audio');
                attachmentElement.src = att.src;
                attachmentElement.controls = true;
                attachmentElement.dataset.audioTitle = att.name || '音频附件';
            } else if (att.type.startsWith('video/')) {
                wrapper.classList.add('message-attachment-wrapper--video');
                attachmentElement = ownerDocument.createElement('video');
                attachmentElement.src = att.src;
                attachmentElement.controls = true;
                attachmentElement.style.maxWidth = '300px';
                videoDragHandleBtn = ownerDocument.createElement('button');
                videoDragHandleBtn.type = 'button';
                videoDragHandleBtn.className = 'message-attachment-drag-handle';
                videoDragHandleBtn.title = '按住拖动调整附件顺序';
                videoDragHandleBtn.setAttribute('aria-label', '拖动调整视频附件顺序');
                videoDragHandleBtn.innerHTML = ATTACHMENT_DRAG_HANDLE_SVG;
            } else {
                attachmentElement = ownerDocument.createElement('a');
                attachmentElement.draggable = false;
                attachmentElement.href = att.src;
                const fileVisual = getAttachmentFileVisualDescriptor(att.name, att.type);
                const isPythonAttachment = /\.py$/i.test((att.name || '').trim())
                    || (() => {
                        try {
                            return /\.py$/i.test(decodeURIComponent(new URL(att.src).pathname));
                        } catch (error) {
                            return false;
                        }
                    })();
                attachmentElement.classList.add('message-attachment-file', `message-attachment-file--${fileVisual.kind}`);
                attachmentElement.title = isLiveRef
                    ? `点击编辑实时源文件: ${liveSourcePath || att.name}`
                    : (isPythonAttachment
                        ? `安全文本编辑器打开（不会执行）: ${att.name}`
                        : `点击打开或编辑附件: ${att.name}`);
                const onFileClick = async (e) => {
                    e.preventDefault();
                    // 阻止聊天区的全局链接委托再次按系统文件关联打开同一个附件。
                    // 对 .py/.bat/.ps1/.js 等可执行脚本而言，二次打开可能触发脚本执行。
                    e.stopPropagation();

                    const liveAtt = getLiveAttachment();
                    const liveIdx = getLiveIndex();
                    const liveSrc = liveAtt.src || att.src;

                    const editHelper = globalThis.VCPAttachmentEditHelper;
                    if (editHelper?.openFileAttachment) {
                        await editHelper.openFileAttachment({
                            attachment: liveAtt,
                            targetKind: 'message',
                            messageId: message.id,
                            attachmentIndex: liveIdx,
                            scope: getCurrentScope(),
                            electronAPI,
                            uiHelper: mainRendererReferences.uiHelper,
                            doc: ownerDocument,
                            onReplaceAttachment: async (updatedFileData) => {
                                await mainRendererReferences.messageCommands.replaceAttachmentInMessage?.(
                                    message.id,
                                    {
                                        clientEditUid: editUid || liveAtt._clientEditUid || liveAtt._fileManagerData?._clientEditUid,
                                        attachmentId: liveAtt.id || liveAtt._fileManagerData?.id,
                                        src: liveSrc,
                                        attachmentIndex: getLiveIndex(),
                                    },
                                    updatedFileData
                                );
                            },
                        });
                        return;
                    }

                    if (!liveSrc.startsWith('file://')) {
                        console.warn("Cannot open local file attachment", liveSrc);
                        return;
                    }

                    if (isPythonAttachment) {
                        try {
                            const result = await electronAPI.openPythonAttachmentInTextEditor?.(liveSrc);
                            if (!result?.success) {
                                const errorMessage = result?.error || '安全文本编辑器接口不可用';
                                console.error('[MessageRenderer] Failed to open Python attachment safely:', errorMessage);
                                mainRendererReferences.uiHelper?.showToastNotification?.(`无法用记事本打开 Python 附件: ${errorMessage}`, 'error');
                            }
                        } catch (error) {
                            console.error('[MessageRenderer] Failed to open Python attachment safely:', error);
                            mainRendererReferences.uiHelper?.showToastNotification?.(`无法用记事本打开 Python 附件: ${error.message}`, 'error');
                        }
                    } else if (electronAPI.sendOpenExternalLink) {
                        electronAPI.sendOpenExternalLink(liveSrc);
                    }
                };
                attachmentElement.addEventListener('click', onFileClick);
                attachmentElement._vcpAttachmentCleanup = () => attachmentElement.removeEventListener('click', onFileClick);
                const iconSpan = ownerDocument.createElement('span');
                iconSpan.className = 'message-attachment-file-icon';
                iconSpan.innerHTML = fileVisual.iconMarkup;
                const liveBadgeEl = mainRendererReferences.uiHelper?.createLiveReferenceBadgeElement?.(ownerDocument, att);
                if (liveBadgeEl) {
                    iconSpan.appendChild(liveBadgeEl);
                    const badgeKind = liveBadgeEl.dataset?.liveRefKind || liveBadgeEl.dataset?.badgeKind;
                    if (badgeKind) {
                        wrapper.dataset.liveRef = badgeKind;
                    }
                }
                const nameSpan = ownerDocument.createElement('span');
                nameSpan.className = 'message-attachment-file-name';
                let displayName = att.name;
                const pdfMeta = att.pdfMeta || att._fileManagerData?.pdfMeta;
                const isPdf = fileVisual.kind === 'pdf' || /\.pdf$/i.test(att.name || '');
                const hasImageFrames = (Array.isArray(att.imageFrames) && att.imageFrames.length > 0)
                    || (Array.isArray(att._fileManagerData?.imageFrames) && att._fileManagerData.imageFrames.length > 0);
                const isScannedPdf = isPdf && (pdfMeta?.isScanned === true || hasImageFrames);

                if (isScannedPdf) {
                    const pages = pdfMeta?.totalPages || att.imageFrames?.length || att._fileManagerData?.imageFrames?.length;
                    displayName += pages ? ` [扫描件·${pages}页]` : ` [扫描件]`;
                    attachmentElement.title = `点击打开或编辑文件: ${att.name} (扫描版·已提供多模态图像)`;
                } else if (isPdf && pdfMeta?.totalPages) {
                    displayName += ` [${pdfMeta.totalPages}页]`;
                }
                nameSpan.textContent = displayName;
                attachmentElement.appendChild(iconSpan);
                attachmentElement.appendChild(nameSpan);
            }
            if (attachmentElement) {
                wrapper.appendChild(attachmentElement);
                if (videoDragHandleBtn && message.attachments.length >= 1) {
                    wrapper.appendChild(videoDragHandleBtn);
                }
                // 添加小眼睛显隐按钮（左键切换上下文显隐，右键直删，左键长按 2 秒蓄力删除）
                const eyeBtn = ownerDocument.createElement('button');
                eyeBtn.type = 'button';
                eyeBtn.className = 'message-attachment-eye-btn';
                const eyeIconSpan = ownerDocument.createElement('span');
                eyeIconSpan.className = 'message-attachment-eye-icon';
                eyeBtn.appendChild(eyeIconSpan);
                eyeBtn.insertAdjacentHTML('beforeend', ATTACHMENT_HOLD_RING_SVG);

                syncAttachmentVisibilityDom(wrapper, eyeBtn, att.hiddenInContext === true);

                let visualTimer = null;
                let deleteTimer = null;
                let holdEngaged = false;
                let suppressNextClick = false;
                let toggleBusy = false;

                const clearHoldTimers = () => {
                    if (visualTimer !== null) {
                        clearTimeout(visualTimer);
                        visualTimer = null;
                    }
                    if (deleteTimer !== null) {
                        clearTimeout(deleteTimer);
                        deleteTimer = null;
                    }
                    eyeBtn.classList.remove('is-charging');
                };

                const triggerDelete = () => {
                    if (isMessageMutatingLocked()) {
                        mainRendererReferences.uiHelper?.showToastNotification?.('消息正在生成或编辑中，暂时无法移除附件', 'warning');
                        return;
                    }
                    mainRendererReferences.messageCommands.removeAttachmentFromMessage?.(message.id, getLiveIndex(), editUid);
                };

                const onPointerDown = (e) => {
                    if (e.button !== 0) return;
                    e.stopPropagation();
                    clearHoldTimers();
                    holdEngaged = false;
                    suppressNextClick = false;

                    visualTimer = setTimeout(() => {
                        visualTimer = null;
                        holdEngaged = true;
                        eyeBtn.classList.add('is-charging');
                    }, ATTACHMENT_HOLD_VISUAL_DELAY_MS);

                    deleteTimer = setTimeout(() => {
                        deleteTimer = null;
                        suppressNextClick = true;
                        holdEngaged = false;
                        eyeBtn.classList.remove('is-charging');
                        triggerDelete();
                    }, ATTACHMENT_HOLD_DELETE_MS);
                };

                const onPointerCancelOrUp = (e) => {
                    if (e?.type === 'pointerup' && e.button !== 0) return;
                    if (holdEngaged) {
                        suppressNextClick = true;
                    }
                    holdEngaged = false;
                    clearHoldTimers();
                };

                const onEyeClick = async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (suppressNextClick) {
                        suppressNextClick = false;
                        return;
                    }
                    if (toggleBusy) return;
                    if (isMessageMutatingLocked()) {
                        mainRendererReferences.uiHelper?.showToastNotification?.('消息正在生成中，暂时无法修改附件显隐状态', 'warning');
                        return;
                    }
                    const toggleCmd = mainRendererReferences.messageCommands.toggleAttachmentVisibilityInMessage;
                    if (typeof toggleCmd !== 'function') {
                        triggerDelete();
                        return;
                    }
                    toggleBusy = true;
                    const currentlyHidden = eyeBtn.dataset.vcpHidden === 'true';
                    const nextHidden = !currentlyHidden;
                    try {
                        const result = await toggleCmd(message.id, getLiveIndex(), nextHidden, editUid);
                        if (result?.success) {
                            syncAttachmentVisibilityDom(wrapper, eyeBtn, result.hiddenInContext === true);
                        }
                    } finally {
                        toggleBusy = false;
                    }
                };

                const onEyeContextMenu = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    clearHoldTimers();
                    holdEngaged = false;
                    suppressNextClick = false;
                    triggerDelete();
                };

                eyeBtn.addEventListener('pointerdown', onPointerDown);
                eyeBtn.addEventListener('pointerup', onPointerCancelOrUp);
                eyeBtn.addEventListener('pointerleave', onPointerCancelOrUp);
                eyeBtn.addEventListener('pointercancel', onPointerCancelOrUp);
                eyeBtn.addEventListener('click', onEyeClick);
                eyeBtn.addEventListener('contextmenu', onEyeContextMenu);
                eyeBtn._vcpAttachmentCleanup = () => {
                    clearHoldTimers();
                    eyeBtn.removeEventListener('pointerdown', onPointerDown);
                    eyeBtn.removeEventListener('pointerup', onPointerCancelOrUp);
                    eyeBtn.removeEventListener('pointerleave', onPointerCancelOrUp);
                    eyeBtn.removeEventListener('pointercancel', onPointerCancelOrUp);
                    eyeBtn.removeEventListener('click', onEyeClick);
                    eyeBtn.removeEventListener('contextmenu', onEyeContextMenu);
                };
                wrapper.appendChild(eyeBtn);
                attachmentsContainer.appendChild(wrapper);
            }
        });

        const reorderCmd = mainRendererReferences.messageCommands?.reorderAttachmentsInMessage;
        const canCrossTransfer = Boolean(
            message?.role === 'user'
            && (typeof mainRendererReferences.messageCommands?.insertAttachmentsToMessage === 'function'
                || typeof mainRendererReferences.messageCommands?.removeAttachmentFromMessage === 'function')
        );

        const onAttachmentContainerPaste = async (pasteEvent) => {
            if (message?.role !== 'user') return;
            if (isContainerSortingLocked() || mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(message.id)?.locked) {
                return;
            }
            const insertCmd = mainRendererReferences.messageCommands?.insertAttachmentsToMessage;
            if (typeof insertCmd !== 'function') return;
            const focusedWrapper = pasteEvent.target?.closest?.('.message-attachment-wrapper');
            if (!focusedWrapper || !attachmentsContainer.contains(focusedWrapper)) return;
            const scopeItem = mainRendererReferences.currentSelectedItemRef?.get?.();
            const scopeTopicId = mainRendererReferences.currentTopicIdRef?.get?.();
            if (!scopeItem?.id || !scopeTopicId || !pasteEvent.clipboardData) return;
            const clipItems = Array.from(pasteEvent.clipboardData.items || []);
            const hasClipFile = clipItems.some(item => item && item.kind === 'file');
            const clipPlainText = !hasClipFile && typeof pasteEvent.clipboardData.getData === 'function'
                ? (pasteEvent.clipboardData.getData('text/plain') || '')
                : '';
            if (!hasClipFile && clipPlainText.trim().length === 0) return;
            pasteEvent.preventDefault();
            pasteEvent.stopPropagation();
            const outcome = await ingestPastedClipboard({
                clipboardData: pasteEvent.clipboardData,
                contextMode: 'explicit-attachment',
                chatAPI: electronAPI,
                agentId: scopeItem.id,
                topicId: scopeTopicId,
                onItemError: err => mainRendererReferences.uiHelper?.showToastNotification?.(
                    err?.error || '粘贴附件失败',
                    'error'
                ),
            });
            if (!outcome?.intercepted) return;
            if (Array.isArray(outcome.attachments) && outcome.attachments.length > 0) {
                const parsedIdx = Number.parseInt(focusedWrapper.dataset.attachmentIndex, 10);
                const insertIndex = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx + 1 : null;
                await insertCmd(message.id, outcome.attachments, {
                    insertIndex,
                    preserveUid: false,
                });
            }
        };
        attachmentsContainer.addEventListener('paste', onAttachmentContainerPaste);

        let sortableHandle = null;
        if ((message.attachments.length >= 2 && typeof reorderCmd === 'function')
            || (message.attachments.length >= 1 && canCrossTransfer)) {
            const transferCoordinator = canCrossTransfer ? getSharedAttachmentTransferCoordinator() : null;
            const transferEndpoint = canCrossTransfer ? {
                endpointKey: `${surfaceId}:msg:${message.id}`,
                surface: surfaceId,
                kind: 'message',
                messageId: message.id,
                getScope: () => ({
                    itemType: mainRendererReferences.currentSelectedItemRef?.get?.()?.type || 'agent',
                    itemId: mainRendererReferences.currentSelectedItemRef?.get?.()?.id || null,
                    topicId: mainRendererReferences.currentTopicIdRef?.get?.() || null,
                }),
                getAttachment: (srcIdx, srcUid) => {
                    const liveMsg = resolveLiveMessage();
                    const list = Array.isArray(liveMsg?.attachments) ? liveMsg.attachments : [];
                    if (srcUid) {
                        const byUid = list.find(item => (item?._clientEditUid || item?._fileManagerData?._clientEditUid) === srcUid);
                        if (byUid) return byUid;
                    }
                    return list[srcIdx] || message.attachments[srcIdx] || null;
                },
                canRemoveSource: () => !isContainerSortingLocked()
                    && !mainRendererReferences.messageCommands?.isMessageAttachmentLocked?.(message.id)?.locked
                    && typeof mainRendererReferences.messageCommands?.removeAttachmentFromMessage === 'function',
                removeSource: async ({ sourceIndex, sourceUid }) => {
                    const removeCmd = mainRendererReferences.messageCommands?.removeAttachmentFromMessage;
                    if (typeof removeCmd !== 'function') return false;
                    const res = await removeCmd(message.id, sourceIndex, sourceUid);
                    return res?.success !== false;
                },
                onCrossDragActiveChange: (active) => {
                    offscreenWindow?.setEvictionDeferred?.(active);
                },
            } : null;

            sortableHandle = mountAttachmentSortable({
                container: attachmentsContainer,
                itemSelector: '.message-attachment-wrapper',
                ignoreSelector: '.message-attachment-eye-btn, .message-attachment-remove-btn, .vcp-audio-button, .vcp-audio-range, .vcp-audio-download',
                shouldFilter: (_event, itemEl, rawTarget) => {
                    if (itemEl?.classList?.contains('message-attachment-wrapper--video')) {
                        return !rawTarget?.closest?.('.message-attachment-drag-handle');
                    }
                    return false;
                },
                isLocked: isContainerSortingLocked,
                electronAPI,
                transferCoordinator,
                transferEndpoint,
                onDragStateChange: (isSorting) => {
                    const msgEl = attachmentsContainer.closest?.('.message-item');
                    if (!msgEl) return;
                    if (isSorting) {
                        msgEl.dataset.vcpAttachmentSorting = 'true';
                    } else {
                        delete msgEl.dataset.vcpAttachmentSorting;
                    }
                },
                onReorder: async ({ fromIndex, toIndex, orderedUids }) => {
                    if (typeof reorderCmd !== 'function') return false;
                    const result = await reorderCmd(message.id, { fromIndex, toIndex, orderedUids });
                    if (!result || result.success === false) {
                        if (result?.error) {
                            mainRendererReferences.uiHelper?.showToastNotification?.(`调整附件顺序失败: ${result.error}`, 'error');
                        }
                        return false;
                    }
                    const msgEl = attachmentsContainer.closest?.('.message-item');
                    const updatedMsg = result.message || resolveLiveMessage();
                    if (msgEl && updatedMsg) {
                        msgEl._vcpMessageModel = updatedMsg;
                        const shellHeight = msgEl.offsetHeight;
                        const contentHeight = contentDiv.offsetHeight;
                        if (shellHeight > 0) {
                            msgEl.dataset.vcpMeasuredHeight = String(shellHeight);
                            recordKnownMessageHeight(msgEl, {
                                shellHeight,
                                contentHeight: contentHeight > 0 ? contentHeight : null,
                                signature: computeMessageSourceSignature(updatedMsg),
                            });
                            applyKnownMessageHeight(msgEl, updatedMsg, mainRendererReferences.chatMessagesDiv);
                        }
                    }
                    return true;
                },
            });
        }
        attachmentsContainer._vcpAttachmentCleanup = () => {
            attachmentsContainer.removeEventListener('paste', onAttachmentContainerPaste);
            sortableHandle?.destroy();
        };

        contentDiv.appendChild(attachmentsContainer);
    }
}

async function renderPostProcessedHtml(contentDiv, rawHtml, options = {}) {
    if (!contentDiv) return;

    // 每次替换原始 HTML 都发布一个新的内容版本。任何较旧的异步 Mermaid、
    // 高亮或动画任务恢复后都必须失效，不能继续处理同一节点上的新内容。
    delete contentDiv.dataset.vcpOffscreenReady;
    const replacesContent = typeof rawHtml === 'string';
    const renderRevision = replacesContent
        ? (Number(contentDiv._vcpRenderRevision) || 0) + 1
        : (Number(contentDiv._vcpRenderRevision) || 0);
    contentDiv._vcpRenderRevision = renderRevision;

    const {
        messageId = null,
        message = null,
        settings = mainRendererReferences.globalSettingsRef.get(),
        renderSessionId = getActiveRenderSessionId(contentDiv.closest?.('[data-vcp-projectforge-root]')),
        runHeavy = true,
        includeAttachments = true,
        deferHighlights = true,
        processScripts = true,
        mountStableIslands = false,
        allowAutoMermaidRepair = false
    } = options;

    const messageItem = contentDiv.closest?.('.message-item');

    const isStillValid = () => {
        if (rendererDisposed) return false;
        if (renderSessionId !== null && !isRenderSessionActive(renderSessionId)) return false;
        if (Number(contentDiv._vcpRenderRevision) !== renderRevision) return false;
        if (!contentDiv.isConnected) return false;
        if (messageItem && !messageItem.isConnected) return false;
        return true;
    };

    if (typeof rawHtml === 'string') {
        // Preserve exact-source island instances across the canonical replacement.
        // Detach/replace/reattach synchronously: no callback sees a disconnected root.
        const retained = [];
        const records = animationIslandsByMessage.get(messageItem);
        if (processScripts && records) {
            for (const record of records.values()) {
                if (record.node && contentDiv.contains(record.node)
                    && record.controller?.isCurrent()
                    && record.controller.executionStatus === 'ready'
                    && rawHtml.includes(`data-vcp-animation-island="${record.key}"`)) {
                    record.node.remove();
                    retained.push(record);
                }
            }
        }
        cleanupAnimationsInContent(contentDiv);
        chartEmbedHost?.beforeReplace(contentDiv);
        toolPresentation?.capture(contentDiv);
        cleanupMermaidViewers(contentDiv);
        // 替换 innerHTML 前必须释放旧子树上的预览 iframe、window message 监听器、
        // 动画/WebGL 资源及大工具结果完整文本。
        releaseLazyTools(contentDiv, rawHtml);
        cleanupChatMedia(contentDiv);
        cleanupToolResultFullContentForRoot(contentDiv);
        contentProcessor.cleanupPreviewsInContent(contentDiv);
        try {
            setContentAndProcessImages(contentDiv, rawHtml, messageId);
            for (const record of retained) {
                const replacement = [...contentDiv.querySelectorAll('[data-vcp-animation-island]')]
                    .find(node => node.dataset.vcpAnimationIsland === record.key);
                if (replacement) replacement.replaceWith(record.node);
                else cleanupAnimationsInContent(record.node);
            }
        } catch (error) {
            for (const record of retained) cleanupAnimationsInContent(record.node);
            throw error;
        }
        if (records) {
            for (const [key, record] of records) {
                if (record.node && !record.node.isConnected) records.delete(key);
            }
        }
    }

    if (!isStillValid()) return;

    // 新 HTML 一写入就套用工具呈现：下面渲染附件要 await，期间可能出帧，
    // 不能让未折叠的原始工具卡片先露出来。
    let toolsPresented = false;
    if (typeof rawHtml === 'string') {
        bindLazyTools(contentDiv);
        toolPresentation?.apply(contentDiv);
        toolsPresented = true;
    }

    if (includeAttachments && message) {
        const existingAttachments = contentDiv.querySelector('.message-attachments');
        if (existingAttachments) {
            cleanupChatMedia(existingAttachments);
            existingAttachments._vcpAttachmentCleanup?.();
            delete existingAttachments._vcpAttachmentCleanup;
            existingAttachments.querySelectorAll('*').forEach(node => {
                node._vcpAttachmentCleanup?.();
                delete node._vcpAttachmentCleanup;
            });
            existingAttachments.remove();
        }
        if (Array.isArray(message.attachments) && message.attachments.length > 0) {
            await renderAttachments(message, contentDiv);
            // 不在旧任务中扫描删除附件：同一节点可能已被新 revision 重新挂载。
            // 新渲染开始时的统一 DOM 资源清理负责释放旧附件。
            if (!isStillValid()) return;
        }
        contentDiv.dataset.vcpAttachmentsProcessed = 'true';
    }

    if (!isStillValid()) return;

    if (!toolsPresented) {
        bindLazyTools(contentDiv);
        toolPresentation?.apply(contentDiv);
    }

    // 原生 audio 负责媒体播放，自定义控件层负责一致的主题与交互。
    // 放在附件渲染之后，可同时覆盖 Markdown HTML 音频和消息附件音频。
    enhanceAudioPlayers(contentDiv);

    chartEmbedHost?.scan(contentDiv, { auto: processScripts });

    if (!runHeavy) {
        contentDiv.dataset.vcpOffscreenReady = 'true';
        if (messageItem) offscreenWindow?.observe(messageItem);
        if (messageItem) {
            messageItem.dataset.vcpHeavyPending = 'true';
        }
        contentDiv.dataset.vcpHeavyPending = 'true';
        return;
    }

    if (contentProcessor.processRenderedContentAsync) {
        await contentProcessor.processRenderedContentAsync(contentDiv, settings, { isValid: isStillValid });
    } else {
        contentProcessor.processRenderedContent(contentDiv, settings);
    }
    if (!isStillValid()) return;
    await renderMermaidDiagrams(contentDiv, {
        messageId: messageId || message?.id || messageItem?.dataset?.messageId || null,
        renderSessionId,
        allowAutoMermaidRepair: allowAutoMermaidRepair === true && (!message || message.role === 'assistant'),
    });

    if (!isStillValid()) return;

    if (deferHighlights) {
        if (contentDiv._vcpDeferredHighlightTimer) {
            const ownerWindow = contentDiv.ownerDocument?.defaultView;
            ownerWindow?.clearTimeout?.(contentDiv._vcpDeferredHighlightTimer);
            contentDiv._vcpDeferredHighlightTimer = null;
        }
        const ownerWindow = contentDiv.ownerDocument?.defaultView;
        contentDiv._vcpDeferredHighlightTimer = ownerWindow?.setTimeout?.(() => {
            delete contentDiv._vcpDeferredHighlightTimer;
            if (isStillValid()) {
                contentProcessor.highlightAllPatternsInMessage(contentDiv);
            }
        }, 0);
    } else {
        contentProcessor.highlightAllPatternsInMessage(contentDiv);
    }

    if (!isStillValid()) return;
    // Only strictly closed islands get independent mounts during streaming.
    // Unrecognized scripts retain the terminal-only compatibility path.
    if (mountStableIslands) mountStableAnimationIslands(contentDiv);
    if (processScripts) {
        processAnimationsInContent(contentDiv, visibilityOptimizer);
        if (!isStillValid()) {
            cleanupAnimationsInContent(contentDiv);
            return;
        }
    }
    if (messageItem) {
        messageItem.dataset.vcpHeavyActivated = 'true';
        delete messageItem.dataset.vcpHeavyPending;
    }
    contentDiv.dataset.vcpHeavyActivated = 'true';
    contentDiv.dataset.vcpOffscreenReady = 'true';
    if (messageItem) offscreenWindow?.observe(messageItem);
    delete contentDiv.dataset.vcpHeavyPending;
}

async function renderMessage(message, isInitialLoad = false, appendToDom = true, renderSessionId = null, renderContext = {}) {
    if (rendererDisposed) return null;
    renderSessionId ||= getActiveRenderSessionId(renderContext.root || mainRendererReferences.chatMessagesDiv);
    if (renderSessionId !== null && !isRenderSessionActive(renderSessionId)) {
        return null;
    }

    message = contentRuntime.normalizeMessage(message);
    // console.debug('[MessageRenderer renderMessage] Received message:', JSON.parse(JSON.stringify(message)));
    const { chatMessagesDiv, electronAPI, markedInstance, uiHelper } = mainRendererReferences;
    const renderRoot = renderContext.root || chatMessagesDiv;
    renderRoot.setAttribute('data-vcp-projectforge-root', '');
    projectForgeTopicSurface.observe(renderRoot, message);
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    const currentSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const currentChatHistory = mainRendererReferences.currentChatHistoryRef.get();

    // 同一个 Surface 内，message id 是外层气泡的唯一身份。历史批次、活动流补建
    // 和文件同步可能并发请求渲染；默认复用已挂载节点，禁止生成第二个气泡。
    // 只有显式的离屏 UI 替换流程可以请求创建新节点。
    const existingMessageDom = queryMessageItemById(renderRoot, message.id);
    if (existingMessageDom && renderContext.replaceExisting !== true) {
        if (floorProjectionEnabled) {
            applyMessageFloor(existingMessageDom, existingMessageDom.dataset?.messageId ?? message.id, computeFloorMap(currentChatHistory));
        }
        return existingMessageDom;
    }

    if (!chatMessagesDiv || !electronAPI || !markedInstance) {
        console.error("MessageRenderer: Missing critical references for rendering.");
        return null;
    }

    if (!message.id) {
        message.id = `msg_${message.timestamp}_${Math.random().toString(36).substring(2, 9)}`;
    }

    const { messageItem, contentDiv, avatarImg, senderNameDiv } = createMessageSkeleton(
        message,
        globalSettings,
        currentSelectedItem,
        { document: mainRendererReferences.document, window: mainRendererReferences.window }
    );
    applyKnownMessageHeight(messageItem, message, renderRoot, renderContext.expectedShellWidth);
    if (floorProjectionEnabled) {
        applyMessageFloor(messageItem, message.id, computeFloorMap(currentChatHistory));
    }
    renderContext.batchOwned?.add(messageItem);
    // DOM 气泡拥有只用于交互解析的消息快照。JEV 的历史同步可能在右键事件
    // 到达时正处于替换窗口，不能因此让一个仍可见的气泡失去上下文菜单。
    messageItem._vcpMessageModel = message;
    messageItem.dataset.vcpInitialLoad = isInitialLoad ? 'true' : 'false';

    // --- NEW: Scoped CSS Implementation ---
    let scopeId = null;
    if (message.role === 'assistant') {
        scopeId = generateUniqueId();
        messageItem.id = scopeId; // Assign the unique ID to the message container
    }
    // --- END Scoped CSS Implementation ---


    // 先确定颜色值（但不应用）
    let avatarColorToUse;
    let avatarUrlToUse; // This was the missing variable
    let customBorderColor = null; // 自定义边框颜色
    let customNameColor = null; // 自定义名称颜色
    let shouldApplyColorToName = false; // 是否应该将头像颜色也应用到名称
    let useThemeColors = false; // 是否使用主题颜色

    if (message.role === 'user') {
        avatarColorToUse = globalSettings.userAvatarCalculatedColor;
        avatarUrlToUse = globalSettings.userAvatarUrl;
        // 检查用户是否启用了"会话中使用主题颜色"
        useThemeColors = globalSettings.userUseThemeColorsInChat || false;

        if (!useThemeColors) {
            // 用户消息：获取自定义颜色（仅在未启用主题颜色时应用）
            customBorderColor = globalSettings.userAvatarBorderColor;
            customNameColor = globalSettings.userNameTextColor;
        }
        // 用户消息：头像颜色也应用到名称
        shouldApplyColorToName = true;
    } else if (message.role === 'assistant') {
        if (message.isGroupMessage) {
            avatarColorToUse = message.avatarColor || null;
            avatarUrlToUse = message.avatarUrl || null;

            // 群组消息中的 Agent：从全局已加载列表或兼容配置中动态解析真实头像、计算主色与自定义边框/名称色
            const ownerWindow = mainRendererReferences.window || mainRendererReferences.document?.defaultView;
            const loadedItems = typeof ownerWindow?.itemListManager?.getLoadedItems === 'function'
                ? ownerWindow.itemListManager.getLoadedItems()
                : (typeof window !== 'undefined' && typeof window.itemListManager?.getLoadedItems === 'function'
                    ? window.itemListManager.getLoadedItems()
                    : []);
            const senderLower = message.name ? String(message.name).toLowerCase() : '';
            const matchedItem = loadedItems.find(it => {
                if (!it || it.type !== 'agent') return false;
                if (message.agentId && it.id === message.agentId) return true;
                return !message.agentId && senderLower && String(it.name || '').toLowerCase() === senderLower;
            });
            const agentConfig = matchedItem?.config
                || matchedItem
                || currentSelectedItem?.config?.agents?.find(a => a.id === message.agentId)
                || null;

            const isMissingOrGroupAvatar = !avatarUrlToUse
                || /^assets\/default_avatar(?:_\d)?\.png$/.test(avatarUrlToUse)
                || (currentSelectedItem?.avatarUrl && avatarUrlToUse === currentSelectedItem.avatarUrl);
            if (isMissingOrGroupAvatar && matchedItem?.avatarUrl) {
                avatarUrlToUse = matchedItem.avatarUrl;
                if (avatarImg) {
                    avatarImg.src = avatarUrlToUse;
                }
            }
            if (!avatarColorToUse && matchedItem) {
                avatarColorToUse = matchedItem.avatarColor
                    || matchedItem.avatarCalculatedColor
                    || matchedItem.config?.avatarCalculatedColor
                    || matchedItem.config?.avatarColor
                    || null;
            }
            if (agentConfig) {
                useThemeColors = agentConfig.useThemeColorsInChat || false;
                if (!useThemeColors) {
                    customBorderColor = agentConfig.avatarBorderColor || null;
                    customNameColor = agentConfig.nameTextColor || null;
                }
            }
        } else if (currentSelectedItem) {
            const hostName = currentSelectedItem.name || currentSelectedItem.config?.name || '';
            const senderName = message.name || message._metadata?.sender_name || '';
            const isCrossAgentMessage = message._metadata?.isPluginReply === true
                || (Boolean(message.agentId) && message.agentId !== currentSelectedItem.id)
                || (Boolean(senderName) && Boolean(hostName) && senderName !== hostName);

            if (isCrossAgentMessage) {
                // 跨 Agent 发言：基础采用消息自带的属性
                avatarColorToUse = message.avatarColor || null;
                avatarUrlToUse = message.avatarUrl || null;

                // 历史旧错/空头像动态自愈机制 (三级降级防线)
                const isBadAvatar = !avatarUrlToUse || (typeof avatarUrlToUse === 'string' && avatarUrlToUse.includes(currentSelectedItem.id));
                if (isBadAvatar && senderName && senderName !== hostName) {
                    const senderLower = senderName.toLowerCase();
                    // 防线 1: 从 window.itemListManager 的缓存快照自愈查表 (三级匹配: 精确 > 前缀 > 双向包含)
                    const loadedItems = typeof window !== 'undefined' && window.itemListManager?.getLoadedItems
                        ? window.itemListManager.getLoadedItems()
                        : [];

                    const matchedItem = loadedItems.find(it => {
                        if (it.type !== 'agent' || !it.name) return false;
                        const itLower = it.name.toLowerCase();
                        return message.agentId && message.agentId !== currentSelectedItem.id
                            ? it.id === message.agentId
                            : itLower === senderLower;
                    });

                    if (matchedItem && matchedItem.avatarUrl) {
                        avatarUrlToUse = matchedItem.avatarUrl;
                        avatarColorToUse = matchedItem.avatarColor || matchedItem.avatarCalculatedColor || avatarColorToUse;
                    }
                }

                // 无法解析的发送者保留中性占位，绝不冒用话题主人的头像。
                avatarColorToUse ||= 'rgb(96,106,116)';
            } else {
                avatarColorToUse = currentSelectedItem.config?.avatarCalculatedColor
                    || currentSelectedItem.avatarCalculatedColor
                    || currentSelectedItem.config?.avatarColor
                    || currentSelectedItem.avatarColor
                    || message.avatarColor;
                avatarUrlToUse = message.avatarUrl || currentSelectedItem.avatarUrl;
            }

            // 非群组消息，获取当前Agent的设置
            const agentConfig = currentSelectedItem.config || currentSelectedItem;
            if (agentConfig) {
                useThemeColors = agentConfig.useThemeColorsInChat || false;
                if (!useThemeColors) {
                    customBorderColor = agentConfig.avatarBorderColor;
                    customNameColor = agentConfig.nameTextColor;
                }
            }
        }
    }

    // 先添加到DOM
    if (appendToDom) {
        if (renderSessionId !== null && !isRenderSessionActive(renderSessionId)) {
            return null;
        }
        renderRoot.appendChild(messageItem);
        mainRendererReferences.messageCommands.syncNextUiEmptyStateWithMessages?.();
        // 观察新消息的可见性
        observeRenderedMessage(messageItem);
    }

    const isActiveStreamRequest = message.role === 'assistant'
        && typeof streamManager.isMessageActive === 'function'
        && streamManager.isMessageActive(message.id);
    const hostedSegments = message.role === 'assistant' && Array.isArray(message.assistantSegments)
        ? message.assistantSegments : null;
    const messageTextIsEmpty = !hostedSegments && (message.content === null
        || message.content === undefined
        || (typeof message.content === 'string' && message.content.trim() === ''));

    const preEvictKnown = !appendToDom && renderContext.preEvictMap?.get?.(message.id);
    if (preEvictKnown && !isActiveStreamRequest && !message.isThinking) {
        contentDiv._vcpRenderRevision = 1;
        messageItem._vcp_mountCold = () => {
            retainMessagePreviewText(contentDiv, preEvictKnown.previewText);
            return offscreenWindow?.observeCold?.(messageItem, {
                shellHeight: preEvictKnown.shellHeight,
                contentHeight: preEvictKnown.contentHeight,
                content: contentDiv,
                rootWidth: preEvictKnown.containerWidth || preEvictKnown.width,
            }) === true;
        };
        messageItem._vcp_renderSessionId = renderSessionId;
    } else if (message.isThinking || (isActiveStreamRequest && messageTextIsEmpty)) {
        contentDiv.innerHTML = `<span class="thinking-indicator">${message.content || '思考中'}<span class="thinking-indicator-dots">...</span></span>`;
        messageItem.classList.add(message.isThinking ? 'thinking' : 'streaming');
    } else {
        // 切回仍在后台运行且已经产生内容的会话时，恢复可中止的流式状态。
        if (isActiveStreamRequest) {
            messageItem.classList.add('streaming');
        }
        let textToRender = "";
        if (typeof message.content === 'string') {
            textToRender = message.content;
        } else if (message.content && typeof message.content.text === 'string') {
            // This case handles objects like { text: "..." }, common for group messages before history saving
            textToRender = message.content.text;
        } else if (message.content === null || message.content === undefined) {
            textToRender = ""; // Handle null or undefined content gracefully
            console.warn('[MessageRenderer] message.content is null or undefined for message ID:', message.id);
        } else {
            // Fallback for other unexpected object structures, log and use a placeholder
            console.warn('[MessageRenderer] Unexpected message.content type. Message ID:', message.id, 'Content:', JSON.stringify(message.content));
            textToRender = "[消息内容格式异常]";
        }

        if (message.role === 'user') {
            textToRender = prepareUserMessageText(textToRender);
        } else if (message.role === 'assistant' && !hostedSegments) {
            textToRender = processAssistantScopedHtmlContent(textToRender, scopeId, messageItem);
        }

        // --- 按“对话轮次”计算深度 ---
        // 历史批量渲染时优先使用预计算 depthMap，避免每条消息重复扫描完整 history。
        // 如果是实时新消息，它此时可能还不在 history 数组里，则保留原有临时追加兜底逻辑。
        const precomputedDepth = renderContext.depthMap?.get?.(message.id);
        const depth = precomputedDepth !== undefined
            ? precomputedDepth
            : calculateDepthByTurns(
                message.id,
                currentChatHistory.some(m => m.id === message.id)
                    ? [...currentChatHistory]
                    : [...currentChatHistory, message]
            );
        // --- 深度计算结束 ---

        // --- 应用前端正则规则 ---
        // 核心修复：将正则规则应用移出 preprocessFullContent，以避免在流式传输的块上执行
        // 这样可以确保正则表达式在完整的消息内容上运行
        const agentConfigForRegex = currentSelectedItem?.config || currentSelectedItem;
        const applyDisplayRules = source => Array.isArray(agentConfigForRegex?.stripRegexes)
            ? applyFrontendRegexRules(source, agentConfigForRegex.stripRegexes, message.role, depth) : source;
        if (!hostedSegments) textToRender = applyDisplayRules(textToRender);
        // --- 正则规则应用结束 ---

        const templateOptions = { message, settings: globalSettings, messageRole: message.role, depth };
        const useHistoryTemplate = isInitialLoad && !appendToDom && !renderContext.forceSyncTemplate;
        const prepareHostedSource = source => applyDisplayRules(
            processAssistantScopedHtmlContent(source, scopeId, messageItem, { observeProjectForge: false }));
        let rawHtml = hostedSegments
            ? useHistoryTemplate
                ? await renderHostedHistoryTemplate(hostedSegments, prepareHostedSource, messageItem.ownerDocument,
                    templateOptions, renderRoot, renderSessionId, message)
                : renderHostedAssistantSegments(hostedSegments, source => renderMarkdownToHtml(prepareHostedSource(source), templateOptions), messageItem.ownerDocument)
            : useHistoryTemplate
                ? await renderHistoryTemplate(textToRender, templateOptions, renderRoot, renderSessionId, message)
                : renderMarkdownToHtml(textToRender, templateOptions);
        if (rawHtml === null || rendererDisposed || !isRenderSessionActive(renderSessionId)) {
            releaseUnMountedHtml(rawHtml);
            cleanupMessageDomResources(messageItem);
            renderContext.batchOwned?.delete(messageItem);
            if (!rendererDisposed && isRenderSessionActive(renderSessionId) && !renderContext.forceSyncTemplate) {
                const latest = mainRendererReferences.currentChatHistoryRef.get().find(item => item.id === message.id);
                if (latest) return renderMessage(latest, isInitialLoad, appendToDom, renderSessionId,
                    { ...renderContext, forceSyncTemplate: true });
            }
            return null;
        }

        // 修复：清理 Markdown 解析器可能生成的损坏的 SVG viewBox 属性
        // 错误 "Unexpected end of attribute" 表明 viewBox 的值不完整, 例如 "0 "
        rawHtml = rawHtml.replace(/viewBox="0 "/g, 'viewBox="0 0 24 24"');

        // Synchronously set the base HTML content
        setContentAndProcessImages(contentDiv, rawHtml, message.id);
        contentDiv._vcpRenderRevision = 1;
        bindLazyTools(contentDiv);
        // 工具卡片的折叠/分组/整轮折叠必须在首帧之前定好。历史加载会先显示基础 DOM
        // 再做后处理；若等到后处理才套用，用户会先看到未折叠的原始卡片再收起。
        toolPresentation?.apply(contentDiv);

        // [Pretext集成] 延后填充文本高度缓存，避免阻塞首屏与批量历史渲染。
        // 必须传入当前消息自己的内容节点；传聊天根会令 querySelector 始终命中
        // 第一条 .md-content，导致所有消息争用同一个 idle handle。
        if (hostedSegments || !templateOptions.workerCompiled) scheduleMessagePretextEstimate(message.id, textToRender, contentDiv);
        if (templateOptions.estimatedHeight > 0) contentDiv.dataset.vcpEstimatedHeight = String(templateOptions.estimatedHeight);

        const initialRevision = contentDiv._vcpRenderRevision;
        // Define the post-processing logic as a function.
        // This allows us to control WHEN it gets executed.
        let heavyProcessing = null;
        const runPostRenderProcessingOnce = async (postOptions = {}) => {
            if (!isRenderSessionActive(renderSessionId) || !messageItem.isConnected || !contentDiv.isConnected
                || contentDiv._vcpRenderRevision !== initialRevision
                || isActiveStreamRequest || streamManager.isMessageActive?.(message.id)) {
                return;
            }

            return renderPostProcessedHtml(contentDiv, null, {
                messageId: message.id,
                message,
                settings: globalSettings,
                renderSessionId,
                runHeavy: postOptions.runHeavy !== false,
                includeAttachments: contentDiv.dataset.vcpAttachmentsProcessed !== 'true',
                allowAutoMermaidRepair: renderContext.allowAutoMermaidRepair === true && message.role === 'assistant'
            });
        };

        const runPostRenderProcessing = (postOptions = {}) => {
            if (postOptions.runHeavy === false) return runPostRenderProcessingOnce(postOptions);
            // Visibility activation may race the initial batch while math yields.
            // One content revision must never have two formula writers.
            if (heavyProcessing) return heavyProcessing;
            heavyProcessing = runPostRenderProcessingOnce(postOptions).finally(() => { heavyProcessing = null; });
            return heavyProcessing;
        };

        messageItem._vcp_activateHeavy = async () => {
            if (heavyProcessing) await heavyProcessing;
            if (messageItem.dataset.vcpHeavyActivated === 'true') return;
            return runPostRenderProcessing({ runHeavy: true });
        };

        // If we are appending directly to the DOM, schedule the processing immediately.
        if (appendToDom) {
            // We still use requestAnimationFrame to ensure the element is painted before we process it.
            void renderTaskOwner.animationFrame(renderRoot, () => {
                if (!isRenderSessionActive(renderSessionId) || !messageItem.isConnected) return;
                return runPostRenderProcessing();
            }).catch(error => console.warn('[MessageRenderer] deferred post-processing failed:', error));
        } else {
            // If not, attach the processing function to the element itself.
            // The caller (e.g., a batch renderer) will be responsible for executing it
            // AFTER the element has been attached to the DOM.
            messageItem._vcp_process = (postOptions = {}) => {
                if (!isRenderSessionActive(renderSessionId) || !messageItem.isConnected) return;
                return runPostRenderProcessing(postOptions);
            };
            messageItem._vcp_renderSessionId = renderSessionId;
        }
    }

    // 然后应用颜色（现在 messageItem.isConnected 是 true）
    if ((message.role === 'user' || message.role === 'assistant') && avatarImg && senderNameDiv) {
        const applyColorToElements = (colorStr) => {
            if (colorStr) {
                console.debug(`[DEBUG] Applying color ${colorStr} to message item ${messageItem.dataset.messageId}`);
                messageItem.style.setProperty('--dynamic-avatar-color', colorStr);

                // 后备方案：直接应用到avatarImg
                if (avatarImg) {
                    avatarImg.style.borderColor = colorStr;
                    avatarImg.style.borderWidth = '2px';
                    avatarImg.style.borderStyle = 'solid';
                }

                // 如果需要，也应用到名称
                if (shouldApplyColorToName && senderNameDiv) {
                    senderNameDiv.style.color = colorStr;
                }
            } else {
                console.debug(`[DEBUG] No color to apply, using default`);
                messageItem.style.removeProperty('--dynamic-avatar-color');
            }
        };

        // 如果启用了主题颜色模式，不应用任何自定义颜色，让CSS主题接管
        if (useThemeColors) {
            console.debug(`[DEBUG] Using theme colors for message ${messageItem.dataset.messageId}`);
            messageItem.style.removeProperty('--dynamic-avatar-color');
            if (avatarImg) {
                avatarImg.style.removeProperty('border-color');
            }
            if (senderNameDiv) {
                senderNameDiv.style.removeProperty('color');
            }
        } else if (customBorderColor && avatarImg) {
            // 优先应用自定义颜色（如果启用且未启用主题颜色）
            console.debug(`[DEBUG] Applying custom border color ${customBorderColor} to avatar`);
            avatarImg.style.borderColor = customBorderColor;
            avatarImg.style.borderWidth = '2px';
            avatarImg.style.borderStyle = 'solid';
            if (customNameColor && senderNameDiv) {
                senderNameDiv.style.color = customNameColor;
            }
        } else if (avatarColorToUse) {
            // 没有自定义颜色或禁用时，使用计算的颜色
            applyColorToElements(avatarColorToUse);
            if (customNameColor && senderNameDiv) {
                senderNameDiv.style.color = customNameColor;
            }
        } else if (customNameColor && senderNameDiv) {
            senderNameDiv.style.color = customNameColor;
        } else if (avatarUrlToUse && !avatarUrlToUse.includes('default_')) { // No persisted color, try to extract
            // 🟢 Non-blocking color calculation
            // Immediately apply a default border, which will be overridden if color extraction succeeds.
            if (avatarImg) {
                avatarImg.style.borderColor = 'var(--border-color)';
            }

            getDominantAvatarColorCached(avatarUrlToUse).then(dominantColor => {
                if (dominantColor && messageItem.isConnected) {
                    // 只有在没有自定义边框颜色时才应用提取的颜色到边框
                    if (!customBorderColor) {
                        applyColorToElements(dominantColor);
                    } else if (shouldApplyColorToName && senderNameDiv) {
                        // 如果有自定义边框颜色但需要应用颜色到名称，单独处理
                        senderNameDiv.style.color = dominantColor;
                    }

                    // Persist the extracted color
                    let typeToSave, idToSaveFor;
                    if (message.role === 'user') {
                        typeToSave = 'user'; idToSaveFor = 'user_global';
                    } else if (message.agentId) {
                        typeToSave = 'agent'; idToSaveFor = message.agentId;
                    } else if (currentSelectedItem && currentSelectedItem.type === 'agent') {
                        typeToSave = 'agent'; idToSaveFor = currentSelectedItem.id;
                    }

                    const persistKey = `${typeToSave}:${idToSaveFor}:${avatarUrlToUse}:${dominantColor}`;
                    if (typeToSave && idToSaveFor && !persistedAvatarColorKeys.has(persistKey)) {
                        persistedAvatarColorKeys.add(persistKey);
                        electronAPI.saveAvatarColor({ type: typeToSave, id: idToSaveFor, color: dominantColor })
                            .then(result => {
                                if (result.success) {
                                    if (typeToSave === 'user') {
                                        const latestSettings = mainRendererReferences.globalSettingsRef.get();
                                        if (latestSettings.userAvatarUrl !== avatarUrlToUse) return;
                                        mainRendererReferences.globalSettingsRef.set({ ...latestSettings, userAvatarCalculatedColor: dominantColor });
                                    } else if (typeToSave === 'agent') {
                                        const liveSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
                                        if (liveSelectedItem?.id !== idToSaveFor || liveSelectedItem.type !== 'agent') return;
                                        const nextSelectedItem = liveSelectedItem.config
                                            ? { ...liveSelectedItem, config: { ...liveSelectedItem.config, avatarCalculatedColor: dominantColor } }
                                            : { ...liveSelectedItem, avatarCalculatedColor: dominantColor };
                                        mainRendererReferences.currentSelectedItemRef.set(nextSelectedItem);
                                    }
                                } else {
                                    persistedAvatarColorKeys.delete(persistKey);
                                }
                            }).catch(error => {
                                persistedAvatarColorKeys.delete(persistKey);
                                console.warn('[Color] Failed to persist avatar color:', error);
                            });
                    }
                }
            }).catch(err => {
                console.warn(`[Color] Failed to extract dominant color for ${avatarUrlToUse}:`, err);
                // The default border is already applied, so no further action is needed on error.
            });
        } else if (!customBorderColor) { // Default avatar or no URL, reset to theme defaults (only if no custom color)
            // Remove the custom property. The CSS will automatically use its fallback values.
            messageItem.style.removeProperty('--dynamic-avatar-color');
        }

        // 应用自定义名称文字颜色
        if (customNameColor && senderNameDiv) {
            console.debug(`[DEBUG] Applying custom name color ${customNameColor} to sender name`);
            senderNameDiv.style.color = customNameColor;
        }

        // 应用会话样式CSS到聊天消息
        if (message.role === 'assistant') {
            let chatCss = '';

            if (message.isGroupMessage && message.agentId) {
                // 群组消息中的Agent
                const agentConfig = currentSelectedItem?.config?.agents?.find(a => a.id === message.agentId);
                chatCss = agentConfig?.chatCss || '';
            } else if (currentSelectedItem) {
                // 非群组消息
                const agentConfig = currentSelectedItem.config || currentSelectedItem;
                chatCss = agentConfig?.chatCss || '';
            }

            // 通过动态注入<style>标签应用会话CSS
            if (chatCss && chatCss.trim()) {
                console.debug(`[DEBUG] Applying chat CSS to message ${message.id}:`, chatCss);

                // 为此消息创建唯一的scope ID
                const chatScopeId = `vcp-${surfaceId}-chat-${message.id}-${messageItem.id}`;
                messageItem.setAttribute('data-chat-scope', chatScopeId);

                // 检查是否已存在相同的style标签
                const ownerDocument = mainRendererReferences?.document || messageItem.ownerDocument;
                let existingStyle = [...ownedStyleElements].find((element) => element.getAttribute('data-chat-scope-id') === chatScopeId);
                if (existingStyle) {
                    existingStyle.remove();
                    ownedStyleElements.delete(existingStyle);
                }

                // 创建scoped CSS（为当前消息添加作用域）
                const scopedChatCss = `[data-chat-scope="${chatScopeId}"] ${chatCss}`;

                // 注入到<head>
                const styleElement = ownerDocument.createElement('style');
                styleElement.type = 'text/css';
                styleElement.setAttribute('data-chat-scope-id', chatScopeId);
                styleElement.setAttribute('data-vcp-surface-id', surfaceId);
                styleElement.textContent = scopedChatCss;
                ownerDocument.head.appendChild(styleElement);
                ownedStyleElements.add(styleElement);
            }
        }
    }


    // Attachments and content processing are now deferred within a requestAnimationFrame
    // to prevent race conditions during history loading. See the block above.

    // History mutation belongs to the caller's mutation authority. This renderer
    // only projects the message and updates the in-memory view when requested.
    if (isInitialLoad && message.isThinking && !isActiveStreamRequest) {
        // 仅清理没有对应活动请求的陈旧思考占位。
        // 活动异步请求可能在用户切换 Agent/话题后重新加载，不能在这里误删。
        const currentChatHistoryArray = [...mainRendererReferences.currentChatHistoryRef.get()];
        const thinkingMsgIndex = currentChatHistoryArray.findIndex(m => m.id === message.id && m.isThinking);
        if (thinkingMsgIndex > -1) {
            currentChatHistoryArray.splice(thinkingMsgIndex, 1);
            mainRendererReferences.currentChatHistoryRef.set(currentChatHistoryArray);
        }
        messageItem.remove();
        return null;
    }

    // Highlighting is now part of processRenderedContent

    if (appendToDom) {
        // 主动发送用户消息代表一次明确的“回到底部继续对话”意图。
        // 强制请求仍受滚动代际保护：若用户在下一帧执行前立即上滚，
        // uiHelper 会取消该请求，不会把用户重新拉回底部。
        const shouldReengageBottomFollow = message.role === 'user' && !isInitialLoad;
        mainRendererReferences.uiHelper.scrollToBottom({
            force: shouldReengageBottomFollow
        });
    }
    return messageItem;
}

function startStreamingMessage(message, messageItem = null) {
    const item = messageItem || queryMessageItemById(mainRendererReferences.chatMessagesDiv, message?.id);
    if (item) offscreenWindow?.unobserve(item);
    return streamManager.startStreamingMessage(message, messageItem);
}

function discardStreamingMessage(messageId) {
    return streamManager.discardStreamingMessage(messageId);
}


function appendStreamChunk(messageId, chunkData, context) {
    streamManager.appendStreamChunk(messageId, chunkData, context);
}

function projectStreamTerminal(messageId, finishReason, context, finalPayload = null) {
    return streamManager.projectStreamTerminal(messageId, finishReason, context, finalPayload);
}

/**
 * Renders a full, non-streamed message, replacing a 'thinking' placeholder.
 * @param {string} messageId - The ID of the message to update.
 * @param {string} fullContent - The full HTML or text content of the message.
 * @param {string} agentName - The name of the agent sending the message.
 * @param {string} agentId - The ID of the agent sending the message.
 */
async function renderFullMessage(messageId, fullContent, agentName, agentId, options = {}) {
    console.debug(`[MessageRenderer renderFullMessage] Rendering full message for ID: ${messageId}`);
    const { chatMessagesDiv: defaultChatMessagesDiv, electronAPI, uiHelper, markedInstance } = mainRendererReferences;
    const chatMessagesDiv = options.root || defaultChatMessagesDiv;
    const coldItem = queryMessageItemById(chatMessagesDiv, messageId);
    if (coldItem) offscreenWindow?.unobserve(coldItem);
    const currentChatHistoryArray = mainRendererReferences.currentChatHistoryRef.get();
    const currentSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const currentTopicIdVal = mainRendererReferences.currentTopicIdRef.get();

    // --- Update History First ---
    const messageIndex = currentChatHistoryArray.findIndex(msg => msg.id === messageId);
    if (messageIndex > -1) {
        const message = currentChatHistoryArray[messageIndex];
        message.content = fullContent;
        message.isThinking = false;
        message.finishReason = 'completed_non_streamed';
        message.name = agentName || message.name;
        message.agentId = agentId || message.agentId;
        mainRendererReferences.currentChatHistoryRef.set([...currentChatHistoryArray]);
        // 历史由聊天核心保存（回复的终稿随视图到达），这里只更新画面：窗口不再整份回写群聊历史。
    } else {
        console.warn(`[renderFullMessage] Message ID ${messageId} not found in history. UI will be updated, but history may be inconsistent.`);
        // Even if not in history, we might still want to render it if the DOM element exists (e.g., from a 'thinking' state)
    }

    const messageItem = queryMessageItemById(chatMessagesDiv, messageId);
    if (!messageItem) {
        console.debug(`[renderFullMessage] No DOM element for ${messageId}. History updated, UI skipped.`);
        return; // No UI to update, but history is now consistent.
    }
    const projectedMessage = currentChatHistoryArray.find(msg => msg.id === messageId);
    if (projectedMessage) messageItem._vcpMessageModel = projectedMessage;

    messageItem.classList.remove('thinking', 'streaming');
    mainRendererReferences.messageCommands.updateSendButtonState?.();

    const contentDiv = messageItem.querySelector('.md-content');
    if (!contentDiv) {
        console.error(`[renderFullMessage] Could not find .md-content div for message ID ${messageId}.`);
        return;
    }

    // Update timestamp display if it was missing
    const nameTimeBlock = messageItem.querySelector('.name-time-block');
    if (nameTimeBlock && !nameTimeBlock.querySelector('.message-timestamp')) {
        const timestampDiv = messageItem.ownerDocument.createElement('div');
        timestampDiv.classList.add('message-timestamp');
        const messageFromHistory = currentChatHistoryArray.find(m => m.id === messageId);
        timestampDiv.textContent = formatMessageTimestamp(messageFromHistory?.timestamp || Date.now());
        nameTimeBlock.appendChild(timestampDiv);
    }

    // --- Update DOM ---
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    // --- 应用前端正则规则 (修复流式处理问题) ---
    const agentConfigForRegex = currentSelectedItem?.config || currentSelectedItem;
    const messageFromHistoryForRegex = currentChatHistoryArray.find(msg => msg.id === messageId);
    const messageRoleForRender = messageFromHistoryForRegex?.role || 'assistant';
    let depth = 0;
    if (messageFromHistoryForRegex) {
        depth = calculateDepthByTurns(messageId, currentChatHistoryArray);
        if (agentConfigForRegex?.stripRegexes && Array.isArray(agentConfigForRegex.stripRegexes)) {
            fullContent = applyFrontendRegexRules(fullContent, agentConfigForRegex.stripRegexes, messageRoleForRender, depth);
        }
    }
    // --- 正则规则应用结束 ---
    if (messageRoleForRender === 'assistant') {
        let scopedMessageId = messageItem.id;
        if (!scopedMessageId) {
            scopedMessageId = generateUniqueId();
            messageItem.id = scopedMessageId;
        }
        fullContent = processAssistantScopedHtmlContent(fullContent, scopedMessageId, messageItem);
    }

    const rawHtml = renderMarkdownToHtml(fullContent, {
        settings: globalSettings,
        messageRole: messageRoleForRender,
        depth
    });

    await renderPostProcessedHtml(contentDiv, rawHtml, {
        messageId,
        message: messageFromHistoryForRegex ? { ...messageFromHistoryForRegex, content: fullContent } : null,
        settings: globalSettings,
        renderSessionId: getActiveRenderSessionId(chatMessagesDiv),
        runHeavy: true,
        includeAttachments: !!messageFromHistoryForRegex,
        allowAutoMermaidRepair: options.allowAutoMermaidRepair === true && messageRoleForRender === 'assistant'
    });

    mainRendererReferences.uiHelper.scrollToBottom();
}

function scheduleMessagePretextEstimate(messageId, text, contentDiv) {
    if (!mainRendererReferences.pretextBridge || !mainRendererReferences.pretextBridge.isReady() || !messageId || !text) return;
    if (isContextCheckpoint(mainRendererReferences.currentChatHistoryRef.get().find(message => message.id === messageId))) return;

    /*
     * Pretext 只能估算纯文本换行，无法复现 ToolUse 折叠态、角色分隔器、
     * 图片、表格和任意 HTML 的真实 DOM 高度。把这类结果写进墓碑缓存，
     * 会在 content-visibility 切换时以错误高度替换真实消息，反而造成跳动。
     * 结构化消息由 visibilityOptimizer 的实测高度路径负责。
     */
    const containsStructuredLayout =
        /<<<\[(?:TOOL_REQUEST|ROLE_DIVIDE_|END_ROLE_DIVIDE_|DESKTOP_PUSH)|\[\[VCP调用结果信息汇总:|<\s*(?:img|table|audio|video|canvas|svg|iframe|style|script)\b|```|!\[[^\]]*\]\(/i.test(text);
    if (containsStructuredLayout) return;

    const run = () => {
        try {
            const messageItem = contentDiv?.closest?.('.message-item');
            const widthSource = contentDiv || messageItem?.parentElement;
            const containerWidth = widthSource?.clientWidth || 800;
            mainRendererReferences.pretextBridge.estimateHeight(messageId, text, 'body', containerWidth);
        } catch (e) {
            // Pretext 失败不影响正常渲染
        }
    };

    const ownerWindow = contentDiv?.ownerDocument?.defaultView;
    enqueuePretextEstimate(ownerWindow, contentDiv || messageId, run);
}

/*
 * 每条消息各占一个 requestIdleCallback 时，40 条历史就是 40 个排在前面的回调，
 * 历史分批插入的 idle 回调只能等它们逐个跑完（每个还要读一次 clientWidth 触发布局），
 * 大话题打开因此慢约 0.4s。这里每个窗口只挂一个 idle 回调，按 deadline 分片消费队列，
 * 没做完就重新排队，让已经排着的分批插入先执行。同一节点重复渲染时覆盖旧任务。
 */
const pretextEstimateQueues = new WeakMap();

function getPretextQueueOwner(ownerWindow) {
    return typeof ownerWindow?.requestIdleCallback === 'function' ? ownerWindow : globalThis;
}

function enqueuePretextEstimate(ownerWindow, key, run) {
    const queueOwner = getPretextQueueOwner(ownerWindow);
    let state = pretextEstimateQueues.get(queueOwner);
    if (!state) {
        state = { jobs: new Map(), scheduled: false };
        pretextEstimateQueues.set(queueOwner, state);
    }
    state.jobs.delete(key);
    state.jobs.set(key, run);
    if (state.scheduled) return;

    const schedule = () => {
        state.scheduled = true;
        if (queueOwner !== globalThis) queueOwner.requestIdleCallback(drain, { timeout: 300 });
        else setTimeout(drain, 0);
    };
    const drain = (deadline) => {
        state.scheduled = false;
        for (const [jobKey, job] of state.jobs) {
            state.jobs.delete(jobKey);
            job();
            if (!deadline || deadline.didTimeout || deadline.timeRemaining() <= 1) break;
        }
        if (state.jobs.size > 0) schedule();
    };
    schedule();
}

function cancelPretextEstimate(contentDiv) {
    const queueOwner = getPretextQueueOwner(contentDiv?.ownerDocument?.defaultView);
    pretextEstimateQueues.get(queueOwner)?.jobs.delete(contentDiv);
}

async function renderFullMessageProjection(messageId, fullContent, agentName, agentId, root = mainRendererReferences.chatMessagesDiv, options = {}) {
    return renderFullMessage(messageId, fullContent, agentName, agentId, { ...options, persistHistory: false, root });
}

function updateMessageContent(messageId, newContent) {
    const coldItem = queryMessageItemById(mainRendererReferences.chatMessagesDiv, messageId);
    if (coldItem) offscreenWindow?.unobserve(coldItem);
    const { chatMessagesDiv, markedInstance, globalSettingsRef } = mainRendererReferences;
    const messageItem = queryMessageItemById(chatMessagesDiv, messageId);
    if (!messageItem) return;

    const contentDiv = messageItem.querySelector('.md-content');
    if (!contentDiv) return;

    const globalSettings = globalSettingsRef.get();
    let textToRender = (typeof newContent === 'string') ? newContent : (newContent?.text || "[内容格式异常]");

    // --- 深度计算 (用于历史消息渲染) ---
    const currentChatHistoryForUpdate = mainRendererReferences.currentChatHistoryRef.get();
    const messageInHistory = currentChatHistoryForUpdate.find(m => m.id === messageId);

    if (messageInHistory && messageInHistory.role === 'user') {
        textToRender = prepareUserMessageText(textToRender);
    }

    // --- 按“对话轮次”计算深度 ---
    const depthForUpdate = calculateDepthByTurns(messageId, currentChatHistoryForUpdate);
    // --- 深度计算结束 ---
    // --- 应用前端正则规则 (修复流式处理问题) ---
    const currentSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const agentConfigForRegex = currentSelectedItem?.config || currentSelectedItem;
    const role = messageInHistory?.role || 'assistant';
    const segments = role === 'assistant' && reconcileEditedAssistantSegments(messageInHistory?.assistantSegments, newContent);
    if (Array.isArray(segments)) {
        const root = messageItem.closest('[data-vcp-projectforge-root]') || mainRendererReferences.chatMessagesDiv;
        projectForgeTopicSurface.observe(root, { id: messageId, role, content: newContent, assistantSegments: segments });
    }
    const renderText = source => {
        if (Array.isArray(agentConfigForRegex?.stripRegexes) && messageInHistory) {
            source = applyFrontendRegexRules(source, agentConfigForRegex.stripRegexes, role, depthForUpdate);
        }
        if (role === 'assistant') {
            if (!messageItem.id) messageItem.id = generateUniqueId();
            source = processAssistantScopedHtmlContent(source, messageItem.id, messageItem, { observeProjectForge: !Array.isArray(segments) });
        }
        return renderMarkdownToHtml(source, { message: messageInHistory, settings: globalSettings, messageRole: role, depth: depthForUpdate });
    };
    const rawHtml = Array.isArray(segments)
        ? renderHostedAssistantSegments(segments, renderText, contentDiv.ownerDocument)
        : renderText(textToRender);

    // --- Post-Render Processing (aligned with renderMessage logic) ---

    void renderPostProcessedHtml(contentDiv, rawHtml, {
        messageId,
        message: messageInHistory ? { ...messageInHistory, content: newContent } : null,
        settings: globalSettings,
        renderSessionId: getActiveRenderSessionId(contentDiv.closest('[data-vcp-projectforge-root]')),
        runHeavy: true,
        includeAttachments: !!messageInHistory
    }).catch(error => {
        console.error(`[MessageRenderer] Failed to post-process updated message ${messageId}:`, error);
    });
}

function prepareUserMessageText(text) {
    let processedText = text;

    // 🔴 关键安全修复：用户输入属于不可信内容，必须先行进行 HTML 转义以防 XSS
    // 🟢 改进：允许用户发送 <img> 标签（表情包），但需排除包含事件处理器的恶意标签
    const userImgBlocks = [];
    processedText = processedText.replace(/<img\s+[^>]*src=["']([^"']+)["'][^>]*>/gi, (match) => {
        if (/on\w+\s*=/i.test(match) || /src\s*=\s*["']\s*javascript:/i.test(match)) {
            return match;
        }
        const placeholder = `__VCP_USER_IMG_${userImgBlocks.length}__`;
        userImgBlocks.push(match);
        return placeholder;
    });

    processedText = escapeHtml(processedText);

    userImgBlocks.forEach((img, i) => {
        processedText = processedText.replace(`__VCP_USER_IMG_${i}__`, img);
    });

    processedText = transformUserButtonClick(processedText);
    processedText = transformVCPChatCanvas(processedText);

    return processedText;
}

// Expose methods to renderer.js
/**
 * Renders a complete chat history with progressive loading for better UX.
 * First shows the latest 5 messages, then loads older messages in batches of 10.
 * @param {Array<Message>} history The chat history to render.
 * @param {Object} options Rendering options
 * @param {number} options.initialBatch - Number of latest messages to show first (default: 5)
 * @param {number} options.batchSize - Size of subsequent batches (default: 10)
 * @param {number} options.batchDelay - Delay between batches in ms (default: 100)
 * @param {boolean} options.replaceExisting - 旧内容（markHistoryStale）留到首批挂载的同一帧再撤
 * @param {[string, string]|null} options.anchorRange - 续读：首批只画这两条消息之间（从前一条的上一条起），更新的随后接在下面
 * @param {Function|null} options.resumeReading - 首批挂上后定位到续读位置，返回 false 时照常落底
 * @param {Function|null} options.onFirstMount - 首批挂上的同一帧调用
 */
async function renderHistory(history, options = {}) {
    const renderRoot = options.root || mainRendererReferences.chatMessagesDiv;
    cachedShellWidth = renderRoot?.clientWidth || cachedShellWidth;
    renderRoot.setAttribute('data-vcp-projectforge-root', '');
    projectForgeTopicSurface.replaceHistory(renderRoot, history || []);
    // 让新会话之前先看旧内容是否在等替换：作废旧会话会清掉这个标记。
    const replaceExisting = options.replaceExisting === true && isHistoryStale(renderRoot);
    const renderSessionId = invalidateRenderSession(renderRoot);
    const sessionRemovedIds = new Set();
    if (renderRoot) sessionRemovedIdsByRoot.set(renderRoot, sessionRemovedIds);
    mainRendererReferences.uiHelper.resetChatScrollFollow?.();
    // One presentation boundary per history load, not one animation per card.
    // Reveal the mounted base before time-sliced math; keep layout available
    // for the existing scroll scheduler throughout preparation.
    renderRoot.dataset.vcpHistoryPresentation = replaceExisting ? 'stale' : 'preparing';
    const revealFirstBatch = async () => {
        await renderTaskOwner.animationFrame(renderRoot, () => {
            if (!isRenderSessionActive(renderSessionId)) return;
            renderRoot.dataset.vcpHistoryPresentation = 'ready';
        });
    };

    try {
        const {
            batchSize = 10,
            batchDelay = 100
        } = options;
        // 续读：首批从锚点的上一条画到多记的那半屏，newerCount 条更新的消息随后接在下面。
        const indexOf = id => (id ? (history || []).findIndex(message => message?.id === id) : -1);
        const anchorIndex = indexOf(options.anchorRange?.[0]);
        const lastIndex = Math.max(anchorIndex, indexOf(options.anchorRange?.[1]));
        const anchorBatch = anchorIndex < 0 ? 0 : history.length - Math.max(0, anchorIndex - 1);
        const initialBatch = anchorBatch || (options.initialBatch ?? 5);
        const newerCount = anchorBatch ? history.length - 1 - lastIndex : 0;
        const lockHistoryPhase = !anchorBatch
            && renderRoot === mainRendererReferences.chatMessagesDiv
            && history?.length > initialBatch;

        // 核心修复：在开始批量渲染前，只等待一次依赖项。
        await emoticonUrlFixer.initialize(mainRendererReferences.electronAPI);
        if (!isRenderSessionActive(renderSessionId)) return;

        if (!history || history.length === 0) {
            return Promise.resolve();
        }

        const expectedShellWidth = resolveExpectedOverflowShellWidth(renderRoot, history.length);
        const renderContext = {
            depthMap: buildTurnDepthMap(history),
            root: options.root || null,
            deferHeavy: true,
            expectedShellWidth,
            // 只在第一次挂载时撤旧内容；后面补更早消息的批次沿用同一个上下文。
            beforeFirstMount: replaceExisting ? () => { if (isHistoryStale(renderRoot)) replaceStaleHistory(renderRoot); } : null,
            onFirstBatchMounted: async () => {
                if (!isRenderSessionActive(renderSessionId)) return;
                if (lockHistoryPhase) {
                    const anchor = renderRoot.querySelector(':scope > .message-item');
                    if (anchor) {
                        const spacer = renderRoot.ownerDocument.createElement('div');
                        spacer.className = 'vcp-subpixel-spacer';
                        spacer.setAttribute('aria-hidden', 'true');
                        spacer.style.cssText = 'height:0;flex:none;pointer-events:none;overflow-anchor:none';
                        renderRoot.prepend(spacer);
                        renderRoot._vcpHistoryPhase = { anchor, spacer, active: true };
                    }
                }
                options.onFirstMount?.();
                // Commit the starting viewport before any first-batch hot-zone decision.
                if (!options.resumeReading?.()) {
                    mainRendererReferences.uiHelper.scrollToBottom({ immediate: true });
                }
                if (!replaceExisting) await revealFirstBatch();
                // 首批已在画面上：告诉调用方可以往后面接内容了（进行中的回复）。
                options.onFirstBatchMounted?.();
                // A second frame gives the revealed base content a paint
                // opportunity before formula compilation starts in microtasks.
                await renderTaskOwner.animationFrame(renderRoot, () => {});
            },
        };

        // 如果消息数量很少，直接使用原来的方式渲染
        if (history.length <= initialBatch && !newerCount) {
            return await renderHistoryLegacy(history, renderSessionId, renderContext);
        }

        // 若已知尾部少于 initialBatch 条消息的累计实测高度已超 3200px，则 initialBatch 内
        // 更靠上的已淘汰大消息不必先全量挂载再立即回收，直接归入 olderMessages 走冷壳直出。
        let effectiveInitialCount = Math.min(initialBatch, history.length);
        if (!anchorBatch && offscreenWindow && expectedShellWidth > 0 && effectiveInitialCount > 2) {
            const liveWidth = renderRoot?.clientWidth || cachedShellWidth || 0;
            let tailHeight = 0;
            let keepCount = 0;
            for (let i = history.length - 1; i >= history.length - effectiveInitialCount; i--) {
                const msg = history[i];
                const known = msg?.id ? knownMessageHeights.get(msg.id) : null;
                const widthMatches = Boolean(known && matchesShellWidth(known.width, expectedShellWidth, liveWidth));
                if (keepCount >= 2
                    && tailHeight > 3200
                    && widthMatches
                    && known.evictable === true
                    && known.shellHeight > 0
                    && known.contentHeight > 0
                    && typeof known.previewText === 'string'
                    && !msg.isThinking
                    && !streamManager.isMessageActive?.(msg.id)
                    && known.signature === computeMessageSourceSignature(msg)) {
                    break;
                }
                keepCount++;
                tailHeight += widthMatches ? known.shellHeight : 180;
            }
            if (keepCount >= 2 && keepCount < effectiveInitialCount) {
                effectiveInitialCount = keepCount;
            }
        }

        console.debug(`[MessageRenderer] 开始分批渲染 ${history.length} 条消息，首批 ${effectiveInitialCount} 条，后续每批 ${batchSize} 条`);

        // 分离最新的消息和历史消息
        const latestMessages = history.slice(-effectiveInitialCount);
        const olderMessages = history.slice(0, -effectiveInitialCount);

        // 第一阶段：立即渲染最新的消息
        const hitsBeforeInitial = renderHtmlCacheStats.hits;
        const missesBeforeInitial = renderHtmlCacheStats.misses;
        const skipsBeforeInitial = renderHtmlCacheStats.skips;
        const firstMessages = latestMessages.slice(0, latestMessages.length - newerCount);
        const newerMessages = latestMessages.slice(firstMessages.length);
        const firstMounted = await renderMessageBatch(firstMessages, true, renderSessionId, {
            ...renderContext, anchored: anchorBatch > 0,
        });
        if (!isRenderSessionActive(renderSessionId)) return;
        // 接在首批最后一条后面；这期间新发的消息已经在末尾，不会被插到前面。
        let tail = firstMounted?.at?.(-1) || null;
        for (let i = 0; i < newerMessages.length; i += 5) {
            const mounted = await renderMessageBatch(newerMessages.slice(i, i + 5), false, renderSessionId, {
                ...renderContext, beforeFirstMount: null, onFirstBatchMounted: null, insertAfter: tail,
            });
            if (!isRenderSessionActive(renderSessionId)) return;
            tail = mounted?.at?.(-1) || tail;
        }
        const initialCacheSignal = {
            hits: renderHtmlCacheStats.hits - hitsBeforeInitial,
            misses: renderHtmlCacheStats.misses - missesBeforeInitial,
            skips: renderHtmlCacheStats.skips - skipsBeforeInitial,
        };
        console.debug(`[MessageRenderer] 首批 ${latestMessages.length} 条最新消息已渲染`);

        // 第二阶段：分批渲染历史消息（从旧到新）
        if (olderMessages.length > 0) {
            const deferEvictionForWarm = (initialCacheSignal.hits > 0
                && initialCacheSignal.misses === 0
                && initialCacheSignal.skips === 0)
                || olderMessages.some(msg => msg?.id && knownMessageHeights.get(msg.id)?.evictable === true);
            if (deferEvictionForWarm) offscreenWindow?.setEvictionDeferred?.(true);
            try {
                await renderOlderMessagesInBatches(olderMessages, batchSize, batchDelay, renderSessionId, {
                    ...renderContext,
                    latestMessages,
                    initialCacheSignal,
                });
            } finally {
                if (deferEvictionForWarm) offscreenWindow?.setEvictionDeferred?.(false);
            }
        }

        if (!isRenderSessionActive(renderSessionId)) return;

        // 最终滚动到底部
        mainRendererReferences.uiHelper.scrollToBottom({ immediate: !!renderRoot._vcpHistoryPhase?.active });
        console.debug(`[MessageRenderer] 所有 ${history.length} 条消息渲染完成`);
    } finally {
        if (renderRoot && sessionRemovedIdsByRoot.get(renderRoot) === sessionRemovedIds) {
            sessionRemovedIdsByRoot.delete(renderRoot);
        }
        // Retain the final spacer height until navigation, but stop adjusting it.
        if (isRenderSessionActive(renderSessionId) && renderRoot._vcpHistoryPhase) {
            renderRoot._vcpHistoryPhase.active = false;
        }
        // Empty/error paths fail open; a stale load cannot reveal a newer load.
        if (isRenderSessionActive(renderSessionId)
            && renderRoot.dataset.vcpHistoryPresentation === 'preparing') {
            delete renderRoot.dataset.vcpHistoryPresentation;
        }
        if (isRenderSessionActive(renderSessionId)) {
            const Ev = renderRoot?.ownerDocument?.defaultView?.CustomEvent;
            if (typeof Ev === 'function') {
                renderRoot.dispatchEvent(new Ev('vcp:history-render-settled'));
            }
        }
    }
}

/**
 * 渲染一批消息
 * @param {Array<Message>} messages 要渲染的消息数组
 * @param {boolean} scrollToBottom 是否滚动到底部
 */
function shouldRunHeavyForMessage(messageItem, renderContext = {}) {
    if (renderContext.forceHeavy === true) return true;
    if (renderContext.deferHeavy === true) {
        return visibilityOptimizer.isMessageInHotZone?.(messageItem) === true;
    }
    return true;
}

function processDeferredMessageElement(el, renderSessionId, renderContext = {}) {
    if (!isRenderSessionActive(renderSessionId) || !el.isConnected) {
        if (typeof el._vcp_process === 'function') {
            delete el._vcp_process;
        }
        delete el._vcp_mountCold;
        delete el._vcp_renderSessionId;
        return;
    }

    if (typeof el._vcp_mountCold === 'function') {
        const mountedCold = el._vcp_mountCold();
        delete el._vcp_mountCold;
        delete el._vcp_renderSessionId;
        if (mountedCold) return;
    }

    observeRenderedMessage(el);

    if (typeof el._vcp_process === 'function') {
        const runHeavy = shouldRunHeavyForMessage(el, renderContext);
        const processing = el._vcp_process({ runHeavy });
        delete el._vcp_process;
        delete el._vcp_renderSessionId;
        return processing;
    }
    delete el._vcp_renderSessionId;
}

async function renderMessageBatch(messages, scrollToBottom = false, renderSessionId = null, renderContext = {}) {
    renderSessionId ||= getActiveRenderSessionId(renderContext.root || mainRendererReferences.chatMessagesDiv);
    if (!isRenderSessionActive(renderSessionId)) return;

    const renderRoot = renderContext.root || mainRendererReferences.chatMessagesDiv;
    const batchHistoryAtBuild = floorProjectionEnabled
        ? mainRendererReferences.currentChatHistoryRef.get()
        : null;
    const batchOwned = new Set();
    const context = { ...renderContext, batchOwned };
    const build = async msg => {
        if (msg?.id !== undefined && msg?.id !== null && sessionRemovedIdsByRoot.get(renderRoot)?.has(String(msg.id))) {
            return null;
        }
        try { return await renderMessage(msg, true, false, renderSessionId, context); }
        catch (error) { console.error(`Failed to render message ${msg.id}:`, error); return null; }
    };
    try {
        const snapshots = [];
        if (context.prependHistory && context.warmBatch !== true) {
            for (const msg of messages) {
                if (!isRenderSessionActive(renderSessionId)) return;
                snapshots.push(await build(msg));
            }
        } else snapshots.push(...await Promise.all(messages.map(build)));
        if (!isRenderSessionActive(renderSessionId)) return;

        const schedule = (context.prependHistory && context.warmBatch !== true)
            ? renderTaskOwner.idle
            : renderTaskOwner.animationFrame;
        return await schedule(renderRoot, async () => {
            if (!isRenderSessionActive(renderSessionId)) return;
            const fragment = renderRoot.ownerDocument.createDocumentFragment();
            const mounted = [];
            const seen = new Set();
            // Resolve each slot at commit. Until now a borrowed node remained
            // connected and a cancelled batch could not steal a stream's DOM.
            const removedIds = sessionRemovedIdsByRoot.get(renderRoot);
            for (const snapshot of snapshots) {
                if (!snapshot) continue;
                const id = snapshot.dataset.messageId;
                if (seen.has(id) || removedIds?.has(String(id))) continue;
                const live = queryMessageItemById(renderRoot, id);
                const el = live || (batchOwned.has(snapshot) ? snapshot : null);
                if (!el) continue;
                seen.add(id);
                mounted.push(el);
                fragment.appendChild(el);
            }
            context.beforeFirstMount?.();
            let before = context.prependHistory ? renderRoot.firstChild : null;
            while (before === renderRoot._vcpHistoryPhase?.spacer
                || before?.classList?.contains('topic-timestamp-bubble')) before = before.nextSibling;
            if (context.insertAfter?.parentNode === renderRoot) before = context.insertAfter.nextSibling;
            renderRoot.insertBefore(fragment, before);
            // 续读首批只有一屏多，按占位高度算会不够滚到原位置。
            if (context.anchored) layoutAtRealHeight(renderRoot);
            if (floorProjectionEnabled) {
                const historyAtCommit = mainRendererReferences.currentChatHistoryRef.get();
                if (historyAtCommit !== batchHistoryAtBuild) {
                    projectFloorNumbers(renderRoot, historyAtCommit);
                }
            }
            if (context.prependHistory && renderRoot._vcpHistoryPhase?.active) {
                mainRendererReferences.uiHelper.scrollToBottom({ immediate: true });
            }
            for (const el of mounted) batchOwned.delete(el);
            mainRendererReferences.messageCommands.syncNextUiEmptyStateWithMessages?.();
            if (!context.prependHistory) await context.onFirstBatchMounted?.();
            if (!isRenderSessionActive(renderSessionId)) return;
            await Promise.all(mounted.map(el => processDeferredMessageElement(el, renderSessionId, context)));
            if (scrollToBottom && isRenderSessionActive(renderSessionId)) mainRendererReferences.uiHelper.scrollToBottom();
            return mounted;
        }, { timeout: 1000 });
    } finally {
        // Includes worker failures, losing snapshots and revoked frame/idle tasks.
        for (const el of batchOwned) cleanupMessageDomResources(el);
        batchOwned.clear();
    }
}

/**
 * 分批渲染历史消息
 * @param {Array<Message>} olderMessages 历史消息数组
 * @param {number} batchSize 每批大小
 * @param {number} batchDelay 批次间延迟
 */
/**
 * 智能批量渲染：使用 requestIdleCallback 在浏览器空闲时渲染
 */
async function renderOlderMessagesInBatches(olderMessages, batchSize, batchDelay, renderSessionId = null, renderContext = {}) {
    renderSessionId ||= getActiveRenderSessionId(renderContext.root || mainRendererReferences.chatMessagesDiv);
    const initialSignal = renderContext.initialCacheSignal;
    let warmMode = Boolean(
        initialSignal && initialSignal.hits > 0 && initialSignal.misses === 0 && initialSignal.skips === 0
    );
    const safeBatchSize = Math.max(1, Number(batchSize) || 10);
    const baseWarmBatchSize = batchDelay > 0 ? Math.max(safeBatchSize * 6, 72) : safeBatchSize;
    const preEvictMap = new Map();
    const batchRenderRoot = renderContext.root || mainRendererReferences.chatMessagesDiv;
    refreshCachedScrollbarMetrics(batchRenderRoot);
    const totalHistoryCount = (Array.isArray(renderContext.latestMessages) ? renderContext.latestMessages.length : 0) + olderMessages.length;
    const expectedWidth = renderContext.expectedShellWidth || resolveExpectedOverflowShellWidth(batchRenderRoot, totalHistoryCount);
    const liveWidth = batchRenderRoot?.clientWidth || cachedShellWidth || 0;
    if (offscreenWindow && (expectedWidth > 0 || liveWidth > 0)) {
        let distanceBelow = 0;
        const latestList = Array.isArray(renderContext.latestMessages) ? renderContext.latestMessages : [];
        for (const latestMsg of latestList) {
            const knownLatest = latestMsg?.id ? knownMessageHeights.get(latestMsg.id) : null;
            distanceBelow += (knownLatest && matchesShellWidth(knownLatest.width, expectedWidth, liveWidth))
                ? knownLatest.shellHeight
                : 180;
        }
        for (let i = olderMessages.length - 1; i >= 0; i--) {
            const msg = olderMessages[i];
            const known = msg?.id ? knownMessageHeights.get(msg.id) : null;
            const widthMatches = Boolean(known && matchesShellWidth(known.width, expectedWidth, liveWidth));
            if (distanceBelow > 3200
                && widthMatches
                && known.evictable === true
                && known.shellHeight > 0
                && known.contentHeight > 0
                && typeof known.previewText === 'string'
                && !msg.isThinking
                && !streamManager.isMessageActive?.(msg.id)
                && known.signature === computeMessageSourceSignature(msg)) {
                preEvictMap.set(msg.id, known);
            }
            distanceBelow += widthMatches ? known.shellHeight : 180;
        }
    }
    const warmBatchSize = (batchDelay > 0 && preEvictMap.size > 0 && preEvictMap.size >= olderMessages.length * 0.5)
        ? Math.max(baseWarmBatchSize, 160)
        : baseWarmBatchSize;
    let cursor = olderMessages.length;

    while (cursor > 0) {
        if (!isRenderSessionActive(renderSessionId)) return;

        const step = warmMode ? warmBatchSize : safeBatchSize;
        const startIndex = Math.max(0, cursor - step);
        const batch = olderMessages.slice(startIndex, cursor);
        cursor = startIndex;

        const hitsBefore = renderHtmlCacheStats.hits;
        const missesBefore = renderHtmlCacheStats.misses;
        const skipsBefore = renderHtmlCacheStats.skips;
        let preEvictedInBatch = 0;
        if (preEvictMap.size > 0) {
            for (const msg of batch) {
                if (preEvictMap.has(msg?.id)) preEvictedInBatch++;
            }
        }

        const renderRoot = renderContext.root || mainRendererReferences.chatMessagesDiv;
        await renderMessageBatch(batch, false, renderSessionId, {
            ...renderContext,
            preEvictMap,
            prependHistory: true,
            deferHeavy: true,
            warmBatch: warmMode,
        });

        if (!isRenderSessionActive(renderSessionId)) return;

        const batchHits = renderHtmlCacheStats.hits - hitsBefore;
        const batchMisses = renderHtmlCacheStats.misses - missesBefore;
        const batchSkips = renderHtmlCacheStats.skips - skipsBefore;
        const batchFullyCached = (batchHits + preEvictedInBatch) > 0 && batchMisses === 0 && batchSkips === 0;

        if (batchMisses > 0 || batchSkips > 0) {
            warmMode = false;
        } else if (batchFullyCached) {
            warmMode = true;
        }

        // 冷渲染维持温和退避；已命中模板缓存的批次元数据就绪，仅靠动画帧让出绘制窗口即可，不再空等 80ms。
        if (cursor > 0 && batchDelay > 0 && !batchFullyCached) {
            const actualDelay = batch.length < safeBatchSize / 2 ? batchDelay / 2 : batchDelay;
            const ownerWindow = renderRoot.ownerDocument?.defaultView;
            if (typeof ownerWindow?.setTimeout !== 'function') return;
            await new Promise(resolve => ownerWindow.setTimeout(resolve, actualDelay));
        }
    }
}

/**
 * 原始的历史渲染方法（用于少量消息的情况）
 * @param {Array<Message>} history 聊天历史
 */
async function renderHistoryLegacy(history, renderSessionId = null, renderContext = {}) {
    return renderMessageBatch(history, true, renderSessionId, renderContext);
}

function refreshLayoutDependentState() {
    knownMessageHeights.clear();
    cachedShellWidth = 0;
    cachedOverflowShellWidth = 0;
    cachedScrollbarWidth = 0;
    cachedVerticalChrome = null;
    offscreenWindow?.invalidateLayout();
    const chatMessagesDiv = mainRendererReferences.chatMessagesDiv;
    if (!chatMessagesDiv) return;

    chatMessagesDiv.querySelectorAll('.message-item').forEach((messageItem) => {
        delete messageItem.dataset.vcpMeasuredHeight;
        messageItem.style.containIntrinsicSize = 'auto 100px';
    });

    void renderTaskOwner.animationFrame(chatMessagesDiv, () => {
        if (!chatMessagesDiv.isConnected) return;
        visibilityOptimizer.recheckVisibility();
    }).catch(error => console.warn('[MessageRenderer] layout refresh failed:', error));
}

const messageRenderer = {
    initializeMessageRenderer,
    setCurrentSelectedItem, // Keep for renderer.js to call
    setCurrentTopicId,      // Keep for renderer.js to call
    setCurrentItemAvatar,   // Renamed for clarity
    setUserAvatar,
    setCurrentItemAvatarColor, // Renamed
    setUserAvatarColor,
    renderMessage,
    renderHistory, // Expose the new progressive batch rendering function
    renderHistoryLegacy, // Expose the legacy rendering for compatibility
    renderMessageBatch, // Expose batch rendering utility
    startStreamingMessage,
    discardStreamingMessage,
    appendStreamChunk,
    projectStreamTerminal,
    renderFullMessage,
    renderFullMessageProjection,
    clearChat,
    markHistoryStale,
    isHistoryStale,
    removeMessageById,
    updateMessageContent, // Expose the new function
    inspectMessageContextVisibility,
    setMessageContextItemsVisibility,
    refreshLayoutDependentState,
    extractSpeakableTextFromContentElement,
    clearRenderHtmlCache,
    disposeRendererListeners,
    disposeRendererResources,
    disposeRootResources,
    createDomRenderer: (root = mainRendererReferences.chatMessagesDiv) => createChatDomRenderer({ root, renderer: messageRenderer }),
    restoreOffscreenMessages: () => offscreenWindow?.restoreAll(),
    // UTTU: 导出图片前恢复并锁住这几条消息的完整 DOM（离屏回收会清空正文），再补跑延后的重渲染（公式、图表）。
    holdMessagesForCapture: async (items) => {
        const release = offscreenWindow ? await offscreenWindow.hold(items) : () => {};
        try {
            await Promise.all(items.map(item => item?._vcp_activateHeavy?.()));
        } catch (error) {
            release();
            throw error;
        }
        return release;
    },
    getOffscreenStats: () => offscreenWindow?.getStats() || null,
    getRenderWorkerStats: () => renderWorkerClient?.getStats() || null,
    getLazyToolStats: () => ({ entries: lazyToolContents.size }),
    getMathRenderStats: () => contentProcessor.getMathRenderStats?.() || null,
    getRenderHtmlCacheStats: () => ({
        entries: renderHtmlCache.size,
        bytes: renderHtmlCacheBytes,
        ...renderHtmlCacheStats
    }),
    updateMessageUI: async (messageId, updatedMessage, root = mainRendererReferences.chatMessagesDiv) => {
        const existingMessageDom = queryMessageItemById(root, messageId);
        if (!existingMessageDom) return;
        const newMessageDom = await renderMessage(
            updatedMessage,
            true,
            false,
            null,
            { root, replaceExisting: true }
        );
        if (newMessageDom) {
            cleanupMessageDomResources(existingMessageDom, messageId);
            existingMessageDom.replaceWith(newMessageDom);
            if (floorProjectionEnabled) {
                applyMessageFloor(
                    newMessageDom,
                    messageId,
                    computeFloorMap(mainRendererReferences.currentChatHistoryRef.get())
                );
            }
            // 重新观察
            observeRenderedMessage(newMessageDom);
            // 运行后续处理 logic
            if (typeof newMessageDom._vcp_process === 'function') {
                newMessageDom._vcp_process();
                delete newMessageDom._vcp_process;
            }
        }
    },
    isMessageInitialized: (messageId, root = mainRendererReferences.chatMessagesDiv) => {
        // Check if message exists in DOM or is being tracked by streamManager
        const messageInDom = queryMessageItemById(root, messageId);
        if (messageInDom) return true;

        // Also check if streamManager is tracking this message
        if (streamManager && typeof streamManager.isMessageInitialized === 'function') {
            return streamManager.isMessageInitialized(messageId);
        }

        return false;
    },
    summarizeTopicFromMessages: async (history, agentName) => { // Example: Keep this if it's generic enough
        // This function was passed in, so it's likely defined in renderer.js or another module.
        // If it's meant to be internal to messageRenderer, its logic would go here.
        // For now, assume it's an external utility.
        if (mainRendererReferences.summarizeTopicFromMessages) {
            return mainRendererReferences.summarizeTopicFromMessages(history, agentName);
        }
        return null;
    },
    setContextMenuDependencies: (deps) => {
        if (contextMenu && typeof contextMenu.setContextMenuDependencies === 'function') {
            contextMenu.setContextMenuDependencies(deps);
        } else {
            console.error("contextMenu or setContextMenuDependencies not available.");
        }
    }
};

return Object.freeze(messageRenderer);
}
