import { createEmoticonUrlFixer } from './renderer/emoticonUrlFixer.js';
import { createDocumentContentSurface } from './renderer/documentContentSurface.js';
import { createMessageSummaryViewer } from './renderer/messageSummaryViewer.js';
import { applyChatFontVariables } from './shared/chatFontPresets.js';
import { domToCanvas, domToBlob } from '../vendor/modern-screenshot.js';
import { reconcileEditedAssistantSegments } from './chat/hostedToolHistory.js';
import { applyMarkdownPolicy } from './renderer/markdownPolicy.js';
import { protectLatexBlocks, restoreLatexBlocks } from './renderer/renderTemplateCompiler.js';

const emoticonFixer = createEmoticonUrlFixer();

document.addEventListener('DOMContentLoaded', async () => {
    const viewerAPI = window.utilityAPI || window.electronAPI;

    // --- Start: Emoticon URL Fixer (Module) ---
    // The main logic is now imported from emoticonUrlFixer.js
    async function fixEmoticonImagesInContainer(container) {
        // Ensure the fixer is initialized before trying to fix URLs.
        // The initialize function is idempotent and returns a promise.
        if (viewerAPI) {
            await emoticonFixer.initialize(viewerAPI);
        }

        const images = container.querySelectorAll('img');
        images.forEach(img => {
            const originalSrc = img.getAttribute('src');
            if (originalSrc) {
                const fixedSrc = emoticonFixer.fixEmoticonUrl(originalSrc);
                if (originalSrc !== fixedSrc) {
                    img.src = fixedSrc;
                }
            }
        });
    }
    // --- End: Emoticon URL Fixer (Module) ---

    // Initialization is now handled on-demand inside fixEmoticonImagesInContainer.

    let originalRawContent = ''; // To store the raw, un-rendered content
    let assistantSegments;
    let renderSeq = 0; // Single top-level sequence token across chat, legacy, and embedded renders
    let viewMode = 'legacy'; // 'legacy' | 'chat-assistant' | 'chat-user' | 'chat-checkpoint'
    let currentDto = null;
    let navInFlight = false;
    let pendingDelta = 0;
    let pendingJumpFloor = null;
    let pendingImageWaitCancel = null;
    let activeSurface = null;
    let activeSurfaceMode = null;
    let activeRenderCompleted = true;
    let chatMarkedParser = null;
    let userMarkedParser = null;
    let pyodideExecChain = Promise.resolve();
    const MAX_FLOOR_SCROLL_CACHE = 200;
    const SCROLL_INTENT_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
    const floorScrollPositions = new Map();
    const userPurifier = typeof window.DOMPurify === 'function' ? window.DOMPurify(window) : null;
    let scrollYBeforeEdit = null;
    let pendingRenderScrollTargetY = null;
    let activeScrollRestoreTargetY = null;
    let activeScrollRestoreCleanup = null;
    let settingsSettled = true;
    let onSettingsSettledScrollRetry = null;

    function isGlobalEditActive() {
        return Boolean(document?.querySelector?.('.global-edit-textarea'));
    }

    function readRawWindowScrollY() {
        return Math.max(0, Math.round(window.scrollY ?? document?.documentElement?.scrollTop ?? 0));
    }

    function readEffectiveScrollY() {
        if (isGlobalEditActive() && typeof scrollYBeforeEdit === 'number' && Number.isFinite(scrollYBeforeEdit)) {
            return Math.max(0, Math.round(scrollYBeforeEdit));
        }
        if (typeof activeScrollRestoreTargetY === 'number' && Number.isFinite(activeScrollRestoreTargetY)) {
            return Math.max(0, Math.round(activeScrollRestoreTargetY));
        }
        return readRawWindowScrollY();
    }

    function getMaxWindowScrollY() {
        const docEl = document?.documentElement;
        const body = document?.body;
        const scrollHeight = Math.max(docEl?.scrollHeight || 0, body?.scrollHeight || 0);
        const viewportHeight = Number.isFinite(window.innerHeight) ? window.innerHeight : (docEl?.clientHeight || 0);
        return Math.max(0, Math.round(scrollHeight - viewportHeight));
    }

    function isPendingAnimationFrame(frame) {
        if (!frame) return false;
        if (typeof frame.getClientRects === 'function' && frame.getClientRects().length === 0) {
            return false;
        }
        if (typeof frame.getBoundingClientRect === 'function') {
            const rect = frame.getBoundingClientRect();
            if (rect && typeof rect.height === 'number' && Number.isFinite(rect.height)) {
                return rect.height <= 2;
            }
        }
        return true;
    }

    function hasPendingAsyncLayout(containers) {
        return Array.isArray(containers) && containers.some((el) => {
            if (!el?.querySelectorAll) return false;
            if (Array.from(el.querySelectorAll('.vcp-document-animation-frame')).some(isPendingAnimationFrame)) {
                return true;
            }
            return Array.from(el.querySelectorAll('img')).some((img) => {
                const loading = String(img?.loading || img?.getAttribute?.('loading') || '').toLowerCase();
                return !img?.complete && loading !== 'lazy';
            });
        });
    }

    function cancelActiveScrollRestore() {
        const cleanup = activeScrollRestoreCleanup;
        activeScrollRestoreCleanup = null;
        activeScrollRestoreTargetY = null;
        onSettingsSettledScrollRetry = null;
        if (typeof cleanup === 'function') {
            try { cleanup(); } catch { /* ignore */ }
        }
    }

    function startScrollRestoreWatcher(targetY, token, containers) {
        cancelActiveScrollRestore();
        if (!Number.isFinite(targetY) || targetY <= 0 || isGlobalEditActive()) return;
        const hasResizeObserver = typeof window.ResizeObserver === 'function';
        const currentY = readRawWindowScrollY();
        const needsAsyncFollow = (currentY < targetY - 2) || hasPendingAsyncLayout(containers) || !settingsSettled;
        if (!needsAsyncFollow || (!hasResizeObserver && settingsSettled && currentY >= targetY - 2)) {
            return;
        }

        let disposed = false;
        let lastAppliedY = currentY;
        let programmaticScrollDepth = 0;
        let maxTimer = null;
        let settleTimer = null;
        let observer = null;
        const docElStyle = document?.documentElement?.style || null;
        const prevOverflowAnchor = docElStyle ? docElStyle.overflowAnchor : null;
        if (docElStyle) docElStyle.overflowAnchor = 'none';
        activeScrollRestoreTargetY = targetY;

        const dispose = () => {
            if (disposed) return;
            disposed = true;
            clearTimeout(maxTimer);
            clearTimeout(settleTimer);
            maxTimer = null;
            settleTimer = null;
            try { observer?.disconnect(); } catch { /* ignore */ }
            observer = null;
            window.removeEventListener?.('wheel', dispose);
            window.removeEventListener?.('touchstart', dispose);
            window.removeEventListener?.('keydown', onUserScrollKey);
            window.removeEventListener?.('scroll', onWindowScroll);
            window.removeEventListener?.('resize', applyTargetScroll);
            document?.removeEventListener?.('click', onInteractiveClick, true);
            if (docElStyle) docElStyle.overflowAnchor = prevOverflowAnchor || '';
            if (activeScrollRestoreCleanup === dispose) {
                activeScrollRestoreCleanup = null;
                activeScrollRestoreTargetY = null;
                onSettingsSettledScrollRetry = null;
            }
        };

        const scheduleSettleCheck = () => {
            if (disposed) return;
            clearTimeout(settleTimer);
            settleTimer = null;
            if (Math.abs(readRawWindowScrollY() - targetY) > 2) return;
            if (!settingsSettled || hasPendingAsyncLayout(containers)) return;
            settleTimer = setTimeout(() => {
                settleTimer = null;
                if (
                    !disposed &&
                    settingsSettled &&
                    !hasPendingAsyncLayout(containers) &&
                    Math.abs(readRawWindowScrollY() - targetY) <= 2
                ) {
                    dispose();
                }
            }, 350);
        };

        const applyTargetScroll = () => {
            if (disposed || token !== renderSeq || isGlobalEditActive()) {
                dispose();
                return;
            }
            programmaticScrollDepth += 1;
            try {
                window.scrollTo(0, targetY);
                lastAppliedY = readRawWindowScrollY();
            } finally {
                Promise.resolve().then(() => {
                    programmaticScrollDepth = Math.max(0, programmaticScrollDepth - 1);
                });
            }
            scheduleSettleCheck();
        };

        const onUserScrollKey = (event) => {
            if (SCROLL_INTENT_KEYS.has(event.key)) dispose();
        };
        const onInteractiveClick = (event) => {
            const target = event?.target;
            if (!Array.isArray(containers) || !containers.some((el) => el?.contains?.(target))) return;
            const interactive = target?.closest?.(
                'button, a, summary, .vcp-tool-use-bubble, .vcp-tool-result-bubble, .vcp-tool-call-summary-chip, .vcp-thought-chain-bubble',
            );
            if (interactive) dispose();
        };
        const onWindowScroll = () => {
            if (disposed || programmaticScrollDepth > 0) return;
            const actualY = readRawWindowScrollY();
            if (Math.abs(actualY - lastAppliedY) <= 2 || Math.abs(actualY - targetY) <= 2) return;
            const maxY = getMaxWindowScrollY();
            if (actualY < lastAppliedY && Math.abs(actualY - maxY) <= 2) return;
            dispose();
        };

        activeScrollRestoreCleanup = dispose;
        onSettingsSettledScrollRetry = applyTargetScroll;

        window.addEventListener?.('wheel', dispose, { passive: true, once: true });
        window.addEventListener?.('touchstart', dispose, { passive: true, once: true });
        window.addEventListener?.('keydown', onUserScrollKey);
        window.addEventListener?.('scroll', onWindowScroll, { passive: true });
        window.addEventListener?.('resize', applyTargetScroll, { passive: true });
        document?.addEventListener?.('click', onInteractiveClick, true);

        if (hasResizeObserver) {
            try {
                observer = new window.ResizeObserver(() => applyTargetScroll());
                for (const el of containers || []) {
                    if (el && typeof el === 'object') observer.observe(el);
                }
            } catch {
                observer = null;
            }
        }

        maxTimer = setTimeout(() => {
            maxTimer = null;
            dispose();
        }, 2500);

        scheduleSettleCheck();
    }

    function readTextViewerScrollState() {
        if (!currentDto || currentDto.mode !== 'chat') return null;
        const nav = currentDto.navigation || {};
        const cursorIndex = Number.isInteger(nav.position) && nav.position > 0 ? nav.position - 1 : -1;
        if (cursorIndex < 0) return null;
        const messageId = (nav.messageId !== null && nav.messageId !== undefined && String(nav.messageId) !== '')
            ? String(nav.messageId)
            : null;

        if (!activeRenderCompleted) {
            if (typeof pendingRenderScrollTargetY === 'number' && Number.isFinite(pendingRenderScrollTargetY) && pendingRenderScrollTargetY >= 0) {
                return { messageId, cursorIndex, scrollY: Math.round(pendingRenderScrollTargetY) };
            }
            return null;
        }
        return { messageId, cursorIndex, scrollY: readEffectiveScrollY() };
    }

    function getFloorScrollKey(dto) {
        if (!dto || dto.mode !== 'chat') return null;
        const nav = dto.navigation || {};
        if (nav.messageId !== null && nav.messageId !== undefined && nav.messageId !== '') {
            return `id:${nav.messageId}`;
        }
        if (Number.isInteger(nav.position) && nav.position > 0) {
            return `pos:${nav.position}`;
        }
        return null;
    }

    function rememberCurrentFloorScroll() {
        if (!activeRenderCompleted || !currentDto || currentDto.mode !== 'chat') return;
        const key = getFloorScrollKey(currentDto);
        if (!key) return;
        const y = readEffectiveScrollY();
        if (floorScrollPositions.has(key)) {
            floorScrollPositions.delete(key);
        }
        floorScrollPositions.set(key, y);
        if (floorScrollPositions.size > MAX_FLOOR_SCROLL_CACHE) {
            const oldestKey = floorScrollPositions.keys().next().value;
            if (oldestKey !== undefined) floorScrollPositions.delete(oldestKey);
        }
    }

    function closeCustomContextMenu() {
        const menuEl = document.getElementById('customContextMenu');
        if (menuEl) menuEl.style.display = 'none';
    }

    const SAFE_DATA_IMAGE_MIME_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|tiff?|avif|x-icon|vnd\.microsoft\.icon)$/i;
    const SAFE_IMG_TAG_RE = /<img\b(?:"[^"]*"|'[^']*'|[^'"<>])*\/?>/gi;
    const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|avif|ico)(?:[?#].*)?$/i;
    const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|m4a|flac|aac|opus)(?:[?#].*)?$/i;
    const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|ogv)(?:[?#].*)?$/i;
    const LANGUAGE_CLASS_RE = /^language-[\w-]+$/;

    function getCurrentTheme() {
        return document.body.classList.contains('light-theme') ? 'light' : 'dark';
    }

    function escapeRawHtml(text) {
        return String(text || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function isSafeUserUri(rawValue) {
        if (typeof rawValue !== 'string') return false;
        const trimmed = rawValue.trim();
        if (!trimmed) return true;
        if (trimmed.includes('\0')) return false;
        // eslint-disable-next-line no-control-regex
        const lower = trimmed.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
        if (lower.startsWith('data:')) {
            return SAFE_DATA_IMAGE_MIME_RE.test(lower.split(/[,;]/, 1)[0]);
        }
        return !/^(?:javascript|vbscript):/i.test(lower);
    }

    function createMarkedForMode(baseParser, breaks) {
        if (Boolean(breaks) === Boolean(baseParser?.defaults?.breaks)) return baseParser;
        const MarkedCtor = baseParser?.Marked;
        if (typeof MarkedCtor !== 'function') return baseParser;
        return applyMarkdownPolicy(new MarkedCtor({ ...baseParser.defaults, tokenizer: null, breaks: Boolean(breaks) }));
    }

    function getChatMarkedParser() {
        if (!chatMarkedParser) {
            chatMarkedParser = createMarkedForMode(window.marked, true);
        }
        return chatMarkedParser;
    }

    function getUserMarkedParser() {
        if (!userMarkedParser) {
            const MarkedCtor = window.marked?.Marked;
            const parser = typeof MarkedCtor === 'function'
                ? applyMarkdownPolicy(new MarkedCtor({ ...window.marked.defaults, tokenizer: null, breaks: true }))
                : getChatMarkedParser();
            if (typeof parser?.use === 'function') {
                parser.use({
                    renderer: {
                        html(token) {
                            const raw = typeof token === 'string' ? token : String(token?.text || '');
                            let out = '';
                            let last = 0;
                            for (const m of raw.matchAll(SAFE_IMG_TAG_RE)) {
                                if (m.index > last) out += escapeRawHtml(raw.slice(last, m.index));
                                out += m[0];
                                last = m.index + m[0].length;
                            }
                            return out + escapeRawHtml(raw.slice(last));
                        },
                    },
                    extensions: [{
                        name: 'clickedButton',
                        level: 'inline',
                        start(src) {
                            return src.indexOf('[[点击按钮:');
                        },
                        tokenizer(src) {
                            const match = /^\[\[点击按钮:([\s\S]*?)\]\]/.exec(src);
                            if (!match || !String(match[1] || '').trim()) return undefined;
                            return { type: 'clickedButton', raw: match[0], label: match[1] };
                        },
                        renderer(token) {
                            return `<span class="user-clicked-button-bubble">${escapeRawHtml(token.label)}</span>`;
                        },
                    }],
                });
            }
            userMarkedParser = parser;
        }
        return userMarkedParser;
    }


    // --- Theme Management ---
    function applyTheme(theme) {
        const currentTheme = theme === 'light' ? 'light' : 'dark';

        /*
         * 保留阅读器原有的 light-theme 类，同时同步主消息渲染器使用的
         * data-vcp-theme 契约。工具块、工具结果和日记组件由此直接复用
         * messageRenderer.css 的同一套深浅主题样式，不再维护分叉皮肤。
         */
        document.body.classList.toggle('light-theme', currentTheme === 'light');
        document.body.dataset.vcpTheme = currentTheme;

        const highlightThemeStyle = document.getElementById('highlight-theme-style');
        if (highlightThemeStyle) {
            highlightThemeStyle.href = currentTheme === 'light'
                ? "../vendor/atom-one-light.min.css"
                : "../vendor/atom-one-dark.min.css";
        }
    }

    const params = new URLSearchParams(window.location.search);
    const isEmbedded = params.get('embedded') === '1';
    if (isEmbedded) {
        document.documentElement.classList.add('embedded-mode');
    } else {
        window.__vcpReadTextViewerScrollState = () => readTextViewerScrollState();
    }
    const initialTheme = params.get('theme') || 'dark';
    applyTheme(initialTheme);
    console.log(`[TextViewer] Initial theme set from URL: ${initialTheme}`);

    function applyViewerSettingsPayload(settings) {
        if (!settings || settings.error || typeof settings !== 'object') return;
        const profile = settings.appearanceProfile && typeof settings.appearanceProfile === 'object'
            ? { ...settings.appearanceProfile }
            : {};
        if (!profile.fontScale && settings.fontScale) {
            profile.fontScale = settings.fontScale;
        }
        window.VCPAppearance?.apply?.(profile, { uiMode: 'next', source: 'viewer-settings' });
        const appliedFonts = applyChatFontVariables(document.documentElement.style, settings);
        if (appliedFonts && window.pretextBridge && typeof window.pretextBridge.setChatFonts === 'function') {
            window.pretextBridge.setChatFonts(appliedFonts.chatFontFamily, appliedFonts.chatCodeFontFamily);
        }
    }

    async function applyViewerSettings() {
        settingsSettled = false;
        try {
            if (typeof viewerAPI?.loadSettings !== 'function') return;
            const settings = await viewerAPI.loadSettings();
            applyViewerSettingsPayload(settings);
        } catch (err) {
            console.warn('[TextViewer] Failed to sync global settings:', err);
        } finally {
            settingsSettled = true;
            onSettingsSettledScrollRetry?.();
        }
    }
    const settingsReady = applyViewerSettings();

    let themeUpdatedFromHost = false;
    let disposeThemeListener = null;
    if (viewerAPI?.onThemeUpdated) {
        disposeThemeListener = viewerAPI.onThemeUpdated((nextTheme) => {
            themeUpdatedFromHost = true;
            applyTheme(nextTheme);
        });
    } else {
        console.log('[TextViewer] viewer API not found. Theme updates will not be received.');
    }

    // Pele 无需初始化；图表在 enhanceRenderedContent 中同步、逐张渲染。

    if (window.marked) {

        marked.setOptions({
            gfm: true,
            tables: true,
            breaks: false,
            pedantic: false,
            sanitize: false,
            smartLists: true,
            smartypants: false
        });
    }

    // --- Dual-Mode Python Execution ---
    let pyodide = null;
    let pyodideLoadPromise = null;

    async function initializePyodide(statusElement, isCurrent = () => true) {
        if (pyodide) return pyodide;
        const writeStatus = (msg) => {
            if (isCurrent() && statusElement?.isConnected) statusElement.textContent = msg;
        };
        if (pyodideLoadPromise) {
            writeStatus('Pyodide is loading, please wait...');
            return pyodideLoadPromise;
        }
        pyodideLoadPromise = (async () => {
            try {
                writeStatus('Loading Pyodide script...');
                if (!window.loadPyodide) {
                    const script = document.createElement('script');
                    script.src = '../vendor/pyodide.js';
                    document.head.appendChild(script);
                    await new Promise((resolve, reject) => {
                        script.onload = resolve;
                        script.onerror = reject;
                    });
                }
                writeStatus('Initializing Pyodide core... (this may take a moment)');
                pyodide = await window.loadPyodide({
                    indexURL: "https://cdn.jsdelivr.net/pyodide/v0.25.1/full/"
                });
                console.log("Pyodide initialized successfully.");
                return pyodide;
            } catch (error) {
                console.error("Pyodide initialization failed:", error);
                writeStatus(`Pyodide initialization failed: ${error}`);
                return null;
            } finally {
                pyodideLoadPromise = null;
            }
        })();
        return pyodideLoadPromise;
    }


    // --- Start: Python Executors as requested ---

    function displayPythonResult(outputContainer, result, isCurrent = () => true) {
        if (!isCurrent() || !outputContainer?.isConnected) return;
        const trimmedResult = result.trim();
        // A simple check for HTML content. It looks for a string that starts with a tag.
        const isHtml = /^<[a-z][\s\S]*>/i.test(trimmedResult);
        if (isHtml) {
            outputContainer.innerHTML = trimmedResult;
        } else {
            outputContainer.textContent = trimmedResult || 'Execution finished with no output.';
        }
    }

    async function py_safe_executor(code, outputContainer, isCurrent = () => true) {
        const canWrite = () => isCurrent() && Boolean(outputContainer?.isConnected);
        if (canWrite()) outputContainer.textContent = 'Preparing Python sandbox environment...';
        const pyodideInstance = await initializePyodide(outputContainer, isCurrent);
        if (!pyodideInstance || !canWrite()) return;

        const runTask = async () => {
            if (!canWrite()) return;
            try {
                // First, handle packages specified in comments
                const packageRegex = /^#\s*requires:\s*([a-zA-Z0-9_,\s-]+)/gm;
                const packages = new Set();
                let match;
                while ((match = packageRegex.exec(code)) !== null) {
                    match[1].split(',').forEach(p => {
                        const pkg = p.trim();
                        if (pkg) packages.add(pkg);
                    });
                }

                if (packages.size > 0) {
                    const packageList = Array.from(packages);
                    if (canWrite()) outputContainer.textContent = `Loading required packages: ${packageList.join(', ')}...`;
                    await pyodideInstance.loadPackage(packageList);
                    if (!canWrite()) return;
                    outputContainer.textContent = 'Packages loaded. Executing code...';
                } else if (canWrite()) {
                    outputContainer.textContent = 'Executing code in sandbox...';
                }

                let stdout = '';
                let stderr = '';
                pyodideInstance.setStdout({ batched: (s) => { stdout += s + '\n'; } });
                pyodideInstance.setStderr({ batched: (s) => { stderr += s + '\n'; } });

                await pyodideInstance.runPythonAsync(code);
                if (!canWrite()) return;

                let result = '';
                if (stdout) result += stdout;
                if (stderr) result += `\n--- ERRORS ---\n${stderr}`;

                displayPythonResult(outputContainer, result, isCurrent);

            } catch (error) {
                if (!canWrite()) return;
                const errorMessage = error.toString();
                const packageMatch = errorMessage.match(/await pyodide\.loadPackage\("([^"]+)"\)/) || errorMessage.match(/await micropip\.install\("([^"]+)"\)/);

                if (packageMatch && packageMatch[1]) {
                    const missingPackage = packageMatch[1];
                    try {
                        if (canWrite()) outputContainer.textContent = `Detected missing package: ${missingPackage}. Attempting to install...`;
                        await pyodideInstance.loadPackage(missingPackage);
                        if (!canWrite()) return;
                        outputContainer.textContent = `Package ${missingPackage} installed. Retrying execution...`;

                        let stdout = '';
                        let stderr = '';
                        pyodideInstance.setStdout({ batched: (s) => { stdout += s + '\n'; } });
                        pyodideInstance.setStderr({ batched: (s) => { stderr += s + '\n'; } });

                        await pyodideInstance.runPythonAsync(code);
                        if (!canWrite()) return;

                        let result = '';
                        if (stdout) result += stdout;
                        if (stderr) result += `\n--- ERRORS ---\n${stderr}`;

                        displayPythonResult(outputContainer, result, isCurrent);

                    } catch (retryError) {
                        console.error(`Sandbox Python execution error on retry for ${missingPackage}:`, retryError);
                        if (canWrite()) {
                            outputContainer.textContent = `Sandbox Execution Error:\nFailed to install or run after installing '${missingPackage}'.\n${retryError.toString()}`;
                        }
                    }
                } else {
                    console.error("Sandbox Python execution error:", error);
                    if (canWrite()) {
                        outputContainer.textContent = `Sandbox Execution Error:\n${error.toString()}`;
                    }
                }
            } finally {
                try {
                    pyodideInstance.setStdout?.({ batched: () => {} });
                    pyodideInstance.setStderr?.({ batched: () => {} });
                } catch {
                    // ignore reset errors on partially initialized runtime
                }
            }
        };

        // Serialize Pyodide runs so concurrent calls cannot clobber shared stdout/stderr handlers
        const nextRun = pyodideExecChain.then(runTask, runTask);
        pyodideExecChain = nextRun.catch(() => {});
        await nextRun;
    }

    async function py_penetration_executor(code, outputContainer, isCurrent = () => true) {
        const canWrite = () => isCurrent() && Boolean(outputContainer?.isConnected);
        console.log('[text-viewer] Entering py_penetration_executor.');
        if (canWrite()) outputContainer.textContent = 'Executing with local Python...';
        if (viewerAPI && viewerAPI.executePythonCode) {
            try {
                console.log('[text-viewer] Calling viewerAPI.executePythonCode...');
                const { stdout, stderr } = await viewerAPI.executePythonCode(code);
                if (!canWrite()) return;
                console.log('[text-viewer] viewerAPI.executePythonCode returned.');
                console.log('[text-viewer] Python stdout (from renderer):', stdout);
                console.log('[text-viewer] Python stderr (from renderer):', stderr);

                let result = '';
                // Strip ANSI escape codes before displaying
                const cleanedStdout = stripAnsi(stdout);
                const cleanedStderr = stripAnsi(stderr);

                if (cleanedStdout) result += `--- Output ---\n${cleanedStdout}`;
                if (cleanedStderr) result += `\n--- Errors ---\n${cleanedStderr}`;
                outputContainer.textContent = result.trim() || 'Execution finished with no output.';
            } catch (error) {
                console.error("[text-viewer] Local Python execution error (in renderer):", error);
                if (canWrite()) outputContainer.textContent = `Local Execution Error:\n${error.toString()}`;
            }
        } else {
            if (canWrite()) outputContainer.textContent = 'Error: viewerAPI.executePythonCode is not available.';
            console.error('[text-viewer] viewerAPI.executePythonCode is not available.');
        }
        console.log('[text-viewer] Exiting py_penetration_executor.');
    }

    // --- End: Python Executors as requested ---
    async function runPythonCode(code, outputContainer, isCurrent = () => true) {
        if (!isCurrent() || !outputContainer?.isConnected) return;
        outputContainer.style.display = 'block';
        const isSandboxMode = document.getElementById('sandbox-toggle').checked;

        if (isSandboxMode) {
            await py_safe_executor(code, outputContainer, isCurrent);
        } else {
            await py_penetration_executor(code, outputContainer, isCurrent);
        }
    }
    // --- End Dual-Mode Python Execution ---

    // Function to strip ANSI escape codes
    function stripAnsi(str) {
        // eslint-disable-next-line no-control-regex
        return str.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PRZcf-nqry=><]/g, '');
    }

    const QUOTE_REGEX = /(?:"([^"]*)"|“([^”]*)”)/g;

    function highlightQuotedTextInRenderedContent(container) {
        if (!container) return;

        const className = document.body.classList.contains('light-theme') ? 'custom-quote-light' : 'custom-quote-dark';
        const walker = document.createTreeWalker(
            container,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode: (node) => {
                    const parent = node.parentElement;
                    if (!parent) return NodeFilter.FILTER_REJECT;
                    if (parent.closest('pre, code, script, style, textarea, .mermaid, .custom-quote-light, .custom-quote-dark, .user-clicked-button-bubble')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    QUOTE_REGEX.lastIndex = 0;
                    return node.nodeValue && QUOTE_REGEX.test(node.nodeValue)
                        ? NodeFilter.FILTER_ACCEPT
                        : NodeFilter.FILTER_SKIP;
                }
            },
            false
        );

        const nodesToProcess = [];
        while (walker.nextNode()) {
            nodesToProcess.push(walker.currentNode);
        }

        nodesToProcess.forEach(node => {
            QUOTE_REGEX.lastIndex = 0;
            const text = node.nodeValue || '';
            const fragment = document.createDocumentFragment();
            let lastIndex = 0;
            let match;

            while ((match = QUOTE_REGEX.exec(text)) !== null) {
                if (!(match[1] || match[2])) continue;

                if (match.index > lastIndex) {
                    fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
                }

                const span = document.createElement('span');
                span.className = className;
                span.textContent = match[0];
                fragment.appendChild(span);
                lastIndex = match.index + match[0].length;
            }

            if (lastIndex < text.length) {
                fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
            }

            if (fragment.childNodes.length > 0 && node.parentNode) {
                node.parentNode.replaceChild(fragment, node);
            }
        });

        QUOTE_REGEX.lastIndex = 0;
    }

    function decodeHtmlEntities(text) {
        const textarea = document.createElement('textarea');
        textarea.innerHTML = text;
        return textarea.value;
    }


    const textContent = params.get('text');
    const windowTitle = params.get('title') || '文本阅读模式';
    const encoding = params.get('encoding');
    const decodedTitle = windowTitle; // URLSearchParams has already decoded it.

    document.title = decodedTitle;
    document.getElementById('viewer-title-text').textContent = decodedTitle;
    const contentDiv = document.getElementById('textContent');
    const headerEl = document.getElementById('viewerMessageHeader');
    const speakerAvatarEl = document.getElementById('viewerSpeakerAvatar');
    const speakerNameEl = document.getElementById('viewerSpeakerName');
    const floorBadgeEl = document.getElementById('viewerFloorBadge');
    const floorJumpEl = document.getElementById('viewerFloorJump');
    const floorJumpInputEl = document.getElementById('viewerFloorJumpInput');
    const headerNoticeEl = document.getElementById('viewerHeaderNotice');
    const prevFloorBtn = document.getElementById('viewerPrevFloorBtn');
    const nextFloorBtn = document.getElementById('viewerNextFloorBtn');
    const navErrorEl = document.getElementById('viewerNavError');
    const attachmentsEl = document.getElementById('viewerAttachments');
    const sandboxToggleContainer = document.querySelector('.sandbox-toggle-container');
    const scopeId = 'text-viewer-document';

    function ensureSurface(mode = 'legacy') {
        const targetMode = mode === 'chat' ? 'chat' : 'legacy';
        if (activeSurface && activeSurfaceMode === targetMode) {
            return activeSurface;
        }
        if (activeSurface) {
            activeSurface.dispose?.();
            activeSurface = null;
            activeSurfaceMode = null;
        }
        const parser = targetMode === 'chat' ? getChatMarkedParser() : window.marked;
        activeSurface = createDocumentContentSurface({
            root: contentDiv,
            parser,
            animationIslands: true,
            sanitize: (html, options) => window.DOMPurify.sanitize(html, options),
        });
        activeSurfaceMode = targetMode;
        return activeSurface;
    }

    function stopMediaPlayback(container) {
        if (!container) return;
        container.querySelectorAll('audio, video').forEach((media) => {
            try {
                media.pause?.();
                media.querySelectorAll?.('source')?.forEach((source) => {
                    source.removeAttribute('src');
                });
                media.removeAttribute('src');
                media.load?.();
            } catch {
                // ignore media teardown errors
            }
        });
        container.querySelectorAll('.html-preview-container').forEach((previewContainer) => {
            previewContainer.querySelectorAll('iframe').forEach((iframe) => {
                try { iframe.contentWindow?.stop?.(); } catch { /* ignore cross-origin stop */ }
                try { iframe.srcdoc = ''; } catch { /* ignore */ }
            });
            previewContainer.remove();
        });
    }

    function cancelPendingImageWait() {
        if (typeof pendingImageWaitCancel === 'function') {
            const cancel = pendingImageWaitCancel;
            pendingImageWaitCancel = null;
            cancel();
        }
    }

    const mountReadingContent = (surfaceMode = 'legacy', token = renderSeq) => {
        const surf = ensureSurface(surfaceMode);
        const surfaceIsCurrent = surf.mount(originalRawContent, { assistantSegments });
        collapseAllToolCards(contentDiv);
        const isCurrent = () => surfaceIsCurrent() && token === renderSeq && Boolean(contentDiv?.isConnected);
        return enhanceRenderedContent(contentDiv, isCurrent, surf);
    };

    function sanitizeUserMarkdownToFragment(rawText, parser = getUserMarkedParser()) {
        const { text: protectedText, map: latexMap } = protectLatexBlocks(String(rawText || ''));
        const parsedHtml = parser?.parse ? parser.parse(protectedText) : String(protectedText);
        const html = restoreLatexBlocks(parsedHtml, latexMap);
        const purifier = userPurifier || window.DOMPurify;
        const fragment = purifier.sanitize(html, {
            RETURN_DOM_FRAGMENT: true,
            FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'link', 'base', 'form', 'button', 'input', 'textarea', 'select', 'meta', 'svg'],
            FORBID_ATTR: ['style', 'id', 'autoplay', 'srcset', 'background', 'action', 'formaction', 'cite', 'usemap', 'data-mermaid-code', 'data-vcp-document-island', 'data-vcp-block-type'],
        });

        // Strip unsafe data: / javascript: / vbscript: URIs (DOMPurify 3.0.6 ADD_DATA_URI_TAGS bypass defense)
        fragment.querySelectorAll('[src], [poster], [href], [xlink\\:href]').forEach((el) => {
            for (const attr of ['src', 'poster', 'href']) {
                if (el.hasAttribute(attr) && !isSafeUserUri(el.getAttribute(attr))) {
                    el.removeAttribute(attr);
                }
            }
            const xlink = el.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href');
            if (xlink !== null && xlink !== undefined && !isSafeUserUri(xlink)) {
                el.removeAttributeNS?.('http://www.w3.org/1999/xlink', 'href');
            }
            if (el.hasAttribute('xlink:href') && !isSafeUserUri(el.getAttribute('xlink:href'))) {
                el.removeAttribute('xlink:href');
            }
        });

        // Preserve ONLY /^language-[\w-]+$/ on pre > code and .user-clicked-button-bubble on span
        fragment.querySelectorAll('[class]').forEach((el) => {
            if (el.tagName === 'SPAN' && el.classList.contains('user-clicked-button-bubble') && el.classList.length === 1) {
                return;
            }
            const isPreCode = el.tagName === 'CODE' && el.parentElement?.tagName === 'PRE';
            if (!isPreCode) {
                el.removeAttribute('class');
                return;
            }
            const kept = Array.from(el.classList).filter(cls => LANGUAGE_CLASS_RE.test(cls));
            if (kept.length > 0) {
                el.setAttribute('class', kept.join(' '));
            } else {
                el.removeAttribute('class');
            }
        });

        return fragment;
    }

    function attachCodeEditAndCopyButtons(preElement, block) {
        if (!preElement || preElement.querySelector('.copy-button')) return;
        preElement.style.position = 'relative';

        const editButton = document.createElement('button');
        const editIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;
        const doneIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>`;
        editButton.innerHTML = editIconSVG;
        editButton.className = 'edit-button';
        editButton.setAttribute('title', '编辑');
        editButton.addEventListener('click', (e) => {
            e.stopPropagation();
            const isEditing = block.isContentEditable;
            block.contentEditable = !isEditing;
            if (!isEditing) {
                block.focus();
                editButton.innerHTML = doneIconSVG;
                editButton.setAttribute('title', '完成编辑');
            } else {
                editButton.innerHTML = editIconSVG;
                editButton.setAttribute('title', '编辑');
                if (window.hljs) {
                    hljs.highlightElement(block);
                }
            }
        });
        preElement.appendChild(editButton);

        const copyButton = document.createElement('button');
        copyButton.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>`;
        copyButton.className = 'copy-button';
        copyButton.setAttribute('title', '复制');
        copyButton.addEventListener('click', (e) => {
            e.stopPropagation();
            navigator.clipboard.writeText(block.innerText).catch(err => console.error('无法复制到剪贴板:', err));
        });
        preElement.appendChild(copyButton);
    }

    async function enhanceUserContent(container, isCurrent) {
        await fixEmoticonImagesInContainer(container);
        if (!isCurrent()) return;

        container.querySelectorAll('pre code').forEach((block) => {
            const preElement = block.parentElement;
            if (!preElement || preElement.querySelector('.copy-button')) return;
            if (window.hljs) {
                hljs.highlightElement(block);
            }
            attachCodeEditAndCopyButtons(preElement, block);
        });

        await ensureSurface('chat').renderMath(isCurrent);
        if (!isCurrent()) return;
        highlightQuotedTextInRenderedContent(container);
    }

    async function mountUserContent(rawText, isCurrent) {
        ensureSurface('chat').clear?.();
        const fragment = sanitizeUserMarkdownToFragment(rawText, getUserMarkedParser());
        contentDiv.replaceChildren(fragment);
        await enhanceUserContent(contentDiv, isCurrent);
    }

    function renderCheckpointContent(container, dto) {
        const meta = dto?.checkpointMeta && typeof dto.checkpointMeta === 'object' ? dto.checkpointMeta : {};
        const details = document.createElement('details');
        details.className = 'vcp-context-checkpoint';
        details.open = true;
        details.dataset.vcpBlockType = 'context-checkpoint';

        const summary = document.createElement('summary');
        summary.textContent = typeof meta.summary === 'string' && meta.summary ? meta.summary : '上下文智能压缩';
        details.appendChild(summary);

        const body = document.createElement('div');
        body.className = 'vcp-context-checkpoint-body';

        if (Array.isArray(meta.auditLines) && meta.auditLines.length > 0) {
            const audit = document.createElement('div');
            audit.className = 'vcp-context-checkpoint-audit';
            meta.auditLines.forEach((line) => {
                const lineEl = document.createElement('div');
                lineEl.className = 'vcp-context-checkpoint-audit-line';
                lineEl.textContent = String(line);
                audit.appendChild(lineEl);
            });
            body.appendChild(audit);
        }

        body.appendChild(document.createTextNode(String(dto?.text || '')));
        details.appendChild(body);
        container.replaceChildren(details);
    }

    function renderAttachments(attachments) {
        if (!attachmentsEl) return;
        stopMediaPlayback(attachmentsEl);
        if (!Array.isArray(attachments) || attachments.length === 0) {
            attachmentsEl.hidden = true;
            attachmentsEl.replaceChildren();
            return;
        }

        const frag = document.createDocumentFragment();
        attachments.forEach((att) => {
            if (!att || typeof att !== 'object') return;
            const src = typeof att.src === 'string' ? att.src.trim() : '';
            if (!src || !isSafeUserUri(src)) return;
            const name = typeof att.name === 'string' && att.name.trim() ? att.name.trim() : '附件';
            const type = String(att.type || '').toLowerCase();
            const isPython = att.isPython === true || /\.py$/i.test(name);
            const isImage = !isPython && (type.startsWith('image') || IMAGE_EXT_RE.test(src) || /^data:image\//i.test(src));
            const isAudio = !isPython && (type.startsWith('audio') || AUDIO_EXT_RE.test(src));
            const isVideo = !isPython && (type.startsWith('video') || VIDEO_EXT_RE.test(src));

            if (isImage) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'viewer-attachment-image-btn';
                btn.title = name;
                const img = document.createElement('img');
                img.src = src;
                img.alt = name;
                img.loading = 'lazy';
                btn.appendChild(img);
                btn.addEventListener('click', () => {
                    viewerAPI?.openImageViewer?.({
                        src,
                        title: name,
                        theme: getCurrentTheme(),
                    });
                });
                frag.appendChild(btn);
            } else if (isAudio) {
                const audio = document.createElement('audio');
                audio.className = 'viewer-attachment-media';
                audio.controls = true;
                audio.preload = 'none';
                audio.src = src;
                audio.title = name;
                frag.appendChild(audio);
            } else if (isVideo) {
                const video = document.createElement('video');
                video.className = 'viewer-attachment-media';
                video.controls = true;
                video.preload = 'none';
                video.src = src;
                video.title = name;
                frag.appendChild(video);
            } else {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'viewer-attachment-chip';
                chip.title = isPython ? `${name}（只读，禁止运行）` : name;

                const nameSpan = document.createElement('span');
                nameSpan.className = 'viewer-attachment-name';
                nameSpan.textContent = name;
                chip.appendChild(nameSpan);

                if (isPython) {
                    chip.disabled = true;
                    const badge = document.createElement('span');
                    badge.className = 'viewer-attachment-badge';
                    badge.textContent = '只读';
                    chip.appendChild(badge);
                } else {
                    chip.addEventListener('click', () => {
                        viewerAPI?.sendOpenExternalLink?.(src);
                    });
                }
                frag.appendChild(chip);
            }
        });

        if (frag.childNodes.length === 0) {
            attachmentsEl.hidden = true;
            attachmentsEl.replaceChildren();
            return;
        }
        attachmentsEl.replaceChildren(frag);
        attachmentsEl.hidden = false;
    }

    function updateHeaderAndNav(dto) {
        if (!headerEl) return;
        if (floorJumpEl) floorJumpEl.hidden = true;
        if (!dto || dto.mode !== 'chat') {
            headerEl.hidden = true;
            if (prevFloorBtn) {
                prevFloorBtn.hidden = true;
                prevFloorBtn.disabled = true;
            }
            if (nextFloorBtn) {
                nextFloorBtn.hidden = true;
                nextFloorBtn.disabled = true;
            }
            if (speakerAvatarEl) speakerAvatarEl.onerror = null;
            if (navErrorEl) navErrorEl.hidden = true;
            return;
        }
        const speaker = dto.speaker || {};
        const nav = dto.navigation || {};
        const speakerName = typeof speaker.name === 'string' && speaker.name.trim() ? speaker.name.trim() : '阅读模式';
        if (speakerAvatarEl) {
            const fallbackAvatar = dto.role === 'user'
                ? '../assets/default_user_avatar.png'
                : '../assets/default_avatar.png';
            speakerAvatarEl.onerror = () => {
                speakerAvatarEl.onerror = null;
                speakerAvatarEl.src = fallbackAvatar;
            };
            speakerAvatarEl.src = typeof speaker.avatarUrl === 'string' && isSafeUserUri(speaker.avatarUrl)
                ? speaker.avatarUrl
                : fallbackAvatar;
            speakerAvatarEl.alt = speakerName;
        }
        if (speakerNameEl) speakerNameEl.textContent = speakerName;
        const canNav = Boolean(nav.canNavigate);
        const showSideNav = !isEmbedded && canNav;
        if (floorBadgeEl) {
            if (Number.isInteger(nav.floorNumber) && nav.floorNumber > 0) {
                floorBadgeEl.textContent = `#${nav.floorNumber}`;
                floorBadgeEl.hidden = false;
            } else {
                floorBadgeEl.textContent = '';
                floorBadgeEl.hidden = true;
            }
            floorBadgeEl.classList.toggle('is-jumpable', showSideNav);
            if (showSideNav) {
                floorBadgeEl.title = '点击跳转到指定楼层';
            } else {
                floorBadgeEl.removeAttribute('title');
            }
        }
        if (headerNoticeEl) {
            if (typeof nav.notice === 'string' && nav.notice.trim()) {
                headerNoticeEl.textContent = nav.notice.trim();
                headerNoticeEl.hidden = false;
            } else {
                headerNoticeEl.textContent = '';
                headerNoticeEl.hidden = true;
            }
        }
        if (prevFloorBtn) {
            prevFloorBtn.hidden = !showSideNav;
            prevFloorBtn.disabled = !canNav || !nav.hasPrev;
            prevFloorBtn.title = '上一楼层 (←)';
        }
        if (nextFloorBtn) {
            nextFloorBtn.hidden = !showSideNav;
            nextFloorBtn.disabled = !canNav || !nav.hasNext;
            nextFloorBtn.title = '下一楼层 (→)';
        }
        if (navErrorEl) {
            navErrorEl.textContent = '';
            navErrorEl.hidden = true;
        }
        headerEl.hidden = false;

        if (typeof dto.windowTitle === 'string' && dto.windowTitle.trim()) {
            document.title = dto.windowTitle;
            const titleEl = document.getElementById('viewer-title-text');
            if (titleEl) titleEl.textContent = dto.windowTitle;
        }
    }

    function disableNavigationButtons() {
        closeFloorJumpInput();
        if (prevFloorBtn) prevFloorBtn.disabled = true;
        if (nextFloorBtn) nextFloorBtn.disabled = true;
        if (floorBadgeEl) {
            floorBadgeEl.classList.remove('is-jumpable');
            floorBadgeEl.removeAttribute('title');
        }
        if (currentDto?.navigation) {
            currentDto = {
                ...currentDto,
                navigation: { ...currentDto.navigation, canNavigate: false, hasPrev: false, hasNext: false },
            };
        }
    }

    function showNavError(res) {
        if (!navErrorEl) return;
        const message = res?.error || res?.code || '翻页失败';
        navErrorEl.textContent = `切换楼层失败：${message}`;
        navErrorEl.hidden = false;
    }

    window.addEventListener('pagehide', () => {
        cancelActiveScrollRestore();
        pendingRenderScrollTargetY = null;
        scrollYBeforeEdit = null;
        if (!isEmbedded && window.__vcpReadTextViewerScrollState) {
            delete window.__vcpReadTextViewerScrollState;
        }
        if (typeof disposeThemeListener === 'function') {
            disposeThemeListener();
            disposeThemeListener = null;
        }
        summaryViewer?.dispose?.();
        cancelPendingImageWait();
        stopMediaPlayback(contentDiv);
        stopMediaPlayback(attachmentsEl);
        floorScrollPositions.clear();
        activeSurface?.dispose?.();
        activeSurface = null;
        activeSurfaceMode = null;
    }, { once: true });

    const messageShellEl = contentDiv?.closest?.('.message-item') || null;
    const readerToolRecordsBridge = typeof viewerAPI?.getTextViewerToolRecords === 'function'
        ? {
            modelTrajectoryGetToolRecords: async (_sessionKey, ids = [], options = {}) => viewerAPI.getTextViewerToolRecords({
                ids: Array.isArray(ids) ? ids : [],
                view: options?.view === 'summary' ? 'summary' : 'detail',
            }),
        }
        : null;
    const summaryViewer = !isEmbedded
        ? createMessageSummaryViewer({
            document,
            realm: window,
            hljs: window.hljs,
            chatMessagesDiv: contentDiv,
            // 仅在绑定了聊天会话的 chat 模式下提供非空会话哨兵；legacy 模式返回空以自然降级为 unavailable 本地摘要
            currentSelectedItemRef: { get: () => (currentDto?.mode === 'chat' ? { id: 'viewer-session' } : null) },
            currentTopicIdRef: { get: () => (currentDto?.mode === 'chat' ? 'viewer-topic' : '') },
            electronAPI: readerToolRecordsBridge,
        })
        : null;

    function buildCurrentSummaryMessage() {
        return {
            id: currentDto?.navigation?.messageId || 'viewer-floor',
            role: currentDto?.role || 'assistant',
            content: originalRawContent,
            assistantSegments,
        };
    }

    if (summaryViewer && contentDiv && messageShellEl) {
        contentDiv.addEventListener('click', (event) => {
            const chip = event.target?.closest?.('.vcp-tool-call-summary-chip');
            if (!chip || !contentDiv.contains(chip)) return;
            if (summaryViewer.openFromChip(chip, { messageItem: messageShellEl, message: buildCurrentSummaryMessage() })) {
                event.preventDefault();
                event.stopPropagation();
            }
        });
        contentDiv.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const chip = event.target?.closest?.('.vcp-tool-call-summary-chip');
            if (!chip || !contentDiv.contains(chip)) return;
            event.preventDefault();
            event.stopPropagation();
            summaryViewer.openFromChip(chip, { messageItem: messageShellEl, message: buildCurrentSummaryMessage() });
        });
    }

    const editAllButton = document.getElementById('editAllButton'); // Get the new button
    const shareToNotesButton = document.getElementById('shareToNotesButton');

    const TOOL_CARD_SELECTOR = '.vcp-tool-use-bubble, .vcp-tool-result-bubble';

    function collapseAllToolCards(container) {
        if (!container) return;
        container.querySelectorAll(TOOL_CARD_SELECTOR).forEach(card => {
            card.classList.remove('expanded');
        });
    }

    function getToolCards() {
        return contentDiv ? Array.from(contentDiv.querySelectorAll(TOOL_CARD_SELECTOR)) : [];
    }

    const globalEditIconSVGString = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;
    const globalDoneIconSVGString = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>`;

    function resetEditAllUI() {
        scrollYBeforeEdit = null;
        const existingTextarea = document.querySelector('.global-edit-textarea');
        if (existingTextarea) existingTextarea.remove();
        if (contentDiv) contentDiv.style.display = '';
        if (editAllButton) {
            const currentIcon = editAllButton.querySelector('svg');
            const editAllButtonText = editAllButton.querySelector('span');
            if (currentIcon) currentIcon.outerHTML = globalEditIconSVGString;
            if (editAllButtonText) editAllButtonText.textContent = '编辑全文';
            editAllButton.setAttribute('title', '编辑全文');
            editAllButton.disabled = viewMode === 'chat-checkpoint';
        }
    }

    // Global edit button logic
    if (editAllButton && contentDiv) {
        editAllButton.addEventListener('click', () => {
            if (viewMode === 'chat-checkpoint' || editAllButton.disabled) return;
            const existingTextarea = document.querySelector('.global-edit-textarea');
            const currentEditAllButtonIcon = editAllButton.querySelector('svg');
            const editAllButtonText = editAllButton.querySelector('span');

            if (existingTextarea) { // === Exiting edit mode (save) ===
                stopMediaPlayback(contentDiv);
                originalRawContent = existingTextarea.value;
                resetEditAllUI();
                const token = ++renderSeq;
                const isCurrent = () => token === renderSeq && Boolean(contentDiv?.isConnected);
                if (viewMode === 'chat-user') {
                    assistantSegments = undefined;
                    void mountUserContent(originalRawContent, isCurrent)
                        .catch(error => console.error('[TextViewer] User preview update failed', error));
                } else {
                    const surfaceMode = viewMode === 'chat-assistant' ? 'chat' : 'legacy';
                    assistantSegments = reconcileEditedAssistantSegments(assistantSegments, originalRawContent);
                    void mountReadingContent(surfaceMode, token)
                        .catch(error => console.error('[TextViewer] Preview update failed', error));
                }
            } else { // === Entering edit mode ===
                if (currentDto?.mode === 'chat') {
                    if (activeRenderCompleted) {
                        scrollYBeforeEdit = readEffectiveScrollY();
                    } else if (typeof pendingRenderScrollTargetY === 'number' && Number.isFinite(pendingRenderScrollTargetY)) {
                        scrollYBeforeEdit = Math.max(0, Math.round(pendingRenderScrollTargetY));
                    } else {
                        scrollYBeforeEdit = null;
                    }
                } else {
                    scrollYBeforeEdit = null;
                }
                cancelActiveScrollRestore();
                summaryViewer?.closeAll?.();
                contentDiv.style.display = 'none'; // Hide rendered content

                const textarea = document.createElement('textarea');
                textarea.className = 'global-edit-textarea';
                textarea.value = originalRawContent; // Put raw content in textarea

                // Basic styling for the textarea
                textarea.style.width = '100%';
                textarea.style.minHeight = '70vh';
                textarea.style.boxSizing = 'border-box';
                textarea.style.backgroundColor = 'var(--viewer-code-bg)';
                textarea.style.color = 'var(--viewer-primary-text)';
                textarea.style.border = '1px solid var(--viewer-code-bg-hover)';
                textarea.style.borderRadius = '8px';
                textarea.style.padding = '15px';
                textarea.style.fontFamily = 'var(--font-family-monospace, monospace)';
                textarea.style.lineHeight = '1.5';

                // Insert textarea and focus
                contentDiv.parentNode.insertBefore(textarea, contentDiv.nextSibling);
                textarea.focus();

                // Add keyboard shortcuts for exiting edit mode
                textarea.addEventListener('keydown', (e) => {
                    // Enter to save changes
                    if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        editAllButton.click(); // Trigger the save-and-exit logic
                    }
                    // Escape to cancel changes
                    else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation(); // Prevent the global Escape handler from closing the window
                        resetEditAllUI();
                    }
                });

                // Update button state
                if (currentEditAllButtonIcon) currentEditAllButtonIcon.outerHTML = globalDoneIconSVGString;
                if (editAllButtonText) editAllButtonText.textContent = '完成编辑';
                editAllButton.setAttribute('title', '完成编辑');
            }
        });
    }

    if (shareToNotesButton && contentDiv) {
        shareToNotesButton.addEventListener('click', () => {
            const noteTitle = document.title || '来自阅读模式的分享'; // 使用页面标题或默认标题
            
            // 尝试通过 electronAPI 打开新窗口或通知主进程处理
            if (viewerAPI && viewerAPI.openNotesWithContent) {
                console.log('[text-viewer] Attempting to share via viewerAPI.openNotesWithContent');
                viewerAPI.openNotesWithContent({
                    title: noteTitle,
                    content: originalRawContent, // Use the raw source content
                }).catch(err => {
                    console.error('[text-viewer] Error calling viewerAPI.openNotesWithContent:', err);
                    // 如果API调用失败，可以在这里给用户一些提示
                    alert('分享到笔记失败，请检查控制台获取更多信息。');
                });
            } else {
                console.error('[text-viewer] viewerAPI.openNotesWithContent is not available.');
                alert('分享功能不可用，无法连接到主进程。');
            }
        });
    }

    async function enhanceRenderedContent(container, isCurrent, surface = activeSurface) {
        // First, fix any broken emoticon URLs
        await fixEmoticonImagesInContainer(container);
        if (!isCurrent()) return;
        surface?.renderDiagrams?.(isCurrent);

        // Style status bubbles based on content
        container.querySelectorAll('.vcp-tool-result-status').forEach(statusEl => {
            const statusText = statusEl.textContent.toUpperCase();
            if (statusText.includes('SUCCESS')) {
                statusEl.classList.add('status-success');
            } else if (statusText.includes('FAILURE') || statusText.includes('ERROR')) {
                statusEl.classList.add('status-failure');
            }
        });

        const codeBlocksToProcess = [];
        const mermaidBlocksToRender = [];
        const drawioBlocksToRender = [];

        // First pass: Separate Mermaid and Draw.io blocks from regular code blocks
        container.querySelectorAll('pre code').forEach((codeBlock) => {
            if (codeBlock.closest('[data-vcp-block-type="tool-batch"], .vcp-tool-result-bubble')) {
                window.hljs?.highlightElement(codeBlock);
                return;
            }
            const languageClass = Array.from(codeBlock.classList).find(c => c.startsWith('language-'));
            const language = languageClass ? languageClass.replace('language-', '') : '';
            const code = codeBlock.textContent || '';

            const isMermaid = ['mermaid', 'graph', 'flowchart'].includes(language);
            const isDrawio = language === 'drawio' || code.trim().startsWith('<mxfile');

            if (isMermaid) {
                mermaidBlocksToRender.push(codeBlock);
            } else if (isDrawio) {
                drawioBlocksToRender.push(codeBlock);
            } else {
                codeBlocksToProcess.push(codeBlock);
            }
        });

        for (const codeBlock of mermaidBlocksToRender) {
            const diagram = document.createElement('div');
            codeBlock.parentElement.replaceWith(diagram);
            surface?.renderDiagram?.(diagram, codeBlock.textContent.trim());
        }
        // --- RENDER DRAW.IO ---
        if (window.GraphViewer && drawioBlocksToRender.length > 0) {
            drawioBlocksToRender.forEach(codeBlock => {
                const preElement = codeBlock.parentElement;
                const drawioContainer = document.createElement('div');
                // The viewer script looks for the 'mxgraph' class.
                drawioContainer.className = 'mxgraph';
                
                let xmlContent = codeBlock.textContent.trim();
                // Remove HTML comments from the XML content to prevent parsing issues.
                xmlContent = xmlContent.replace(/<!--[\s\S]*?-->/g, '');
                
                // The configuration is passed via a data-mxgraph attribute.
                const config = {
                    "highlight": "#0000ff",
                    "target": "blank",
                    "nav": true,
                    "resize": true,
                    "toolbar": "zoom layers lightbox",
                    "edit": "_blank",
                    "xml": xmlContent
                };
                drawioContainer.setAttribute('data-mxgraph', JSON.stringify(config));
                
                preElement.parentNode.replaceChild(drawioContainer, preElement);
            });
            
            // After creating the elements, we need to tell the viewer to render them.
            // This is a more robust method than relying on automatic rendering.
            try {
                window.GraphViewer.processElements();
            } catch (e) {
                console.error("Draw.io rendering error (processElements):", e);
            }
        }

        // --- PROCESS REGULAR CODE BLOCKS ---
        codeBlocksToProcess.forEach((block) => {
            const preElement = block.parentElement;
            if (!preElement || preElement.querySelector('.copy-button')) return; // Already enhanced or parent gone

            // Step 1: Clean language identifier
            let lines = block.textContent.split('\n');
            if (lines.length > 0) {
                const firstLine = lines[0].trim().toLowerCase();
                if (firstLine === 'python' || firstLine === 'html') {
                    lines.shift();
                    block.textContent = lines.join('\n');
                }
            }

            // Step 2: Apply syntax highlighting
            if (window.hljs) {
                hljs.highlightElement(block);
            }

            // Step 3: Add interactive buttons
            preElement.style.position = 'relative';
            const codeContent = decodeHtmlEntities(block.textContent);
            
            const isHtmlByClass = Array.from(block.classList).some(cls => /^language-html$/i.test(cls));
            const trimmedContent = codeContent.trim().toLowerCase();
            const isHtmlByContent = trimmedContent.startsWith('<!doctype html>') || trimmedContent.startsWith('<html>');
            const isHtml = isHtmlByClass || isHtmlByContent;

            const isPython = Array.from(block.classList).some(cls => /^language-python$/i.test(cls));

            // New check for three.js
            const isThreeJsByClass = Array.from(block.classList).some(cls => /^language-(javascript|js|threejs)$/i.test(cls));
            const isThreeJsByContent = codeContent.includes('THREE.');
            // To avoid conflict with regular HTML that might contain JS.
            // A dedicated threejs block should not be a full html document.
            const isThreeJs = (isThreeJsByClass && isThreeJsByContent) && !isHtml;

            if (isHtml) {
                const playButton = document.createElement('button');
                const playIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
                const codeIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`;
                playButton.innerHTML = playIconSVG;
                playButton.className = 'play-button';
                playButton.setAttribute('title', '预览HTML');
                preElement.appendChild(playButton);

                playButton.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const existingPreview = preElement.nextElementSibling;
                    if (existingPreview && existingPreview.classList.contains('html-preview-container')) {
                        existingPreview.querySelectorAll('iframe').forEach((f) => {
                            try { f.contentWindow?.stop?.(); } catch { /* ignore */ }
                            try { f.srcdoc = ''; } catch { /* ignore */ }
                        });
                        existingPreview.remove();
                        preElement.style.display = 'block';
                        return;
                    }
                    preElement.style.display = 'none';
                    const previewContainer = document.createElement('div');
                    previewContainer.className = 'html-preview-container';
                    const iframe = document.createElement('iframe');
                    iframe.sandbox = 'allow-scripts';
                    const exitButton = document.createElement('button');
                    exitButton.innerHTML = codeIconSVG + ' 返回代码';
                    exitButton.className = 'exit-preview-button';
                    exitButton.title = '返回代码视图';
                    exitButton.addEventListener('click', () => {
                        try { iframe.contentWindow?.stop?.(); } catch { /* ignore */ }
                        try { iframe.srcdoc = ''; } catch { /* ignore */ }
                        previewContainer.remove();
                        preElement.style.display = 'block';
                    });
                    previewContainer.appendChild(iframe);
                    previewContainer.appendChild(exitButton);
                    preElement.parentNode.insertBefore(previewContainer, preElement.nextSibling);
                    let finalHtml = codeContent;
                    const trimmedCode = codeContent.trim().toLowerCase();
                    if (!trimmedCode.startsWith('<!doctype') && !trimmedCode.startsWith('<html>')) {
                        const bodyStyles = document.body.classList.contains('light-theme')
                            ? 'color: #2c3e50; background-color: #ffffff;'
                            : 'color: #abb2bf; background-color: #282c34;';
                        finalHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>HTML Preview</title><script src="../vendor/anime.min.js"><\/script><script src="../vendor/pixi.min.js"><\/script><script src="../vendor/pixi-unsafe-eval.min.js"><\/script><style>body { font-family: sans-serif; padding: 15px; margin: 0; ${bodyStyles} }</style></head><body>${codeContent}</body></html>`;
                    } else {
                        // Inject animation runtimes before user HTML executes.
                        finalHtml = finalHtml.replace('</head>', '<script src="../vendor/anime.min.js"><\/script><script src="../vendor/pixi.min.js"><\/script><script src="../vendor/pixi-unsafe-eval.min.js"><\/script></head>');
                    }
                    // Use srcdoc for better security and reliability
                    iframe.srcdoc = finalHtml;
                    setTimeout(() => {
                        if (!iframe.isConnected || !isCurrent()) return;
                        iframe.contentWindow?.focus?.();
                    }, 80);
                });
            } else if (isPython) {
                const pyPlayButton = document.createElement('button');
                const playIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
                pyPlayButton.innerHTML = playIconSVG;
                pyPlayButton.className = 'play-button';
                pyPlayButton.setAttribute('title', 'Run Python Code');
                preElement.appendChild(pyPlayButton);
                const outputContainer = document.createElement('div');
                outputContainer.className = 'python-output-container';
                preElement.parentNode.insertBefore(outputContainer, preElement.nextSibling);
                pyPlayButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (outputContainer.style.display === 'block') {
                        outputContainer.style.display = 'none';
                    } else {
                        const codeToRun = decodeHtmlEntities(block.innerText);
                        runPythonCode(codeToRun, outputContainer, isCurrent);
                    }
                });
            } else if (isThreeJs) {
                const playButton = document.createElement('button');
                const playIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
                const codeIconSVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`;
                playButton.innerHTML = playIconSVG;
                playButton.className = 'play-button';
                playButton.setAttribute('title', '预览 3D 动画');
                preElement.appendChild(playButton);

                playButton.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const existingPreview = preElement.nextElementSibling;
                    if (existingPreview && existingPreview.classList.contains('html-preview-container')) {
                        existingPreview.querySelectorAll('iframe').forEach((f) => {
                            try { f.contentWindow?.stop?.(); } catch { /* ignore */ }
                            try { f.srcdoc = ''; } catch { /* ignore */ }
                        });
                        existingPreview.remove();
                        preElement.style.display = 'block';
                        return;
                    }
                    preElement.style.display = 'none';
                    const previewContainer = document.createElement('div');
                    previewContainer.className = 'html-preview-container';
                    const iframe = document.createElement('iframe');
                    iframe.sandbox = 'allow-scripts';
                    const exitButton = document.createElement('button');
                    exitButton.innerHTML = codeIconSVG + ' 返回代码';
                    exitButton.className = 'exit-preview-button';
                    exitButton.title = '返回代码视图';
                    exitButton.addEventListener('click', () => {
                        try { iframe.contentWindow?.stop?.(); } catch { /* ignore */ }
                        try { iframe.srcdoc = ''; } catch { /* ignore */ }
                        previewContainer.remove();
                        preElement.style.display = 'block';
                    });
                    previewContainer.appendChild(iframe);
                    previewContainer.appendChild(exitButton);
                    preElement.parentNode.insertBefore(previewContainer, preElement.nextSibling);
                    const threeJsHtml = `
                        <!DOCTYPE html>
                        <html>
                        <head>
                            <meta charset="UTF-8">
                            <title>Three.js Preview</title>
                            <style>
                                body { margin: 0; overflow: hidden; background-color: #000; }
                                canvas { display: block; }
                            </style>
                        </head>
                        <body>
                            <script src="../vendor/three.min.js"><\/script>
                            <script src="../vendor/pixi.min.js"><\/script>
                            <script src="../vendor/pixi-unsafe-eval.min.js"><\/script>
                            <script>
                                // Defer execution until three.js is loaded
                                window.addEventListener('load', () => {
                                    try {
${codeContent}
                                    } catch (e) {
                                        document.body.innerHTML = '<div style="color: #ff5555; font-family: sans-serif; padding: 20px;"><h3>An error occurred while running the script:</h3><pre>' + e.stack + '</pre></div>';
                                    }
                                });
                            <\/script>
                        </body>
                        </html>
                    `;
                    // Use srcdoc for better security and reliability
                    iframe.srcdoc = threeJsHtml;
                    setTimeout(() => {
                        if (!iframe.isConnected || !isCurrent()) return;
                        iframe.contentWindow?.focus?.();
                    }, 80);
                });
            }

            attachCodeEditAndCopyButtons(preElement, block);
        });

        await surface?.renderMath?.(isCurrent);
        if (!isCurrent()) return;
        // --- COLLAPSIBLE SPECIAL BLOCKS ---
        container.querySelectorAll('.vcp-tool-summary').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-tool-use-bubble');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        container.querySelectorAll('.vcp-tool-result-header').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-tool-result-bubble');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        container.querySelectorAll('.vcp-thought-chain-header').forEach(header => {
            if (header.dataset.viewerToggleBound === 'true') return;
            header.dataset.viewerToggleBound = 'true';
            header.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const bubble = header.closest('.vcp-thought-chain-bubble.collapsible');
                if (bubble) {
                    bubble.classList.toggle('expanded');
                }
            });
        });

        // --- Final formatting pass for quoted text ---
        highlightQuotedTextInRenderedContent(container);


    }

    /**
     * Waits for all images within a container to finish loading (or erroring),
     * bounded by timeout and cancellable when switching floors or clearing.
     * @param {HTMLElement} container The container element to search for images.
     * @param {number} [timeoutMs=1800] Max wait duration in milliseconds.
     * @returns {Promise<void>}
     */
    function waitForImages(containers, timeoutMs = 1800) {
        cancelPendingImageWait();
        const list = Array.isArray(containers) ? containers : [containers];
        const images = [];
        for (const container of list) {
            if (!container?.querySelectorAll) continue;
            for (const img of container.querySelectorAll('img')) {
                const loading = String(img?.loading || img?.getAttribute?.('loading') || '').toLowerCase();
                if (!img.complete && loading !== 'lazy') images.push(img);
            }
        }
        if (images.length === 0) return Promise.resolve();

        return new Promise((resolve) => {
            let settled = false;
            let remaining = images.length;
            const cleanups = [];
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                cleanups.forEach(fn => fn());
                if (pendingImageWaitCancel === finish) {
                    pendingImageWaitCancel = null;
                }
                resolve();
            };
            const onOneDone = () => {
                remaining -= 1;
                if (remaining <= 0) finish();
            };
            images.forEach((img) => {
                img.addEventListener('load', onOneDone, { once: true });
                img.addEventListener('error', onOneDone, { once: true });
                cleanups.push(() => {
                    img.removeEventListener('load', onOneDone);
                    img.removeEventListener('error', onOneDone);
                });
            });
            const timer = setTimeout(finish, timeoutMs);
            pendingImageWaitCancel = finish;
        });
    }

    async function waitSettingsReady() {
        let timer = null;
        try {
            await Promise.race([
                settingsReady,
                new Promise((resolve) => { timer = setTimeout(resolve, 150); }),
            ]);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    function isSameFloorDto(prev, next) {
        if (!prev || !next || prev.mode !== 'chat' || next.mode !== 'chat') return false;
        if (document?.querySelector?.('.global-edit-textarea')) return false;
        if (typeof originalRawContent === 'string' && originalRawContent !== String(next.text || '')) return false;
        const prevId = prev.navigation?.messageId;
        const nextId = next.navigation?.messageId;
        if (prevId === null || prevId === undefined || nextId === null || nextId === undefined) return false;
        if (prevId !== nextId) return false;
        if (prev.role !== next.role || prev.isCheckpoint !== next.isCheckpoint) return false;
        if (prev.text !== next.text) return false;
        if ((prev.checkpointMeta?.summary || '') !== (next.checkpointMeta?.summary || '')) return false;
        if ((prev.navigation?.notice || '') !== (next.navigation?.notice || '')) return false;
        if ((prev.navigation?.floorNumber ?? null) !== (next.navigation?.floorNumber ?? null)) return false;
        if ((prev.speaker?.name || '') !== (next.speaker?.name || '')) return false;
        if ((prev.speaker?.avatarUrl || '') !== (next.speaker?.avatarUrl || '')) return false;
        const prevSegs = Array.isArray(prev.assistantSegments) ? prev.assistantSegments : null;
        const nextSegs = Array.isArray(next.assistantSegments) ? next.assistantSegments : null;
        if (Boolean(prevSegs) !== Boolean(nextSegs) || (prevSegs && prevSegs.length !== nextSegs.length)) return false;
        const prevAtts = Array.isArray(prev.attachments) ? prev.attachments : [];
        const nextAtts = Array.isArray(next.attachments) ? next.attachments : [];
        if (prevAtts.length !== nextAtts.length) return false;
        for (let i = 0; i < prevAtts.length; i += 1) {
            if (prevAtts[i]?.src !== nextAtts[i]?.src || prevAtts[i]?.name !== nextAtts[i]?.name || prevAtts[i]?.isPython !== nextAtts[i]?.isPython) {
                return false;
            }
        }
        return true;
    }

    async function renderFloorDTO(dto, options = { scrollToTop: true }) {
        if (!dto || dto.mode !== 'chat') return;
        if (activeRenderCompleted && currentDto && isSameFloorDto(currentDto, dto)) {
            currentDto = dto;
            updateHeaderAndNav(dto);
            return;
        }
        const prevScrollKey = getFloorScrollKey(currentDto);
        const targetScrollKey = getFloorScrollKey(dto);
        if (activeRenderCompleted && prevScrollKey && prevScrollKey !== targetScrollKey) {
            rememberCurrentFloorScroll();
        }
        cancelActiveScrollRestore();
        let savedScrollY = null;
        if (options?.restoreScroll !== false && targetScrollKey && floorScrollPositions.has(targetScrollKey)) {
            savedScrollY = floorScrollPositions.get(targetScrollKey);
        } else if (
            options?.useInitialScroll === true &&
            options?.restoreScroll !== false &&
            typeof dto.initialScrollY === 'number' &&
            Number.isFinite(dto.initialScrollY) &&
            dto.initialScrollY > 0
        ) {
            savedScrollY = Math.round(dto.initialScrollY);
        }
        const token = ++renderSeq;
        activeRenderCompleted = false;
        pendingRenderScrollTargetY = savedScrollY;
        let userIntervenedScroll = false;
        const markUserScrolled = () => {
            userIntervenedScroll = true;
            if (token === renderSeq) pendingRenderScrollTargetY = null;
        };
        const onScrollKey = (event) => {
            if (SCROLL_INTENT_KEYS.has(event.key)) {
                markUserScrolled();
            }
        };
        const detachScrollGuards = () => {
            window.removeEventListener('wheel', markUserScrolled);
            window.removeEventListener('touchstart', markUserScrolled);
            window.removeEventListener('keydown', onScrollKey);
        };
        if (savedScrollY !== null || options?.scrollToTop !== false) {
            window.addEventListener('wheel', markUserScrolled, { passive: true, once: true });
            window.addEventListener('touchstart', markUserScrolled, { passive: true, once: true });
            window.addEventListener('keydown', onScrollKey);
        }

        const isCurrent = () => token === renderSeq && Boolean(contentDiv?.isConnected);
        try {
            summaryViewer?.closeAll?.();
            closeCustomContextMenu();
            cancelPendingImageWait();
            stopMediaPlayback(contentDiv);
            stopMediaPlayback(attachmentsEl);
            renderAttachments([]);

            currentDto = dto;
            if (messageShellEl) {
                messageShellEl.dataset.messageId = String(dto.navigation?.messageId || 'viewer-floor');
            }
            if (dto.isCheckpoint) {
                viewMode = 'chat-checkpoint';
            } else if (dto.role === 'user' || dto.role === 'system') {
                viewMode = 'chat-user';
            } else {
                viewMode = 'chat-assistant';
            }

            resetEditAllUI();
            originalRawContent = String(dto.text || '');
            assistantSegments = (dto.role === 'assistant' && Array.isArray(dto.assistantSegments))
                ? dto.assistantSegments
                : undefined;

            if (sandboxToggleContainer) {
                sandboxToggleContainer.style.display = viewMode === 'chat-assistant' ? '' : 'none';
            }

            updateHeaderAndNav(dto);

            await waitSettingsReady();
            if (token !== renderSeq) return;

            if (viewMode === 'chat-checkpoint') {
                ensureSurface('chat').clear?.();
                renderCheckpointContent(contentDiv, dto);
            } else if (viewMode === 'chat-user') {
                await mountUserContent(originalRawContent, isCurrent);
                if (token !== renderSeq) return;
            } else {
                await mountReadingContent('chat', token);
                if (token !== renderSeq) return;
            }

            renderAttachments(dto.attachments);

            if (!isGlobalEditActive()) {
                if (savedScrollY !== null) {
                    if (!userIntervenedScroll) {
                        window.scrollTo(0, savedScrollY);
                    }
                } else if (options?.scrollToTop !== false && !userIntervenedScroll) {
                    window.scrollTo(0, 0);
                }
            }

            await waitForImages([contentDiv, attachmentsEl]);
            if (token !== renderSeq) return;

            if (window.pretextBridge && window.pretextBridge.isReady()) {
                const containerWidth = contentDiv.clientWidth;
                window.pretextBridge.estimateHeight(scopeId, originalRawContent, 'viewer', containerWidth);
            }
            if (!isGlobalEditActive()) {
                if (savedScrollY !== null) {
                    if (!userIntervenedScroll) {
                        window.scrollTo(0, savedScrollY);
                        if (savedScrollY > 0) {
                            startScrollRestoreWatcher(savedScrollY, token, [contentDiv, attachmentsEl]);
                        }
                    }
                } else if (options?.scrollToTop !== false && !userIntervenedScroll) {
                    window.scrollTo(0, 0);
                }
            }

            pendingRenderScrollTargetY = null;
            activeRenderCompleted = true;
        } catch (error) {
            if (token !== renderSeq) return;
            pendingRenderScrollTargetY = null;
            activeRenderCompleted = false;
            cancelActiveScrollRestore();
            cancelPendingImageWait();
            stopMediaPlayback(contentDiv);
            stopMediaPlayback(attachmentsEl);
            renderAttachments([]);
            activeSurface?.clear?.();
            console.error('[TextViewer] renderFloorDTO failed:', error);
            if (contentDiv) contentDiv.textContent = `内容渲染失败：${error?.message || String(error)}`;
        } finally {
            if (token === renderSeq && !activeRenderCompleted) {
                pendingRenderScrollTargetY = null;
            }
            detachScrollGuards();
        }
    }

    async function renderDecodedContent(decodedText, nextSegments, options = {}) {
        const token = ++renderSeq;
        activeRenderCompleted = false;
        pendingRenderScrollTargetY = null;
        cancelActiveScrollRestore();
        try {
            summaryViewer?.closeAll?.();
            if (messageShellEl) {
                delete messageShellEl.dataset.messageId;
            }
            closeCustomContextMenu();
            cancelPendingImageWait();
            stopMediaPlayback(contentDiv);
            stopMediaPlayback(attachmentsEl);

            currentDto = null;
            viewMode = 'legacy';
            updateHeaderAndNav(null);
            renderAttachments([]);
            if (sandboxToggleContainer) {
                sandboxToggleContainer.style.display = '';
            }
            resetEditAllUI();
            originalRawContent = String(decodedText || '');
            assistantSegments = nextSegments;

            await waitSettingsReady();
            if (token !== renderSeq) return;

            await mountReadingContent('legacy', token);
            if (token !== renderSeq) return;

            await waitForImages(contentDiv);
            if (token !== renderSeq) return;

            if (window.pretextBridge && window.pretextBridge.isReady()) {
                const containerWidth = contentDiv.clientWidth;
                window.pretextBridge.estimateHeight(scopeId, originalRawContent, 'viewer', containerWidth);
            }
            if (options.scrollToTop) {
                window.scrollTo(0, 0);
            }

            activeRenderCompleted = true;
        } catch (error) {
            if (token !== renderSeq) return;
            activeRenderCompleted = false;
            cancelPendingImageWait();
            stopMediaPlayback(contentDiv);
            stopMediaPlayback(attachmentsEl);
            renderAttachments([]);
            activeSurface?.clear?.();
            console.error('[TextViewer] renderDecodedContent failed:', error);
            if (contentDiv) contentDiv.textContent = `内容渲染失败：${error?.message || String(error)}`;
        }
    }

    function closeFloorJumpInput() {
        if (floorJumpEl) floorJumpEl.hidden = true;
        if (floorBadgeEl) {
            const hasFloor = Number.isInteger(currentDto?.navigation?.floorNumber) && currentDto.navigation.floorNumber > 0;
            floorBadgeEl.hidden = !hasFloor;
        }
    }

    function openFloorJumpInput() {
        if (isEmbedded || !currentDto?.navigation?.canNavigate || !floorJumpEl || !floorJumpInputEl) return;
        if (document.querySelector('.global-edit-textarea')) return;
        closeCustomContextMenu();
        if (floorBadgeEl) floorBadgeEl.hidden = true;
        const curFloor = currentDto?.navigation?.floorNumber;
        floorJumpInputEl.value = (Number.isInteger(curFloor) && curFloor > 0) ? String(curFloor) : '';
        floorJumpEl.hidden = false;
        floorJumpInputEl.focus({ preventScroll: true });
        floorJumpInputEl.select();
    }

    function parseFloorJumpTarget(raw) {
        const cleaned = String(raw || '').trim().replace(/^#+/, '').trim();
        if (!/^\d+$/.test(cleaned)) return null;
        const num = Number.parseInt(cleaned, 10);
        return Number.isSafeInteger(num) && num > 0 ? num : null;
    }

    async function drainNavigateQueue() {
        if (navInFlight || (pendingDelta === 0 && pendingJumpFloor === null)) return;
        if (typeof viewerAPI?.navigateFloor !== 'function') {
            pendingDelta = 0;
            pendingJumpFloor = null;
            return;
        }
        navInFlight = true;
        let lastSuccessDto = null;
        try {
            while (pendingJumpFloor !== null || pendingDelta !== 0) {
                let reqPayload;
                if (pendingJumpFloor !== null) {
                    reqPayload = { targetFloor: pendingJumpFloor };
                    pendingJumpFloor = null;
                    pendingDelta = 0;
                } else {
                    reqPayload = { delta: pendingDelta };
                    pendingDelta = 0;
                }
                const res = await viewerAPI.navigateFloor(reqPayload);
                if (!res?.ok) {
                    pendingDelta = 0;
                    pendingJumpFloor = null;
                    if (lastSuccessDto) {
                        // Sync UI with the last floor committed by the main process before surfacing the subsequent error
                        void renderFloorDTO(lastSuccessDto, { scrollToTop: true });
                        lastSuccessDto = null;
                    }
                    if (['TOPIC_MISSING', 'NAV_DISABLED', 'FORBIDDEN', 'EMPTY_TOPIC'].includes(res?.code)) {
                        disableNavigationButtons();
                    }
                    showNavError(res);
                    break;
                }
                lastSuccessDto = res.dto;
                if (pendingJumpFloor !== null || pendingDelta !== 0) {
                    // Fast flip: skip mounting stale intermediate frame
                    continue;
                }
                const dtoToRender = lastSuccessDto;
                lastSuccessDto = null;
                void renderFloorDTO(dtoToRender, { scrollToTop: true });
            }
        } catch (error) {
            pendingDelta = 0;
            pendingJumpFloor = null;
            if (lastSuccessDto) {
                void renderFloorDTO(lastSuccessDto, { scrollToTop: true });
                lastSuccessDto = null;
            }
            console.error('[TextViewer] drainNavigateQueue failed:', error);
            showNavError({ error: error?.message || String(error) });
        } finally {
            navInFlight = false;
        }
    }

    function requestFloorStep(delta) {
        if (!currentDto?.navigation?.canNavigate || !Number.isInteger(delta) || delta === 0) return;
        if (!navInFlight && pendingDelta === 0 && pendingJumpFloor === null) {
            rememberCurrentFloorScroll();
        }
        pendingJumpFloor = null;
        pendingDelta += delta;
        void drainNavigateQueue();
    }

    function requestFloorJump(targetFloor) {
        if (!currentDto?.navigation?.canNavigate || !Number.isInteger(targetFloor) || targetFloor <= 0) return;
        if (!navInFlight && pendingDelta === 0 && pendingJumpFloor === null) {
            rememberCurrentFloorScroll();
        }
        pendingDelta = 0;
        pendingJumpFloor = targetFloor;
        void drainNavigateQueue();
    }

    if (prevFloorBtn) {
        prevFloorBtn.addEventListener('click', () => requestFloorStep(-1));
    }
    if (nextFloorBtn) {
        nextFloorBtn.addEventListener('click', () => requestFloorStep(1));
    }
    if (floorBadgeEl) {
        floorBadgeEl.addEventListener('click', () => openFloorJumpInput());
    }
    if (floorJumpInputEl) {
        floorJumpInputEl.addEventListener('keydown', (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                const rawVal = floorJumpInputEl.value.trim();
                closeFloorJumpInput();
                if (!rawVal) return;
                const targetFloor = parseFloorJumpTarget(rawVal);
                if (targetFloor !== null) {
                    requestFloorJump(targetFloor);
                } else {
                    showNavError({ error: '请输入有效的正整数楼层号' });
                }
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeFloorJumpInput();
            }
        });
        floorJumpInputEl.addEventListener('blur', () => {
            closeFloorJumpInput();
        });
    }

    // Wrap the main content rendering in an async IIFE to handle all async operations gracefully.
    (async () => {
        const usesPayload = params.get('payload') === 'ipc';
        if (usesPayload || textContent) {
            try {
                if (usesPayload) {
                    const payload = await viewerAPI?.consumeTextViewerPayload?.();
                    if (payload?.mode === 'chat') {
                        if (payload.theme && !themeUpdatedFromHost) applyTheme(payload.theme);
                        await renderFloorDTO(payload, { scrollToTop: true, useInitialScroll: true });
                        return;
                    }
                    if (typeof payload?.text !== 'string') throw new Error('阅读窗口未收到正文');
                    await renderDecodedContent(payload.text, payload.assistantSegments);
                } else if (encoding === 'base64') {
                    let decodedText;
                    try {
                        const binaryString = atob(textContent);
                        const bytes = new Uint8Array(binaryString.length);
                        for (let i = 0; i < binaryString.length; i++) {
                            bytes[i] = binaryString.charCodeAt(i);
                        }
                        decodedText = new TextDecoder('utf-8').decode(bytes);
                    } catch (e) {
                        console.error("Base64 decoding failed:", e);
                        decodedText = decodeURIComponent(escape(window.atob(textContent)));
                    }
                    await renderDecodedContent(decodedText, undefined);
                } else {
                    await renderDecodedContent(decodeURIComponent(textContent), undefined);
                }
            } catch (error) {
                console.error("Error rendering content:", error);
                contentDiv.textContent = `内容渲染失败：${error.message || String(error)}`;
            }
        } else if (!isEmbedded) {
            contentDiv.textContent = '没有提供文本内容。';
        }
    })();

    // Custom Context Menu Logic
    const contextMenu = document.getElementById('customContextMenu');
    const contextMenuCopyButton = document.getElementById('contextMenuCopy');
    const contextMenuCutButton = document.getElementById('contextMenuCut');
    const contextMenuDeleteButton = document.getElementById('contextMenuDelete');
    const contextMenuToggleToolsButton = document.getElementById('contextMenuToggleTools');
    const contextMenuEditAllButton = document.getElementById('contextMenuEditAll');
    const contextMenuCopyAllButton = document.getElementById('contextMenuCopyAll');
    const contextMenuShareScreenshotButton = document.getElementById('contextMenuShareScreenshot');
    const contextMenuShareNoteButton = document.getElementById('contextMenuShareNote');
    const mainContentDiv = contentDiv; // Use the existing reference to the content container
 
     if (contextMenu && contextMenuCopyButton && contextMenuCutButton && contextMenuDeleteButton && contextMenuEditAllButton && contextMenuCopyAllButton && contextMenuShareScreenshotButton && contextMenuShareNoteButton && mainContentDiv) {
        document.addEventListener('contextmenu', (event) => {
            if (event.target?.closest?.('.tcr-viewer-scope')) {
                closeCustomContextMenu();
                return;
            }
            const selection = window.getSelection();
            const selectedText = selection.toString().trim();

            event.preventDefault(); // Always prevent default to show custom menu

            contextMenu.style.top = `${event.pageY}px`;
            contextMenu.style.left = `${event.pageX}px`;
            contextMenu.style.display = 'block';

            if (selectedText) {
                // Show standard copy, cut, delete if text is selected
                contextMenuCopyButton.style.display = 'block';
                contextMenuCutButton.style.display = 'block';
                contextMenuDeleteButton.style.display = 'block';
                if (contextMenuToggleToolsButton) contextMenuToggleToolsButton.style.display = 'none';
                contextMenuEditAllButton.style.display = 'none';
                contextMenuCopyAllButton.style.display = 'none';
                contextMenuShareScreenshotButton.style.display = 'none';
                contextMenuShareNoteButton.style.display = 'none';
            } else {
                // Show "Edit All" and "Copy All" if no text is selected
                contextMenuCopyButton.style.display = 'none';
                contextMenuCutButton.style.display = 'none';
                contextMenuDeleteButton.style.display = 'none';
                if (contextMenuToggleToolsButton) {
                    const inEdit = Boolean(document.querySelector('.global-edit-textarea'));
                    const cards = getToolCards();
                    if (!inEdit && cards.length > 0) {
                        const anyExpanded = cards.some((card) => card.classList.contains('expanded'));
                        contextMenuToggleToolsButton.textContent = anyExpanded ? '折叠全部工具' : '展开全部工具';
                        contextMenuToggleToolsButton.style.display = 'block';
                    } else {
                        contextMenuToggleToolsButton.style.display = 'none';
                    }
                }
                contextMenuEditAllButton.style.display = (viewMode !== 'chat-checkpoint' && !editAllButton?.disabled) ? 'block' : 'none';
                contextMenuCopyAllButton.style.display = 'block';
                contextMenuShareScreenshotButton.style.display = 'block';
                contextMenuShareNoteButton.style.display = 'block';
            }

            // Determine if Cut and Delete should be shown (based on editability)
            let isAnyEditableContext = mainContentDiv.isContentEditable; // Check global edit mode
            const targetElement = event.target;
            const closestCodeBlock = targetElement.closest('code.hljs');

            if (!isAnyEditableContext && closestCodeBlock && closestCodeBlock.isContentEditable) {
                isAnyEditableContext = true;
            }

            // If text is selected, adjust cut/delete visibility based on editability
            if (selectedText) {
                contextMenuCutButton.style.display = isAnyEditableContext ? 'block' : 'none';
                contextMenuDeleteButton.style.display = isAnyEditableContext ? 'block' : 'none';
            }
        });

        document.addEventListener('click', (event) => {
            if (contextMenu.style.display === 'block' && !contextMenu.contains(event.target)) {
                contextMenu.style.display = 'none';
            }
        });

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                contextMenu.style.display = 'none';
            }
        });

        contextMenuCopyButton.addEventListener('click', () => {
            const selectedText = window.getSelection().toString();
            if (selectedText) {
                navigator.clipboard.writeText(selectedText).then(() => {
                    console.log('文本已复制到剪贴板');
                }).catch(err => {
                    console.error('无法复制文本: ', err);
                });
            }
            contextMenu.style.display = 'none';
        });

        contextMenuCutButton.addEventListener('click', () => {
            const selection = window.getSelection();
            const selectedText = selection.toString();
            
            let canPerformEdit = mainContentDiv.isContentEditable;
            const activeCodeBlock = document.activeElement && document.activeElement.closest('code.hljs') && document.activeElement.isContentEditable;
            if(!canPerformEdit && activeCodeBlock){
                canPerformEdit = true;
            }

            if (selectedText && canPerformEdit) {
                navigator.clipboard.writeText(selectedText).then(() => {
                    document.execCommand('delete', false, null);
                    console.log('文本已剪切到剪贴板');
                }).catch(err => {
                    console.error('无法剪切文本: ', err);
                });
            }
            contextMenu.style.display = 'none';
        });

        contextMenuDeleteButton.addEventListener('click', () => {
            const selection = window.getSelection();
            let canPerformEdit = mainContentDiv.isContentEditable;
            const activeCodeBlock = document.activeElement && document.activeElement.closest('code.hljs') && document.activeElement.isContentEditable;
             if(!canPerformEdit && activeCodeBlock){
                canPerformEdit = true;
            }

            if (selection.toString() && canPerformEdit) {
                document.execCommand('delete', false, null);
                console.log('选中文本已删除');
            }
            contextMenu.style.display = 'none';
        });
        if (contextMenuToggleToolsButton) {
            contextMenuToggleToolsButton.addEventListener('click', () => {
                const cards = getToolCards();
                if (cards.length > 0) {
                    const shouldExpand = !cards.some((card) => card.classList.contains('expanded'));
                    cards.forEach((card) => card.classList.toggle('expanded', shouldExpand));
                }
                contextMenu.style.display = 'none';
            });
        }

        contextMenuEditAllButton.addEventListener('click', () => {
            if (viewMode === 'chat-checkpoint' || editAllButton?.disabled) {
                contextMenu.style.display = 'none';
                return;
            }
            editAllButton.click(); // Trigger the global edit button's click event
            contextMenu.style.display = 'none';
        });

        contextMenuCopyAllButton.addEventListener('click', () => {
            summaryViewer?.closeMicrocard?.();
            const fullText = mainContentDiv.innerText;
            navigator.clipboard.writeText(fullText).then(() => {
                console.log('全文已复制到剪贴板');
            }).catch(err => {
                console.error('无法复制全文: ', err);
            });
            contextMenu.style.display = 'none';
        });
 
         contextMenuShareScreenshotButton.addEventListener('click', async () => {
            contextMenu.style.display = 'none';
            summaryViewer?.closeMicrocard?.();
            if (!mainContentDiv) {
                alert('截图功能不可用：找不到内容容器。');
                return;
            }

            try {
                console.log('[text-viewer] Screenshot start. Content size:',
                    mainContentDiv.scrollWidth, 'x', mainContentDiv.scrollHeight);

                // 使用 modern-screenshot (ESM) 取代已停止维护的 html2canvas。
                // 该库支持 color-mix / oklch 等现代 CSS 颜色函数，且通过 SVG <foreignObject>
                // 渲染，对 flex/text-node 等场景表现更稳定。
                const bodyBg = window.getComputedStyle(document.body).backgroundColor;
                const isLightTheme = document.body.classList.contains('light-theme');

                // 自适应缩放：避免长 Markdown 文档生成超大 canvas（Chromium 单边上限约 16384px）。
                // 同时为高 DPI 屏提供更清晰的输出。
                const dpr = window.devicePixelRatio > 1 ? window.devicePixelRatio : 2;
                const MAX_DIM = 14000; // 留点余量，避免触达 16384 上限
                const longestSide = Math.max(mainContentDiv.scrollWidth, mainContentDiv.scrollHeight) || 1;
                const adaptiveScale = Math.min(dpr, MAX_DIM / longestSide);
                const finalScale = Math.max(1, adaptiveScale); // 至少 1 倍
                console.log('[text-viewer] Screenshot scale (dpr→adaptive→final):', dpr, adaptiveScale, finalScale);

                const renderOptions = {
                    backgroundColor: bodyBg,
                    scale: finalScale,
                    // 在 cloned 子树根节点上同步主题类与背景，
                    // 防止某些主题变量在脱离 body 后无法解析。
                    onCloneNode: (clonedRoot) => {
                        try {
                            if (clonedRoot && clonedRoot.classList) {
                                if (isLightTheme) {
                                    clonedRoot.classList.add('light-theme');
                                }
                                clonedRoot.style.backgroundColor = bodyBg;
                            }
                        } catch (cloneErr) {
                            console.warn('[text-viewer] onCloneNode adjustment failed:', cloneErr);
                        }
                    }
                };

                // 优先用 domToBlob 直接拿到 PNG Blob，转换为 dataURL 时通过 FileReader 逐块流式读取，
                // 比 canvas.toDataURL 更省内存，能减少超长截图时的卡顿/失败。
                let imageDataUrl = null;
                try {
                    const blob = await domToBlob(mainContentDiv, { ...renderOptions, type: 'image/png' });
                    if (!blob) throw new Error('domToBlob returned empty.');
                    console.log('[text-viewer] Screenshot blob size:', blob.size, 'bytes');
                    imageDataUrl = await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result);
                        reader.onerror = () => reject(reader.error || new Error('FileReader failed.'));
                        reader.readAsDataURL(blob);
                    });
                } catch (blobErr) {
                    console.warn('[text-viewer] domToBlob failed, falling back to domToCanvas:', blobErr);
                    const canvas = await domToCanvas(mainContentDiv, renderOptions);
                    if (!canvas || !canvas.width || !canvas.height) {
                        throw new Error('Screenshot canvas is empty (0x0).');
                    }
                    console.log('[text-viewer] Screenshot canvas size:', canvas.width, 'x', canvas.height);
                    imageDataUrl = canvas.toDataURL('image/png');
                }

                if (!imageDataUrl || imageDataUrl === 'data:,' || !imageDataUrl.startsWith('data:image/')) {
                    throw new Error('Screenshot output is empty or invalid.');
                }

                console.log('[text-viewer] Screenshot dataURL length:', imageDataUrl.length);

                if (!viewerAPI) {
                    console.error('[text-viewer] viewerAPI is not available.');
                    alert('截图功能不可用：viewerAPI 未注入。');
                    return;
                }

                const imageTitle = `截图分享 - ${document.title}`;

                // 优先：把 dataURL 注册到主进程，拿 token 后只用 token 打开窗口，
                // 彻底绕开 BrowserWindow URL 长度限制（Chromium 对 file:// + query 有上限）。
                if (typeof viewerAPI.registerImageViewerPayload === 'function') {
                    try {
                        const token = await viewerAPI.registerImageViewerPayload({
                            src: imageDataUrl,
                            title: imageTitle,
                            theme: isLightTheme ? 'light' : 'dark',
                        });
                        console.log('[text-viewer] Registered screenshot payload, token:', token);
                        if (token && viewerAPI.openImageViewer) {
                            // 主进程 open-image-viewer 在收到 dataURL 时已会自动走 token，
                            // 但这里我们已显式注册过了，因此只把 token 当 src 传进去也能触发主进程的
                            // 大体积分支（src.startsWith('data:') || length>1500），保持兼容。
                            // 不过更干净的做法是直接让主进程走我们已注册的 token：
                            // 由于 open-image-viewer 不接 token 字段，这里改回直接传 src，
                            // 主进程会再注册一次（覆盖），多注册一次的代价仅是一段字符串拷贝。
                        }
                    } catch (regErr) {
                        console.warn('[text-viewer] registerImageViewerPayload failed (non-fatal):', regErr);
                    }
                }

                if (typeof viewerAPI.openImageViewer === 'function') {
                    // 主进程会自动检测 dataURL 并改走 token+payload 缓存，
                    // 因此这里仍可以直接把 dataURL 交给它。
                    viewerAPI.openImageViewer({
                        src: imageDataUrl,
                        title: imageTitle,
                    });
                    console.log('[text-viewer] openImageViewer dispatched.');
                } else {
                    console.error('[text-viewer] viewerAPI.openImageViewer is not available.');
                    alert('截图功能不可用：openImageViewer 未注入。');
                }
            } catch (err) {
                console.error('[text-viewer] Error generating screenshot:', err);
                alert(`生成截图失败：${err && err.message ? err.message : err}`);
            }
        });
 
         contextMenuShareNoteButton.addEventListener('click', () => {
            shareToNotesButton.click(); // Trigger the global share button's click event
            contextMenu.style.display = 'none';
        });
    }
    
    // Add keyboard listener for Escape key (and Ctrl+F inside embedded frame)
    document.addEventListener('keydown', (event) => {
        if (isEmbedded && (event.ctrlKey || event.metaKey) && String(event.key || '').toLowerCase() === 'f') {
            event.preventDefault();
            window.parent?.postMessage({ type: 'scriptorium-embedded-open-find' }, '*');
            return;
        }
        if (event.key === 'Escape') {
            if (document.querySelector('.tcr-viewer-scope')) {
                return;
            }
            if (summaryViewer?.hasOpenMicrocardIn?.(contentDiv)) {
                event.preventDefault();
                summaryViewer.closeMicrocard({ restoreFocus: true });
                return;
            }
            if (floorJumpEl && !floorJumpEl.hidden) {
                event.preventDefault();
                closeFloorJumpInput();
                return;
            }
            if (isEmbedded) {
                if (contextMenu) contextMenu.style.display = 'none';
                return;
            }
            if (viewerAPI?.closeWindow) {
                viewerAPI.closeWindow();
            } else {
                window.close();
            }
            return;
        }
        if (!isEmbedded && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            if (!currentDto?.navigation?.canNavigate) return;
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
            if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
            if (document.querySelector('.tcr-viewer-scope')) return;
            if (summaryViewer?.hasOpenMicrocardIn?.(contentDiv)) return;
            if (contextMenu && contextMenu.style.display === 'block') return;
            if (document.querySelector('.global-edit-textarea')) return;
            const sel = window.getSelection?.();
            if (sel && String(sel.toString() || '').length > 0) return;
            const active = document.activeElement;
            if (active && active !== document.body && active !== document.documentElement) {
                const tag = String(active.tagName || '').toLowerCase();
                if (['input', 'textarea', 'select', 'audio', 'video', 'iframe'].includes(tag)) return;
                if (active.isContentEditable || active.closest?.('code[contenteditable="true"], [contenteditable="true"]')) return;
            }
            const target = event.target;
            if (target && target.closest?.('input, textarea, select, audio, video, iframe, code[contenteditable="true"], [contenteditable="true"]')) return;
            const delta = event.key === 'ArrowLeft' ? -1 : 1;
            if (!navInFlight && pendingDelta === 0 && (delta < 0 ? !currentDto.navigation.hasPrev : !currentDto.navigation.hasNext)) return;
            event.preventDefault();
            requestFloorStep(delta);
        }
    });

    if (isEmbedded) {
        contentDiv?.addEventListener('click', (event) => {
            const anchor = event.target?.closest?.('a[href]');
            if (!anchor) return;
            const href = String(anchor.getAttribute('href') || '').trim();
            if (!href) return;
            if (href.startsWith('#')) {
                event.preventDefault();
                let rawHash = href.slice(1);
                try { rawHash = decodeURIComponent(rawHash); } catch { /* keep raw */ }
                const slug = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '');
                const byId = rawHash
                    ? (document.getElementById(rawHash) || document.querySelector(`[name="${CSS.escape(rawHash)}"]`))
                    : null;
                const byHeading = byId || Array.from(contentDiv.querySelectorAll('h1,h2,h3,h4,h5,h6')).find((h) => {
                    const text = String(h.textContent || '').trim();
                    return text === rawHash || slug(text) === slug(rawHash);
                });
                byHeading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            window.parent?.postMessage({ type: 'scriptorium-embedded-link', href }, '*');
        });

        let wheelAccum = 0;
        let wheelTimer = 0;
        window.addEventListener('wheel', (event) => {
            if (!(event.ctrlKey || event.metaKey)) return;
            event.preventDefault();
            if (!event.deltaY) return;
            wheelAccum += event.deltaY;
            clearTimeout(wheelTimer);
            wheelTimer = setTimeout(() => { wheelAccum = 0; }, 180);
            if (Math.abs(wheelAccum) < 24) return;
            const delta = wheelAccum < 0 ? 5 : -5;
            wheelAccum = 0;
            window.parent?.postMessage({
                type: 'scriptorium-embedded-zoom-step',
                delta,
            }, '*');
        }, { passive: false });

        window.addEventListener('dragover', (event) => {
            if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
                event.preventDefault();
            }
        });
        window.addEventListener('drop', (event) => {
            if (Array.from(event.dataTransfer?.types || []).includes('Files')) {
                event.preventDefault();
            }
        });

        window.addEventListener('message', (event) => {
            if (event.source !== window.parent) return;
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'scriptorium-embedded-theme') {
                applyTheme(data.theme);
                return;
            }
            if (data.type === 'scriptorium-embedded-zoom') {
                const zoom = Math.max(0.5, Math.min(2.5, (Number(data.zoom) || 100) / 100));
                document.documentElement.style.setProperty('--scriptorium-embedded-zoom', String(zoom));
                return;
            }
            if (data.type === 'scriptorium-embedded-clear') {
                renderSeq += 1;
                activeRenderCompleted = true;
                closeCustomContextMenu();
                cancelPendingImageWait();
                stopMediaPlayback(contentDiv);
                activeSurface?.clear?.();
                originalRawContent = '';
                return;
            }
            if (data.type === 'scriptorium-embedded-find') {
                const query = String(data.query || '');
                if (!query) {
                    window.getSelection()?.removeAllRanges?.();
                    return;
                }
                window.find(query, false, Boolean(data.backward), true, false, false, false);
                return;
            }
            if (data.type === 'scriptorium-embedded-scroll-target') {
                const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
                const slug = (v) => norm(v).toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '');
                const want = norm(data.text);
                if (data.kind === 'heading') {
                    const headings = Array.from(contentDiv?.querySelectorAll?.('h1,h2,h3,h4,h5,h6') || []);
                    let matched = want ? headings.filter((h) => norm(h.textContent) === want) : [];
                    if (!matched.length && want) {
                        const wantSlug = slug(want);
                        matched = headings.filter((h) => slug(h.textContent) === wantSlug);
                    }
                    const target = matched[Number(data.sameTextIndex) || 0]
                        || matched[0]
                        || headings[Number(data.headingIndex)]
                        || null;
                    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    return;
                }
                if (data.kind === 'paragraph') {
                    const blocks = Array.from(contentDiv?.querySelectorAll?.('p, li, blockquote, figcaption, td, th') || []);
                    const matched = want
                        ? blocks.filter((el) => {
                            const txt = norm(el.textContent);
                            return txt === want || txt.includes(want) || want.includes(txt);
                        })
                        : [];
                    const target = matched[Number(data.sameTextIndex) || 0] || matched[0] || null;
                    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    return;
                }
            }
            if (data.type === 'scriptorium-embedded-render') {
                if (data.theme) applyTheme(data.theme);
                if (data.settings) applyViewerSettingsPayload(data.settings);
                if (data.zoom !== undefined) {
                    const zoom = Math.max(0.5, Math.min(2.5, (Number(data.zoom) || 100) / 100));
                    document.documentElement.style.setProperty('--scriptorium-embedded-zoom', String(zoom));
                }
                void renderDecodedContent(data.text || '', undefined, { scrollToTop: true });
            }
        });

        window.parent?.postMessage({ type: 'scriptorium-embedded-ready' }, '*');
    }

    // --- Custom Title Bar Listeners ---
    const minimizeBtn = document.getElementById('minimize-viewer-btn');
    const maximizeBtn = document.getElementById('maximize-viewer-btn');
    const closeBtn = document.getElementById('close-viewer-btn');

    if (minimizeBtn && maximizeBtn && closeBtn) {
        minimizeBtn.addEventListener('click', () => {
            if (viewerAPI) viewerAPI.minimizeWindow();
        });

        maximizeBtn.addEventListener('click', () => {
            if (viewerAPI) viewerAPI.maximizeWindow();
        });

        closeBtn.addEventListener('click', () => {
            if (viewerAPI?.closeWindow) {
                viewerAPI.closeWindow();
            } else {
                window.close();
            }
        });
    }

    // --- Pretext Integration: 窗口缩放重算 ---
    window.addEventListener('resize', () => {
        if (window.pretextBridge && window.pretextBridge.isReady() && scopeId && contentDiv) {
            const containerWidth = contentDiv.clientWidth;
            const updates = window.pretextBridge.recalculateAll(containerWidth);
            if (updates.has(scopeId)) {
                console.log('[TextViewer] Pretext layout recalculated. New height:', updates.get(scopeId));
                // 这里可以根据需要手动调整容器高度，或者让浏览器自然重排（此时已避开了大量测量开销）
            }
        }
    });
});
