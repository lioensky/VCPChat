'use strict';

// Host only. Inputs are bounded JSON, never live VM objects. An ambiguous shape
// or a conflicting source line declines the view; the caller keeps its JSON.
const json = JSON.stringify;
const shorter = (s, raw) => s && Buffer.byteLength(s) < Buffer.byteLength(raw) ? s : null;

function fenceTicks(text) {
    if (!text.includes('```')) return '```';
    return '`'.repeat(text.match(/`+/g).reduce((n, s) => Math.max(n, s.length + 1), 3));
}

function fence(text, lang = '') {
    const ticks = fenceTicks(text);
    return `${ticks}${lang}\n${text}\n${ticks}`;
}

// Positional records with explicit field names. No sorting, implicit nulls,
// implicit constants or special treatment of user-defined object keys.
function columns(rows) {
    if (!Array.isArray(rows) || rows.length < 3 || !rows[0] || typeof rows[0] !== 'object') return null;
    const keys = Object.keys(rows[0]);
    if (!keys.length || keys.length > 32) return null;
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
        const fields = Object.keys(row);
        if (fields.length !== keys.length || fields.some((k, i) => k !== keys[i] || (row[k] !== null && typeof row[k] === 'object'))) return null;
    }
    const hasPath = keys.includes('path') && rows.every(r => typeof r.path === 'string');
    const alias = hasPath && keys.includes('file') && rows.every(r => r.file === r.path);
    const fields = alias ? keys.filter(k => k !== 'file') : keys;
    const fixed = rows.length < 8 ? [] : fields.filter(k => k !== 'path' && rows.every(r => r[k] === rows[0][k]));
    const names = fixed.length ? fields.filter(k => !fixed.includes(k)) : fields;
    if (!names.length) return null;
    let base = '';
    if (hasPath) {
        const first = rows[0].path;
        let n = first.length;
        for (const r of rows) {
            let i = 0;
            while (i < n && first[i] === r.path[i]) i++;
            n = i;
        }
        base = first.slice(0, n);
        if (!rows.every(r => r.path === base)) base = base.slice(0, base.lastIndexOf('/') + 1);
    }
    const header = `columns=${json(names)}` + (base ? ` pathPrefix=${json(base)}` : '') + (alias ? ' file=path' : '') +
        (fixed.length ? ' fixed=' + json(Object.fromEntries(fixed.map(k => [k, rows[0][k]]))) : '');
    return header + '\n' + rows.map(r => json(names.map(k => k === 'path' && base ? r.path.slice(base.length) : r[k]))).join('\n');
}

// One field per section; the delimiter newline never consumes a source newline.
// Printable scalar values excluding C0/C1 and lone surrogates. Allow tabs;
// only a multiline field can also contain LF or CRLF.
const unsafeText = /[^\t\n\r\u0020-\u007e\u00a0-\ud7ff\ue000-\u{10ffff}]|\r(?!\n)/u;
const unsafeLine = /[^\t\u0020-\u007e\u00a0-\ud7ff\ue000-\u{10ffff}]/u;
function field(value) {
    if (typeof value === 'string' && value.length >= 256 && value.includes('\n') &&
        !unsafeText.test(value)) return fence(value);
    return columns(value);
}

function compound(value, raw) {
    if (!value || typeof value !== 'object') return null;
    if (Array.isArray(value)) return shorter(columns(value), raw);
    const keys = Object.keys(value);
    if (keys.length > 64 || !keys.some(k => Array.isArray(value[k]) || typeof value[k] === 'string' && value[k].length >= 256)) return null;
    let changed = false;
    const sections = keys.map(k => {
        const v = value[k];
        const literal = json(v);
        const display = shorter(field(v), literal);
        if (display) changed = true;
        return json(k) + (display ? ':\n' + display : ': ' + literal);
    });
    return changed ? shorter(sections.join('\n'), raw) : null;
}

// Each hit retains its inclusive window. A missing context is distinct from
// an empty array. Only merge within one contiguous file group in one result.
// null means invalid, undefined means over budget. Keep validating even after overflow.
function searchWindows(rows, budget = Infinity) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const out = [];
    let path, lines, hits, previous;
    function flush() {
        if (!lines || budget < 0) return;
        const heading = (out.length ? '\n#### ' : '#### ') + json(path) + '\n';
        budget -= Buffer.byteLength(heading);
        let ticks = '```';
        out.push(heading, ticks);
        const slot = out.length - 1;
        for (const n of [...lines.keys()].sort((a,b) => a - b)) {
            const text = lines.get(n);
            const delimiter = fenceTicks(text);
            if (delimiter.length > ticks.length) ticks = delimiter;
            const mark = hits.get(n) ?? ' ';
            const number = String(n);
            // newline + mark + ' L' + decimal number + ' | ' + source
            budget -= 6 + mark.length + number.length + Buffer.byteLength(text);
            if (budget < 0) return;
            out.push('\n', mark, ' L', number, ' | ', text);
        }
        budget -= ticks.length * 2 + 1;
        out[slot] = ticks;
        out.push('\n', ticks);
    }
    for (const row of rows) {
        if (!row || !Object.hasOwn(row, 'path') || !Object.hasOwn(row, 'line') || !Object.hasOwn(row, 'text')) return null;
        const {path: file, line, text, context} = row;
        const contextual = Array.isArray(context);
        if (typeof file !== 'string' || !file || !Number.isSafeInteger(line) || line < 1 || typeof text !== 'string' ||
            unsafeLine.test(text) || Object.keys(row).length !== (contextual ? 4 : 3)) return null;
        if (file !== path) {
            flush();
            path = file;
            previous = 0;
            lines = new Map();
            hits = new Map();
        }
        if (line <= previous || (lines.has(line) && lines.get(line) !== text)) return null;
        previous = line;
        lines.set(line, text);
        let lo = line, hi = line, last = 0;
        if (contextual) for (const entry of context) {
            const sep = typeof entry === 'string' ? entry.indexOf(': ') : -1;
            if (sep <= 0 || sep > 16 || unsafeLine.test(entry)) return null;
            const key = entry.slice(0, sep), n = Number(key);
            if (!Number.isSafeInteger(n) || String(n) !== key || n <= last || n === line) return null;
            const source = entry.slice(sep + 2);
            if (lines.has(n) && lines.get(n) !== source) return null;
            lines.set(n, source);
            lo = Math.min(n, lo);
            hi = Math.max(n, hi);
            last = n;
        }
        if (contextual && hi - lo !== context.length) return null;
        hits.set(line, contextual ? `>[${lo}:${hi}]` : '>');
    }
    flush();
    return budget < 0 ? undefined : out.join('');
}

module.exports = { fence, columns, compound, field, searchWindows };
