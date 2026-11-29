const ASCII_WORD = /[A-Za-z0-9_]/;
const WHITESPACE = /\s/;
const SIGNAL = /\\|[\^_=+\-*/<>]|[A-Za-z]\s*\(|\b(?:lim|sum|int|frac|sqrt|text|mathrm|mathbf|alpha|beta|gamma|theta|lambda|mu|sigma|pi|infty)\b/i;
const NUMERIC = /^[+-]?(?:\d+(?:[.,]\d+)*|\.\d+)(?:\s*(?:%|\\%|‰|°))?$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isEscaped(source, offset) {
    let start = offset;
    while (start > 0 && source[start - 1] === '\\') start--;
    return (offset - start) % 2 === 1;
}

function looksLikeMath(body) {
    if (body.startsWith('/') || (body.startsWith('{') && body.endsWith('}'))) return false;
    if (body.includes('|') && /[^\s|]/.test(body)) {
        // Bars themselves are math evidence only when paired (absolute value, norm).
        if (/\|[^|]+\|/.test(body)) return true;
    }
    return SIGNAL.test(body) || NUMERIC.test(body) || IDENTIFIER.test(body);
}

/** Caller supplies a text domain (no HTML tags or code). */
export function replaceInlineDollarMath(source, replace, { isTableRow = () => false } = {}) {
    if (!source.includes('$')) return source;
    // Explicit math and opaque pre-Markdown slots are hard boundaries.
    const tokens = /^[ \t]*\$\$[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\$\$[ \t]*(?=\r?$)|^[ \t]*\$\$[^\r\n]+?\$\$[ \t]*(?=\r?$)|\r\n?|\n|\\\([^\r\n]*?\\\)|\\\[[\s\S]*?\\\]|%%(?:LATEX_BLOCK|CODEFENCE_FOR_LATEX)_\d+%%|\$+/gm;
    let open = -1;
    let copied = 0;
    let output = '';
    for (const match of source.matchAll(tokens)) {
        const at = match.index;
        const token = match[0];
        if (token[0] !== '$') { open = -1; continue; }
        const escaped = isEscaped(source, at);
        if (escaped && token.length === 1) continue;
        if (token.length !== 1) { open = -1; continue; }
        const prev = source[at - 1] || '';
        const next = source[at + 1] || '';
        const canClose = prev && !WHITESPACE.test(prev) && !ASCII_WORD.test(next);
        if (open >= 0 && canClose && at - open <= 1201) {
            const body = source.slice(open + 1, at);
            const crossesCell = body.includes('|') && isTableRow(open)
                && [...body.matchAll(/\|/g)].some(bar => !isEscaped(body, bar.index));
            if (!crossesCell && looksLikeMath(body)) {
                output += source.slice(copied, open) + replace(body);
                copied = at + 1;
                open = -1;
                continue;
            }
        }
        // Every unescaped single dollar terminates the previous attempt. It can
        // independently open a new one, but never be skipped inside a candidate.
        open = next && !WHITESPACE.test(next) && !ASCII_WORD.test(prev) ? at : -1;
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
