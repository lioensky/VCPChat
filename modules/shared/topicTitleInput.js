'use strict';

(function expose(root, make) {
    if (typeof module === 'object' && module.exports) module.exports = make();
    else root.topicTitleInput = make();
})(globalThis, () => {
    const LIMIT = 500;
    const RICH_HTML_TAG_RE = /<\/?(?:div|span|p|h[1-6]|section|article|header|footer|aside|nav|main|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col|form|fieldset|legend|label|input|button|select|option|textarea|details|summary|dialog|pre|code|blockquote|hr|br|a|img|em|strong|b|i|u|s|small|sub|sup|mark|del|ins|kbd|samp|var|cite|q|abbr|time|figure|figcaption|picture|source|audio|video|track|canvas|iframe)\b[^>]*>/gi;
    const TOOL_BLOCK_RE = /<{3}\[TOOL_REQUEST\]>{3}[\s\S]*?<{3}\[END_TOOL_REQUEST\]>{3}/g;
    function stripRichDomMarkup(raw) {
        if (typeof raw !== 'string' || !raw) return '';
        if (!raw.includes('<') && !raw.includes('TOOL_REQUEST')) return raw;
        return raw
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, ' ')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
            .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
            .replace(TOOL_BLOCK_RE, ' ')
            .replace(RICH_HTML_TAG_RE, ' ')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();
    }
    const messageText = content => {
        const raw = typeof content === 'string' ? content
            : typeof content?.text === 'string' ? content.text : '';
        return stripRichDomMarkup(raw);
    };

    function boundBubbleText(content, extras = []) {
        const codePoints = [];
        function append(text) {
            for (const point of text) {
                if (codePoints.length === LIMIT) return false;
                codePoints.push(point);
            }
            return true;
        }
        const truncated = () => { codePoints[LIMIT - 1] = '…'; return codePoints.join(''); };
        if (!append(messageText(content))) return truncated();
        if (codePoints.length === LIMIT) return codePoints.join('');
        for (const chunk of extras) {
            if (!append(chunk)) return truncated();
            if (codePoints.length === LIMIT) break;
        }
        return codePoints.join('');
    }

    function isUntitled(title, itemType) {
        const text = typeof title === 'string' ? title.trim() : '';
        const placeholder = itemType === 'group' ? '主要群聊' : '主要对话';
        return !text || text === placeholder || text === '未命名话题' || /^新话题(?:\s+\d+)?$/.test(text)
            || /^(?:新话题?|新话…)\s*(?:(?:上午|下午|凌晨|中午|晚上)\s*)?\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?$/i.test(text);
    }

    return { boundBubbleText, isUntitled, messageText };
});