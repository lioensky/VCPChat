export function createRenderTemplateCache(options, getSettings) {
    // Cache inert HTML templates + lazy tool descriptors, never DOM / postprocessing /
    // message objects. Runtime registrations are regenerated on every cache hit.
    const RENDER_PIPELINE_VERSION = '2026-12-17-tcr-summary-chip-v6';
    const DEFAULT_RENDER_HTML_CACHE_MAX_BYTES = 20 * 1024 * 1024;
    const DEFAULT_RENDER_HTML_CACHE_MAX_ENTRIES = 500;
    const RENDER_HTML_CACHE_MAX_BYTES = Math.max(
        1024 * 1024,
        Number(options.renderHtmlCacheMaxBytes) || DEFAULT_RENDER_HTML_CACHE_MAX_BYTES
    );
    const RENDER_HTML_CACHE_MAX_ENTRIES = Math.max(
        10,
        Number(options.renderHtmlCacheMaxEntries) || DEFAULT_RENDER_HTML_CACHE_MAX_ENTRIES
    );
    const RENDER_HTML_CACHE_MAX_SINGLE_BYTES = 1024 * 1024;
    const RENDER_HTML_CACHE_MAX_TEXT_LENGTH = 512 * 1024;
    const renderHtmlCache = new Map();
    let renderHtmlCacheBytes = 0;
    const renderHtmlCacheStats = {
        hits: 0,
        misses: 0,
        skips: 0,
        evictions: 0
    };

    function estimateStringBytes(str) {
        return typeof str === 'string' ? str.length * 2 : 0;
    }

    function buildRenderSettingsFingerprint(settings = {}) {
        // 仅纳入会影响 Markdown → raw HTML 或按钮标记处理的稳定设置；后续新增渲染相关设置时可 bump RENDER_PIPELINE_VERSION。
        return JSON.stringify({
            enableAiMessageButtons: settings.enableAiMessageButtons !== false
        });
    }

    function shouldBypassRenderHtmlCache(text) {
        return typeof text !== 'string' || !text || text.length > RENDER_HTML_CACHE_MAX_TEXT_LENGTH;
    }

    function buildRenderSourceFingerprint(text) {
        // Two 32-bit accumulators in one traversal. This is a probabilistic cache
        // fingerprint, not a cryptographic identity or a proof of source equality.
        let first = 0x811c9dc5;
        let second = 0x9e3779b9;
        for (let i = 0; i < text.length; i++) {
            const char = text.charCodeAt(i);
            first = Math.imul(first ^ char, 0x01000193);
            second = Math.imul(second ^ char, 0x5bd1e995);
            second ^= second >>> 13;
        }
        return JSON.stringify([
            first >>> 0, second >>> 0, text.length, text.slice(0, 64), text.slice(-64)
        ]);
    }

    function buildRenderHtmlCacheKey(text, options = {}) {
        const settings = options.settings || getSettings();
        const messageRole = options.messageRole || 'assistant';
        const depth = options.depth ?? 0;

        return [
            RENDER_PIPELINE_VERSION,
            messageRole,
            depth,
            buildRenderSettingsFingerprint(settings),
            options.resultOrdinal || 0,
            Boolean(options.batchDomain),
            buildRenderSourceFingerprint(text)
        ].join('|');
    }

    function getRenderHtmlCache(key) {
        const entry = renderHtmlCache.get(key);
        if (!entry) return null;

        renderHtmlCache.delete(key);
        entry.lastUsed = Date.now();
        entry.hits += 1;
        renderHtmlCache.set(key, entry);
        renderHtmlCacheStats.hits += 1;

        return entry.template;
    }

    function trimRenderHtmlCache() {
        while (
            renderHtmlCacheBytes > RENDER_HTML_CACHE_MAX_BYTES ||
            renderHtmlCache.size > RENDER_HTML_CACHE_MAX_ENTRIES
        ) {
            const oldestKey = renderHtmlCache.keys().next().value;
            if (oldestKey === undefined) break;

            const oldest = renderHtmlCache.get(oldestKey);
            renderHtmlCacheBytes -= oldest?.size || 0;
            renderHtmlCache.delete(oldestKey);
            renderHtmlCacheStats.evictions += 1;
        }
    }

    function setRenderHtmlCache(key, template) {
        // Lazy payloads are necessary to restore tools after DOM cleanup; include them
        // and metadata in the budget rather than hiding them in an unbounded side map.
        const size = estimateStringBytes(key) + estimateStringBytes(template.html)
            + template.tools.reduce((bytes, entry) => bytes
                + estimateStringBytes(entry.id) + estimateStringBytes(entry.type)
                + estimateStringBytes(entry.raw) + estimateStringBytes(JSON.stringify(entry.meta)) + 8, 0);
        if (size <= 0 || size > RENDER_HTML_CACHE_MAX_SINGLE_BYTES) {
            return;
        }

        if (renderHtmlCache.has(key)) {
            const old = renderHtmlCache.get(key);
            renderHtmlCacheBytes -= old?.size || 0;
            renderHtmlCache.delete(key);
        }

        renderHtmlCache.set(key, {
            template,
            size,
            hits: 0,
            lastUsed: Date.now()
        });
        renderHtmlCacheBytes += size;

        trimRenderHtmlCache();
    }


    function clearTemplates() {
        renderHtmlCache.clear();
        renderHtmlCacheBytes = 0;
    }

    function getRenderHtmlCacheStats() {
        return { entries: renderHtmlCache.size, bytes: renderHtmlCacheBytes, ...renderHtmlCacheStats };
    }

    return {
        renderHtmlCacheStats, shouldBypassRenderHtmlCache, buildRenderSourceFingerprint, buildRenderHtmlCacheKey, getRenderHtmlCache, setRenderHtmlCache, clearTemplates, getRenderHtmlCacheStats
    };
}
