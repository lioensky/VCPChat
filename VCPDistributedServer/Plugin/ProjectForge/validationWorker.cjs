'use strict';
// Supports both one-shot EOF mode and --persistent NDJSON mode.
// Rust owns timeout, cancellation and process-tree cleanup.
// Hashes cover the exact normalized text sent for validation, not encoded file bytes.
const crypto = require('node:crypto');
const path = require('node:path');
// The worker is a native file, but Node dependencies resolve through the archive.
const validatorModule = path.resolve(__dirname, '../../shared/fileKit/validator.js')
    .replace(/([\\/])app\.asar\.unpacked(?=[\\/]|$)/, '$1app.asar');
const { validateCodeStrict, diffDiagnostics, isValidatable } = require(validatorModule);
const MAX_INPUT = 64 * 1024 * 1024;
const MAX_TEXT = 8 * 1024 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const hash = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function createDiagnosticCache(maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
    const cap = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_CACHE_MAX_ENTRIES));
    const map = new Map();
    const stats = { hits: 0, misses: 0, evictions: 0 };
    return {
        get(key) {
            if (!map.has(key)) {
                stats.misses += 1;
                return undefined;
            }
            const value = map.get(key);
            map.delete(key);
            map.set(key, value);
            stats.hits += 1;
            return value;
        },
        set(key, value) {
            if (map.has(key)) map.delete(key);
            else if (map.size >= cap) {
                const oldest = map.keys().next().value;
                map.delete(oldest);
                stats.evictions += 1;
            }
            map.set(key, value);
        },
        clear() {
            map.clear();
            stats.hits = 0;
            stats.misses = 0;
            stats.evictions = 0;
        },
        getStats() {
            return { ...stats, size: map.size, maxEntries: cap };
        },
    };
}

const defaultCache = createDiagnosticCache(DEFAULT_CACHE_MAX_ENTRIES);

async function review(request, options = {}) {
    if (!request || request.protocolVersion !== 1 || typeof request.filePath !== 'string' ||
        request.filePath.length > 4096) throw new Error('Invalid validation envelope');
    for (const key of ['before', 'after']) {
        if (typeof request[key] !== 'string' || Buffer.byteLength(request[key]) > MAX_TEXT ||
            request[key].includes('\r')) throw new Error(`Invalid normalized ${key} text`);
        if (request[`${key}Hash`] !== hash(request[key])) throw new Error(`${key} hash mismatch`);
    }
    const identity = {
        protocolVersion: 1, validatorVersion: 'pf-validation-v1',
        filePath: request.filePath,
        beforeHash: request.beforeHash, afterHash: request.afterHash,
    };
    if (!isValidatable(request.filePath)) return { ...identity, state: 'unsupported' };
    const cache = options.cache === undefined ? defaultCache : options.cache;
    // Sequential per worker: bounded CPU/memory, no illusory Promise.all parallelism.
    const checked = async (text, contentHash) => {
        const cacheKey = cache ? `${request.filePath}\0${contentHash}` : null;
        if (cacheKey) {
            const cached = cache.get(cacheKey);
            if (cached !== undefined) return cached;
        }
        const diagnostics = await validateCodeStrict(request.filePath, text);
        if (!Array.isArray(diagnostics)) throw new Error('Validator returned invalid diagnostics');
        if (diagnostics.some(d => d.ruleId === 'linter-error' ||
            (!d.ruleId && /file ignored|no matching configuration/i.test(d.message || '')))) {
            throw new Error('Validator did not check the requested file');
        }
        if (cacheKey) cache.set(cacheKey, diagnostics);
        return diagnostics;
    };
    const before = await checked(request.before, request.beforeHash);
    const after = await checked(request.after, request.afterHash);
    return {
        ...identity, state: 'completed', before, after,
        introduced: diffDiagnostics(before, after),
    };
}

function writeFrame(stream, frame) {
    return new Promise((resolve, reject) => {
        if (stream.destroyed || stream.writableEnded) {
            resolve();
            return;
        }
        let settled = false;
        const done = (err) => {
            if (settled) return;
            settled = true;
            stream.removeListener('drain', onDrain);
            stream.removeListener('close', onClose);
            stream.removeListener('error', onError);
            if (err) reject(err);
            else resolve();
        };
        const onDrain = () => done();
        const onClose = () => done();
        const onError = (err) => done(err);
        const ok = stream.write(frame, err => {
            if (err) done(err);
        });
        if (ok) done();
        else {
            stream.once('drain', onDrain);
            stream.once('close', onClose);
            stream.once('error', onError);
        }
    });
}

async function runOneShot() {
    let size = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > MAX_INPUT) throw new Error('Validation input budget exceeded');
        chunks.push(chunk);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    const result = await review(JSON.parse(text));
    const frame = JSON.stringify({ ok: true, result }) + '\n';
    if (Buffer.byteLength(frame) > MAX_OUTPUT) throw new Error('Validation output budget exceeded');
    process.stdout.write(frame);
}

async function handlePersistentLine(rawBuffer, cache) {
    let id = null;
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer).replace(/\r$/, '');
        if (!text.trim()) return;
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && typeof parsed.id === 'number' && Number.isFinite(parsed.id)) {
            id = parsed.id;
        }
        const result = await review(parsed, { cache });
        const frame = JSON.stringify({ id, ok: true, result }) + '\n';
        if (Buffer.byteLength(frame) > MAX_OUTPUT) {
            throw new Error('Validation output budget exceeded');
        }
        await writeFrame(process.stdout, frame);
    } catch (error) {
        const errFrame = JSON.stringify({
            id,
            ok: false,
            error: { code: 'VALIDATION_FAILED', message: String(error && error.message || error).slice(0, 2000) },
        }) + '\n';
        await writeFrame(process.stdout, errFrame);
    }
}

async function runPersistent() {
    let pipeBroken = false;
    process.stdout.on('error', error => {
        if (error && (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED')) {
            pipeBroken = true;
            return;
        }
        process.exitCode = 1;
    });
    await writeFrame(process.stdout, JSON.stringify({
        type: 'ready',
        protocolVersion: 1,
        mode: 'persistent',
    }) + '\n');

    let lineChunks = [];
    let lineBytes = 0;
    let skippingOversized = false;

    const flushLine = async () => {
        if (pipeBroken) return;
        if (skippingOversized) {
            lineChunks = [];
            lineBytes = 0;
            skippingOversized = false;
            const errFrame = JSON.stringify({
                id: null,
                ok: false,
                error: { code: 'VALIDATION_FAILED', message: 'Validation input budget exceeded' },
            }) + '\n';
            await writeFrame(process.stdout, errFrame);
            return;
        }
        if (lineBytes === 0) return;
        const raw = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
        lineChunks = [];
        lineBytes = 0;
        await handlePersistentLine(raw, defaultCache);
    };

    for await (const chunk of process.stdin) {
        if (pipeBroken) break;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < buf.length && !pipeBroken) {
            const nl = buf.indexOf(0x0a, offset);
            if (nl === -1) {
                const slice = offset === 0 ? buf : buf.subarray(offset);
                if (!skippingOversized) {
                    lineBytes += slice.length;
                    if (lineBytes > MAX_INPUT) {
                        skippingOversized = true;
                        lineChunks = [];
                        lineBytes = 0;
                    } else if (slice.length > 0) {
                        lineChunks.push(slice);
                    }
                }
                break;
            }
            const slice = buf.subarray(offset, nl);
            if (!skippingOversized) {
                lineBytes += slice.length;
                if (lineBytes > MAX_INPUT) {
                    skippingOversized = true;
                    lineChunks = [];
                    lineBytes = 0;
                } else if (slice.length > 0) {
                    lineChunks.push(slice);
                }
            }
            await flushLine();
            offset = nl + 1;
        }
    }
    if (!pipeBroken && (skippingOversized || lineBytes > 0)) {
        await flushLine();
    }
}

async function main() {
    if (process.argv.includes('--persistent')) {
        await runPersistent();
        return;
    }
    await runOneShot();
}

if (require.main === module) main().catch(error => {
    if (!process.argv.includes('--persistent')) {
        process.stdout.write(JSON.stringify({
            ok: false, error: { code: 'VALIDATION_FAILED', message: String(error.message).slice(0, 2000) },
        }) + '\n');
    }
    process.exitCode = 1;
});

module.exports = {
    review,
    createDiagnosticCache,
    clearDiagnosticCache: () => defaultCache.clear(),
    getDiagnosticCacheStats: () => defaultCache.getStats(),
};