'use strict';

(() => {
    function createShell(context = {}) {
        const elements = {};
        const controllers = new Set();
        let abortController = null;
        let documentDisposer = null;
        let themeDisposer = null;
        let settingsDisposer = null;
        let trustRenderDisposer = null;
        let deckResizeObserver = null;
        let lastMeasuredDeckHeight = 0;
        let appearanceFrame = 0;
        let wheelTimer = 0;
        let lastEmittedHome = Boolean(document.body?.classList?.contains('home-state'));
        let settingsDialogPort = null;
        let mode = 'edit';
        let rightSourceMode = null;
        let rightSourceOpenedMode = null;
        let zoom = 100;
        let focusMode = false;
        let scrollDocumentId = null;
        let scrollRestoreToken = 0;
        const scrollPositions = new Map();
        let islandContext = null;
        let disposed = false;

        function cacheElements() {
            document.querySelectorAll('[id]').forEach((element) => {
                elements[element.id] = element;
            });
            return elements;
        }

        function showToast(message, type = 'info', duration = 2600) {
            const region = elements['toast-region'];
            if (!region) return;
            const toast = document.createElement('div');
            toast.className = `toast ${type}`;
            toast.textContent = message;
            region.appendChild(toast);
            window.setTimeout(() => {
                toast.style.opacity = '0';
                window.setTimeout(() => toast.remove(), 180);
            }, duration);
        }

        const notificationPort = Object.freeze({
            show: showToast,
        });

        function register(controller) {
            if (controller) controllers.add(controller);
            return controller;
        }

        function updateMetrics() {
            const text = String(context.metricsPort?.text?.() || '');
            const compact = text.replace(/\s/gu, '');
            const cjkCharacters = (
                text.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) || []
            ).length;
            const nonCjkWords = (
                text
                    .replace(/[\u3400-\u9fff\uf900-\ufaff]/gu, ' ')
                    .match(/[\p{L}\p{N}]+/gu) || []
            ).length;
            if (elements['word-count']) {
                elements['word-count'].textContent =
                    `${cjkCharacters + nonCjkWords} 字`;
            }
            if (elements['character-count']) {
                elements['character-count'].textContent =
                    `${Array.from(compact).length} 字符`;
            }
        }

        function updateDocumentStatus() {
            updateIdentity();
            updateMetrics();
            updateSourceMirror();
        }

        function updateIdentity() {
            const status = context.documentPort.status();
            const homeVisible = elements['welcome-state']?.hidden === false;
            const name = homeVisible
                ? ''
                : status.currentName || '未命名文稿.vdocx';
            const location = homeVisible
                ? ''
                : status.currentPath || '尚未保存到磁盘';
            if (elements['document-title']) {
                elements['document-title'].textContent = name;
                elements['document-title'].title = location;
            }
            if (elements['focus-document-title']) {
                elements['focus-document-title'].textContent = name;
                elements['focus-document-title'].title = location;
            }
            if (elements['save-state']) {
                elements['save-state'].textContent = status.loading
                    ? '正在展开'
                    : status.saving
                        ? '正在保存'
                        : status.dirty
                            ? '有未保存修改'
                            : status.ready
                                ? '已保存'
                                : '等待落笔';
            }
            elements['document-state-dot']?.classList.toggle(
                'dirty',
                status.dirty && !status.saving
            );
            elements['document-state-dot']?.classList.toggle(
                'saved',
                status.ready && !status.dirty
            );
            [
                'save-btn',
                'save-as-btn',
                'export-flow-html-btn',
                'export-paged-html-btn',
                'export-pdf-btn',
                'create-checkpoint-btn',
            ].forEach((id) => {
                if (elements[id]) {
                    elements[id].disabled = !status.ready || status.saving;
                }
            });
            syncFocusModeControls();
        }

        function canUseFocusMode() {
            const status = context.documentPort.status();
            const documentModel = context.documentPort.document?.();
            const isDeck = documentModel?.manifest?.scene?.kind
                === context.core.PROJECT_KINDS.SLIDE_DECK;
            const workspaceVisible =
                elements['document-workspace']?.hidden === false;
            return status.ready
                && workspaceVisible
                && !isDeck
                && (mode === 'edit' || mode === 'read');
        }

        function setFocusMode(active, options = {}) {
            const next = active === true && canUseFocusMode();
            focusMode = next;
            document.body.classList.toggle('focus-mode', next);
            elements['focus-mode-btn']?.setAttribute(
                'aria-pressed',
                String(next)
            );
            if (elements['focus-mode-dock']) {
                elements['focus-mode-dock'].hidden = !next;
            }
            if (next && options.focusDock !== false) {
                elements['focus-exit-btn']?.focus({ preventScroll: true });
            }
            if (!next) {
                window.requestAnimationFrame?.(() => {
                    if (!disposed) syncDeckLayoutMetrics();
                });
            }
            return next;
        }

        function syncFocusModeControls() {
            syncSidebarTabForViewState();
            const available = canUseFocusMode();
            if (!available && focusMode) {
                setFocusMode(false, { focusDock: false });
            }
            if (elements['focus-mode-btn']) {
                elements['focus-mode-btn'].hidden = !available;
                elements['focus-mode-btn'].setAttribute(
                    'aria-pressed',
                    String(focusMode)
                );
            }
            if (elements['focus-mode-dock']) {
                elements['focus-mode-dock'].hidden = !focusMode;
            }
            const nextHome = Boolean(document.body?.classList?.contains('home-state'));
            if (nextHome !== lastEmittedHome) {
                lastEmittedHome = nextHome;
                emitShellState('home', { home: nextHome });
            }
            return available;
        }

        function surfaceMode() {
            return mode;
        }

        function updateSourceMirror(options = {}) {
            const host = elements['source-right-host'];
            if (!host) return false;
            const active = mode === 'edit' && rightSourceMode;
            host.hidden = !active;
            if (!active) return false;
            const isCss = rightSourceMode === 'source-css';
            const sourceMode = isCss ? 'css' : 'html';
            const shouldOpen = options.open === true
                || rightSourceOpenedMode !== rightSourceMode;
            if (shouldOpen) {
                context.sourceRightPort?.open?.(
                    sourceMode,
                    { focus: false }
                );
                rightSourceOpenedMode = rightSourceMode;
            } else {
                context.sourceRightPort?.syncFromModel?.({
                    preserveCursor: true,
                });
            }
            return true;
        }

        function closeRightSurface() {
            if (!rightSourceMode) return false;
            rightSourceMode = null;
            rightSourceOpenedMode = null;
            const host = elements['source-right-host'];
            if (host) host.hidden = true;
            syncSurfaceButtons();
            return true;
        }

        function setRightSourceMode(nextMode) {
            if (mode !== 'edit') {
                showToast('只有左侧为连续编辑时才能开启右侧源码', 'info');
                return false;
            }
            const normalized = nextMode === 'source-css'
                ? 'source-css'
                : nextMode === 'source-html'
                    ? 'source-html'
                    : null;
            if (!normalized) return false;
            if (rightSourceMode === normalized) {
                return closeRightSurface();
            }
            rightSourceMode = normalized;
            updateSourceMirror({ open: true });
            syncSurfaceButtons();
            return true;
        }

        function syncSurfaceButtons() {
            [
                ['render', mode === 'edit'],
                ['read', mode === 'read'],
                ['html', mode === 'source-html'],
                ['css', mode === 'source-css'],
            ].forEach(([name, active]) => {
                const button = elements[`${name}-mode-btn`];
                button?.classList.toggle('active', active);
                button?.classList.toggle(
                    'right-surface',
                    rightSourceMode === `source-${name}`
                );
                button?.setAttribute('aria-pressed', String(active));
            });
            elements['html-mode-btn']?.classList.toggle(
                'right-surface',
                rightSourceMode === 'source-html'
            );
            elements['css-mode-btn']?.classList.toggle(
                'right-surface',
                rightSourceMode === 'source-css'
            );
        }

        function resetScrollPositionsIfDocumentChanged() {
            const documentId = context.documentPort.status().documentId || null;
            if (documentId === scrollDocumentId) return;
            scrollDocumentId = documentId;
            scrollPositions.clear();
            scrollRestoreToken += 1;
        }

        function captureScrollPosition(surfaceMode = mode) {
            resetScrollPositionsIfDocumentChanged();
            if (surfaceMode === 'edit' || surfaceMode === 'read') {
                const host = elements[
                    surfaceMode === 'read' ? 'read-host' : 'render-host'
                ];
                if (!host) return false;
                scrollPositions.set(surfaceMode, {
                    left: host.scrollLeft,
                    top: host.scrollTop,
                });
                return true;
            }
            if (!surfaceMode.startsWith('source-')) return false;
            const editor = context.sourcePort?.editor?.();
            const info = editor?.getScrollInfo?.();
            if (!info) return false;
            scrollPositions.set(surfaceMode, {
                left: info.left,
                top: info.top,
            });
            return true;
        }

        function restoreScrollPosition(surfaceMode = mode) {
            resetScrollPositionsIfDocumentChanged();
            const position = scrollPositions.get(surfaceMode);
            if (!position) return false;
            const token = ++scrollRestoreToken;
            window.setTimeout(() => {
                if (disposed || mode !== surfaceMode
                    || token !== scrollRestoreToken) {
                    return;
                }
                if (surfaceMode === 'edit' || surfaceMode === 'read') {
                    const host = elements[
                        surfaceMode === 'read' ? 'read-host' : 'render-host'
                    ];
                    host?.scrollTo?.({
                        left: position.left,
                        top: position.top,
                        behavior: 'auto',
                    });
                    return;
                }
                context.sourcePort?.editor?.()?.scrollTo?.(
                    position.left,
                    position.top
                );
            }, 0);
            return true;
        }

        function activeRoot() {
            return mode === 'read'
                ? elements['read-page-stream']?.shadowRoot
                : elements['page-stream']?.shadowRoot;
        }

        const surfacePort = Object.freeze({
            mode: surfaceMode,
            activeRoot,
            editRoot: () => elements['page-stream']?.shadowRoot,
            readRoot: () => elements['read-page-stream']?.shadowRoot,
            sourceEditor: () => context.sourcePort?.editor?.() || null,
            switchMode: (nextMode, options) => switchMode(nextMode, options),
            setFocusMode,
            refreshControls: syncFocusModeControls,
            renderRead: (options) =>
                context.renderPort.renderRead(options),
            disposeRead: () =>
                context.renderPort.disposeSurface('read'),
        });

        function switchMode(nextMode, options = {}) {
            if (!context.documentPort.status().ready) return false;
            const normalized = {
                render: 'edit',
                html: 'source-html',
                css: 'source-css',
            }[nextMode] || nextMode;
            if (!['edit', 'read', 'source-html', 'source-css'].includes(normalized)) {
                return false;
            }
            resetScrollPositionsIfDocumentChanged();
            if (context.editorResolver?.()?.flush?.() === false) return false;
            if (normalized !== mode) {
                context.historyPort?.finalize?.({
                    reason: 'surface-history-finalized',
                });
                captureScrollPosition(mode);
                scrollRestoreToken += 1;
            }
            mode = normalized;
            if (mode !== 'edit' && rightSourceMode) {
                rightSourceMode = null;
                rightSourceOpenedMode = null;
                elements['source-right-host'].hidden = true;
            }
            context.historyPort?.activate?.(undefined, {
                reason: 'surface-history-activated',
            });
            context.renderPort.setMode(normalized);
            const edit = normalized === 'edit';
            const read = normalized === 'read';
            const source = normalized.startsWith('source-');
            elements['render-host'].hidden = !edit;
            elements['read-host'].hidden = !read;
            elements['source-host'].hidden = !source;
            syncSurfaceButtons();
            if (edit) context.renderPort.renderEdit({
                force: options.force === true,
            });
            else if (read) context.renderPort.renderRead({
                force: options.force === true,
            });
            else context.sourcePort?.open?.(
                normalized === 'source-html' ? 'html' : 'css',
                { focus: true }
            );
            restoreScrollPosition(normalized);
            updateSourceMirror();
            syncFocusModeControls();
            context.findPort?.refresh?.();
            return true;
        }

        function readSetting(name, fallback) {
            const val = context.settingsPort?.get?.(name);
            return val === undefined ? fallback : val;
        }

        function syncDeckLayoutMetrics() {
            const deck = document.querySelector('.command-deck');
            if (!deck) return lastMeasuredDeckHeight;
            const rectHeight = Math.round(
                deck.offsetHeight || deck.getBoundingClientRect?.().height || 0
            );
            if (rectHeight > 0 && rectHeight !== lastMeasuredDeckHeight) {
                lastMeasuredDeckHeight = rectHeight;
                document.documentElement.style.setProperty(
                    '--scriptorium-deck-actual-height',
                    `${rectHeight}px`
                );
            }
            return lastMeasuredDeckHeight;
        }

        const GENERIC_FONT_FAMILIES = new Set([
            'sans-serif',
            'serif',
            'monospace',
            'system-ui',
            'cursive',
            'fantasy',
            'ui-sans-serif',
            'ui-serif',
            'ui-monospace',
            'emoji',
            'math',
        ]);
        const DEFAULT_FONT_FALLBACK_PARTS = {
            fontUi: ['Inter', '"Segoe UI Variable"', '"Segoe UI"', 'system-ui', 'sans-serif'],
            fontSerif: ['"Noto Serif CJK SC"', '"Source Han Serif SC"', '"Songti SC"', 'SimSun', 'Georgia', 'serif'],
            fontMono: ['Consolas', '"Maple Mono"', 'monospace'],
        };
        const FONT_CSS_SPECS = [
            ['fontUi', '--scriptorium-ui'],
            ['fontSerif', '--scriptorium-serif'],
            ['fontMono', '--scriptorium-mono'],
        ];

        function formatFontStackForCss(raw, key) {
            const clean = String(raw || '').replace(/[\r\n;{}<>]/g, ' ').trim();
            if (!clean) return '';
            const rawParts = clean
                .split(',')
                .map((part) => part.replace(/["']/g, '').trim())
                .filter(Boolean);
            if (!rawParts.length) return '';

            const quotePart = (part) => {
                if (GENERIC_FONT_FAMILIES.has(part.toLowerCase())) {
                    return part.toLowerCase();
                }
                if (/[\s()0-9/\\]/.test(part)) {
                    return `"${part}"`;
                }
                return part;
            };

            const named = [];
            const generics = [];
            const seen = new Set();
            for (const part of rawParts) {
                const formatted = quotePart(part);
                const lower = part.toLowerCase();
                if (seen.has(lower)) continue;
                seen.add(lower);
                if (GENERIC_FONT_FAMILIES.has(lower)) {
                    generics.push(formatted);
                } else {
                    named.push(formatted);
                }
            }

            const defaults = DEFAULT_FONT_FALLBACK_PARTS[key] || [];
            if (!generics.length) {
                for (const def of defaults) {
                    const bare = def.replace(/["']/g, '').toLowerCase();
                    if (!seen.has(bare)) {
                        seen.add(bare);
                        if (GENERIC_FONT_FAMILIES.has(bare)) {
                            generics.push(def);
                        } else {
                            named.push(def);
                        }
                    }
                }
            }
            return [...named, ...generics].join(', ');
        }

        function setAvailableFonts(fonts = []) {
            settingsDialogPort?.setAvailableFonts?.(fonts);
        }

        function toggleSettingsDialog(force) {
            return settingsDialogPort?.toggle?.(force) || false;
        }

        function commitAppearanceTokens() {
            const rootStyle = document.documentElement?.style;
            if (!rootStyle?.setProperty) return;
            const tokens = [
                ['--scriptorium-fs-toolbar', 'fsToolbar', 11],
                ['--scriptorium-fs-sidebar', 'fsSidebar', 12],
                ['--scriptorium-fs-inspector', 'fsInspector', 11],
                ['--scriptorium-fs-popup', 'fsPopup', 12],
                ['--scriptorium-fs-micro', 'fsMicro', 7],
                ['--scriptorium-fs-reading', 'fsReading', 14],
                ['--scriptorium-fs-code', 'fsCode', 12],
                ['--scriptorium-fs-heading', 'fsHeading', 22],
            ];
            tokens.forEach(([cssVar, key, fallback]) => {
                const value = Number(readSetting(key, fallback)) || fallback;
                rootStyle.setProperty(cssVar, `${value}px`);
            });
            FONT_CSS_SPECS.forEach(([key, cssVar]) => {
                const stack = formatFontStackForCss(readSetting(key, ''), key);
                if (stack) {
                    rootStyle.setProperty(cssVar, stack);
                } else {
                    rootStyle.removeProperty?.(cssVar);
                }
            });
            if (document.body?.dataset) {
                document.body.dataset.scriptoriumReduceBlur =
                    readSetting('reduceBlur', false) === true ? 'true' : 'false';
            }
            syncDeckLayoutMetrics();
            context.sourcePort?.refresh?.();
            context.sourceRightPort?.refresh?.();
            if (typeof CustomEvent === 'function' && typeof window.dispatchEvent === 'function') {
                window.dispatchEvent(new CustomEvent('scriptorium:appearance-applied'));
            }
        }

        function applyAppearanceTokens() {
            commitAppearanceTokens();
            if (typeof window.requestAnimationFrame === 'function') {
                if (appearanceFrame) window.cancelAnimationFrame?.(appearanceFrame);
                appearanceFrame = window.requestAnimationFrame(() => {
                    appearanceFrame = 0;
                    if (!disposed) {
                        syncDeckLayoutMetrics();
                        context.sourcePort?.refresh?.();
                        context.sourceRightPort?.refresh?.();
                    }
                });
            }
        }

        const OUTLINE_COLLAPSED_KEY = 'scriptorium:outline-collapsed';
        const LINEAGE_COLLAPSED_KEY = 'scriptorium:lineage-collapsed';
        let sidebarTab = document.body?.classList?.contains('home-state') ? 'library' : 'outline';
        let wasActiveDocumentView = !document.body?.classList?.contains('home-state')
            || document.body?.classList?.contains('scriptorium-file-view-open');
        let sidebarFileViewDisposer = null;

        function readPanelPref(key) {
            try {
                return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1';
            } catch {
                return false;
            }
        }

        function writePanelPref(key, collapsed) {
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem(key, collapsed ? '1' : '0');
                }
            } catch { /* 忽略隐私模式下存储受限 */ }
        }

        function setSidebarTab(nextTab) {
            const tab = nextTab === 'library' ? 'library' : 'outline';
            sidebarTab = tab;
            const panel = elements['outline-panel'] || document.getElementById('outline-panel');
            if (panel) panel.dataset.sidebarTab = tab;
            const outlineBtn = elements['sidebar-tab-outline'] || document.getElementById('sidebar-tab-outline');
            const libraryBtn = elements['sidebar-tab-library'] || document.getElementById('sidebar-tab-library');
            if (outlineBtn) {
                outlineBtn.classList.toggle('is-active', tab === 'outline');
                outlineBtn.setAttribute('aria-selected', String(tab === 'outline'));
            }
            if (libraryBtn) {
                libraryBtn.classList.toggle('is-active', tab === 'library');
                libraryBtn.setAttribute('aria-selected', String(tab === 'library'));
            }
            return tab;
        }

        function syncSidebarTabForViewState(fileViewDoc = undefined) {
            const isHome = Boolean(document.body?.classList?.contains('home-state'));
            const fileViewOpen = fileViewDoc !== undefined
                ? Boolean(fileViewDoc)
                : Boolean(document.body?.classList?.contains('scriptorium-file-view-open'));
            const hasActiveView = !isHome || fileViewOpen;
            if (!hasActiveView) {
                if (wasActiveDocumentView || sidebarTab !== 'library') {
                    setSidebarTab('library');
                }
                wasActiveDocumentView = false;
                return;
            }
            if (!wasActiveDocumentView) {
                setSidebarTab('outline');
            }
            wasActiveDocumentView = true;
        }

        function syncPanelToggleButtons() {
            const outlineExpanded = !document.body.classList.contains('outline-collapsed');
            const lineageExpanded = !document.body.classList.contains('lineage-collapsed');
            if (elements['outline-toggle-btn']) {
                elements['outline-toggle-btn'].classList.toggle('active', outlineExpanded);
                elements['outline-toggle-btn'].setAttribute(
                    'aria-pressed',
                    String(outlineExpanded)
                );
            }
            if (elements['lineage-toggle-btn']) {
                elements['lineage-toggle-btn'].classList.toggle('active', lineageExpanded);
                elements['lineage-toggle-btn'].setAttribute(
                    'aria-pressed',
                    String(lineageExpanded)
                );
            }
        }

        function emitShellState(type, detail = {}) {
            if (typeof window?.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
            window.dispatchEvent(new CustomEvent('scriptorium:shell-state', {
                detail: { type, ...detail },
            }));
        }

        function updateZoom(value) {
            zoom = context.renderPort.setZoom(value);
            if (elements['zoom-range']) {
                elements['zoom-range'].value = String(zoom);
            }
            if (elements['zoom-value']) {
                elements['zoom-value'].textContent = `${zoom}%`;
            }
            emitShellState('zoom', { zoom });
            return zoom;
        }

        function hideIslandContextMenu() {
            const menu = elements['island-context-menu'];
            if (menu) menu.hidden = true;
            islandContext = null;
        }

        function showIslandContextMenu(x, y, payload = {}) {
            const menu = elements['island-context-menu'];
            if (!menu || !Number.isFinite(Number(payload.sourceOffset))) {
                return false;
            }
            islandContext = {
                islandId: String(payload.islandId || ''),
                sourceOffset: Number(payload.sourceOffset),
            };
            menu.hidden = false;
            const width = 202;
            const height = 58;
            menu.style.left = `${Math.max(
                8,
                Math.min(innerWidth - width - 8, Number(x) || 8)
            )}px`;
            menu.style.top = `${Math.max(
                8,
                Math.min(innerHeight - height - 8, Number(y) || 8)
            )}px`;
            return true;
        }

        function locateIslandSource() {
            const target = islandContext;
            hideIslandContextMenu();
            if (!target) return false;
            if (!switchMode('source-html')) return false;
            window.setTimeout(() => {
                if (disposed) return;
                context.sourcePort?.revealOffset?.(target.sourceOffset);
            }, 30);
            return true;
        }

        function bindControls() {
            abortController = new AbortController();
            const options = { signal: abortController.signal };
            const click = (id, handler) =>
                elements[id]?.addEventListener('click', handler, options);
            const startMenu = elements['start-menu'];
            const startMenuButton = elements['start-menu-btn'];
            const startMenuDropdown = elements['start-menu-dropdown'];
            let startMenuCloseTimer = null;

            const setStartMenuOpen = (open) => {
                window.clearTimeout(startMenuCloseTimer);
                if (open && startMenuButton) {
                    const rect = startMenuButton.getBoundingClientRect?.();
                    if (rect && rect.bottom > 0) {
                        const vw = window.innerWidth || 1280;
                        const clampedLeft = Math.max(
                            12,
                            Math.min(vw - 196, Math.round(rect.left))
                        );
                        document.documentElement.style.setProperty(
                            '--start-menu-top',
                            `${Math.round(rect.bottom + 4)}px`
                        );
                        document.documentElement.style.setProperty(
                            '--start-menu-left',
                            `${clampedLeft}px`
                        );
                    }
                }
                startMenu?.classList.toggle('open', open);
                if (startMenuDropdown) startMenuDropdown.hidden = !open;
                startMenuButton?.setAttribute('aria-expanded', String(open));
            };
            const scheduleStartMenuClose = () => {
                window.clearTimeout(startMenuCloseTimer);
                startMenuCloseTimer = window.setTimeout(
                    () => setStartMenuOpen(false),
                    180
                );
            };
            const runStartMenuAction = (action) => {
                setStartMenuOpen(false);
                return action();
            };

            startMenu?.addEventListener(
                'mouseenter',
                () => setStartMenuOpen(true),
                options
            );
            startMenu?.addEventListener(
                'mouseleave',
                scheduleStartMenuClose,
                options
            );
            startMenuDropdown?.addEventListener(
                'mouseenter',
                () => setStartMenuOpen(true),
                options
            );
            startMenuDropdown?.addEventListener(
                'mouseleave',
                scheduleStartMenuClose,
                options
            );
            startMenuButton?.addEventListener('click', (event) => {
                event.stopPropagation();
                setStartMenuOpen(!startMenu?.classList.contains('open'));
            }, options);
            document.addEventListener('click', (event) => {
                const target = event.target;
                if (!startMenu?.contains(target)
                    && !startMenuDropdown?.contains(target)) {
                    setStartMenuOpen(false);
                }
                if (!elements['island-context-menu']?.contains(target)) {
                    hideIslandContextMenu();
                }
            }, options);
            elements['island-context-menu']?.addEventListener(
                'click',
                (event) => {
                    if (event.target.closest('[data-island-action="source"]')) {
                        locateIslandSource();
                    }
                },
                options
            );

            click('minimize-btn', context.persistencePort.minimizeWindow);
            click('maximize-btn', context.persistencePort.maximizeWindow);
            click('close-btn', () => context.sessionPort.close());
            settingsDialogPort?.dispose?.();
            settingsDialogPort = window.ScriptoriumSettingsDialog?.create?.({
                elements,
                settingsPort: context.settingsPort,
                signal: abortController.signal,
            }) || null;

            const commandDeck = document.querySelector('.command-deck');
            if (commandDeck && typeof ResizeObserver === 'function') {
                deckResizeObserver?.disconnect();
                deckResizeObserver = new ResizeObserver(() => {
                    syncDeckLayoutMetrics();
                });
                deckResizeObserver.observe(commandDeck);
            }
            window.addEventListener('resize', () => {
                syncDeckLayoutMetrics();
                settingsDialogPort?.handleResize?.();
            }, options);
            window.addEventListener('storage', (event) => {
                if (event.key === window.ScriptoriumSettings?.STORAGE_KEY) {
                    context.settingsPort?.reload?.();
                }
            }, options);
            click('new-btn', () =>
                runStartMenuAction(() => context.sessionPort.create())
            );
            click('new-deck-btn', () =>
                runStartMenuAction(() => context.sessionPort.createDeck())
            );
            click('new-board-btn', () => {
                setStartMenuOpen(false);
            });
            click('home-btn', () =>
                runStartMenuAction(() => context.sessionPort.showHome())
            );
            click('welcome-new-btn', () => context.sessionPort.create());
            click('open-btn', () => context.sessionPort.open());
            click('welcome-open-btn', () => context.sessionPort.open());
            click('import-btn', () => context.sessionPort.import());
            click('save-btn', () => context.sessionPort.save(false));
            click('save-as-btn', () => context.sessionPort.save(true));
            click('export-flow-html-btn', () =>
                context.exportPort.execute('html-flow')
            );
            click('export-paged-html-btn', () =>
                context.exportPort.execute('html-paged')
            );
            click('export-pdf-btn', () =>
                context.exportPort.execute('pdf')
            );
            click('render-mode-btn', () => switchMode('edit'));
            click('read-mode-btn', () => switchMode('read'));
            click('html-mode-btn', () => switchMode('source-html'));
            click('css-mode-btn', () => switchMode('source-css'));

            ['html-mode-btn', 'css-mode-btn'].forEach((id) => {
                elements[id]?.addEventListener('contextmenu', (event) => {
                    event.preventDefault();
                    setRightSourceMode(
                        id === 'css-mode-btn'
                            ? 'source-css'
                            : 'source-html'
                    );
                }, options);
            });
            click('format-source-btn', () => context.sourcePort?.format?.());
            click('insert-media-btn', () => context.mediaPort?.open?.());
            click('insert-block-btn', () =>
                context.editorResolver?.()?.insertStructure?.(
                    elements['block-type-select']?.value || 'paragraph'
                )
            );
            click('insert-table-btn', () =>
                context.editorResolver?.()?.insertStructure?.('table')
            );
            click('zoom-out-btn', () => updateZoom(zoom - 5));
            click('zoom-in-btn', () => updateZoom(zoom + 5));
            elements['zoom-range']?.addEventListener(
                'input',
                (event) => updateZoom(event.target.value),
                options
            );
            click('sidebar-tab-outline', () => setSidebarTab('outline'));
            click('sidebar-tab-library', () => setSidebarTab('library'));
            window.addEventListener('scriptorium:library-updated', (event) => {
                if (event?.detail?.fromDrop) {
                    setSidebarTab('library');
                }
            }, options);
            click('outline-toggle-btn', () => {
                const collapsed = document.body.classList.toggle('outline-collapsed');
                writePanelPref(OUTLINE_COLLAPSED_KEY, collapsed);
                syncPanelToggleButtons();
            });
            click('lineage-toggle-btn', () => {
                const collapsed = document.body.classList.toggle('lineage-collapsed');
                writePanelPref(LINEAGE_COLLAPSED_KEY, collapsed);
                syncPanelToggleButtons();
            });
            click('focus-mode-btn', () => setFocusMode(true));
            click('focus-exit-btn', () => setFocusMode(false));
            let wheelAccum = 0;
            elements['document-workspace']?.addEventListener(
                'wheel',
                (event) => {
                    if (!(event.ctrlKey || event.metaKey)) return;
                    if (document.body.classList.contains('home-state')
                        || document.body.classList.contains('scriptorium-file-view-open')
                        || document.body.classList.contains('scriptorium-bubble-open')) {
                        return;
                    }
                    event.preventDefault();
                    if (!event.deltaY) return;
                    wheelAccum += event.deltaY;
                    clearTimeout(wheelTimer);
                    wheelTimer = setTimeout(() => { wheelAccum = 0; }, 180);
                    if (Math.abs(wheelAccum) < 24) return;
                    const delta = wheelAccum < 0 ? 5 : -5;
                    wheelAccum = 0;
                    updateZoom(zoom + delta);
                },
                { ...options, passive: false }
            );

            window.addEventListener('keydown', (event) => {
                if (document.querySelector('.scriptorium-dlg-scrim:not([hidden])')) return;
                const modifier = event.ctrlKey || event.metaKey;
                const key = event.key.toLowerCase();
                if (modifier && key === 's') {
                    event.preventDefault();
                    context.sessionPort.save(event.shiftKey);
                } else if (modifier && key === 'o') {
                    event.preventDefault();
                    context.sessionPort.open();
                } else if (modifier && key === 'n') {
                    event.preventDefault();
                    context.sessionPort.create();
                } else if (modifier && key === 'z') {
                    event.preventDefault();
                    context.historyPort.execute(event.shiftKey ? 'redo' : 'undo');
                } else if (modifier && key === 'y') {
                    event.preventDefault();
                    context.historyPort.execute('redo');
                } else if (modifier && key === 'f') {
                    event.preventDefault();
                    context.findPort?.open?.();
                } else if (event.key === 'Escape') {
                    if (event.defaultPrevented) return;
                    if (context.dropdownsPort?.isOpen?.()) {
                        event.preventDefault();
                        context.dropdownsPort.closeAll();
                        return;
                    }
                    if (context.formattingPort?.contextMenuOpen?.()) {
                        event.preventDefault();
                        context.formattingPort.hideContextMenu?.();
                        return;
                    }
                    if (elements['island-context-menu'] && !elements['island-context-menu'].hidden) {
                        event.preventDefault();
                        hideIslandContextMenu();
                        return;
                    }
                    if (elements['object-context-menu'] && !elements['object-context-menu'].hidden) {
                        event.preventDefault();
                        elements['object-context-menu'].hidden = true;
                        return;
                    }
                    const topModalIds = [
                        ['lineage-restore-dialog', 'lineage-restore-cancel-btn'],
                        ['lineage-detail-dialog', 'lineage-detail-close-btn'],
                        ['pr-review-dialog', 'pr-review-close-btn'],
                        ['security-review-dialog', 'security-review-cancel-btn'],
                        ['svg-asset-manager-dialog', 'svg-asset-manager-close-btn'],
                        ['svg-asset-picker', 'svg-asset-picker-btn'],
                        ['object-inspector-dialog', 'object-inspector-cancel-btn'],
                        ['style-library-dialog', 'style-library-close-btn'],
                        ['checkpoint-dialog', 'checkpoint-cancel-btn'],
                        ['unsaved-dialog', 'unsaved-cancel-btn'],
                        ['media-dialog', 'media-cancel-btn'],
                    ];
                    for (const [modalId, closeBtnId] of topModalIds) {
                        const modalEl = elements[modalId];
                        if (modalEl && !modalEl.hidden) {
                            event.preventDefault();
                            if (modalId === 'media-dialog' && context.mediaPort?.close) {
                                context.mediaPort.close();
                            } else if (modalId === 'style-library-dialog' && context.stylePort?.close) {
                                context.stylePort.close();
                            } else if (elements[closeBtnId]?.click) {
                                elements[closeBtnId].click();
                            } else {
                                modalEl.hidden = true;
                            }
                            return;
                        }
                    }
                    if (settingsDialogPort?.isFontPickerOpen?.()) {
                        event.preventDefault();
                        settingsDialogPort.closeFontPicker();
                        return;
                    }
                    if (elements['settings-dialog'] && !elements['settings-dialog'].hidden) {
                        event.preventDefault();
                        toggleSettingsDialog(false);
                        return;
                    }
                    if (elements['find-panel'] && !elements['find-panel'].hidden) {
                        event.preventDefault();
                        context.findPort?.close?.();
                        return;
                    }
                    if (startMenu?.classList?.contains?.('open')) {
                        event.preventDefault();
                        setStartMenuOpen(false);
                        return;
                    }
                    if (focusMode) {
                        event.preventDefault();
                        setFocusMode(false);
                    }
                }
            }, options);
        }

        async function initialize() {
            cacheElements();
            context.bindElements?.(elements, notificationPort, surfacePort);
            bindControls();
            controllers.forEach((controller) => controller.bind?.());
            documentDisposer?.();
            documentDisposer = context.documentPort.subscribe(
                '*',
                updateDocumentStatus
            ) || null;
            settingsDisposer?.();
            settingsDisposer = context.settingsPort?.subscribe?.(
                '*',
                () => {
                    applyAppearanceTokens();
                    settingsDialogPort?.syncUi?.();
                }
            ) || null;
            trustRenderDisposer?.();
            trustRenderDisposer = context.settingsPort?.subscribe?.(
                'trustNetworkFonts',
                (trusted, _snap, meta) => {
                    try {
                        context.renderPort?.invalidate?.('network-font-trust-changed');
                        context.renderPort?.renderCurrent?.({ force: true });
                    } catch {
                        // 欢迎页或文件视图下尚无活跃文档适配器时安全忽略重渲
                    }
                    if (meta?.startup) return;
                    showToast(
                        trusted
                            ? '已信任网络字体；渲染和导出将直接使用 HTTPS URL'
                            : '已恢复网络字体本地化与便携导出',
                        trusted ? 'info' : 'success',
                        4200
                    );
                }
            ) || null;
            if (trustRenderDisposer) {
                const prevSettingsDisposer = settingsDisposer;
                settingsDisposer = () => {
                    prevSettingsDisposer?.();
                    trustRenderDisposer?.();
                    trustRenderDisposer = null;
                };
            }
            if (readPanelPref(OUTLINE_COLLAPSED_KEY)) {
                document.body.classList.add('outline-collapsed');
            }
            if (readPanelPref(LINEAGE_COLLAPSED_KEY)) {
                document.body.classList.add('lineage-collapsed');
            }
            sidebarFileViewDisposer?.();
            sidebarFileViewDisposer = window.ScriptoriumFileViews?.on?.('document', (doc) => {
                syncSidebarTabForViewState(doc);
            }) || null;
            applyAppearanceTokens();
            syncDeckLayoutMetrics();
            updateDocumentStatus();
            syncFocusModeControls();
            setSidebarTab(document.body.classList.contains('home-state') ? 'library' : 'outline');
            syncPanelToggleButtons();
            try {
                const initialLight = await context.persistencePort.getCurrentTheme() === 'light';
                document.body.classList.toggle('light-theme', initialLight);
                emitShellState('theme', { theme: initialLight ? 'light' : 'dark' });
            } catch {
            // 欢迎页或文件视图下尚无活跃文档适配器时安全忽略重渲
        }
            themeDisposer?.();
            themeDisposer = context.persistencePort.onThemeUpdated?.((theme) => {
                document.body.classList.toggle('light-theme', theme === 'light');
                emitShellState('theme', { theme: theme === 'light' ? 'light' : 'dark' });
            }) || null;
            await context.onInitialize?.();
            syncDeckLayoutMetrics();
            syncPanelToggleButtons();
            context.persistencePort.windowReady?.({
                surface: 'scriptorium',
                version: 3,
                format: context.core.FORMAT,
            });
        }

        function dispose() {
            if (disposed) return;
            captureScrollPosition(mode);
            scrollRestoreToken += 1;
            abortController?.abort();
            if (wheelTimer) {
                clearTimeout(wheelTimer);
                wheelTimer = 0;
            }
            if (appearanceFrame) {
                window.cancelAnimationFrame?.(appearanceFrame);
                appearanceFrame = 0;
            }
            settingsDialogPort?.dispose?.();
            settingsDialogPort = null;
            sidebarFileViewDisposer?.();
            sidebarFileViewDisposer = null;
            documentDisposer?.();
            themeDisposer?.();
            settingsDisposer?.();
            trustRenderDisposer?.();
            deckResizeObserver?.disconnect();
            abortController = null;
            documentDisposer = null;
            themeDisposer = null;
            settingsDisposer = null;
            trustRenderDisposer = null;
            deckResizeObserver = null;
            [...controllers].reverse().forEach((controller) => {
                try {
                    controller.dispose?.();
                } catch (error) {
                    console.error('[ScriptoriumShell] dispose failed:', error);
                }
            });
            controllers.clear();
            disposed = true;
        }

        return Object.freeze({
            elements,
            notificationPort,
            surfacePort,
            register,
            cacheElements,
            updateIdentity,
            updateMetrics,
            switchMode,
            setRightSourceMode,
            closeRightSurface,
            showIslandContextMenu,
            hideIslandContextMenu,
            setFocusMode,
            syncFocusModeControls,
            setSidebarTab,
            syncPanelToggleButtons,
            syncDeckLayoutMetrics,
            applyAppearanceTokens,
            setAvailableFonts,
            toggleSettingsDialog,
            updateZoom,
            initialize,
            dispose,
        });
    }

    window.ScriptoriumShell = Object.freeze({
        createShell,
    });
})();