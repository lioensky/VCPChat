import { stripToolBatches } from './toolBatchRegions.js';
import { transformToolBatchText } from './toolBatchDomains.js';
import { replaceToolRequestBlocks } from './toolRequestScanner.js';

export function createMessageTextPolicy({ getReferences, escapeHtml, emoticonUrlFixer }) {
    const TOOL_CALL_SUMMARY_REGEX = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/g;

    const BUTTON_CLICK_REGEX = /\[\[点击按钮:(.*?)\]\]/gs;

    const CANVAS_PLACEHOLDER_REGEX = /\{\{VCPChatCanvas\}\}/g;

    const ROLE_DIVIDER_REGEX = /<<<\[(END_)?ROLE_DIVIDE_(SYSTEM|ASSISTANT|USER)\]>>>/g;

    const DESKTOP_PUSH_REGEX = /(?<!`)<<<\[DESKTOP_PUSH\]>>>([\s\S]*?)<<<\[DESKTOP_PUSH_END\]>>>(?!`)/gs;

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

    function getCompiledRegex(rule) {
        if (!rule?.findPattern) {
            return null;
        }

        if (getReferences()?.uiHelper?.getCompiledRegex) {
            const compiled = getReferences().uiHelper.getCompiledRegex(rule.findPattern);
            return compiled?.regex || null;
        }

        if (getReferences()?.uiHelper?.regexFromString) {
            return getReferences().uiHelper.regexFromString(rule.findPattern);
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

    function prepareFinalTextForRender(messageId, rawText, role = 'assistant', historyOverride = null, knownDepth = null) {
        const history = historyOverride ?? getReferences().currentChatHistoryRef.get();
        const effectiveRole = knownDepth === null ? history.find(m => m.id === messageId)?.role || role : role;
        const depth = knownDepth ?? calculateDepthByTurns(messageId, history);
        const item = getReferences().currentSelectedItemRef.get();
        const rules = (item?.config || item)?.stripRegexes;
        let text = typeof rawText === 'string' ? rawText : (rawText?.text ?? '');
        if (effectiveRole === 'user') text = prepareUserMessageText(text);
        if (Array.isArray(rules)) text = applyFrontendRegexRules(text, rules, effectiveRole, depth);
        return { text, depth, role: effectiveRole };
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

    return {
        buildTurnDepthMap, calculateDepthByTurns, prepareFinalTextForRender, fixEmoticonUrlsInMarkdown, extractSpeakableTextFromContentElement, replaceToolResultRanges,
    };
}
