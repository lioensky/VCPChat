const TAG_LINE_PREFIX_RE = /^Tag\s*[:：]\s*/i;

export function formatDailyNoteBody(content, tag, fallback = '') {
    const rawContent = typeof content === 'string' ? content : '';
    const normalizedTag = typeof tag === 'string'
        ? tag.trim().replace(TAG_LINE_PREFIX_RE, '').trim()
        : '';
    if (!normalizedTag) return rawContent || fallback || '';

    let body = rawContent || fallback || '';
    if (rawContent) {
        const lines = rawContent.trimEnd().split('\n');
        if (TAG_LINE_PREFIX_RE.test(lines[lines.length - 1].trim())) {
            body = lines.slice(0, -1).join('\n').trimEnd();
        }
    }
    return body ? `${body}\n\nTag:${normalizedTag}` : `Tag:${normalizedTag}`;
}
