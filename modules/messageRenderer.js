import { createMessageTextPolicy } from './renderer/messageTextPolicy.js';
import { createHistoryRenderScheduler } from './renderer/historyRenderScheduler.js';
import { createStreamTailRenderer } from './renderer/streamTailRenderer.js';
import { createPretextEstimateQueue } from './renderer/pretextEstimateQueue.js';
import { createRenderTemplateCache } from './renderer/renderTemplateCache.js';
import { createMessageLayoutCache } from './renderer/messageLayoutCache.js';
import { createLazyToolRegistry } from './renderer/lazyToolRegistry.js';
import { createMessageScopedStyles } from './renderer/messageScopedStyles.js';
import { createMessageAvatarPresenter } from './renderer/messageAvatarPresenter.js';
import { createMessageContextVisibility } from './renderer/messageContextVisibility.js';
import { registerMessageAttachmentDropZone } from './renderer/messageAttachmentDropZone.js';
import { renderAttachments as mountAttachments, cleanupAttachmentResources, findAttachmentsContainer } from './renderer/messageAttachmentRenderer.js';
import { enhanceAudioPlayers } from './renderer/audioPlayer.js';
import { createPeleDiagramRenderer } from './renderer/peleDiagramRenderer.js';
import { cleanupMermaidViewers } from './renderer/peleDiagramViewer.js';
import { renderHostedAssistantSegments, prepareHostedAssistantSegments } from './renderer/hostedToolCallRendering.js';
import { reconcileEditedAssistantSegments } from './chat/hostedToolHistory.js';
import { createMessageAnimationIslands } from './renderer/messageAnimationIslands.js';
import { createOffscreenDomWindow } from './renderer/offscreenDomWindow.js';
import { createRenderWorkerClient } from './renderer/renderWorkerClient.js';
import { createRenderTemplateCompiler } from './renderer/renderTemplateCompiler.js';
import { composeToolBatchHtml } from './renderer/toolBatchDomains.js';
import { isContextCheckpoint } from './chat/contextCompactionState.js';
import { createProjectForgeTopicSurface } from './renderer/projectForgeTopicSurface.js';
import { applyMessageFloor, computeFloorMap, projectFloorNumbers } from './renderer/floorProjection.js';
import { createMessageSummaryViewer } from './renderer/messageSummaryViewer.js';
import { avatarColorCache } from './renderer/colorUtils.js';
import { createImageHandler } from './renderer/imageHandler.js';
import { cleanupChatMedia } from './renderer/mediaLifecycle.js';
import { createVisibilityOptimizer } from './renderer/visibilityOptimizer.js';

import { createMessageSkeleton, formatMessageTimestamp } from './renderer/domBuilder.js';
import { createEmoticonUrlFixer } from './renderer/emoticonUrlFixer.js';
import { applyMarkdownPolicy, hasOnlyMarkdownPolicyTokenizer, markdownWorkerOptions } from './renderer/markdownPolicy.js';
import { createContentRuntime } from './chat/contentRuntime.js';
import { createChartEmbedHost } from './renderer/chartEmbedHost.js';
import { createChatDomRenderer } from './chat/chatDomRenderer.js';
import { createRenderDependencies } from './renderer/renderDependencies.js';
import { createRenderSessionAuthority } from './renderer/renderSessionAuthority.js';
import { createSurfaceTaskOwner } from './renderer/surfaceTaskOwner.js';
import {
    findToolRequestEnd,
} from './renderer/toolRequestScanner.js';
import { createToolPresentation } from './renderer/toolPresentation.js';

import { createContentProcessor } from './renderer/contentProcessor.js';
import { installSvgBlockActions } from './renderer/svgBlocks.js';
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
const avatarPresenter = createMessageAvatarPresenter();

const { processAnimationsInContent, cleanupAnimationsInContent, prepareAnimationIslands, mountStableAnimationIslands, replaceWithRetainedIslands, disposeAnimations } = createMessageAnimationIslands({
    surfaceId, visibilityOptimizer, isDisposed: () => rendererDisposed,
});
const { renderMermaidDiagrams, cancelDiagramRepairs } = createPeleDiagramRenderer({
    getReferences: () => mainRendererReferences,
    isDisposed: () => rendererDisposed,
    streamManager,
    isRenderSessionActive,
    hashSource: source => hashStringFNV1a(source),
});

const projectForgeTopicSurface = createProjectForgeTopicSurface();
const { processAssistantScopedHtmlContent, commitMessageStyles, detachStrayStyles, cleanupScopedStylesForMessage, applyChatStyles, disposeScopedStyles } = createMessageScopedStyles({
    surfaceId, contentProcessor, projectForgeTopicSurface, escapeCssAttributeValue,
    getReferences: () => mainRendererReferences,
});

const getSettings = () => mainRendererReferences.globalSettingsRef.get();
const hashStringFNV1a = source => templateCompiler.hashStringFNV1a(source);
const renderMarkdownToHtmlUncached = (...args) => templateCompiler.renderMarkdownToHtmlUncached(...args);
const { buildTurnDepthMap, calculateDepthByTurns, prepareFinalTextForRender, fixEmoticonUrlsInMarkdown, extractSpeakableTextFromContentElement, replaceToolResultRanges } = createMessageTextPolicy({
    getReferences: () => mainRendererReferences, escapeHtml, emoticonUrlFixer,
});
const { renderHtmlCacheStats, shouldBypassRenderHtmlCache, buildRenderSourceFingerprint, buildRenderHtmlCacheKey, getRenderHtmlCache, setRenderHtmlCache, clearTemplates, getRenderHtmlCacheStats } = createRenderTemplateCache(options, getSettings);
const layout = createMessageLayoutCache({ getReferences: () => mainRendererReferences, visibilityOptimizer, buildRenderSourceFingerprint });
const { refreshCachedScrollbarMetrics, computeMessageSourceSignature, recordKnownMessageHeight, applyKnownMessageHeight, refreshKnownMessageSignature, clearLayoutCache } = layout;
const { toolResultFullContentMap, lazyToolContents, registerLazyTool, buildRenderTemplate, hydrateRenderTemplate, bindLazyTools, releaseLazyTools, releaseUnMountedHtml, cleanupToolResultFullContentForRoot } = createLazyToolRegistry({
    surfaceId, contentProcessor, imageHandler, setContentAndProcessImages, getSettings,
    hashStringFNV1a, renderMarkdownToHtmlUncached,
    renderToolResultBlock: (...args) => templateCompiler.renderToolResultBlock(...args),
});

/**
 * A helper function to escape HTML special characters.
 * @param {string} text The text to escape.
 * @returns {string} The escaped text.
 */
function escapeHtml(text) {
    return contentProcessor.escapeHtml(text);
}

const TOOL_RESULT_DANGEROUS_HTML_REGEX = /<\s*\/?\s*(?:style|script|iframe|object|embed|link|meta|base|form|input|button|textarea|select|option|svg|math|canvas|video|audio|source|track|frame|frameset|html|head|body)\b/i;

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

function setContentAndProcessImages(contentDiv, rawHtml, messageId) {
    imageHandler.setContentAndProcessImages(contentDiv, detachStrayStyles(rawHtml, contentDiv), messageId);
}

/**
 * A helper function to preprocess the full message content string before parsing.
 * @param {string} text The raw text content.
 * @returns {string} The processed text.
 */
const preprocessFullContent = (...args) => templateCompiler.preprocessFullContent(...args);

function clearRenderHtmlCache() {
    clearTemplates();
    clearLayoutCache();
}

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

const parseStreamTailMarkdown = createStreamTailRenderer({
    getReferences: () => mainRendererReferences,
    getCompiler: () => templateCompiler,
    escapeHtml, replaceToolResultRanges, renderMarkdownToHtmlUncached,
});
const { scheduleMessagePretextEstimate, cancelPretextEstimate } = createPretextEstimateQueue(() => mainRendererReferences);

function prepareHostedMessage(segments, item, depth) {
    return prepareHostedAssistantSegments(segments, (source, cssChunks) => {
        const { text } = prepareFinalTextForRender(item.dataset.messageId, source, 'assistant', null, depth);
        return processAssistantScopedHtmlContent(text, item.id, null, { injectStyles: false, cssChunks });
    }, chunks => commitMessageStyles(chunks, item.id, item));
}

const { handleToolResultDeleteClick, inspectMessageContextVisibility, setMessageContextItemsVisibility } = createMessageContextVisibility({
    getReferences: () => mainRendererReferences, isDisposed: () => rendererDisposed,
    streamManager, hashStringFNV1a, lazyToolContents, refreshSignature: refreshKnownMessageSignature,
    updateMessageUI: (...args) => messageRenderer.updateMessageUI(...args), updateMessageContent,
});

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
    const valid = () => isValid() && content._vcpRenderRevision === revision && isRenderSessionActive(session);
    const settings = mainRendererReferences.globalSettingsRef.get();
    const depth = calculateDepthByTurns(model.id, mainRendererReferences.currentChatHistoryRef.get());
    const renderOptions = { message: model, settings, messageRole: model.role, depth };
    let html;
    if (model.role === 'assistant' && Array.isArray(model.assistantSegments)) {
        const prepared = prepareHostedMessage(model.assistantSegments, item, depth);
        html = await renderHostedHistoryTemplate(prepared, item.ownerDocument, renderOptions, root, session, model, valid);
    } else {
        let { text } = prepareFinalTextForRender(model.id, model.content, model.role, null, depth);
        if (model.role === 'assistant') text = processAssistantScopedHtmlContent(text, item.id, item);
        html = await renderHistoryTemplate(text, renderOptions, root, session, model, valid);
    }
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

function renderHostedHistoryTemplate(prepared, document, renderOptions, root, session, message, isValid) {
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
    cancelDiagramRepairs();
    invalidateRenderSession();
    mainRendererReferences?.chatMessagesDiv?.querySelectorAll?.(':scope > .message-item').forEach(item => {
        cleanupMessageDomResources(item);
    });
    disposeAnimations();
    summaryViewer?.dispose?.();
    summaryViewer = null;
    offscreenWindow?.destroy();
    renderWorkerClient?.dispose();
    disposeRendererListeners();
    projectForgeTopicSurface.dispose();
    clearRenderHtmlCache();
    lazyToolContents.clear();
    toolResultFullContentMap.clear();
    contentProcessor.dispose?.();
    middleClickHandler.dispose?.();
    contextMenu.dispose?.();
    imageHandler.dispose?.();
    visibilityOptimizer.destroyVisibilityOptimizer?.();

    disposeScopedStyles();
    avatarPresenter.dispose();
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

function release(action) {
    try { action(); } catch (error) { console.warn('[MessageRenderer] resource cleanup failed:', error); }
}

// 只清理即将被替换的内容。壳、样式和动画岛由各自的生命周期负责。
function releaseContentResources(content, incomingHtml = '', toolRoot = content) {
    release(() => releaseLazyTools(toolRoot, incomingHtml));
    release(() => cleanupToolResultFullContentForRoot(toolRoot));
    if (!content) return;
    if (content._vcpDeferredHighlightTimer != null) {
        content.ownerDocument.defaultView?.clearTimeout(content._vcpDeferredHighlightTimer);
        delete content._vcpDeferredHighlightTimer;
    }
    release(() => cancelPretextEstimate(content));
    release(() => chartEmbedHost?.beforeReplace(content));
    release(() => cleanupMermaidViewers(content));
    release(() => contentProcessor.cleanupPreviewsInContent(content));
    release(() => cleanupAttachmentResources(content));
    release(() => cleanupChatMedia(content));
}

function cleanupMessageDomResources(messageItem, messageId = null, cleanupOptions = {}) {
    if (!messageItem) return;
    release(() => summaryViewer?.cleanupForMessage?.(messageItem));
    const contentDiv = messageItem.querySelector('.md-content');
    // 用户消息的附件区挂在气泡前面，不在正文节点里，整条消息释放时一并清理。
    const aboveAttachments = contentDiv ? findAttachmentsContainer(contentDiv) : null;
    if (aboveAttachments && aboveAttachments.parentNode !== contentDiv) {
        release(() => cleanupAttachmentResources(aboveAttachments));
        release(() => cleanupChatMedia(aboveAttachments));
    }
    release(() => cleanupAnimationsInContent(contentDiv));
    if (!cleanupOptions.preserveShell) release(() => offscreenWindow?.unobserve(messageItem));
    releaseContentResources(contentDiv, '', messageItem);
    if (contentDiv) release(() => imageHandler.cleanupContent?.(contentDiv));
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
    cancelDiagramRepairs();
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

    if (root) {
        // --- NEW: Cleanup all messages before clearing the container ---
        // Pass 1 (pure read while DOM is untouched): record layout metrics and heights.
        refreshCachedScrollbarMetrics(root);
        const shellWidth = root.clientWidth || layout.cachedShellWidth;
        const containerWidth = root.closest?.('.chat-messages-container')?.clientWidth || shellWidth;
        layout.cachedShellWidth = shellWidth;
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
    cancelDiagramRepairs({ resetAttempts: false });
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
    const shellWidth = root.clientWidth || layout.cachedShellWidth;
    const containerWidth = root.closest?.('.chat-messages-container')?.clientWidth || shellWidth;
    layout.cachedShellWidth = shellWidth;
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
    templateCompiler = createRenderTemplateCompiler({ mainRendererReferences, contentProcessor, fixEmoticonUrlsInMarkdown, registerLazyTool, toolResultFullContentMap });
    contentRuntime = createContentRuntime({ pipeline: { process: text => ({ text: templateCompiler.processStream(text), state: {} }) } });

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
            if (!layout.cachedOverflowShellWidth) refreshCachedScrollbarMetrics(renderRoot);
            recordKnownMessageHeight(item, {
                ...dims,
                shellWidth: layout.cachedOverflowShellWidth || layout.cachedShellWidth || dims?.rootWidth,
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
                    middleClickHandler.startAdvancedMiddleClickTimer(e, messageItem, message, globalSettings);
                }
            }
        }
    });
    // --- End Event Delegation ---

    contentProcessor.initializeContentProcessor(mainRendererReferences);
    installSvgBlockActions(mainRendererReferences.chatMessagesDiv?.ownerDocument || globalThis.document);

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
                const itemId = context?.groupId || context?.hostAgentId || context?.agentId;
                return Boolean(selected?.id && topicId && itemId === selected.id && context?.topicId === topicId);
            }
        },
        chatMessagesDiv: mainRendererReferences.chatMessagesDiv,
        presentStreamTools(content) {
            bindLazyTools(content);
            toolPresentation?.apply(content);
        },
        parseTail: (text, options) => detachStrayStyles(parseStreamTailMarkdown(text, options)),
        parseFull: renderMarkdownToHtml,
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
            releaseContentResources(contentDiv);
            imageHandler.cleanupContent?.(contentDiv);
        },
        observeStreamSource: (content, messageItem, assistantSegments) => {
            const root = messageItem.closest('[data-vcp-projectforge-root]') || mainRendererReferences.chatMessagesDiv;
            projectForgeTopicSurface.observe(root, { id: messageItem.dataset.messageId, role: 'assistant', content, assistantSegments });
        },
        updateStreamScopedCss: commitMessageStyles,
        findToolRequestEnd: (text, startIndex) => findToolRequestEnd(text, startIndex),
        removeSpeakerTags: contentProcessor.removeSpeakerTags,
        ensureNewlineAfterCodeBlock: contentProcessor.ensureNewlineAfterCodeBlock,

        removeIndentationFromCodeBlockMarkers: contentProcessor.removeIndentationFromCodeBlockMarkers,
        deIndentMisinterpretedCodeBlocks: contentProcessor.deIndentMisinterpretedCodeBlocks, // 🟢 传递新函数
        processStartEndMarkers: contentProcessor.processStartEndMarkers, // 🟢 传递安全处理函数
        ensureSeparatorBetweenImgAndCode: contentProcessor.ensureSeparatorBetweenImgAndCode,
        processAnimationsInContent,
        renderPostProcessedHtml: renderPostProcessedHtml,
        emoticonUrlFixer: emoticonUrlFixer, // 🟢 Pass emoticon fixer for live updates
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

    unregisterTransferDropZone = registerMessageAttachmentDropZone({
        mainRendererReferences, streamManager, surfaceId, offscreenWindow, ownRendererListener,
    });
    console.log("[MessageRenderer] Initialized. Current selected item type on init:", mainRendererReferences.currentSelectedItemRef.get()?.type);
}

function setUserAvatar(avatarUrl) { // For the user's global avatar
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    const oldUrl = globalSettings.userAvatarUrl;
    if (oldUrl && oldUrl !== (avatarUrl || 'assets/default_user_avatar.png')) {
        avatarColorCache.delete(oldUrl.split('?')[0]);
    }
    mainRendererReferences.globalSettingsRef.set({ ...globalSettings, userAvatarUrl: avatarUrl || 'assets/default_user_avatar.png' });
}

function setUserAvatarColor(color) { // For the user's global avatar
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    mainRendererReferences.globalSettingsRef.set({ ...globalSettings, userAvatarCalculatedColor: color });
}
function renderAttachments(message, contentDiv) {
    return mountAttachments(message, contentDiv, {
        mainRendererReferences, streamManager, surfaceId, offscreenWindow, imageHandler, recordKnownMessageHeight, computeMessageSourceSignature, applyKnownMessageHeight
    });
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
        replaceWithRetainedIslands(contentDiv, messageItem, rawHtml, processScripts, () => {
            toolPresentation?.capture(contentDiv);
            releaseContentResources(contentDiv, rawHtml);
            setContentAndProcessImages(contentDiv, rawHtml, messageId);
        });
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
        const existingAttachments = findAttachmentsContainer(contentDiv);
        if (existingAttachments) {
            cleanupAttachmentResources(existingAttachments);
            cleanupChatMedia(existingAttachments);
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
    enhanceAudioPlayers(contentDiv, mainRendererReferences.chatMessagesDiv);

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
        processAnimationsInContent(contentDiv);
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
    const { chatMessagesDiv, electronAPI, markedInstance } = mainRendererReferences;
    const renderRoot = renderContext.root || chatMessagesDiv;
    renderRoot.setAttribute('data-vcp-projectforge-root', '');
    projectForgeTopicSurface.observe(renderRoot, message);
    const globalSettings = mainRendererReferences.globalSettingsRef.get();
    const currentSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
    const currentChatHistory = mainRendererReferences.currentChatHistoryRef.get();

    // 同一个 Surface 内，message id 是外层气泡的唯一身份。历史批次、活动流补建
    // 和文件同步可能并发请求渲染；默认复用已挂载节点，禁止生成第二个气泡。
    // 只有显式的离屏 UI 替换流程可以请求创建新节点。
    // 分支话题可能沿用消息编号，旧话题的气泡不属于新历史。
    const existingMessageDom = isHistoryStale(renderRoot) ? null : queryMessageItemById(renderRoot, message.id);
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

    const applyAvatar = avatarPresenter.prepare({
        message, messageItem, avatarImg, senderNameDiv, globalSettings,
        currentSelectedItem, mainRendererReferences, electronAPI,
    });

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

        if (!hostedSegments) {
            textToRender = prepareFinalTextForRender(message.id, textToRender, message.role, currentChatHistory, depth).text;
            if (message.role === 'assistant') textToRender = processAssistantScopedHtmlContent(textToRender, scopeId, messageItem);
        }

        const templateOptions = { message, settings: globalSettings, messageRole: message.role, depth };
        const useHistoryTemplate = isInitialLoad && !appendToDom && !renderContext.forceSyncTemplate;
        const preparedSegments = hostedSegments ? prepareHostedMessage(hostedSegments, messageItem, depth) : null;
        let rawHtml = preparedSegments
            ? useHistoryTemplate
                ? await renderHostedHistoryTemplate(preparedSegments, messageItem.ownerDocument,
                    templateOptions, renderRoot, renderSessionId, message)
                : renderHostedAssistantSegments(preparedSegments, source => renderMarkdownToHtml(source, templateOptions), messageItem.ownerDocument)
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

    applyAvatar();
    applyChatStyles(messageItem, message, currentSelectedItem);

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
        cleanupMessageDomResources(messageItem);
        renderContext.batchOwned?.delete(messageItem);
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
    const { chatMessagesDiv: defaultChatMessagesDiv } = mainRendererReferences;
    const chatMessagesDiv = options.root || defaultChatMessagesDiv;
    const coldItem = queryMessageItemById(chatMessagesDiv, messageId);
    if (coldItem) offscreenWindow?.unobserve(coldItem);
    const currentChatHistoryArray = mainRendererReferences.currentChatHistoryRef.get();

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
    const messageFromHistoryForRegex = projectedMessage;
    const prepared = prepareFinalTextForRender(messageId, fullContent, projectedMessage?.role || 'assistant', currentChatHistoryArray);
    const messageRoleForRender = prepared.role;
    let source = prepared.text;
    if (prepared.role === 'assistant') {
        messageItem.id ||= generateUniqueId();
        source = processAssistantScopedHtmlContent(source, messageItem.id, messageItem);
    }
    const rawHtml = renderMarkdownToHtml(source, {
        message: projectedMessage, settings: globalSettings, messageRole: prepared.role, depth: prepared.depth,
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

async function renderFullMessageProjection(messageId, fullContent, agentName, agentId, root = mainRendererReferences.chatMessagesDiv, options = {}) {
    return renderFullMessage(messageId, fullContent, agentName, agentId, { ...options, root });
}

function updateMessageContent(messageId, newContent) {
    const coldItem = queryMessageItemById(mainRendererReferences.chatMessagesDiv, messageId);
    if (coldItem) offscreenWindow?.unobserve(coldItem);
    const { chatMessagesDiv, globalSettingsRef } = mainRendererReferences;
    const messageItem = queryMessageItemById(chatMessagesDiv, messageId);
    if (!messageItem) return;

    const contentDiv = messageItem.querySelector('.md-content');
    if (!contentDiv) return;

    const globalSettings = globalSettingsRef.get();
    const history = mainRendererReferences.currentChatHistoryRef.get();
    const messageInHistory = history.find(m => m.id === messageId);
    const role = messageInHistory?.role || 'assistant';
    const depth = calculateDepthByTurns(messageId, history);
    const segments = role === 'assistant' && reconcileEditedAssistantSegments(messageInHistory?.assistantSegments, newContent);
    const templateOptions = { message: messageInHistory, settings: globalSettings, messageRole: role, depth };
    if (role === 'assistant') messageItem.id ||= generateUniqueId();
    let rawHtml;
    if (Array.isArray(segments)) {
        const root = messageItem.closest('[data-vcp-projectforge-root]') || chatMessagesDiv;
        projectForgeTopicSurface.observe(root, { id: messageId, role, content: newContent, assistantSegments: segments });
        const prepared = prepareHostedMessage(segments, messageItem, depth);
        rawHtml = renderHostedAssistantSegments(prepared, text => renderMarkdownToHtml(text, templateOptions), contentDiv.ownerDocument);
    } else {
        let { text } = prepareFinalTextForRender(messageId, newContent, role, history, depth);
        if (role === 'assistant') text = processAssistantScopedHtmlContent(text, messageItem.id, messageItem);
        rawHtml = renderMarkdownToHtml(text, templateOptions);
    }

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
    const buildErrors = [];
    const build = async msg => {
        if (msg?.id !== undefined && msg?.id !== null && sessionRemovedIdsByRoot.get(renderRoot)?.has(String(msg.id))) {
            return null;
        }
        try { return await renderMessage(msg, true, false, renderSessionId, context); }
        catch (error) {
            buildErrors.push(error);
            console.error(`Failed to render message ${msg?.id}:`, error);
            return null;
        }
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

        if (buildErrors.length && buildErrors.length === messages.length) throw buildErrors[0];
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
                const live = isHistoryStale(renderRoot) ? null : queryMessageItemById(renderRoot, id);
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

function refreshLayoutDependentState() {
    clearLayoutCache();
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

const renderHistory = createHistoryRenderScheduler({
    getReferences: () => mainRendererReferences, getOffscreenWindow: () => offscreenWindow, streamManager, emoticonUrlFixer, projectForgeTopicSurface,
    renderHtmlCacheStats, buildTurnDepthMap, layout, renderTaskOwner, sessionRemovedIdsByRoot,
    invalidateRenderSession, isRenderSessionActive, getActiveRenderSessionId, isHistoryStale,
    replaceStaleHistory, renderMessageBatch,
});

const messageRenderer = {
    initializeMessageRenderer,
    setUserAvatar,
    setUserAvatarColor,
    renderMessage,
    renderHistory, // Expose the new progressive batch rendering function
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
    getRenderHtmlCacheStats,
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
