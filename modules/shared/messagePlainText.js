'use strict';

// modules/shared/messagePlainText.js
// 跨进程零依赖消息纯文本投影与 DOM 复制提取底座（UMD：主进程 CJS、传统 <script> 与 ESM 桥接通用）。
// 严格遵循「比对/消费清洗视图 ⊥ 持久化正文视图」：仅产生内存只读投影，绝不修改历史原对象。

(function installVcpMessagePlainText(root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root && typeof root === 'object') {
        root.vcpMessagePlainText = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createMessagePlainTextApi() {
    // 渲染态 DOM 复制应剥离的协议气泡与交互辅助节点（显式保留 mermaid / chart-embed 可视正文）
    const NON_COPYABLE_DOM_SELECTOR = [
        '[data-vcp-block-type="tool-batch"]',
        '[data-vcp-block-type="tool-process"]',
        '[data-vcp-block-type="tool-use"]',
        '[data-vcp-block-type="jev-tool-use"]',
        '[data-vcp-block-type="tool-result"]',
        '[data-vcp-block-type="tool-call-summary"]',
        '[data-vcp-block-type="thought-chain"]',
        '[data-vcp-block-type="maid-diary"]',
        '[data-vcp-block-type="maid-diary-update"]',
        '[data-vcp-block-type="topic-river"]',
        '[data-vcp-block-type="context-checkpoint"]',
        '[data-vcp-tool-run]',
        '[data-vcp-tool-data]',
        '.vcp-tool-run-line',
        '.vcp-tool-run-calls',
        '.vcp-tool-process',
        '.vcp-tool-use-bubble',
        '.vcp-tool-result-bubble',
        '.vcp-tool-call-summary-bubble',
        '.vcp-flowlock-bubble',
        '.maid-diary-bubble',
        '.maid-diary-update-bubble',
        '.vcp-role-divider',
        '.vcp-thought-chain-bubble',
        '.vcp-desktop-push-placeholder',
        '.vcp-topic-river',
        '.vcp-context-checkpoint',
        '.message-attachments',
        '.message-attachment-remove-btn',
        '.message-attachment-eye-btn',
        '.message-attachment-drag-handle',
        '.message-attachment-hidden-badge',
        'style',
        'script'
    ].join(', ');

    // 已知标准 HTML5 与 SVG 子标签白名单：仅剥离白名单内真实标签，原样保留 Promise<string> / Vec<u8> 等代码泛型尖括号。
    const KNOWN_HTML_SVG_TAGS = new Set([
        'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'section', 'article', 'header', 'footer', 'aside', 'nav', 'main',
        'ul', 'ol', 'li', 'dl', 'dt', 'dd',
        'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
        'form', 'fieldset', 'legend', 'label', 'input', 'button', 'select', 'option', 'textarea',
        'details', 'summary', 'dialog', 'pre', 'code', 'blockquote', 'hr', 'br',
        'a', 'img', 'em', 'strong', 'b', 'i', 'u', 's', 'small', 'sub', 'sup', 'mark',
        'del', 'ins', 'kbd', 'samp', 'var', 'cite', 'q', 'abbr', 'time',
        'figure', 'figcaption', 'picture', 'source', 'audio', 'video', 'track', 'canvas', 'iframe',
        'noscript', 'template', 'wbr', 'bdi', 'bdo', 'ruby', 'rt', 'rp', 'meter', 'progress', 'output',
        // SVG 容器与孤立子标签
        'svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
        'defs', 'lineargradient', 'radialgradient', 'stop', 'marker', 'use', 'clippath', 'mask',
        'pattern', 'text', 'tspan', 'foreignobject', 'title', 'desc', 'symbol',
        'filter', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix', 'femerge', 'femergenode'
    ]);

    const BLOCK_LEVEL_TAGS = new Set([
        'div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'section', 'article', 'header', 'footer', 'aside', 'nav', 'main',
        'ul', 'ol', 'li', 'dl', 'dt', 'dd',
        'table', 'thead', 'tbody', 'tfoot', 'tr',
        'blockquote', 'pre', 'details', 'summary', 'hr', 'br', 'figure', 'figcaption'
    ]);

    const LINE_BREAK_TOKEN = '\uE004VCP_BR\uE005';

    function extractRawMessageText(content) {
        if (typeof content === 'string') return content;
        if (content && typeof content === 'object' && !Array.isArray(content)) {
            return typeof content.text === 'string' ? content.text : '';
        }
        if (Array.isArray(content)) {
            return content
                .filter(part => part && typeof part.text === 'string' && (!part.type || part.type === 'text'))
                .map(part => part.text)
                .join('\n');
        }
        return '';
    }

    function safeSliceCodePoints(text, maxCodePoints, ellipsis = '…') {
        if (typeof text !== 'string' || !text) return '';
        if (!Number.isFinite(maxCodePoints) || maxCodePoints <= 0) return '';
        const points = Array.from(text);
        if (points.length <= maxCodePoints) return text;
        if (!ellipsis) return points.slice(0, maxCodePoints).join('');
        if (maxCodePoints <= 1) return ellipsis;
        return points.slice(0, maxCodePoints - 1).join('') + ellipsis;
    }

    function boundTextWithHeadTail(text, maxChars) {
        if (typeof text !== 'string' || !text) return '';
        if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
        const marker = '\n…\n';
        const budget = Math.max(2, maxChars - marker.length);
        const headBudget = Math.ceil(budget * 0.72);
        const tailBudget = Math.max(1, budget - headBudget);
        let head = text.slice(0, headBudget).replace(/[\uD800-\uDBFF]$/u, '');
        let tail = text.slice(text.length - tailBudget).replace(/^[\uDC00-\uDFFF]/u, '');
        return `${head.trimEnd()}${marker}${tail.trimStart()}`;
    }

    function compileStripRegex(pattern) {
        if (typeof pattern !== 'string' || !pattern) return null;
        const slashMatch = pattern.match(/^\/(.+?)\/([gimsuy]*)$/);
        try {
            if (slashMatch) {
                return new RegExp(slashMatch[1], slashMatch[2]);
            }
            return new RegExp(pattern, 'g');
        } catch {
            return null;
        }
    }

    function applyStripRegexRules(text, rules, options = {}) {
        if (typeof text !== 'string' || !text || !Array.isArray(rules) || rules.length === 0) {
            return typeof text === 'string' ? text : '';
        }
        const scope = options.scope || 'context';
        const role = options.role || 'assistant';
        const depth = Number.isFinite(options.depth) ? options.depth : 0;

        let current = text;
        for (const rule of rules) {
            if (!rule || rule.enabled === false || !rule.findPattern) continue;
            const scopeMatched = (scope === 'context' && rule.applyToContext)
                || (scope === 'frontend' && rule.applyToFrontend)
                || (scope === 'any' && (rule.applyToContext || rule.applyToFrontend));
            if (!scopeMatched) continue;
            if (!Array.isArray(rule.applyToRoles) || !rule.applyToRoles.includes(role)) continue;
            const minOk = rule.minDepth === undefined || rule.minDepth === -1 || depth >= rule.minDepth;
            const maxOk = rule.maxDepth === undefined || rule.maxDepth === -1 || depth <= rule.maxDepth;
            if (!minOk || !maxOk) continue;

            const regex = compileStripRegex(rule.findPattern);
            if (!regex) continue;
            regex.lastIndex = 0;
            try {
                current = current.replace(regex, rule.replaceWith || '');
            } catch {
                // 单条坏规则不影响整体清洗
            }
        }
        return current;
    }

    function normalizeEscapedProtocolMarkers(text) {
        if (!text.includes('&lt;') && !text.includes('&#')) return text;
        return text.replace(
            /(?:&lt;|&#0*60;|&#x0*3c;){3}\[(?:(?:END_)?TOOL_REQUEST|(?:END_)?ROLE_DIVIDE_(?:SYSTEM|ASSISTANT|USER)|VCP_TOOL_BATCH_(?:START|END):[^\]\r\n]+)\](?:&gt;|&#0*62;|&#x0*3e;){3}/gi,
            marker => marker
                .replace(/&lt;|&#0*60;|&#x0*3c;/gi, '<')
                .replace(/&gt;|&#0*62;|&#x0*3e;/gi, '>')
        );
    }

    function stripBalancedToolResults(text) {
        const OPEN = '[[VCP调用结果信息汇总:';
        const CLOSE = 'VCP调用结果结束]]';
        if (!text.includes(OPEN)) return text;

        let out = '';
        let cursor = 0;
        while (cursor < text.length) {
            const start = text.indexOf(OPEN, cursor);
            if (start < 0) {
                out += text.slice(cursor);
                break;
            }
            // 行内反引号紧贴包裹时视为自指字面量：`[[VCP调用结果信息汇总:...`
            if (start > 0 && text[start - 1] === '`') {
                out += text.slice(cursor, start + OPEN.length);
                cursor = start + OPEN.length;
                continue;
            }
            let depth = 1;
            let scan = start + OPEN.length;
            let end = -1;
            while (scan < text.length) {
                const nextClose = text.indexOf(CLOSE, scan);
                if (nextClose < 0) break;
                const nextOpen = text.indexOf(OPEN, scan);
                if (nextOpen >= 0 && nextOpen < nextClose) {
                    depth += 1;
                    scan = nextOpen + OPEN.length;
                } else {
                    scan = nextClose + CLOSE.length;
                    depth -= 1;
                    if (depth === 0) {
                        end = scan;
                        break;
                    }
                }
            }
            out += text.slice(cursor, start) + LINE_BREAK_TOKEN;
            cursor = end < 0 ? text.length : end;
        }
        return out;
    }

    function extractToolNamesFromSummary(summaryBody) {
        if (typeof summaryBody !== 'string' || !summaryBody.trim()) return [];
        const names = [];
        for (const chunk of summaryBody.split(/[；;\r\n]+/)) {
            const trimmed = chunk.trim();
            if (!trimmed) continue;
            const match = trimmed.match(/^([A-Za-z0-9_\-\u4e00-\u9fa5]+)\s*(?:调用|执行)/);
            if (match && !names.includes(match[1])) names.push(match[1]);
        }
        return names;
    }

    function stripHostToolBatches(text, summarize = false) {
        const PREFIX = '<<<[VCP_TOOL_BATCH_START:';
        if (!text.includes(PREFIX)) return text;

        const startRe = /<<<\[VCP_TOOL_BATCH_START:([^\]\r\n]+)\]>>>/g;
        let out = '';
        let cursor = 0;
        let match;
        while ((match = startRe.exec(text))) {
            if (match.index > 0 && text[match.index - 1] === '`') continue;
            out += text.slice(cursor, match.index);
            const bodyStart = match.index + match[0].length;
            const endToken = `<<<[VCP_TOOL_BATCH_END:${match[1]}]>>>`;
            const endIdx = text.indexOf(endToken, bodyStart);
            const end = endIdx < 0 ? text.length : endIdx + endToken.length;

            if (summarize) {
                const body = text.slice(bodyStart, endIdx < 0 ? text.length : endIdx);
                const summaryMatch = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/.exec(body);
                const names = summaryMatch ? extractToolNamesFromSummary(summaryMatch[1]) : [];
                if (names.length > 0) {
                    out += `${LINE_BREAK_TOKEN}工具调用：${names.join('、')}${LINE_BREAK_TOKEN}`;
                } else if (summaryMatch && summaryMatch[1].trim()) {
                    out += `${LINE_BREAK_TOKEN}工具调用${LINE_BREAK_TOKEN}`;
                } else {
                    out += LINE_BREAK_TOKEN;
                }
            } else {
                out += LINE_BREAK_TOKEN;
            }
            cursor = end;
            startRe.lastIndex = end;
        }
        return out + text.slice(cursor);
    }

    function protectCodeDomains(text) {
        if (!text.includes('`') && !text.includes('~')) {
            return { text, restore: value => value };
        }
        let salt = '\uE000VCPCODE_';
        let guard = 0;
        while (text.includes(salt) && guard < 8) {
            salt = `\uE000VCPCODE${guard}_`;
            guard += 1;
        }
        const saved = [];
        const stash = segment => {
            const token = `${salt}${saved.length}\uE001`;
            saved.push(segment);
            return token;
        };

        // 1. 闭合的 CommonMark 代码围栏；若为 ```html 包裹的整卡视觉外壳（含 vcp-root / <style>），自动拆封参与清洗
        let protectedText = text.replace(
            /(^|\r?\n)([ \t]{0,3})(`{3,}|~{3,})([^\r\n]*)\r?\n([\s\S]*?)\r?\n[ \t]{0,3}\3[ \t]*(?=\r?\n|$)/g,
            (full, lead, _indent, _fence, info, body) => {
                if (/^\s*html\b/i.test(info) && (/\bid=["']vcp-root\b/i.test(body) || /<style\b/i.test(body))) {
                    return `${lead}${body}\n`;
                }
                return `${lead}${stash(full.slice(lead.length))}`;
            }
        );

        // 2. 单行行内代码（支持多反引号定界，不跨换行，彻底免疫反引号内的协议/标签自指）
        protectedText = protectedText.replace(/(`+)([^`\r\n]+?)\1/g, full => stash(full));

        const restoreRe = new RegExp(`${salt}(\\d+)\uE001`, 'g');
        return {
            text: protectedText,
            restore: value => value.replace(restoreRe, (_m, idx) => saved[Number(idx)] ?? '')
        };
    }

    function extractToolRequestName(body) {
        if (typeof body !== 'string' || !body) return '';
        const fieldMatch = body.match(
            /tool_name[ \t]*[:：][ \t]*(?:「始(?:ESCAPE)?」|\{始(?:escape)?\})([^「」{}]+)(?:「末(?:ESCAPE)?」|\{末(?:escape)?\})/i
        ) || body.match(/<tool_name>([^<\r\n]+)<\/tool_name>/i);
        if (fieldMatch && fieldMatch[1].trim()) {
            return fieldMatch[1].trim().replace(/[<>\r\n「」{}[\]]/g, ' ').replace(/\s+/g, ' ').trim();
        }
        return '';
    }

    function stripBoundedTagBlock(text, tagAlternation, fallbackBoundarySource) {
        const openRe = new RegExp(`<(${tagAlternation})\\b[^>]*>`, 'gi');
        if (!openRe.test(text)) return text;
        openRe.lastIndex = 0;

        let out = '';
        let cursor = 0;
        let match;
        while ((match = openRe.exec(text))) {
            out += text.slice(cursor, match.index);
            const tagName = match[1];
            const bodyStart = match.index + match[0].length;
            const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'gi');
            closeRe.lastIndex = bodyStart;
            const closeMatch = closeRe.exec(text);
            if (closeMatch) {
                cursor = closeMatch.index + closeMatch[0].length;
                openRe.lastIndex = cursor;
            } else {
                let cutoff = text.length;
                if (fallbackBoundarySource) {
                    const boundaryRe = new RegExp(fallbackBoundarySource, 'gi');
                    boundaryRe.lastIndex = bodyStart;
                    const boundaryMatch = boundaryRe.exec(text);
                    if (boundaryMatch) cutoff = boundaryMatch.index;
                }
                cursor = cutoff;
                openRe.lastIndex = cursor;
            }
        }
        return out + text.slice(cursor);
    }

    /**
     * 剥离 VCP 协议块（亦用作 DOM innerText 提取后的残余协议防御兜底）。
     */
    function stripVcpProtocolBlocks(input, options = {}) {
        if (typeof input !== 'string' || !input) return '';
        if (/^\s*<!--\s*VCP_TOOL_PAYLOAD\s*-->/.test(input)) return '';
        const summarizeTools = options.toolMode === 'summary';

        let text = normalizeEscapedProtocolMarkers(input);
        text = stripHostToolBatches(text, summarizeTools);
        text = stripBalancedToolResults(text);

        const code = options.skipCodeProtection ? { text, restore: v => v } : protectCodeDomains(text);
        text = code.text;

        const formatToolReplacement = body => {
            if (!summarizeTools) return LINE_BREAK_TOKEN;
            const name = extractToolRequestName(body);
            return name ? `${LINE_BREAK_TOKEN}工具调用：${name}${LINE_BREAK_TOKEN}` : `${LINE_BREAK_TOKEN}工具调用${LINE_BREAK_TOKEN}`;
        };

        // 闭合工具请求（兼容 2~4 个尖括号结束符与古早参数语法）
        text = text.replace(
            /<<<\[TOOL_REQUEST\]>>>([\s\S]*?)<{2,4}\[END_TOOL_REQUEST\]>{2,4}/gi,
            (_all, body) => formatToolReplacement(body)
        );
        // 代码域外未闭合工具请求：仅当紧随合法工具字段特征时有界截断至下一 HTML 卡片或文末
        text = text.replace(
            /<<<\[TOOL_REQUEST\]>>>([ \t\r\n]*(?:maid|maidName|valet|tool_name|command|jev|<tool_name)\b[\s\S]*?)(?=\r?\n[ \t]*<div\b|$)/gi,
            (_all, body) => formatToolReplacement(body)
        );

        text = text
            .replace(/<<<\[(?:END_)?ROLE_DIVIDE_(?:SYSTEM|ASSISTANT|USER)\]>>>/gi, LINE_BREAK_TOKEN)
            .replace(/\[本轮工具调用摘要:\]([\s\S]*?)(?:\[本轮工具调用摘要结束\]|$)/g, (_all, body) => {
                if (!summarizeTools) return LINE_BREAK_TOKEN;
                const names = extractToolNamesFromSummary(body);
                return names.length > 0
                    ? `${LINE_BREAK_TOKEN}工具调用：${names.join('、')}${LINE_BREAK_TOKEN}`
                    : `${LINE_BREAK_TOKEN}工具调用${LINE_BREAK_TOKEN}`;
            })
            .replace(
                /^[ \t]*\[--- VCP元思考链(?::\s*"[^"]*")?\s*---\][ \t]*\r?\n[\s\S]*?(?:^[ \t]*\[--- 元思考链结束 ---\][ \t]*(?:\r?\n|$)|(?=\r?\n[ \t]*<div\b)|$)/gm,
                LINE_BREAK_TOKEN
            )
            .replace(/^\[VCP_TOPIC_RIVER_(V[12])\]\r?\n[\s\S]*?^\[\/VCP_TOPIC_RIVER_\1\][ \t]*$/gm, LINE_BREAK_TOKEN)
            .replace(/<<<DailyNote(?:Update)?Start>>>[\s\S]*?(?:<<<DailyNote(?:Update)?End>>>|$)/gi, LINE_BREAK_TOKEN)
            .replace(/<<<\[(?:DESKTOP_PUSH|VCP_DYNAMIC_PUSH)\]>>>[\s\S]*?(?:<<<\[(?:DESKTOP_PUSH_END|END_VCP_DYNAMIC_PUSH)\]>>>|$)/gi, LINE_BREAK_TOKEN)
            .replace(/\[\[Flowlock::(?:NextPrompt|Fail)\]\][\s\S]*?(?:\[\[\/Flowlock::(?:NextPrompt|Fail)\]\]|$)/gi, LINE_BREAK_TOKEN)
            .replace(/^[ \t]*\[\[Flowlock::[A-Za-z]+(?:::\d+)?\]\][ \t]*$/gim, '');

        return code.restore(text);
    }

    function decodeCommonHtmlEntities(text) {
        if (!text.includes('&')) return text;
        return text
            .replace(/&nbsp;/gi, ' ')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/&#(\d{1,7});/g, (entity, dec) => {
                const code = Number(dec);
                return Number.isInteger(code) && code >= 32 && code <= 0x10FFFF ? String.fromCodePoint(code) : entity;
            })
            .replace(/&#x([0-9a-f]{1,6});/gi, (entity, hex) => {
                const code = Number.parseInt(hex, 16);
                return Number.isInteger(code) && code >= 32 && code <= 0x10FFFF ? String.fromCodePoint(code) : entity;
            })
            .replace(/&amp;/gi, '&');
    }

    function projectMessagePlainText(input, options = {}) {
        let raw = extractRawMessageText(input);
        if (!raw) return '';
        if (/^\s*<!--\s*VCP_TOOL_PAYLOAD\s*-->/.test(raw)) return '';

        if (Array.isArray(options.stripRegexes) && options.stripRegexes.length > 0) {
            raw = applyStripRegexRules(raw, options.stripRegexes, {
                scope: options.regexScope || 'context',
                role: options.role || 'assistant',
                depth: options.depth || 0
            });
        }

        const toolMode = options.toolMode === 'summary' ? 'summary' : 'strip';
        const imageMode = options.imageMode || 'strip';

        // Stage 1: 权威批次与嵌套工具回执先行剥离
        let text = normalizeEscapedProtocolMarkers(raw);
        text = stripHostToolBatches(text, toolMode === 'summary');
        text = stripBalancedToolResults(text);

        // Stage 2: 代码围栏与行内反引号保护（破除自指悖论）
        const code = protectCodeDomains(text);
        text = code.text;

        // Stage 3: VCP 协议信封剥离/摘要
        text = stripVcpProtocolBlocks(text, { toolMode, skipCodeProtection: true });

        // Stage 4: 注释、Base64 与未闭合 <think>/<style>/<script>/<svg> 有界容错剥离
        text = text
            .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
            .replace(/data:[^,\s"'<>]*;base64,[A-Za-z0-9+/_=-]*/gi, '');

        text = stripBoundedTagBlock(text, 'think|thinking|thought|thoughts', '(?=<div\\b[^>]*\\bid=["\']vcp-root\\b)');
        const danglingCloseThink = /^([\s\S]*?)<\/think(?:ing)?>/i.exec(text);
        if (danglingCloseThink && !/<(?:div|p|h[1-6]|section|article|table)\b/i.test(danglingCloseThink[1])) {
            text = text.slice(danglingCloseThink[0].length);
        }

        text = stripBoundedTagBlock(text, 'style|script', '(?=<(?:div|section|article|header|p|h[1-6]|table)\\b)');
        text = stripBoundedTagBlock(text, 'svg', '(?=<(?:div|section|article|header|footer|p|h[1-6]|table)\\b)');

        // Stage 5: 图像投影与泛型安全 HTML/SVG 标签清理
        if (imageMode === 'alt') {
            text = text
                .replace(/<img\b[^>]*\balt=["']([^"'<>]+)["'][^>]*>/gi, (_m, alt) => ` [图片: ${alt.trim()}] `)
                .replace(/<img\b[^>]*>/gi, ' ');
        } else if (imageMode === 'strip') {
            text = text.replace(/<img\b[^>]*>/gi, ' ');
        }

        const preservedImages = [];
        text = text.replace(
            /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?\s*\/?)>/g,
            (full, _slash, tagName) => {
                const lower = tagName.toLowerCase();
                if (!KNOWN_HTML_SVG_TAGS.has(lower)) {
                    return full;
                }
                if (lower === 'img' && imageMode === 'preserve-tag') {
                    const token = `\uE006VCPIMG_${preservedImages.length}\uE007`;
                    preservedImages.push(full);
                    return token;
                }
                return BLOCK_LEVEL_TAGS.has(lower) ? LINE_BREAK_TOKEN : ' ';
            }
        );

        text = decodeCommonHtmlEntities(text);

        const breakSeqRe = new RegExp(`(?:[ \\t]*${LINE_BREAK_TOKEN}[ \\t]*)+`, 'g');
        text = text.replace(breakSeqRe, '\n');

        if (preservedImages.length > 0) {
            text = text.replace(/\uE006VCPIMG_(\d+)\uE007/g, (_m, idx) => preservedImages[Number(idx)] ?? '');
        }

        text = code.restore(text);
        text = text
            .replace(/\r\n?/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n[ \t]+/g, '\n')
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        if (Number.isFinite(options.maxChars) && options.maxChars > 0) {
            text = boundTextWithHeadTail(text, options.maxChars);
        }
        return text;
    }

    function extractCopyableMessageText({ contentElement = null, rawContent = '' } = {}) {
        if (contentElement && typeof contentElement.cloneNode === 'function') {
            const clone = contentElement.cloneNode(true);
            if (typeof clone.querySelectorAll === 'function') {
                clone.querySelectorAll(NON_COPYABLE_DOM_SELECTOR).forEach(el => el.remove());
            }
            const domText = typeof clone.innerText === 'string'
                ? clone.innerText
                : (clone.textContent || '');
            const cleanedDomText = stripVcpProtocolBlocks(domText, { toolMode: 'strip' })
                .replace(new RegExp(`(?:[ \\t]*${LINE_BREAK_TOKEN}[ \\t]*)+`, 'g'), '\n')
                .replace(/\r\n?/g, '\n')
                .replace(/[ \t]+\n/g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            return cleanedDomText;
        }

        return projectMessagePlainText(rawContent, {
            toolMode: 'strip',
            imageMode: 'strip'
        });
    }

    return Object.freeze({
        NON_COPYABLE_DOM_SELECTOR,
        extractRawMessageText,
        safeSliceCodePoints,
        boundTextWithHeadTail,
        applyStripRegexRules,
        stripVcpProtocolBlocks,
        projectMessagePlainText,
        extractCopyableMessageText
    });
});
