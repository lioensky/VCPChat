'use strict';

// Per-query AST node side table for q.unit / q.unitCallers.
// Only registers opaque node handles and source byte snapshots;
// edit plan compilation & preview verification live in ./editPlan.js.
const { createHash } = require('node:crypto');
const { compileStagedPlan, verifyPreparedPreview } = require('./editPlan');

const MAX_SNIPPET_CONTEXT = 5;
const MAX_NODE_SPAN_LINES = 5;
const MAX_SNIPPET_LINE_CHARS = 240;
const MAX_SNIPPET_CHARS = 800;

function parseSnippetOption(value, callerName = 'q.unit') {
    if (value === undefined || value === null || value === false) return null;
    if (value === true) return 1;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        return Math.min(MAX_SNIPPET_CONTEXT, value);
    }
    const err = new Error(`${callerName}: snippet must be a boolean or non-negative integer`);
    err.code = 'QUERY_INVALID_ARG';
    throw err;
}

function buildLineIndex(bytes) {
    const starts = [0];
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0x0A) starts.push(i + 1);
    }
    // Trailing LF creates an empty sentinel slot after EOF; keep line count matching real lines.
    const lineCount = bytes.length > 0 && bytes[bytes.length - 1] === 0x0A
        ? starts.length - 1
        : starts.length;
    return { bytes, starts, lineCount: Math.max(1, lineCount) };
}

function byteOffsetToLine(index, byteOffset) {
    const { starts, lineCount, bytes } = index;
    const clamped = Math.max(0, Math.min(bytes.length, byteOffset));
    let lo = 0;
    let hi = lineCount - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= clamped) lo = mid;
        else hi = mid - 1;
    }
    return lo + 1;
}

function decodeLineSlice(index, lineNo, focusByte) {
    const { bytes, starts, lineCount } = index;
    if (lineNo < 1 || lineNo > lineCount) return '';
    let s = starts[lineNo - 1];
    let e = lineNo < starts.length ? starts[lineNo] : bytes.length;
    if (e > s && bytes[e - 1] === 0x0A) e -= 1;
    if (e > s && bytes[e - 1] === 0x0D) e -= 1;
    if (lineNo === 1 && e - s >= 3 && bytes[s] === 0xEF && bytes[s + 1] === 0xBB && bytes[s + 2] === 0xBF) {
        s += 3;
    }
    const lineByteLen = e - s;
    if (lineByteLen <= 0) return '';

    // For minified mega-lines, slice a bounded byte window centered around the hit offset before UTF-8 decode.
    if (lineByteLen > MAX_SNIPPET_LINE_CHARS * 4) {
        const halfBytes = MAX_SNIPPET_LINE_CHARS * 2;
        const anchor = Number.isSafeInteger(focusByte) && focusByte >= s && focusByte <= e ? focusByte : s;
        let ws = Math.max(s, anchor - halfBytes);
        let we = Math.min(e, ws + halfBytes * 2);
        if (we === e) ws = Math.max(s, e - halfBytes * 2);
        // Align to UTF-8 codepoint boundaries (skip continuation bytes 10xxxxxx).
        while (ws < we && (bytes[ws] & 0xC0) === 0x80) ws += 1;
        while (we > ws && we < e && (bytes[we] & 0xC0) === 0x80) we -= 1;
        const decoded = bytes.subarray(ws, we).toString('utf8');
        if (decoded.length <= MAX_SNIPPET_LINE_CHARS) {
            return `${ws > s ? '…' : ''}${decoded}${we < e ? '…' : ''}`;
        }
        const focusChars = bytes.subarray(ws, anchor).toString('utf8').length;
        const half = Math.floor(MAX_SNIPPET_LINE_CHARS / 2);
        let cs = Math.max(0, focusChars - half);
        let ce = Math.min(decoded.length, cs + MAX_SNIPPET_LINE_CHARS);
        if (ce === decoded.length) cs = Math.max(0, decoded.length - MAX_SNIPPET_LINE_CHARS);
        return `${ws > s || cs > 0 ? '…' : ''}${decoded.slice(cs, ce)}${we < e || ce < decoded.length ? '…' : ''}`;
    }

    const full = bytes.subarray(s, e).toString('utf8');
    if (full.length <= MAX_SNIPPET_LINE_CHARS) return full;
    if (Number.isSafeInteger(focusByte) && focusByte >= s && focusByte <= e) {
        const focusChars = bytes.subarray(s, focusByte).toString('utf8').length;
        const half = Math.floor(MAX_SNIPPET_LINE_CHARS / 2);
        let cs = Math.max(0, focusChars - half);
        let ce = Math.min(full.length, cs + MAX_SNIPPET_LINE_CHARS);
        if (ce === full.length) cs = Math.max(0, full.length - MAX_SNIPPET_LINE_CHARS);
        return `${cs > 0 ? '…' : ''}${full.slice(cs, ce)}${ce < full.length ? '…' : ''}`;
    }
    return `${full.slice(0, MAX_SNIPPET_LINE_CHARS)}…`;
}

function extractNodeSnippet(index, { line, start, end }, contextLines) {
    if (!index || !index.bytes.length) return '';
    const hasStart = Number.isSafeInteger(start) && start >= 0 && start <= index.bytes.length;
    const hasEnd = Number.isSafeInteger(end) && end > (hasStart ? start : -1) && end <= index.bytes.length;
    let coreStart = hasStart ? byteOffsetToLine(index, start) : (Number.isSafeInteger(line) ? line : 1);
    let coreEnd = hasEnd ? byteOffsetToLine(index, Math.max(start, end - 1)) : coreStart;
    coreStart = Math.max(1, Math.min(index.lineCount, coreStart));
    coreEnd = Math.max(coreStart, Math.min(index.lineCount, coreEnd));

    let omittedLines = 0;
    if (coreEnd - coreStart + 1 > MAX_NODE_SPAN_LINES) {
        const cappedEnd = coreStart + MAX_NODE_SPAN_LINES - 1;
        omittedLines = coreEnd - cappedEnd;
        coreEnd = cappedEnd;
    }

    const focusByte = hasStart ? start : null;
    const formatLine = (ln, focus = null) => `${ln} | ${decodeLineSlice(index, ln, focus)}`;

    // Value hierarchy: hit anchor (coreStart) > remaining core span > near context > far context.
    // Expanding contextLines must never evict lines already visible at smaller contextLines.
    let anchorLine = formatLine(coreStart, focusByte);
    if (anchorLine.length > MAX_SNIPPET_CHARS) {
        return `${anchorLine.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
    }
    const coreLines = [anchorLine];
    let usedChars = anchorLine.length;

    const suffixFor = (omitted) => (omitted > 0 ? `… (+${omitted} lines)` : '');
    let totalOmitted = omittedLines;
    const minReservedForOmitted = omittedLines > 0 ? 1 + suffixFor(omittedLines).length : 0;

    for (let ln = coreStart + 1; ln <= coreEnd; ln++) {
        const text = formatLine(ln);
        const remainingCoreAfter = coreEnd - ln;
        const nextOmitted = omittedLines + remainingCoreAfter;
        const reserveIfStopAfterThis = nextOmitted > 0 ? 1 + suffixFor(nextOmitted).length : 0;
        const reserveCurrent = remainingCoreAfter === 0 ? minReservedForOmitted : reserveIfStopAfterThis;
        if (usedChars + 1 + text.length + reserveCurrent > MAX_SNIPPET_CHARS) {
            totalOmitted = omittedLines + (coreEnd - ln + 1);
            break;
        }
        coreLines.push(text);
        usedChars += 1 + text.length;
    }

    const tailMarker = suffixFor(totalOmitted);
    if (tailMarker && usedChars + 1 + tailMarker.length <= MAX_SNIPPET_CHARS) {
        usedChars += 1 + tailMarker.length;
    }

    const beforeLines = [];
    const afterLines = [];
    let beforeOpen = contextLines > 0;
    let afterOpen = contextLines > 0 && totalOmitted === 0;

    for (let dist = 1; dist <= contextLines && (beforeOpen || afterOpen); dist++) {
        if (beforeOpen) {
            const ln = coreStart - dist;
            if (ln < 1) {
                beforeOpen = false;
            } else {
                const text = formatLine(ln);
                if (usedChars + 1 + text.length <= MAX_SNIPPET_CHARS) {
                    beforeLines.push(text);
                    usedChars += 1 + text.length;
                } else {
                    beforeOpen = false;
                }
            }
        }
        if (afterOpen) {
            const ln = coreEnd + dist;
            if (ln > index.lineCount) {
                afterOpen = false;
            } else {
                const text = formatLine(ln);
                if (usedChars + 1 + text.length <= MAX_SNIPPET_CHARS) {
                    afterLines.push(text);
                    usedChars += 1 + text.length;
                } else {
                    afterOpen = false;
                }
            }
        }
    }

    const outLines = [];
    for (let i = beforeLines.length - 1; i >= 0; i--) outLines.push(beforeLines[i]);
    for (const lineText of coreLines) outLines.push(lineText);
    for (const lineText of afterLines) outLines.push(lineText);
    if (tailMarker) {
        const joined = outLines.join('\n');
        if (joined.length + 1 + tailMarker.length <= MAX_SNIPPET_CHARS) {
            return `${joined}\n${tailMarker}`;
        }
        return joined;
    }
    return outLines.join('\n');
}

function attachUnitSnippets(file, table, contextLines) {
    if (contextLines === null || contextLines === undefined) return;
    const index = file.lineIndex || (file.lineIndex = buildLineIndex(file.bytes));
    if (table.def) {
        const defEnd = Number.isSafeInteger(table.def.paramListEnd) && table.def.paramListEnd >= table.def.start
            ? table.def.paramListEnd
            : table.def.start;
        table.def.snippet = extractNodeSnippet(index, {
            line: table.def.line,
            start: table.def.start,
            end: defEnd > table.def.start ? defEnd : undefined,
        }, contextLines);
    }
    for (const call of table.calls || []) {
        call.snippet = extractNodeSnippet(index, call, contextLines);
    }
    for (const binding of table.bindings || []) {
        for (const w of binding.writes || []) {
            const val = w.value;
            const hasValSpan = val && Number.isSafeInteger(val.start) && Number.isSafeInteger(val.end);
            const writeStartLine = Number.isSafeInteger(w.line) ? w.line : (hasValSpan ? byteOffsetToLine(index, val.start) : 1);
            const writeEndLine = hasValSpan ? Math.max(writeStartLine, byteOffsetToLine(index, Math.max(val.start, val.end - 1))) : writeStartLine;
            const syntheticStart = index.starts[Math.max(0, Math.min(index.lineCount - 1, writeStartLine - 1))];
            const syntheticEnd = writeEndLine > writeStartLine
                ? val.end
                : (hasValSpan ? val.end : undefined);
            w.snippet = extractNodeSnippet(index, {
                line: writeStartLine,
                start: hasValSpan && byteOffsetToLine(index, val.start) === writeStartLine ? val.start : syntheticStart,
                end: syntheticEnd,
            }, contextLines);
        }
    }
    for (const row of controlAndReturnNodes(table)) {
        row.snippet = extractNodeSnippet(index, row, contextLines);
    }
}

function* controlAndReturnNodes(table) {
    yield* table.returns || [];
    yield* table.throws || [];
    for (const branch of table.branches || []) {
        if (branch.condition) yield branch.condition;
        yield branch;
    }
}

function attachCallSnippets(file, calls, contextLines) {
    if (contextLines === null || contextLines === undefined) return;
    const index = file.lineIndex || (file.lineIndex = buildLineIndex(file.bytes));
    for (const call of calls || []) {
        call.snippet = extractNodeSnippet(index, call, contextLines);
    }
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = msg => { throw new Error(`q.unit: ${msg}`); };

function createUnitStore() {
    const nodes = new Map();
    const files = new Map();
    let serial = 0;

    function ensureFile(path, bytes) {
        const version = sha(bytes);
        let file = files.get(path);
        if (file && file.version !== version) fail('stale snapshot: ' + path);
        if (!file) {
            file = { path, bytes, version };
            files.set(path, file);
        }
        return file;
    }

    function bindHandles(file, bytes, handles) {
        if (nodes.size + handles.length > 32768) fail('node budget exceeded');
        for (const n of handles) {
            const { start, end } = n;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > bytes.length) fail('invalid node range');
            n.handle = ++serial;
            const meta = { file, start, end };
            if (Array.isArray(n.args)) {
                meta.argc = n.args.length;
                meta.argListEnd = Number.isSafeInteger(n.argListEnd) ? n.argListEnd : end;
                meta.comma = Boolean(n.trailingComma);
            }
            if (Array.isArray(n.params) && Number.isSafeInteger(n.paramListEnd)) {
                meta.paramc = n.params.length;
                meta.paramListEnd = n.paramListEnd;
                meta.paramComma = Boolean(n.paramsTrailingComma);
            }
            nodes.set(serial, meta);
        }
    }

    function register(path, bytes, table, opts = {}) {
        const file = ensureFile(path, bytes);
        const handles = [];
        for (const call of table.calls || []) handles.push(call, ...(call.args || []));
        for (const b of table.bindings || []) for (const w of b.writes || []) if (w.value) handles.push(w.value);
        handles.push(...controlAndReturnNodes(table));
        if (table.def) handles.push(table.def, ...(table.def.params || []));
        bindHandles(file, bytes, handles);
        attachUnitSnippets(file, table, opts?.snippetContext ?? null);
        return { ...table, path, version: file.version };
    }

    function registerCalls(path, bytes, calls, opts = {}) {
        const file = ensureFile(path, bytes);
        const list = Array.isArray(calls) ? calls : [];
        const handles = [];
        for (const call of list) handles.push(call, ...(call.args || []));
        bindHandles(file, bytes, handles);
        attachCallSnippets(file, list, opts?.snippetContext ?? null);
        return { path, version: file.version, calls: list };
    }

    const get = handle => nodes.get(handle);
    const compile = staged => compileStagedPlan(staged, { resolveNode: get });

    return {
        register,
        registerCalls,

        get,
        compile,
        clear() {
            nodes.clear();
            files.clear();
        },
    };
}

function verifyUnitPreview(plan, results) {
    return verifyPreparedPreview(plan, results);
}

module.exports = {
    createUnitStore,
    verifyUnitPreview,
    parseSnippetOption,
    buildLineIndex,
    extractNodeSnippet,
    MAX_SNIPPET_CONTEXT,
    MAX_NODE_SPAN_LINES,
    MAX_SNIPPET_LINE_CHARS,
    MAX_SNIPPET_CHARS,
};
