'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const VERSION = 1;
const stamp = s => [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const stat = async p => stamp(await fs.stat(p, { bigint: true }));
const HTML_TAG_RE = /<\/?(?:div|span|p|h[1-6]|section|article|header|footer|aside|nav|main|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col|form|fieldset|legend|label|input|button|select|option|textarea|details|summary|dialog|pre|code|blockquote|hr|br|a|em|strong|b|i|u|s|small|sub|sup|mark|del|ins|kbd|samp|var|cite|q|abbr|time|figure|figcaption|picture|source|audio|video|track|canvas|iframe)\b[^>]*>/gi;
const TOOL_BLOCK_RE = /<{3}\[TOOL_REQUEST\]>{3}([\s\S]*?)<{3}\[END_TOOL_REQUEST\]>{3}/g;
const TOOL_NAME_RE = /tool_name:\s*\u300c\u59cb\u300d([^\u300c\u300d]+)\u300c\u672b\u300d/;
function stripRichMarkup(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    if (!raw.includes('<') && !raw.includes('TOOL_REQUEST')) return raw;
    return raw
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
        .replace(TOOL_BLOCK_RE, (_all, body) => {
            const m = body.match(TOOL_NAME_RE);
            return m ? `工具调用：${m[1]}` : '工具调用';
        })
        .replace(HTML_TAG_RE, ' ');
}
function attachmentPreview(attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return '';
    const parts = [];
    for (const att of attachments) {
        const file = att?._fileManagerData;
        const name = file?.name || att?.name;
        const extracted = file?.extractedText || att?.extractedText;
        if (typeof extracted === 'string' && extracted.trim()) {
            parts.push(`${name ? `[附件: ${name}] ` : ''}${extracted.trim().slice(0, 240)}`);
        } else if (typeof name === 'string' && name.trim()) {
            parts.push(`[附件: ${name.trim()}]`);
        }
    }
    return parts.join('\n');
}
function preview(content) {
    const raw = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(x => typeof x?.text === 'string').map(x => x.text).join('\n') : content?.text;
    if (typeof raw !== 'string') return '';
    const text = stripRichMarkup(raw);
    return Array.from(text.trimStart().slice(0, 2048).split(/\n\s*\n/u).slice(0, 2).map(p => p.replace(/\s+/gu, ' ').trim()).filter(Boolean).join('\n')).slice(0, 220).join('');
}
function toolText(calls) {
    return Array.isArray(calls) ? calls.map(c => `工具调用：${c?.function?.name || '工具'}`).join('、') : '';
}
function project(history, previous = []) {
    const byId = new Map(previous.filter(r => r?.id != null).map(r => [r.id, r]));
    if (!Array.isArray(history)) throw new TypeError('Invalid topic history');
    return history.flatMap((m, i) => {
        if (!m || m.isThinking || !['user','assistant'].includes(m.role)) return [];
        const id = m.id ?? m.messageId ?? null;
        const rawHead = typeof m.content === 'string' ? stripRichMarkup(m.content).trimStart() : '';
        const head = (rawHead || attachmentPreview(m.attachments).trimStart()).slice(0, 256);
        const old = byId.get(id);
        // Short exact inputs or a matching prefix: minor changes beyond the prefix may wait.
        let text;
        if (head && old?.head === head && old.role === m.role) {
            text = old.text;
        } else {
            text = preview(m.content);
            if (!text && Array.isArray(m.assistantSegments)) text = preview(m.assistantSegments.map(s => preview(s?.content) || toolText(s?.tool_calls)).filter(Boolean).join('\n'));
            if (!text && m.role === 'assistant') text = preview(toolText(m.tool_calls));
            const attText = preview(attachmentPreview(m.attachments));
            if (attText && text.length < 40) text = preview(text ? `${text}\n${attText}` : attText);
        }
        const speakerId = m.role === 'assistant' && typeof m.agentId === 'string' ? m.agentId : null;
        return [{ id, index: i, role: m.role, speaker: m.name ?? m.agentName ?? null, speakerId, text, head }];
    });
}
async function publish(historyPath, source, rows) {
    const dest = path.join(path.dirname(historyPath), 'outline.json');
    const tmp = `${dest}.${randomUUID()}.tmp`;
    const doc = { version: VERSION, source, rows };
    try {
        await fs.writeFile(tmp, JSON.stringify(doc), { flag: 'wx' });
        if (await stat(historyPath) !== source) throw Object.assign(new Error('History changed during outline generation'), { code: 'OUTLINE_STALE' });
        await fs.rename(tmp, dest);
        return doc;
    } finally { await fs.unlink(tmp).catch(() => {}); }
}
async function inspectCache(historyPath) {
    try {
        const doc = JSON.parse(await fs.readFile(path.join(path.dirname(historyPath), 'outline.json'), 'utf8'));
        if (doc?.version === VERSION && typeof doc.source === 'string' && Array.isArray(doc.rows)
            && doc.rows.every(row => row && ['user', 'assistant'].includes(row.role)
                && Number.isSafeInteger(row.index) && row.index >= 0 && typeof row.text === 'string')) {
            return { doc };
        }
        return { status: 'invalid' };
    } catch (error) {
        if (error.code === 'ENOENT') return { status: 'missing' };
        if (error instanceof SyntaxError) return { status: 'invalid' };
        throw error;
    }
}
async function cached(historyPath) {
    return (await inspectCache(historyPath)).doc ?? null;
}
// Read-only inventory: never open history contents or rebuild an outline.
async function inspect(historyPath) {
    let source;
    try { source = await stat(historyPath); }
    catch (error) {
        if (error.code === 'ENOENT') return { status: 'history-missing', doc: null };
        throw error;
    }
    const { status, doc } = await inspectCache(historyPath);
    if (!doc) return { status, doc: null };
    if (doc.source !== source) return { status: 'stale', doc };
    return { status: doc.rows.some(row => row.text.trim()) ? 'ready' : 'empty', doc };
}
async function snapshot(historyPath) {
    const source = await stat(historyPath);
    const doc = await cached(historyPath);
    return doc ? { ...doc, stale: doc.source !== source } : null;
}
async function readOutline(historyPath) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const source = await stat(historyPath);
        const doc = await cached(historyPath);
        if (doc?.source === source) return doc;
        const history = JSON.parse(await fs.readFile(historyPath, 'utf8'));
        try { return await publish(historyPath, source, project(history, doc?.rows)); }
        catch (e) { if (e.code !== 'OUTLINE_STALE' || attempt === 2) throw e; }
    }
}
module.exports = { project, stat, publish, cached, inspect, snapshot, readOutline };