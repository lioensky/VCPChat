/*
 * Message floor projection aligned with VCPDistributedServer/Plugin/TopicMemo/TopicMemo.js
 * (lines 218-287: extractRawEntryContent, stripIndependentNoticeShell, prepareTurns).
 *
 * Intentionally does NOT inspect assistantSegments so floor numbers match TopicMemo
 * (real history may contain completed tool-call-only assistant entries without content).
 * Also excludes transient isPendingStream entries while streaming is still in flight.
 */

export const MESSAGE_FLOOR_ATTR = 'data-vcp-message-floor';
export const MESSAGE_FLOOR_TARGET_SELECTOR = ':scope > .details-and-bubble-wrapper > .name-time-block > .sender-name';

const TOOL_PAYLOAD_RE = /^\s*<!--\s*VCP_TOOL_PAYLOAD\s*-->/;
const INDEPENDENT_NOTICE_RE = /^[ \t]*\[系统通知\][ \t]*\r?\n[\s\S]*?^[ \t]*\[系统通知结束\][ \t]*(?=\r?\n|$)(?:\r?\n)?/gm;

const floorMapCache = new WeakMap();

export function extractRawEntryContent(entry) {
    if (typeof entry?.content === 'string') return entry.content;
    if (Array.isArray(entry?.content)) {
        return entry.content
            .map((part) => {
                if (part?.type === 'text' && typeof part.text === 'string') return part.text;
                if (part?.type === 'image_url') {
                    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
                    if (url && !/^data:/i.test(url)) return `[图片: ${url}]`;
                }
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    if (entry?.content && typeof entry.content === 'object') {
        return typeof entry.content.text === 'string' ? entry.content.text : '';
    }
    return '';
}

export function stripIndependentNoticeShell(text, role) {
    if (role !== 'user' || typeof text !== 'string' || !text.includes('[系统通知]')) return text;
    return text.replace(INDEPENDENT_NOTICE_RE, '');
}

export function isFloorCountableEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (!entry.role || entry.isThinking === true || entry.isPendingStream === true) return false;
    if (entry.content === undefined && !Array.isArray(entry.attachments)) return false;
    const raw = extractRawEntryContent(entry);
    const hasAttachments = Array.isArray(entry.attachments) && entry.attachments.length > 0;
    if (TOOL_PAYLOAD_RE.test(raw) && !hasAttachments) return false;
    const strippedNotice = stripIndependentNoticeShell(raw, entry.role).trim();
    return Boolean(strippedNotice || hasAttachments);
}

function normalizeMessageIdKey(id) {
    if (id === undefined || id === null) return '';
    return String(id);
}

/**
 * Pure computation with WeakMap memoization keyed by history array identity.
 * Any historyRef.set([...]) creates a new array reference and automatically invalidates.
 * Uses first-wins semantics to match messageRenderer's reuse of the first mounted DOM node.
 */
export function computeFloorMap(history) {
    if (!Array.isArray(history) || history.length === 0) return new Map();
    const cached = floorMapCache.get(history);
    if (cached) return cached;

    const map = new Map();
    let seq = 0;
    for (let i = 0; i < history.length; i++) {
        const entry = history[i];
        if (!isFloorCountableEntry(entry)) continue;
        seq += 1;
        const key = normalizeMessageIdKey(entry.id);
        if (key !== '' && !map.has(key)) {
            map.set(key, seq);
        }
    }
    floorMapCache.set(history, map);
    return map;
}

export function applyMessageFloor(messageItem, messageId, floorMap) {
    if (!messageItem?.querySelector) return false;
    const sender = messageItem.querySelector(MESSAGE_FLOOR_TARGET_SELECTOR);
    if (!sender?.setAttribute || !sender?.removeAttribute) return false;
    const key = normalizeMessageIdKey(messageId);
    const floor = key !== '' && floorMap instanceof Map ? floorMap.get(key) : undefined;
    if (Number.isInteger(floor) && floor > 0) {
        const next = String(floor);
        if (sender.getAttribute(MESSAGE_FLOOR_ATTR) === next) return false;
        sender.setAttribute(MESSAGE_FLOOR_ATTR, next);
        return true;
    }
    if (!sender.hasAttribute?.(MESSAGE_FLOOR_ATTR)) return false;
    sender.removeAttribute(MESSAGE_FLOOR_ATTR);
    return true;
}

export function projectFloorNumbers(root, historyOrMap) {
    if (!root?.querySelectorAll) return 0;
    const floorMap = historyOrMap instanceof Map ? historyOrMap : computeFloorMap(historyOrMap);
    const items = root.querySelectorAll('.message-item');
    let changed = 0;
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (applyMessageFloor(item, item.dataset?.messageId, floorMap)) changed += 1;
    }
    return changed;
}
