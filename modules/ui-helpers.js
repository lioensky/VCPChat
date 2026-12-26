// modules/ui-helpers.js
(function() {
    'use strict';

    // --- State for helper functions ---
    let croppedAgentAvatarFile = null;
    let croppedUserAvatarFile = null;
    let croppedGroupAvatarFile = null;
    const modalGenerations = new Map();

    const uiHelperFunctions = {};
    const textareaResizeStates = new WeakMap();
    const chatScrollStates = new WeakMap();
    const CHAT_BOTTOM_THRESHOLD_PX = 50;
    const CHAT_FOLLOW_CHANGE_EVENT = 'vcp-chat-follow-change';
    const REGEX_CACHE_MAX_ENTRIES = 512;
    const regexCompileCache = new Map();
    const filePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
</svg>`;
    const audioFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4 6.835V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2h-.343"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <path d="M2 19a2 2 0 0 1 4 0v1a2 2 0 0 1-4 0v-4a6 6 0 0 1 12 0v4a2 2 0 0 1-4 0v-1a2 2 0 0 1 4 0"></path>
</svg>`;
    const videoFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect width="18" height="18" x="3" y="3" rx="2"></rect>
    <path d="M7 3v18"></path>
    <path d="M3 7.5h4"></path>
    <path d="M3 12h18"></path>
    <path d="M3 16.5h4"></path>
    <path d="M17 3v18"></path>
    <path d="M17 7.5h4"></path>
    <path d="M17 16.5h4"></path>
</svg>`;
    const textFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <path d="M10 9H8"></path>
    <path d="M16 13H8"></path>
    <path d="M16 17H8"></path>
</svg>`;
    const pdfFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <path d="M8 17v-4h2a1.5 1.5 0 0 1 0 3H8"></path>
    <path d="M13 17v-4h1.5a2 2 0 0 1 0 4H13"></path>
    <path d="M18 13h-2v4"></path>
</svg>`;
    const documentFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <path d="M8 11h8"></path>
    <path d="M8 15h8"></path>
    <path d="M8 19h5"></path>
</svg>`;
    const spreadsheetFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <rect x="8" y="11" width="8" height="8" rx="1"></rect>
    <path d="M12 11v8"></path>
    <path d="M8 15h8"></path>
</svg>`;
    const presentationFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <rect x="8" y="11" width="8" height="5" rx="1"></rect>
    <path d="M12 16v3"></path>
    <path d="M10 19h4"></path>
</svg>`;
    const archiveFilePreviewIconMarkup = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"></path>
    <path d="M14 2v5a1 1 0 0 0 1 1h5"></path>
    <path d="M12 10v2"></path>
    <path d="M12 14v2"></path>
    <path d="M12 18v1"></path>
    <rect x="10" y="9" width="4" height="2" rx="0.5"></rect>
    <rect x="10" y="13" width="4" height="2" rx="0.5"></rect>
    <path d="M10 17h4"></path>
</svg>`;
    const TEXT_FILE_EXTENSIONS = new Set([
        'txt', 'md', 'markdown', 'rtf', 'odt', 'csv', 'log', 'json', 'xml', 'yml', 'yaml',
        'html', 'css', 'js', 'ts', 'py', 'rs', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'php',
        'sh', 'bat', 'ps1', 'sql', 'vue', 'tsx', 'jsx'
    ]);
    const DOCUMENT_FILE_EXTENSIONS = new Set(['doc', 'docx']);
    const SPREADSHEET_FILE_EXTENSIONS = new Set(['xls', 'xlsx', 'ods']);
    const PRESENTATION_FILE_EXTENSIONS = new Set(['ppt', 'pptx', 'odp']);
    const ARCHIVE_FILE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']);
    const TEXT_MIME_TYPES = new Set([
        'application/json',
        'application/xml',
        'application/javascript',
        'application/x-javascript',
        'application/sql',
        'application/x-sh',
        'application/x-httpd-php',
        'text/markdown',
        'text/x-python',
        'text/x-java-source',
        'text/x-c',
        'text/x-c++src',
        'text/x-typescript'
    ]);
    const DOCUMENT_MIME_TYPES = new Set([
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ]);
    const SPREADSHEET_MIME_TYPES = new Set([
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.oasis.opendocument.spreadsheet'
    ]);
    const PRESENTATION_MIME_TYPES = new Set([
        'application/vnd.ms-powerpoint',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.oasis.opendocument.presentation'
    ]);
    const ARCHIVE_MIME_TYPES = new Set([
        'application/zip',
        'application/x-zip-compressed',
        'application/x-rar-compressed',
        'application/x-7z-compressed',
        'application/gzip',
        'application/x-tar',
        'application/x-bzip2',
        'application/x-xz',
        'application/vnd.rar'
    ]);

    function getFileExtension(fileName) {
        if (!fileName || typeof fileName !== 'string') return '';
        const trimmedName = fileName.trim().toLowerCase();
        const lastDotIndex = trimmedName.lastIndexOf('.');
        if (lastDotIndex === -1 || lastDotIndex === trimmedName.length - 1) return '';
        return trimmedName.substring(lastDotIndex + 1);
    }

    uiHelperFunctions.resolveAttachmentFileVisual = function(fileName = '', fileType = '') {
        const normalizedType = typeof fileType === 'string' ? fileType.toLowerCase() : '';
        const extension = getFileExtension(fileName);

        if (normalizedType.startsWith('audio/')) {
            return { kind: 'audio', iconMarkup: audioFilePreviewIconMarkup };
        }
        if (normalizedType.startsWith('video/')) {
            return { kind: 'video', iconMarkup: videoFilePreviewIconMarkup };
        }
        if (normalizedType.includes('pdf') || extension === 'pdf') {
            return { kind: 'pdf', iconMarkup: pdfFilePreviewIconMarkup };
        }
        if (DOCUMENT_MIME_TYPES.has(normalizedType) || DOCUMENT_FILE_EXTENSIONS.has(extension)) {
            return { kind: 'document', iconMarkup: documentFilePreviewIconMarkup };
        }
        if (SPREADSHEET_MIME_TYPES.has(normalizedType) || SPREADSHEET_FILE_EXTENSIONS.has(extension)) {
            return { kind: 'spreadsheet', iconMarkup: spreadsheetFilePreviewIconMarkup };
        }
        if (PRESENTATION_MIME_TYPES.has(normalizedType) || PRESENTATION_FILE_EXTENSIONS.has(extension)) {
            return { kind: 'presentation', iconMarkup: presentationFilePreviewIconMarkup };
        }
        if (ARCHIVE_MIME_TYPES.has(normalizedType) || ARCHIVE_FILE_EXTENSIONS.has(extension)) {
            return { kind: 'archive', iconMarkup: archiveFilePreviewIconMarkup };
        }
        if (normalizedType.startsWith('text/') || TEXT_MIME_TYPES.has(normalizedType) || normalizedType === 'application/rtf' || normalizedType === 'application/vnd.oasis.opendocument.text' || TEXT_FILE_EXTENSIONS.has(extension)) {
            return { kind: 'text', iconMarkup: textFilePreviewIconMarkup };
        }
        return { kind: 'file', iconMarkup: filePreviewIconMarkup };
    };

    const LIVE_REF_BADGE_SVGS = Object.freeze({
        workspace: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.75 3.25h3l1 1.25h4.5v4.75a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z"/></svg>',
        note: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 1.75h6a.75.75 0 0 1 .75.75v7.75L6 8.25l-3.75 2V2.5A.75.75 0 0 1 3 1.75z"/></svg>',
        external: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.75 7.25l2.5-2.5"/><path d="M6.25 3.25l1-1a1.77 1.77 0 0 1 2.5 2.5l-1 1"/><path d="M5.75 8.75l-1 1a1.77 1.77 0 0 1-2.5-2.5l1-1"/></svg>',
    });

    /**
     * Creates a top-left 14x14 Cutout-Ring micro-badge for Live-Reference attachments
     * (`workspace`, `note`, `external`). Returns `null` for regular CAS snapshots.
     */
    uiHelperFunctions.createLiveReferenceBadgeElement = function(ownerDoc, att) {
        if (!ownerDoc || !att || typeof att !== 'object') return null;
        const fm = (att._fileManagerData && typeof att._fileManagerData === 'object') ? att._fileManagerData : {};
        const isLive = att.isLiveReference === true || fm.isLiveReference === true;
        if (!isLive) return null;

        const wsRef = att.workspaceRef || fm.workspaceRef || null;
        const rawSource = att.liveSource || fm.liveSource || '';
        const kind = (rawSource === 'workspace' || wsRef)
            ? 'workspace'
            : (rawSource === 'external' ? 'external' : 'note');
        const isPathOnly = Boolean(att.binarySkipped || fm.binarySkipped || att.oversizePathOnly || fm.oversizePathOnly);
        const sourcePath = String(att.sourcePath || fm.sourcePath || '').trim();

        const badge = ownerDoc.createElement('span');
        badge.className = `vcp-att-live-badge vcp-att-live-badge--${kind}${isPathOnly ? ' is-path-only' : ''}`;
        badge.dataset.liveRefKind = kind;
        badge.innerHTML = LIVE_REF_BADGE_SVGS[kind] || LIVE_REF_BADGE_SVGS.external;

        let label = '';
        if (kind === 'workspace') {
            const loc = (wsRef?.alias && wsRef?.relPath) ? ` (${wsRef.alias}: ${wsRef.relPath})` : '';
            label = isPathOnly ? `工作区源文件仅路径引用${loc}` : `工作区实时引用${loc}`;
        } else if (kind === 'external') {
            const loc = sourcePath ? ` (${sourcePath})` : '';
            label = isPathOnly ? `外部源文件仅路径引用${loc}` : `外部源文件实时引用${loc}`;
        } else {
            const loc = sourcePath ? ` (${sourcePath})` : '';
            label = `笔记区实时文件${loc}`;
        }
        badge.title = label;
        badge.setAttribute('aria-label', label);
        return badge;
    };

    function parseRegexParts(input) {
        if (!input || typeof input !== 'string') {
            return null;
        }

        // 终极修复：废除使用正则表达式解析正则表达式的脆弱方法。
        // 改为使用明确的、手动字符串分割，这能从根本上避免转义地狱。
        if (input.length < 2 || !input.startsWith('/') || input.lastIndexOf('/') === 0) {
            console.error(`[regexFromString] 无效的格式: "${input}"。规则必须采用 /pattern/flags 的格式。`);
            return null;
        }

        const lastSlashIndex = input.lastIndexOf('/');
        return {
            pattern: input.substring(1, lastSlashIndex),
            flags: input.substring(lastSlashIndex + 1)
        };
    }

    function touchRegexCacheEntry(cacheKey, entry) {
        regexCompileCache.delete(cacheKey);
        regexCompileCache.set(cacheKey, entry);
        return entry;
    }

    function trimRegexCompileCache() {
        while (regexCompileCache.size > REGEX_CACHE_MAX_ENTRIES) {
            const oldestKey = regexCompileCache.keys().next().value;
            if (oldestKey === undefined) break;
            regexCompileCache.delete(oldestKey);
        }
    }

    /**
     * 从字符串中解析正则表达式（支持 /pattern/flags 格式）
     * @param {string} input - 正则表达式字符串，如 "/test/gi" 或普通字符串 "test"
     * @returns {RegExp|null} - 返回RegExp对象，如果解析失败则返回null
     */
    uiHelperFunctions.regexFromString = function(input) {
        const compiled = uiHelperFunctions.getCompiledRegex(input);
        return compiled ? compiled.regex : null;
    };

    /**
     * 带缓存地编译正则表达式，避免历史载入/上下文组装时重复 new RegExp。
     * @param {string} input - 正则表达式字符串，如 "/test/gi"
     * @returns {{regex: RegExp, error: null}|{regex: null, error: Error}|null}
     */
    uiHelperFunctions.getCompiledRegex = function(input) {
        const parts = parseRegexParts(input);
        if (!parts) {
            return null;
        }

        const cacheKey = `${parts.pattern}/${parts.flags}`;
        const cached = regexCompileCache.get(cacheKey);
        if (cached) {
            return touchRegexCacheEntry(cacheKey, cached);
        }

        let entry;
        try {
            entry = {
                regex: new RegExp(parts.pattern, parts.flags),
                error: null
            };
        } catch (e) {
            console.error(`[regexFromString] 解析正则表达式 "${input}" 失败:`, e);
            entry = {
                regex: null,
                error: e
            };
        }

        regexCompileCache.set(cacheKey, entry);
        trimRegexCompileCache();
        return entry;
    };

    uiHelperFunctions.clearRegexCompileCache = function() {
        regexCompileCache.clear();
    };

    function getChatScrollContainer() {
        return document.querySelector('.chat-messages-container');
    }

    // Keep the first visible batch's layout origin on the device pixel grid
    // as older messages grow above it. This does not pin a changing bubble height.
    function alignHistoryPhase(root, { anchor, spacer }) {
        if (anchor.parentElement !== root || spacer.parentElement !== root) return;
        const dpr = root.ownerDocument.defaultView.devicePixelRatio || 1;
        // Read the actual layout height, not the CSS value requested last time.
        const current = spacer.getBoundingClientRect().height;
        const above = anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - current;
        if (above <= 0) return;
        const epsilon = 1 / 64;
        const next = Math.max(0, Math.ceil((above - epsilon) * dpr) / dpr - above);
        // Do not feed sub-layout-unit differences back into ResizeObserver.
        if (Math.abs(next - current) > epsilon) spacer.style.height = `${next}px`;
    }

    function getDistanceFromChatBottom(container) {
        return Math.max(0, container.scrollHeight - container.clientHeight - container.scrollTop);
    }

    function isChatNearBottom(container, threshold = CHAT_BOTTOM_THRESHOLD_PX) {
        return getDistanceFromChatBottom(container) <= threshold;
    }

    // 跟随状态每次真正翻转都在滚动容器上派发 CHAT_FOLLOW_CHANGE_EVENT；
    // 「回到底部」按钮这类界面只订阅事件，不直接读写内部状态。
    function setChatFollowBottom(container, state, followBottom) {
        if (state.followBottom === followBottom) return;
        state.followBottom = followBottom;
        const EventCtor = container.ownerDocument?.defaultView?.CustomEvent;
        if (typeof EventCtor === 'function') {
            container.dispatchEvent(new EventCtor(CHAT_FOLLOW_CHANGE_EVENT, { detail: { followBottom } }));
        }
    }

    function getChatScrollState(container) {
        let state = chatScrollStates.get(container);
        if (state) return state;

        state = {
            // 这是用户授予的“持续跟随底部”意图，不是瞬时几何测量结果。
            // 图片、图表等异步增高可能暂时令滚动条远离底部，但不能据此关闭跟随。
            followBottom: true,
            generation: 0,
            programmatic: false,
            userScrollActive: false,
            lastScrollTop: container.scrollTop,
            frameId: 0,
            layoutFrameId: 0,
            requestedGeneration: null,
            resizeObserver: null
        };
        chatScrollStates.set(container, state);

        const cancelPendingScroll = () => {
            if (state.frameId) {
                cancelAnimationFrame(state.frameId);
                state.frameId = 0;
            }
            state.requestedGeneration = null;
        };

        const markUserIntent = (event) => {
            state.wheelIntent = event?.type === 'wheel';
            state.programmatic = false;
            state.userScrollActive = true;
            state.generation += 1;
            cancelPendingScroll();
        };

        const settleUserScrollIntent = () => {
            const expectedGeneration = state.generation;
            requestAnimationFrame(() => {
                // 结算必须仍属于发起它的那次用户操作。比如一次向下滚动排队后，
                // 用户立刻改为向上滚动，旧结算不得在下一帧重新开启跟随。
                if (!container.isConnected || state.generation !== expectedGeneration) return;
                // 用户主动回到底部时重新授权持续跟随；离开底部则保持关闭。
                // 向上滚轮解锁后，往回的滚轮尾段可能仍停在 50px 阈值内：此时只认真正回到底部
                // （和下方原生 scroll 一样留 1px 取整误差）。拖动、触摸等仍用原阈值。
                const threshold = state.wheelIntent && !state.followBottom ? 1 : CHAT_BOTTOM_THRESHOLD_PX;
                setChatFollowBottom(container, state, isChatNearBottom(container, threshold));
                state.userScrollActive = false;
            });
        };

        const releaseFollow = () => {
            state.generation += 1;
            state.userScrollActive = false;
            cancelPendingScroll();
            if (state.layoutFrameId) {
                cancelAnimationFrame(state.layoutFrameId);
                state.layoutFrameId = 0;
            }
            setChatFollowBottom(container, state, false);
        };

        container.addEventListener('wheel', (event) => {
            if (event.deltaY < 0) {
                markUserIntent(event);
                // 向上滚轮是明确的解锁意图。保持 userScrollActive，直到后续
                // 向下滚动结算；这样该滚轮默认行为产生的近底部 scroll 事件
                // 不会在同一轮事件中立刻把 followBottom 改回 true。
                setChatFollowBottom(container, state, false);
            } else if (event.deltaY > 0) {
                markUserIntent(event);
                settleUserScrollIntent();
            }
            // deltaY === 0 是纯横向滚动（触控板常在同一手势里带出），
            // 不能当作“向下滚动”去结算，否则会冲掉刚才的向上解锁。
        }, { passive: true });

        const IN_PLACE_EXPAND_IGNORE_SELECTOR = [
            '.vcp-tool-result-delete-btn',
            '.vcp-tool-result-toggle-btn',
            '.vcp-code-copy-button',
            '.vcp-code-sideview-button',
            '.code-copy-btn',
            '.mermaid-viewer-btn',
            '.chat-avatar',
            '.message-avatar'
        ].join(', ');
        const IN_PLACE_EXPAND_TARGET_SELECTOR = [
            'button',
            'summary',
            'details',
            '[role="button"]',
            '[role="tab"]',
            '[aria-expanded]',
            '.vcp-tool-summary',
            '.vcp-tool-result-header',
            '.vcp-thought-chain-header',
            '.vcp-tool-result-truncated-notice'
        ].join(', ');

        // 在已完成的消息里点展开类控件（工具行、折叠块、传统卡片折叠头）时，用户期望
        // 被点的控件和上方内容不动、展开部分向下长。跟随开着时，内容增高会被下面的
        // ResizeObserver 补滚到底，把刚点的控件推出视口，所以点击时先释放跟随。
        // 明确不展开内容的动作按钮（如复制代码、切换工具结果显隐、快捷发送）不打断跟随。
        const isInPlaceExpandTarget = (target) => {
            if (!target?.closest) return false;
            const messageItem = target.closest('.message-item');
            if (!messageItem || messageItem.classList.contains('streaming') || messageItem.classList.contains('thinking')) {
                return false;
            }
            if (target.closest(IN_PLACE_EXPAND_IGNORE_SELECTOR)) {
                return false;
            }
            return Boolean(target.closest(IN_PLACE_EXPAND_TARGET_SELECTOR));
        };

        container.addEventListener('touchstart', markUserIntent, { passive: true });
        container.addEventListener('touchend', settleUserScrollIntent, { passive: true });
        container.addEventListener('touchcancel', settleUserScrollIntent, { passive: true });
        container.addEventListener('pointerdown', (event) => {
            // 普通内容点击不改变跟随状态；只把滚动条槽附近的按下视为滚动意图。
            const scrollbarWidth = Math.max(0, container.offsetWidth - container.clientWidth);
            const rect = container.getBoundingClientRect();
            if (scrollbarWidth > 0 && event.clientX >= rect.right - scrollbarWidth - 2) {
                markUserIntent();
                return;
            }
            if (isInPlaceExpandTarget(event.target)) releaseFollow();
        }, { capture: true, passive: true });
        container.addEventListener('click', (event) => {
            if (isInPlaceExpandTarget(event.target)) releaseFollow();
        }, { capture: true, passive: true });
        container.addEventListener('pointerup', () => {
            if (state.userScrollActive) settleUserScrollIntent();
        }, { passive: true });
        container.addEventListener('pointercancel', () => {
            if (state.userScrollActive) settleUserScrollIntent();
        }, { passive: true });

        container.addEventListener('scroll', () => {
            const currentScrollTop = container.scrollTop;
            const movedUp = currentScrollTop < state.lastScrollTop - 0.5;
            state.lastScrollTop = currentScrollTop;
            if (state.programmatic) return;

            if (state.userScrollActive) {
                // 用户操作期间，scroll 几何只能证明“已经离开底部”，不能覆盖
                // 更早到达的向上滚轮解锁意图。重新开启统一交给向下滚轮、
                // touchend 或滚动条 pointerup 的代际保护结算。
                if (!isChatNearBottom(container)) {
                    setChatFollowBottom(container, state, false);
                }
                return;
            }

            // 键盘 PageUp/ArrowUp、点击滚动条槽上方、触控板惯性滚动不一定经过
            // 上面的输入事件。视口确实上移并离开底部阈值时，同样释放跟随并推进
            // 代际，已排队的回底（包括回复结束时那一次）随之作废。
            if (movedUp && !isChatNearBottom(container)) {
                releaseFollow();
                return;
            }

            // 兼容键盘 End、无障碍工具等未被上述输入事件标记的原生滚动：
            // 只有真正到达底部（而非落入 50px 追踪阈值）才重新开启跟随。
            // 这同时防止小幅向上滚轮产生的 scroll 事件发生近底部竞态。
            if (getDistanceFromChatBottom(container) <= 1) {
                setChatFollowBottom(container, state, true);
            }
        }, { passive: true });

        // 统一处理图片、Mermaid、公式、附件及字体加载造成的异步内容增高。
        // ResizeObserver 观察内容根而非滚动视口；仅在用户的跟随授权仍有效、
        // 且滚动代际未变化时补滚到底部。
        const ResizeObserverCtor = window.ResizeObserver;
        if (typeof ResizeObserverCtor === 'function') {
            const contentRoot = container.querySelector('#chatMessages') || container.firstElementChild || container;
            state.resizeObserver = new ResizeObserverCtor(() => {
                if (!state.followBottom || !container.isConnected) return;
                const expectedGeneration = state.generation;
                if (contentRoot._vcpHistoryPhase?.active) {
                    if (state.layoutFrameId) {
                        cancelAnimationFrame(state.layoutFrameId);
                        state.layoutFrameId = 0;
                    }
                    uiHelperFunctions.scrollToBottom({ immediate: true, expectedGeneration });
                    return;
                }
                if (state.layoutFrameId) return;
                state.layoutFrameId = requestAnimationFrame(() => {
                    state.layoutFrameId = 0;
                    if (
                        !container.isConnected
                        || !state.followBottom
                        || state.generation !== expectedGeneration
                    ) {
                        return;
                    }
                    uiHelperFunctions.scrollToBottom({
                        force: true,
                        immediate: true,
                        expectedGeneration
                    });
                });
            });
            state.resizeObserver.observe(contentRoot);
        }

        return state;
    }

    /**
     * Captures the Surface-level bottom-follow intent before a DOM mutation.
     * The generation prevents a deferred programmatic scroll from overriding
     * user input that occurs between the mutation and the next animation frame.
     */
    uiHelperFunctions.captureChatScrollFollow = function() {
        const container = getChatScrollContainer();
        if (!container) return { followBottom: false, generation: -1 };
        const state = getChatScrollState(container);
        return {
            followBottom: state.followBottom,
            generation: state.generation
        };
    };

    uiHelperFunctions.isNearChatBottom = function(threshold = CHAT_BOTTOM_THRESHOLD_PX) {
        const container = getChatScrollContainer();
        return !!container && isChatNearBottom(container, threshold);
    };

    uiHelperFunctions.resetChatScrollFollow = function() {
        const container = getChatScrollContainer();
        if (!container) return;
        const state = getChatScrollState(container);
        state.generation += 1;
        setChatFollowBottom(container, state, true);
        state.programmatic = false;
        state.userScrollActive = false;
        state.lastScrollTop = container.scrollTop;
        state.requestedGeneration = null;
        if (state.frameId) {
            cancelAnimationFrame(state.frameId);
            state.frameId = 0;
        }
        if (state.layoutFrameId) {
            cancelAnimationFrame(state.layoutFrameId);
            state.layoutFrameId = 0;
        }
    };

    /**
     * Releases bottom-follow before a programmatic jump (search result, turn
     * navigator). The jump itself is not user input, so follow would stay on and
     * content-visibility messages that grow while the jump passes them would let
     * the ResizeObserver pull the view back to the bottom. Reaching the bottom
     * again re-enables follow as usual.
     */
    uiHelperFunctions.releaseChatScrollFollow = function() {
        const container = getChatScrollContainer();
        if (!container) return;
        const state = getChatScrollState(container);
        state.generation += 1;
        state.programmatic = false;
        state.userScrollActive = false;
        state.lastScrollTop = container.scrollTop;
        state.requestedGeneration = null;
        if (state.frameId) {
            cancelAnimationFrame(state.frameId);
            state.frameId = 0;
        }
        if (state.layoutFrameId) {
            cancelAnimationFrame(state.layoutFrameId);
            state.layoutFrameId = 0;
        }
        setChatFollowBottom(container, state, false);
    };

    uiHelperFunctions.CHAT_FOLLOW_CHANGE_EVENT = CHAT_FOLLOW_CHANGE_EVENT;

    /**
     * Scrolls the chat Surface to the bottom when bottom-follow is active.
     * Calls in one paint frame are normally coalesced. `force` bypasses the
     * current geometry check, while `expectedGeneration` still protects user
     * intent. `immediate` is reserved for callers already executing inside an
     * animation frame: it commits the post-mutation scroll position before
     * that frame is painted instead of introducing one extra visible frame.
     */
    uiHelperFunctions.scrollToBottom = function(options = {}) {
        const container = getChatScrollContainer();
        if (!container) return false;

        const state = getChatScrollState(container);
        const force = options?.force === true;
        const immediate = options?.immediate === true;
        const expectedGeneration = Number.isInteger(options?.expectedGeneration)
            ? options.expectedGeneration
            : null;

        if (expectedGeneration !== null && state.generation !== expectedGeneration) {
            return false;
        }
        // 跟随关闭后，非强制的滚到底一律不做。离底部 50px 内就重新开启的话，
        // 生成中向上滚一格常常仍落在这 50px 里，下一帧流式渲染或回复结束时
        // 的这次调用就会把人拉回底部。重新跟随只认用户动作：滚回底部、
        // “回到底部”按钮、发送新消息（force）、切换话题（resetChatScrollFollow）。
        if (!force && !state.followBottom) {
            return false;
        }

        setChatFollowBottom(container, state, true);
        state.requestedGeneration = expectedGeneration ?? state.generation;

        const commitScroll = () => {
            const requestedGeneration = state.requestedGeneration;
            state.requestedGeneration = null;
            if (
                !container.isConnected
                || requestedGeneration !== state.generation
                || !state.followBottom
            ) {
                return;
            }

            const root = container.querySelector('#chatMessages');
            const phase = root?._vcpHistoryPhase;
            state.programmatic = true;
            if (phase?.active) alignHistoryPhase(root, phase);
            container.scrollTop = phase?.active
                ? container.scrollHeight
                : Math.max(0, container.scrollHeight - container.clientHeight);
            state.lastScrollTop = container.scrollTop;
            requestAnimationFrame(() => {
                state.programmatic = false;
                // 不用下一帧的几何位置反向撤销跟随授权。图片可能恰好在两帧
                // 之间完成解码并再次撑高内容；只要用户没有产生新滚动意图，
                // ResizeObserver 会继续补偿到新的底部。也不在这里按几何重新
                // 开启跟随：两帧之间用户可能刚向上滚了一小步，仍在阈值内。
            });
        };

        if (immediate) {
            // A deferred request from an earlier mutation is now superseded by
            // this frame's newer geometry. Commit synchronously so Chromium
            // cannot paint the grown stream tail at the old scroll position.
            if (state.frameId) {
                cancelAnimationFrame(state.frameId);
                state.frameId = 0;
            }
            commitScroll();
            return true;
        }

        if (state.frameId) return true;

        state.frameId = requestAnimationFrame(() => {
            state.frameId = 0;
            commitScroll();
        });
        return true;
    };

    function isTextareaHiddenFromLayout(textarea, getStyle) {
        let node = textarea;
        while (node && node.nodeType === 1) {
            if (node.hidden === true || node.style?.display === 'none') return true;
            if (getStyle && getStyle(node)?.display === 'none') return true;
            node = node.parentElement;
        }
        return false;
    }

    function ensureTextareaResizeObserver(textarea, state, win) {
        if (state.observer) return;
        const ResizeObserverCtor = win?.ResizeObserver || (typeof ResizeObserver === 'function' ? ResizeObserver : null);
        if (typeof ResizeObserverCtor !== 'function') return;
        const observer = new ResizeObserverCtor(() => {
            if (!textarea.isConnected) {
                observer.disconnect();
                state.observer = null;
                return;
            }
            const width = Math.round(Number(textarea.offsetWidth) || 0);
            if (width <= 0) return;
            if (state.pendingWhenVisible || state.lastOffsetWidth === 0 || state.lastOffsetWidth !== width) {
                uiHelperFunctions.autoResizeTextarea(textarea);
            }
        });
        state.observer = observer;
        observer.observe(textarea);
    }

    /**
     * Automatically resizes a textarea to fit its content.
     * Repeated calls in the same frame are coalesced to avoid write-read-write layout thrashing.
     * @param {HTMLTextAreaElement} textarea The textarea element.
     */
    uiHelperFunctions.autoResizeTextarea = function(textarea) {
        if (!textarea) return;

        const win = textarea.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
        const getStyle = typeof win?.getComputedStyle === 'function'
            ? win.getComputedStyle.bind(win)
            : (typeof getComputedStyle === 'function' ? getComputedStyle : null);
        const scheduleFrame = typeof win?.requestAnimationFrame === 'function'
            ? win.requestAnimationFrame.bind(win)
            : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 0));

        let state = textareaResizeStates.get(textarea);
        if (!state) {
            state = { frameId: 0, lastHeight: null, lastOffsetWidth: 0, pendingWhenVisible: false, observer: null };
            textareaResizeStates.set(textarea, state);
        }
        ensureTextareaResizeObserver(textarea, state, win);
        if (state.frameId) return;

        state.frameId = scheduleFrame(() => {
            state.frameId = 0;
            if (!textarea.isConnected) {
                state.observer?.disconnect();
                state.observer = null;
                return;
            }

            // 当主聊天容器处于 display: none（如切换至顶栏内嵌应用标签页或 Launchpad）时，
            // scrollHeight 恒为 0。此时保留原内联高度并标记挂起，待恢复可见后自动重算。
            if (isTextareaHiddenFromLayout(textarea, getStyle)) {
                state.pendingWhenVisible = true;
                return;
            }

            // 🟢 视口锚定守护：找到向上最近的滚动容器，记录当前的 scrollTop
            const scrollContainer = textarea.closest?.('.chat-messages-container')
                || textarea.closest?.('.sidebar-list-scroll')
                || (textarea.parentElement && getStyle && getStyle(textarea.parentElement).overflowY !== 'visible' ? textarea.parentElement : null);
            const savedScrollTop = scrollContainer ? scrollContainer.scrollTop : null;

            // 避免父级发生高度瞬间崩塌（利用父级临时 minHeight 或当前 clientHeight 撑住）
            const currentHeight = textarea.clientHeight;
            const parent = textarea.parentElement;
            let originalParentMinHeight = '';
            if (parent && currentHeight > 0) {
                originalParentMinHeight = parent.style.minHeight;
                parent.style.minHeight = `${parent.clientHeight}px`;
            }

            const previousInlineHeight = textarea.style.height;
            textarea.style.height = 'auto';
            const computed = getStyle ? getStyle(textarea) : null;
            const maxHeight = computed ? parseFloat(computed.maxHeight) : NaN;
            const minHeight = (computed ? parseFloat(computed.minHeight) : 0) || 0;
            const measuredHeight = textarea.scrollHeight;

            if (measuredHeight <= 0 && textarea.value && textarea.value.length > 0) {
                textarea.style.height = previousInlineHeight;
                if (parent && currentHeight > 0) {
                    parent.style.minHeight = originalParentMinHeight;
                }
                if (scrollContainer && savedScrollTop !== null && scrollContainer.scrollTop !== savedScrollTop) {
                    scrollContainer.scrollTop = savedScrollTop;
                }
                state.pendingWhenVisible = true;
                return;
            }

            const nextHeight = Math.max(
                minHeight,
                Number.isFinite(maxHeight) ? Math.min(measuredHeight, maxHeight) : measuredHeight
            );

            if (state.lastHeight !== nextHeight) {
                textarea.style.height = `${nextHeight}px`;
                state.lastHeight = nextHeight;
            } else {
                textarea.style.height = `${state.lastHeight}px`;
            }

            state.pendingWhenVisible = false;
            const measuredOffsetWidth = Math.round(Number(textarea.offsetWidth) || 0);
            if (measuredOffsetWidth > 0) {
                state.lastOffsetWidth = measuredOffsetWidth;
            }

            // 恢复父级 minHeight
            if (parent && currentHeight > 0) {
                parent.style.minHeight = originalParentMinHeight;
            }

            // 🟢 恢复被截断的 scrollTop，保证视口绝对纹丝不动
            if (scrollContainer && savedScrollTop !== null && scrollContainer.scrollTop !== savedScrollTop) {
                scrollContainer.scrollTop = savedScrollTop;
            }
        });
    };

    /**
     * Opens a modal dialog by its ID.
     * @param {string} modalId The ID of the modal element.
     */
    uiHelperFunctions.openModal = function(modalId) {
        let modalElement = document.getElementById(modalId);
        
        // 如果元素不存在，尝试从模板加载
        if (!modalElement) {
            const template = document.getElementById(modalId + 'Template');
            if (template) {
                const container = document.getElementById('modal-container');
                if (container) {
                    const clone = template.content.cloneNode(true);
                    container.appendChild(clone);
                    modalElement = document.getElementById(modalId);
                    console.log(`[UI Helper] Modal "${modalId}" instantiated from template.`);
                    
                    // 🟢 关键：触发一个自定义事件，通知其他模块该模态框已就绪
                    // 这样可以延迟绑定事件监听器
                    document.dispatchEvent(new CustomEvent('modal-ready', { detail: { modalId } }));
                }
            }
        }

        if (modalElement) {
            if (window.VCPTextZoom) {
                modalElement.querySelectorAll('#regexRuleFind, #regexRuleReplace, #toolChangeAuditReason, #forwardAdditionalComment, #toolAutoApprovalDescription').forEach((ta) => {
                    const isCodeField = ta.id === 'regexRuleFind';
                    window.VCPTextZoom.attach(ta, {
                        placement: 'corner',
                        mode: isCodeField ? 'code' : 'prose'
                    });
                });
            }
            const generation = (modalGenerations.get(modalId) || 0) + 1;
            modalGenerations.set(modalId, generation);
            modalElement.classList.add('active');
            document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                detail: { modalId, active: true, root: modalElement, generation }
            }));
            // 非模态悬浮窗不强抢焦点，便于用户在底层聊天会话中自由划词复制
            if (!modalElement.classList.contains('modal-floating-nonmodal')) {
                modalElement.focus();
            }
        } else {
            console.warn(`[UI Helper] Modal "${modalId}" not found and no template available.`);
        }
    };

    /**
     * Closes a modal dialog by its ID.
     * @param {string} modalId The ID of the modal element.
     */
    uiHelperFunctions.closeModal = function(modalId) {
        const modalElement = document.getElementById(modalId);
        if (!modalElement) return Promise.resolve(false);
        const finishClose = () => {
            if (!modalElement.isConnected) return false;
            modalElement.classList.remove('active');
            document.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                detail: { modalId, active: false, root: modalElement, generation: modalGenerations.get(modalId) || 0 }
            }));
            return true;
        };
        if (modalId === 'globalSettingsModal' && modalElement.classList.contains('active')) {
            // Hiding the connected surface keeps its draft owners alive. Only owner teardown awaits durability.
            const coordinator = window.VCPUISettingsBridge?.flush;
            if (typeof coordinator === 'function') {
                Promise.resolve().then(() => coordinator()).catch(error => {
                    console.warn('[UI Helper] Settings close flush failed:', error);
                });
            }
        }
        return finishClose();
    };

    /**
     * Shows a toast notification.
     * @param {string} message The message to display.
     * @param {number} [duration=3000] The duration in milliseconds.
     */
    uiHelperFunctions.showToastNotification = function(message, type = 'info', duration = 3000) {
        if (window.VCPUI?.feedback?.toast) {
            const variant = type === 'error' ? 'error' : ['info', 'success', 'warning'].includes(type) ? type : 'info';
            return window.VCPUI.feedback.toast(String(message), { variant, duration });
        }

        const container = document.getElementById('floating-toast-notifications-container');
        if (!container) {
            console.warn("Toast notification container not found.");
            alert(message); // Fallback
            return;
        }

        const toast = document.createElement('div');
        toast.className = `floating-toast-notification ${type}`; // e.g., 'info', 'success', 'error'
        toast.textContent = message;

        container.appendChild(toast);

        // Animate in
        requestAnimationFrame(() => {
            toast.classList.add('visible');
        });

        const removeToast = () => {
            if (!toast.parentNode) return; // Already removed
            toast.classList.remove('visible');
            toast.classList.add('exiting');
            
            const onTransitionEnd = (event) => {
                if (event.propertyName === 'transform' && toast.parentNode) {
                    toast.parentNode.removeChild(toast);
                    toast.removeEventListener('transitionend', onTransitionEnd);
                }
            };
            toast.addEventListener('transitionend', onTransitionEnd);

            // Fallback removal
            setTimeout(() => {
                if (toast.parentNode) {
                    toast.parentNode.removeChild(toast);
                }
            }, 500); // Should match animation duration
        };

        // Set timer to animate out and remove
        const removalTimeout = setTimeout(removeToast, duration);

        // Add click listener to remove early
        toast.addEventListener('click', () => {
            clearTimeout(removalTimeout); // Cancel the scheduled removal
            removeToast();
        });
    };

    /**
     * Shows temporary feedback on a button after an action.
     * @param {HTMLButtonElement} buttonElement The button element.
     * @param {boolean} success Whether the action was successful.
     * @param {string} tempText The temporary text to show.
     * @param {string} originalText The original text of the button.
     */
    uiHelperFunctions.showSaveFeedback = function(buttonElement, success, tempText, originalText) {
        if (!buttonElement) return;
        buttonElement.textContent = tempText;
        buttonElement.disabled = true;
        if (!success) buttonElement.classList.add('error-feedback');

        setTimeout(() => {
            buttonElement.textContent = originalText;
            buttonElement.disabled = false;
            if (!success) buttonElement.classList.remove('error-feedback');
        }, success ? 2000 : 3000);
    };

    /**
     * Shows a topic context menu (delegated to topicListManager).
     * @param {Event} event The context menu event.
     * @param {HTMLElement} topicItemElement The topic list item element.
     * @param {Object} itemFullConfig The full item configuration.
     * @param {Object} topic The topic object.
     * @param {string} itemType The item type ('agent' or 'group').
     */
    uiHelperFunctions.showTopicContextMenu = function(event, topicItemElement, itemFullConfig, topic, itemType) {
        // Delegate to topicListManager if available
        if (window.topicListManager && window.topicListManager.showTopicContextMenu) {
            window.topicListManager.showTopicContextMenu(event, topicItemElement, itemFullConfig, topic, itemType);
        } else {
            console.warn('[UI Helper] topicListManager.showTopicContextMenu not available');
        }
    };

    /**
     * Opens an avatar cropping modal.
     * @param {File} file The image file to crop.
     * @param {function(File): void} onCropConfirmedCallback Callback with the cropped file.
     * @param {string} [cropType='agent'] The type of avatar ('agent', 'group', 'user').
     */
    uiHelperFunctions.openAvatarCropper = async function(file, onCropConfirmedCallback, cropType = 'agent') {
        // 🟢 修复：先调用 openModal 确保从模板实例化 DOM 元素
        uiHelperFunctions.openModal('avatarCropperModal');

        const cropperContainer = document.getElementById('avatarCropperContainer');
        const canvas = document.getElementById('avatarCanvas');
        const confirmCropBtn = document.getElementById('confirmCropBtn');
        const cancelCropBtn = document.getElementById('cancelCropBtn');
        const cropCircleSVG = document.getElementById('cropCircle');
        const cropCircleBorderSVG = document.getElementById('cropCircleBorder');

        if (!cropperContainer || !canvas || !confirmCropBtn || !cancelCropBtn || !cropCircleSVG || !cropCircleBorderSVG) {
            console.error("Avatar cropper elements not found even after modal open!");
            return;
        }
        
        const ctx = canvas.getContext('2d');
        canvas.style.display = 'block';
        cropperContainer.style.cursor = 'grab';

        let img = new Image();
        let currentEventListeners = {};

        img.onload = () => {
            canvas.width = 360;
            canvas.height = 360;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = 'rgba(255, 255, 255, 0)';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            let scale = Math.min(canvas.width / img.width, canvas.height / img.height);
            let scaledWidth = img.width * scale;
            let scaledHeight = img.height * scale;
            let offsetX = (canvas.width - scaledWidth) / 2;
            let offsetY = (canvas.height - scaledHeight) / 2;
            ctx.drawImage(img, offsetX, offsetY, scaledWidth, scaledHeight);

            let circle = { x: canvas.width / 2, y: canvas.height / 2, r: Math.min(canvas.width / 2, canvas.height / 2, 100) };
            updateCircleSVG();

            let isDragging = false;
            let dragStartX, dragStartY, circleStartX, circleStartY;

            function updateCircleSVG() {
                cropCircleSVG.setAttribute('cx', circle.x);
                cropCircleSVG.setAttribute('cy', circle.y);
                cropCircleSVG.setAttribute('r', circle.r);
                cropCircleBorderSVG.setAttribute('cx', circle.x);
                cropCircleBorderSVG.setAttribute('cy', circle.y);
                cropCircleBorderSVG.setAttribute('r', circle.r);
            }

            currentEventListeners.onMouseDown = (e) => {
                const rect = cropperContainer.getBoundingClientRect();
                const mouseX = e.clientX - rect.left;
                const mouseY = e.clientY - rect.top;
                if (Math.sqrt((mouseX - circle.x)**2 + (mouseY - circle.y)**2) < circle.r + 10) {
                    isDragging = true;
                    dragStartX = mouseX;
                    dragStartY = mouseY;
                    circleStartX = circle.x;
                    circleStartY = circle.y;
                    cropperContainer.style.cursor = 'grabbing';
                }
            };

            currentEventListeners.onMouseMove = (e) => {
                if (!isDragging) return;
                const rect = cropperContainer.getBoundingClientRect();
                const mouseX = e.clientX - rect.left;
                const mouseY = e.clientY - rect.top;
                circle.x = circleStartX + (mouseX - dragStartX);
                circle.y = circleStartY + (mouseY - dragStartY);
                circle.x = Math.max(circle.r, Math.min(canvas.width - circle.r, circle.x));
                circle.y = Math.max(circle.r, Math.min(canvas.height - circle.r, circle.y));
                updateCircleSVG();
            };

            currentEventListeners.onMouseUpOrLeave = () => {
                isDragging = false;
                cropperContainer.style.cursor = 'grab';
            };

            currentEventListeners.onWheel = (e) => {
                e.preventDefault();
                const zoomFactor = e.deltaY < 0 ? 1.05 : 0.95;
                const newRadius = Math.max(30, Math.min(Math.min(canvas.width, canvas.height) / 2, circle.r * zoomFactor));
                if (newRadius === circle.r) return;
                circle.r = newRadius;
                circle.x = Math.max(circle.r, Math.min(canvas.width - circle.r, circle.x));
                circle.y = Math.max(circle.r, Math.min(canvas.height - circle.r, circle.y));
                updateCircleSVG();
            };

            currentEventListeners.onConfirmCrop = () => {
                const finalCropCanvas = document.createElement('canvas');
                const finalSize = circle.r * 2;
                finalCropCanvas.width = finalSize;
                finalCropCanvas.height = finalSize;
                const finalCtx = finalCropCanvas.getContext('2d');

                finalCtx.drawImage(canvas,
                    circle.x - circle.r, circle.y - circle.r,
                    finalSize, finalSize,
                    0, 0,
                    finalSize, finalSize
                );

                finalCtx.globalCompositeOperation = 'destination-in';
                finalCtx.beginPath();
                finalCtx.arc(circle.r, circle.r, circle.r, 0, Math.PI * 2);
                finalCtx.fill();
                finalCtx.globalCompositeOperation = 'source-over';

                finalCropCanvas.toBlob((blob) => {
                    if (!blob) {
                        console.error("[AvatarCropper] Failed to create blob from final canvas.");
                        uiHelperFunctions.showToastNotification("裁剪失败，无法生成图片数据。", 'error');
                        return;
                    }
                    const croppedFile = new File([blob], `${cropType}_avatar.png`, { type: "image/png" });
                    if (typeof onCropConfirmedCallback === 'function') {
                        onCropConfirmedCallback(croppedFile);
                    }
                    cleanupAndClose();
                }, 'image/png');
            };

            currentEventListeners.onCancelCrop = () => {
                cleanupAndClose();
                const agentAvatarInput = document.getElementById('agentAvatarInput');
                const userAvatarInput = document.getElementById('userAvatarInput');
                if (cropType === 'agent' && agentAvatarInput) agentAvatarInput.value = '';
                else if (cropType === 'user' && userAvatarInput) userAvatarInput.value = '';
                else if (cropType === 'group' && window.GroupRenderer) {
                    const groupAvatarInputElement = document.getElementById('groupAvatarInput');
                    if (groupAvatarInputElement) groupAvatarInputElement.value = '';
                }
            };

            function cleanupAndClose() {
                cropperContainer.removeEventListener('mousedown', currentEventListeners.onMouseDown);
                document.removeEventListener('mousemove', currentEventListeners.onMouseMove);
                document.removeEventListener('mouseup', currentEventListeners.onMouseUpOrLeave);
                cropperContainer.removeEventListener('mouseleave', currentEventListeners.onMouseUpOrLeave);
                cropperContainer.removeEventListener('wheel', currentEventListeners.onWheel);
                confirmCropBtn.removeEventListener('click', currentEventListeners.onConfirmCrop);
                cancelCropBtn.removeEventListener('click', currentEventListeners.onCancelCrop);
                uiHelperFunctions.closeModal('avatarCropperModal');
            }

            cropperContainer.addEventListener('mousedown', currentEventListeners.onMouseDown);
            document.addEventListener('mousemove', currentEventListeners.onMouseMove);
            document.addEventListener('mouseup', currentEventListeners.onMouseUpOrLeave);
            cropperContainer.addEventListener('mouseleave', currentEventListeners.onMouseUpOrLeave);
            cropperContainer.addEventListener('wheel', currentEventListeners.onWheel);
            confirmCropBtn.addEventListener('click', currentEventListeners.onConfirmCrop);
            cancelCropBtn.addEventListener('click', currentEventListeners.onCancelCrop);
        };

        img.onerror = () => {
            console.error("[AvatarCropper] Image failed to load from blob URL.");
            uiHelperFunctions.showToastNotification("无法加载选择的图片，请尝试其他图片。", 'error');
            uiHelperFunctions.closeModal('avatarCropperModal');
        };
        img.src = URL.createObjectURL(file);
    };

    /**
     * Updates the attachment preview area with current attached files.
     * @param {Array} attachedFiles Array of attached file objects.
     * @param {HTMLElement} attachmentPreviewArea The preview area element.
     * @param {function(number): boolean} [removeAttachmentAt] Owner command for immutable attachment state.
     * @param {object} [options] Optional preview handlers (e.g. onOpenAttachment).
     */
    uiHelperFunctions.updateAttachmentPreview = function(attachedFiles, attachmentPreviewArea, removeAttachmentAt = null, options = null) {
        if (!attachmentPreviewArea) {
            console.error('[UI Helper] updateAttachmentPreview: attachmentPreviewArea is null or undefined!');
            return;
        }

        if (attachmentPreviewArea._vcpAttachmentSortable) {
            try { attachmentPreviewArea._vcpAttachmentSortable.destroy(); } catch { /* ignore */ }
            delete attachmentPreviewArea._vcpAttachmentSortable;
        }

        const ownerDoc = attachmentPreviewArea.ownerDocument || document;
        attachmentPreviewArea.innerHTML = ''; // Clear previous previews
        const pendingFiles = options?.pendingFiles || []; // 还在处理的附件，只显示名称
        if (attachedFiles.length === 0 && pendingFiles.length === 0) {
            attachmentPreviewArea.style.display = 'none';
            return;
        }
        attachmentPreviewArea.style.display = 'flex'; // Show the area
    
        attachedFiles.forEach((af, index) => {
            const prevDiv = ownerDoc.createElement('div');
            prevDiv.className = 'attachment-preview-item';
            prevDiv.dataset.attachmentIndex = String(index);
            const editUid = af?._clientEditUid || af?._fileManagerData?._clientEditUid || '';
            if (editUid) prevDiv.dataset.clientEditUid = String(editUid);

            const getLiveIndex = () => {
                const parsed = Number.parseInt(prevDiv.dataset.attachmentIndex, 10);
                return Number.isInteger(parsed) && parsed >= 0 ? parsed : index;
            };
            const getLiveAttachment = (liveIdx) => {
                const list = typeof options?.getFiles === 'function' ? options.getFiles() : attachedFiles;
                return (Array.isArray(list) && list[liveIdx]) ? list[liveIdx] : af;
            };
    
            const fileType = af.file.type;
            const fileName = af.originalName || af.file.name || '';
            const fileVisual = uiHelperFunctions.resolveAttachmentFileVisual(fileName, fileType);
            const isPdf = fileVisual.kind === 'pdf' || /\.pdf$/i.test(fileName);
            const pdfMeta = af._fileManagerData?.pdfMeta || af.pdfMeta;
            const hasImageFrames = (af._fileManagerData?.imageFrames?.length > 0) || (af.imageFrames?.length > 0);
            const isScannedPdf = isPdf && (pdfMeta?.isScanned === true || hasImageFrames);

            const isLiveRef = af.isLiveReference === true || af._fileManagerData?.isLiveReference === true;
            const liveSourcePath = af._fileManagerData?.sourcePath || '';
            const isBinarySkipped = af._fileManagerData?.binarySkipped === true;

            let previewTitle = af.originalName || af.file.name;
            if (isLiveRef) {
                const modeNote = isBinarySkipped ? '源文件链路·二进制仅路径引用' : '源文件实时引用';
                previewTitle += liveSourcePath ? ` (${modeNote}: ${liveSourcePath})` : ` (${modeNote})`;
            } else if (isScannedPdf) {
                const pages = pdfMeta?.totalPages || af._fileManagerData?.imageFrames?.length || af.imageFrames?.length;
                previewTitle += pages ? ` (扫描版PDF·共${pages}页已转图像)` : ` (扫描版PDF·已转图像)`;
            } else if (isPdf && pdfMeta?.totalPages) {
                previewTitle += ` (PDF·共${pdfMeta.totalPages}页)`;
            }
            prevDiv.title = `${previewTitle} · 点击预览或编辑`;
            prevDiv.setAttribute('role', 'button');
            prevDiv.tabIndex = 0;
            const handleOpenPreviewAttachment = (event) => {
                if (event?.target?.closest?.('.file-preview-remove-btn')) return;
                event?.preventDefault?.();
                event?.stopPropagation?.();
                const liveIdx = getLiveIndex();
                const liveAf = getLiveAttachment(liveIdx);
                if (typeof options?.onOpenAttachment === 'function') {
                    options.onOpenAttachment(liveAf, liveIdx);
                    return;
                }
                const editHelper = globalThis.VCPAttachmentEditHelper;
                const currentTheme = ownerDoc?.body?.classList?.contains('light-theme') ? 'light' : 'dark';
                const liveType = liveAf?.file?.type || fileType;
                if (liveType.startsWith('image/')) {
                    if (editHelper?.openImageAttachment) {
                        editHelper.openImageAttachment({
                            attachment: liveAf,
                            targetKind: 'composer',
                            attachmentIndex: liveIdx,
                            theme: currentTheme,
                            uiHelper: uiHelperFunctions,
                        });
                        return;
                    }
                } else if (editHelper?.openFileAttachment) {
                    editHelper.openFileAttachment({
                        attachment: liveAf,
                        targetKind: 'composer',
                        attachmentIndex: liveIdx,
                        uiHelper: uiHelperFunctions,
                        doc: ownerDoc,
                    });
                }
            };
            prevDiv.addEventListener('click', handleOpenPreviewAttachment);
            prevDiv.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    handleOpenPreviewAttachment(event);
                }
            });
    
            if (fileType.startsWith('image/')) {
                const thumbnailImg = ownerDoc.createElement('img');
                thumbnailImg.className = 'attachment-thumbnail-image';
                thumbnailImg.draggable = false;
                thumbnailImg.src = af.localPath; // Assumes localPath is a usable URL (e.g., file://)
                thumbnailImg.alt = af.originalName || af.file.name;
                thumbnailImg.onerror = () => { // Fallback to icon if image fails to load
                    thumbnailImg.remove(); // Remove broken image
                    const iconSpanFallback = ownerDoc.createElement('span');
                    iconSpanFallback.className = 'file-preview-icon';
                    iconSpanFallback.innerHTML = filePreviewIconMarkup;
                    prevDiv.prepend(iconSpanFallback); // Add fallback icon at the beginning
                };
                prevDiv.appendChild(thumbnailImg);
            } else {
                const iconSpan = ownerDoc.createElement('span');
                iconSpan.className = 'file-preview-icon';
                iconSpan.innerHTML = fileVisual.iconMarkup;
                const liveBadge = uiHelperFunctions.createLiveReferenceBadgeElement(ownerDoc, af);
                if (liveBadge) {
                    prevDiv.dataset.liveRef = liveBadge.dataset.liveRefKind || 'live';
                    iconSpan.appendChild(liveBadge);
                }
                prevDiv.appendChild(iconSpan);
            }
    
            const nameSpan = ownerDoc.createElement('span');
            nameSpan.className = 'file-preview-name';
            let displayName = af.originalName || af.file.name;
            if (isScannedPdf) {
                const badge = pdfMeta?.totalPages ? ` [扫描件·${pdfMeta.totalPages}页]` : ` [扫描件]`;
                displayName = (displayName.length > 15 ? displayName.substring(0, 12) + '...' : displayName) + badge;
            } else {
                displayName = displayName.length > 20 ? displayName.substring(0, 17) + '...' : displayName;
            }
            nameSpan.textContent = displayName;
            prevDiv.appendChild(nameSpan);
    
            const removeBtn = ownerDoc.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'file-preview-remove-btn';
            removeBtn.innerHTML = '×';
            removeBtn.title = '移除此附件';
            removeBtn.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                const liveIdx = getLiveIndex();
                if (typeof removeAttachmentAt === 'function') {
                    removeAttachmentAt(liveIdx);
                    return;
                }
                attachedFiles.splice(liveIdx, 1);
                uiHelperFunctions.updateAttachmentPreview(attachedFiles, attachmentPreviewArea, null, options);
            };
            prevDiv.appendChild(removeBtn);
    
            attachmentPreviewArea.appendChild(prevDiv);
        });

        pendingFiles.forEach(({ name, type }) => {
            const pendingDiv = ownerDoc.createElement('div');
            pendingDiv.className = 'attachment-preview-item';
            pendingDiv.setAttribute('aria-busy', 'true');
            pendingDiv.title = `${name} · 正在处理`;
            const iconSpan = ownerDoc.createElement('span');
            iconSpan.className = 'file-preview-icon';
            iconSpan.innerHTML = uiHelperFunctions.resolveAttachmentFileVisual(name, type).iconMarkup;
            const nameSpan = ownerDoc.createElement('span');
            nameSpan.className = 'file-preview-name';
            nameSpan.textContent = name.length > 20 ? name.substring(0, 17) + '...' : name;
            pendingDiv.append(iconSpan, nameSpan);
            attachmentPreviewArea.appendChild(pendingDiv);
        });

        const minSortableCount = options?.allowSingleItemDrag === true ? 1 : 2;
        if (typeof options?.mountSortable === 'function' && attachedFiles.length >= minSortableCount) {
            attachmentPreviewArea._vcpAttachmentSortable = options.mountSortable(attachmentPreviewArea);
        }
    };

    /**
     * Helper to get a centrally stored cropped file (agent, group, or user).
     * @param {string} type The type of avatar ('agent', 'group', 'user').
     * @returns {File|null} The cropped file or null.
     */
    uiHelperFunctions.getCroppedFile = function(type) {
        if (type === 'agent') return croppedAgentAvatarFile;
        if (type === 'group') return croppedGroupAvatarFile;
        if (type === 'user') return croppedUserAvatarFile;
        return null;
    };

    /**
     * Helper to set a centrally stored cropped file.
     * @param {string} type The type of avatar ('agent', 'group', 'user').
     * @param {File|null} file The cropped file to store.
     */
    uiHelperFunctions.setCroppedFile = function(type, file) {
        if (type === 'agent') croppedAgentAvatarFile = file;
        else if (type === 'group') croppedGroupAvatarFile = file;
        else if (type === 'user') croppedUserAvatarFile = file;
    };

    /**
     * Function to extract average color from an avatar image.
     * @param {string} imageUrl The URL of the image.
     * @param {function(string): void} callback Callback with the average color.
     */
    uiHelperFunctions.getAverageColorFromAvatar = function(imageUrl, callback) {
        const img = new Image();
        img.crossOrigin = "Anonymous";
        img.onload = function() {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            canvas.width = img.width;
            canvas.height = img.height;
            ctx.drawImage(img, 0, 0);

            try {
                const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                const data = imageData.data;
                let r = 0, g = 0, b = 0, count = 0;

                for (let i = 0; i < data.length; i += 4) {
                    if (data[i + 3] > 0) { // Only count non-transparent pixels
                        r += data[i];
                        g += data[i + 1];
                        b += data[i + 2];
                        count++;
                    }
                }

                if (count > 0) {
                    r = Math.round(r / count);
                    g = Math.round(g / count);
                    b = Math.round(b / count);
                    const avgColor = `rgb(${r}, ${g}, ${b})`;
                    callback(avgColor);
                } else {
                    callback(null);
                }
            } catch (error) {
                console.error('[UI Helper] Error extracting color from avatar:', error);
                callback(null);
            }
        };
        img.onerror = function() {
            console.error('[UI Helper] Failed to load image for color extraction:', imageUrl);
            callback(null);
        };
        img.src = imageUrl;
    };

    uiHelperFunctions.prepareGroupSettingsDOM = function() {
        // The host is static in main.html so renderer bindings can capture it
        // before DOMContentLoaded. Keep this fallback for embedded/legacy hosts.
        if (!document.getElementById('groupSettingsContainer')) {
            const settingsTab = document.getElementById('tabContentSettings');
            if (settingsTab) {
                const groupContainerHTML = '<div id="groupSettingsContainer" class="settings-sidebar-surface-view" data-settings-view="group"></div>';
                settingsTab.insertAdjacentHTML('beforeend', groupContainerHTML);
                console.log("[UI Helper] groupSettingsContainer placeholder created.");
            } else {
                console.error("[UI Helper] Could not find tabContentSettings to append group settings DOM placeholder.");
            }
        }
    };

    uiHelperFunctions.addNetworkPathInput = function(path = '') {
        const container = document.getElementById('networkNotesPathsContainer');
        const inputGroup = document.createElement('div');
        inputGroup.className = 'network-path-input-group';
    
        const input = document.createElement('input');
        input.type = 'text';
        input.name = 'networkNotesPath';
        input.placeholder = '例如 \\\\NAS\\Shared\\Notes';
        input.value = path;
        input.style.flexGrow = '1';
    
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.textContent = '删除';
        removeBtn.className = 'sidebar-button small-button danger-button'; // Re-use existing styles
        removeBtn.style.width = 'auto';
        removeBtn.onclick = () => {
            inputGroup.remove();
        };
    
        inputGroup.appendChild(input);
        inputGroup.appendChild(removeBtn);
        container.appendChild(inputGroup);
    };

    uiHelperFunctions.filterAgentList = function(searchTerm) {
        const lowerCaseSearchTerm = String(searchTerm ?? '').toLowerCase().trim();
        const itemListUl = document.getElementById('agentList'); // Renamed from agentListUl to itemListUl
        if (!itemListUl) return;
        const items = itemListUl.querySelectorAll('li'); // Get all list items

        if (!lowerCaseSearchTerm) {
            items.forEach(item => { item.style.display = ''; });
            return;
        }

        const terms = lowerCaseSearchTerm.split(/\s+/).filter(Boolean);
        items.forEach(item => {
            const nameElement = item.querySelector('.agent-name');
            if (!nameElement) return;
            const name = (nameElement.textContent || '').toLowerCase();

            // Check if all search terms match the name (via substring or ordered-subsequence)
            const allMatch = terms.every(term => {
                if (name.includes(term)) return true;
                // Ordered subsequence matching
                let termIdx = 0;
                for (let i = 0; i < name.length && termIdx < term.length; i++) {
                    if (name[i] === term[termIdx]) termIdx++;
                }
                return termIdx === term.length;
            });

            item.style.display = allMatch ? '' : 'none';
        });
    };

    /**
     * Updates the speaking indicator animation on an avatar.
     * @param {string} msgId The ID of the message item.
     * @param {boolean} isSpeaking True to show the indicator, false to hide it.
     */
    uiHelperFunctions.updateSpeakingIndicator = function(msgId, isSpeaking) {
        const messageItem = document.querySelector(`.message-item[data-message-id="${msgId}"]`);
        if (messageItem) {
            const avatarElement = messageItem.querySelector('.chat-avatar');
            if (isSpeaking) {
                messageItem.classList.add('speaking-active');
                if (avatarElement) avatarElement.classList.add('speaking');
            } else {
                messageItem.classList.remove('speaking-active');
                if (avatarElement) avatarElement.classList.remove('speaking');
            }
        }
    };

    /**
     * 显示确认对话框（替代原生 confirm()，避免 Electron 焦点问题）
     * @param {string} message - 确认消息
     * @param {string} [title='确认'] - 对话框标题
     * @param {string} [confirmText='确定'] - 确认按钮文字
     * @param {string} [cancelText='取消'] - 取消按钮文字
     * @param {boolean} [isDanger=false] - 是否为危险操作（红色确认按钮）
     * @param {object} [options] - 附加提示选项（如 warningTitle, warningItems）
     * @returns {Promise<boolean>} - 用户点击确认返回 true，取消返回 false
     */
    uiHelperFunctions.showConfirmDialog = function(message, title = '确认', confirmText = '确定', cancelText = '取消', isDanger = false, options = null) {
        return new Promise((resolve) => {
            const previousFocus = document.activeElement;
            // 创建模态框容器
            const overlay = document.createElement('div');
            overlay.id = 'confirm-dialog-overlay';
            overlay.className = 'confirm-dialog-overlay';
            
            // 创建对话框
            const dialog = document.createElement('div');
            dialog.className = 'confirm-dialog';
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            const titleId = `confirm-dialog-title-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            dialog.setAttribute('aria-labelledby', titleId);
            
            // 标题
            const titleEl = document.createElement('div');
            titleEl.className = 'confirm-dialog-title';
            titleEl.id = titleId;
            titleEl.textContent = title;
            dialog.appendChild(titleEl);
            
            // 消息
            const messageEl = document.createElement('div');
            messageEl.className = 'confirm-dialog-message';
            messageEl.textContent = message;
            dialog.appendChild(messageEl);

            if (Array.isArray(options?.warningItems) && options.warningItems.length > 0) {
                const warningBox = document.createElement('div');
                warningBox.className = 'confirm-dialog-warning-box';
                if (options.warningTitle) {
                    const warningHeading = document.createElement('div');
                    warningHeading.className = 'confirm-dialog-warning-heading';
                    warningHeading.textContent = options.warningTitle;
                    warningBox.appendChild(warningHeading);
                }
                const list = document.createElement('ul');
                list.className = 'confirm-dialog-warning-list';
                options.warningItems.forEach((item) => {
                    const li = document.createElement('li');
                    li.className = 'confirm-dialog-warning-item';

                    const header = document.createElement('div');
                    header.className = 'confirm-dialog-warning-item-header';
                    if (item?.color) {
                        const dot = document.createElement('span');
                        dot.className = 'confirm-dialog-warning-dot';
                        dot.style.setProperty('--topic-warning-color', item.color);
                        header.appendChild(dot);
                    }
                    const nameSpan = document.createElement('span');
                    nameSpan.className = 'confirm-dialog-warning-name';
                    nameSpan.textContent = item?.name || '未命名话题';
                    header.appendChild(nameSpan);

                    if (item?.label) {
                        const labelSpan = document.createElement('span');
                        labelSpan.className = 'confirm-dialog-warning-label';
                        labelSpan.textContent = item.label;
                        header.appendChild(labelSpan);
                    }
                    li.appendChild(header);

                    if (item?.note) {
                        const noteDiv = document.createElement('div');
                        noteDiv.className = 'confirm-dialog-warning-note';
                        noteDiv.textContent = item.note;
                        li.appendChild(noteDiv);
                    }
                    list.appendChild(li);
                });
                warningBox.appendChild(list);
                dialog.appendChild(warningBox);
            }
            
            // 按钮容器
            const buttonsEl = document.createElement('div');
            buttonsEl.className = 'confirm-dialog-buttons';
            
            // 取消按钮
            const cancelBtn = document.createElement('button');
            cancelBtn.className = 'confirm-dialog-btn confirm-dialog-cancel';
            cancelBtn.textContent = cancelText;
            cancelBtn.onclick = () => {
                cleanup();
                resolve(false);
            };
            buttonsEl.appendChild(cancelBtn);
            
            // 确认按钮
            const confirmBtn = document.createElement('button');
            confirmBtn.className = `confirm-dialog-btn confirm-dialog-confirm ${isDanger ? 'danger' : ''}`;
            confirmBtn.textContent = confirmText;
            confirmBtn.onclick = () => {
                cleanup();
                resolve(true);
            };
            buttonsEl.appendChild(confirmBtn);
            
            dialog.appendChild(buttonsEl);
            overlay.appendChild(dialog);
            document.body.appendChild(overlay);
            // Publish the active state synchronously so a same-frame Escape
            // cannot close the owning settings modal underneath this dialog.
            overlay.classList.add('visible');
            confirmBtn.focus();
            
            // 键盘事件
            const handleKeydown = (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    cleanup();
                    resolve(false);
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    // 长按打开弹窗的回车和输入法选词都不算回答
                    if (e.repeat || e.isComposing || e.keyCode === 229) return;
                    // 只认焦点所在的按钮，焦点在“取消”上时不能当成确认
                    if (document.activeElement !== confirmBtn && document.activeElement !== cancelBtn) return;
                    const confirmed = document.activeElement === confirmBtn;
                    cleanup();
                    resolve(confirmed);
                } else if (e.key === 'Tab') {
                    const focusables = [cancelBtn, confirmBtn];
                    const current = focusables.indexOf(document.activeElement);
                    if (current < 0) return;
                    e.preventDefault();
                    focusables[(current + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length].focus();
                }
            };
            document.addEventListener('keydown', handleKeydown, true);
            
            // 点击遮罩关闭
            overlay.onclick = (e) => {
                if (e.target === overlay) {
                    cleanup();
                    resolve(false);
                }
            };
            
            // 清理函数
            function cleanup() {
                document.removeEventListener('keydown', handleKeydown, true);
                overlay.classList.remove('visible');
                setTimeout(() => {
                    if (overlay.parentNode) {
                        overlay.parentNode.removeChild(overlay);
                    }
                    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
                }, 200);
            }
        });
    };

    // Global capture-phase close delegation for modal close buttons.
    // Ensures clicking any close button (or inner SVG) immediately closes the modal,
    // unaffected by DOM transformations, event bubbling stops, or late bindings.
    if (typeof document !== 'undefined') {
        document.addEventListener('click', (e) => {
            const closeBtn = e.target?.closest?.('.close-button, .vcp-uiux-settings-close');
            if (closeBtn) {
                const modal = closeBtn.closest('.modal, [role="dialog"], .vcp-uiux-settings-root');
                const modalId = modal?.id || (modal?.classList?.contains('vcp-uiux-settings-root') ? 'globalSettingsModal' : null);
                if (modalId) {
                    e.preventDefault();
                    e.stopPropagation();
                    uiHelperFunctions.closeModal(modalId);
                }
            }
        }, true);
    }

    window.uiHelperFunctions = uiHelperFunctions;

})();
