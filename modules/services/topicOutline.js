'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const VERSION = 1;
const stamp = s => [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const stat = async p => stamp(await fs.stat(p, { bigint: true }));
function preview(content) {
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(x => typeof x?.text === 'string').map(x => x.text).join('\n') : content?.text;
    if (typeof text !== 'string') return '';
    return Array.from(text.trimStart().slice(0, 2048).split(/\n\s*\n/u).slice(0, 2).map(p => p.replace(/\s+/gu, ' ').trim()).join('\n')).slice(0, 220).join('');
}
function project(history, previous = []) {
    const byId = new Map(previous.filter(r => r?.id != null).map(r => [r.id, r]));
    if (!Array.isArray(history)) throw new TypeError('Invalid topic history');
    return history.flatMap((m, i) => {
        if (!m || m.isThinking || !['user','assistant'].includes(m.role)) return [];
        const id = m.id ?? m.messageId ?? null;
        const head = typeof m.content === 'string' ? m.content.trimStart().slice(0, 256) : '';
        const old = byId.get(id);
        // Short exact inputs or a matching prefix: minor changes beyond the prefix may wait.
        let text = head && old?.head === head && old.role === m.role ? old.text : preview(m.content);
        if (!text && Array.isArray(m.assistantSegments)) text = preview(m.assistantSegments.map(s => preview(s?.content) || (Array.isArray(s?.tool_calls) ? s.tool_calls.map(c => `工具调用：${c?.function?.name || '工具'}`).join('、') : '')).filter(Boolean).join('\n'));
        return [{ id, index: i, role: m.role, speaker: m.name ?? m.agentName ?? null, text, head }];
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
async function cached(historyPath) {
    try {
        const doc = JSON.parse(await fs.readFile(path.join(path.dirname(historyPath), 'outline.json'), 'utf8'));
        if (doc?.version === VERSION && Array.isArray(doc.rows)) return doc;
    } catch (e) { if (!(e instanceof SyntaxError) && e.code !== 'ENOENT') throw e; }
    return null;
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
module.exports = { project, stat, publish, cached, snapshot, readOutline };