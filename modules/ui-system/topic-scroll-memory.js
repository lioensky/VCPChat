/*
 * 跨话题阅读位置记忆外挂模块（零侵入渲染内核：底部加载完成后辅助跳转 + 轻量 1200ms 守位）。
 * - 存量老话题默认关闭（白名单只存开启态 true）；新建/分支话题按全局默认继承。
 * - 发送按钮旁快捷按钮 + 右键菜单实时切换；纯只读订阅 chatManager 生命周期。
 */

const STORAGE_KEY_DEFAULT = 'vcp-topic-scroll-memory-v1';
const STORAGE_VERSION = 1;
const MAX_ANCHOR_ENTRIES = 1000;
const BOTTOM_THRESHOLD_PX = 2;
const HOLD_DURATION_MS = 1200;
const SCROLL_IDLE_SAVE_MS = 1000;
const SCROLL_NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

const BOOKMARK_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"/></svg>';

function isValidScopeKey(key) {
    return typeof key === 'string' && /^(agent|group):([^:\s][^:]*):(.+)$/.test(key);
}

export function scopeKeyFor(scope) {
    if (!scope || typeof scope !== 'object') return null;
    const rawId = typeof scope.itemId === 'string'
        ? scope.itemId
        : (typeof scope.id === 'string' ? scope.id : '');
    const itemId = rawId.trim();
    const topicId = typeof scope.topicId === 'string' ? scope.topicId.trim() : '';
    const rawType = scope.itemType || scope.type;
    const itemType = rawType === 'group' ? 'group' : 'agent';
    if (!itemId || !topicId) return null;
    return `${itemType}:${itemId}:${topicId}`;
}

function normalizeAnchor(raw) {
    if (!raw || typeof raw !== 'object' || raw.mode === 'bottom') return null;
    const messageId = typeof raw.messageId === 'string' && raw.messageId.trim()
        ? raw.messageId.trim()
        : null;
    const rawIndex = Number(raw.messageIndex);
    const messageIndex = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    const rawOffset = Number(raw.offset);
    const offset = Number.isFinite(rawOffset) ? Math.round(rawOffset * 100) / 100 : 0;
    const rawDist = Number(raw.distanceFromBottom);
    const distanceFromBottom = Number.isFinite(rawDist) && rawDist >= 0
        ? Math.round(rawDist * 100) / 100
        : 0;
    if (!messageId && messageIndex === 0 && offset === 0 && distanceFromBottom === 0) {
        return null;
    }
    const rawUpdatedAt = Number(raw.updatedAt);
    return {
        mode: 'anchor',
        messageId,
        messageIndex,
        offset,
        distanceFromBottom,
        updatedAt: Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : Date.now(),
    };
}

function isEditableElement(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(target.isContentEditable);
}

function queryDirectMessages(messagesRoot) {
    if (!messagesRoot) return [];
    try {
        return Array.from(messagesRoot.querySelectorAll(':scope > .message-item'));
    } catch (selectorError) {
        void selectorError;
        return Array.from(messagesRoot.querySelectorAll('.message-item'));
    }
}

export function captureViewportAnchor(scroller, messagesRoot, uiHelper = null) {
    if (!scroller || !messagesRoot) return null;
    if (scroller.clientHeight <= 0 || scroller.scrollHeight <= 0) return null;
    if (messagesRoot.dataset?.vcpHistoryPresentation === 'preparing') return null;

    const followSnap = uiHelper?.captureChatScrollFollow?.(scroller);
    if (followSnap) {
        if (followSnap.followBottom === true || followSnap.distanceFromBottom <= BOTTOM_THRESHOLD_PX) {
            return { mode: 'bottom' };
        }
    } else {
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        if (!Number.isFinite(dist) || dist <= BOTTOM_THRESHOLD_PX) {
            return { mode: 'bottom' };
        }
    }

    if (scroller.scrollHeight <= scroller.clientHeight + BOTTOM_THRESHOLD_PX) {
        return { mode: 'bottom' };
    }

    const items = queryDirectMessages(messagesRoot);
    if (items.length === 0) return { mode: 'bottom' };

    const scrollerRect = scroller.getBoundingClientRect();
    let firstEl = null;
    let firstIndex = 0;
    for (let i = 0; i < items.length; i += 1) {
        const el = items[i];
        const rect = el.getBoundingClientRect();
        if (rect.bottom > scrollerRect.top + 2) {
            firstEl = el;
            firstIndex = i;
            break;
        }
    }
    if (!firstEl) return { mode: 'bottom' };

    const rect = firstEl.getBoundingClientRect();
    const messageId = typeof firstEl.dataset?.messageId === 'string' && firstEl.dataset.messageId.trim()
        ? firstEl.dataset.messageId.trim()
        : null;
    const distanceFromBottom = Math.max(
        0,
        Math.round((scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) * 100) / 100
    );

    return {
        mode: 'anchor',
        messageId,
        messageIndex: firstIndex,
        offset: Math.round((rect.top - scrollerRect.top) * 100) / 100,
        distanceFromBottom,
        updatedAt: Date.now(),
    };
}

function resolveRestoreTarget(items, anchor) {
    if (!Array.isArray(items) || items.length === 0 || !anchor) return null;
    const preferredIndex = Number.isInteger(anchor.messageIndex)
        ? Math.max(0, Math.min(items.length - 1, anchor.messageIndex))
        : items.length - 1;

    if (typeof anchor.messageId === 'string' && anchor.messageId) {
        let bestEl = null;
        let bestDist = Infinity;
        for (let i = 0; i < items.length; i += 1) {
            if (items[i]?.dataset?.messageId === anchor.messageId) {
                const dist = Math.abs(i - preferredIndex);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestEl = items[i];
                }
            }
        }
        if (bestEl) return { element: bestEl, matchedBy: 'id' };
    }

    if (Number.isInteger(anchor.messageIndex) && anchor.messageIndex >= 0 && anchor.messageIndex < items.length) {
        return { element: items[anchor.messageIndex], matchedBy: 'index' };
    }

    if (Number.isFinite(anchor.distanceFromBottom) && anchor.distanceFromBottom > BOTTOM_THRESHOLD_PX) {
        return { element: null, matchedBy: 'distance' };
    }

    return null;
}

export function createTopicScrollMemory({
    document: doc = globalThis.document,
    messagesRoot = null,
    scroller: explicitScroller = null,
    uiHelper = null,
    storage = null,
    storageKey = STORAGE_KEY_DEFAULT,
    getCurrentScope = () => null,
    getGlobalDefault = () => false,
    onToggleFeedback = null,
    holdDurationMs = HOLD_DURATION_MS,
    scrollIdleSaveMs = SCROLL_IDLE_SAVE_MS,
    maxAnchors = MAX_ANCHOR_ENTRIES,
} = {}) {
    const win = doc?.defaultView || globalThis.window;
    const resolvedStorage = storage ?? (() => {
        try { return win?.localStorage || globalThis.localStorage || null; }
        catch { return null; }
    })();

    const enabledKeys = new Set();
    const anchors = new Map();
    const cleanups = [];

    let mounted = false;
    let disposed = false;
    let activeScopeKey = null;
    let activeSettled = false;
    let loadSeq = 0;
    let pendingRestore = null;
    let stopJumpHold = null;
    let scrollIdleTimer = null;
    let toggleButton = null;

    function getScroller() {
        if (explicitScroller) return explicitScroller;
        return messagesRoot?.closest?.('.chat-messages-container')
            || doc?.querySelector?.('.chat-messages-container')
            || null;
    }

    function pruneAnchors() {
        if (anchors.size <= maxAnchors) return;
        const sorted = Array.from(anchors.entries())
            .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
        anchors.clear();
        for (let i = 0; i < Math.min(maxAnchors, sorted.length); i += 1) {
            anchors.set(sorted[i][0], sorted[i][1]);
        }
    }

    function loadFromStorage() {
        enabledKeys.clear();
        anchors.clear();
        if (!resolvedStorage) return;
        try {
            const rawText = resolvedStorage.getItem(storageKey);
            if (!rawText) return;
            const parsed = JSON.parse(rawText);
            if (!parsed || typeof parsed !== 'object') return;
            if (parsed.enabledKeys && typeof parsed.enabledKeys === 'object') {
                for (const [key, flag] of Object.entries(parsed.enabledKeys)) {
                    if (flag === true && isValidScopeKey(key)) {
                        enabledKeys.add(key);
                    }
                }
            }
            if (parsed.anchors && typeof parsed.anchors === 'object') {
                for (const [key, entry] of Object.entries(parsed.anchors)) {
                    if (!isValidScopeKey(key) || !enabledKeys.has(key)) continue;
                    const clean = normalizeAnchor(entry);
                    if (clean) anchors.set(key, clean);
                }
                pruneAnchors();
            }
        } catch (error) {
            console.warn('[TopicScrollMemory] Failed to read storage:', error?.message || error);
        }
    }

    function persistToStorage() {
        if (!resolvedStorage) return false;
        try {
            pruneAnchors();
            const enabledObj = {};
            for (const key of enabledKeys) enabledObj[key] = true;
            const anchorsObj = {};
            for (const [key, entry] of anchors.entries()) {
                if (enabledKeys.has(key)) anchorsObj[key] = entry;
            }
            if (enabledKeys.size === 0 && anchors.size === 0) {
                resolvedStorage.removeItem(storageKey);
                return true;
            }
            resolvedStorage.setItem(storageKey, JSON.stringify({
                version: STORAGE_VERSION,
                enabledKeys: enabledObj,
                anchors: anchorsObj,
            }));
            return true;
        } catch (error) {
            console.warn('[TopicScrollMemory] Failed to persist storage:', error?.message || error);
            return false;
        }
    }

    function clearScrollIdleTimer() {
        if (scrollIdleTimer !== null) {
            clearTimeout(scrollIdleTimer);
            scrollIdleTimer = null;
        }
    }

    function stopActiveJumpHold() {
        if (stopJumpHold) {
            stopJumpHold();
            stopJumpHold = null;
        }
    }

    function cancelPendingRestore() {
        if (pendingRestore) {
            pendingRestore.userCancelled = true;
        }
    }

    function resolveActiveOrCurrentScopeKey(fallbackScope = null) {
        if (activeScopeKey) return activeScopeKey;
        return scopeKeyFor(fallbackScope || getCurrentScope?.());
    }

    function syncToggleButton(scopeOverride = null) {
        if (!toggleButton) return;
        const key = scopeKeyFor(scopeOverride || getCurrentScope?.());
        if (!key) {
            toggleButton.hidden = true;
            toggleButton.disabled = true;
            toggleButton.classList.remove('is-enabled');
            toggleButton.setAttribute('aria-pressed', 'false');
            return;
        }
        const enabled = enabledKeys.has(key);
        toggleButton.hidden = false;
        toggleButton.disabled = false;
        toggleButton.classList.toggle('is-enabled', enabled);
        toggleButton.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        const label = enabled
            ? '本话题位置记忆：已开启（点击关闭）'
            : '本话题位置记忆：已关闭（点击开启）';
        toggleButton.title = label;
        toggleButton.setAttribute('aria-label', label);
    }

    function captureAndSaveKey(key) {
        if (!key || !enabledKeys.has(key)) return false;
        const scroller = getScroller();
        if (!scroller || !messagesRoot) return false;
        const captured = captureViewportAnchor(scroller, messagesRoot, uiHelper);
        if (!captured) return false;

        if (captured.mode === 'bottom') {
            if (anchors.delete(key)) {
                persistToStorage();
            }
            return true;
        }
        const clean = normalizeAnchor(captured);
        if (!clean) {
            if (anchors.delete(key)) persistToStorage();
            return true;
        }
        anchors.set(key, clean);
        pruneAnchors();
        persistToStorage();
        return true;
    }

    function startJumpHold({ scroller, targetEl, targetOffset, expectedDistanceFromBottom, matchedBy }) {
        stopActiveJumpHold();
        if (!scroller) return;

        let stopped = false;
        let holdFrame = 0;
        let timerId = null;
        let observer = null;

        const stop = () => {
            if (stopped) return;
            stopped = true;
            if (holdFrame) {
                cancelAnimationFrame(holdFrame);
                holdFrame = 0;
            }
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
            observer?.disconnect?.();
            observer = null;
            scroller.removeEventListener('wheel', onUserInterrupt, true);
            scroller.removeEventListener('touchstart', onUserInterrupt, true);
            scroller.removeEventListener('pointerdown', onUserInterrupt, true);
            scroller.removeEventListener('vcp-chat-follow-change', onFollowChange);
            win?.removeEventListener?.('keydown', onKeyInterrupt, true);
            if (stopJumpHold === stop) stopJumpHold = null;
        };

        const onUserInterrupt = () => stop();
        const onKeyInterrupt = (event) => {
            if (!event || isEditableElement(event.target)) return;
            if (SCROLL_NAV_KEYS.has(event.key)) stop();
        };
        const onFollowChange = (event) => {
            if (event?.detail?.followBottom === true) stop();
        };

        const alignStep = () => {
            if (stopped) return;
            if (!scroller.isConnected) {
                stop();
                return;
            }
            const followSnap = uiHelper?.captureChatScrollFollow?.(scroller);
            if (followSnap?.followBottom === true) {
                stop();
                return;
            }

            const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            let nextTop = null;
            if (targetEl && targetEl.isConnected) {
                const scrollerRect = scroller.getBoundingClientRect();
                const elRect = targetEl.getBoundingClientRect();
                nextTop = scroller.scrollTop + (elRect.top - scrollerRect.top) - targetOffset;
            } else if (matchedBy === 'distance' && Number.isFinite(expectedDistanceFromBottom)) {
                nextTop = maxTop - expectedDistanceFromBottom;
            }

            if (nextTop !== null && Number.isFinite(nextTop)) {
                const clampedTop = Math.max(0, Math.min(maxTop, nextTop));
                if (Math.abs(clampedTop - scroller.scrollTop) > 0.5) {
                    if (typeof scroller.scrollTo === 'function') {
                        scroller.scrollTo({ top: clampedTop, behavior: 'auto' });
                    } else {
                        scroller.scrollTop = clampedTop;
                    }
                }
            }
        };

        const scheduleAlign = () => {
            if (stopped || holdFrame) return;
            holdFrame = requestAnimationFrame(() => {
                holdFrame = 0;
                alignStep();
            });
        };

        stopJumpHold = stop;
        scroller.addEventListener('wheel', onUserInterrupt, { capture: true, passive: true });
        scroller.addEventListener('touchstart', onUserInterrupt, { capture: true, passive: true });
        scroller.addEventListener('pointerdown', onUserInterrupt, { capture: true, passive: true });
        scroller.addEventListener('vcp-chat-follow-change', onFollowChange);
        win?.addEventListener?.('keydown', onKeyInterrupt, { capture: true });

        const ResizeObserverCtor = win?.ResizeObserver || globalThis.ResizeObserver;
        if (typeof ResizeObserverCtor === 'function') {
            observer = new ResizeObserverCtor(scheduleAlign);
            if (messagesRoot) observer.observe(messagesRoot);
            if (targetEl && targetEl !== messagesRoot) observer.observe(targetEl);
        }

        timerId = setTimeout(stop, holdDurationMs);
    }

    function applyRestoreForScope(scopeKey) {
        const scroller = getScroller();
        if (!scroller || !messagesRoot) return false;
        const anchor = anchors.get(scopeKey);
        if (!anchor) return false;

        const items = queryDirectMessages(messagesRoot);
        const resolved = resolveRestoreTarget(items, anchor);
        if (!resolved) return false;

        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (maxTop <= BOTTOM_THRESHOLD_PX) return false;

        let targetOffset = Number.isFinite(anchor.offset) ? anchor.offset : 0;
        let targetTop;
        if (resolved.element) {
            const scrollerRect = scroller.getBoundingClientRect();
            const elRect = resolved.element.getBoundingClientRect();
            if (resolved.matchedBy === 'index') targetOffset = 0;
            targetTop = scroller.scrollTop + (elRect.top - scrollerRect.top) - targetOffset;
        } else {
            targetTop = maxTop - anchor.distanceFromBottom;
        }

        const clampedTop = Math.max(0, Math.min(maxTop, targetTop));
        if (maxTop - clampedTop <= BOTTOM_THRESHOLD_PX) {
            anchors.delete(scopeKey);
            persistToStorage();
            return false;
        }

        uiHelper?.releaseChatScrollFollow?.();
        if (typeof scroller.scrollTo === 'function') {
            scroller.scrollTo({ top: clampedTop, behavior: 'auto' });
        } else {
            scroller.scrollTop = clampedTop;
        }

        startJumpHold({
            scroller,
            targetEl: resolved.element,
            targetOffset,
            expectedDistanceFromBottom: anchor.distanceFromBottom,
            matchedBy: resolved.matchedBy,
        });
        return true;
    }

    function onBeforeViewportLeave(scope = null) {
        if (disposed) return false;
        clearScrollIdleTimer();
        stopActiveJumpHold();
        const key = activeSettled ? resolveActiveOrCurrentScopeKey(scope) : null;
        activeScopeKey = null;
        activeSettled = false;
        if (!key || !enabledKeys.has(key)) return false;
        return captureAndSaveKey(key);
    }

    function onSelectionIntent(payload = {}) {
        if (disposed) return;
        clearScrollIdleTimer();
        stopActiveJumpHold();
        loadSeq += 1;
        const key = scopeKeyFor({
            itemId: payload?.item?.id ?? payload?.itemId,
            itemType: payload?.item?.type ?? payload?.itemType,
            topicId: payload?.topicId,
        });
        syncToggleButton(key ? {
            itemId: payload?.item?.id ?? payload?.itemId,
            itemType: payload?.item?.type ?? payload?.itemType,
            topicId: payload?.topicId,
        } : null);

        if (!key) {
            pendingRestore = null;
            return;
        }
        pendingRestore = {
            scopeKey: key,
            seq: loadSeq,
            skipped: Boolean(payload?.skipScrollRestore),
            userCancelled: false,
        };
    }

    function onSelectionChange(payload = {}) {
        if (disposed) return;
        const key = scopeKeyFor({
            itemId: payload?.item?.id ?? payload?.itemId,
            itemType: payload?.item?.type ?? payload?.itemType,
            topicId: payload?.topicId,
        });
        syncToggleButton(key ? {
            itemId: payload?.item?.id ?? payload?.itemId,
            itemType: payload?.item?.type ?? payload?.itemType,
            topicId: payload?.topicId,
        } : null);

        if (!key) {
            activeScopeKey = null;
            activeSettled = false;
            pendingRestore = null;
            return;
        }
        // 涵盖空话题与新建话题（不走 renderHistory / vcp:history-render-settled 的场景）
        if (!activeSettled || activeScopeKey !== key) {
            activeScopeKey = key;
            activeSettled = true;
        }
    }

    function onTopicCreated(scope = {}) {
        if (disposed) return false;
        const key = scopeKeyFor(scope);
        if (!key) return false;
        const shouldEnable = Boolean(getGlobalDefault?.());
        if (shouldEnable) {
            enabledKeys.add(key);
        } else {
            enabledKeys.delete(key);
            anchors.delete(key);
        }
        persistToStorage();
        syncToggleButton();
        return shouldEnable;
    }

    function onUserMessageSent(scope = null) {
        if (disposed) return;
        cancelPendingRestore();
        stopActiveJumpHold();
        const key = scopeKeyFor(scope) || activeScopeKey || scopeKeyFor(getCurrentScope?.());
        if (key && anchors.delete(key)) {
            persistToStorage();
        }
    }

    function handleHistoryRenderSettled() {
        if (disposed) return;
        const liveKey = scopeKeyFor(getCurrentScope?.());
        const key = liveKey || pendingRestore?.scopeKey || null;
        if (key) {
            activeScopeKey = key;
            activeSettled = true;
        }
        const pending = pendingRestore;
        pendingRestore = null;
        syncToggleButton();

        if (!pending || !key || pending.scopeKey !== key) return;
        if (pending.skipped || pending.userCancelled) return;
        if (!enabledKeys.has(key)) return;
        applyRestoreForScope(key);
    }

    function isTopicEnabled(scope) {
        const key = typeof scope === 'string' ? scope : scopeKeyFor(scope);
        return Boolean(key && enabledKeys.has(key));
    }

    function setTopicEnabled(scope, enabled) {
        const key = typeof scope === 'string' ? scope : scopeKeyFor(scope);
        if (!key) return false;
        const next = Boolean(enabled);
        if (next) {
            enabledKeys.add(key);
            if (activeSettled && (activeScopeKey === key || scopeKeyFor(getCurrentScope?.()) === key)) {
                captureAndSaveKey(key);
            } else {
                persistToStorage();
            }
        } else {
            enabledKeys.delete(key);
            anchors.delete(key);
            if (pendingRestore?.scopeKey === key) pendingRestore.skipped = true;
            if (activeScopeKey === key) stopActiveJumpHold();
            persistToStorage();
        }
        syncToggleButton();
        return next;
    }

    function toggleTopic(scope = null, { notify = true } = {}) {
        const targetScope = scope || getCurrentScope?.();
        const key = typeof targetScope === 'string' ? targetScope : scopeKeyFor(targetScope);
        if (!key) return null;
        const next = setTopicEnabled(key, !enabledKeys.has(key));
        if (notify) onToggleFeedback?.(next, targetScope);
        return next;
    }

    function deleteTopics(deletion) {
        if (!deletion || typeof deletion !== 'object') return false;
        const itemId = typeof deletion.itemId === 'string' ? deletion.itemId.trim() : '';
        const itemType = deletion.itemType === 'group' ? 'group' : 'agent';
        const topicIds = Array.isArray(deletion.topicIds) ? deletion.topicIds : [];
        if (!itemId || topicIds.length === 0) return false;
        let changed = false;
        for (const topicId of topicIds) {
            const key = `${itemType}:${itemId}:${topicId}`;
            if (enabledKeys.delete(key)) changed = true;
            if (anchors.delete(key)) changed = true;
            if (activeScopeKey === key) {
                activeScopeKey = null;
                activeSettled = false;
                stopActiveJumpHold();
            }
            if (pendingRestore?.scopeKey === key) pendingRestore = null;
        }
        if (changed) persistToStorage();
        syncToggleButton();
        return changed;
    }

    function deleteItem(item) {
        if (!item || typeof item !== 'object') return false;
        const rawId = typeof item.itemId === 'string'
            ? item.itemId
            : (typeof item.id === 'string' ? item.id : '');
        const itemId = rawId.trim();
        const rawType = item.itemType || item.type;
        const itemType = rawType === 'group' ? 'group' : 'agent';
        if (!itemId) return false;
        const prefix = `${itemType}:${itemId}:`;
        let changed = false;
        for (const key of Array.from(enabledKeys)) {
            if (key.startsWith(prefix)) {
                enabledKeys.delete(key);
                changed = true;
            }
        }
        for (const key of Array.from(anchors.keys())) {
            if (key.startsWith(prefix)) {
                anchors.delete(key);
                changed = true;
            }
        }
        if (activeScopeKey && activeScopeKey.startsWith(prefix)) {
            activeScopeKey = null;
            activeSettled = false;
            stopActiveJumpHold();
        }
        if (pendingRestore?.scopeKey?.startsWith(prefix)) pendingRestore = null;
        if (changed) persistToStorage();
        syncToggleButton();
        return changed;
    }

    function bulkSetTopicsEnabled(scopes = [], enabled = true) {
        const next = Boolean(enabled);
        let changed = 0;
        if (!next) {
            changed = enabledKeys.size;
            enabledKeys.clear();
            anchors.clear();
            stopActiveJumpHold();
            if (pendingRestore) pendingRestore.skipped = true;
            persistToStorage();
            syncToggleButton();
            return changed;
        }
        for (const scope of scopes) {
            const key = typeof scope === 'string' ? scope : scopeKeyFor(scope);
            if (!key || !isValidScopeKey(key)) continue;
            if (!enabledKeys.has(key)) {
                enabledKeys.add(key);
                changed += 1;
            }
        }
        if (activeSettled && activeScopeKey && enabledKeys.has(activeScopeKey)) {
            captureAndSaveKey(activeScopeKey);
        } else {
            persistToStorage();
        }
        syncToggleButton();
        return changed;
    }

    function importLegacyAnchors(snapshot = {}, { enableImported = true } = {}) {
        if (!snapshot || typeof snapshot !== 'object') return 0;
        let count = 0;
        for (const [key, entry] of Object.entries(snapshot)) {
            if (!isValidScopeKey(key)) continue;
            const clean = normalizeAnchor(entry);
            if (!clean) continue;
            if (enableImported) enabledKeys.add(key);
            if (!anchors.has(key)) {
                anchors.set(key, clean);
                count += 1;
            }
        }
        if (count > 0 || enableImported) {
            pruneAnchors();
            persistToStorage();
            syncToggleButton();
        }
        return count;
    }

    function clearAllAnchors() {
        const count = anchors.size;
        anchors.clear();
        persistToStorage();
        return count;
    }

    function flushActiveViewport() {
        if (disposed || !activeSettled || !activeScopeKey) return false;
        if (!enabledKeys.has(activeScopeKey)) return false;
        return captureAndSaveKey(activeScopeKey);
    }

    function mountToggleButton() {
        const fallbackActions = doc?.querySelector?.('.chat-input-actions');
        const sendBtn = doc?.getElementById?.('sendMessageBtn') || fallbackActions?.querySelector?.('.chat-send-button');
        const actionsRow = sendBtn?.closest?.('.chat-input-actions') || fallbackActions;
        if (!actionsRow || !sendBtn) return;

        const existing = doc.getElementById('topicScrollToggleBtn');
        const btn = existing || doc.createElement('button');
        btn.type = 'button';
        btn.id = 'topicScrollToggleBtn';
        btn.className = 'chat-topic-scroll-button';
        btn.innerHTML = BOOKMARK_ICON_SVG;
        if (!existing) {
            actionsRow.insertBefore(btn, sendBtn);
        }
        toggleButton = btn;

        const onClick = () => {
            toggleTopic(null, { notify: true });
        };
        btn.addEventListener('click', onClick);
        cleanups.push(() => {
            btn.removeEventListener('click', onClick);
            if (!existing && btn.parentNode) btn.remove();
            toggleButton = null;
        });
        syncToggleButton();
    }

    function mount() {
        if (mounted || disposed) return;
        mounted = true;
        loadFromStorage();
        mountToggleButton();

        const scroller = getScroller();
        if (messagesRoot) {
            messagesRoot.addEventListener('vcp:history-render-settled', handleHistoryRenderSettled);
            cleanups.push(() => messagesRoot.removeEventListener('vcp:history-render-settled', handleHistoryRenderSettled));
        }

        if (scroller) {
            const onPendingCancelInput = () => cancelPendingRestore();
            const onScroll = () => {
                if (!activeSettled || !activeScopeKey || !enabledKeys.has(activeScopeKey)) return;
                clearScrollIdleTimer();
                scrollIdleTimer = setTimeout(() => {
                    scrollIdleTimer = null;
                    if (!disposed && activeSettled && activeScopeKey && enabledKeys.has(activeScopeKey)) {
                        captureAndSaveKey(activeScopeKey);
                    }
                }, scrollIdleSaveMs);
            };
            scroller.addEventListener('wheel', onPendingCancelInput, { capture: true, passive: true });
            scroller.addEventListener('touchstart', onPendingCancelInput, { capture: true, passive: true });
            scroller.addEventListener('pointerdown', onPendingCancelInput, { capture: true, passive: true });
            scroller.addEventListener('scroll', onScroll, { passive: true });
            cleanups.push(() => {
                scroller.removeEventListener('wheel', onPendingCancelInput, true);
                scroller.removeEventListener('touchstart', onPendingCancelInput, true);
                scroller.removeEventListener('pointerdown', onPendingCancelInput, true);
                scroller.removeEventListener('scroll', onScroll);
            });
        }

        if (win) {
            const onKeyDown = (event) => {
                if (!pendingRestore || isEditableElement(event?.target)) return;
                if (SCROLL_NAV_KEYS.has(event?.key)) cancelPendingRestore();
            };
            const onVisibility = () => {
                if (doc?.visibilityState === 'hidden') flushActiveViewport();
            };
            const onUnload = () => flushActiveViewport();
            win.addEventListener('keydown', onKeyDown, true);
            win.addEventListener('beforeunload', onUnload);
            win.addEventListener('pagehide', onUnload);
            doc?.addEventListener?.('visibilitychange', onVisibility);
            cleanups.push(() => {
                win.removeEventListener('keydown', onKeyDown, true);
                win.removeEventListener('beforeunload', onUnload);
                win.removeEventListener('pagehide', onUnload);
                doc?.removeEventListener?.('visibilitychange', onVisibility);
            });
        }

        const initialKey = scopeKeyFor(getCurrentScope?.());
        if (initialKey) {
            activeScopeKey = initialKey;
            activeSettled = messagesRoot?.dataset?.vcpHistoryPresentation !== 'preparing';
            syncToggleButton();
        }
    }

    function dispose() {
        if (disposed) return;
        flushActiveViewport();
        disposed = true;
        clearScrollIdleTimer();
        stopActiveJumpHold();
        pendingRestore = null;
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            try { fn(); } catch (disposeError) { void disposeError; }
        }
    }

    return {
        mount,
        dispose,
        onBeforeViewportLeave,
        onSelectionIntent,
        onSelectionChange,
        onTopicCreated,
        onUserMessageSent,
        isTopicEnabled,
        setTopicEnabled,
        toggleTopic,
        deleteTopics,
        deleteItem,
        bulkSetTopicsEnabled,
        importLegacyAnchors,
        clearAllAnchors,
        flushActiveViewport,
        getStats: () => ({ enabledCount: enabledKeys.size, anchorCount: anchors.size }),
        getAnchorForScope: (scope) => {
            const key = typeof scope === 'string' ? scope : scopeKeyFor(scope);
            const found = key ? anchors.get(key) : null;
            return found ? { ...found } : null;
        },
    };
}
