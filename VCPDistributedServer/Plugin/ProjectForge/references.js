'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isPathInside, toPosixRelative } = require('../../shared/fileKit/paths');
const { enclosingChain } = require('./symbolResolver');
const SKIP = new Set(['node_modules','.git','.forge','.lake','bin','dist','build','out','coverage','.next','.nuxt','target']);
const TEST = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures|e2e|bench(?:marks)?)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i;
const SOURCE = /\.(?:[cm]?jsx?|tsx?|py|rs|go|java|cs|lua|lean)$/i;
const WORD = /[\p{L}\p{N}_$]/u;
const MAX = 1024 * 1024;

function walk(root, dir = root, out = [], check = () => true) {
    if (!check()) return out;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
        if (!check()) break;
        const p = path.join(dir, e.name);
        if (e.isDirectory() && !SKIP.has(e.name)) walk(root, p, out, check);
        else if (e.isFile()) out.push(p);
    }
    return out;
}

function offsets(text, name) {
    const result = [];
    if (!name) return result;
    for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + name.length)) {
        if (!WORD.test(text[i - 1] || '') && !WORD.test(text[i + name.length] || '')) result.push(i);
    }
    return result;
}
function fastBoundaryMatch(text, name) { return !!name && text.includes(name); }

// 1 = code; template interpolations are code, but their surrounding literal is not.
function maskNonCode(text) {
    const code = new Uint8Array(text.length);
    const states = [{ mode: 'code' }];
    for (let i = 0; i < text.length; i++) {
        const state = states[states.length - 1];
        const c = text[i], next = text[i + 1];
        if (state.mode === 'code') {
            if (c === '}' && state.depth === 0) { states.pop(); continue; }
            if (state.depth !== undefined) {
                if (c === '{') state.depth++;
                if (c === '}') state.depth--;
            }
            if (c === '/' && (next === '/' || next === '*')) {
                states.push({ mode: next === '/' ? 'line' : 'block' }); i++; continue;
            }
            if (c === '/' && (!state.prev || /[=(,:;[!&|?{}]/.test(state.prev))) {
                states.push({ mode: 'regex', inClass: false }); state.prev = 'x'; continue;
            }
            if (c === '"' || c === "'" || c === '`') {
                states.push({ mode: c }); state.prev = 'x'; continue;
            }
            if (!/\s/.test(c)) state.prev = c;
            code[i] = 1;
        } else if (state.mode === 'line') {
            if (c === '\n') { states.pop(); code[i] = 1; }
        } else if (state.mode === 'block') {
            if (c === '*' && next === '/') { states.pop(); i++; }
        } else if (c === '\\') i++;
        else if (state.mode === '`' && c === '$' && next === '{') {
            states.push({ mode: 'code', depth: 0 }); i++;
        } else if (state.mode === 'regex') {
            if (c === '[') state.inClass = true;
            if (c === ']') state.inClass = false;
            if ((c === '/' && !state.inClass) || c === '\n') states.pop();
        } else if (c === state.mode || (c === '\n' && state.mode !== '`')) states.pop();
    }
    return code;
}

function isDispatchKey(line, index, name) {
    return /^\s*:(?!:)/.test(line.slice(index + name.length)) && /^(?:\s*|.*[,{]\s*)$/.test(line.slice(0, index));
}
const IMPORT_SPEC = /(?:\b(?:from|import)\s*|\brequire\s*\(\s*)['"]([^'"\r\n]+)['"]/g;
function aliasConfigNear(dir, root, cache) {
    if (cache.has(dir)) return cache.get(dir);
    let result = null;
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
        const candidate = path.join(dir, name);
        let json;
        try {
            const real = fs.realpathSync.native(candidate);
            if (!isPathInside(real, root)) continue;
            json = fs.readFileSync(real, 'utf8');
        } catch (error) {
            if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM'].includes(error.code)) continue;
            throw error;
        }
        let options;
        try {
            const withoutComments = json.replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token[0] === '"' ? token : ' ');
            options = JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, token => token[0] === '"' ? token : '')).compilerOptions;
        } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        if (options) result = { base: path.resolve(dir, typeof options.baseUrl === 'string' ? options.baseUrl : '.'), baseUrl: typeof options.baseUrl === 'string', paths: options.paths };
        break;
    }
    if (!result && dir !== root) result = aliasConfigNear(path.dirname(dir), root, cache);
    cache.set(dir, result);
    return result;
}

function aliasCandidates(spec, config) {
    if (!config) return [];
    const { base, baseUrl, paths } = config;
    const matches = [];
    for (const [key, targets] of Object.entries(paths || {})) {
        if (!Array.isArray(targets)) continue;
        const i = key.indexOf('*');
        if (i < 0) { if (key === spec) matches.push({ rank: Infinity, targets, capture: '' }); continue; }
        const pre = key.slice(0, i), post = key.slice(i + 1);
        if (spec.length >= pre.length + post.length && spec.startsWith(pre) && spec.endsWith(post)) {
            matches.push({ rank: pre.length, targets, capture: spec.slice(pre.length, spec.length - post.length) });
        }
    }
    const best = matches.sort((a, b) => b.rank - a.rank)[0];
    const candidates = best ? best.targets.filter(x => typeof x === 'string').map(x => path.resolve(base, x.replace('*', () => best.capture))) : [];
    if (baseUrl) candidates.push(path.resolve(base, spec));
    return candidates;
}

function looksLikeImporter(text, declBase, aliasMap, declAbs, fromAbs) {
    const declarations = typeof declAbs === 'string' ? new Set([declAbs]) : declAbs;
    for (const [, spec] of text.split('\n', 120).join('\n').matchAll(IMPORT_SPEC)) {
        if (declarations) {
            const candidates = spec.startsWith('.') && fromAbs ? [path.resolve(path.dirname(fromAbs), spec)] : aliasCandidates(spec, aliasMap);
            for (const base of candidates) for (const d of declarations) {
                const ext = path.extname(d);
                if (d === base || (ext && d.slice(0, -ext.length) === base) ||
                    (path.basename(d, ext) === 'index' && path.dirname(d) === base)) return true;
            }
        } else if (path.posix.basename(spec).replace(/\.[^.]+$/, '') === declBase) return true;
    }
    return false;
}

function matchesGlob(glob, rel) {
    const entries = (Array.isArray(glob) ? glob : String(glob || '').split(',')).map(x => x.trim()).filter(Boolean);
    if (!entries.length) return true;
    const matches = pat => {
        const anchored = pat.startsWith('/');
        pat = pat.replace(/^\//, '');
        return path.posix.matchesGlob(!anchored && !pat.includes('/') ? path.posix.basename(rel) : rel, pat);
    };
    const positives = entries.filter(x => !x.startsWith('!'));
    return (!positives.length || positives.some(matches)) && !entries.some(x => x.startsWith('!') && matches(x.slice(1)));
}

async function findReferences(opts) {
    const { indexer, signal } = opts;
    signal?.throwIfAborted();
    const name = String(opts.name || '').trim();
    if (!name) throw new Error('References 需要 name');
    const start = Date.now();
    const elapsed = () => Date.now() - start;
    const limit = Math.max(1, Math.floor(Number(opts.limit) || 50));
    const maxPerFile = Math.max(1, Math.floor(Number(opts.maxPerFile) || 5));
    const budgetMs = Math.max(0, Number(opts.budgetMs ?? 4000) || 0);
    let degraded = false;
    const check = () => {
        signal?.throwIfAborted();
        if (elapsed() >= budgetMs) { degraded = true; return false; }
        return true;
    };
    const root = fs.realpathSync.native(opts.root);
    const requested = path.resolve(root, opts.path || '.');
    if (!isPathInside(requested, root)) throw new Error('Access denied: path is outside project root');
    let target;
    try { target = fs.realpathSync.native(requested); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (target && !isPathInside(target, root)) throw new Error('Access denied: path is outside project root');
    if (target && !opts.fileFilter && typeof indexer?.references === 'function') {
        let native = null;
        try {
            native = await indexer.references(root, {
                name,
                ...(opts.path ? { path: toPosixRelative(root, target) || '.' } : {}),
                ...(opts.glob !== undefined ? { glob: opts.glob } : {}),
                ...(opts.ignoreDirs !== undefined ? { ignoreDirs: opts.ignoreDirs } : {}),
                ...(opts.includeTests !== undefined ? { includeTests: opts.includeTests } : {}),
                limit,
                maxPerFile,
                budgetMs,
            });
        } catch {
            signal?.throwIfAborted();
            native = null;
        }
        signal?.throwIfAborted();
        if (native && typeof native === 'object' && Array.isArray(native.declarations) && Array.isArray(native.usages)) {
            return {
                ...native,
                name: native.name || name,
                root: native.root || root,
                imports: Array.isArray(native.imports) ? native.imports : [],
                folded: Array.isArray(native.folded) ? native.folded : [],
                counts: native.counts && typeof native.counts === 'object'
                    ? native.counts
                    : { 'import-bound': 0, 'code-lexical': 0, 'dispatch-key': 0, 'non-code': 0 },
                limit: native.limit ?? limit,
                maxPerFile: native.maxPerFile ?? maxPerFile,
                budgetMs: native.budgetMs ?? budgetMs,
            };
        }
    }
    const fileList = !target ? [] : fs.statSync(target).isDirectory() ? walk(root, target, [], check) : [target];
    const files = fileList.map(abs => ({ abs, file: toPosixRelative(root, abs) })).filter(({file}) =>
        SOURCE.test(file) && (opts.includeTests !== false || !TEST.test(file)) && matchesGlob(opts.glob, file) &&
        (!opts.fileFilter || opts.fileFilter(file)));
    const archive = f => Number(/(?:^|\/)(?:vendor|study|_asar-research)(?:\/|$)/.test(f));
    files.sort((a, b) => archive(a.file) - archive(b.file) || Number(TEST.test(a.file)) - Number(TEST.test(b.file)) || a.file.localeCompare(b.file));
    const declarations = [], imports = [], usages = [], importerText = new Map();
    const counts = { 'import-bound': 0, 'code-lexical': 0, 'dispatch-key': 0, 'non-code': 0 };
    let filesScanned = 0, cursor = 0;
    async function read(abs) {
        try {
            const real = await fs.promises.realpath(abs);
            if (!isPathInside(real, root)) return null;
            const stat = await fs.promises.stat(real);
            if (!stat.isFile() || stat.size > MAX) return null;
            return await fs.promises.readFile(real, { encoding: 'utf8', signal });
        } catch { signal?.throwIfAborted(); return null; }
    }
    scan: for (; cursor < files.length && check();) {
        const batch = files.slice(cursor, cursor + 32);
        const texts = await Promise.all(batch.map(({ abs }) => read(abs)));
        for (let i = 0; i < batch.length; i++, cursor++) {
            if (!check()) break scan;
            const { file } = batch[i];
            const text = texts[i];
            if (text === null) continue;
            filesScanned++;
            if (!fastBoundaryMatch(text, name)) continue;
            const hits = offsets(text, name);
            if (!hits.length) continue;
            const mask = maskNonCode(text);
            let symbols = [];
            if (hits.some(h => mask[h]) && check()) {
                const outline = await indexer.outline(text, file);
                signal?.throwIfAborted();
                symbols = outline?.symbols || [];
                if (!outline) degraded = true;
            }
            const lines = text.split('\n');
            let li = 0, startOffset = 0;
            for (const hit of hits) {
                while (hit > startOffset + lines[li].length) startOffset += lines[li++].length + 1;
                if (!mask[hit]) { counts['non-code']++; continue; }
                const line = li + 1;
                const snippet = lines[li].trim().slice(0, 120);
                if (/^import\s|\brequire\s*\(/.test(snippet)) { imports.push({ path: file, file, line, snippet }); continue; }
                const dispatch = isDispatchKey(lines[li], hit - startOffset, name);
                const sym = !dispatch && symbols.find(s => s.name === name && s.start === line);
                if (sym) {
                    if (!declarations.some(d => d.file === file && d.line === line && d.qualified === (sym.qualified || name))) {
                        declarations.push({ path: file, file, line, qualified: sym.qualified || name, kind: sym.kind });
                    }
                } else {
                    usages.push({ path: file, file, line, snippet, dispatch, test: TEST.test(file), chain: enclosingChain(symbols, line) });
                    if (!importerText.has(file)) importerText.set(file, lines.slice(0, 120).join('\n'));
                }
            }
        }
    }
    const declarationFiles = new Set(declarations.map(d => d.file));
    const declAbs = new Set([...declarationFiles].map(f => path.join(root, f)));
    const bound = new Map(), aliases = new Map();
    const rank = { 'import-bound': 0, 'code-lexical': 1, 'dispatch-key': 2 };
    for (const u of usages) {
        if (!bound.has(u.file)) {
            const abs = path.join(root, u.file);
            bound.set(u.file, declarationFiles.has(u.file) || (declAbs.size > 0 &&
                looksLikeImporter(importerText.get(u.file), null, aliasConfigNear(path.dirname(abs), root, aliases), declAbs, abs)));
        }
        u.confidence = u.dispatch ? 'dispatch-key' : bound.get(u.file) ? 'import-bound' : 'code-lexical';
        counts[u.confidence]++;
    }
    usages.sort((a, b) => rank[a.confidence] - rank[b.confidence] || archive(a.file) - archive(b.file) ||
        Number(a.test) - Number(b.test) || a.file.localeCompare(b.file) || a.line - b.line);
    const perFile = new Map(), fold = new Map(), kept = [];
    for (const u of usages) {
        const n = perFile.get(u.file) || 0;
        if (n < maxPerFile) { kept.push(u); perFile.set(u.file, n + 1); }
        else fold.set(u.file, (fold.get(u.file) || 0) + 1);
    }
    return { name, root, declarations, imports, usages: kept.slice(0, limit), folded: [...fold].map(([file, n]) => ({ path: file, file, count: n, n })),
        counts, filesScanned, filesSkippedByBudget: files.length - cursor, totalFiles: files.length,
        elapsedMs: elapsed(), budgetMs, degraded, truncated: kept.length > limit, limit, maxPerFile };
}

function renderReferences(r) {
    return [`## References · ${r.name}`, `- 声明：${r.declarations.map(d => `${d.file}:${d.line} (${d.kind})`).join('、') || '未找到'}`,
        `- 扫描 ${r.filesScanned}/${r.totalFiles} 文件 · ${r.elapsedMs}ms / ${r.budgetMs}ms · degraded=${r.degraded} · truncated=${r.truncated}`,
        ...r.usages.map(u => `- ${u.file}:${u.line} (${u.confidence})${u.chain ? ` [${u.chain}]` : ''} ${u.snippet}`),
        ...r.imports.map(i => `- 导入 ${i.file}:${i.line} ${i.snippet}`),
        ...r.folded.map(f => `- ${f.file} (+${f.n} more in this file)`)].join('\n');
}

module.exports = { findReferences, renderReferences, maskNonCode, fastBoundaryMatch, isDispatchKey, looksLikeImporter, walk };
