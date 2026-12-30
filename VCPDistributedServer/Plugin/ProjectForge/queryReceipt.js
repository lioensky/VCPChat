'use strict';

function parseFormat(value = 'auto') {
    if (!['auto', 'md', 'json', 'compact'].includes(value)) throw new Error('Query format 仅支持 auto / md / json / compact');
    return value;
}

const { fence, columns, compound, field, searchWindows } = require('./queryViews');
const list = x => Array.isArray(x) ? x : [];
const label = x => String(x ?? '?').replace(/[\r\n]/g, ' ');
function inline(value) {
    const text = label(value);
    const ticks = '`'.repeat((text.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length + 1), 1));
    return ticks + ' ' + text + ' ' + ticks;
}
const pos = x => x ? `${label(x.file ?? x.path)}:${label(x.line)}` : '—';
const json = x => JSON.stringify(x);

function present(kind, v, compact, adaptive) {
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
        if (v.coverage==='direct-members') {
            row(`${v.field} · direct-members · ${list(v.impacts).length} · truncated=${v.truncated} · ambiguous=${v.ambiguous}`);
            for(const i of list(v.impacts)) row(`L${i.read.line} · linked=${i.linked} · presence=${i.presence} · sameSource=${i.sameSource} · stop=${i.reason || i.stop?.reason || '-'}`);
            break;
        }
        row(`${v.field ?? '未定位字段'} · presence=${v.presence} · ${v.evidence ?? ''}`);
        row(`消费 ${pos(v.consumer)} ← 来源 ${pos(v.source)} · stop=${json(v.stop ?? null)}`);
        for (const x of list(v.crossings)) row(`IPC static candidate ${json(x.channel)} · ${x.direction} · ${x.call.path}:${x.call.line} → ${x.handler.path}:${x.handler.line} · ${x.mapping}`);
        if (v.bridgeGap) row(`IPC stop=${json(v.bridgeGap.reason)} · ${json(v.bridgeGap.channel ?? null)}`);
        if(v.bridgeGap?.forwards) {
            const {candidates,gaps}=v.bridgeGap.forwards;
            row(`条件转发候选 ${candidates.length}（未确认跨界）· gaps=${json(gaps)}`);
            for(const c of candidates)row(`${c.method} → ${c.global}.${c.api} · ${c.call.path}:${c.call.line} · 参数索引=${c.index??'?'} · 条件=${c.when.map(w=>w.path+':'+w.line+'='+w.truth).join(',')} · 实参分支=${c.argument?.branches?.length||0}`);
        }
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
        if (adaptive && v.length && (kind === 'search' || kind === 'files')) {
            const body = kind === 'search' ? searchWindows(v) : columns(v) || json(v);
            if (!body) return null;
            out.push(body);
            break;
        }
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
        const adaptive = format === 'auto' || format === 'compact';
        let text;
        if (adaptive && ((!root && !parts?.length) || root === 'refs')) {
            const body = compound(value, raw);
            if (body) {
                const view = root ? '### Query · q.refs\n' + body : body;
                if (Buffer.byteLength(view) <= budget) return view;
            }
        }
        if (typeof value === 'string') text = fence(value, /^diff --git /.test(value) ? 'diff' : '');
        else if (root) text = present(root, value, format === 'compact', adaptive);
        else if (Array.isArray(parts) && parts.length) {
            const kinds = new Map(parts);
            text = Object.entries(value).map(([k, v]) => '#### ' + inline(k) + '\n' +
                (present(kinds.get(k), v, format === 'compact', adaptive) || (adaptive && field(v)) || fence(json(v), 'json'))).join('\n\n');
        }
        if (!text && format === 'md') text = fence(JSON.stringify(value, null, 2), 'json');
        if (text && Buffer.byteLength(text) <= budget) return text;
    } catch { /* Presentation must never turn a completed write into an apparent failure. */ }
    return raw;
}
// Recognize a deliberately small, inert subset of already executed JS. Never
// evaluate user code or re-read VM objects. Whitespace is trivia; strings are
// indivisible. No computed access, calls in arguments, spread or assignments.
function boundSearchView(code, frame, read, hints, budget, projected) {
    if (!frame || code.length > 4096) return null;
    const token = /\s+|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"|[a-zA-Z_$][\w$]*|\d+|./gs;
    const terms = code.match(token).filter(s => !/^\s/.test(s));
    let i = 0;
    function eat(s) {
        if (terms[i] !== s) return false;
        i++;
        return true;
    }
    const name = () => /^[a-zA-Z_$][\w$]{0,127}$/.test(terms[i] || '') && terms[i++];
    const bindings = new Map();
    const used = new Set();
    function call() {
        if (!eat('await') || !eat('q') || !eat('.')) return null;
        const op = name();
        if ((op !== 'read' && op !== 'search') || used.has(op) || !eat('(')) return null;
        // Only literal arguments, plain option keys and primitive values.
        while (!eat(')')) {
            const t = terms[i++];
            if (!t || !(/^(?:[{},:]|\d+|true|false|null)$/.test(t) ||
                (t.length >= 2 && /^['"]/.test(t)) || (/^[a-zA-Z_$][\w$]*$/.test(t) && terms[i] === ':'))) return null;
        }
        used.add(op);
        return op;
    }
    while (eat('const')) {
        const id = name();
        if (!id || id === 'q' || bindings.has(id) || !eat('=')) return null;
        const op = call();
        if (!op || !eat(';')) return null;
        bindings.set(id, op);
    }
    if (!eat('return') || !used.has('search')) return null;
    const fields = new Map();
    if (eat('{')) {
        while (!eat('}')) {
            const key = name();
            if (!key || fields.has(key) || ['__proto__','_truncated','hint','shownItems','shownBytes','totalBytes'].includes(key)) return null;
            let op = bindings.get(key);
            if (eat(':')) op = terms[i] === 'await' ? call() : bindings.get(name());
            if (eat('.')) {
                if (op !== 'search' || !eat('meta')) return null;
                op = 'meta';
            }
            if (!op || [...fields.values()].includes(op)) return null;
            fields.set(key, op);
            if (terms[i] !== '}' && !eat(',')) return null;
        }
        if (hints.parts?.length !== 1 || hints.parts[0][1] !== 'search' || fields.get(hints.parts[0][0]) !== 'search') return null;
    } else if (bindings.get(name()) !== 'search' || hints.root !== 'search') return null;
    eat(';');
    if (i !== terms.length || used.has('read') !== (typeof read === 'string')) return null;
    const {value, $coverage: meta} = frame;
    if (used.has('read') && ![...fields.values()].includes('read')) return null;
    const head = searchHeading(value.length, meta, 'search');
    if (!fields.size) {
        const body = searchWindows(value, budget - Buffer.byteLength(head));
        return body ? head + body : null;
    }
    // Count sections before joining: a failed candidate need not copy the whole source.
    const sections = [];
    let slot;
    for (const [k, op] of fields) {
        sections.push(json(k) + ':\n');
        if (op === 'search') slot = sections.length;
        sections.push(op === 'search' ? '' : op === 'meta' ? json(meta) : field(read) || json(read), '\n');
    }
    sections.pop();
    const size = sections.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
    if (size >= budget) return null;
    const body = searchWindows(value, budget - size - Buffer.byteLength(head));
    if (body === null) return null;
    if (body !== undefined) {
        sections[slot] = body;
        sections.unshift(head);
        return sections.join('');
    }

    // Only a proven read/search pair can replace the partial JSON. The worker
    // keeps a prefix of the hit array. Never trade any of it for an index.
    const kept = projected?.[hints.parts[0][0]];
    if (!used.has('read') || !Array.isArray(kept) || !kept.length || kept.length >= value.length) return null;
    const prefix = searchWindows(value.slice(0, kept.length));
    if (!prefix) return null;
    const tail = [];
    for (let j = kept.length; j < value.length; j++) {
        const {path, line} = value[j];
        if (tail.at(-1)?.[0] !== path) tail.push([path, []]);
        tail.at(-1)[1].push(line);
    }
    const {totalBytes, shownBytes, shownItems, hint} = projected;
    const partial = '### Query · q.search · coverage=' + meta.coverage + ' ' + json(meta.reasons) +
        ' · 前 ' + kept.length + '/' + value.length + ' 条含正文，余下仅路径和行号；原始 JSON ' +
        json({_truncated:true, totalBytes, shownBytes, shownItems, hint}) + '\n';
    const index = '\n仅定位 [path, lines]：' + json(tail);
    if (Buffer.byteLength(partial) + size + Buffer.byteLength(prefix) + Buffer.byteLength(index) > budget) return null;
    sections.splice(slot, 1, prefix, index);
    sections.unshift(partial);
    return sections.join('');
}

function searchHeading(count, meta, op) {
    return '### Query · q.' + op + ' · ' + count + (op === 'refs' ? ' usages' : ' 条') +
        ' · coverage=' + meta.coverage + ' ' + json(meta.reasons) + ' · 原始 JSON 已截断，本次返回值已全部展开\n';
}

function searchHeader(count, meta, body, budget, op = 'search') {
    const head = searchHeading(count, meta, op);
    return Buffer.byteLength(head) + Buffer.byteLength(body) <= budget ? head + body : null;
}
// Only a single direct call can use the pre-projection RPC. Outside quoted
// strings allow one pair of parentheses and simple argument tokens: no
// chaining, callbacks, comments, templates or additional statements.
function directView(code, op, frame, wire, budget) {
    if (code.length > 4096 || wire.length > budget * 3 || wire.length <= budget / 3) return null;
    const direct = /^\s*return[ \t]+(?:await\s+)?q\.(files|search|refs)\s*\((?:[\w\s,:{}-]|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*")*\)\s*;?\s*$/u.exec(code);
    if (direct?.[1] !== op) return null;
    const bytes = Buffer.byteLength(wire);
    if (bytes <= budget || bytes > budget * 3) return null;
    const { value, $coverage: meta } = frame;
    const body = op === 'refs' ? compound(value, wire) : op === 'files' ? columns(value) : searchWindows(value);
    if (!body) return null;
    return searchHeader(op === 'refs' ? value.usages?.length : value.length, meta, body, budget, op);
}

// Build from the host RPC before the VM flattens calls. Never retain the input,
// never publish partial rows, and leave the machine-readable value untouched.
function callerLocations(v, budget) {
    const { files, target, totalCalls, truncated, meta } = v;
    if (!totalCalls || totalCalls > budget / 6 || !target?.file || !target.symbol) return null;
    const lines = [];
    const add = text => {
        budget -= Buffer.byteLength(text) + 1;
        if (budget < 0) return false;
        lines.push(text);
        return true;
    };
    if (!add(`### Query · q.unitCallers · ${inline(target.file + '#' + target.symbol)}`) ||
        !add(`${totalCalls} 个静态候选 · ${files.length} 文件 · truncated=${truncated} · coverage=${meta?.coverage ?? 'unknown'}`) ||
        !add('定位视图：行号:起止字节 [start,end)；原始 JSON 已截断，参数与片段未展开。')) return null;
    let count = 0;
    for (const f of files) {
        if (!add('#### ' + inline(f.path + ' @' + f.version))) return null;
        let last;
        for (const c of f.calls) {
            const key = json([c.callee, c.matchKind, c.resolution, c.evidence]);
            if (last !== key && !add(inline(key))) return null;
            last = key;
            if (!add(`- ${c.line}:${c.start}–${c.end}`)) return null;
            count++;
        }
    }
    return count === totalCalls ? lines.join('\n') : null;
}
module.exports = { parseFormat, renderQuery, callerLocations, directView, boundSearchView };
