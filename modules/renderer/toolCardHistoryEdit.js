import { replaceToolRequestBlocks } from './toolRequestScanner.js';
import { collectClosedToolResultRanges, collectToolDataRanges, collectCodeDomainsOutsideToolResults, findToolResultEnd } from './toolResultRegions.js';
import { collectToolBatchRanges } from './toolBatchRegions.js';

const SELECTOR = '[data-vcp-tool-call-id], [data-vcp-tool-request-hash], [data-vcp-tool-result-hash], [data-vcp-legacy-note-hash]';

export function identifyToolCard(target, messageItem) {
    const root = messageItem.querySelector('.md-content');
    if (!root?.contains(target)) return null;
    // Nested rendered tool data is not a distinct editable card.
    let card = target?.closest?.(SELECTOR);
    if (!card || !root.contains(card)) return null;
    for (let outer = card.parentElement?.closest(SELECTOR); outer && root.contains(outer); outer = outer.parentElement?.closest(SELECTOR)) card = outer;
    const { vcpToolCallId, vcpToolResultHash, vcpToolRequestHash, vcpLegacyNoteHash } = card.dataset;
    if (vcpToolCallId) return { kind: 'fc', key: vcpToolCallId };
    if (vcpToolResultHash) return { kind: 'result', key: vcpToolResultHash };
    if (vcpToolRequestHash) return { kind: 'request', key: vcpToolRequestHash };
    return vcpLegacyNoteHash ? { kind: 'legacy-note', key: vcpLegacyNoteHash } : null;
}

export function toolCardRevision(message) {
    return JSON.stringify([message?.content, message?.assistantSegments, message?.updatedAt]);
}

export function removeToolCard(message, { kind, key }, hash) {
    if (message.role !== 'assistant') return null;
    const segments = message.assistantSegments;
    const text = typeof message.content === 'string' ? message.content : message.content?.text;
    if (typeof text !== 'string') return null;
    const structured = Array.isArray(segments);
    if (structured && segments.map(s => s?.content ?? '').join('') !== text) return null;

    if (kind === 'fc') {
        if (!structured) return null;
        const hits = [];
        segments.forEach((segment, i) => {
            if (!Array.isArray(segment?.tool_calls)) return;
            segment.tool_calls.forEach((call, j) => { if (call?.id === key) hits.push([i, j]); });
        });
        if (hits.length !== 1) return null;
        const [i, j] = hits[0];
        const next = segments.slice();
        const { tool_calls, ...rest } = next[i];
        const calls = tool_calls.filter((_, index) => index !== j);
        if (calls.length) next[i] = { ...rest, tool_calls: calls };
        else if (Object.keys(rest).length) next[i] = rest;
        else next.splice(i, 1);
        return { ...message, assistantSegments: next };
    }

    const hits = [];
    const add = (start, end, raw) => { if (hash(raw) === key) hits.push({ start, end }); };
    if (kind === 'result') {
        const batches = collectToolBatchRanges(text);
        for (const { start, end } of collectClosedToolResultRanges(text)) {
            add(start, end, text.slice(start, end));
        }
        if (hits.length !== 1 || batches.some(batch => !batch.closed && hits[0].start >= batch.start)
            || findToolResultEnd(text, hits[0].start) !== hits[0].end) return null;
    } else if (kind === 'request' || kind === 'legacy-note') {
        const requests = [];
        replaceToolRequestBlocks(text, (_raw, body, start, end) => {
            if (kind === 'request') add(start, end, body);
            else requests.push({ start, end });
        });
        if (kind === 'legacy-note') {
            const data = collectToolDataRanges(text);
            const protectedRanges = [...data, ...requests, ...collectCodeDomainsOutsideToolResults(text, data)];
            for (const match of text.matchAll(/<<<DailyNoteStart>>>[\s\S]*?<<<DailyNoteEnd>>>/g)) {
                const end = match.index + match[0].length;
                if (!protectedRanges.some(r => match.index < r.end && end > r.start)) add(match.index, end, match[0]);
            }
        }
    }
    if (hits.length !== 1) return null;
    const { start, end } = hits[0];
    const cut = (source, offset) => source.slice(0, start - offset) + source.slice(end - offset);
    const newText = cut(text, 0);
    const content = typeof message.content === 'string' ? newText : { ...message.content, text: newText };
    if (!structured) return { ...message, content };
    let offset = 0;
    for (const [i, segment] of segments.entries()) {
        if (typeof segment?.content !== 'string') continue;
        const nextOffset = offset + segment.content.length;
        if (start >= offset && end <= nextOffset) {
            const next = segments.slice();
            next[i] = { ...segment, content: cut(segment.content, offset) };
            return { ...message, content, assistantSegments: next };
        }
        offset = nextOffset;
    }
    return null;
}
