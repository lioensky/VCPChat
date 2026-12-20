'use strict';

/**
 * ProjectForge query primitives.
 *
 * createPrimitives({ root, indexer, signal, limits }) resolves to a frozen
 * object with nine enumerable methods:
 *   files, outline, symbols, refs, graph, read, search, history, diff
 *
 * The returned q.graph() value is deliberately plain JSON. queryWorker.cjs
 * rebuilds depsOf()/rdepsOf()/files()/ipc() on the worker side; keeping the
 * host result serializable makes the RPC boundary explicit and testable.
 */

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const linkGraph = require('./linkGraph');
const { scanWorkspace, DEFAULT_IGNORED_DIRS } = require('../../../modules/services/workspaceIndex.js');

const DEFAULT_LIMITS = Object.freeze({
    maxPrimitiveSteps: 256,
    maxFiles: 5000,
    maxSearchResults: 50,
    maxContextLines: 20,
    maxFileBytes: 512 * 1024,
    maxTotalBytes: 24 * 1024 * 1024,
    maxSearchFileBytes: 1024 * 1024,
    maxSearchBytes: 256 * 1024 * 1024,
    maxSearchLineChars: 1000,
    maxSearchScanBytes: 24 * 1024 * 1024,
    maxSearchFiles: 5000,
    searchBudgetMs: 8000,
    maxAstFileBytes: 8 * 1024 * 1024,
    maxSymbolResults: 200,
    preloadTimeoutMs: 5000,
});

const SEARCH_BATCH_SIZE = 4;
const WALK_STAT_CONCURRENCY = 32;
const NATIVE_MAX_FILES = 50000;
const SEARCH_TEXT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SEARCH_TEXT_CACHE_SINGLE_MAX_BYTES = 512 * 1024;

function hasLimitValue(value) {
    return value !== undefined && value !== null && value !== '';
}

function clipSearchLine(line, matchIndex, maxChars) {
    if (!maxChars || line.length <= maxChars) return line;
    const lead = Math.min(200, Math.floor(maxChars * 0.25));
    const safeIdx = Number.isInteger(matchIndex) && matchIndex >= 0 ? matchIndex : 0;
    const start = Math.max(0, Math.min(safeIdx - lead, line.length - maxChars));
    const end = Math.min(line.length, start + maxChars);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < line.length ? '…' : '';
    return `${prefix}${line.slice(start, end)}${suffix} ⟪整行 ${line.length} 字符，已截取匹配窗口⟫`;
}

function clipContextLine(line, maxChars) {
    if (!maxChars || line.length <= maxChars) return line;
    return `${line.slice(0, maxChars)}…`;
}

const FILE_ENTRY_STRING_METHODS = Object.freeze([
    'startsWith', 'endsWith', 'includes', 'split', 'slice', 'substring',
    'substr', 'replace', 'replaceAll', 'match', 'matchAll', 'search',
    'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
    'indexOf', 'lastIndexOf', 'charAt', 'charCodeAt', 'at',
    'padStart', 'padEnd', 'localeCompare', 'concat',
]);

function unwrapPathArg(value) {
    if (value && typeof value === 'object' && typeof value.path === 'string') {
        return value.path;
    }
    return value;
}

function decorateFileEntry(item) {
    const entry = {
        path: String(item && item.path != null ? item.path : ''),
        size: Number(item && item.size) || 0,
    };
    const descriptors = {
        toString: { value() { return this.path; }, enumerable: false, configurable: true },
        valueOf: { value() { return this.path; }, enumerable: false, configurable: true },
        [Symbol.toPrimitive]: { value() { return this.path; }, enumerable: false, configurable: true },
    };
    for (const method of FILE_ENTRY_STRING_METHODS) {
        if (typeof String.prototype[method] === 'function') {
            descriptors[method] = {
                value(...args) { return String.prototype[method].apply(this.path, args); },
                enumerable: false,
                configurable: true,
            };
        }
    }
    return Object.defineProperties(entry, descriptors);
}

function formatBytesHuman(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${Math.round(n)} B`;
}

function toPosixRel(value) {
    return String(value == null ? '' : value)
        .replace(/\\/g, '/')
        .replace(/^\.\//, '');
}

function inside(child, parent) {
    const rel = path.relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function escapesRoot(rel) {
    return rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel);
}

function isSafeNativeRel(rel, realRoot) {
    if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
    if (escapesRoot(rel) || /^[A-Za-z]:/.test(rel)) return false;
    if (rel.split('/').some(seg => seg === '..')) return false;
    return inside(path.resolve(realRoot, rel), realRoot);
}

function positiveInt(value, fallback, min = 1) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.floor(n));
}

function clampInt(value, fallback, min, max) {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

function firstDefined(...values) {
    for (const value of values) {
        if (value !== undefined && value !== null) return value;
    }
    return undefined;
}

function normalizeLimits(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const maxFileBytes = positiveInt(source.maxFileBytes, DEFAULT_LIMITS.maxFileBytes, 1);
    const maxTotalBytes = positiveInt(source.maxTotalBytes, DEFAULT_LIMITS.maxTotalBytes, 1);
    const maxSearchFileBytes = hasLimitValue(source.maxSearchFileBytes)
        ? positiveInt(source.maxSearchFileBytes, DEFAULT_LIMITS.maxSearchFileBytes, 1)
        : (hasLimitValue(source.maxFileBytes) ? maxFileBytes : DEFAULT_LIMITS.maxSearchFileBytes);
    const maxSearchBytes = hasLimitValue(source.maxSearchBytes)
        ? positiveInt(source.maxSearchBytes, DEFAULT_LIMITS.maxSearchBytes, 1)
        : DEFAULT_LIMITS.maxSearchBytes;
    const maxSearchLineChars = positiveInt(source.maxSearchLineChars, DEFAULT_LIMITS.maxSearchLineChars, 80);
    return Object.freeze({
        maxPrimitiveSteps: positiveInt(source.maxPrimitiveSteps, DEFAULT_LIMITS.maxPrimitiveSteps, 1),
        maxFiles: positiveInt(source.maxFiles, DEFAULT_LIMITS.maxFiles, 1),
        maxSearchResults: positiveInt(source.maxSearchResults, DEFAULT_LIMITS.maxSearchResults, 1),
        maxContextLines: positiveInt(source.maxContextLines, DEFAULT_LIMITS.maxContextLines, 0),
        maxFileBytes,
        maxTotalBytes,
        maxSearchFileBytes,
        maxSearchBytes,
        maxSearchLineChars,
        maxSearchScanBytes: positiveInt(source.maxSearchScanBytes, DEFAULT_LIMITS.maxSearchScanBytes, 1),
        maxSearchFiles: positiveInt(source.maxSearchFiles, DEFAULT_LIMITS.maxSearchFiles, 1),
        searchBudgetMs: positiveInt(source.searchBudgetMs, DEFAULT_LIMITS.searchBudgetMs, 1),
        maxAstFileBytes: positiveInt(source.maxAstFileBytes, DEFAULT_LIMITS.maxAstFileBytes, 1),
        maxSymbolResults: positiveInt(source.maxSymbolResults, DEFAULT_LIMITS.maxSymbolResults, 1),
        preloadTimeoutMs: positiveInt(source.preloadTimeoutMs, DEFAULT_LIMITS.preloadTimeoutMs, 1),
    });
}

function splitGlobPatterns(glob) {
    const text = String(glob || '').trim();
    if (!text) return [];
    const parts = [];
    let depth = 0;
    let current = '';
    for (const ch of text) {
        if (ch === '{') depth += 1;
        else if (ch === '}' && depth > 0) depth -= 1;
        if (ch === ',' && depth === 0) {
            if (current.trim()) parts.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

const GLOB_BRACE_DEPTH_LIMIT = 8;
const GLOB_REGEX_CACHE_LIMIT = 512;
const GLOB_WILDCARD_LIMIT = 32;
const globRegexCache = new Map();

/** 找到与 open 处 `{` 按深度配对的 `}`；未闭合返回 -1。 */
function findClosingBrace(text, open) {
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}' && depth > 0) {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/** 按深度为 0 的逗号切分花括号备选项。 */
function splitBraceAlternatives(text) {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const ch of text) {
        if (ch === '{') depth += 1;
        else if (ch === '}' && depth > 0) depth -= 1;
        if (ch === ',' && depth === 0) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts;
}

function compileGlobSegment(cleanGlob, depth = 0) {
    const tokens = [];
    for (let i = 0; i < cleanGlob.length; i++) {
        const ch = cleanGlob[i];
        if (ch === '{' && depth < GLOB_BRACE_DEPTH_LIMIT) {
            const close = findClosingBrace(cleanGlob, i);
            if (close !== -1) {
                tokens.push(['branch', splitBraceAlternatives(cleanGlob.slice(i + 1, close))
                    .map(part => compileGlobSegment(part.trim(), depth + 1))]);
                i = close;
                continue;
            }
        }
        if (ch === '*' && cleanGlob[i + 1] === '*') {
            i++;
            if (cleanGlob[i + 1] === '/') {
                i++;
                while (cleanGlob.slice(i + 1, i + 4) === '**/') i += 3;
                tokens.push(['prefix']);
            } else tokens.push(['any']);
        } else if (ch === '*') tokens.push(['star']);
        else if (ch === '?') tokens.push(['one']);
        else tokens.push(['literal', ch]);
    }
    return tokens;
}

function compileGlob(cleanGlob) {
    let matcher = globRegexCache.get(cleanGlob);
    if (!matcher) {
        const tokens = compileGlobSegment(cleanGlob);
        matcher = { test(text) {
            const n = text.length;
            const end = new Uint8Array(n + 1);
            end[n] = 1;
            function evaluate(parts, next) {
                for (let k = parts.length - 1; k >= 0; k--) {
                    const [kind, detail] = parts[k];
                    const row = new Uint8Array(n + 1);
                    if (kind === 'branch') {
                        for (const branch of detail) {
                            const result = evaluate(branch, next);
                            for (let i = 0; i <= n; i++) row[i] |= result[i];
                        }
                    } else {
                        let suffixSlash = false;
                        row[n] = (kind === 'prefix' || kind === 'star' || kind === 'any') ? next[n] : 0;
                        for (let i = n - 1; i >= 0; i--) {
                            const ch = text[i];
                            const dot = ch !== '\n' && ch !== '\r' && ch !== '\u2028' && ch !== '\u2029';
                            if (kind === 'prefix') {
                                row[i] = next[i] || (dot && suffixSlash);
                                suffixSlash = (ch === '/' && next[i + 1]) || (dot && suffixSlash);
                            } else if (kind === 'star' || kind === 'any') {
                                row[i] = next[i] || ((kind === 'star' ? ch !== '/' : dot) && row[i + 1]);
                            } else if (kind === 'one' ? ch !== '/' : ch.toUpperCase() === detail.toUpperCase() && (ch.charCodeAt(0) < 128) === (detail.charCodeAt(0) < 128)) {
                                row[i] = next[i + 1];
                            }
                        }
                    }
                    next = row;
                }
                return next;
            }
            return evaluate(tokens, end)[0] === 1;
        } };
        if (globRegexCache.size >= GLOB_REGEX_CACHE_LIMIT) globRegexCache.clear();
        globRegexCache.set(cleanGlob, matcher);
    }
    return matcher;
}

function matchSimpleGlob(relPath, glob) {
    if (glob === undefined || glob === null) return true;
    if (typeof glob !== 'string') throw new Error('glob must be a string');
    const cleanGlob = glob.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!cleanGlob || cleanGlob === '*' || cleanGlob === '**/*') return true;
    let regex;
    try {
        // 宿主是单线程 Node：病态 glob 的正则回溯会堵住全部请求，宁可快速报错。
        if (cleanGlob.split('*').length - 1 > GLOB_WILDCARD_LIMIT) {
            throw new Error(`too many wildcards (limit ${GLOB_WILDCARD_LIMIT})`);
        }
        regex = compileGlob(cleanGlob);
    } catch (error) {
        // 报错点名原始 glob，而不是把编译后的正则甩给调用方。
        throw new Error(`invalid glob "${glob}": ${error.message}`);
    }
    return regex.test(toPosixRel(relPath));
}

function matchGlobList(relPath, glob) {
    if (glob === undefined || glob === null) return true;
    if (typeof glob !== 'string') throw new Error('glob must be a string');
    const patterns = splitGlobPatterns(glob);
    if (patterns.length === 0) return true;
    return patterns.some((pattern) => matchSimpleGlob(relPath, pattern));
}

// 搜索语义：不含 "/" 的模式按文件名匹配（"*.js" 覆盖所有子目录），含 "/" 的模式按完整相对路径匹配。
function matchSearchGlobList(relPath, glob) {
    if (glob === undefined || glob === null) return true;
    if (typeof glob !== 'string') throw new Error('glob must be a string');
    const patterns = splitGlobPatterns(glob);
    if (patterns.length === 0) return true;
    return patterns.some((pattern) => {
        const normalized = pattern.trim().replace(/\\/g, '/');
        return normalized.includes('/')
            ? matchSimpleGlob(relPath, pattern)
            : matchSimpleGlob(path.posix.basename(toPosixRel(relPath)), pattern);
    });
}

function escapeRegExpText(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function projectSymbol(symbol) {
    const source = symbol && typeof symbol === 'object' ? symbol : {};
    const projected = {
        name: source.name || '',
        qualifiedName: source.qualified || source.qualifiedName || source.name || '',
        kind: source.kind || 'unknown',
        startLine: Number(source.start ?? source.startLine) || 0,
        endLine: Number(source.end ?? source.endLine) || 0,
    };
    if (source.signature) projected.signature = source.signature;
    return projected;
}

function truncateLinePrefixUtf8(str, maxBytes) {
    const s = String(str == null ? '' : str);
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
        else hi = mid - 1;
    }
    if (lo > 0) {
        const code = s.charCodeAt(lo - 1);
        if (code >= 0xD800 && code <= 0xDBFF) lo -= 1;
    }
    return s.slice(0, lo);
}

function truncateLineTailUtf8(str, maxBytes) {
    const s = String(str == null ? '' : str);
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (Buffer.byteLength(s.slice(mid), 'utf8') <= maxBytes) hi = mid;
        else lo = mid + 1;
    }
    if (lo < s.length) {
        const code = s.charCodeAt(lo);
        if (code >= 0xDC00 && code <= 0xDFFF) lo += 1;
    }
    return s.slice(lo);
}

function truncateSnippetToBytes(lines, maxBytes) {
    const kept = [];
    let bytes = 0;
    let truncated = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const lineBytes = Buffer.byteLength(line, 'utf8');
        const nextBytes = (kept.length > 0 ? bytes + 1 : 0) + lineBytes;
        if (nextBytes > maxBytes) {
            if (kept.length === 0) {
                const prefix = truncateLinePrefixUtf8(line, maxBytes);
                kept.push(prefix);
                bytes = Buffer.byteLength(prefix, 'utf8');
            }
            truncated = true;
            break;
        }
        kept.push(line);
        bytes = nextBytes;
    }
    return {
        text: kept.join('\n'),
        keptLines: kept.length,
        totalLines: lines.length,
        truncated,
        bytes,
    };
}

async function readTailLines(absPath, displayPath, count, maxBytes, signal, onWarning) {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
        throw new Error(`q.read: "${displayPath}" is not a regular file`);
    }
    if (stat.size === 0) {
        if (typeof onWarning === 'function') {
            onWarning(`q.read("${displayPath}:tail:${count}"): 文件为空 (0 行)，已返回空串`);
        }
        return { text: '', bytes: 0 };
    }
    const stream = fsSync.createReadStream(absPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const tail = [];
    let tailBytes = 0;
    let totalLines = 0;
    let truncatedByBytes = false;
    try {
        for await (const line of rl) {
            if (signal && signal.aborted) throw new Error('QUERY_ABORTED: q.read 已被取消');
            totalLines += 1;
            const lineBytes = Buffer.byteLength(line, 'utf8');
            tail.push({ line, bytes: lineBytes });
            tailBytes += (tail.length > 1 ? 1 : 0) + lineBytes;
            while (tail.length > count) {
                const dropped = tail.shift();
                tailBytes -= dropped.bytes + (tail.length > 0 ? 1 : 0);
            }
            while (tail.length > 1 && tailBytes > maxBytes) {
                const dropped = tail.shift();
                tailBytes -= dropped.bytes + (tail.length > 0 ? 1 : 0);
                truncatedByBytes = true;
            }
        }
    } finally {
        rl.close();
        stream.destroy();
    }
    if (totalLines === 0) {
        if (typeof onWarning === 'function') {
            onWarning(`q.read("${displayPath}:tail:${count}"): 文件为空 (0 行)，已返回空串`);
        }
        return { text: '', bytes: 0 };
    }
    if (tail.length === 1 && tail[0].bytes > maxBytes) {
        const clipped = truncateLineTailUtf8(tail[0].line, maxBytes);
        const clippedBytes = Buffer.byteLength(clipped, 'utf8');
        if (typeof onWarning === 'function') {
            onWarning(`q.read("${displayPath}:tail:${count}"): 尾部切片超过单次上限 (${maxBytes} 字节)，已截断保留 L${totalLines} 末尾 ${clippedBytes} 字节`);
        }
        return { text: clipped, bytes: clippedBytes };
    }
    if (truncatedByBytes && typeof onWarning === 'function') {
        const fromLine = totalLines - tail.length + 1;
        onWarning(`q.read("${displayPath}:tail:${count}"): 尾部切片超过单次上限 (${maxBytes} 字节)，已截断保留末尾 ${tail.length} 行 (L${fromLine}-${totalLines})`);
    }
    const text = tail.map((item) => item.line).join('\n');
    return { text, bytes: Buffer.byteLength(text, 'utf8') };
}

async function readLineRange(absPath, displayPath, startLine, endLine, maxBytes, signal, onWarning) {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) {
        throw new Error(`q.read: "${displayPath}" is not a regular file`);
    }
    if (stat.size === 0) {
        if (typeof onWarning === 'function') {
            onWarning(`q.read("${displayPath}:${startLine}-${endLine}"): 文件为空 (0 行)，已返回空串`);
        }
        return { text: '', bytes: 0 };
    }

    const stream = fsSync.createReadStream(absPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const collected = [];
    let lineNo = 0;
    let bytes = 0;
    let truncatedByBytes = false;
    try {
        for await (const line of rl) {
            if (signal && signal.aborted) throw new Error('QUERY_ABORTED: q.read 已被取消');
            lineNo += 1;
            if (lineNo >= startLine && lineNo <= endLine) {
                const lineBytes = Buffer.byteLength(line, 'utf8');
                const nextBytes = (collected.length > 0 ? bytes + 1 : 0) + lineBytes;
                if (nextBytes > maxBytes) {
                    if (collected.length === 0) {
                        const prefix = truncateLinePrefixUtf8(line, maxBytes);
                        collected.push(prefix);
                        bytes = Buffer.byteLength(prefix, 'utf8');
                    }
                    truncatedByBytes = true;
                    break;
                }
                bytes = nextBytes;
                collected.push(line);
            }
            if (lineNo > endLine) break;
        }
    } finally {
        rl.close();
        stream.destroy();
    }
    if (truncatedByBytes) {
        if (typeof onWarning === 'function') {
            const lastKept = startLine + Math.max(0, collected.length - 1);
            onWarning(`q.read("${displayPath}:${startLine}-${endLine}"): 切片超过单次上限 (${maxBytes} 字节)，已截断返回第 ${startLine}-${lastKept} 行`);
        }
        return { text: collected.join('\n'), bytes };
    }
    if (lineNo === 0 || startLine > lineNo) {
        if (typeof onWarning === 'function') {
            onWarning(lineNo === 0
                ? `q.read("${displayPath}:${startLine}-${endLine}"): 文件为空 (0 行)，已返回空串`
                : `q.read("${displayPath}:${startLine}-${endLine}"): 起始行 ${startLine} 超出文件总行数 (${lineNo} 行)，已返回空串`);
        }
        return { text: '', bytes: 0 };
    }
    return { text: collected.join('\n'), bytes };
}

function extractIpc(g, filesMap) {
    const out = [];
    const pushEntry = (item, direction, defaultSide) => {
        if (!item || !item.channel || item.via === 'param' || item.via === 'dynamic') return;
        out.push({
            channel: String(item.channel),
            direction,
            side: String(item.side || defaultSide || ''),
            method: String(item.method || ''),
            path: toPosixRel(item.path),
            line: Number(item.line) || 0,
        });
    };

    if (g.registers instanceof Map || g.pushes instanceof Map || g.directCalls instanceof Map) {
        if (g.registers instanceof Map) {
            for (const list of g.registers.values()) {
                for (const item of list || []) {
                    pushEntry(item, /^on/i.test(item.method || '') ? 'on' : 'handle', 'register');
                }
            }
        }
        if (g.pushes instanceof Map) {
            for (const list of g.pushes.values()) {
                for (const item of list || []) pushEntry(item, 'send', 'push');
            }
        }
        if (g.directCalls instanceof Map) {
            for (const list of g.directCalls.values()) {
                for (const item of list || []) {
                    pushEntry(item, /^on/i.test(item.method || '') ? 'on' : 'send', 'call');
                }
            }
        }
        return out;
    }

    for (const [rel, facts] of filesMap) {
        for (const item of (facts && Array.isArray(facts.ipc) ? facts.ipc : [])) {
            if (!item || !item.channel || item.via === 'param' || item.via === 'dynamic') continue;
            const direction = item.side === 'register'
                ? (/^on/i.test(item.method || '') ? 'on' : 'handle')
                : (/^on/i.test(item.method || '') ? 'on' : 'send');
            out.push({
                channel: String(item.channel),
                direction,
                side: String(item.side || ''),
                method: String(item.method || ''),
                path: toPosixRel(rel),
                line: Number(item.line) || 0,
            });
        }
    }
    return out;
}

function setOwn(target, key, value) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

// q.search 触线只软停止当前搜索：给脚本留出组装并返回结果的余量，避免整单 QUERY_TIMEOUT。
const SEARCH_HEADROOM_MS = 800;

/** q.graph 同时接受 "glob" 字符串与 { glob } 对象，其余形状显式报错。 */
function normalizeGraphGlob(options) {
    if (options === undefined || options === null) return undefined;
    if (typeof options === 'string') return options;
    if (typeof options === 'object' && !Array.isArray(options)
        && (options.glob === undefined || options.glob === null || typeof options.glob === 'string')) {
        return typeof options.glob === 'string' ? options.glob : undefined;
    }
    throw new Error('q.graph: expected a glob string or { glob }');
}

async function readGitPointer(file) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 4096) throw new Error('q.diff: unsafe Git metadata pointer');
    return (await fs.readFile(file, 'utf8')).trim();
}

async function validateGitDirectory(root) {
    const marker = path.join(root, '.git');
    const stat = await fs.lstat(marker).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error('q.diff: .git symbolic link is not allowed');
    const resolveDirectory = async (base, value) => {
        const candidate = path.resolve(base, value);
        if (!inside(candidate, root)) throw new Error('q.diff: Git metadata directory escapes project root');
        const real = await fs.realpath(candidate);
        if (!inside(real, root) || !(await fs.stat(real)).isDirectory()) throw new Error('q.diff: unsafe Git metadata directory');
        return real;
    };
    let gitDir = marker;
    if (!stat.isDirectory()) {
        const match = /^gitdir: ([^\r\n\0]+)$/.exec(await readGitPointer(marker));
        if (!match) throw new Error('q.diff: invalid gitdir pointer');
        gitDir = await resolveDirectory(root, match[1]);
    }
    const common = await readGitPointer(path.join(gitDir, 'commondir')).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (common !== null) {
        if (!common || /[\r\n\0]/.test(common)) throw new Error('q.diff: invalid commondir pointer');
        await resolveDirectory(gitDir, common);
    }
    return gitDir;
}

async function resolveGitExecutable(root, env) {
    const name = process.platform === 'win32' ? 'git.exe' : 'git';
    const searchPath = env.PATH ?? env.Path ?? '';
    for (const raw of searchPath.split(path.delimiter)) {
        const dir = raw.replace(/^"(.*)"$/, '$1');
        if (!path.isAbsolute(dir) || inside(dir, root)) continue;
        try {
            const binary = await fs.realpath(path.join(dir, name));
            if (inside(binary, root) || !(await fs.stat(binary)).isFile()) continue;
            await fs.access(binary, fsSync.constants.X_OK);
            return binary;
        } catch (error) {
            if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        }
    }
    throw new Error('q.diff: Git executable not found on the host PATH');
}

function runGit(args, { binary, root, env, signal, deadlineAt, maxBytes, allowedCodes = [0] }) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted || Date.now() >= deadlineAt) return reject(new Error('q.diff: Git operation cancelled'));
        const windows = process.platform === 'win32';
        const child = spawn(binary, args, { cwd: root, env, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        let size = 0;
        let stderr = '';
        let failure;
        function stop(error) {
            if (failure) return;
            failure = error;
            if (!child.pid) return;
            if (windows) {
                const killer = spawn(path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
                killer.on('error', () => child.kill('SIGKILL'));
                killer.on('exit', code => { if (code && child.exitCode === null) child.kill('SIGKILL'); });
            } else {
                try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') child.kill('SIGKILL'); }
            }
        }
        const abort = () => stop(new Error('q.diff: Git operation cancelled'));
        signal?.addEventListener('abort', abort, { once: true });
        const timer = Number.isFinite(deadlineAt) ? setTimeout(abort, Math.max(0, deadlineAt - Date.now())) : null;
        child.stdout.on('data', chunk => {
            if (size < maxBytes) chunks.push(chunk.subarray(0, maxBytes - size));
            size += chunk.length;
        });
        child.stderr.on('data', chunk => { if (stderr.length < 2048) stderr += chunk.toString().slice(0, 2048 - stderr.length); });
        child.once('error', error => { failure ||= error; });
        child.once('close', code => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (failure || !allowedCodes.includes(code)) return reject(failure || new Error(`q.diff: Git failed (${code}): ${stderr.trim()}`));
            resolve({ text: Buffer.concat(chunks).toString('utf8'), truncated: size > maxBytes });
        });
    });
}

async function workingTreeDiff(root, target, { signal, deadlineAt, maxBytes }) {
    const opts = typeof target === 'string' ? { path: target } : target ?? {};
    if (typeof opts !== 'object' || Array.isArray(opts)) throw new Error('q.diff: expected a path or options');
    const staged = Boolean(opts.staged);
    const result = { mode: 'workingTree', isGitRepo: false, staged, files: [], patch: '', truncated: false };
    const gitDir = await validateGitDirectory(root);
    if (!gitDir) return result;
    const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
    for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
    const common = ['--no-pager', '--literal-pathspecs', `--git-dir=${gitDir}`, `--work-tree=${root}`, '-c', 'core.fsmonitor=false'];
    const binary = await resolveGitExecutable(root, env);
    const run = (args, allowedCodes) => runGit([...common, ...args], { binary, root, env, signal, deadlineAt, maxBytes, allowedCodes });
    const filters = await run(['config', '--includes', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], [0, 1]);
    if (filters.truncated) throw new Error('q.diff: filter configuration exceeds read budget');
    for (const key of new Set(filters.text.split('\0').filter(Boolean))) {
        if (/[=\r\n\uFFFD]/.test(key)) throw new Error('q.diff: unsafe Git filter configuration key');
        common.push('-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`);
    }
    const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames', '--no-color'];
    if (staged) diffArgs.push('--cached');
    const scope = ['--'];
    if (opts.path != null) {
        if (typeof opts.path !== 'string' || opts.path.includes('\0')) throw new Error('q.diff: invalid path');
        const abs = path.resolve(root, opts.path);
        if (!inside(abs, root)) throw new Error('q.diff: path escapes project root');
        const rel = toPosixRel(path.relative(root, abs));
        if (rel) scope.push(rel);
    }
    const context = clampInt(opts.contextLines, 3, 0, 20);
    const names = await run([...diffArgs, '--name-status', '-z', ...scope]);
    const patch = await run([...diffArgs, `--unified=${context}`, ...scope]);
    const fields = names.text.split('\0');
    fields.pop();
    for (let i = 0; i + 1 < fields.length; i += 2) result.files.push({ status: fields[i], path: fields[i + 1] });
    return { ...result, isGitRepo: true, patch: patch.text, truncated: names.truncated || patch.truncated };
}

// Coverage is per result, not a snapshot of shared (possibly concurrent) telemetry.
function covered(value, stats, known, flags) {
    const reasons = Object.keys(flags).filter(key => flags[key]);
    const coverage = reasons.length ? 'partial' : known ? 'complete' : 'unknown';
    if (coverage === 'unknown') reasons.push('missing_stats');
    Object.defineProperty(value, 'meta', { value: Object.freeze({ ...stats, coverage, reasons: Object.freeze(reasons) }) });
    return value;
}

function searchCoverage(hits, diag, filesTruncated, known, truncated = false) {
    const { candidateFiles, scannedFiles, skippedLargeFiles, skippedBinaryFiles, budgetExceeded, hitLimitReached } = diag;
    return covered(hits, { candidateFiles, scannedFiles, skippedLargeFiles, skippedBinaryFiles, budgetExceeded, hitLimitReached }, known, {
        file_limit: filesTruncated, hit_limit: hitLimitReached, scan_budget: budgetExceeded,
        large_files: skippedLargeFiles > 0, binary_files: skippedBinaryFiles > 0,
        truncated: truncated && !filesTruncated && !hitLimitReached,
        unscanned: known && scannedFiles < candidateFiles && !hitLimitReached && !budgetExceeded && !skippedLargeFiles && !skippedBinaryFiles,
    });
}

async function createPrimitives(options = {}) {
    const { root, indexer, signal, limits: rawLimits, cacheScan = false, onWarning, deadlineAt } = options || {};
    const emitWarning = (msg) => {
        if (typeof onWarning === 'function') onWarning(msg);
    };
    if (typeof root !== 'string' || !root.trim()) {
        throw new Error('q.init: project root must be a non-empty string');
    }
    const absRoot = path.resolve(root.trim());
    let rootStat;
    try {
        rootStat = await fs.stat(absRoot);
    } catch (error) {
        throw new Error(`q.init: project root is unavailable: ${error.message}`);
    }
    if (!rootStat.isDirectory()) throw new Error('q.init: project root is not a directory');
    const realRoot = await fs.realpath(absRoot);
    const limits = normalizeLimits(rawLimits);

    // 查询墙钟截止（由 queryRunner 注入）；缺省 Infinity 时搜索只受自身 searchBudgetMs 约束。
    const queryDeadlineAt = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : Infinity;

    let stepsUsed = 0;
    let totalBytesUsed = 0;
    let searchBytesUsed = 0;
    let cachedScan = null;
    const seenSearchBytes = new Map();
    const searchMetaCache = new Map();
    const searchTextCache = new Map();
    let searchTextCacheBytes = 0;
    const telemetry = {
        workspaceTotalFiles: null,
        workspaceScanTruncated: false,
        filesCalls: 0,
        readCalls: 0,
        searches: [],
        coverageCounts: { complete: 0, partial: 0, unknown: 0 },
        coverageGaps: [],
    };
    function recordCoverage(op, value) {
        const meta = value && value.meta;
        if (!meta || typeof meta !== 'object') return value;
        const cov = meta.coverage;
        if (cov === 'complete' || cov === 'partial' || cov === 'unknown') {
            telemetry.coverageCounts[cov] += 1;
        }
        if ((cov === 'partial' || cov === 'unknown') && telemetry.coverageGaps.length < 32) {
            const entry = {
                op,
                coverage: cov,
                reasons: Array.isArray(meta.reasons) ? [...meta.reasons] : [],
            };
            if (Number.isInteger(meta.scannedFiles)) entry.scannedFiles = meta.scannedFiles;
            if (Number.isInteger(meta.candidateFiles)) entry.candidateFiles = meta.candidateFiles;
            if (Number.isInteger(meta.skippedFiles) && meta.skippedFiles > 0) entry.skippedFiles = meta.skippedFiles;
            telemetry.coverageGaps.push(entry);
        }
        return value;
    }

    function getCachedSearchText(rel) {
        if (!searchTextCache.has(rel)) return undefined;
        const entry = searchTextCache.get(rel);
        searchTextCache.delete(rel);
        searchTextCache.set(rel, entry);
        return entry;
    }

    function putCachedSearchText(rel, text, bytes) {
        if (!cacheScan || bytes > SEARCH_TEXT_CACHE_SINGLE_MAX_BYTES) return;
        const existing = searchTextCache.get(rel);
        if (existing) {
            searchTextCacheBytes -= existing.bytes;
            searchTextCache.delete(rel);
        }
        while (searchTextCache.size > 0 && searchTextCacheBytes + bytes > SEARCH_TEXT_CACHE_MAX_BYTES) {
            const oldestKey = searchTextCache.keys().next().value;
            const oldest = searchTextCache.get(oldestKey);
            searchTextCache.delete(oldestKey);
            if (oldest) searchTextCacheBytes -= oldest.bytes;
        }
        if (searchTextCacheBytes + bytes <= SEARCH_TEXT_CACHE_MAX_BYTES) {
            searchTextCache.set(rel, { text, bytes });
            searchTextCacheBytes += bytes;
        }
    }

    function primitiveError(op, code, message) {
        const error = new Error(`q.${op}: ${message}`);
        error.code = code;
        return error;
    }

    function throwIfAborted(op) {
        if (signal && signal.aborted) {
            throw primitiveError(op, 'QUERY_ABORTED', `q.${op} 已被取消`);
        }
    }

    function checkStep(op) {
        throwIfAborted(op);
        stepsUsed += 1;
        if (stepsUsed > limits.maxPrimitiveSteps) {
            throw primitiveError(
                op,
                'QUERY_STEP_LIMIT_EXCEEDED',
                `step limit ${limits.maxPrimitiveSteps} exceeded`,
            );
        }
    }

    async function runPrimitive(op, fn) {
        checkStep(op);
        throwIfAborted(op);
        return await fn();
    }

    /**
     * Reserve bytes synchronously before awaiting any I/O. This is the atomic
     * point that lets Promise.all() share maxTotalBytes without oversubscribing
     * or rejecting a healthy call because of a private concurrency cap.
     */
    function reserveBytes(op, byteCount) {
        const amount = Math.max(0, Math.floor(Number(byteCount) || 0));
        if (amount === 0) return 0;
        if (totalBytesUsed + amount > limits.maxTotalBytes) {
            throw primitiveError(
                op,
                'QUERY_READ_BUDGET_EXCEEDED',
                `cumulative read budget ${limits.maxTotalBytes} bytes exceeded ` +
                `(used ${totalBytesUsed}, requested ${amount})`,
            );
        }
        totalBytesUsed += amount;
        return amount;
    }

    /** q.search 的时间截止：单次搜索封顶 searchBudgetMs，并为脚本留出余量；触线只软停止当前搜索。 */
    function searchDeadline() {
        const cap = limits.searchBudgetMs;
        const now = Date.now();
        if (!Number.isFinite(queryDeadlineAt)) return now + cap;
        return now + Math.min(cap, Math.max(150, queryDeadlineAt - SEARCH_HEADROOM_MS - now));
    }

    function requireIndexer(op, method) {
        const usable = indexer && indexer.usable !== false && typeof indexer[method] === 'function';
        if (!usable) throw new Error(`q.${op}: AST indexer is not available`);
    }

    async function assertInside(op, targetPath, suffix = '') {
        if (typeof targetPath !== 'string' || !targetPath.trim()) {
            throw new Error(`q.${op}: path must be a non-empty string`);
        }
        const abs = path.resolve(realRoot, targetPath.trim());
        const lexRel = path.relative(realRoot, abs);
        if (escapesRoot(lexRel)) {
            throw new Error(`q.${op}: path "${targetPath}" is outside project root`);
        }
        let realAbs;
        try {
            realAbs = await fs.realpath(abs);
        } catch (error) {
            const relative = toPosixRel(lexRel) || '.';
            const target = JSON.stringify(relative + suffix);
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
                throw primitiveError(op, 'QUERY_PATH_UNAVAILABLE', `cannot access ${target} in project (${error.code || 'filesystem error'})`);
            }
            let hint = 'Use a project-relative path; find candidates with q.files().';
            try {
                const { paths } = await scanProjectFiles(op);
                const basename = path.posix.basename(relative).toLowerCase();
                const matches = paths.filter(rel => path.posix.basename(rel).toLowerCase() === basename);
                if (matches.length) {
                    const candidates = matches.slice(0, 5).map(rel => JSON.stringify(rel + suffix));
                    hint = `Same-name project paths: ${candidates.join(', ')}${matches.length > 5 ? ', …' : ''}.`;
                }
            } catch {
                // A failed hint scan must not hide the original path error.
                throwIfAborted(op);
            }
            throw primitiveError(op, 'QUERY_PATH_NOT_FOUND', `path ${target} not found in project (${error.code}). ${hint}`);
        }
        if (!inside(realAbs, realRoot)) {
            throw new Error(`q.${op}: path "${targetPath}" resolves outside project root`);
        }
        return {
            abs: realAbs,
            rel: toPosixRel(path.relative(realRoot, realAbs)),
            realRoot,
        };
    }

    /**
     * Directory traversal is delegated to the VChat workspace indexer so the
     * query layer shares default ignores, nested .gitignore handling, virtual
     * environment detection and symlink refusal with the rest of the app.
     */
    async function scanProjectFiles(op, glob, { basenameGlob = false } = {}) {
        throwIfAborted(op);
        let scanned = cacheScan && cachedScan && !(signal && signal.aborted) ? cachedScan : null;
        if (!scanned) {
            try {
                scanned = await scanWorkspace(realRoot, {
                    maxFiles: limits.maxFiles,
                    shouldStop: () => Boolean(signal && signal.aborted),
                });
            } catch (error) {
                throw primitiveError(op, 'QUERY_SCAN_ERROR', `workspace scan failed: ${error.message}`);
            }
            if (scanned === null) {
                throwIfAborted(op);
                throw primitiveError(op, 'QUERY_SCAN_ABORTED', 'workspace scan stopped before completion');
            }
            if (cacheScan) cachedScan = scanned;
        }
        telemetry.workspaceTotalFiles = scanned.files.size;
        if (scanned.truncated) telemetry.workspaceScanTruncated = true;
        if (glob !== undefined && glob !== null && typeof glob !== 'string') {
            throw primitiveError(op, 'QUERY_ARGUMENT', 'glob must be a string');
        }
        const paths = [];
        for (const rel of scanned.files.keys()) {
            let matched = true;
            if (glob !== undefined && glob !== null) {
                try {
                    matched = basenameGlob ? matchSearchGlobList(rel, glob) : matchGlobList(rel, glob);
                } catch (error) {
                    throw primitiveError(op, 'QUERY_ARGUMENT', error.message);
                }
            }
            if (matched) paths.push(toPosixRel(rel));
        }
        paths.sort((a, b) => a.localeCompare(b));
        return { paths, totalFiles: scanned.files.size, truncated: Boolean(scanned.truncated) };
    }

    async function walkFiles(glob) {
        telemetry.filesCalls += 1;
        if (typeof indexer?.listFiles === 'function') {
            const nativeMaxFiles = hasLimitValue(rawLimits?.maxFiles)
                ? limits.maxFiles
                : Math.max(limits.maxFiles, NATIVE_MAX_FILES);
            let native = null;
            try {
                native = await indexer.listFiles(realRoot, {
                    ...(glob ? { glob } : {}),
                    ignoreDirs: [...DEFAULT_IGNORED_DIRS],
                    maxFiles: nativeMaxFiles,
                });
            } catch {
                native = null;
            }
            throwIfAborted('files');
            if (native && typeof native === 'object' && Array.isArray(native.files)) {
                const totalFiles = Number.isFinite(Number(native.totalFiles))
                    ? Number(native.totalFiles)
                    : native.files.length;
                telemetry.workspaceTotalFiles = totalFiles;
                if (native.truncated) telemetry.workspaceScanTruncated = true;
                const results = [];
                for (const item of native.files) {
                    if (!item || typeof item.path !== 'string') continue;
                    const rel = toPosixRel(item.path);
                    if (!isSafeNativeRel(rel, realRoot)) continue;
                    const size = Math.max(0, Math.floor(Number(item.size) || 0));
                    if (cacheScan && !searchMetaCache.has(rel)) {
                        searchMetaCache.set(rel, { isFile: true, size, binary: false });
                    }
                    results.push(decorateFileEntry({ path: rel, size }));
                }
                results.sort((a, b) => a.path.localeCompare(b.path));
                return recordCoverage('files', covered(results, { candidateFiles: native.files.length, scannedFiles: results.length },
                    typeof native.truncated === 'boolean', { file_limit: native.truncated, filtered: results.length !== native.files.length }));
            }
        }
        const { paths, truncated } = await scanProjectFiles('files', glob);
        const ordered = new Array(paths.length);
        let nextIndex = 0;
        const workerCount = Math.min(WALK_STAT_CONCURRENCY, paths.length);
        const workers = Array.from({ length: workerCount }, async () => {
            while (true) {
                throwIfAborted('files');
                const index = nextIndex++;
                if (index >= paths.length) return;
                const rel = paths[index];
                if (cacheScan && searchMetaCache.has(rel)) {
                    const cached = searchMetaCache.get(rel);
                    if (cached && cached.isFile) {
                        ordered[index] = decorateFileEntry({ path: rel, size: cached.size });
                    }
                    continue;
                }
                const abs = path.join(realRoot, ...rel.split('/'));
                try {
                    const entry = await fs.lstat(abs);
                    const isFile = entry.isFile();
                    if (cacheScan && !searchMetaCache.has(rel)) {
                        searchMetaCache.set(rel, { isFile, size: entry.size, binary: false });
                    }
                    if (!isFile) continue;
                    ordered[index] = decorateFileEntry({ path: rel, size: entry.size });
                } catch {
                    continue;
                }
            }
        });
        await Promise.all(workers);
        throwIfAborted('files');
        const results = [];
        for (let i = 0; i < ordered.length; i += 1) {
            if (ordered[i] !== undefined) results.push(ordered[i]);
        }
        return recordCoverage('files', covered(results, { candidateFiles: paths.length, scannedFiles: results.length }, true,
            { file_limit: truncated, unscanned: results.length < paths.length }));
    }

    function normalizeSearchOptions(opts) {
        const source = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
        if (source.glob !== undefined && source.glob !== null && typeof source.glob !== 'string') {
            throw new Error('q.search: glob must be a string');
        }
        const maxResults = clampInt(
            firstDefined(source.max_results, source.maxResults),
            limits.maxSearchResults, 1, limits.maxSearchResults,
        );
        const contextLines = clampInt(
            firstDefined(source.context_lines, source.contextLines),
            0, 0, limits.maxContextLines,
        );
        return {
            glob: typeof source.glob === 'string' && source.glob.trim() ? source.glob.trim() : '',
            isRegex: source.is_regex !== false && source.isRegex !== false,
            caseSensitive: source.case_sensitive === true || source.caseSensitive === true,
            contextLines,
            maxResults,
        };
    }

    async function searchFiles(query, options) {
        let regex;
        const flags = options.caseSensitive ? '' : 'i';
        try {
            regex = options.isRegex ? new RegExp(query, flags) : new RegExp(escapeRegExpText(query), flags);
        } catch {
            regex = new RegExp(escapeRegExpText(query), flags);
        }
        const precheckRegex = new RegExp(regex.source, `${flags}m`);
        const hasEndAnchor = regex.source.includes('$');

        // 搜索扫描走独立预算（字节 / 文件数 / 时间 / 文件清单截断），不占用 q.read 的返回载荷预算：
        // 触顶只软停止并保留已捕获的命中，由 q.search 挂非致命提示，绝不因为"路过的文件太多"炸掉整次查询。
        let candidateScan = null;
        if (typeof indexer?.searchText === 'function') {
            const nativeMaxFiles = hasLimitValue(rawLimits?.maxSearchFiles)
                ? limits.maxSearchFiles
                : Math.max(limits.maxSearchFiles, NATIVE_MAX_FILES);
            let native = null;
            try {
                native = await indexer.searchText(realRoot, {
                    query,
                    ...(options.glob ? { glob: options.glob } : {}),
                    ignoreDirs: [...DEFAULT_IGNORED_DIRS],
                    isRegex: options.isRegex,
                    caseSensitive: options.caseSensitive,
                    contextLines: options.contextLines,
                    maxResults: options.maxResults,
                    maxFiles: nativeMaxFiles,
                    maxFileBytes: limits.maxSearchFileBytes,
                });
            } catch {
                native = null;
            }
            throwIfAborted('search');
            if (native && typeof native === 'object') {
                if (native.fallbackRegex === false && Array.isArray(native.hits)) {
                    const totalFiles = Number.isFinite(Number(native.totalFiles))
                        ? Number(native.totalFiles)
                        : (Number.isFinite(Number(native.scannedFiles)) ? Number(native.scannedFiles) : 0);
                    if (Number.isFinite(Number(native.totalFiles))) {
                        telemetry.workspaceTotalFiles = Number(native.totalFiles);
                    }
                    const filesTruncated = typeof native.filesTruncated === 'boolean'
                        ? native.filesTruncated
                        : Boolean(native.truncated && (totalFiles >= nativeMaxFiles || native.hits.length < options.maxResults));
                    if (filesTruncated) telemetry.workspaceScanTruncated = true;
                    const limited = [];
                    if (filesTruncated) {
                        limited.push(`工作区文件清单被截断 (上限 ${nativeMaxFiles} 个文件)`);
                    }
                    const hits = [];
                    for (const rawHit of native.hits) {
                        if (hits.length >= options.maxResults) break;
                        if (!rawHit || typeof rawHit.path !== 'string') continue;
                        const rel = toPosixRel(rawHit.path);
                        if (!isSafeNativeRel(rel, realRoot)) continue;
                        const lineNum = Math.max(1, Math.floor(Number(rawHit.line) || 1));
                        const rawText = String(rawHit.text ?? '');
                        const matched = regex.exec(rawText);
                        const hit = {
                            path: rel,
                            line: lineNum,
                            text: clipSearchLine(rawText, matched ? matched.index : 0, limits.maxSearchLineChars),
                        };
                        if (options.contextLines > 0) {
                            const context = [];
                            if (Array.isArray(rawHit.context) && rawHit.context.length > 0) {
                                for (const entry of rawHit.context) {
                                    context.push(clipContextLine(String(entry ?? ''), limits.maxSearchLineChars));
                                }
                            } else {
                                const before = Array.isArray(rawHit.before) ? rawHit.before : [];
                                for (let idx = 0; idx < before.length; idx += 1) {
                                    const entry = before[idx];
                                    const ctxLine = typeof entry === 'object' && entry !== null
                                        ? Math.max(1, Math.floor(Number(entry.line) || (lineNum - before.length + idx)))
                                        : Math.max(1, lineNum - before.length + idx);
                                    const ctxText = typeof entry === 'object' && entry !== null ? String(entry.text ?? '') : String(entry ?? '');
                                    context.push(`${ctxLine}: ${clipContextLine(ctxText, limits.maxSearchLineChars)}`);
                                }
                                const after = Array.isArray(rawHit.after) ? rawHit.after : [];
                                for (let idx = 0; idx < after.length; idx += 1) {
                                    const entry = after[idx];
                                    const ctxLine = typeof entry === 'object' && entry !== null
                                        ? Math.max(1, Math.floor(Number(entry.line) || (lineNum + 1 + idx)))
                                        : (lineNum + 1 + idx);
                                    const ctxText = typeof entry === 'object' && entry !== null ? String(entry.text ?? '') : String(entry ?? '');
                                    context.push(`${ctxLine}: ${clipContextLine(ctxText, limits.maxSearchLineChars)}`);
                                }
                            }
                            if (context.length > 0) hit.context = context;
                        }
                        hits.push(hit);
                    }
                    const candidateCount = Array.isArray(native.candidateFiles)
                        ? native.candidateFiles.length
                        : (Number.isFinite(Number(native.candidateFiles)) ? Number(native.candidateFiles) : totalFiles);
                    const scannedCount = Number.isFinite(Number(native.scannedFiles)) ? Number(native.scannedFiles) : candidateCount;
                    let skippedLargeFiles = 0;
                    const skippedLargeSamples = [];
                    const skippedBinaryFiles = Number.isFinite(Number(native.skippedBinaryFiles))
                        ? Math.max(0, Math.floor(Number(native.skippedBinaryFiles)))
                        : 0;
                    if (Number.isFinite(Number(native.skippedLargeFiles))) {
                        skippedLargeFiles = Math.max(0, Math.floor(Number(native.skippedLargeFiles)));
                        if (Array.isArray(native.skippedLargeSamples)) {
                            for (const sample of native.skippedLargeSamples) {
                                if (skippedLargeSamples.length >= 3) break;
                                if (!sample || typeof sample.path !== 'string') continue;
                                const sRel = toPosixRel(sample.path);
                                if (!isSafeNativeRel(sRel, realRoot)) continue;
                                skippedLargeSamples.push({ path: sRel, size: Math.max(0, Math.floor(Number(sample.size) || 0)) });
                            }
                        }
                    } else if (searchMetaCache.size > 0) {
                        const largeMatches = [];
                        for (const [rel, meta] of searchMetaCache.entries()) {
                            if (!meta || !meta.isFile || meta.size <= limits.maxSearchFileBytes) continue;
                            if (options.glob) {
                                try {
                                    if (!matchSearchGlobList(rel, options.glob)) continue;
                                } catch {
                                    continue;
                                }
                            }
                            largeMatches.push({ path: rel, size: meta.size });
                        }
                        largeMatches.sort((a, b) => a.path.localeCompare(b.path));
                        skippedLargeFiles = largeMatches.length;
                        for (let idx = 0; idx < largeMatches.length && idx < 3; idx += 1) {
                            skippedLargeSamples.push(largeMatches[idx]);
                        }
                    }
                    const diag = {
                        glob: options.glob || '',
                        candidateFiles: candidateCount,
                        scannedFiles: scannedCount,
                        diskReads: 0,
                        cacheHits: 0,
                        skippedLargeFiles,
                        skippedLargeSamples,
                        skippedBinaryFiles,
                        hitsCount: hits.length,
                        maxResults: options.maxResults,
                        hitLimitReached: hits.length >= options.maxResults,
                        readBytes: 0,
                        budgetExceeded: false,
                        native: true,
                    };
                    telemetry.searches.push(diag);
                    const known = typeof native.truncated === 'boolean' && Number.isInteger(native.scannedFiles)
                        && Number.isInteger(native.candidateFiles) && Number.isInteger(native.skippedLargeFiles)
                        && Number.isInteger(native.skippedBinaryFiles);
                    recordCoverage('search', searchCoverage(hits, diag, filesTruncated, known, native.truncated || native.hits.length !== hits.length));
                    return { hits, limited };
                }
                if (native.fallbackRegex === true && Array.isArray(native.candidateFiles)) {
                    const deduped = new Set();
                    for (const item of native.candidateFiles) {
                        if (typeof item !== 'string') continue;
                        const rel = toPosixRel(item);
                        if (isSafeNativeRel(rel, realRoot)) deduped.add(rel);
                    }
                    const paths = [...deduped].sort((a, b) => a.localeCompare(b));
                    const totalFiles = Number.isFinite(Number(native.totalFiles)) ? Number(native.totalFiles) : paths.length;
                    const truncated = Boolean(native.truncated);
                    telemetry.workspaceTotalFiles = totalFiles;
                    if (truncated) telemetry.workspaceScanTruncated = true;
                    candidateScan = { paths, totalFiles, truncated, maxFiles: nativeMaxFiles };
                }
            }
        }
        const { paths, totalFiles, truncated: scanTruncated } = candidateScan
            || await scanProjectFiles('search', options.glob, { basenameGlob: true });
        const limited = [];
        if (scanTruncated) {
            const effectiveCap = candidateScan && Number.isFinite(candidateScan.maxFiles) ? candidateScan.maxFiles : limits.maxFiles;
            limited.push(`工作区文件清单被截断 (上限 ${effectiveCap} 个文件)`);
        }
        const startedAt = Date.now();
        const deadline = searchDeadline();
        const searchDiag = {
            glob: options.glob || '',
            candidateFiles: paths.length,
            scannedFiles: 0,
            diskReads: 0,
            cacheHits: 0,
            skippedLargeFiles: 0,
            skippedLargeSamples: [],
            skippedBinaryFiles: 0,
            hitsCount: 0,
            maxResults: options.maxResults,
            hitLimitReached: false,
            readBytes: 0,
            budgetExceeded: false,
        };
        telemetry.searches.push(searchDiag);

        const reserveSearchFileBytes = (rel, byteCount) => {
            const amount = Math.max(0, Math.floor(Number(byteCount) || 0));
            const prev = seenSearchBytes.get(rel) || 0;
            const delta = Math.max(0, amount - prev);
            if (delta === 0) return 0;
            if (searchBytesUsed + delta > limits.maxSearchBytes) {
                searchDiag.budgetExceeded = true;
                const skipNote = searchDiag.skippedLargeFiles > 0
                    ? `（期间跳过 >${formatBytesHuman(limits.maxSearchFileBytes)} 大文件 ${searchDiag.skippedLargeFiles} 个）`
                    : '';
                const scanNote = scanTruncated ? `（已达 ${limits.maxFiles} 文件扫描上限）` : '';
                throw primitiveError(
                    'search',
                    'QUERY_READ_BUDGET_EXCEEDED',
                    `cumulative read budget ${limits.maxSearchBytes} bytes exceeded ` +
                    `(used ${searchBytesUsed}, requested ${delta})；工程共索引 ${totalFiles} 个文件${scanNote}，` +
                    `当前 glob 匹配 ${paths.length} 个，本次已扫描 ${searchDiag.scannedFiles} 个文件后触发 ` +
                    `${formatBytesHuman(limits.maxSearchBytes)} 唯一文件扫描保护${skipNote}。` +
                    `请缩小 glob 目录范围；若需全仓或超大文件高速文本检索，请使用 CodeSearcher 系列插件。`,
                );
            }
            searchBytesUsed += delta;
            seenSearchBytes.set(rel, prev + delta);
            searchDiag.readBytes += delta;
            return delta;
        };

        const statFileMeta = async (rel) => {
            if (cacheScan && searchMetaCache.has(rel)) {
                return searchMetaCache.get(rel);
            }
            const abs = path.join(realRoot, ...rel.split('/'));
            try {
                const entry = await fs.lstat(abs);
                const meta = { isFile: entry.isFile(), size: entry.size, binary: false };
                if (cacheScan) searchMetaCache.set(rel, meta);
                return meta;
            } catch {
                return null;
            }
        };

        const readUncachedFile = async (rel) => {
            const abs = path.join(realRoot, ...rel.split('/'));
            try {
                const buffer = await fs.readFile(abs);
                const isBinary = buffer.indexOf(0) !== -1;
                return { buffer, bytes: buffer.length, isBinary };
            } catch {
                return null;
            }
        };

        const hits = [];
        const matchFileText = (rel, text) => {
            if ((!hasEndAnchor || !text.includes('\r')) && !precheckRegex.test(text)) {
                return;
            }
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length && hits.length < options.maxResults; i += 1) {
                const matched = regex.exec(lines[i]);
                if (!matched) continue;
                const hit = {
                    path: rel,
                    line: i + 1,
                    text: clipSearchLine(lines[i], matched.index, limits.maxSearchLineChars),
                };
                if (options.contextLines > 0) {
                    const context = [];
                    const from = Math.max(0, i - options.contextLines);
                    const to = Math.min(lines.length - 1, i + options.contextLines);
                    for (let j = from; j <= to; j += 1) {
                        if (j !== i) context.push(`${j + 1}: ${clipContextLine(lines[j], limits.maxSearchLineChars)}`);
                    }
                    if (context.length > 0) hit.context = context;
                }
                hits.push(hit);
            }
        };

        outer: for (let offset = 0; offset < paths.length; offset += SEARCH_BATCH_SIZE) {
            if (hits.length >= options.maxResults) {
                searchDiag.hitLimitReached = true;
                break;
            }
            throwIfAborted('search');
            const batch = paths.slice(offset, offset + SEARCH_BATCH_SIZE);
            const metas = await Promise.all(batch.map(statFileMeta));
            throwIfAborted('search');

            // 预估本波未计费字节增量；仅当预算充裕时执行波内 4 路并发读盘，
            // 预算紧张时退回波内逐个顺序读取，确保预算触发点与字典序 100% 确定一致。
            let batchDelta = 0;
            for (let k = 0; k < batch.length; k += 1) {
                const meta = metas[k];
                if (!meta || !meta.isFile || meta.binary || meta.size > limits.maxSearchFileBytes) continue;
                const prev = seenSearchBytes.get(batch[k]) || 0;
                if (meta.size > prev) batchDelta += (meta.size - prev);
            }
            const canParallelRead = (searchBytesUsed + batchDelta) <= limits.maxSearchBytes;

            let prefetched = null;
            if (canParallelRead) {
                prefetched = await Promise.all(batch.map(async (rel, idx) => {
                    const meta = metas[idx];
                    if (!meta || !meta.isFile || meta.binary || meta.size > limits.maxSearchFileBytes) return null;
                    const cached = cacheScan ? getCachedSearchText(rel) : undefined;
                    if (cached !== undefined) return { cached: true, text: cached.text, bytes: cached.bytes, isBinary: false };
                    const raw = await readUncachedFile(rel);
                    if (!raw) return null;
                    return { cached: false, ...raw };
                }));
                throwIfAborted('search');
            }

            for (let k = 0; k < batch.length; k += 1) {
                if (hits.length >= options.maxResults) {
                    searchDiag.hitLimitReached = true;
                    break;
                }
                throwIfAborted('search');
                const rel = batch[k];
                const meta = metas[k];
                if (!meta || !meta.isFile) continue;
                if (meta.size > limits.maxSearchFileBytes) {
                    searchDiag.skippedLargeFiles += 1;
                    if (searchDiag.skippedLargeSamples.length < 3) {
                        searchDiag.skippedLargeSamples.push({ path: rel, size: meta.size });
                    }
                    continue;
                }
                if (meta.binary) {
                    searchDiag.scannedFiles += 1;
                    searchDiag.skippedBinaryFiles += 1;
                    continue;
                }
                if (searchDiag.scannedFiles >= limits.maxSearchFiles) {
                    limited.push(`扫描文件数达到上限 (${limits.maxSearchFiles} 个)`);
                    break outer;
                }
                if (searchDiag.readBytes + meta.size > limits.maxSearchScanBytes) {
                    limited.push(`扫描字节达到上限 (${limits.maxSearchScanBytes} 字节)`);
                    break outer;
                }
                if (Date.now() >= deadline) {
                    limited.push(`扫描时间达到上限 (${deadline - startedAt}ms)`);
                    break outer;
                }

                let text;
                if (prefetched) {
                    const loaded = prefetched[k];
                    if (!loaded) continue;
                    reserveSearchFileBytes(rel, Math.max(meta.size, loaded.bytes));
                    searchDiag.scannedFiles += 1;
                    if (loaded.cached) {
                        searchDiag.cacheHits += 1;
                        text = loaded.text;
                    } else {
                        searchDiag.diskReads += 1;
                        if (loaded.isBinary) {
                            meta.binary = true;
                            searchDiag.skippedBinaryFiles += 1;
                            continue;
                        }
                        text = loaded.buffer.toString('utf8');
                        putCachedSearchText(rel, text, loaded.bytes);
                    }
                } else {
                    const cached = cacheScan ? getCachedSearchText(rel) : undefined;
                    if (cached !== undefined) {
                        reserveSearchFileBytes(rel, Math.max(meta.size, cached.bytes));
                        searchDiag.scannedFiles += 1;
                        searchDiag.cacheHits += 1;
                        text = cached.text;
                    } else {
                        reserveSearchFileBytes(rel, meta.size);
                        const raw = await readUncachedFile(rel);
                        if (!raw) continue;
                        if (raw.bytes > meta.size) {
                            reserveSearchFileBytes(rel, raw.bytes);
                        }
                        searchDiag.scannedFiles += 1;
                        searchDiag.diskReads += 1;
                        if (raw.isBinary) {
                            meta.binary = true;
                            searchDiag.skippedBinaryFiles += 1;
                            continue;
                        }
                        text = raw.buffer.toString('utf8');
                        putCachedSearchText(rel, text, raw.bytes);
                    }
                }
                matchFileText(rel, text);
            }
        }
        searchDiag.hitsCount = hits.length;
        searchDiag.hitLimitReached = hits.length >= options.maxResults;
        searchDiag.budgetExceeded = limited.length > Number(scanTruncated);
        recordCoverage('search', searchCoverage(hits, searchDiag, scanTruncated, true));
        return { hits, limited };
    }

    const { graphCache, ledgerProvider, refsProvider } = options;
    const ctx = { root: realRoot, indexer, signal };
    const normalizeId = (value, prefix) => {
        const text = String(value ?? '');
        if (!new RegExp(`^${prefix}?[0-9]+$`).test(text)) throw new Error(`Invalid ledger ${prefix} identifier`);
        return text.startsWith(prefix) ? text : prefix + text;
    };
    const ledgerRecord = entry => ({
        node: normalizeId(entry.node ?? entry.id, 'n'),
        batch: normalizeId(entry.batch ?? entry.batch_id, 'b'),
        todoId: entry.todoId ?? entry.todo_id,
        path: toPosixRel(entry.path ?? entry.file_path),
        op: entry.op,
        actor: entry.actor ?? entry.maid,
        reason: entry.effective_reason ?? entry.reason,
        summary: entry.summary,
        added: entry.added,
        removed: entry.removed,
        createdAt: entry.createdAt ?? entry.created_at,
    });
    const queryUnitMod = require('./queryUnit');
    const unitStore = queryUnitMod.createUnitStore();
    const q = {
        async unit(target, opts = {}) {
            return runPrimitive('unit', async () => {
                requireIndexer('unit', 'codeUnit');
                const snippetContext = queryUnitMod.parseSnippetOption(
                    opts && typeof opts === 'object' ? opts.snippet : undefined,
                    'q.unit'
                );
                const name = unwrapPathArg(target);
                if (typeof name !== 'string') throw new Error('q.unit: expected file or file#function');
                const [file, symbol, extra] = name.trim().split('#');
                if (extra !== undefined || (symbol !== undefined && !symbol.trim())) throw new Error('q.unit: invalid selector');
                const { abs, rel } = await assertInside('unit', file);
                if (!/\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx|py|pyi|rs)$/i.test(rel)) {
                    throw new Error('q.unit: supported languages are JS/TS/TSX/Python/Rust');
                }
                const limit = Math.min(512 * 1024, limits.maxFileBytes, limits.maxAstFileBytes);
                const stat = await fs.stat(abs);
                if (!stat.isFile() || stat.size > limit) throw new Error('q.unit: not a regular file within size limit');
                reserveBytes('unit', stat.size);
                const raw = await fs.readFile(abs);
                if (raw.length !== stat.size || raw.includes(0) || !require('node:buffer').isUtf8(raw)) throw new Error('q.unit: file changed size or not UTF-8');
                const deep = Boolean(opts && typeof opts === 'object' && opts.deep === true);
                let table;
                try {
                    table = await indexer.codeUnit(raw.toString('utf8'), {
                        symbol: symbol?.trim(),
                        path: rel,
                        root: realRoot,
                        deep,
                    });
                } catch (err) {
                    throwIfAborted('unit');
                    throw new Error(`q.unit: ${err?.message || String(err)}`);
                }
                if (!table || !Array.isArray(table.calls)) throw new Error('q.unit: snapshot unavailable; check selector, syntax and indexer version');
                throwIfAborted('unit');
                const result = unitStore.register(rel, raw, table, { snippetContext });
                reserveBytes('unit', Buffer.byteLength(JSON.stringify(result)));
                return result;
            });
        },
        async unitCallers(target, opts = {}) {
            return runPrimitive('unitCallers', async () => {
                requireIndexer('unitCallers', 'codeUnitCallers');
                let file = '';
                let symbol = '';
                let mergedOpts = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? { ...opts } : {};
                if (target && typeof target === 'object' && !Array.isArray(target) && typeof target.path === 'string') {
                    file = target.path;
                    symbol = typeof target.symbol === 'string' ? target.symbol : '';
                    mergedOpts = { ...target, ...mergedOpts };
                } else {
                    const name = unwrapPathArg(target);
                    if (typeof name !== 'string' || !name.trim()) {
                        throw new Error('q.unitCallers: expected file#symbol or { path, symbol }');
                    }
                    const parts = name.trim().split('#');
                    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
                        throw new Error('q.unitCallers: expected file#symbol');
                    }
                    file = parts[0].trim();
                    symbol = parts[1].trim();
                }
                if (!symbol.trim()) throw new Error('q.unitCallers: symbol is required');
                const snippetContext = queryUnitMod.parseSnippetOption(mergedOpts.snippet, 'q.unitCallers');
                const { rel } = await assertInside('unitCallers', file);
                if (!/\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx|py|pyi|rs)$/i.test(rel)) {
                    throw new Error('q.unitCallers: supported languages are JS/TS/TSX/Python/Rust');
                }
                const payload = {
                    path: rel,
                    symbol: symbol.trim(),
                    ignoreDirs: Array.isArray(DEFAULT_IGNORED_DIRS) || DEFAULT_IGNORED_DIRS instanceof Set
                        ? [...DEFAULT_IGNORED_DIRS]
                        : undefined,
                };
                if (mergedOpts.maxFiles !== undefined) payload.maxFiles = Number(mergedOpts.maxFiles);
                if (mergedOpts.maxCalls !== undefined) payload.maxCalls = Number(mergedOpts.maxCalls);
                if (mergedOpts.includeTests !== undefined) payload.includeTests = Boolean(mergedOpts.includeTests);
                if (/\.rs$/i.test(rel)) payload.symbol = payload.symbol.replaceAll('.', '::');
                let rawRes;
                try {
                    rawRes = await indexer.codeUnitCallers(realRoot, payload);
                } catch (err) {
                    throwIfAborted('unitCallers');
                    throw new Error(`q.unitCallers: ${err?.message || String(err)}`);
                }
                if (!rawRes || !Array.isArray(rawRes.files)) {
                    throw new Error('q.unitCallers: unavailable; check target and indexer version');
                }
                throwIfAborted('unitCallers');
                const limit = Math.min(512 * 1024, limits.maxFileBytes, limits.maxAstFileBytes);
                const { createHash } = require('node:crypto');
                const isUtf8 = require('node:buffer').isUtf8;
                const registeredFiles = [];
                for (const entry of rawRes.files) {
                    const { abs, rel: fileRel } = await assertInside('unitCallers', entry.path);
                    const stat = await fs.stat(abs);
                    if (!stat.isFile() || stat.size > limit) {
                        throw new Error('q.unitCallers: matched file exceeds size limit: ' + fileRel);
                    }
                    reserveBytes('unitCallers', stat.size);
                    const raw = await fs.readFile(abs);
                    if (raw.length !== stat.size || raw.includes(0) || !isUtf8(raw)) {
                        throw new Error('q.unitCallers: file changed or not UTF-8: ' + fileRel);
                    }
                    const digest = createHash('sha256').update(raw).digest('hex');
                    if (typeof entry.sha256 === 'string' && entry.sha256 !== digest) {
                        throw new Error('q.unitCallers: stale snapshot: ' + fileRel);
                    }
                    const reg = unitStore.registerCalls(fileRel, raw, entry.calls.map(call => {
                        // A legacy sidecar can return short-name hits for a qualified selector.
                        const name = payload.symbol;
                        const qualified = /::|\./.test(name);
                        const actual = call.target?.symbol;
                        if (call.target?.file !== rel || (actual !== name && (qualified || actual !== 'default'))) {
                            throw new Error('q.unitCallers: target mismatch, refusing editable handles for ' + name);
                        }
                        const normalized = {
                            ...call,
                            matchKind: actual !== name ? 'default_export' : qualified ? 'qualified' : 'exact',
                        };
                        if (typeof call.resolution === 'string' && call.resolution) {
                            normalized.resolution = call.resolution;
                        }
                        if (Array.isArray(call.evidence)) {
                            normalized.evidence = call.evidence.filter(tag => typeof tag === 'string' && tag.length > 0);
                        }
                        return normalized;
                    }), { snippetContext });
                    for (const c of reg.calls) c.path = fileRel;
                    registeredFiles.push({
                        path: fileRel,
                        lang: entry.lang,
                        version: reg.version,
                        calls: reg.calls,
                    });
                }
                const result = {
                    target: rawRes.target,
                    scannedFiles: rawRes.scannedFiles,
                    matchedFiles: rawRes.matchedFiles,
                    totalCalls: rawRes.totalCalls,
                    truncated: Boolean(rawRes.truncated),
                    files: registeredFiles,
                };
                reserveBytes('unitCallers', Buffer.byteLength(JSON.stringify(result)));
                return recordCoverage('unitCallers', covered(result, { scannedFiles: rawRes.scannedFiles, skippedFiles: rawRes.skippedFiles },
                    typeof rawRes.truncated === 'boolean' && Number.isInteger(rawRes.scannedFiles) && rawRes.skippedFiles === 0,
                    { truncated: rawRes.truncated, skipped_files: rawRes.skippedFiles > 0 }));
            });
        },
        async refs(name, opts = {}) {
            return runPrimitive('refs', async () => {
                const raw = await (refsProvider
                    ? refsProvider(name, opts, ctx)
                    : require('./references').findReferences({ ...opts, ...ctx, name }));
                if (!raw || typeof raw !== 'object') return raw;
                const withPath = list => Array.isArray(list)
                    ? list.map(item => (item && typeof item === 'object' && item.path === undefined && typeof item.file === 'string'
                        ? { ...item, path: toPosixRel(item.file) }
                        : item))
                    : list;
                const result = {
                    ...raw,
                    declarations: withPath(raw.declarations),
                    usages: withPath(raw.usages),
                    folded: withPath(raw.folded),
                };
                const { filesScanned: scannedFiles, totalFiles: candidateFiles } = raw;
                return recordCoverage('refs', covered(result, { scannedFiles, candidateFiles }, Number.isInteger(scannedFiles)
                    && Number.isInteger(candidateFiles) && typeof raw.truncated === 'boolean' && typeof raw.degraded === 'boolean', {
                    hit_limit: raw.truncated, scan_budget: raw.degraded || raw.filesSkippedByBudget > 0,
                    folded: raw.folded?.length > 0, unscanned: scannedFiles < candidateFiles,
                }));
            });
        },
        async history(opts = {}) {
            return runPrimitive('history', async () => {
                if (!ledgerProvider) throw new Error('q.history: ledger provider unavailable');
                const { nodes } = await ledgerProvider.history(opts, ctx);
                return nodes.map(ledgerRecord);
            });
        },
        async diff(target) {
            return runPrimitive('diff', async () => {
                if (typeof target === 'string' && /^[nb][0-9]+$/.test(target)) {
                    target = target[0] === 'n' ? { node: target } : { batch: target };
                }
                if (target && typeof target === 'object' && (target.node != null || target.batch != null)) {
                    if (target.node != null && target.batch != null) throw new Error('q.diff: specify node or batch, not both');
                    if (!ledgerProvider) throw new Error('q.diff: ledger provider unavailable');
                    const params = target.node != null ? { node: normalizeId(target.node, 'n') } : { batch: normalizeId(target.batch, 'b') };
                    const { entries } = await ledgerProvider.diff(params, ctx);
                    return entries.map(entry => ({ ...ledgerRecord(entry), patch: entry.patch, truncated: Boolean(entry.truncated) }));
                }
                return workingTreeDiff(realRoot, target, { signal, deadlineAt: queryDeadlineAt, maxBytes: limits.maxFileBytes });
            });
        },
        async files(glob) {
            return runPrimitive('files', async () => {
                if (glob !== undefined && glob !== null && typeof glob !== 'string') {
                    throw new Error('q.files: glob must be a string');
                }
                return walkFiles(glob);
            });
        },

        async search(query, opts) {
            return runPrimitive('search', async () => {
                if (typeof query !== 'string' || !query.trim()) {
                    throw new Error('q.search: query must be a non-empty string');
                }
                const options = normalizeSearchOptions(opts);
                const needle = query.trim();
                const { hits, limited } = await searchFiles(needle, options);
                if (limited.length) {
                    emitWarning(`q.search("${needle}"): 扫描触及预算上限（${limited.join('；')}），已返回当前捕获的 ${hits.length} 条命中；建议传入 glob 收窄目录`);
                }
                return hits;
            });
        },

        async read(target) {
            return runPrimitive('read', async () => {
                telemetry.readCalls += 1;
                const rawTarget = unwrapPathArg(target);
                if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                    throw new Error('q.read: target string is required');
                }
                const cleanTarget = rawTarget.trim();
                const hashIdx = cleanTarget.indexOf('#');
                if (hashIdx !== -1) {
                    const filePath = cleanTarget.slice(0, hashIdx).trim();
                    const symbolSpec = cleanTarget.slice(hashIdx + 1).trim();
                    if (!filePath || !symbolSpec) throw new Error('q.read: expected file#symbol');
                    const { abs } = await assertInside('read', filePath, `#${symbolSpec}`);
                    const stat = await fs.stat(abs);
                    if (!stat.isFile()) throw new Error(`q.read: "${filePath}" is not a regular file`);
                    if (stat.size > limits.maxAstFileBytes) {
                        throw primitiveError(
                            'read',
                            'QUERY_FILE_TOO_LARGE',
                            `file "${filePath}" exceeds ${limits.maxAstFileBytes} bytes for AST symbol slicing`,
                        );
                    }
                    requireIndexer('read', 'outline');
                    const text = await fs.readFile(abs, 'utf8');
                    const outline = await indexer.outline(text, abs);
                    if (!outline || !Array.isArray(outline.symbols)) {
                        throw new Error(`q.read: AST outline unavailable for "${filePath}"`);
                    }
                    const symbol = outline.symbols.find((candidate) => {
                        const qualified = candidate && (candidate.qualified || candidate.qualifiedName);
                        return qualified === symbolSpec || (candidate && candidate.name === symbolSpec);
                    });
                    if (!symbol) throw new Error(`q.read: symbol "${symbolSpec}" not found in "${filePath}"`);
                    const startLine = Number(symbol.start ?? symbol.startLine) || 0;
                    const endLine = Number(symbol.end ?? symbol.endLine) || 0;
                    if (!startLine || !endLine) {
                        throw new Error(`q.read: symbol "${symbolSpec}" lacks start/end line information`);
                    }
                    const sliceLines = text.split(/\r?\n/).slice(startLine - 1, endLine);
                    const snippet = sliceLines.join('\n');
                    const bytes = Buffer.byteLength(snippet, 'utf8');
                    if (bytes <= limits.maxFileBytes) {
                        reserveBytes('read', bytes);
                        return snippet;
                    }
                    const truncated = truncateSnippetToBytes(sliceLines, limits.maxFileBytes);
                    emitWarning(`q.read("${filePath}#${symbolSpec}"): 符号片段超过单次上限 (${limits.maxFileBytes} 字节)，已截断返回前 ${truncated.keptLines}/${truncated.totalLines} 行`);
                    reserveBytes('read', truncated.bytes);
                    return truncated.text;
                }

                const headTailMatch = /^(.*?):(head|tail):(\d+)$/i.exec(cleanTarget);
                if (headTailMatch) {
                    const filePath = headTailMatch[1];
                    const mode = headTailMatch[2].toLowerCase();
                    const count = Number(headTailMatch[3]);
                    if (!Number.isInteger(count) || count < 1) {
                        throw new Error(`q.read: invalid ${mode} count "${cleanTarget}" (expected positive integer)`);
                    }
                    const { abs } = await assertInside('read', filePath, cleanTarget.slice(filePath.length));
                    const stat = await fs.stat(abs);
                    if (!stat.isFile()) throw new Error(`q.read: "${filePath}" is not a regular file`);
                    const slice = mode === 'head'
                        ? await readLineRange(abs, filePath, 1, count, limits.maxFileBytes, signal, emitWarning)
                        : await readTailLines(abs, filePath, count, limits.maxFileBytes, signal, emitWarning);
                    reserveBytes('read', slice.bytes);
                    return slice.text;
                }

                const colonMatch = /^(.*?):(\d+)(?:-(\d+))?$/.exec(cleanTarget);
                if (colonMatch) {
                    const filePath = colonMatch[1];
                    const startLine = Number(colonMatch[2]);
                    const endLine = colonMatch[3] ? Number(colonMatch[3]) : startLine;
                    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
                        throw new Error(`q.read: invalid line range "${cleanTarget}" (expected 1-based start<=end)`);
                    }
                    const { abs } = await assertInside('read', filePath, cleanTarget.slice(filePath.length));
                    const stat = await fs.stat(abs);
                    if (!stat.isFile()) throw new Error(`q.read: "${filePath}" is not a regular file`);
                    const slice = await readLineRange(abs, filePath, startLine, endLine, limits.maxFileBytes, signal, emitWarning);
                    reserveBytes('read', slice.bytes);
                    return slice.text;
                }

                const { abs } = await assertInside('read', cleanTarget);
                const stat = await fs.stat(abs);
                if (!stat.isFile()) throw new Error(`q.read: "${cleanTarget}" is not a regular file`);
                if (stat.size > limits.maxFileBytes) {
                    // 整文件超限不再硬失败：按行安全截断返回前缀并挂非致命提示；分段精读改用 file:M-N 或 file#symbol。
                    const slice = await readLineRange(abs, cleanTarget, 1, Number.MAX_SAFE_INTEGER, limits.maxFileBytes, signal, () => {});
                    reserveBytes('read', slice.bytes);
                    emitWarning(`q.read("${cleanTarget}"): 文件大小 (${stat.size} 字节) 超过单次上限 (${limits.maxFileBytes} 字节)，已按行安全截断返回前 ${slice.text.split('\n').length} 行；分段精读请用 file:M-N 或 file#symbol`);
                    return slice.text;
                }
                reserveBytes('read', stat.size);
                const buffer = await fs.readFile(abs);
                if (buffer.length > limits.maxFileBytes) {
                    throw primitiveError(
                        'read',
                        'QUERY_FILE_TOO_LARGE',
                        `file "${cleanTarget}" changed and now exceeds ${limits.maxFileBytes} bytes`,
                    );
                }
                return buffer.toString('utf8');
            });
        },

        async outline(targetPath) {
            return runPrimitive('outline', async () => {
                const resolvedPath = unwrapPathArg(targetPath);
                if (typeof resolvedPath !== 'string' || !resolvedPath.trim()) {
                    throw new Error('q.outline: targetPath must be a non-empty string');
                }
                const { abs } = await assertInside('outline', resolvedPath);
                targetPath = resolvedPath;
                const stat = await fs.stat(abs);
                if (!stat.isFile()) throw new Error(`q.outline: "${targetPath}" is not a regular file`);
                if (stat.size > limits.maxAstFileBytes) {
                    throw primitiveError(
                        'outline',
                        'QUERY_FILE_TOO_LARGE',
                        `file "${targetPath}" exceeds ${limits.maxAstFileBytes} bytes (${stat.size} bytes)`,
                    );
                }
                requireIndexer('outline', 'outline');
                const text = await fs.readFile(abs, 'utf8');
                const outline = await indexer.outline(text, abs);
                if (!outline || !Array.isArray(outline.symbols)) {
                    throw new Error(`q.outline: AST outline unavailable for "${targetPath}"`);
                }
                return outline.symbols.map(projectSymbol);
            });
        },

        async symbols(opts) {
            return runPrimitive('symbols', async () => {
                const options = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
                if (options.glob !== undefined && options.glob !== null && typeof options.glob !== 'string') {
                    throw new Error('q.symbols: glob must be a string');
                }
                requireIndexer('symbols', 'findSymbols');
                const queryName = String(options.name ?? options.query ?? '').trim();
                const limit = clampInt(
                    options.limit,
                    Math.min(50, limits.maxSymbolResults),
                    1,
                    limits.maxSymbolResults,
                );
                const raw = await indexer.findSymbols(realRoot, {
                    ...(queryName ? { name: queryName } : {}),
                    ...(options.kind ? { kind: options.kind } : {}),
                    ...(options.glob ? { glob: options.glob } : {}),
                    exact: Boolean(options.exact),
                    limit,
                });
                if (!raw || !Array.isArray(raw.hits)) {
                    throw new Error('q.symbols: AST indexer failed or returned null');
                }
                return raw.hits.map((hit) => ({
                    path: toPosixRel(hit && (hit.path ?? hit.file)),
                    ...projectSymbol(hit),
                }));
            });
        },

        async graph(options) {
            return runPrimitive('graph', async () => {
                const glob = normalizeGraphGlob(options);
                let g;
                if (typeof graphCache?.getGraph === 'function') {
                    ({ graph: g } = await graphCache.getGraph(realRoot, {
                        indexer,
                        ignoreDirs: Array.isArray(DEFAULT_IGNORED_DIRS) || DEFAULT_IGNORED_DIRS instanceof Set
                            ? [...DEFAULT_IGNORED_DIRS]
                            : undefined,
                        maxAgeMs: 300000,
                    }));
                } else {
                requireIndexer('graph', 'facts');
                if (!linkGraph || typeof linkGraph.buildGraph !== 'function' || typeof linkGraph.loadPreloadDecls !== 'function') {
                    throw new Error('q.graph: linkGraph module is unavailable');
                }
                let decls;
                try {
                    decls = await linkGraph.loadPreloadDecls(realRoot, { timeoutMs: limits.preloadTimeoutMs });
                } catch (error) {
                    decls = { status: 'failed', apis: [], roleGlobals: null, error: error.message };
                }
                const bridgeGlobals = typeof linkGraph.bridgeGlobalsOf === 'function'
                    ? linkGraph.bridgeGlobalsOf(decls)
                    : [];
                let facts;
                try {
                    facts = await indexer.facts(realRoot, { bridgeGlobals });
                } catch (error) {
                    throw new Error(`q.graph: indexer facts failed: ${error.message}`);
                }
                if (!facts || typeof facts !== 'object') {
                    throw new Error('q.graph: AST indexer facts unavailable');
                }
                try {
                    g = linkGraph.buildGraph(realRoot, facts, decls);
                } catch (error) {
                    throw new Error(`q.graph: buildGraph failed: ${error.message}`);
                }
                }
                if (!g || !(g.files instanceof Map) || !(g.deps instanceof Map) || !(g.rdeps instanceof Map)) {
                    throw new Error('q.graph: graph structure mismatch (files/deps/rdeps must be Maps)');
                }

                const filesMap = g.files;
                const filesList = [...filesMap.keys()].map(toPosixRel).sort((a, b) => a.localeCompare(b));
                const deps = {};
                for (const [key, list] of g.deps) {
                    setOwn(deps, toPosixRel(key), (list || []).map((edge) => ({
                        path: toPosixRel(edge && edge.to),
                        line: Number(edge && edge.line) || 0,
                        kind: String(edge && edge.kind || ''),
                    })));
                }
                const rdeps = {};
                for (const [key, list] of g.rdeps) {
                    setOwn(rdeps, toPosixRel(key), (list || []).map((edge) => ({
                        path: toPosixRel(edge && edge.path),
                        line: Number(edge && edge.line) || 0,
                        kind: String(edge && edge.kind || ''),
                    })));
                }

                const truncated = Boolean(g.stats && g.stats.truncated);
                const stats = g.stats && typeof g.stats === 'object'
                    ? { ...g.stats, dynamicUnresolved: Array.isArray(g.dynamic) ? g.dynamic.length : 0 }
                    : {
                        scanned: filesMap.size,
                        withFacts: filesMap.size,
                        truncated,
                        dynamicUnresolved: Array.isArray(g.dynamic) ? g.dynamic.length : 0,
                    };
                const ipc = extractIpc(g, filesMap);

                if (glob !== undefined && glob !== null && glob.trim() !== '') {
                    const matched = new Set();
                    for (const rel of filesList) {
                        try {
                            if (matchGlobList(rel, glob)) matched.add(rel);
                        } catch (error) {
                            throw primitiveError('graph', 'QUERY_ARGUMENT', error.message);
                        }
                    }
                    const filteredDeps = {};
                    const filteredRdeps = {};
                    for (const rel of matched) {
                        setOwn(filteredDeps, rel, Object.prototype.hasOwnProperty.call(deps, rel) ? deps[rel] : []);
                        setOwn(filteredRdeps, rel, Object.prototype.hasOwnProperty.call(rdeps, rel) ? rdeps[rel] : []);
                    }
                    return {
                        files: [...matched].sort((a, b) => a.localeCompare(b)),
                        deps: filteredDeps,
                        rdeps: filteredRdeps,
                        ipc: ipc.filter((item) => matched.has(item.path)),
                        truncated,
                        stats: {
                            ...stats,
                            filtered: true,
                            glob,
                            matchedFiles: matched.size,
                            totalFiles: filesList.length,
                        },
                    };
                }

                return {
                    files: filesList,
                    deps,
                    rdeps,
                    ipc,
                    truncated,
                    stats,
                };
            });
        },
        async slice(target, opts) {
            return runPrimitive('slice', async () => {
                requireIndexer('slice', 'fieldSlice');
                let entry = '';
                let line;
                let col;
                let offset;
                let prop;
                let budget;
                let files;

                if (target && typeof target === 'object' && !Array.isArray(target) && typeof target.entry === 'string') {
                    entry = target.entry;
                    line = target.line;
                    col = target.col;
                    offset = target.offset;
                    prop = target.prop;
                    budget = target.budget;
                    files = target.files;
                } else {
                    const raw = unwrapPathArg(target);
                    if (typeof raw !== 'string' || !raw.trim()) {
                        throw primitiveError('slice', 'QUERY_ARGUMENT', 'q.slice 需要目标文件路径（如 "src/a.js:42"）或 { entry, line|offset, prop? }');
                    }
                    const trimmed = raw.trim();
                    const lineMatch = trimmed.match(/^(.*):(\d+)$/);
                    if (lineMatch && lineMatch[1]) {
                        entry = lineMatch[1];
                        line = Number(lineMatch[2]);
                    } else {
                        entry = trimmed;
                    }
                }

                if (typeof opts === 'string' && opts.trim()) {
                    prop = opts.trim();
                } else if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
                    if (opts.line !== undefined) line = opts.line;
                    if (opts.col !== undefined) col = opts.col;
                    if (opts.offset !== undefined) offset = opts.offset;
                    if (opts.prop !== undefined) prop = opts.prop;
                    if (opts.budget !== undefined) budget = opts.budget;
                    if (opts.files !== undefined) files = opts.files;
                }

                const relEntry = toPosixRel(entry);
                if (!relEntry || relEntry.includes('..')) {
                    throw primitiveError('slice', 'QUERY_ARGUMENT', 'q.slice 路径必须是工程内合法相对路径');
                }
                const payload = {
                    entry: relEntry,
                    ...(line !== undefined ? { line: Number(line) } : {}),
                    ...(col !== undefined ? { col: Number(col) } : {}),
                    ...(offset !== undefined ? { offset: Number(offset) } : {}),
                    ...(typeof prop === 'string' && prop.trim() ? { prop: prop.trim() } : {}),
                    ...(budget !== undefined ? { budget: Number(budget) } : {}),
                    ...(files && typeof files === 'object' ? { files } : {}),
                    ignoreDirs: Array.isArray(DEFAULT_IGNORED_DIRS) || DEFAULT_IGNORED_DIRS instanceof Set
                        ? [...DEFAULT_IGNORED_DIRS]
                        : undefined,
                };
                const result = await indexer.fieldSlice(realRoot, payload);
                if (!result || typeof result !== 'object') {
                    throw primitiveError('slice', 'SLICE_UNAVAILABLE', 'q.slice: AST indexer fieldSlice unavailable or returned null');
                }
                return result;
            });
        },
    };

    const { compileStagedPlan } = require('./editPlan');
    const compileEditPlan = staged => compileStagedPlan(staged, { resolveNode: unitStore.get });
    Object.defineProperty(q, 'compileEditPlan', { value: compileEditPlan });
    Object.defineProperty(q, 'compileUnitCapsule', { value: compileEditPlan });
    Object.defineProperty(q, 'limits', {
        value: limits,
        enumerable: false,
        configurable: false,
        writable: false,
    });
    Object.defineProperty(q, 'getDiagnostics', {
        value: () => ({
            workspaceTotalFiles: telemetry.workspaceTotalFiles,
            workspaceScanTruncated: telemetry.workspaceScanTruncated,
            maxFiles: limits.maxFiles,
            stepsUsed,
            maxPrimitiveSteps: limits.maxPrimitiveSteps,
            totalBytesUsed,
            maxTotalBytes: limits.maxTotalBytes,
            maxFileBytes: limits.maxFileBytes,
            searchBytesUsed,
            maxSearchBytes: limits.maxSearchBytes,
            maxSearchFileBytes: limits.maxSearchFileBytes,
            uniqueSearchFiles: seenSearchBytes.size,
            searchCacheBytes: searchTextCacheBytes,
            filesCalls: telemetry.filesCalls,
            readCalls: telemetry.readCalls,
            searches: telemetry.searches.map((item) => ({
                ...item,
                skippedLargeSamples: item.skippedLargeSamples.map((s) => ({ ...s })),
            })),
            coverage: {
                status: telemetry.coverageCounts.partial > 0
                    ? 'partial'
                    : (telemetry.coverageCounts.unknown > 0 ? 'unknown' : 'complete'),
                counts: { ...telemetry.coverageCounts },
                gaps: telemetry.coverageGaps.map((g) => ({ ...g, reasons: [...g.reasons] })),
            },
        }),
        enumerable: false,
        configurable: false,
        writable: false,
    });
    Object.defineProperty(q, 'dispose', {
        value: () => {
            cachedScan = null;
            unitStore.clear();
            seenSearchBytes.clear();
            searchMetaCache.clear();
            searchTextCache.clear();
            searchTextCacheBytes = 0;
        },
        enumerable: false,
        configurable: false,
        writable: false,
    });
    return Object.freeze(q);
}

module.exports = {
    createPrimitives,
    DEFAULT_LIMITS,
    normalizeLimits,
    formatBytesHuman,
    _test: {
        toPosixRel,
        inside,
        matchSimpleGlob,
        matchGlobList,
        splitGlobPatterns,
        compileGlobSegment,
        decorateFileEntry,
        unwrapPathArg,
        clipSearchLine,
        normalizeLimits,
    },
};
