'use strict';

function parseFormat(value = 'auto') {
    if (!['auto', 'md', 'json', 'compact'].includes(value)) throw new Error('Query format 仅支持 auto / md / json / compact');
    return value;
}

function fence(text, lang = '') {
    const ticks = '`'.repeat((text.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length + 1), 3));
    return `${ticks}${lang}\n${text}\n${ticks}`;
}
const list = x => Array.isArray(x) ? x : [];
const label = x => String(x ?? '?').replace(/[\r\n]/g, ' ');
function inline(value) {
    const text = label(value);
    const ticks = '`'.repeat((text.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length + 1), 1));
    return ticks + ' ' + text + ' ' + ticks;
}
const pos = x => x ? `${label(x.file ?? x.path)}:${label(x.line)}` : '—';
const json = x => JSON.stringify(x);

function present(kind, v, compact) {
    const out = [`### Query · q.${kind}`];
    const row = (text, obj) => {
        out.push('- ' + inline(text));
        if (obj?.snippet && !compact) out.push(fence(obj.snippet));
    };
    let lastPath;
    const group = path => {
        if (path && path !== lastPath) out.push('#### ' + inline(path));
        lastPath = path;
    };
    switch (kind) {
    case 'slice':
        row(`${v.field} · presence=${v.presence} · ${v.evidence ?? ''}`);
        row(`消费 ${pos(v.consumer)} ← 来源 ${pos(v.source)} · stop=${json(v.stop ?? null)}`);
        if (!compact) for (const [op, span] of list(v.trace)) row(op + ' ' + pos(span) + ' [' + span.start + ',' + span.end + ')');
        if (v.stats) row(`steps=${v.stats.steps} · disk_reads=${v.stats.disk_reads}`);
        break;
    case 'unit':
        row(`${v.path} · ${v.def?.name ?? 'module'} · 参数 ${list(v.def?.params).map(p => p.name ?? p.text ?? json(p)).join(', ')}`, v.def);
        for (const k of ['bindings', 'imports', 'exports']) if (list(v[k]).length) row(`${k}: ${v[k].map(b => b.name ?? b.local ?? json(b)).join(', ')}`);
        for (const b of list(v.bindings)) for (const w of list(b.writes)) row(`L${w.line ?? w.value?.line ?? '?'} 写入 ${b.name}`, w);
        for (const k of ['calls', 'returns']) for (const c of list(v[k])) row(`L${c.line ?? '?'} ${k} ${c.callee ?? c.name ?? c.text ?? ''}`, c);
        break;
    case 'unitCallers': {
        const calls = list(v.calls);
        const target = calls[0]?.target;
        const shared = target?.file && target.symbol && calls.every(c => c.target?.file === target.file && c.target.symbol === target.symbol);
        if (shared) out[0] += ' · ' + inline(target.file + '#' + target.symbol);
        row(`${calls.length} 个静态候选 · ${list(v.files).length} 文件 · truncated=${v.truncated ?? 'unknown'}`);
        let block;
        const flush = () => {
            if (block) out.push(fence(block.lines.map((s,i) => (block.hits.has(block.start+i) ? '> ' : '  ') + s).join('\n')));
            block = null;
        };
        for (const c of calls) {
            const path = c.path ?? c.file;
            const lines = !compact && c.snippet ? c.snippet.split(/\r?\n/) : [];
            const start = Number(lines[0]?.match(/^\s*(\d+)\s*\|/)?.[1]);
            const valid = path && start && lines.every((s,i) => Number(s.match(/^\s*(\d+)\s*\|/)?.[1]) === start+i);
            const offset = start - block?.start;
            if (!valid || path !== lastPath || !(offset >= 0 && offset <= block.lines.length && lines.every((s,i) => offset+i >= block.lines.length || block.lines[offset+i] === s))) flush();
            const first = path !== lastPath;
            lastPath = path;
            const dest = shared ? '' : ` → ${c.target?.file}#${c.target?.symbol}`;
            row(`${first || !path ? pos(c) : 'L'+c.line} ${c.callee}${dest} · ${c.resolution} · ${list(c.evidence).join(', ')}`);
            if (!valid) { if (lines.length) out.push(fence(c.snippet)); continue; }
            if (!block) block = {start, lines, hits:new Set()};
            else block.lines.push(...lines.slice(block.lines.length-offset));
            block.hits.add(Number(c.line));
        }
        flush();
        break;
    }
    case 'stagedEdits':
        row(`暂存计划 · ${v.count} 步 · ${list(v.files).join(', ')}`);
        for (const e of list(v.edits)) {
            row([e.index + 1, e.path, e.action ?? e.op].join(' · '));
            if (!compact) out.push(fence(json(e), 'json'));
        }
        break;
    case 'files': case 'symbols': case 'outline': case 'search': case 'history':
        if (!Array.isArray(v)) return null;
        for (const x of v) {
            if (typeof x === 'string') row(x);
            else if (kind === 'files' && x.path) row(x.path);
            else if (kind === 'history') row([x.createdAt,x.batch,x.node,x.actor,x.op,x.path,'+' + x.added,'-' + x.removed,x.reason].join(' '));
            else if (kind === 'search') { group(x.path); row('L' + x.line + ' ' + x.text); }
            else {
                group(x.path);
                const name = x.qualifiedName ?? x.name;
                const sig = !compact && x.signature?.trim().replace(/\s*\{$/, '');
                const prefix = !sig ? `${x.kind} ${name}` : name && name !== x.name ? `${name} · ` : '';
                row(`L${x.startLine}–${x.endLine} ${prefix}${sig || ''}`);
            }
        }
        if (!v.length) out.push('无返回条目');
        break;
    case 'diff':
        for (const x of Array.isArray(v) ? v : [v]) {
            const {patch, ...meta} = x;
            out.push(fence(json(meta), 'json'));
            if (patch) out.push(fence(patch, 'diff'));
        }
        break;
    case 'graph': case 'refs':
        for (const [key, data] of Object.entries(v)) {
            out.push('#### ' + inline(key));
            if (typeof data === 'string') out.push(fence(data, kind === 'diff' ? 'diff' : ''));
            else for (const x of Array.isArray(data) ? data : [data]) row(json(x));
        }
        break;
    default: return null;
    }
    for (const key of ['warnings', 'diagnostics', 'error', 'stopReason']) if (v[key]) out.push(fence(json(v[key]), 'json'));
    return out.join('\n');
}

// Presentation hints never participate in editing, permissions or the value returned to API consumers.
function renderQuery(value, format, hints, budget = 16384) {
    const raw = json(value);
    if (format === 'json' || value?._truncated || raw?.includes('"_truncated":true')) return raw;
    try {
        const { root, parts } = hints || {};
        let text;
        if (typeof value === 'string') text = fence(value, /^diff --git /.test(value) ? 'diff' : '');
        else if (root) text = present(root, value, format === 'compact');
        else if (Array.isArray(parts) && parts.length) {
            const kinds = new Map(parts);
            text = Object.entries(value).map(([k, v]) => '#### ' + inline(k) + '\n' +
                (present(kinds.get(k), v, format === 'compact') || fence(json(v), 'json'))).join('\n\n');
        }
        if (!text && format === 'md') text = fence(JSON.stringify(value, null, 2), 'json');
        if (text && Buffer.byteLength(text) <= budget) return text;
    } catch { /* Presentation must never turn a completed write into an apparent failure. */ }
    return raw;
}
module.exports = { parseFormat, renderQuery };
