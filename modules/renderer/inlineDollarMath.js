import { replaceMarkdownCodeDomains } from './markdownCodeDomainScanner.js';

const ASCII_WORD = /[A-Za-z0-9_]/;
const ASCII_LETTER = /[A-Za-z]/;
const WHITESPACE = /\s/;
const CJK_CHAR = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/;
const SIGNAL = /\\|[\^_=+\-*/<>]|[A-Za-z]\s*\(|\b(?:lim|sum|int|frac|sqrt|text|mathrm|mathbf|alpha|beta|gamma|theta|lambda|mu|sigma|pi|infty)\b/i;
const BRACKET_OP = /\b(?:[A-Za-z]|Var|Cov|Pr)\s*\[\s*[^\s[\]][^[\]]*\]/;
const NUMERIC = /^[+-]?(?:\d+(?:[.,]\d+)*|\.\d+)(?:\s*(?:%|\\%|‰|°))?$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TUPLE_ITEM = /^(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:\s*(?:%|\\%|‰|°))?|[+-]?[A-Za-z](?:\d{0,2}'*|'*))$/;
const LETTER_ATTACHED_SIGNAL = /\\|[\^_]/;
const LETTER_ATTACHED_SINGLE_ARG = /^\((?:[+-]?[A-Za-z](?:\d{0,2}'*|'*)|[+-]?(?:\d+(?:\.\d+)?|\.\d+))\)$/;
const LETTER_ATTACHED_WRAPPED = /^(?:\([^()\r\n]+\)|\[[^[\]\r\n]+\])$/;
const PROSE_PHRASE = /\b[A-Za-z]{2,}\s+[A-Za-z]{2,}\b/;

export function isEscaped(source, offset) {
    let start = offset;
    while (start > 0 && source[start - 1] === '\\') start--;
    return (offset - start) % 2 === 1;
}

function isMathTupleOrInterval(body) {
    const trimmed = body.trim();
    if (trimmed.length < 5) return false;
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first !== '(' && first !== '[') || (last !== ')' && last !== ']')) return false;
    const inner = trimmed.slice(1, -1);
    if (!inner.includes(',') || /[\r\n()[\]]/.test(inner)) return false;
    const parts = inner.split(',');
    if (parts.length < 2) return false;
    return parts.every(part => {
        const item = part.trim();
        return Boolean(item) && TUPLE_ITEM.test(item);
    });
}

function looksLikeMath(body) {
    if (body.startsWith('/') || (body.startsWith('{') && body.endsWith('}'))) return false;
    if (body.includes('|') && /[^\s|]/.test(body)) {
        // Bars themselves are math evidence only when paired (absolute value, norm).
        if (/\|[^|]+\|/.test(body)) return true;
    }
    return SIGNAL.test(body) || BRACKET_OP.test(body) || isMathTupleOrInterval(body)
        || NUMERIC.test(body) || IDENTIFIER.test(body);
}

function looksLikeLetterAttachedMath(body) {
    if (!body || body.length > 120 || /[\r\n]/.test(body) || CJK_CHAR.test(body)) return false;
    if ((body[0] === '(' || body[0] === '[') && /[)\]]\s*[A-Za-z]{2,}$/.test(body)) return false;
    if (isMathTupleOrInterval(body) || LETTER_ATTACHED_SINGLE_ARG.test(body)) return true;
    const withoutTextMacros = body.replace(/\\(?:text|mathrm|mathbf|operatorname)\s*\{[^{}]*\}/g, '');
    if (PROSE_PHRASE.test(withoutTextMacros)) return false;
    if (!LETTER_ATTACHED_SIGNAL.test(body) && !(LETTER_ATTACHED_WRAPPED.test(body) && SIGNAL.test(body))) {
        return false;
    }
    return looksLikeMath(body);
}

/** Caller supplies a text domain (no HTML tags or code). */
export function replaceInlineDollarMath(source, replace, { isTableRow = () => false } = {}) {
    if (!source.includes('$')) return source;
    // Explicit math and opaque pre-Markdown slots are hard boundaries.
    const tokens = /^[ \t]*\$\$[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\$\$[ \t]*(?=\r?$)|^[ \t]*\$\$[^\r\n]+?\$\$[ \t]*(?=\r?$)|\r\n?|\n|\\\([^\r\n]*?\\\)|\\\[[\s\S]*?\\\]|%%[A-Z0-9_]+_\d+%%|__VCP_CODE_BLOCK_PLACEHOLDER_\d+__|\$+/gm;
    let open = -1;
    let openFromLetter = false;
    let copied = 0;
    let output = '';
    for (const match of source.matchAll(tokens)) {
        const at = match.index;
        const token = match[0];
        if (token[0] !== '$') { open = -1; openFromLetter = false; continue; }
        const escaped = isEscaped(source, at);
        if (escaped && token.length === 1) continue;
        if (token.length !== 1) { open = -1; openFromLetter = false; continue; }
        const prev = source[at - 1] || '';
        const next = source[at + 1] || '';
        const canClose = prev && !WHITESPACE.test(prev) && !ASCII_WORD.test(next);
        if (open >= 0 && canClose && at - open <= 1201) {
            const body = source.slice(open + 1, at);
            const crossesCell = body.includes('|') && isTableRow(open)
                && [...body.matchAll(/\|/g)].some(bar => !isEscaped(body, bar.index));
            const accepted = openFromLetter
                ? (!crossesCell && looksLikeLetterAttachedMath(body))
                : (!crossesCell && looksLikeMath(body));
            if (accepted) {
                output += source.slice(copied, open) + replace(body);
                copied = at + 1;
                open = -1;
                openFromLetter = false;
                continue;
            }
        }
        // Every unescaped single dollar terminates the previous attempt. It can
        // independently open a new one, but never be skipped inside a candidate.
        if (next && !WHITESPACE.test(next) && !ASCII_WORD.test(prev)) {
            open = at;
            openFromLetter = false;
        } else if (next && !WHITESPACE.test(next) && ASCII_LETTER.test(prev) && (next === '(' || next === '[' || next === '\\')) {
            open = at;
            openFromLetter = true;
        } else {
            open = -1;
            openFromLetter = false;
        }
    }
    return copied ? output + source.slice(copied) : source;
}

/** Mark GFM table lines before splitting around HTML tags. */
export function findMarkdownTableRows(source) {
    if (!source.includes('|')) return null;
    const lines = source.split('\n');
    const rows = new Set();
    const separator = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
    const stripQuote = line => line.replace(/^(?:[ \t]{0,3}>[ \t]?)+/, '');
    let offset = 0;
    let previous = '';
    let previousOffset = 0;
    let inTable = false;
    for (const raw of lines) {
        const line = stripQuote(raw);
        if (line.includes('|') && separator.test(line) && previous.includes('|') && !inTable) {
            rows.add(previousOffset);
            rows.add(offset);
            inTable = true;
        } else if (inTable && line.includes('|') && line.trim()) {
            rows.add(offset);
        } else {
            inTable = false;
        }
        previous = line;
        previousOffset = offset;
        offset += raw.length + 1;
    }
    return rows.size ? rows : null;
}

export const HTML_TAG_OR_COMMENT_RE = /<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?\s*\/?>|<(?:https?|ftp|mailto):[^\s<>]+>/gi;

function replaceInlineParenMath(source, onMatch) {
    if (!source.includes('\\(')) return source;
    let result = '';
    let cursor = 0;
    while (cursor < source.length) {
        const open = source.indexOf('\\(', cursor);
        if (open === -1) break;
        if (isEscaped(source, open)) {
            result += source.slice(cursor, open + 2);
            cursor = open + 2;
            continue;
        }
        let depth = 0;
        let firstClose = -1;
        let matchedClose = -1;
        for (let i = open + 2; i < source.length; i++) {
            if (source.startsWith('\\)', i) && !isEscaped(source, i)) {
                if (firstClose === -1) firstClose = i;
                if (depth <= 0) {
                    matchedClose = i;
                    break;
                }
                i++;
                continue;
            }
            if (depth === 0 && source.startsWith('\\(', i) && !isEscaped(source, i)) {
                firstClose = -1;
                matchedClose = -1;
                break;
            }
            if (source[i] === '%' && /^%%(?:LATEX_BLOCK|VCP_BOLD_BLK)_\d+%%/.test(source.slice(i))) {
                firstClose = -1;
                matchedClose = -1;
                break;
            }
            const ch = source[i];
            if (ch === '\\') {
                i++;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                if (depth > 0) depth--;
            } else if (ch === '\n' && /^[ \t]*(?:\r?\n|$)/.test(source.slice(i + 1))) {
                break;
            }
        }
        const close = matchedClose !== -1 ? matchedClose : firstClose;
        if (close === -1) {
            result += source.slice(cursor, open + 2);
            cursor = open + 2;
            continue;
        }
        const raw = source.slice(open, close + 2);
        result += source.slice(cursor, open) + onMatch(raw, source.slice(open + 2, close));
        cursor = close + 2;
    }
    return cursor ? result + source.slice(cursor) : source;
}

/**
 * Single-source LaTeX math domain scanner shared by pre-Markdown bold boundary
 * normalization and protectLatexBlocks. Honors Markdown code domains, HTML tags
 * and comments, GFM table cells, and standalone display-math delimiter rules.
 */
export function replaceLatexMathDomains(source, replacer, { codeProtected = false } = {}) {
    if (typeof source !== 'string' || (!source.includes('$') && !source.includes('\\(') && !source.includes('\\['))) {
        return source;
    }
    const reserved = new Set(source.match(/%%CODEFENCE_FOR_LATEX_\d+%%/g) || []);
    const codeFenceMap = new Map();
    let codeSeq = 0;
    let processed = !codeProtected && (source.includes('`') || source.includes('~~~'))
        ? replaceMarkdownCodeDomains(source, block => {
            let token;
            do { token = `%%CODEFENCE_FOR_LATEX_${codeSeq++}%%`; } while (reserved.has(token));
            codeFenceMap.set(token, block);
            return token;
        })
        : source;

    const restoreCode = value => (codeFenceMap.size > 0 && value.includes('%%CODEFENCE_FOR_LATEX_')
        ? value.replace(/%%CODEFENCE_FOR_LATEX_\d+%%/g, token => codeFenceMap.get(token) ?? token)
        : value);
    const emitMath = (raw, kind, syntax, body) =>
        replacer(restoreCode(raw), { kind, syntax, body: restoreCode(body) });

    // 1. Display $$...$$ (standalone delimiter lines or single standalone line).
    processed = processed.replace(/(^|\n)([ \t]*)\$\$[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\$\$[ \t]*(?=\r?\n|$)/g, (match, linePrefix, _indent, body) =>
        `${linePrefix}${emitMath(match.slice(linePrefix.length), 'display', '$$', body)}`);
    processed = processed.replace(/(^|\n)([ \t]*)\$\$([^\r\n]*?\S[^\r\n]*?)\$\$[ \t]*(?=\r?\n|$)/g, (match, linePrefix, _indent, body) =>
        `${linePrefix}${emitMath(match.slice(linePrefix.length), 'display', '$$', body)}`);

    // 2. Display \[...\] (standalone single-line or multi-line; allows trailing closing HTML tags like \]</p> or \]</li> without swallowing later blocks).
    processed = processed.replace(/(^|\n)([ \t]*)\\\[[ \t]*\r?\n?((?:(?!\\\]|%%[A-Z0-9_]+_\d+%%)[\s\S])*?)\r?\n?[ \t]*\\\][ \t]*(?=(?:<\/[A-Za-z][A-Za-z0-9:-]*\s*>[ \t]*)*(?:\r?\n|$))/g, (match, linePrefix, _indent, body) =>
        `${linePrefix}${emitMath(match.slice(linePrefix.length), 'display', '\\[', body)}`);

    // 3. Inline \(...\) with brace-group depth awareness.
    processed = replaceInlineParenMath(processed, (raw, body) =>
        emitMath(raw, 'inline', '\\(', body));

    // 4. Safe inline $...$ outside HTML tags/comments and table cell pipes.
    if (processed.includes('$')) {
        const tableRows = findMarkdownTableRows(processed);
        const protectSlice = (start, end) => replaceInlineDollarMath(
            processed.slice(start, end),
            body => emitMath(`$${body}$`, 'inline', '$', body),
            { isTableRow: offset => tableRows?.has(processed.lastIndexOf('\n', start + offset - 1) + 1) },
        );
        let out = '';
        let cursor = 0;
        for (const match of processed.matchAll(HTML_TAG_OR_COMMENT_RE)) {
            out += protectSlice(cursor, match.index) + match[0];
            cursor = match.index + match[0].length;
        }
        processed = out + protectSlice(cursor);
    }

    if (codeFenceMap.size > 0) {
        processed = processed.replace(/%%CODEFENCE_FOR_LATEX_\d+%%/g, token => codeFenceMap.get(token) ?? token);
    }
    return processed;
}
