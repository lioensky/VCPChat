// 从 .md 打开的文档：在原有的连续编辑、阅读预览、混合源码中编辑，保存回原文件（主进程 modules/scriptorium/markdownFiles）。
// - 相对图片：按 .md 所在文件夹换成本机地址（只换显示用的 HTML，正文不变）。可读取的范围是它所在的 Git 仓库，
//   不在仓库中时为它所在的文件夹；范围外的图片不加载。
// - 链接：网页地址交给系统浏览器；文内 #锚点 跳转到对应位置；相对 .md 在文坊中打开；相对 .html 在文坊中作为网页打开；
//   其他文件在资源管理器中显示。编辑面中点击链接只放置光标，按住 Ctrl 点击才打开；阅读预览中直接点击打开。
// - 外部修改：主进程监视当前这份 .md。本地没有修改时自动重新载入；本地也有未保存的修改时，在文档上方询问保留哪一边；
//   文件被删除或移走时提示，保存后会在原处重新写出。
(() => {
    'use strict';
    const UI = window.ScriptoriumFileViews;
    if (!UI?.on) return;
    const { make, button, escapeHtml } = UI;
    const api = () => window.scriptoriumAPI;
    const session = () => window.ScriptoriumFileSession;
    const current = () => session()?.current?.() || null;
    const isMarkdown = (doc) => /\.(md|markdown)$/i.test(String(doc?.filePath || ''));
    const samePath = (a, b) => Boolean(a && b) && String(a).replace(/\\/g, '/').toLowerCase() === String(b).replace(/\\/g, '/').toLowerCase();

    // ---------- 相对图片 ----------
    // 带协议（http:、data:、file:，以及 C: 这样的盘符）、以 / \ # 开头的地址不变。
    const absolute = (url) => /^([a-z][a-z0-9+.-]*:|[\\/#])/i.test(url);
    function resolvePath(dir, relative) {
        let rel = relative.split('#')[0].split('?')[0];
        try { rel = decodeURIComponent(rel); } catch (_) { /* 原样使用 */ }
        const parts = String(dir).replace(/\\/g, '/').replace(/\/$/, '').split('/');
        for (const segment of rel.replace(/\\/g, '/').split('/')) {
            if (!segment || segment === '.') continue;
            if (segment === '..') { if (parts.length > 1) parts.pop(); continue; }
            parts.push(segment);
        }
        return parts.join('/');
    }
    const inside = (target, root) => {
        const t = target.toLowerCase();
        const r = String(root).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
        return t === r || t.startsWith(`${r}/`);
    };
    const fileUrl = (target) => {
        const clean = String(target).replace(/^\/+/, '');
        return `file:///${clean.split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')}`;
    };
    const MEDIA = /(<(?:img|source|video|audio)\b[^>]*?\s(?:src|poster)\s*=\s*)(["'])([^"']*)\2/gi;
    const MD_IMAGE = /!\[((?:[^\]\\]|\\.)*)\]\((?:<([^>\r\n]+)>|([^\s()\r\n]+(?:\([^\s()\r\n]*\)[^\s()\r\n]*)*)|([^()\r\n]+?))([ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*\)/g;
    const MD_IMAGE_REF = /^( {0,3}\[[^\]]+\]:[ \t]+)(?:<([^>\r\n]+)>|(\S+))([ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\))?[ \t]*)$/gm;
    const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)(?:[?#].*)?$/i;
    const MAX_PREVIEW_CHARS = 20 * 1024 * 1024;
    function resolveMarkdownMediaUrl(rawUrl, markdownFile) {
        const raw = String(rawUrl || '').trim();
        if (!raw || absolute(raw) || !markdownFile?.dir) return null;
        const target = resolvePath(markdownFile.dir, raw);
        if (!inside(target, markdownFile.root || markdownFile.dir)) return null;
        return fileUrl(target);
    }
    function rewritePlainMarkdownSegment(segment, markdownFile) {
        const withMdImages = segment.replace(MD_IMAGE, (match, alt, bracketed, plain, loose, title = '') => {
            const resolved = resolveMarkdownMediaUrl(bracketed || plain || loose, markdownFile);
            if (!resolved) return match;
            return `![${alt}](${resolved}${title})`;
        });
        const withRefs = withMdImages.replace(MD_IMAGE_REF, (match, prefix, bracketed, plain, tail = '') => {
            const raw = bracketed || plain;
            if (!IMAGE_EXT.test(raw)) return match;
            const resolved = resolveMarkdownMediaUrl(raw, markdownFile);
            if (!resolved) return match;
            return `${prefix}${resolved}${tail}`;
        });
        return rewrite(withRefs, markdownFile);
    }
    function rewriteOutsideInlineCode(block, markdownFile) {
        let out = '';
        let cursor = 0;
        let index = 0;
        while (index < block.length) {
            if (block[index] !== '`') {
                index += 1;
                continue;
            }
            let tickEnd = index;
            while (tickEnd < block.length && block[tickEnd] === '`') tickEnd += 1;
            const tickCount = tickEnd - index;
            const ticks = '`'.repeat(tickCount);
            let close = block.indexOf(ticks, tickEnd);
            while (close !== -1 && (block[close - 1] === '`' || block[close + tickCount] === '`')) {
                close = block.indexOf(ticks, close + 1);
            }
            if (close === -1) {
                index = tickEnd;
                continue;
            }
            if (index > cursor) out += rewritePlainMarkdownSegment(block.slice(cursor, index), markdownFile);
            const spanEnd = close + tickCount;
            out += block.slice(index, spanEnd);
            cursor = spanEnd;
            index = spanEnd;
        }
        if (cursor < block.length) out += rewritePlainMarkdownSegment(block.slice(cursor), markdownFile);
        return out;
    }
    function rewriteMarkdown(markdown, markdownFile) {
        const text = String(markdown || '');
        if (!text || !markdownFile?.dir) return text;
        const lines = text.split(/(?<=\n)/);
        let fenceChar = '';
        let fenceLen = 0;
        let buffer = '';
        let output = '';
        const flushBuffer = () => {
            if (!buffer) return;
            output += rewriteOutsideInlineCode(buffer, markdownFile);
            buffer = '';
        };
        for (const line of lines) {
            const stripped = line.replace(/[\r\n]+$/, '');
            if (!fenceChar) {
                const open = stripped.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
                if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
                    flushBuffer();
                    fenceChar = open[1][0];
                    fenceLen = open[1].length;
                    output += line;
                    continue;
                }
                buffer += line;
                continue;
            }
            output += line;
            const close = stripped.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
            if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
                fenceChar = '';
                fenceLen = 0;
            }
        }
        flushBuffer();
        return output;
    }
    function rewrite(html, markdownFile) {
        return String(html || '').replace(MEDIA, (match, head, quote, url) => {
            const raw = url.trim().replace(/&amp;/g, '&');
            if (!raw || absolute(raw)) return match;
            const target = resolvePath(markdownFile.dir, raw);
            if (!inside(target, markdownFile.root || markdownFile.dir)) return `${head}${quote}${quote} data-scriptorium-outside="${encodeURIComponent(raw)}"`;
            return `${head}${quote}${fileUrl(target)}${quote}`;
        });
    }
    // scriptorium.js 的资源解析先问这里。
    window.ScriptoriumMarkdownFile = Object.freeze({
        resolver(base) {
            const markdownFile = current()?.markdownFile;
            if (!markdownFile?.dir) return base;
            return { ...(base || {}), resolveHtml: (html) => rewrite(base?.resolveHtml?.(html) || String(html || ''), markdownFile) };
        },
        _rewrite: rewrite,
        _rewriteMarkdown: rewriteMarkdown,
    });

    // ---------- 气泡预览（独立窗 + 内嵌） ----------
    const MD_DEFAULT_BUBBLE_KEY = 'scriptorium:md-default-bubble';
    const previewBtn = document.getElementById('vchat-preview-btn');
    const bubbleToggleBtn = document.getElementById('md-bubble-toggle-btn');
    const bubbleHost = document.getElementById('vchat-bubble-host');
    const bubbleFrame = document.getElementById('vchat-bubble-frame');
    const bubbleDocName = document.getElementById('vchat-bubble-doc-name');
    const defaultBubbleCheckbox = document.getElementById('md-default-bubble-checkbox');
    let previewBusy = false;
    let embeddedOpen = false;
    let embeddedFrameReady = false;
    let embeddedRenderSeq = 0;
    let pendingEmbeddedPayload = null;
    let cachedViewerAppearance = null;
    let cachedViewerAppearanceAt = 0;
    let lastMarkdownPath = '';
    let defaultBubbleEnabled = (() => {
        try {
            return typeof localStorage !== 'undefined'
                && localStorage.getItem(MD_DEFAULT_BUBBLE_KEY) === '1';
        } catch {
            return false;
        }
    })();

    function readDefaultBubblePreference() {
        return defaultBubbleEnabled;
    }

    function writeDefaultBubblePreference(enabled) {
        defaultBubbleEnabled = Boolean(enabled);
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(MD_DEFAULT_BUBBLE_KEY, defaultBubbleEnabled ? '1' : '0');
            }
        } catch { /* ignore storage errors */ }
    }

    function currentThemeName() {
        return document.body?.classList?.contains?.('light-theme') ? 'light' : 'dark';
    }

    function currentZoomPercent() {
        const text = String(document.getElementById('zoom-value')?.textContent || '100');
        const parsed = parseInt(text, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
    }

    async function ensureViewerAppearance() {
        if (cachedViewerAppearance && Date.now() - cachedViewerAppearanceAt < 5000) {
            return cachedViewerAppearance;
        }
        try {
            const res = await api()?.loadViewerAppearance?.();
            if (res?.success && res.settings) {
                cachedViewerAppearance = res.settings;
                cachedViewerAppearanceAt = Date.now();
                return cachedViewerAppearance;
            }
        } catch { /* fallback to default viewer theme */ }
        return cachedViewerAppearance;
    }

    function postToEmbeddedFrame(message) {
        try {
            bubbleFrame?.contentWindow?.postMessage(message, '*');
        } catch { /* ignore cross-frame teardown */ }
    }

    function buildPreviewMarkdownFor(doc) {
        session()?.flush?.();
        const raw = session()?.source?.();
        if (typeof raw !== 'string') return null;
        if (raw.length > MAX_PREVIEW_CHARS) return { tooLarge: true };
        return {
            text: doc.markdownFile?.dir ? rewriteMarkdown(raw, doc.markdownFile) : raw,
        };
    }

    function syncBubbleButtons(doc) {
        const md = isMarkdown(doc);
        if (previewBtn) previewBtn.hidden = !md;
        if (bubbleToggleBtn) {
            bubbleToggleBtn.hidden = !md;
            bubbleToggleBtn.setAttribute('aria-pressed', String(md && embeddedOpen));
        }
        if (defaultBubbleCheckbox) {
            defaultBubbleCheckbox.checked = readDefaultBubblePreference();
        }
    }

    function closeEmbeddedBubble() {
        document.body?.classList?.remove?.('scriptorium-bubble-open');
        if (!embeddedOpen && bubbleHost?.hidden !== false) return;
        embeddedOpen = false;
        pendingEmbeddedPayload = null;
        if (bubbleHost) bubbleHost.hidden = true;
        if (bubbleToggleBtn) bubbleToggleBtn.setAttribute('aria-pressed', 'false');
        postToEmbeddedFrame({ type: 'scriptorium-embedded-clear' });
        const fp = document.getElementById('find-panel');
        const fi = document.getElementById('find-input');
        if (fp && !fp.hidden && fi) {
            setTimeout(() => fi.dispatchEvent(new Event('input', { bubbles: true })), 0);
        }
    }

    async function renderInEmbeddedBubble(doc) {
        if (!bubbleHost || !bubbleFrame || !isMarkdown(doc)) return;
        const built = buildPreviewMarkdownFor(doc);
        if (!built) {
            UI.toast('未能读取当前 Markdown 内容。');
            return;
        }
        if (built.tooLarge) {
            UI.toast('文档超过 20 MB，暂不通过气泡阅读打开。');
            return;
        }
        const reqSeq = ++embeddedRenderSeq;
        embeddedOpen = true;
        bubbleHost.hidden = false;
        document.body?.classList?.add?.('scriptorium-bubble-open');
        if (bubbleDocName) bubbleDocName.textContent = doc.name || 'Markdown';
        if (bubbleToggleBtn) bubbleToggleBtn.setAttribute('aria-pressed', 'true');
        if (defaultBubbleCheckbox) defaultBubbleCheckbox.checked = readDefaultBubblePreference();

        const theme = currentThemeName();
        const zoom = currentZoomPercent();
        const settings = await ensureViewerAppearance();
        if (!embeddedOpen || reqSeq !== embeddedRenderSeq) return;

        const payload = {
            type: 'scriptorium-embedded-render',
            text: built.text,
            theme,
            settings,
            zoom,
        };

        const desiredSrc = `../modules/text-viewer.html?embedded=1&theme=${encodeURIComponent(theme)}`;
        if (!bubbleFrame.getAttribute('src')) {
            embeddedFrameReady = false;
            pendingEmbeddedPayload = payload;
            bubbleFrame.setAttribute('src', desiredSrc);
            return;
        }
        if (!embeddedFrameReady) {
            pendingEmbeddedPayload = payload;
            return;
        }
        postToEmbeddedFrame(payload);
    }

    async function openInPopupViewer() {
        const doc = UI.doc();
        if (!isMarkdown(doc) || previewBusy) return;
        const openInViewer = api()?.openMarkdownInViewer;
        if (!openInViewer) {
            UI.toast('当前环境不支持气泡预览。');
            return;
        }
        previewBusy = true;
        if (previewBtn) previewBtn.disabled = true;
        try {
            const built = buildPreviewMarkdownFor(doc);
            if (!built) {
                UI.toast('未能读取当前 Markdown 内容。');
                return;
            }
            if (built.tooLarge) {
                UI.toast('文档超过 20 MB，暂不通过气泡预览打开。');
                return;
            }
            const title = doc.name ? `${doc.name} · 气泡预览` : '气泡预览';
            await openInViewer(built.text, title, currentThemeName());
        } catch (error) {
            UI.toast(`未能打开气泡预览：${error?.message || error}`);
        } finally {
            previewBusy = false;
            if (previewBtn) previewBtn.disabled = false;
        }
    }

    if (previewBtn) {
        previewBtn.addEventListener('click', () => { void openInPopupViewer(); });
    }
    if (bubbleToggleBtn) {
        bubbleToggleBtn.addEventListener('click', () => {
            const doc = UI.doc();
            if (!isMarkdown(doc)) return;
            if (embeddedOpen) closeEmbeddedBubble();
            else void renderInEmbeddedBubble(doc);
        });
    }
    if (defaultBubbleCheckbox) {
        defaultBubbleCheckbox.addEventListener('change', () => {
            writeDefaultBubblePreference(Boolean(defaultBubbleCheckbox.checked));
        });
    }

    document.querySelectorAll?.('.surface-mode')?.forEach?.((modeBtn) => {
        modeBtn.addEventListener('click', () => {
            if (embeddedOpen) closeEmbeddedBubble();
        });
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('message', (event) => {
            if (!bubbleFrame || event.source !== bubbleFrame.contentWindow) return;
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'scriptorium-embedded-ready') {
                embeddedFrameReady = true;
                if (pendingEmbeddedPayload && embeddedOpen) {
                    const payload = pendingEmbeddedPayload;
                    pendingEmbeddedPayload = null;
                    postToEmbeddedFrame(payload);
                }
                return;
            }
            if (data.type === 'scriptorium-embedded-open-find') {
                document.getElementById('find-btn')?.click?.();
                return;
            }
            if (data.type === 'scriptorium-embedded-zoom-step') {
                const rangeEl = document.getElementById('zoom-range');
                const delta = Number(data.delta) || 0;
                if (rangeEl && delta) {
                    const step = Number(rangeEl.step) || 5;
                    const signed = delta > 0 ? step : -step;
                    const next = Math.max(50, Math.min(200, (Number(rangeEl.value) || currentZoomPercent()) + signed));
                    rangeEl.value = String(next);
                    rangeEl.dispatchEvent(new Event('input', { bubbles: true }));
                }
                return;
            }
            if (data.type === 'scriptorium-embedded-link' && data.href) {
                void openMarkdownHref(String(data.href));
            }
        });

        const findPanel = document.getElementById('find-panel');
        const findInput = document.getElementById('find-input');
        const findScope = document.getElementById('find-scope');
        const findStatus = document.getElementById('find-status');
        const findNextBtn = document.getElementById('find-next-btn');
        const findPrevBtn = document.getElementById('find-previous-btn');
        const findCloseBtn = document.getElementById('find-close-btn');
        const syncEmbeddedFindControls = () => {
            if (!embeddedOpen || !findInput) return;
            const hasQuery = Boolean(String(findInput.value || ''));
            if (findScope) findScope.textContent = '气泡阅读';
            if (findStatus) {
                findStatus.textContent = hasQuery ? '按 Enter 查找下一个' : '输入以查找';
                findStatus.classList.toggle('empty', !hasQuery);
            }
            if (findNextBtn) findNextBtn.disabled = !hasQuery;
            if (findPrevBtn) findPrevBtn.disabled = !hasQuery;
        };
        const forwardFind = (backward = false) => {
            if (!embeddedOpen || !findInput) return;
            postToEmbeddedFrame({
                type: 'scriptorium-embedded-find',
                query: String(findInput.value || ''),
                backward,
            });
            setTimeout(() => findInput.focus(), 0);
        };
        findInput?.addEventListener('input', () => {
            if (!embeddedOpen) return;
            setTimeout(syncEmbeddedFindControls, 0);
        });
        findInput?.addEventListener('keydown', (event) => {
            if (!embeddedOpen) return;
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopImmediatePropagation();
                syncEmbeddedFindControls();
                forwardFind(event.shiftKey);
            }
        }, true);
        findNextBtn?.addEventListener('click', (event) => {
            if (!embeddedOpen) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            forwardFind(false);
        }, true);
        findPrevBtn?.addEventListener('click', (event) => {
            if (!embeddedOpen) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            forwardFind(true);
        }, true);
        findCloseBtn?.addEventListener('click', () => {
            if (embeddedOpen) postToEmbeddedFrame({ type: 'scriptorium-embedded-find', query: '' });
        });
        if (typeof MutationObserver === 'function' && findPanel) {
            const findPanelObserver = new MutationObserver(() => {
                if (!embeddedOpen) return;
                if (findPanel.hidden) {
                    postToEmbeddedFrame({ type: 'scriptorium-embedded-find', query: '' });
                } else {
                    setTimeout(syncEmbeddedFindControls, 0);
                }
            });
            findPanelObserver.observe(findPanel, { attributes: true, attributeFilter: ['hidden'] });
        }

        const outlineTreeEl = document.getElementById('outline-tree');
        outlineTreeEl?.addEventListener('click', (event) => {
            if (!embeddedOpen) return;
            const btn = event.target?.closest?.('.outline-item');
            if (!btn || !outlineTreeEl.contains(btn)) return;
            const readTitle = (el) => String(el.querySelector('.outline-item-title')?.textContent || el.textContent || '').replace(/\s+/g, ' ').trim();
            const text = readTitle(btn);
            const all = Array.from(outlineTreeEl.querySelectorAll('.outline-item'));
            const headingIndex = all.indexOf(btn);
            let sameTextIndex = 0;
            for (let i = 0; i < headingIndex; i++) {
                if (readTitle(all[i]) === text) sameTextIndex += 1;
            }
            postToEmbeddedFrame({
                type: 'scriptorium-embedded-scroll-target',
                kind: 'heading',
                text,
                headingIndex,
                sameTextIndex,
            });
        });

        const paragraphIndexEl = document.getElementById('paragraph-index');
        paragraphIndexEl?.addEventListener('click', (event) => {
            if (!embeddedOpen) return;
            const btn = event.target?.closest?.('.paragraph-item');
            if (!btn || !paragraphIndexEl.contains(btn)) return;
            const readPreview = (el) => String(el.querySelector('.paragraph-preview')?.textContent || el.textContent || '').replace(/\s+/g, ' ').trim();
            const text = readPreview(btn);
            const all = Array.from(paragraphIndexEl.querySelectorAll('.paragraph-item'));
            const idx = all.indexOf(btn);
            let sameTextIndex = 0;
            for (let i = 0; i < idx; i++) {
                if (readPreview(all[i]) === text) sameTextIndex += 1;
            }
            postToEmbeddedFrame({
                type: 'scriptorium-embedded-scroll-target',
                kind: 'paragraph',
                text,
                sameTextIndex,
            });
        });
    }

    if (typeof MutationObserver === 'function' && document.body) {
        const themeObserver = new MutationObserver(() => {
            if (document.body.classList.contains('scriptorium-file-view-open') && embeddedOpen) {
                closeEmbeddedBubble();
                return;
            }
            if (embeddedOpen) {
                postToEmbeddedFrame({ type: 'scriptorium-embedded-theme', theme: currentThemeName() });
            }
        });
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });

        const zoomValueEl = document.getElementById('zoom-value');
        if (zoomValueEl) {
            const zoomObserver = new MutationObserver(() => {
                if (embeddedOpen) {
                    postToEmbeddedFrame({ type: 'scriptorium-embedded-zoom', zoom: currentZoomPercent() });
                }
            });
            zoomObserver.observe(zoomValueEl, { childList: true, characterData: true, subtree: true });
        }

        const welcomeStateEl = document.getElementById('welcome-state');
        if (welcomeStateEl) {
            const homeObserver = new MutationObserver(() => {
                if (welcomeStateEl.hidden === false) {
                    lastMarkdownPath = '';
                    if (embeddedOpen) closeEmbeddedBubble();
                }
            });
            homeObserver.observe(welcomeStateEl, { attributes: true, attributeFilter: ['hidden'] });
        }
    }

    function handleDocumentUpdate(doc) {
        syncBubbleButtons(doc);
        if (!isMarkdown(doc) || UI.overlay?.()) {
            lastMarkdownPath = '';
            closeEmbeddedBubble();
            return;
        }
        const nextPath = String(doc.filePath || doc.name || '');
        const switchedDoc = Boolean(nextPath && !samePath(nextPath, lastMarkdownPath));
        lastMarkdownPath = nextPath;
        if (embeddedOpen || (switchedDoc && readDefaultBubblePreference())) {
            void renderInEmbeddedBubble(doc);
        }
    }

    UI.on('document', handleDocumentUpdate);
    session()?.subscribe?.(() => syncBubbleButtons(UI.doc()));
    handleDocumentUpdate(UI.doc());

    // ---------- 外部修改 ----------
    const bar = make('div', 'scriptorium-md-banner');
    bar.setAttribute('role', 'status');
    bar.hidden = true;
    const workspace = document.getElementById('document-workspace');
    (workspace?.parentElement || document.body).append(bar);
    function showBar(kind, text, actions) {
        bar.dataset.kind = kind;
        bar.replaceChildren(make('span', 'scriptorium-md-banner-text', escapeHtml(text)),
            ...actions.map(([label, primary, act]) => button(`scriptorium-file-button${primary ? ' primary' : ''}`, '', escapeHtml(label), act)));
        bar.hidden = false;
    }
    function hideBar() {
        bar.hidden = true;
        bar.dataset.kind = '';
    }
    // 原有的打开流程在有未保存的修改时显示“未保存”对话框；舍弃本地修改重新载入时，等对话框出现后选择“舍弃修改”。
    async function chooseDiscard() {
        const dialog = document.getElementById('unsaved-dialog');
        for (let tries = 0; tries < 60 && dialog?.hidden; tries += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
        if (dialog && !dialog.hidden) document.getElementById('unsaved-discard-btn')?.click();
    }
    async function reload(file, { discard = false } = {}) {
        const scrolled = ['read-host', 'render-host'].map((id) => document.getElementById(id)).filter(Boolean).map((node) => [node, node.scrollTop]);
        const opening = session()?.openPath?.(file);
        if (discard) await chooseDiscard();
        await opening;
        setTimeout(() => requestAnimationFrame(() => scrolled.forEach(([node, top]) => { node.scrollTop = top; })), 250);
    }
    let watched = '';
    UI.on('document', (doc) => {
        if (bar.dataset.kind) hideBar();
        const file = isMarkdown(doc) ? doc.filePath : '';
        if (file === watched || samePath(file, watched)) return;
        watched = file;
        void api()?.markdownFile?.('watch-file', { path: file || null }).catch(() => {});
    });
    api()?.onMarkdownEvent?.((event) => {
        const doc = current();
        if (!doc?.filePath || !samePath(event?.path, doc.filePath) || UI.overlay()) return;
        if (event.type === 'file-deleted') {
            showBar('deleted', '磁盘上已找不到这份文件（已被删除或移走）。保存后会在原处重新写出。', [['知道了', false, hideBar]]);
            return;
        }
        if (event.type !== 'file-changed') return;
        if (!doc.dirty) {
            void reload(doc.filePath);
            UI.toast('文件已在别处修改，已重新载入。');
            return;
        }
        showBar('conflict', '文件已在别处修改，本地也有未保存的修改。', [
            ['使用文件中的版本', false, () => { hideBar(); void reload(doc.filePath, { discard: true }); }],
            ['保留我的修改', true, async () => {
                hideBar();
                await api()?.markdownFile?.('accept-disk', { path: doc.filePath }).catch(() => {});
                document.getElementById('save-btn')?.click();
            }],
        ]);
    });
    // 窗口重新获得焦点或重新可见时，立即检查一次（补上监视遗漏的修改）。
    UI.on('disk-check', () => {
        const doc = current();
        if (isMarkdown(doc) && !UI.overlay()) void api()?.markdownFile?.('check-file', { path: doc.filePath }).catch(() => {});
    });

    // ---------- 链接 ----------
    const slug = (text) => String(text || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '');
    function scrollToAnchor(anchor, id) {
        const root = anchor.getRootNode();
        let wanted = id;
        try { wanted = decodeURIComponent(id); } catch (_) { /* 原样使用 */ }
        const target = root.getElementById?.(wanted) || root.querySelector?.(`[name="${CSS.escape(wanted)}"]`)
            || [...(root.querySelectorAll?.('h1, h2, h3, h4, h5, h6') || [])].find((heading) => slug(heading.textContent) === slug(wanted));
        if (target) target.scrollIntoView({ block: 'start' });
        else UI.toast(`文中没有“${wanted}”这一节。`);
    }
    // 链接到 .html：直接交给网页视图，以便带上 #锚点。
    function openPage({ path, hash }) {
        const page = window.ScriptoriumWebPage;
        return page?.open ? page.open(path, { hash }) : session()?.openPath?.(path);
    }
    async function openMarkdownHref(href) {
        const doc = current();
        if (!isMarkdown(doc) || !api()?.markdownOpenLink) return;
        try {
            const result = await api().markdownOpenLink({
                href,
                dir: doc.markdownFile?.dir || '',
            });
            if (result?.kind === 'markdown') await session()?.openPath?.(result.path);
            else if (result?.kind === 'web-page') await openPage(result);
            else if (result?.kind === 'missing') UI.toast(`找不到这个文件：${result.path}`);
            else if (result?.kind === 'revealed') UI.toast('该文件不是 Markdown 或网页，已在资源管理器中显示。');
        } catch (error) {
            UI.toast(`未能打开这个链接：${error.message}`);
        }
    }
    document.addEventListener('click', (event) => {
        const doc = current();
        if (!isMarkdown(doc) || UI.overlay() || event.button !== 0) return;
        const anchor = event.composedPath().find((node) => node?.tagName === 'A' && node.hasAttribute?.('href'));
        if (!anchor) return;
        const inRead = Boolean(event.composedPath().find((node) => node?.id === 'read-host'));
        event.preventDefault();
        if (!inRead && !(event.ctrlKey || event.metaKey)) return;
        const href = anchor.getAttribute('href').trim();
        if (href.startsWith('#')) { scrollToAnchor(anchor, href.slice(1)); return; }
        void openMarkdownHref(href);
    }, true);
})();
