// Deliberately not Markdown: a single-line code span containing only bare HTML
// tag examples. No attributes, general inline Markdown, or multiline payloads.
const MAX_LITERAL_CHARS = 256;
const TAG_EXAMPLE = /^[ \t]*(?:<\/?[a-z][a-z0-9:-]*[ \t]*\/?>[ \t]*)+$/i;
const POSSIBLE_PREFIX = /^[ \t]*<[a-z0-9:\-<>/ \t]*$/i;

export function readDivIslandTagLiteral(source, start, { stream = false } = {}) {
    if (source[start] !== '`' || source[start - 1] === '`' || source[start - 1] === '\\') return null;
    let openEnd = start + 1;
    while (source[openEnd] === '`' && openEnd - start <= 3) openEnd++;
    const width = openEnd - start;
    if (width > 3) return null;
    const limit = Math.min(source.length, openEnd + MAX_LITERAL_CHARS + width + 1);
    let end = openEnd;
    while (end < limit && source[end] !== '`' && source[end] !== '\n' && source[end] !== '\r') end++;
    if (end - openEnd > MAX_LITERAL_CHARS) return null;
    const payload = source.slice(openEnd, end);
    let closeEnd = end;
    while (closeEnd < limit && source[closeEnd] === '`') closeEnd++;
    const closingWidth = closeEnd - end;
    if (closingWidth === width && source[closeEnd] !== '`') {
        return TAG_EXAMPLE.test(payload)
            ? { start, end: closeEnd, payload: payload.trim() }
            : { end: closeEnd, ordinary: true };
    }
    if (stream && closeEnd === source.length && closingWidth < width
        && (closingWidth ? TAG_EXAMPLE.test(payload) : POSSIBLE_PREFIX.test(payload))) {
        return { start, end: closeEnd, pending: true };
    }
    return null;
}
