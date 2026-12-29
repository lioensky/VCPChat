import { tokenizeVcpDocument } from './vcpDocumentScanner.js';
import { findInterruptNotice } from './contentPipeline.js';
import { collectToolBatchRanges } from './toolBatchRegions.js';
import { transformToolBatchText } from './toolBatchDomains.js';

export function createMessageScopedStyles({ surfaceId, contentProcessor, projectForgeTopicSurface, escapeCssAttributeValue, getReferences }) {
    const ownedStyleElements = new Set();

    const scopedCssCache = new Map();

    function scopeCssCached(source, scopeId) {
        let cache = scopedCssCache.get(scopeId);
        if (!cache) scopedCssCache.set(scopeId, cache = new Map());
        if (cache.has(source)) return cache.get(source);
        const css = contentProcessor.scopeCss(source, scopeId);
        if (cache.size >= 64) cache.delete(cache.keys().next().value);
        cache.set(source, css);
        return css;
    }

    const STYLE_REGEX = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;

    const ASSISTANT_HTML_SCOPE_TRIGGER_REGEX = /<\s*(?:style|html|head|body|main|section|article|header|footer|nav|aside|div|span|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|p|h[1-6]|form|button|input|textarea|select|option|label|svg|canvas|iframe|object|embed|video|audio|img|a)\b|style\s*=/i;

    const HTML_STYLE_TAG_REGEX = /<style\b/i;

    function containsAssistantHtmlNeedingScope(text) {
        return typeof text === 'string' && ASSISTANT_HTML_SCOPE_TRIGGER_REGEX.test(text);
    }

    function containsStyleTag(text) {
        return typeof text === 'string' && HTML_STYLE_TAG_REGEX.test(text);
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
                const ownerDocument = getReferences()?.document || getReferences()?.chatMessagesDiv?.ownerDocument;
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
            const template = (contentDiv || getReferences().chatMessagesDiv).ownerDocument.createElement('template');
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

    function processAssistantScopedHtmlContent(content, scopeId, messageItem = null, options = {}) {
        // This path also receives authoritative visible stream source before CSS extraction.
        if (options.observeProjectForge !== false && options.injectStyles !== false && messageItem) {
            const root = messageItem.closest('[data-vcp-projectforge-root]') || getReferences()?.chatMessagesDiv;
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

    function commitMessageStyles(chunks, scopeId, messageItem) {
        if (!scopeId) return;
        const css = chunks.filter(Boolean).join('\n');
        if (css) processAndInjectScopedCss('', scopeId, { scopedCssOverride: css, messageItem });
        else {
            removeOwnedMessageScopeStyle(scopeId);
            if (messageItem) delete messageItem.dataset.vcpScopedStyleState;
        }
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

    function applyChatStyles(item, message, selected) {
        if (message.role !== 'assistant' || !item.id) return;
        const config = message.isGroupMessage && message.agentId
            ? selected?.config?.agents?.find(agent => agent.id === message.agentId)
            : selected?.config || selected;
        if (typeof config?.chatCss !== 'string' || !config.chatCss.trim()) return;
        const scoped = scopeCssCached(config.chatCss, item.id);
        if (!scoped) return;
        const key = ['vcp', surfaceId, 'chat', message.id, item.id].join('-');
        item.dataset.chatScope = key;
        const style = item.ownerDocument.createElement('style');
        style.dataset.chatScopeId = key;
        style.dataset.vcpSurfaceId = surfaceId;
        style.textContent = scoped;
        item.ownerDocument.head.appendChild(style);
        ownedStyleElements.add(style);
    }

    function disposeScopedStyles() {
        for (const style of ownedStyleElements) style.remove();
        ownedStyleElements.clear();
        scopedCssCache.clear();
    }

    return { processAssistantScopedHtmlContent, commitMessageStyles, detachStrayStyles, cleanupScopedStylesForMessage, applyChatStyles, disposeScopedStyles };
}
