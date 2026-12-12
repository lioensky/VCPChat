// 文坊内嵌 VCP 气泡阅读共享通信桥：
// 统一封装主聊天外观设置读取与 5 秒缓存、iframe ready/pending 队列、主题/缩放事件同步与源窗口校验，
// 供 Markdown 文档与 .txt 文本视图各自实例化并挂载独立容器，避免重复桥接代码。
((root, factory) => {
    const bridgeModule = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = bridgeModule;
    }
    if (root) root.ScriptoriumBubbleBridge = bridgeModule;
})(typeof window !== 'undefined' ? window : null, () => {
    const APPEARANCE_TTL_MS = 5000;
    let cachedAppearance = null;
    let cachedAppearanceAt = 0;

    async function ensureViewerAppearance(loadAppearanceFn) {
        if (cachedAppearance && Date.now() - cachedAppearanceAt < APPEARANCE_TTL_MS) {
            return cachedAppearance;
        }
        const loader = typeof loadAppearanceFn === 'function'
            ? loadAppearanceFn
            : (() => (typeof window !== 'undefined' ? window.scriptoriumAPI?.loadViewerAppearance?.() : null));
        try {
            const res = await loader();
            if (res?.success && res.settings) {
                cachedAppearance = res.settings;
                cachedAppearanceAt = Date.now();
                return cachedAppearance;
            }
        } catch { /* 回退默认气泡主题 */ }
        return cachedAppearance;
    }

    function createEmbeddedBridge(options = {}) {
        const frame = options.frame || null;
        const loadAppearance = options.loadAppearance;
        let active = false;
        let frameReady = false;
        let renderSeq = 0;
        let pendingPayload = null;
        let lastShellTheme = typeof document !== 'undefined' && document.body?.classList?.contains?.('light-theme')
            ? 'light'
            : 'dark';
        let disposed = false;

        function currentThemeName() {
            if (typeof document !== 'undefined' && document.body?.classList?.contains?.('light-theme')) {
                return 'light';
            }
            return lastShellTheme;
        }

        function post(message) {
            try {
                frame?.contentWindow?.postMessage(message, '*');
            } catch { /* 忽略子帧销毁中状态 */ }
        }

        const onMessage = (event) => {
            if (disposed || !frame || event.source !== frame.contentWindow) return;
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'scriptorium-embedded-ready') {
                frameReady = true;
                if (pendingPayload && active) {
                    const payload = pendingPayload;
                    pendingPayload = null;
                    post(payload);
                }
                options.onReady?.();
                return;
            }
            if (data.type === 'scriptorium-embedded-open-find') {
                options.onOpenFind?.();
                return;
            }
            if (data.type === 'scriptorium-embedded-zoom-step') {
                const delta = Number(data.delta) || 0;
                if (delta) options.onZoomStep?.(delta);
                return;
            }
            if (data.type === 'scriptorium-embedded-link' && data.href) {
                options.onLink?.(String(data.href));
            }
        };

        const onShellState = (event) => {
            if (disposed) return;
            const detail = event?.detail;
            if (!detail || typeof detail !== 'object') return;
            if (detail.type === 'theme') {
                lastShellTheme = detail.theme === 'light' ? 'light' : 'dark';
                if (active) post({ type: 'scriptorium-embedded-theme', theme: lastShellTheme });
                options.onTheme?.(lastShellTheme);
                return;
            }
            if (detail.type === 'zoom') {
                const nextZoom = Number(detail.zoom);
                if (Number.isFinite(nextZoom) && nextZoom > 0) {
                    options.onShellZoom?.(nextZoom, active);
                }
                return;
            }
            if (detail.type === 'home' && detail.home) {
                options.onShellHome?.();
            }
        };

        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('message', onMessage);
            window.addEventListener('scriptorium:shell-state', onShellState);
        }

        async function render({ text, theme, zoom } = {}) {
            if (disposed || !frame) return false;
            const seq = ++renderSeq;
            active = true;
            const resolvedTheme = theme || currentThemeName();
            const resolvedZoom = Number.isFinite(Number(zoom)) && Number(zoom) > 0 ? Number(zoom) : 100;
            const settings = await ensureViewerAppearance(loadAppearance);
            if (disposed || !active || seq !== renderSeq) return false;

            const payload = {
                type: 'scriptorium-embedded-render',
                text: String(text || ''),
                theme: resolvedTheme,
                settings,
                zoom: resolvedZoom,
            };

            const desiredSrc = `../modules/text-viewer.html?embedded=1&theme=${encodeURIComponent(resolvedTheme)}`;
            if (!frame.getAttribute('src')) {
                frameReady = false;
                pendingPayload = payload;
                frame.setAttribute('src', desiredSrc);
                return true;
            }
            if (!frameReady) {
                pendingPayload = payload;
                return true;
            }
            post(payload);
            return true;
        }

        function clear() {
            active = false;
            pendingPayload = null;
            renderSeq += 1;
            if (frameReady) post({ type: 'scriptorium-embedded-clear' });
        }

        function postFind(query, backward = false) {
            post({
                type: 'scriptorium-embedded-find',
                query: String(query || ''),
                backward: Boolean(backward),
            });
        }

        function postZoom(zoom) {
            const next = Number(zoom);
            if (!Number.isFinite(next) || next <= 0) return;
            post({ type: 'scriptorium-embedded-zoom', zoom: next });
        }

        function postTheme(theme) {
            post({ type: 'scriptorium-embedded-theme', theme: theme === 'light' ? 'light' : 'dark' });
        }

        function postScrollTarget(target) {
            post({ type: 'scriptorium-embedded-scroll-target', ...(target || {}) });
        }

        function dispose() {
            if (disposed) return;
            disposed = true;
            clear();
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('message', onMessage);
                window.removeEventListener('scriptorium:shell-state', onShellState);
            }
        }

        return Object.freeze({
            render,
            clear,
            postFind,
            postZoom,
            postTheme,
            postScrollTarget,
            currentThemeName,
            isActive: () => active,
            dispose,
        });
    }

    return Object.freeze({
        ensureViewerAppearance,
        createEmbeddedBridge,
    });
});
