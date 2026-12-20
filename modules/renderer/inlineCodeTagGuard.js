import { escapeHtml } from '../ui-system/text-escape.js';

const INLINE_TAG_PREFIX_RE = /^<\s*(\/?)\s*(code|pre|b|i|em|strong)(?=[\s/>]|$)/i;
const INLINE_CONTAINER_TYPES = new Set(['strong', 'em', 'del', 'link']);

function getOrCreateStack(stacks, tagName) {
    let stack = stacks.get(tagName);
    if (!stack) {
        stack = [];
        stacks.set(tagName, stack);
    }
    return stack;
}

function escapeOrphanToken(list, index) {
    const token = list[index];
    const raw = typeof token?.raw === 'string' ? token.raw : '';
    list[index] = {
        type: 'text',
        raw,
        text: escapeHtml(raw),
        escaped: true,
    };
}

function walkInlineTokens(tokens, stacks, orphans) {
    if (!Array.isArray(tokens)) return;
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (!token || typeof token !== 'object') continue;
        if (token.type === 'html' && !token.block && typeof token.raw === 'string') {
            const match = token.raw.match(INLINE_TAG_PREFIX_RE);
            if (match) {
                const isClosing = match[1] === '/';
                const tagName = match[2].toLowerCase();
                const stack = getOrCreateStack(stacks, tagName);
                if (isClosing) {
                    if (stack.length > 0) {
                        stack.pop();
                    } else {
                        orphans.push({ list: tokens, index });
                    }
                } else {
                    stack.push({ list: tokens, index });
                }
            }
            continue;
        }
        if (INLINE_CONTAINER_TYPES.has(token.type) && Array.isArray(token.tokens)) {
            walkInlineTokens(token.tokens, stacks, orphans);
        }
    }
}

function guardInlineRoot(tokens) {
    if (!Array.isArray(tokens) || tokens.length === 0) return;
    const stacks = new Map();
    const orphans = [];
    walkInlineTokens(tokens, stacks, orphans);
    for (const stack of stacks.values()) {
        for (const entry of stack) {
            orphans.push(entry);
        }
    }
    for (const entry of orphans) {
        escapeOrphanToken(entry.list, entry.index);
    }
}

function walkBlockTokens(tokens, insideListItem = false) {
    if (!Array.isArray(tokens)) return;
    for (const token of tokens) {
        if (!token || typeof token !== 'object') continue;
        switch (token.type) {
            case 'paragraph':
            case 'heading':
                guardInlineRoot(token.tokens);
                break;
            case 'text':
                if (insideListItem && Array.isArray(token.tokens)) {
                    guardInlineRoot(token.tokens);
                }
                break;
            case 'blockquote':
                walkBlockTokens(token.tokens, false);
                break;
            case 'list':
                if (Array.isArray(token.items)) {
                    for (const item of token.items) {
                        walkBlockTokens(item?.tokens, true);
                    }
                }
                break;
            case 'table':
                if (Array.isArray(token.header)) {
                    for (const cell of token.header) {
                        guardInlineRoot(cell?.tokens);
                    }
                }
                if (Array.isArray(token.rows)) {
                    for (const row of token.rows) {
                        if (!Array.isArray(row)) continue;
                        for (const cell of row) {
                            guardInlineRoot(cell?.tokens);
                        }
                    }
                }
                break;
            default:
                break;
        }
    }
}

/**
 * 原地修复 Markdown AST 行内区域中未配对的活性格式化原生 HTML 标签，
 * 保留传入的 `tokens` 数组引用（含 `tokens.links` 参考式链接表）。
 */
export function guardOrphanInlineCodeTags(tokens) {
    if (!Array.isArray(tokens)) return tokens;
    walkBlockTokens(tokens, false);
    return tokens;
}

/**
 * 在支持同步 `lexer`/`parser` 且未挂载 `hooks`/`walkTokens` 的 `marked` 实例上，
 * 自动拦截孤儿行内原生格式化标签后再输出 HTML；其余情况安全回退至 `parse()`。
 */
export function parseMarkdownWithInlineTagGuard(markedInstance, text, options) {
    if (!markedInstance || (typeof markedInstance !== 'object' && typeof markedInstance !== 'function')) {
        throw new TypeError('markedInstance is required.');
    }
    const defaults = markedInstance.defaults;
    const canGuard = typeof markedInstance.lexer === 'function'
        && typeof markedInstance.parser === 'function'
        && !options?.async
        && !options?.hooks
        && !options?.walkTokens
        && !options?.silent
        && !defaults?.async
        && !defaults?.hooks
        && !defaults?.walkTokens
        && !defaults?.silent;
    if (!canGuard) {
        return options === undefined
            ? markedInstance.parse(text)
            : markedInstance.parse(text, options);
    }
    const callOptions = defaults && typeof defaults === 'object'
        ? (options === undefined ? { ...defaults } : { ...defaults, ...options })
        : options;
    const tokens = callOptions === undefined
        ? markedInstance.lexer(text)
        : markedInstance.lexer(text, callOptions);
    guardOrphanInlineCodeTags(tokens);
    return callOptions === undefined
        ? markedInstance.parser(tokens)
        : markedInstance.parser(tokens, callOptions);
}
