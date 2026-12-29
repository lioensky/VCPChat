import { collectToolBatchRanges } from './toolBatchRegions.js';
import { splitToolBatchDomains, composeToolBatchHtml } from './toolBatchDomains.js';
import { parseMarkdownWithInlineTagGuard } from './inlineCodeTagGuard.js';
import { findEarliestUnclosedToolBlock } from './toolRequestScanner.js';
import { collectClosedToolResultRanges } from './toolResultRegions.js';

export function createStreamTailRenderer({ getReferences, getCompiler, escapeHtml, replaceToolResultRanges, renderMarkdownToHtmlUncached }) {
    function preprocessStreamTailContent(text) {
        if (!getCompiler()) {
            console.warn('[MessageRenderer] templateCompiler not initialized for stream tail, falling back to raw text');
            return text;
        }

        return getCompiler().processStream(text);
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
                getReferences().document || getReferences().chatMessagesDiv?.ownerDocument);
        }
        const markedInstance = getReferences().markedInstance;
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

    return parseStreamTailMarkdown;
}
