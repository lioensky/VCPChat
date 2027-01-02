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

    const OUTER_WRAPPERS_RE = /^["'“”‘’`《〈【「『]+|["'“”‘’`》〉】」』]+$/gu;
    const LIST_PREFIX_RE = /^\s*(?:\d+\s*[.\uff0e](?!\d)|\d+\s*[、:：)）]|[①②③④⑤⑥⑦⑧⑨⑩❶❷❸❹❺❻❼❽❾❿一二三四五六七八九十]+\s*[.\uff0e、:：)）])\s*/u;
    const LABEL_PREFIX_RE = /^(?:话题标题|话题总结|话题名称|话题|标题|总结|Topic\s*Title|Topic|Title|Summary)\s*[:：\-—]\s*/iu;

    function stripOuterWrappers(text) {
        let current = text.trim();
        for (let i = 0; i < 2; i += 1) {
            const next = current.replace(OUTER_WRAPPERS_RE, '').trim();
            if (next === current) break;
            current = next;
        }
        return current;
    }

    function isUntitled(title, itemType) {
        const text = typeof title === 'string' ? title.trim() : '';
        const placeholder = itemType === 'group' ? '主要群聊' : '主要对话';
        return !text || text === placeholder || text === '未命名话题' || /^新话题(?:\s+\d+)?$/.test(text)
            || /^(?:新话题?|新话…)\s*(?:(?:上午|下午|凌晨|中午|晚上)\s*)?\d{1,2}:\d{2}:\d{2}(?:\s*[AP]M)?$/i.test(text);
    }

    /**
     * 统一清洗模型返回的话题标题：去思考块与代码块围栏，取首个有效非空行，
     * 精确剥离列表序号（不误伤 1.2.3 版本号）与显式标签前缀（不误伤“标题.../TitleCase”），
     * 保留技术语义符号（C++、C#、Node.js、UTF-8、CI/CD）与词间单空格，按码点安全截断。
     */
    function cleanGeneratedTopicTitle(raw, { maxCodePoints = 15, itemType = 'agent' } = {}) {
        if (typeof raw !== 'string') return null;
        const isPlaceholder = text => text === 'AI总结话题'
            || isUntitled(text, itemType)
            || isUntitled(text, 'agent')
            || isUntitled(text, 'group');
        const firstLine = raw
            .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
            .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
            .split(/\r?\n/)
            .map(line => line.trim())
            .find(line => line && !/^`{3,}/.test(line)) || '';
        if (!firstLine || isPlaceholder(firstLine)) return null;

        let stripped = stripOuterWrappers(firstLine.replace(/^#{1,6}\s+/, ''));
        stripped = stripped.replace(LIST_PREFIX_RE, '');
        stripped = stripOuterWrappers(stripped);
        stripped = stripped.replace(LABEL_PREFIX_RE, '');
        stripped = stripOuterWrappers(stripped);
        if (!stripped || isPlaceholder(stripped)) return null;

        const cleaned = stripped
            .replace(/[^\p{L}\p{N}\p{M}\s+#.\-_\/&@%]/gu, '')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/^(?!\.[A-Za-z])[.\-\/\s]+|[.\-\/\s]+$/gu, '');
        if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return null;

        const limit = Number.isInteger(maxCodePoints) && maxCodePoints > 0 ? maxCodePoints : 15;
        const truncated = Array.from(cleaned)
            .slice(0, limit)
            .join('')
            .replace(/[.\-\/\s]+$/gu, '');
        if (!truncated || !/[\p{L}\p{N}]/u.test(truncated) || isPlaceholder(truncated)) {
            return null;
        }
        return truncated;
    }

    return { boundBubbleText, cleanGeneratedTopicTitle, isUntitled, messageText };
});