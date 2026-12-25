'use strict';

/**
 * Strip Markdown fenced code blocks, inline code spans, VCP tool request/result blocks,
 * HTML comments, and C-style block comments so literal `@AgentName` examples inside code
 * or tool payloads do not accidentally trigger group-chat mentions.
 */
function stripNonMentionRegions(rawText) {
    if (typeof rawText !== 'string' || !rawText) return '';

    // 1. Strip line-based Markdown fenced code blocks (``` or ~~~), including unclosed trailing fences.
    const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
    const keptLines = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    for (const line of lines) {
        if (!inFence) {
            const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
            if (openMatch) {
                const fence = openMatch[1];
                const char = fence[0];
                const info = openMatch[2] || '';
                // CommonMark rule: backtick info strings cannot contain backticks (that's inline code).
                if (char !== '`' || !info.includes('`')) {
                    inFence = true;
                    fenceChar = char;
                    fenceLen = fence.length;
                    keptLines.push(' ');
                    continue;
                }
            }
            keptLines.push(line);
        } else {
            const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
            if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
            keptLines.push(' ');
        }
    }

    return keptLines
        .join('\n')
        // 2. Strip VCP tool request & tool result blocks
        .replace(/<<<\[TOOL_REQUEST\]>>>[\s\S]*?<<<\[END_TOOL_REQUEST\]>>>/g, ' ')
        .replace(/【工具返回批次开始[\s\S]*?【工具返回批次结束[^】\n]*】/g, ' ')
        // 3. Strip HTML and C-style block comments
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        // 4. Strip inline backtick code spans (`...` or ``...``)
        .replace(/(`+)([^\n]*?)\1/g, ' ');
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract explicitly mentioned member IDs (`@memberName` or `@memberId`) from user text,
 * ignoring `@` tokens inside code blocks, inline code, tool blocks, or comments,
 * enforcing identifier boundaries, and preserving first-appearance order.
 */
function detectMentionedAgentIds(text, members) {
    if (typeof text !== 'string' || !text.trim()) return [];
    if (!Array.isArray(members) || members.length === 0) return [];

    const cleaned = stripNonMentionRegions(text);
    if (!cleaned.trim()) return [];

    const lowerCleaned = cleaned.toLowerCase();
    const hits = [];

    for (const member of members) {
        if (!member || !member.id) continue;
        const name = String(member.name || '').trim().toLowerCase();
        const id = String(member.id).trim().toLowerCase();

        const findIndex = (needle) => {
            if (!needle) return -1;
            const esc = escapeRegExp(needle);
            const re = new RegExp(`(?:^|[^a-zA-Z0-9_\u4e00-\u9fa5])@${esc}(?:$|[^a-zA-Z0-9_\u4e00-\u9fa5])`, 'i');
            const m = re.exec(lowerCleaned);
            return m ? m.index : -1;
        };

        const idxName = findIndex(name);
        const idxId = findIndex(id);
        const best = (idxName >= 0 && idxId >= 0) ? Math.min(idxName, idxId) : Math.max(idxName, idxId);
        if (best >= 0) {
            hits.push({ id: member.id, index: best });
        }
    }

    hits.sort((a, b) => a.index - b.index);
    const seen = new Set();
    return hits.map(item => item.id).filter(id => !seen.has(id) && seen.add(id));
}

module.exports = {
    stripNonMentionRegions,
    detectMentionedAgentIds
};
