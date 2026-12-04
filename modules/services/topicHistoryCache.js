'use strict';

const fs = require('fs-extra');
const path = require('path');

function normalizeCacheKey(filePath) {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cloneHistory(history) {
    if (!Array.isArray(history)) return [];
    return typeof structuredClone === 'function'
        ? structuredClone(history)
        : JSON.parse(JSON.stringify(history));
}

function estimateHistoryBytes(history) {
    if (!Array.isArray(history) || history.length === 0) return 0;
    try {
        return Buffer.byteLength(JSON.stringify(history), 'utf8');
    } catch {
        return 0;
    }
}

/**
 * Bounded LRU cache for topic history.json arrays, validated against file mtimeMs & size
 * so external writes or background stream completions immediately bust stale entries.
 */
function createTopicHistoryCache({
    maxEntries = 10,
    maxTotalBytes = 64 * 1024 * 1024,
    statFn = fs.stat.bind(fs),
    readJsonFn = fs.readJson.bind(fs),
} = {}) {
    const entries = new Map();
    let totalBytes = 0;
    const stats = { hits: 0, misses: 0, evictions: 0, invalidations: 0 };

    function deleteEntry(key) {
        const existing = entries.get(key);
        if (!existing) return false;
        totalBytes = Math.max(0, totalBytes - (existing.bytes || 0));
        entries.delete(key);
        return true;
    }

    function trimToBudget() {
        while (entries.size > maxEntries || (entries.size > 1 && totalBytes > maxTotalBytes)) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) break;
            deleteEntry(oldestKey);
            stats.evictions += 1;
        }
    }

    async function read(filePath, { clone = false } = {}) {
        const key = normalizeCacheKey(filePath);
        let stat;
        try {
            stat = await statFn(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                if (deleteEntry(key)) stats.invalidations += 1;
                return [];
            }
            throw error;
        }

        const cached = entries.get(key);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            entries.delete(key);
            entries.set(key, cached);
            stats.hits += 1;
            return clone ? cloneHistory(cached.history) : cached.history;
        }

        stats.misses += 1;
        let history;
        try {
            history = await readJsonFn(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                if (deleteEntry(key)) stats.invalidations += 1;
                return [];
            }
            throw error;
        }
        if (!Array.isArray(history)) {
            deleteEntry(key);
            return history;
        }

        const bytes = Number.isFinite(stat?.size) && stat.size >= 0
            ? stat.size
            : estimateHistoryBytes(history);
        deleteEntry(key);
        if (maxEntries > 0 && bytes <= maxTotalBytes) {
            entries.set(key, {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                bytes,
                history,
            });
            totalBytes += bytes;
            trimToBudget();
        }
        return clone ? cloneHistory(history) : history;
    }

    function invalidate(filePath) {
        if (!filePath) return false;
        const removed = deleteEntry(normalizeCacheKey(filePath));
        if (removed) stats.invalidations += 1;
        return removed;
    }

    function invalidatePrefix(dirPrefix) {
        if (!dirPrefix) return 0;
        const normalized = normalizeCacheKey(dirPrefix);
        const prefix = normalized.endsWith(path.sep) ? normalized : normalized + path.sep;
        let removed = 0;
        for (const key of [...entries.keys()]) {
            if (key === normalized || key.startsWith(prefix)) {
                if (deleteEntry(key)) {
                    removed += 1;
                    stats.invalidations += 1;
                }
            }
        }
        return removed;
    }

    function clear() {
        entries.clear();
        totalBytes = 0;
    }

    function getStats() {
        return {
            entries: entries.size,
            bytes: totalBytes,
            maxEntries,
            maxTotalBytes,
            ...stats,
        };
    }

    return {
        read,
        invalidate,
        invalidatePrefix,
        clear,
        getStats,
    };
}

module.exports = {
    createTopicHistoryCache,
};
