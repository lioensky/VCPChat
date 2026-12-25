// modules/renderer/hljsMarkdownLanguage.js
// 基于 highlight.js v11.9.0 官方 markdown 语法定义（BSD-3-Clause）的声明式修订版，
// 通过官方公开 API `hljs.registerLanguage('markdown', ...)` 在加载层单点注册，零业务侵入。
//
// 相对官方原版仅修正两处已知缺陷：
// 1. 将行内代码（任意宽度反引号）以最高优先级加入 STRONG / EMPHASIS（含内层嵌套）及
//    CONTAINABLE（HEADER / BLOCKQUOTE），并统一顶层行内代码匹配，避免 `**... `__file__` ...**`
//    或孤立单反引号咬断双反引号后暴露下划线并引发未闭合斜体吞噬后文；
// 2. 为 STRONG / EMPHASIS 的结束规则补上空行与 CommonMark ATX 标题行（0~3 空格缩进）边界前瞻，
//    按块级打断语义防止未闭合 `_` / `*` 跨段落污染后续标题与正文。

(function (root) {
    'use strict';

    const registeredHljsInstances = new WeakSet();

    function markdownLanguage(hljs) {
        const INLINE_HTML = {
            begin: /<\/?[A-Za-z_]/,
            end: '>',
            subLanguage: 'xml',
            relevance: 0,
        };
        const INLINE_CODE_BEGIN = /(?<!`)(`+)(?!`)[^\n]+?(?<!`)\1(?!`)/;
        const INLINE_CODE = {
            className: 'code',
            relevance: 0,
            begin: INLINE_CODE_BEGIN,
        };
        const HORIZONTAL_RULE = {
            begin: '^[-\\*]{3,}',
            end: '$',
        };
        const CODE = {
            className: 'code',
            variants: [
                { begin: '(`{3,})[^`](.|\\n)*?\\1`*[ ]*' },
                { begin: '(~{3,})[^~](.|\\n)*?\\1~*[ ]*' },
                { begin: '```', end: '```+[ ]*$' },
                { begin: '~~~', end: '~~~+[ ]*$' },
                { begin: INLINE_CODE_BEGIN },
                {
                    begin: '(?=^( {4}|\\t))',
                    contains: [{ begin: '^( {4}|\\t)', end: '(\\n)$' }],
                    relevance: 0,
                },
            ],
        };
        const LIST = {
            className: 'bullet',
            begin: '^[ \t]*([*+-]|(\\d+\\.))(?=\\s+)',
            end: '\\s+',
            excludeEnd: true,
        };
        const LINK_REFERENCE = {
            begin: /^\[[^\n]+\]:/,
            returnBegin: true,
            contains: [
                {
                    className: 'symbol',
                    begin: /\[/,
                    end: /\]/,
                    excludeBegin: true,
                    excludeEnd: true,
                },
                {
                    className: 'link',
                    begin: /:\s*/,
                    end: /$/,
                    excludeBegin: true,
                },
            ],
        };
        const URL_SCHEME = /[A-Za-z][A-Za-z0-9+.-]*/;
        const LINK = {
            variants: [
                { begin: /\[.+?\]\[.*?\]/, relevance: 0 },
                { begin: /\[.+?\]\(((data|javascript|mailto):|(?:http|ftp)s?:\/\/).*?\)/, relevance: 2 },
                { begin: hljs.regex.concat(/\[.+?\]\(/, URL_SCHEME, /:\/\/.*?\)/), relevance: 2 },
                { begin: /\[.+?\]\([./?&#].*?\)/, relevance: 1 },
                { begin: /\[.*?\]\(.*?\)/, relevance: 0 },
            ],
            returnBegin: true,
            contains: [
                { match: /\[(?=\])/ },
                {
                    className: 'string',
                    relevance: 0,
                    begin: '\\[',
                    end: '\\]',
                    excludeBegin: true,
                    returnEnd: true,
                },
                {
                    className: 'link',
                    relevance: 0,
                    begin: '\\]\\(',
                    end: '\\)',
                    excludeBegin: true,
                    excludeEnd: true,
                },
                {
                    className: 'symbol',
                    relevance: 0,
                    begin: '\\]\\[',
                    end: '\\]',
                    excludeBegin: true,
                    excludeEnd: true,
                },
            ],
        };
        const STRONG = {
            className: 'strong',
            contains: [],
            variants: [
                { begin: /_{2}(?!\s)/, end: /_{2}|(?=\r?\n(?:[ \t]*\r?\n|[ ]{0,3}#{1,6}(?:[ \t]|(?=\r?$))))/ },
                { begin: /\*{2}(?!\s)/, end: /\*{2}|(?=\r?\n(?:[ \t]*\r?\n|[ ]{0,3}#{1,6}(?:[ \t]|(?=\r?$))))/ },
            ],
        };
        const EMPHASIS = {
            className: 'emphasis',
            contains: [],
            variants: [
                { begin: /\*(?![*\s])/, end: /\*|(?=\r?\n(?:[ \t]*\r?\n|[ ]{0,3}#{1,6}(?:[ \t]|(?=\r?$))))/ },
                { begin: /_(?![_\s])/, end: /_|(?=\r?\n(?:[ \t]*\r?\n|[ ]{0,3}#{1,6}(?:[ \t]|(?=\r?$))))/, relevance: 0 },
            ],
        };
        const STRONG_INNER = hljs.inherit(STRONG, { contains: [] });
        const EMPHASIS_INNER = hljs.inherit(EMPHASIS, { contains: [] });
        STRONG.contains.push(EMPHASIS_INNER);
        EMPHASIS.contains.push(STRONG_INNER);

        const INLINE_OTHERS = [INLINE_HTML, LINK];
        [STRONG, EMPHASIS, STRONG_INNER, EMPHASIS_INNER].forEach((mode) => {
            mode.contains = [INLINE_CODE].concat(mode.contains, INLINE_OTHERS);
        });

        const CONTAINABLE = [INLINE_CODE, INLINE_HTML, LINK, STRONG, EMPHASIS];
        const HEADER = {
            className: 'section',
            variants: [
                { begin: '^#{1,6}', end: '$', contains: CONTAINABLE },
                {
                    begin: '(?=^.+?\\n[=-]{2,}$)',
                    contains: [
                        { begin: '^[=-]*$' },
                        { begin: '^', end: '\\n', contains: CONTAINABLE },
                    ],
                },
            ],
        };
        const BLOCKQUOTE = {
            className: 'quote',
            begin: '^>\\s+',
            contains: CONTAINABLE,
            end: '$',
        };

        return {
            name: 'Markdown',
            aliases: ['md', 'mkdown', 'mkd'],
            contains: [
                HEADER,
                INLINE_HTML,
                LIST,
                STRONG,
                EMPHASIS,
                BLOCKQUOTE,
                CODE,
                HORIZONTAL_RULE,
                LINK,
                LINK_REFERENCE,
            ],
        };
    }

    function registerHljsMarkdownLanguage(hljs) {
        if (!hljs || (typeof hljs !== 'object' && typeof hljs !== 'function')) {
            return hljs;
        }
        if (registeredHljsInstances.has(hljs)) {
            return hljs;
        }
        if (typeof hljs.registerLanguage !== 'function') {
            return hljs;
        }
        hljs.registerLanguage('markdown', markdownLanguage);
        registeredHljsInstances.add(hljs);
        return hljs;
    }

    if (typeof module === 'object' && module && module.exports) {
        module.exports = {
            markdownLanguage,
            registerHljsMarkdownLanguage,
        };
    }

    if (root && root.hljs) {
        registerHljsMarkdownLanguage(root.hljs);
    }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this)));
