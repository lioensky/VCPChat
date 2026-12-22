'use strict';

(function expose(root, make) {
    const plainTextApi = typeof module === 'object' && module.exports
        ? require('./messagePlainText')
        : root?.vcpMessagePlainText;
    if (typeof module === 'object' && module.exports) module.exports = make(plainTextApi);
    else root.topicTitleInput = make(plainTextApi);
})(globalThis, (plainTextApi) => {
    const LIMIT = 500;
    function stripRichDomMarkup(raw) {
        if (typeof raw !== 'string' || !raw) return '';
        if (plainTextApi && typeof plainTextApi.projectMessagePlainText === 'function') {
            return plainTextApi.projectMessagePlainText(raw, {
                toolMode: 'strip',
                imageMode: 'strip'
            });
        }
        return raw.trim();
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