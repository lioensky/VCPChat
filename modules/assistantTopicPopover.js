// modules/assistantTopicPopover.js

(function installAssistantTopicPopover(globalObject, factory) {
    const api = factory(globalObject);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (globalObject) {
        globalObject.assistantTopicPopover = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createAssistantTopicPopoverApi(globalObject) {
    'use strict';

    const WHEEL_SWITCH_DEBOUNCE_MS = 120;
    const POPOVER_MARGIN_PX = 8;
    const POPOVER_WIDTH_PX = 256;
    const POPOVER_MAX_HEIGHT_PX = 312;

    let activeState = null;

    function formatRelativeTime(timestamp) {
        const ms = Number(timestamp);
        if (!Number.isFinite(ms) || ms <= 0) return '';
        const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
        if (diffSec < 60) return '刚刚';
        const diffMin = Math.floor(diffSec / 60);
        if (diffMin < 60) return `${diffMin}分钟前`;
        const diffHour = Math.floor(diffMin / 60);
        if (diffHour < 24) return `${diffHour}小时前`;
        const diffDay = Math.floor(diffHour / 24);
        if (diffDay < 7) return `${diffDay}天前`;
        const date = new Date(ms);
        return `${date.getMonth() + 1}/${date.getDate()}`;
    }

    function normalizeTopicList(rawTopics, item) {
        const list = Array.isArray(rawTopics) ? rawTopics.filter(Boolean) : [];
        if (list.length === 0 && Array.isArray(item?.topics) && item.topics.length > 0) {
            return item.topics.filter(Boolean);
        }
        if (list.length === 0 && Array.isArray(item?.config?.topics) && item.config.topics.length > 0) {
            return item.config.topics.filter(Boolean);
        }
        return list;
    }

    function sortTopicsByRecent(topics) {
        return [...topics].sort((a, b) => Number(b._activityTime || 0) - Number(a._activityTime || 0));
    }

    function resolveInitialActiveTopicId(item, currentSelectedItemRef, currentTopicIdRef) {
        const win = globalObject.window || globalObject;
        const selected = typeof currentSelectedItemRef?.get === 'function' ? currentSelectedItemRef.get() : null;
        if (selected?.id === item.id && selected?.type === item.type) {
            const activeId = typeof currentTopicIdRef?.get === 'function'
                ? currentTopicIdRef.get()
                : win.currentTopicIdRef?.get?.();
            if (activeId) return activeId;
        }
        try {
            const remembered = win.localStorage?.getItem?.(`lastActiveTopic_${item.id}_${item.type}`);
            if (remembered) return remembered;
        } catch {
            // ignore storage errors in restricted contexts
        }
        return null;
    }

    function positionPopover(popoverEl, anchorEl, doc) {
        if (!popoverEl || !anchorEl) return;
        const win = doc.defaultView || globalObject.window || globalObject;
        const vw = win.innerWidth || doc.documentElement?.clientWidth || 1280;
        const vh = win.innerHeight || doc.documentElement?.clientHeight || 800;
        const rect = anchorEl.getBoundingClientRect();

        let left = rect.right + POPOVER_MARGIN_PX;
        if (left + POPOVER_WIDTH_PX > vw - POPOVER_MARGIN_PX) {
            left = Math.max(POPOVER_MARGIN_PX, rect.left - POPOVER_WIDTH_PX - POPOVER_MARGIN_PX);
        }
        const maxTop = Math.max(POPOVER_MARGIN_PX, vh - POPOVER_MAX_HEIGHT_PX - POPOVER_MARGIN_PX);
        const top = Math.min(Math.max(POPOVER_MARGIN_PX, rect.top), maxTop);

        popoverEl.style.left = `${Math.round(left)}px`;
        popoverEl.style.top = `${Math.round(top)}px`;
    }

    function close() {
        if (!activeState) return;
        const state = activeState;
        activeState = null;
        if (state.wheelTimer !== null) {
            clearTimeout(state.wheelTimer);
            state.wheelTimer = null;
        }
        if (state.cleanup) {
            state.cleanup();
        }
        if (state.popoverEl) {
            state.popoverEl.remove();
        }
        if (typeof state.onClose === 'function') {
            state.onClose();
        }
    }

    function isOpen() {
        return Boolean(activeState && activeState.popoverEl?.isConnected);
    }

    async function activateTopicForItem(state, topicId) {
        if (!state || !topicId) return;
        const { item, selectItem, selectTopic, currentSelectedItemRef, selectionReadyPromise } = state;
        if (selectionReadyPromise) {
            try { await selectionReadyPromise; } catch { /* ignore initial selection error */ }
        }
        const currentSelected = typeof currentSelectedItemRef?.get === 'function'
            ? currentSelectedItemRef.get()
            : null;
        if (
            currentSelected?.id === item.id
            && currentSelected?.type === item.type
            && typeof selectTopic === 'function'
        ) {
            await selectTopic(topicId);
            return;
        }
        if (typeof selectItem === 'function') {
            await selectItem(item.id, item.type, item.name, item.avatarUrl, item.config || item, {
                preferredTopicId: topicId,
            });
            if (typeof selectTopic === 'function') {
                const afterSelect = typeof currentSelectedItemRef?.get === 'function'
                    ? currentSelectedItemRef.get()
                    : null;
                if (afterSelect?.id === item.id && afterSelect?.type === item.type) {
                    const activeId = typeof state.currentTopicIdRef?.get === 'function'
                        ? state.currentTopicIdRef.get()
                        : null;
                    if (activeId && activeId !== topicId) {
                        await selectTopic(topicId);
                    }
                }
            }
        }
    }

    function renderTopicRows(state) {
        const { listEl, topics, activeTopicId, focusedIndex, doc } = state;
        listEl.replaceChildren();

        if (!topics || topics.length === 0) {
            const empty = doc.createElement('div');
            empty.className = 'vcp-topic-popover-empty';
            empty.textContent = '暂无话题';
            listEl.appendChild(empty);
            return;
        }

        topics.forEach((topic, index) => {
            const row = doc.createElement('button');
            row.type = 'button';
            row.className = 'vcp-topic-popover-item';
            row.setAttribute('role', 'option');
            row.setAttribute('draggable', 'false');
            row.dataset.topicId = topic.id;
            const isActive = topic.id === activeTopicId;
            const isFocused = index === focusedIndex;
            row.classList.toggle('is-active', isActive);
            row.classList.toggle('is-focused', isFocused);
            row.setAttribute('aria-selected', String(isActive));

            const dot = doc.createElement('span');
            dot.className = 'vcp-topic-popover-dot';
            dot.setAttribute('aria-hidden', 'true');

            const title = doc.createElement('span');
            title.className = 'vcp-topic-popover-title';
            title.textContent = topic.name || '未命名话题';

            const time = doc.createElement('span');
            time.className = 'vcp-topic-popover-time';
            time.textContent = formatRelativeTime(topic._activityTime);

            row.append(dot, title, time);
            row.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                await selectAndClose(state, topic.id);
            });
            listEl.appendChild(row);
        });
    }

    async function selectAndClose(state, topicId) {
        if (!state || !topicId) return;
        state.activeTopicId = topicId;
        close();
        await activateTopicForItem(state, topicId);
    }

    function stepTopicSelection(state, delta) {
        if (!state || !state.topics || state.topics.length === 0) return;
        const currentIdx = state.topics.findIndex(t => t.id === state.activeTopicId);
        const baseIdx = currentIdx >= 0 ? currentIdx : 0;
        const nextIdx = (baseIdx + (delta > 0 ? 1 : -1) + state.topics.length) % state.topics.length;
        const nextTopic = state.topics[nextIdx];
        if (!nextTopic) return;

        state.activeTopicId = nextTopic.id;
        state.focusedIndex = nextIdx;
        renderTopicRows(state);

        const activeRow = state.listEl?.children?.[nextIdx];
        if (activeRow && typeof activeRow.scrollIntoView === 'function') {
            activeRow.scrollIntoView({ block: 'nearest' });
        }

        if (state.wheelTimer !== null) {
            clearTimeout(state.wheelTimer);
        }
        state.wheelTimer = setTimeout(() => {
            state.wheelTimer = null;
            if (activeState !== state) return;
            void activateTopicForItem(state, nextTopic.id);
        }, WHEEL_SWITCH_DEBOUNCE_MS);
    }

    async function handleCreateNewTopic(state) {
        if (!state) return;
        const { item, electronAPI, createNewTopicForItem, selectionReadyPromise } = state;
        const win = state.doc.defaultView || globalObject.window || globalObject;
        close();

        if (selectionReadyPromise) {
            try { await selectionReadyPromise; } catch { /* ignore */ }
        }
        if (typeof createNewTopicForItem === 'function') {
            await createNewTopicForItem(item.id, item.type);
            return;
        }
        if (typeof win.chatManager?.createNewTopicForItem === 'function') {
            await win.chatManager.createNewTopicForItem(item.id, item.type);
            return;
        }
        let result = null;
        if (item.type === 'group' && typeof electronAPI?.createNewTopicForGroup === 'function') {
            result = await electronAPI.createNewTopicForGroup(item.id, '新话题');
        } else if (typeof electronAPI?.createNewTopicForAgent === 'function') {
            result = await electronAPI.createNewTopicForAgent(item.id, '新话题');
        }
        const newTopicId = result?.topic?.id || result?.topicId || result?.id;
        if (result?.success && newTopicId) {
            await activateTopicForItem(state, newTopicId);
        }
    }

    async function open(options = {}) {
        const {
            anchorEl,
            item,
            electronAPI,
            selectItem,
            selectTopic = null,
            createNewTopicForItem = null,
            currentSelectedItemRef = null,
            currentTopicIdRef = null,
            selectionReadyPromise = null,
            getWheelZone = () => 'anchor',
            onClose = null,
        } = options;
        if (!anchorEl || !item) return null;

        const wasSameAnchor = activeState?.anchorEl === anchorEl && isOpen();
        close();
        if (wasSameAnchor) return null;

        const doc = anchorEl.ownerDocument || globalObject.document;
        const win = doc.defaultView || globalObject.window || globalObject;

        const popoverEl = doc.createElement('div');
        popoverEl.className = 'vcp-topic-popover vcp-ui-scope';
        popoverEl.setAttribute('role', 'dialog');
        popoverEl.setAttribute('aria-label', `${item.name || ''} 话题列表`);
        popoverEl.setAttribute('draggable', 'false');

        const headerEl = doc.createElement('div');
        headerEl.className = 'vcp-topic-popover-header';
        headerEl.setAttribute('draggable', 'false');

        const avatarEl = doc.createElement('img');
        avatarEl.className = 'vcp-topic-popover-avatar';
        avatarEl.src = item.avatarUrl || (item.type === 'group' ? 'assets/default_group_avatar.png' : 'assets/default_avatar.png');
        avatarEl.alt = '';
        avatarEl.setAttribute('draggable', 'false');

        const nameEl = doc.createElement('span');
        nameEl.className = 'vcp-topic-popover-name';
        nameEl.textContent = item.name || item.id;

        const newBtn = doc.createElement('button');
        newBtn.type = 'button';
        newBtn.className = 'vcp-topic-popover-new-btn';
        newBtn.textContent = '+ 新话题';
        newBtn.setAttribute('draggable', 'false');

        headerEl.append(avatarEl, nameEl, newBtn);

        const listEl = doc.createElement('div');
        listEl.className = 'vcp-topic-popover-list';
        listEl.setAttribute('role', 'listbox');
        listEl.setAttribute('draggable', 'false');

        const loadingEl = doc.createElement('div');
        loadingEl.className = 'vcp-topic-popover-empty';
        loadingEl.textContent = '加载话题中…';
        listEl.appendChild(loadingEl);

        popoverEl.append(headerEl, listEl);
        doc.body.appendChild(popoverEl);
        positionPopover(popoverEl, anchorEl, doc);

        const preventPopoverMiddleDrag = (e) => {
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
            }
        };
        popoverEl.addEventListener('pointerdown', preventPopoverMiddleDrag);
        popoverEl.addEventListener('mousedown', preventPopoverMiddleDrag);
        popoverEl.addEventListener('dragstart', (e) => e.preventDefault());

        const state = {
            anchorEl,
            item,
            electronAPI,
            selectItem,
            selectTopic,
            createNewTopicForItem,
            currentSelectedItemRef,
            currentTopicIdRef,
            selectionReadyPromise,
            getWheelZone,
            onClose,
            doc,
            popoverEl,
            headerEl,
            listEl,
            topics: [],
            activeTopicId: resolveInitialActiveTopicId(item, currentSelectedItemRef, currentTopicIdRef),
            focusedIndex: 0,
            wheelTimer: null,
            cleanup: null,
        };
        activeState = state;

        newBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            void handleCreateNewTopic(state);
        });

        const onDocumentPointerDown = (e) => {
            if (activeState !== state) return;
            if (popoverEl.contains(e.target)) return;
            if (e.button === 1 && anchorEl.contains(e.target)) return;
            close();
        };

        const onDocumentKeyDown = (e) => {
            if (activeState !== state) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
                return;
            }
            if (!state.topics || state.topics.length === 0) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                e.stopPropagation();
                state.focusedIndex = (state.focusedIndex + 1) % state.topics.length;
                renderTopicRows(state);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                e.stopPropagation();
                state.focusedIndex = (state.focusedIndex - 1 + state.topics.length) % state.topics.length;
                renderTopicRows(state);
            } else if (e.key === 'Enter') {
                const chosen = state.topics[state.focusedIndex]
                    || state.topics.find(t => t.id === state.activeTopicId)
                    || state.topics[0];
                if (chosen) {
                    e.preventDefault();
                    e.stopPropagation();
                    void selectAndClose(state, chosen.id);
                }
            }
        };

        const createZoneWheelHandler = (targetZone) => (e) => {
            if (activeState !== state) return;
            const zone = typeof getWheelZone === 'function' ? getWheelZone() : 'anchor';
            if ((targetZone && zone === targetZone) || (zone === 'alt' && e.altKey)) {
                e.preventDefault();
                e.stopPropagation();
                stepTopicSelection(state, e.deltaY >= 0 ? 1 : -1);
            }
        };
        const onWheelAnchor = createZoneWheelHandler('anchor');
        const onWheelHeader = createZoneWheelHandler('header');
        const onWheelList = createZoneWheelHandler(null);

        const onWindowBlur = () => close();

        doc.addEventListener('pointerdown', onDocumentPointerDown, true);
        doc.addEventListener('keydown', onDocumentKeyDown, true);
        anchorEl.addEventListener('wheel', onWheelAnchor, { passive: false });
        headerEl.addEventListener('wheel', onWheelHeader, { passive: false });
        listEl.addEventListener('wheel', onWheelList, { passive: false });
        win.addEventListener('blur', onWindowBlur);

        state.cleanup = () => {
            doc.removeEventListener('pointerdown', onDocumentPointerDown, true);
            doc.removeEventListener('keydown', onDocumentKeyDown, true);
            anchorEl.removeEventListener('wheel', onWheelAnchor, { passive: false });
            headerEl.removeEventListener('wheel', onWheelHeader, { passive: false });
            listEl.removeEventListener('wheel', onWheelList, { passive: false });
            win.removeEventListener('blur', onWindowBlur);
        };

        try {
            const rawTopics = item.type === 'group'
                ? await electronAPI?.getGroupTopics?.(item.id)
                : await electronAPI?.getAgentTopics?.(item.id);
            if (activeState !== state) return null;

            const normalized = normalizeTopicList(rawTopics, item);
            let activityTimesMap = null;
            if (normalized.length > 0 && typeof electronAPI?.getTopicActivityTimes === 'function') {
                try {
                    const times = await electronAPI.getTopicActivityTimes(item.id, normalized.map(t => t.id));
                    if (activeState !== state) return null;
                    if (times instanceof Map) {
                        activityTimesMap = times;
                    } else if (Array.isArray(times)) {
                        activityTimesMap = new Map(times);
                    }
                } catch {
                    // fallback to topic timestamps
                }
            }

            const decorated = normalized.map(topic => ({
                ...topic,
                _activityTime: activityTimesMap?.get?.(topic.id) || topic.lastActiveAt || topic.updatedAt || topic.createdAt || 0,
            }));
            state.topics = sortTopicsByRecent(decorated);
            const liveActive = resolveInitialActiveTopicId(item, currentSelectedItemRef, currentTopicIdRef);
            if (liveActive) {
                state.activeTopicId = liveActive;
            } else if (!state.activeTopicId && state.topics.length > 0) {
                state.activeTopicId = state.topics[0].id;
            }
            const activeIdx = state.topics.findIndex(t => t.id === state.activeTopicId);
            state.focusedIndex = activeIdx >= 0 ? activeIdx : 0;
            renderTopicRows(state);
            positionPopover(popoverEl, anchorEl, doc);
        } catch {
            if (activeState !== state) return null;
            listEl.replaceChildren();
            const errEl = doc.createElement('div');
            errEl.className = 'vcp-topic-popover-empty';
            errEl.textContent = '话题加载失败';
            listEl.appendChild(errEl);
        }

        return state;
    }

    return {
        open,
        close,
        isOpen,
        formatRelativeTime,
    };
});