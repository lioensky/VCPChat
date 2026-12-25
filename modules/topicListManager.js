// modules/topicListManager.js

window.topicListManager = (() => {
    // 没设头像的 Agent 按 ID 取固定配色。
    const defaultAvatarFor = item => window.vcpDefaultAvatar?.forItem(item)
        || (item.type === 'group' ? 'assets/default_group_avatar.png' : 'assets/default_avatar.png');
    // --- Private Variables ---
    let topicListContainer;
    let electronAPI;
    let chatRepository;
    let currentSelectedItemRef;
    let currentTopicIdRef;
    let topicSelectionReadiness;
    let uiHelper;
    let mainRendererFunctions;
    let listenerOwner;
    let uiManager;
    let itemListManager;
    let renderListenerDisposers = [];
    let wasSelectionListenerActive = false; // To store the state of the selection listener before dragging
    let topicListRenderGeneration = 0;
    let topicListScrollCleanup = null;
    let topicCountObserver = null;
    let isManageMode = false;
    let selectedTopicIds = new Set();
    let displayedTopics = [];
    const categoryFilter = new Set();
    const unreadFilter = Symbol('unread');
    const correspondenceFilter = Symbol('correspondence');
    const untitledFilter = Symbol('untitled');
    const pinnedFilter = Symbol('pinned');
    const pendingFilter = Symbol('pending');
    let pendingTopics = new Set();
    let categoryPanelKey = null;
    let availableTopics = [];
    let currentItemConfig = null;
    let managedItemKey = '';
    let chatRepositorySubscription = null;
    let topicSortMode = 'manual';
    let preferredSortMode = 'created';
    let pinnedPositions = new Map();
    const deletingTopics = new Set(); // 确认删除后先从列表收起，键是 类型:项目:话题
    const deletingKey = (itemType, itemId, topicId) => `${itemType}:${itemId}:${topicId}`;
    const withoutDeleting = (topics, item) => (deletingTopics.size
        ? topics.filter(topic => !deletingTopics.has(deletingKey(item.type, item.id, topic.id))) : topics);
    // 用已有的列表数据收起正在删除的行，不重读配置
    function hideDeletingTopics(itemType, itemId) {
        const item = currentSelectedItemRef.get();
        if (item?.id !== itemId || item?.type !== itemType || managedItemKey !== `${itemType}:${itemId}` || snapshotDirty) return;
        displayedTopics = withoutDeleting(displayedTopics, item);
        cleanupProgressiveTopicRendering();
        renderTopicListProgressively(document.getElementById('topicList'), displayedTopics, item, currentTopicIdRef.get(), currentItemConfig, snapshotSearch);
    }
    let draggingTopic = false;
    let activityDuringDrag = false;
    let stopTopicActivity = null;
    let stopAgentTopicsChanged = null;
    let stopLibraryOwnerChanged = null;
    let classificationActivity = null;
    let classificationEpoch = 0;
    const isClassifying = item => !!classificationActivity && item?.type === classificationActivity.itemType && item?.id === classificationActivity.itemId;
    let stopTopicMarkerSettings = null;
    let activityTimes = new Map();
    let topicMarkerSettings = createDefaultTopicMarkerSettings();
    let topicMarkerSettingsLoaded = false;
    let topicMarkerSettingsPromise = null;
    let topicMarkerTooltip = null;
    let topicMarkerTooltipTimer = null;
    let topicMarkerTooltipTarget = null;

    function createDefaultTopicMarkerSettings() {
        if (window.topicMarkerModal?.DEFAULT_SETTINGS) {
            return {
                presets: window.topicMarkerModal.DEFAULT_SETTINGS.presets.map(preset => ({ ...preset })),
                showHoverTooltip: true,
                confirmColoredDelete: true,
            };
        }
        return {
            presets: [
                { id: 'knowledge', color: '#8b5cf6', label: '知识路标' },
                { id: 'project', color: '#3b82f6', label: '工程项目' },
                { id: 'archived', color: '#10b981', label: '定案归档' },
                { id: 'pending', color: '#f59e0b', label: '待续未完' },
                { id: 'pinned', color: '#ef4444', label: '重点置顶' },
            ],
            showHoverTooltip: true,
            confirmColoredDelete: true,
        };
    }

    function displayedMarker(topic, config, itemType) {
        const original = itemType === 'agent' ? normalizeMarkerLocal(topic?.marker) : null;
        const category = config?.topicCategories?.find?.(row => row?.id === topic?.categoryId);
        return category ? { ...original, color: category.color, label: category.name }
            : original?.note || original?.deleteProtected ? { ...original, color: null, label: '' } : null;
    }

    function syncCategoryFilter(config) {
        const rows = Array.isArray(config?.topicCategories) ? config.topicCategories.filter(row => typeof row?.id === 'string') : [];
        const states = [{ id: pinnedFilter, name: '置顶话题' }, { id: pendingFilter, name: '待续话题' },
            { id: unreadFilter, name: '未读话题' }, { id: correspondenceFilter, name: '通讯话题' }, { id: untitledFilter, name: '无标题' }];
        const choices = config ? [...states, { id: null, name: '未分类' }, ...rows] : [];
        const valid = new Set(choices.map(row => row.id));
        for (const id of categoryFilter) if (!valid.has(id)) categoryFilter.delete(id);
        const grid = document.querySelector('#topicCategoryPopover .topic-category-grid');
        const trigger = document.getElementById('nextUiManageTopicsBtn');
        if (!grid || !trigger) return;
        const key = JSON.stringify([managedItemKey, choices]);
        if (categoryPanelKey !== key) {
            categoryPanelKey = key;
            const labels = choices.map(({ id, name, color }) => {
                const label = document.createElement('label');
                const check = document.createElement('input');
                check.type = 'checkbox';
                const swatch = document.createElement('span');
                swatch.className = 'topic-category-swatch';
                swatch.setAttribute('aria-hidden', 'true');
                if (/^#[a-f0-9]{6}$/i.test(color)) swatch.style.backgroundColor = color;
                const text = document.createElement('span');
                text.textContent = label.title = name;
                check.addEventListener('change', () => {
                    if (check.checked) categoryFilter.add(id);
                    else categoryFilter.delete(id);
                    syncCategoryFilter(config);
                    void loadTopicList();
                });
                label.append(check);
                if (typeof id !== 'symbol') label.append(swatch);
                label.append(text);
                return label;
            });
            const group = (name, entries) => {
                const field = document.createElement('fieldset');
                const legend = document.createElement('legend');
                legend.textContent = name;
                field.append(legend, ...entries);
                return field;
            };
            grid.replaceChildren(...(config ? [group('状态', labels.slice(0, states.length)), group('分类', labels.slice(states.length))] : []));
        }
        [...grid.querySelectorAll('input')].forEach((check, index) => { check.checked = categoryFilter.has(choices[index].id); });
        trigger.classList.toggle('has-category-filter', categoryFilter.size > 0);
        trigger.setAttribute('aria-label', categoryFilter.size ? `分类筛选（${categoryFilter.size} 项）；右键管理话题` : '分类筛选；右键管理话题');
    }

    function normalizeMarkerLocal(raw) {
        if (window.topicMarkerModal?.normalizeMarker) {
            return window.topicMarkerModal.normalizeMarker(raw);
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const color = typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color.trim())
            ? raw.color.trim().toLowerCase()
            : null;
        const label = typeof raw.label === 'string' ? raw.label.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
        const note = typeof raw.note === 'string' ? raw.note.replace(/\r\n?/g, '\n').trim().slice(0, 1000) : '';
        const deleteProtected = raw.deleteProtected === true;
        if (!color && !label && !note && !deleteProtected) return null;
        return { color, label, note, deleteProtected, updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now() };
    }

    function normalizeMarkerSettingsLocal(raw) {
        if (window.topicMarkerModal?.normalizeMarkerSettings) {
            return window.topicMarkerModal.normalizeMarkerSettings(raw);
        }
        const fallback = createDefaultTopicMarkerSettings();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
        return {
            presets: Array.isArray(raw.presets) ? raw.presets : fallback.presets,
            showHoverTooltip: raw.showHoverTooltip !== false,
            confirmColoredDelete: raw.confirmColoredDelete !== false,
        };
    }

    function buildTopicsSignature(topics) {
        if (!Array.isArray(topics)) return '[]';
        return JSON.stringify(topics.map(topic => {
            const marker = normalizeMarkerLocal(topic?.marker);
            return {
                id: topic?.id ?? null,
                name: topic?.name ?? '',
                unread: topic?.unread === true,
                unreadSource: topic?.unreadSource || null,
                marker: marker
                    ? {
                        color: marker.color,
                        label: marker.label,
                        note: marker.note,
                        deleteProtected: marker.deleteProtected,
                    }
                    : null,
                createdAt: topic?.createdAt ?? null,
            };
        }));
    }

    function isInlineTitleEditing() {
        return Boolean(document.querySelector('#topicList .topic-title-edit-input'));
    }

    async function ensureTopicMarkerSettingsLoaded() {
        if (topicMarkerSettingsLoaded) return topicMarkerSettings;
        if (topicMarkerSettingsPromise) return topicMarkerSettingsPromise;
        if (typeof electronAPI?.getTopicMarkerSettings !== 'function') {
            topicMarkerSettingsLoaded = true;
            return topicMarkerSettings;
        }
        topicMarkerSettingsPromise = Promise.resolve()
            .then(() => electronAPI.getTopicMarkerSettings())
            .then(result => {
                if (result?.success && result.settings) {
                    topicMarkerSettings = normalizeMarkerSettingsLocal(result.settings);
                }
                topicMarkerSettingsLoaded = true;
                return topicMarkerSettings;
            })
            .catch(error => {
                console.warn('[TopicListManager] Failed to load topic marker settings:', error);
                return topicMarkerSettings;
            })
            .finally(() => {
                topicMarkerSettingsPromise = null;
            });
        return topicMarkerSettingsPromise;
    }

    function hideTopicMarkerTooltip() {
        if (topicMarkerTooltipTimer) {
            clearTimeout(topicMarkerTooltipTimer);
            topicMarkerTooltipTimer = null;
        }
        topicMarkerTooltipTarget = null;
        if (topicMarkerTooltip) {
            topicMarkerTooltip.classList.remove('is-visible');
            topicMarkerTooltip.remove();
            topicMarkerTooltip = null;
        }
    }

    function positionTopicMarkerTooltip(tooltipEl, anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        const margin = 10;
        const viewportW = window.innerWidth || 1280;
        const viewportH = window.innerHeight || 800;

        tooltipEl.style.left = `${Math.round(rect.right + margin)}px`;
        tooltipEl.style.top = `${Math.round(rect.top)}px`;

        const tipRect = tooltipEl.getBoundingClientRect();
        let left = rect.right + margin;
        if (left + tipRect.width > viewportW - 12) {
            left = Math.max(12, rect.left - tipRect.width - margin);
        }
        let top = Math.max(12, rect.top);
        if (top + tipRect.height > viewportH - 12) {
            top = Math.max(12, viewportH - tipRect.height - 12);
        }
        tooltipEl.style.left = `${Math.round(left)}px`;
        tooltipEl.style.top = `${Math.round(top)}px`;
    }

    function showTopicMarkerTooltip(anchorEl, topic) {
        if (!anchorEl?.isConnected || isManageMode || draggingTopic) return;
        if (topicMarkerSettings.showHoverTooltip === false) return;
        if (document.getElementById('topicContextMenu')) return;
        const marker = displayedMarker(topic, currentItemConfig, anchorEl.dataset.itemType);
        if (!marker) return;

        hideTopicMarkerTooltip();
        topicMarkerTooltipTarget = anchorEl;

        const tooltip = document.createElement('div');
        tooltip.id = 'topicMarkerHoverTooltip';
        tooltip.className = 'topic-marker-tooltip vcp-ui-scope';
        tooltip.setAttribute('role', 'tooltip');

        const header = document.createElement('div');
        header.className = 'topic-marker-tooltip-header';
        if (marker.color) {
            const dot = document.createElement('span');
            dot.className = 'topic-marker-tooltip-dot';
            dot.style.setProperty('--topic-marker-color', marker.color);
            header.appendChild(dot);
        }
        const label = document.createElement('span');
        label.className = 'topic-marker-tooltip-label';
        label.textContent = marker.label || (marker.color ? '已标记颜色' : '话题备注');
        header.appendChild(label);

        if (marker.deleteProtected) {
            const lockBadge = document.createElement('span');
            lockBadge.className = 'topic-marker-tooltip-lock';
            const lockIcon = window.VCPIcons?.create
                ? window.VCPIcons.create('lock', { size: 11 })
                : (() => {
                    const icon = document.createElement('span');
                    icon.className = 'vcp-ui-icon';
                    icon.setAttribute('aria-hidden', 'true');
                    icon.textContent = 'lock';
                    return icon;
                })();
            lockBadge.append(lockIcon, document.createTextNode('防误删保护'));
            header.appendChild(lockBadge);
        }
        tooltip.appendChild(header);

        if (marker.note) {
            const note = document.createElement('div');
            note.className = 'topic-marker-tooltip-note';
            note.textContent = marker.note;
            tooltip.appendChild(note);
        }

        const hint = document.createElement('div');
        hint.className = 'topic-marker-tooltip-hint';
        hint.textContent = '右键可编辑标记或调整全局预设';
        tooltip.appendChild(hint);

        document.body.appendChild(tooltip);
        topicMarkerTooltip = tooltip;
        positionTopicMarkerTooltip(tooltip, anchorEl);
        requestAnimationFrame(() => {
            if (topicMarkerTooltip === tooltip && tooltip.isConnected) {
                tooltip.classList.add('is-visible');
            }
        });
    }

    function scheduleTopicMarkerTooltip(anchorEl, topic, delayMs = 160) {
        if (topicMarkerSettings.showHoverTooltip === false || isManageMode || draggingTopic) return;
        const marker = displayedMarker(topic, currentItemConfig, anchorEl.dataset.itemType);
        if (!marker) return;
        if (topicMarkerTooltipTimer) {
            clearTimeout(topicMarkerTooltipTimer);
            topicMarkerTooltipTimer = null;
        }
        topicMarkerTooltipTarget = anchorEl;
        topicMarkerTooltipTimer = setTimeout(() => {
            topicMarkerTooltipTimer = null;
            if (topicMarkerTooltipTarget === anchorEl && anchorEl.isConnected) {
                showTopicMarkerTooltip(anchorEl, topic);
            }
        }, delayMs);
    }

    const TOPIC_OVERSCAN = 8;
    const TOPIC_COUNT_CONCURRENCY = 4;
    const TOPIC_SUMMARY_CACHE_LIMIT = 256;
    const TOPIC_SUMMARY_TTL_MS = 30000;
    let surfaceObserver = null;
    let surfaceActive = true;
    let snapshotDirty = true;
    let snapshotSearch = '';
    let topicSortFade = null;
    let savedScrollTop = 0;
    let scrollScope = '';
    let virtualView = null;
    let renderFrame = null;
    let countQueue = [];
    let activeCountReads = 0;
    const topicSummaryCache = new Map();
    // Each search reload re-reads the item config and runs a content search
    // over IPC. Typing waits for a short pause first (the 150-300ms range
    // usual for IO-backed refreshes); Enter still searches at once.
    const TOPIC_SEARCH_DEBOUNCE_MS = 200;
    let topicSearchTimer = null;

    const addListener = (target, type, handler, options) => {
        if (listenerOwner) return listenerOwner.add(target, type, handler, options);
        target?.addEventListener?.(type, handler, options);
        return true;
    };

    function addRenderListener(target, type, handler, options) {
        target?.addEventListener?.(type, handler, options);
        renderListenerDisposers.push(() => target?.removeEventListener?.(type, handler, options));
    }

    function cancelPendingTopicSearch() {
        if (topicSearchTimer) clearTimeout(topicSearchTimer);
        topicSearchTimer = null;
    }

    // Names and IPC error strings are user or disk data, so status rows are
    // built with textContent, never by interpolating into innerHTML.
    function renderTopicListStatus(topicListUl, message, { loading = false } = {}) {
        const li = document.createElement('li');
        if (loading) {
            const spinner = document.createElement('div');
            spinner.className = 'loading-spinner-small';
            li.append(spinner, document.createTextNode(message));
        } else {
            const p = document.createElement('p');
            p.textContent = message;
            li.appendChild(p);
        }
        topicListUl.replaceChildren(li);
    }

    function disposeRenderListeners() {
        renderListenerDisposers.splice(0).reverse().forEach(dispose => dispose());
    }

    /**
     * Initializes the TopicListManager module.
     * @param {object} config - The configuration object.
     */
    function init(config) {
        if (!config.elements || !config.elements.topicListContainer) {
            console.error('[TopicListManager] Missing required DOM element: topicListContainer.');
            return;
        }
        if (!config.electronAPI || !config.refs || !config.uiHelper || !config.mainRendererFunctions || !config.topicSelectionReadiness) {
            console.error('[TopicListManager] Missing required configuration parameters.');
            return;
        }

        topicListContainer = config.elements.topicListContainer;
        electronAPI = config.electronAPI;
        chatRepository = config.chatRepository || null;
        if (!chatRepository) throw new Error('TopicListManager requires ChatRepository');
        currentSelectedItemRef = config.refs.currentSelectedItemRef;
        currentTopicIdRef = config.refs.currentTopicIdRef;
        topicSelectionReadiness = config.topicSelectionReadiness;
        uiHelper = config.uiHelper;
        mainRendererFunctions = config.mainRendererFunctions;
        listenerOwner = config.listenerOwner || null;
        uiManager = config.uiManager || null;
        itemListManager = config.itemListManager || null;

        surfaceActive = isTopicSurfaceVisible();
        surfaceObserver = new MutationObserver(() => syncSurfaceVisibility());
        surfaceObserver.observe(topicListContainer, { attributes: true, attributeFilter: ['class'] });
        const sidebar = topicListContainer.closest('.sidebar');
        if (sidebar) surfaceObserver.observe(sidebar, { attributes: true, attributeFilter: ['class'] });

        // 设置鼠标快捷键
        setupMouseShortcuts();
        setupNextUiTopicTools();
        
        const sortControl = document.getElementById('topicSortMode');
        if (sortControl) {
            const stored = readSortPreference('vcp.topicSortMode');
            preferredSortMode = ['activity', 'manual'].includes(stored) ? stored : 'created';
            topicSortMode = preferredSortMode;
            syncSortBell();
            addListener(sortControl, 'click', () => {
                const next = nextBellMode();
                preferredSortMode = next;
                topicSortMode = next;
                writeSortPreference('vcp.topicSortMode', next);
                writeSortPreference('vcp.topicManual.' + managedItemKey, null);
                syncSortBell();
                void loadTopicList({ sortChanged: true });
            });
        }
        stopTopicActivity?.();
        stopTopicActivity = electronAPI.onTopicActivityChanged?.(onTopicActivityChanged);
        stopAgentTopicsChanged?.();
        stopAgentTopicsChanged = electronAPI.onAgentTopicsChanged?.(onAgentTopicsChanged);
        stopLibraryOwnerChanged?.();
        stopLibraryOwnerChanged = electronAPI.onTopicLibraryOwnerChanged?.(payload => {
            if (payload?.kind === 'classification-activity') {
                classificationEpoch++;
                const wasCurrent = isClassifying(currentSelectedItemRef.get());
                if (payload.active) classificationActivity = payload;
                else if (classificationActivity?.id === payload.id) classificationActivity = null;
                if (wasCurrent !== isClassifying(currentSelectedItemRef.get())) void loadTopicList();
                return;
            }
            if (payload?.kind === 'purge' && payload.topicIds?.length) mainRendererFunctions.onTopicsDeleted?.(payload);
            if (payload?.itemType === 'agent' && ['archive', 'restore', 'purge'].includes(payload?.kind)) {
                itemListManager?.refreshUnreadCounts?.();
            }
            const item = currentSelectedItemRef.get();
            if (item?.type !== payload?.itemType || item?.id !== payload?.itemId) return;
            snapshotDirty = true;
            if (payload.kind === 'archive' && payload.topicIds?.includes(currentTopicIdRef.get())) {
                const previousId = currentTopicIdRef.get();
                const read = item.type === 'agent' ? electronAPI.getAgentConfig(item.id) : electronAPI.getAgentGroupConfig(item.id);
                void Promise.resolve(read).then(async config => {
                    const current = currentSelectedItemRef.get();
                    if (current?.id !== item.id || current.type !== item.type || currentTopicIdRef.get() !== previousId) return;
                    if (!Array.isArray(config?.topics)) return;
                    const remaining = config.topics.filter(row => typeof row?.id === 'string' && !row.id.startsWith('sidechat_'));
                    if (remaining.some(row => row.id === previousId)) return;
                    mainRendererFunctions.updateCurrentItemConfig(config);
                    await mainRendererFunctions.handleTopicDeletion(remaining, { id: item.id, type: item.type,
                        topicId: previousId, fallbackTopicId: sortTopics(remaining)[0]?.id, archived: true });
                }).catch(error => console.error('[TopicListManager] Failed to switch archived topic:', error));
            }
            if (draggingTopic) activityDuringDrag = true;
            else if (!isInlineTitleEditing()) void loadTopicList({ sortChanged: payload.kind === 'order' });
        });
        const activityEpoch = ++classificationEpoch;
        const readActivity = electronAPI.getTopicLibraryClassificationActivity?.();
        readActivity?.then(activity => {
            if (activityEpoch !== classificationEpoch) return;
            const wasCurrent = isClassifying(currentSelectedItemRef.get());
            classificationActivity = activity;
            if (wasCurrent !== isClassifying(currentSelectedItemRef.get())) void loadTopicList();
        }).catch(error => console.warn('[TopicListManager] Failed to read classification activity:', error));
        stopTopicMarkerSettings?.();
        stopTopicMarkerSettings = electronAPI.onTopicMarkerSettingsUpdated?.((nextSettings) => {
            topicMarkerSettings = normalizeMarkerSettingsLocal(nextSettings);
            topicMarkerSettingsLoaded = true;
        });
        void ensureTopicMarkerSettingsLoaded();

        chatRepositorySubscription?.();
        chatRepositorySubscription = null;
        if (typeof chatRepository?.onDidSaveHistory === 'function') {
            chatRepositorySubscription = chatRepository.onDidSaveHistory(({ itemId, itemType, topicId, count }) => {
                const currentItem = currentSelectedItemRef?.get?.();
                if (currentItem && String(currentItem.id) === String(itemId) && currentItem.type === itemType) {
                    updateTopicMessageCount(topicId, count, {
                        itemId,
                        itemType,
                        isCurrent: String(topicId) === String(currentTopicIdRef?.get?.())
                    });
                }
            });
        }

        console.log('[TopicListManager] Initialized successfully.');
    }

    function getHistory(itemId, itemType, topicId) {
        return chatRepository.getHistory(itemId, itemType, topicId);
    }

    const topicSummaryEpochs = new Map();
    const clearingLegacyUnreadKeys = new Set();

    const topicUnreadAuthority = globalThis.topicUnread || (() => {
        const sources = new Set(['manual', 'plugin', 'deskpet', 'sync', 'auto']);
        const isCheckpoint = m => Boolean(
            m && m.role === 'user'
            && m.contextCompaction?.kind === 'vchat-context-checkpoint'
            && m.contextCompaction?.version === 1
            && typeof m.contextCompaction.checkpoint === 'string'
        );
        const isRealUser = m => Boolean(m && m.role === 'user' && m.isThinking !== true && !isCheckpoint(m));
        const hasUser = history => Array.isArray(history) && history.some(isRealUser);
        const countAuto = history => {
            if (!Array.isArray(history) || history.length === 0) return 0;
            let count = 0;
            for (const m of history) {
                if (!m || m.role === 'system' || m.isThinking === true || isCheckpoint(m)) continue;
                if (m.role === 'user') return 0;
                if (m.role === 'assistant') count += 1;
            }
            return count;
        };
        const isStaleLegacy = (topic, history) => topic?.unread === true && !sources.has(topic.unreadSource) && hasUser(history);
        const hasValidMarker = (topic, history) => topic?.unread === true && !isStaleLegacy(topic, history);
        const calcCount = (topic, history) => {
            if (topic?.unread !== true) return 0;
            if (topic.unreadSource === 'manual') return -1;
            const auto = countAuto(history);
            if (auto > 0) return auto;
            return hasValidMarker(topic, history) ? -1 : 0;
        };
        return {
            isContextCheckpoint: isCheckpoint,
            isRealUserMessage: isRealUser,
            hasUserParticipation: hasUser,
            countAutoUnreadMessages: countAuto,
            isStaleLegacyUnreadMarker: isStaleLegacy,
            hasValidPersistentUnreadMarker: hasValidMarker,
            calculateTopicUnreadCount: calcCount,
        };
    })();

    function bumpTopicSummaryEpoch(key) {
        const next = (topicSummaryEpochs.get(key) || 0) + 1;
        topicSummaryEpochs.set(key, next);
        if (topicSummaryEpochs.size > TOPIC_SUMMARY_CACHE_LIMIT * 2) {
            topicSummaryEpochs.delete(topicSummaryEpochs.keys().next().value);
        }
        return next;
    }

    function isStaleLegacyUnreadMarker(topic, history) {
        return topicUnreadAuthority.isStaleLegacyUnreadMarker(topic, history);
    }

    async function clearStalePersistentUnreadMarker(topic, itemId, history, itemType = 'agent') {
        if (itemType !== 'agent' || !itemId || !topic?.id || !isStaleLegacyUnreadMarker(topic, history)) {
            return;
        }
        const flightKey = `${itemId}:${topic.id}`;
        if (clearingLegacyUnreadKeys.has(flightKey)) return;
        clearingLegacyUnreadKeys.add(flightKey);

        const prevUnread = topic.unread;
        const prevSource = topic.unreadSource;
        topic.unread = false;
        delete topic.unreadSource;

        try {
            const result = await electronAPI.setTopicUnread(itemId, topic.id, false);
            if (!result?.success) {
                topic.unread = prevUnread;
                if (prevSource !== undefined) topic.unreadSource = prevSource;
                console.warn(`[TopicListManager] 清理话题 ${topic.id} 的残留未读标记失败:`, result?.error);
            }
        } catch (error) {
            topic.unread = prevUnread;
            if (prevSource !== undefined) topic.unreadSource = prevSource;
            console.warn(`[TopicListManager] 清理话题 ${topic.id} 的残留未读标记失败:`, error);
        } finally {
            clearingLegacyUnreadKeys.delete(flightKey);
        }
    }

    function getTopicMeta(itemId, itemType, topicId) {
        if (!itemId || !itemType || !topicId) return null;
        if (managedItemKey === `${itemType}:${itemId}`) {
            const found = availableTopics.find(topic => String(topic?.id) === String(topicId));
            if (found) return found;
        }
        if (Array.isArray(currentItemConfig?.topics) && managedItemKey === `${itemType}:${itemId}`) {
            return currentItemConfig.topics.find(topic => String(topic?.id) === String(topicId)) || null;
        }
        return null;
    }

    function markTopicReadInMemory(itemId, itemType, topicId) {
        if (topicId) markTopicsReadInMemory(itemId, itemType, [topicId]);
    }

    function markTopicsReadInMemory(itemId, itemType, topicIds) {
        if (!itemId || itemType !== 'agent' || !topicIds.length) return;
        const ids = new Set(topicIds.map(String));
        for (const id of ids) {
            const key = JSON.stringify([itemType, itemId, id]);
            bumpTopicSummaryEpoch(key);
            const cached = topicSummaryCache.get(key);
            if (cached && cached.unreadCount !== 0) {
                topicSummaryCache.set(key, { ...cached, unreadCount: 0, at: Date.now() });
            }
        }
        if (managedItemKey !== `${itemType}:${itemId}`) return;
        const clear = topic => {
            if (!topic) return;
            topic.unread = false;
            delete topic.unreadSource;
        };
        for (const list of [availableTopics, currentItemConfig?.topics]) {
            if (!Array.isArray(list)) continue;
            for (const topic of list) {
                if (!ids.has(String(topic?.id))) continue;
                clear(topic);
                if (ids.size === 1) break;
            }
        }
        const rows = ids.size === 1 ? [findTopicListItem(topicIds[0])]
            : topicListContainer?.querySelectorAll('.topic-item') ?? [];
        for (const li of rows) {
            if (!li || !ids.has(li.dataset.topicId)) continue;
            clear(li.__topicData);
            li.querySelector('.message-count')?.classList.remove('has-unread', 'unread-marker-only');
            removeTopicUnreadIndicator(li);
        }
        if (categoryFilter.has(unreadFilter) && !draggingTopic && !isInlineTitleEditing()) {
            if (isTopicSurfaceVisible()) void loadTopicList();
            else snapshotDirty = true;
        }
    }

    function normalizeTopicTitle(topicTitle) {
        if (typeof topicTitle !== 'string') return topicTitle;

        const trimmedTitle = topicTitle.trim();
        if (!trimmedTitle) return trimmedTitle;
        if (trimmedTitle.includes('新话题')) return trimmedTitle;

        const timeMatch = trimmedTitle.match(/(\d{1,2}:\d{2}:\d{2})/);
        if (trimmedTitle.includes('新话') && timeMatch) {
            return `新话题 ${timeMatch[1]}`;
        }

        return trimmedTitle;
    }

    /**
     * 解析话题搜索约定词。
     * 仅当完整输入为“未读话题”或“unread topic”时启用未读置顶。
     * @param {string} rawValue - 搜索框原始值
     * @returns {{ rawTerm: string, queryTerm: string, prioritizeUnread: boolean }}
     */
    function parseTopicSearchQuery(rawValue) {
        const rawTerm = String(rawValue || '').trim().toLowerCase();
        const prioritizeUnread = rawTerm === '未读话题' || rawTerm === 'unread topic';

        return {
            rawTerm,
            queryTerm: prioritizeUnread ? '' : rawTerm,
            prioritizeUnread
        };
    }

    /**
     * 读取各话题分面（未读 / 通讯），对无需读取历史的已读或手动未读话题执行零 IO 短路。
     * 未读组与已读组内部均保留用户自定义顺序。
     */
    async function projectSidebarFacets(topics, currentSelectedItem, options = {}) {
        const {
            wantUnread = false,
            maintainUnread = false,
            wantCorrespondence = false,
        } = typeof options === 'boolean'
            ? { wantUnread: options, maintainUnread: Boolean(arguments[3]), wantCorrespondence: true }
            : options;
        const generation = topicListRenderGeneration;
        const results = new Array(topics.length);
        let cursor = 0;
        const worker = async () => {
            while (cursor < topics.length && generation === topicListRenderGeneration && isTopicSurfaceVisible()) {
                const index = cursor++;
                const topic = topics[index];
                if (!wantCorrespondence && topic?.unread !== true) {
                    results[index] = { topic, isUnread: false, calculatedUnreadCount: 0, correspondence: false };
                    continue;
                }
                if (!wantCorrespondence && topic?.unread === true && topic.unreadSource === 'manual') {
                    results[index] = { topic, isUnread: Boolean(wantUnread), calculatedUnreadCount: wantUnread ? -1 : 0, correspondence: false };
                    continue;
                }
                let history = [];
                try {
                    history = await getHistory(currentSelectedItem.id, currentSelectedItem.type, topic.id);
                } catch (error) {
                    console.warn(`[TopicListManager] 读取话题 ${topic.id} 的未读状态失败:`, error);
                }
                if (generation !== topicListRenderGeneration || !isTopicSurfaceVisible()) return;
                if (maintainUnread && currentSelectedItem.type === 'agent') {
                    await clearStalePersistentUnreadMarker(topic, currentSelectedItem.id, history, currentSelectedItem.type);
                }
                const calculatedUnreadCount = wantUnread ? calculateTopicUnreadCount(topic, history) : 0;
                const isUnread = wantUnread && calculatedUnreadCount !== 0;
                const firstSpeaker = wantCorrespondence && Array.isArray(history) && history.find(message =>
                    message && !message.isThinking && !topicUnreadAuthority.isContextCheckpoint?.(message)
                    && (message.role === 'user' || message.role === 'assistant'));
                results[index] = { topic, isUnread, calculatedUnreadCount, correspondence: firstSpeaker?.role === 'assistant' };
            }
        };
        await Promise.all(Array.from({ length: Math.min(TOPIC_COUNT_CONCURRENCY, topics.length) }, worker));
        return results;
    }

    function ensureTopicUnreadIndicator(li, unreadCount = -1) {
        if (!li) return;

        let indicator = li.querySelector('.topic-unread-indicator');
        if (!indicator) {
            indicator = document.createElement('span');
            indicator.className = 'topic-unread-indicator';
            const messageCountSpan = li.querySelector('.message-count');
            li.insertBefore(indicator, messageCountSpan || null);
        }

        indicator.textContent = unreadCount > 0 ? `未读 ${unreadCount}` : '未读';
        indicator.title = unreadCount > 0 ? `${unreadCount} 条未读消息` : '未读话题';
        li.classList.add('has-unread-topic');
    }

    function removeTopicUnreadIndicator(li) {
        if (!li) return;
        li.querySelector('.topic-unread-indicator')?.remove();
        li.classList.remove('has-unread-topic');
    }

    /**
     * Part C: 计算单个话题的未读消息数
     * @param {Object} topic - 话题对象
     * @param {Array} history - 话题历史消息
     * @returns {number} - 未读消息数，-1 表示仅显示小点
     */
    function calculateTopicUnreadCount(topic, history) {
        return topicUnreadAuthority.calculateTopicUnreadCount(topic, history);
    }

    function isTopicSurfaceVisible() {
        if (!topicListContainer) return false;
        const sidebar = topicListContainer.closest('.sidebar');
        // Standalone consumers/tests do not have the main window's tab shell.
        if (!sidebar) return true;
        return sidebar.classList.contains('active') && (
            topicListContainer.classList.contains('active') ||
            (sidebar.classList.contains('avatar-only') && topicListContainer.classList.contains('compact-drawer-open'))
        );
    }

    function syncSurfaceVisibility() {
        const visible = isTopicSurfaceVisible();
        if (visible === surfaceActive) return;
        surfaceActive = visible;
        if (!visible) {
            // display:none may already have reset the browser's scrollTop.
            // Keep the last visible scroll snapshot instead of reading it here.
            cancelPendingTopicSearch();
            cleanupProgressiveTopicRendering();
            closeTopicContextMenu();
            document.getElementById('topicCategoryPopover')?.hidePopover?.();
            document.getElementById('topicList')?.replaceChildren();
            return;
        }
        const selected = currentSelectedItemRef.get();
        const search = parseTopicSearchQuery(document.getElementById('topicSearchInput')?.value).rawTerm;
        if (!snapshotDirty && managedItemKey === `${selected.type}:${selected.id}` && search === snapshotSearch && displayedTopics.length) {
            renderTopicListProgressively(document.getElementById('topicList'), displayedTopics, selected, currentTopicIdRef.get(), currentItemConfig, search);
            syncManageUi();
        } else {
            void loadTopicList();
        }
    }

    function cleanupProgressiveTopicRendering() {
        topicListRenderGeneration++;
        hideTopicMarkerTooltip();
        topicSortFade?.cancel();
        topicSortFade = null;
        draggingTopic = false;
        activityDuringDrag = false;
        if (renderFrame !== null) {
            cancelAnimationFrame(renderFrame);
            renderFrame = null;
        }
        virtualView?.resizeObserver?.disconnect();
        virtualView = null;
        countQueue = [];
        disposeRenderListeners();
        if (typeof topicListScrollCleanup === 'function') {
            topicListScrollCleanup();
            topicListScrollCleanup = null;
        }
        if (topicCountObserver) {
            topicCountObserver.disconnect();
            topicCountObserver = null;
        }
        const topicListUl = document.getElementById('topicList');
        if (topicListUl?.sortableInstance) {
            topicListUl.sortableInstance.destroy();
            topicListUl.sortableInstance = null;
        }
    }

    function getTopicScrollContainer(topicListUl) {
        return topicListUl?.closest('.sidebar-list-scroll') || topicListContainer;
    }

    function ensureTopicCountObserver() {
        if (topicCountObserver) return topicCountObserver;

        const generation = topicListRenderGeneration;
        topicCountObserver = new IntersectionObserver((entries) => {
            if (generation !== topicListRenderGeneration) return;
            entries.forEach((entry) => {
                if (!entry.isIntersecting) return;

                const li = entry.target;
                topicCountObserver.unobserve(li);
                loadTopicMessageCount(li);
            });
        }, {
            root: getTopicScrollContainer(document.getElementById('topicList')),
            rootMargin: '240px 0px',
            threshold: 0.01
        });

        return topicCountObserver;
    }

    function applyTopicSummary(li, summary) {
        const span = li.querySelector('.message-count');
        if (!span) return;
        span.textContent = String(summary.count);
        span.classList.toggle('has-unread', summary.unreadCount > 0);
        span.classList.toggle('unread-marker-only', summary.unreadCount === -1);
        if (summary.unreadCount !== 0) ensureTopicUnreadIndicator(li, summary.unreadCount);
        else removeTopicUnreadIndicator(li);
        li.dataset.countLoaded = 'true';
    }

    function loadTopicMessageCount(li) {
        if (!isTopicSurfaceVisible() || !li?.isConnected || li.dataset.countLoaded === 'true' || li.dataset.countLoading === 'true') return;
        const key = JSON.stringify([li.dataset.itemType, li.dataset.itemId, li.dataset.topicId]);
        const cached = topicSummaryCache.get(key);
        if (cached && Date.now() - cached.at < TOPIC_SUMMARY_TTL_MS) {
            applyTopicSummary(li, cached);
            return;
        }
        li.dataset.countLoading = 'true';
        countQueue.push({ li, key, generation: topicListRenderGeneration });
        drainTopicCountQueue();
    }

    function drainTopicCountQueue() {
        while (activeCountReads < TOPIC_COUNT_CONCURRENCY && countQueue.length) {
            const job = countQueue.shift();
            const { li, key, generation } = job;
            if (generation !== topicListRenderGeneration || !li.isConnected || !isTopicSurfaceVisible()) continue;
            activeCountReads++;
            const readEpoch = topicSummaryEpochs.get(key) || 0;
            const isCurrent = () => generation === topicListRenderGeneration && li.isConnected && isTopicSurfaceVisible();
            Promise.resolve().then(() => getHistory(li.dataset.itemId, li.dataset.itemType, li.dataset.topicId)).then(async history => {
                if (!isCurrent()) return;
                if (!Array.isArray(history)) throw new Error('Invalid topic history');
                await clearStalePersistentUnreadMarker(li.__topicData, li.dataset.itemId, history, li.dataset.itemType);
                if (!isCurrent()) return;
                if ((topicSummaryEpochs.get(key) || 0) !== readEpoch) {
                    li.dataset.countDirty = 'true';
                    return;
                }
                const summary = { count: history.length, unreadCount: calculateTopicUnreadCount(li.__topicData, history), at: Date.now() };
                topicSummaryCache.delete(key);
                topicSummaryCache.set(key, summary);
                if (topicSummaryCache.size > TOPIC_SUMMARY_CACHE_LIMIT) topicSummaryCache.delete(topicSummaryCache.keys().next().value);
                applyTopicSummary(li, summary);
            }).catch(() => {
                if (isCurrent()) li.querySelector('.message-count').textContent = 'ERR';
            }).finally(() => {
                li.dataset.countLoading = 'false';
                activeCountReads--;
                if (li.dataset.countDirty === 'true' && isCurrent()) {
                    li.dataset.countDirty = 'false';
                    li.dataset.countLoaded = 'false';
                    loadTopicMessageCount(li);
                }
                drainTopicCountQueue();
            });
        }
    }

    function readSortPreference(key) {
        try { return window.localStorage.getItem(key); } catch { return null; }
    }

    function librarySortPreferences() {
        const overrides = [];
        try {
            const storage = window.localStorage;
            for (let i = 0; i < storage.length; i++) {
                const key = storage.key(i);
                if (key?.startsWith('vcp.topicManual.') || key?.startsWith('vcp.topicPins.')) {
                    overrides.push([key, storage.getItem(key)]);
                }
            }
        } catch { /* Current in-memory mode still works if local storage is disabled. */ }
        return { preferred: preferredSortMode, current: managedItemKey, mode: topicSortMode,
            pins: [...pinnedPositions], overrides };
    }

    let librarySortQueued = false;
    function publishLibrarySort() {
        if (!electronAPI?.updateTopicLibrarySort || librarySortQueued) return;
        librarySortQueued = true;
        queueMicrotask(() => {
            librarySortQueued = false;
            electronAPI?.updateTopicLibrarySort?.(librarySortPreferences());
        });
    }

    function writeSortPreference(key, value) {
        try {
            if (value === null) window.localStorage.removeItem(key);
            else window.localStorage.setItem(key, value);
        } catch { /* Keep the current session usable without persistent storage. */ }
        publishLibrarySort();
    }

    function nextBellMode() {
        if (topicSortMode === 'manual') return preferredSortMode === 'activity' ? 'activity' : 'created';
        return topicSortMode === 'created' ? 'activity' : 'created';
    }

    function syncSortBell() {
        const bell = document.getElementById('topicSortMode');
        if (!bell) return;
        const labels = { manual: '手动顺序', activity: '最近对话', created: '创建时间' };
        const next = nextBellMode();
        bell.dataset.mode = topicSortMode;
        bell.title = labels[topicSortMode] + ' · 点击按' + labels[next] + '排序';
        bell.setAttribute('aria-label', '话题排序：' + bell.title);
    }

    function keepPinnedPositions(topics) {
        return window.topicOrder.keepPinnedPositions(topics, pinnedPositions);
    }

    function sortTopics(topics) {
        return window.topicOrder.sortTopics(topics, { mode: topicSortMode, activity: activityTimes, pins: pinnedPositions });
    }

    function onTopicActivityChanged({ itemId, itemType, topicId, time }) {
        const isSideChat = /^sidechat_/.test(String(topicId || ''));
        if (!isSideChat && itemId && itemType) {
            const summaryKey = JSON.stringify([itemType, itemId, String(topicId)]);
            topicSummaryCache.delete(summaryKey);
            bumpTopicSummaryEpoch(summaryKey);
        }
        const selected = currentSelectedItemRef.get();
        if (selected?.id !== itemId || selected.type !== itemType) {
            if (!isSideChat && itemType === 'agent') {
                itemListManager?.refreshUnreadCounts?.();
            }
            return;
        }
        if (!isSideChat && itemType === 'agent' && String(topicId) !== String(currentTopicIdRef?.get?.())) {
            itemListManager?.refreshUnreadCounts?.();
        }
        if (draggingTopic) { activityDuringDrag = true; return; }
        if (!surfaceActive || !isTopicSurfaceVisible()) { snapshotDirty = true; return; }
        if (snapshotDirty || managedItemKey !== `${itemType}:${itemId}`) return;
        if (!isSideChat && !availableTopics.some(topic => topic.id === topicId)) {
            if (isInlineTitleEditing()) {
                snapshotDirty = true;
                return;
            }
            void loadTopicList();
            return;
        }
        if ((categoryFilter.has(unreadFilter) || categoryFilter.has(correspondenceFilter)) && !isInlineTitleEditing()) {
            activityTimes.set(topicId, time);
            void loadTopicList();
            return;
        }
        const refreshRowSummaryInPlace = () => {
            if (isSideChat || String(topicId) === String(currentTopicIdRef?.get?.())) return;
            const li = findTopicListItem(topicId);
            if (!li) return;
            if (li.dataset.countLoading === 'true') {
                li.dataset.countDirty = 'true';
                return;
            }
            li.dataset.countDirty = 'false';
            li.dataset.countLoaded = 'false';
            loadTopicMessageCount(li);
        };
        if (topicSortMode !== 'activity') {
            refreshRowSummaryInPlace();
            return;
        }
        if (activityTimes.get(topicId) === time) {
            refreshRowSummaryInPlace();
            return;
        }
        activityTimes.set(topicId, time);
        if (parseTopicSearchQuery(snapshotSearch).prioritizeUnread) { void loadTopicList(); return; }
        const visibleIds = new Set(displayedTopics.map(topic => topic.id));
        const sorted = sortTopics(availableTopics).filter(topic => visibleIds.has(topic.id));
        if (sorted.every((topic, i) => topic === displayedTopics[i])) {
            refreshRowSummaryInPlace();
            return;
        }
        savedScrollTop = virtualView?.scrollContainer.scrollTop ?? savedScrollTop;
        cleanupProgressiveTopicRendering();
        displayedTopics = sorted;
        renderTopicListProgressively(document.getElementById('topicList'), sorted, selected, currentTopicIdRef.get(), currentItemConfig, snapshotSearch);
    }

    function isSameAgentId(left, right) {
        if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
        if (left === right) return true;
        const isWindows = typeof navigator !== 'undefined'
            && /Win/i.test(navigator.platform || navigator.userAgent || '');
        return isWindows && left.toLowerCase() === right.toLowerCase();
    }

    function onAgentTopicsChanged(payload) {
        if (!payload || payload.itemType !== 'agent' || !payload.itemId) return;
        itemListManager?.refreshUnreadCounts?.();

        const selected = currentSelectedItemRef?.get?.();
        if (!selected || selected.type !== 'agent' || !isSameAgentId(selected.id, payload.itemId)) return;
        if (Array.isArray(payload.topics) && managedItemKey === `agent:${selected.id}`) {
            if (buildTopicsSignature(payload.topics) === buildTopicsSignature(availableTopics)) return;
        }
        if (!isTopicSurfaceVisible() || draggingTopic || isInlineTitleEditing()) {
            snapshotDirty = true;
            return;
        }
        void loadTopicList();
    }

    function findTopicListItem(topicId) {
        if (!topicListContainer || !topicId) return null;
        const items = topicListContainer.querySelectorAll('.topic-item');
        for (let i = 0; i < items.length; i++) {
            if (items[i].dataset.topicId === String(topicId)) {
                return items[i];
            }
        }
        return null;
    }

    /**
     * 响应式更新指定话题的消息条数及缓存。
     * @param {string} topicId - 话题ID
     * @param {number} count - 消息条数
     * @param {object} [options] - 选项 (itemId, itemType, isCurrent, unreadCount)
     */
    function updateTopicMessageCount(topicId, count, options = {}) {
        const numericCount = Number(count);
        if (!topicId || !Number.isFinite(numericCount)) return;
        const currentItem = currentSelectedItemRef?.get?.();
        const itemId = options.itemId || currentItem?.id;
        const itemType = options.itemType || currentItem?.type;
        const isCurrent = options.isCurrent ?? (String(topicId) === String(currentTopicIdRef?.get?.()));

        let resolvedUnreadCount = options.unreadCount;
        if (itemId && itemType) {
            const key = JSON.stringify([itemType, itemId, String(topicId)]);
            bumpTopicSummaryEpoch(key);
            const existing = topicSummaryCache.get(key);
            const meta = getTopicMeta(itemId, itemType, topicId);
            const defaultCurrentUnread = (meta?.unread === true && meta?.unreadSource === 'manual') ? -1 : 0;
            resolvedUnreadCount = options.unreadCount !== undefined
                ? options.unreadCount
                : (isCurrent ? defaultCurrentUnread : (existing ? existing.unreadCount : 0));
            const summary = {
                count: numericCount,
                unreadCount: resolvedUnreadCount,
                at: Date.now()
            };
            topicSummaryCache.delete(key);
            topicSummaryCache.set(key, summary);
            if (topicSummaryCache.size > TOPIC_SUMMARY_CACHE_LIMIT) {
                topicSummaryCache.delete(topicSummaryCache.keys().next().value);
            }
        }

        const li = findTopicListItem(topicId);
        if (!li) return;
        if (resolvedUnreadCount === undefined) {
            const rowTopic = li.__topicData;
            const defaultRowUnread = (rowTopic?.unread === true && rowTopic?.unreadSource === 'manual') ? -1 : 0;
            resolvedUnreadCount = isCurrent ? defaultRowUnread : 0;
        }
        applyTopicSummary(li, {
            count: numericCount,
            unreadCount: resolvedUnreadCount
        });
        li.dataset.countLoading = 'false';
    }

    function createTopicListItem(topic, currentSelectedItem, currentTopicId, itemConfigFull) {
        const li = document.createElement('li');
        li.classList.add('topic-item');
        li.dataset.itemId = currentSelectedItem.id;
        li.dataset.itemType = currentSelectedItem.type;
        li.dataset.topicId = topic.id;
        li.__topicData = topic;
        li.classList.toggle('topic-position-pinned', pinnedPositions.has(topic.id));

        const isCurrentActiveTopic = topic.id === currentTopicId;
        const isPersistentlyUnread = topic.unread === true;
        li.classList.toggle('active', isCurrentActiveTopic);
        li.classList.toggle('active-topic-glowing', isCurrentActiveTopic);
        li.classList.toggle('has-unread-topic', isPersistentlyUnread);
        li.tabIndex = isCurrentActiveTopic ? 0 : -1;

        const avatarImg = document.createElement('img');
        avatarImg.classList.add('avatar');
        avatarImg.loading = 'lazy';
        avatarImg.decoding = 'async';
        avatarImg.src = currentSelectedItem.avatarUrl ? currentSelectedItem.avatarUrl : defaultAvatarFor(currentSelectedItem);

        const displayTopicTitle = normalizeTopicTitle(topic.name || `话题 ${topic.id}`);
        avatarImg.alt = `${currentSelectedItem.name} - ${displayTopicTitle}`;
        avatarImg.onerror = () => { avatarImg.src = defaultAvatarFor(currentSelectedItem); };

        const topicTitleDisplay = document.createElement('span');
        topicTitleDisplay.classList.add('topic-title-display');
        topicTitleDisplay.textContent = displayTopicTitle;
        topicTitleDisplay.classList.toggle('is-pending-topic', pendingTopics.has(topic.id));
        if (pendingTopics.has(topic.id)) topicTitleDisplay.setAttribute('aria-label', `${displayTopicTitle}（待续）`);

        const messageCountSpan = document.createElement('span');
        messageCountSpan.classList.add('message-count');
        messageCountSpan.textContent = '...';

        const selectionIcon = document.createElement('span');
        selectionIcon.classList.add('next-ui-topic-select-icon', 'vcp-ui-icon');
        selectionIcon.setAttribute('aria-hidden', 'true');
        selectionIcon.textContent = selectedTopicIds.has(topic.id) ? 'check_box' : 'check_box_outline_blank';
        li.appendChild(selectionIcon);
        li.appendChild(avatarImg);

        const marker = displayedMarker(topic, currentItemConfig, currentSelectedItem.type);
        if (marker) {
            if (marker.color || marker.note || marker.label) {
                const markerDot = document.createElement('span');
                markerDot.className = 'topic-marker-dot';
                if (marker.color) {
                    markerDot.style.setProperty('--topic-marker-color', marker.color);
                } else {
                    markerDot.classList.add('is-note-only');
                }
                markerDot.setAttribute('aria-hidden', 'true');
                li.appendChild(markerDot);
            }
            if (marker.deleteProtected) {
                const lockBadge = document.createElement('span');
                lockBadge.className = 'topic-protection-icon';
                lockBadge.title = '已开启防误删保护';
                lockBadge.setAttribute('aria-label', '已开启防误删保护');
                const lockIcon = window.VCPIcons?.create
                    ? window.VCPIcons.create('lock', { size: 12 })
                    : (() => {
                        const icon = document.createElement('span');
                        icon.className = 'vcp-ui-icon';
                        icon.textContent = 'lock';
                        icon.setAttribute('aria-hidden', 'true');
                        return icon;
                    })();
                lockBadge.appendChild(lockIcon);
                li.appendChild(lockBadge);
            }

            li.addEventListener('mouseenter', (event) => {
                const overMarker = Boolean(event.target?.closest?.('.topic-marker-dot, .topic-protection-icon'));
                scheduleTopicMarkerTooltip(li, topic, overMarker ? 60 : 180);
            });
            li.addEventListener('mousemove', (event) => {
                if (topicMarkerTooltipTarget !== li || topicMarkerTooltip) return;
                if (event.target?.closest?.('.topic-marker-dot, .topic-protection-icon')) {
                    scheduleTopicMarkerTooltip(li, topic, 50);
                }
            });
            li.addEventListener('mouseleave', hideTopicMarkerTooltip);
            li.addEventListener('mousedown', hideTopicMarkerTooltip);
        }

        li.appendChild(topicTitleDisplay);
        if (isPersistentlyUnread) {
            ensureTopicUnreadIndicator(li, topic.__calculatedUnreadCount);
        }
        if (pinnedPositions.has(topic.id)) {
            const pin = document.createElement('span');
            pin.className = 'topic-position-icon';
            pin.title = '已置顶';
            pin.setAttribute('aria-label', pin.title);
            const icon = document.createElement('span');
            icon.className = 'vcp-ui-icon';
            icon.textContent = 'pin';
            icon.setAttribute('aria-hidden', 'true');
            pin.appendChild(icon);
            li.appendChild(pin);
        }
        li.appendChild(messageCountSpan);

        const observer = ensureTopicCountObserver();
        observer.observe(li);

        // Row-local listeners are collected with recycled rows, not retained in
        // the render owner's disposer array for the lifetime of the list.
        li.addEventListener('click', async (event) => {
            if (li.classList.contains('topic-item-editing') || event.target?.closest?.('.topic-title-edit-wrapper')) {
                return;
            }

            if (isManageMode) {
                toggleTopicSelection(topic.id);
                return;
            }

            if (currentTopicIdRef.get() === topic.id) {
                return;
            }

            if (!topicSelectionReadiness.isReady()) {
                topicSelectionReadiness.defer({
                    itemId: currentSelectedItem.id,
                    itemType: currentSelectedItem.type,
                    topicId: topic.id,
                });
                if (uiHelper && uiHelper.showToastNotification) {
                    uiHelper.showToastNotification('正在初始化界面，稍后自动打开该话题', 'info');
                }
                return;
            }

            try {
                await Promise.resolve(mainRendererFunctions.selectTopic(topic.id));
            } catch (error) {
                console.error('[TopicListManager] Failed to select topic:', error);
                if (uiHelper && uiHelper.showToastNotification) {
                    uiHelper.showToastNotification(`打开话题失败: ${error.message}`, 'error');
                }
            }
        });

        li.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (isManageMode) return;
            showTopicContextMenu(e, li, itemConfigFull, topic, currentSelectedItem.type);
        });

        return li;
    }

    function renderTopicListProgressively(topicListUl, topicsToProcess, currentSelectedItem, currentTopicId, itemConfigFull, searchTerm, sortChanged = false) {
        if (!topicListUl || !isTopicSurfaceVisible() || isClassifying(currentSelectedItem)) return;
        const renderGeneration = topicListRenderGeneration;
        const scrollContainer = getTopicScrollContainer(topicListUl);
        const spacer = () => {
            const node = document.createElement('li');
            node.className = 'topic-virtual-spacer';
            node.setAttribute('aria-hidden', 'true');
            return node;
        };
        const top = spacer();
        const bottom = spacer();
        const rows = new Map();
        let stride = (parseFloat(getComputedStyle(topicListUl).getPropertyValue('--vcp-ui-sidebar-row-height')) || 36) + 2;
        let focusId = currentTopicId;
        let dragging = false;
        let rangeKey = '';
        bottom.style.height = `${topicsToProcess.length * stride}px`;
        topicListUl.replaceChildren(top, bottom);
        scrollContainer.scrollTop = savedScrollTop;

        const renderWindow = () => {
            if (renderGeneration !== topicListRenderGeneration || !isTopicSurfaceVisible() || dragging) return;
            const sample = rows.values().next().value;
            if (sample) {
                const style = getComputedStyle(sample);
                stride = (parseFloat(style.height) || sample.getBoundingClientRect().height) + (parseFloat(style.marginBottom) || 0) || stride;
            }
            const height = scrollContainer.clientHeight || 600;
            const maxScroll = Math.max(0, topicsToProcess.length * stride - height);
            if (scrollContainer.scrollTop > maxScroll) scrollContainer.scrollTop = maxScroll;
            savedScrollTop = scrollContainer.scrollTop;
            const start = Math.max(0, Math.floor(scrollContainer.scrollTop / stride) - TOPIC_OVERSCAN);
            const end = Math.min(topicsToProcess.length, start + Math.ceil(height / stride) + TOPIC_OVERSCAN * 2);
            const nextKey = `${start}:${end}:${stride}`;
            if (rangeKey === nextKey) return;
            rangeKey = nextKey;
            const wanted = new Set(topicsToProcess.slice(start, end).map(topic => topic.id));
            for (const [id, row] of rows) {
                if (wanted.has(id)) continue;
                topicCountObserver?.unobserve(row);
                virtualView?.resizeObserver?.unobserve(row);
                row.remove();
                rows.delete(id);
            }
            countQueue = countQueue.filter(job => job.li.isConnected);
            for (let index = start; index < end; index++) {
                const topic = topicsToProcess[index];
                let row = rows.get(topic.id);
                if (!row) {
                    row = createTopicListItem(topic, currentSelectedItem, currentTopicIdRef.get(), itemConfigFull);
                    rows.set(topic.id, row);
                    topicListUl.insertBefore(row, bottom);
                    virtualView?.resizeObserver?.observe(row);
                }
                row.dataset.topicIndex = String(index);
                row.setAttribute('aria-posinset', String(index + 1));
                row.setAttribute('aria-setsize', String(topicsToProcess.length));
                row.classList.toggle('selected', selectedTopicIds.has(topic.id));
                row.setAttribute('aria-selected', String(selectedTopicIds.has(topic.id)));
            }
            // Reinsert only out-of-order/new rows; overlapping rows keep focus.
            let previous = top;
            for (let index = start; index < end; index++) {
                const row = rows.get(topicsToProcess[index].id);
                if (previous.nextElementSibling !== row) previous.after(row);
                previous = row;
            }
            top.style.height = `${start * stride}px`;
            bottom.style.height = `${(topicsToProcess.length - end) * stride}px`;
            const stopId = rows.has(focusId) ? focusId : topicsToProcess[start]?.id;
            for (const [id, row] of rows) row.tabIndex = id === stopId ? 0 : -1;
        };
        const schedule = () => {
            hideTopicMarkerTooltip();
            if (!isTopicSurfaceVisible()) return;
            savedScrollTop = scrollContainer.scrollTop;
            if (renderFrame !== null || dragging) return;
            renderFrame = requestAnimationFrame(() => {
                renderFrame = null;
                renderWindow();
            });
        };
        virtualView = {
            scrollContainer,
            setDragging(value) { dragging = value; if (!value) { rangeKey = ''; schedule(); } },
            focusIndex(index) {
                index = Math.max(0, Math.min(topicsToProcess.length - 1, index));
                focusId = topicsToProcess[index]?.id;
                if (index * stride < scrollContainer.scrollTop) scrollContainer.scrollTop = index * stride;
                else if ((index + 1) * stride > scrollContainer.scrollTop + (scrollContainer.clientHeight || 600)) {
                    scrollContainer.scrollTop = (index + 1) * stride - (scrollContainer.clientHeight || 600);
                }
                rangeKey = '';
                renderWindow();
                rows.get(focusId)?.focus({ preventScroll: true });
            },
            setFocus(id) { focusId = id; }
        };
        if (typeof ResizeObserver !== 'undefined') {
            virtualView.resizeObserver = new ResizeObserver(schedule);
            virtualView.resizeObserver.observe(scrollContainer);
        }
        scrollContainer.addEventListener('scroll', schedule, { passive: true });
        topicListScrollCleanup = () => scrollContainer.removeEventListener('scroll', schedule);
        addRenderListener(topicListUl, 'keydown', onTopicListKeydown);
        addRenderListener(topicListUl, 'focusin', onTopicListFocusIn);
        if (sortChanged) {
            // Swap the first window in the same frame as the spacers.
            renderWindow();
            if (!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
                topicSortFade = topicListUl.animate?.(
                    [{ opacity: 0.88 }, { opacity: 1 }],
                    { duration: 120, easing: 'ease-out' }
                );
            }
        } else {
            schedule();
        }
        if (currentSelectedItem.id && typeof Sortable !== 'undefined' && !searchTerm && !isManageMode && !categoryFilter.size) {
            initializeTopicSortable(currentSelectedItem.id, currentSelectedItem.type);
        }
    }

    // Keyboard model of a listbox with a context-menu trigger (as in
    // Radix): one tab stop that follows focus, arrows/Home/End move it,
    // Enter/Space open the topic, Shift+F10 or the menu key opens its menu.
    function onTopicListFocusIn(event) {
        const item = event.target;
        if (!item?.classList?.contains('topic-item')) return;
        item.parentElement?.querySelectorAll('.topic-item[tabindex="0"]').forEach(other => {
            if (other !== item) other.tabIndex = -1;
        });
        item.tabIndex = 0;
        virtualView?.setFocus(item.dataset.topicId);
    }

    function onTopicListKeydown(event) {
        const item = event.target;
        if (!item?.classList?.contains('topic-item')) return;
        const index = Number(item.dataset.topicIndex);
        let nextIndex = index;
        if (event.key === 'ArrowDown') nextIndex = index + 1;
        else if (event.key === 'ArrowUp') nextIndex = index - 1;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = displayedTopics.length - 1;
        else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            item.click();
            return;
        } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault();
            const rect = item.getBoundingClientRect();
            item.dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: rect.left + 16,
                clientY: rect.bottom
            }));
            return;
        } else {
            return;
        }
        event.preventDefault();
        virtualView?.focusIndex(nextIndex);
    }

    function wireTopicMenuKeyboard(menu, topicItemElement) {
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', '话题操作');
        const items = [...menu.querySelectorAll('.context-menu-item')];
        items.forEach(item => {
            item.setAttribute('role', 'menuitem');
            item.tabIndex = -1;
        });
        const enabledItems = () => items.filter(item => item.isConnected && !item.classList.contains('disabled'));
        const returnFocus = () => {
            if (topicItemElement?.isConnected) topicItemElement.focus();
        };
        menu.addEventListener('keydown', event => {
            const current = enabledItems();
            const index = current.indexOf(event.target);
            let next = null;
            if (event.key === 'ArrowDown') next = current[(index + 1) % current.length];
            else if (event.key === 'ArrowUp') next = current[(index - 1 + current.length) % current.length];
            else if (event.key === 'Home') next = current[0];
            else if (event.key === 'End') next = current[current.length - 1];
            else if ((event.key === 'Enter' || event.key === ' ') && index >= 0) {
                event.preventDefault();
                event.target.click();
                // An action that moved focus (title editing) keeps it; otherwise
                // focus goes back to the topic instead of being lost to <body>.
                if (!document.activeElement || document.activeElement === document.body) returnFocus();
                return;
            } else if (event.key === 'Escape' || event.key === 'Tab') {
                event.preventDefault();
                closeTopicContextMenu();
                returnFocus();
                return;
            } else {
                return;
            }
            event.preventDefault();
            next?.focus();
        });
        enabledItems()[0]?.focus({ preventScroll: true });
    }

    async function loadTopicList({ sortChanged = false } = {}) {
        if (!topicListContainer) {
            console.error("Topic list container (tabContentTopics) not found.");
            return;
        }

        if (!isTopicSurfaceVisible()) {
            snapshotDirty = true;
            syncSurfaceVisibility();
            return;
        }
        surfaceActive = true;
        const currentSelectedItem = currentSelectedItemRef.get();
        const classifying = isClassifying(currentSelectedItem);
        const shownActivity = topicListContainer.querySelector('.topic-classification-card')?.dataset.jobId;
        if (classifying && shownActivity === classificationActivity.id) return;
        for (const control of topicListContainer.querySelectorAll('.topics-header-container, .topics-header, .next-ui-topic-manage-panel, #topicCategoryPopover')) {
            control.inert = classifying;
        }
        if (classifying) {
            closeTopicContextMenu();
            document.getElementById('topicCategoryPopover')?.hidePopover?.();
        }
        savedScrollTop = virtualView?.scrollContainer.scrollTop ?? savedScrollTop;
        snapshotDirty = true;
        topicSummaryCache.clear();
        cancelPendingTopicSearch();
        cleanupProgressiveTopicRendering();
        const loadGeneration = topicListRenderGeneration;
        activityTimes = new Map();

        let topicListUl = topicListContainer.querySelector('.topic-list');
        if (!topicListUl) {
            const topicsHeader = topicListContainer.querySelector('.topics-header') || document.createElement('div');
            if (!topicsHeader.classList.contains('topics-header')) {
                topicsHeader.className = 'topics-header';
                topicsHeader.innerHTML = `<h2>话题列表</h2><div class="topic-search-container"><input type="text" id="topicSearchInput" placeholder="搜索话题；输入“未读话题”置顶" title="输入“未读话题”或“unread topic”将未读话题置顶" aria-label="搜索话题；输入未读话题将未读话题置顶" class="topic-search-input"></div>`;
                topicListContainer.prepend(topicsHeader);
                const newTopicSearchInput = topicsHeader.querySelector('#topicSearchInput');
                if (newTopicSearchInput) setupTopicSearchListener(newTopicSearchInput);
            }

            topicListUl = document.createElement('ul');
            topicListUl.className = 'topic-list';
            topicListUl.id = 'topicList';
            topicListContainer.appendChild(topicListUl);
        }

        if (classifying) {
            renderTopicListStatus(topicListUl, '分类中 · 完成或取消后恢复列表', { loading: true });
            const card = topicListUl.firstElementChild;
            card.classList.add('topic-classification-card');
            card.dataset.jobId = classificationActivity.id;
            card.setAttribute('role', 'status');
            return;
        }
        if (!currentSelectedItem.id) {
            availableTopics = [];
            displayedTopics = [];
            currentItemConfig = null;
            categoryFilter.clear();
            syncCategoryFilter(null);
            managedItemKey = '';
            selectedTopicIds.clear();
            syncManageUi();
            topicListUl.innerHTML = '<li><p>请先在“助手与群组”列表选择一个项目以查看其相关话题。</p></li>';
            return;
        }

        const nextItemKey = `${currentSelectedItem.type}:${currentSelectedItem.id}`;
        const sameItem = managedItemKey === nextItemKey;
        if (!sameItem) {
            document.getElementById('topicCategoryPopover')?.hidePopover?.();
            categoryFilter.clear();
            if (managedItemKey) selectedTopicIds.clear();
        }
        if (!sameItem) {
            try {
                pinnedPositions = new Map(JSON.parse(readSortPreference('vcp.topicPins.' + nextItemKey) || '[]')
                    .filter(([id, rank]) => typeof id === 'string' && Number.isSafeInteger(rank) && rank >= 0));
            } catch { pinnedPositions = new Map(); }
            try {
                pendingTopics = new Set(JSON.parse(readSortPreference('vcp.topicPending.' + nextItemKey) || '[]').filter(id => typeof id === 'string'));
            } catch { pendingTopics = new Set(); }
            if (document.getElementById('topicSortMode')) {
                topicSortMode = readSortPreference('vcp.topicManual.' + nextItemKey) === '1' ? 'manual' : preferredSortMode;
                syncSortBell();
            }
        }
        managedItemKey = nextItemKey;

        const itemNameForLoading = currentSelectedItem.name || '当前项目';
        const searchInput = document.getElementById('topicSearchInput');
        const searchQuery = parseTopicSearchQuery(searchInput ? searchInput.value : '');
        const searchTerm = searchQuery.rawTerm;
        const contentQueryTerm = searchQuery.queryTerm;
        const nextScrollScope = JSON.stringify([nextItemKey, searchTerm, topicSortMode]);
        if (scrollScope !== nextScrollScope) savedScrollTop = 0;
        scrollScope = nextScrollScope;

        let itemConfigFull;

        const keepPreviousRows = sortChanged && sameItem && searchTerm === snapshotSearch
            && topicListUl.querySelector('.topic-item');
        if (!keepPreviousRows) {
            if (!searchTerm) {
                renderTopicListStatus(topicListUl, `正在加载 ${itemNameForLoading} 的话题...`, { loading: true });
            } else {
                topicListUl.replaceChildren();
            }
        }

        try {
            if (currentSelectedItem.type === 'agent') {
                itemConfigFull = await electronAPI.getAgentConfig(currentSelectedItem.id);
            } else if (currentSelectedItem.type === 'group') {
                itemConfigFull = await electronAPI.getAgentGroupConfig(currentSelectedItem.id);
            }
        } catch (error) {
            // A rejected IPC call used to leave the loading spinner up for good.
            console.error('[TopicListManager] Failed to load item config:', error);
            itemConfigFull = { error: error?.message || String(error) };
        }

        if (loadGeneration !== topicListRenderGeneration ||
            currentSelectedItemRef.get()?.id !== currentSelectedItem.id ||
            currentSelectedItemRef.get()?.type !== currentSelectedItem.type) {
            return;
        }

        if (itemConfigFull && !itemConfigFull.error) {
            mainRendererFunctions.updateCurrentItemConfig(itemConfigFull);
        }

        if (!itemConfigFull || itemConfigFull.error) {
            availableTopics = [];
            displayedTopics = [];
            currentItemConfig = null;
            selectedTopicIds.clear();
            syncManageUi();
            renderTopicListStatus(topicListUl, `无法加载 ${itemNameForLoading} 的配置信息: ${itemConfigFull?.error || '未知错误'}`);
        } else {
            let topicsToProcess = itemConfigFull.topics || [];
            if (currentSelectedItem.type === 'agent' && topicsToProcess.length === 0 && itemConfigFull.topicLibraryIntentionalEmpty !== true) {
                const defaultAgentTopic = { id: "default", name: "主要对话", createdAt: Date.now() };
                topicsToProcess.push(defaultAgentTopic);
            }

            topicsToProcess = withoutDeleting(topicsToProcess, currentSelectedItem);
            availableTopics = [...topicsToProcess];
            currentItemConfig = itemConfigFull;
            syncCategoryFilter(itemConfigFull);
            const availableTopicIds = new Set(availableTopics.map(topic => topic.id));
            selectedTopicIds = new Set([...selectedTopicIds].filter(topicId => availableTopicIds.has(topicId)));

            if (topicSortMode === 'activity') {
                try {
                    const times = await electronAPI.getTopicActivityTimes(currentSelectedItem.id, topicsToProcess.map(t => t.id));
                    if (loadGeneration !== topicListRenderGeneration) return;
                    for (const [id, time] of times) {
                        // A commit received during the disk read is newer than the snapshot.
                        if (!activityTimes.has(id)) activityTimes.set(id, time);
                    }
                } catch (error) {
                    if (loadGeneration !== topicListRenderGeneration) return;
                    renderTopicListStatus(topicListUl, '无法加载最近对话时间，请重新选择排序方式。');
                    console.error('[TopicListManager] Cannot load activity times:', error);
                    return;
                }
            }

            topicsToProcess = sortTopics(topicsToProcess);
            const filterUnread = categoryFilter.has(unreadFilter);
            const filterCorrespondence = categoryFilter.has(correspondenceFilter);
            const filterStates = [pinnedFilter, pendingFilter, unreadFilter, correspondenceFilter, untitledFilter].some(id => categoryFilter.has(id));
            const filterCategories = [...categoryFilter].some(id => typeof id !== 'symbol');
            const matchesState = topic => (categoryFilter.has(pinnedFilter) && pinnedPositions.has(topic.id))
                || (categoryFilter.has(pendingFilter) && pendingTopics.has(topic.id))
                || (categoryFilter.has(untitledFilter) && globalThis.topicTitleInput.isUntitled(topic.name, currentSelectedItem.type));
            if (filterCategories) topicsToProcess = topicsToProcess.filter(topic => categoryFilter.has(topic.categoryId ?? null));
            if (filterStates && !filterUnread && !filterCorrespondence) topicsToProcess = topicsToProcess.filter(matchesState);
            if (contentQueryTerm) {
                let frontendFilteredTopics = topicsToProcess.filter(topic => {
                    const normalizedTopicTitle = normalizeTopicTitle(topic.name || '');
                    const nameMatch = normalizedTopicTitle.toLowerCase().includes(contentQueryTerm);
                    let dateMatch = false;
                    if (topic.createdAt) {
                        const date = new Date(topic.createdAt);
                        const fullDateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
                        const shortDateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
                        dateMatch = fullDateStr.toLowerCase().includes(contentQueryTerm) || shortDateStr.toLowerCase().includes(contentQueryTerm);
                    }
                    return nameMatch || dateMatch;
                });

                let contentMatchedTopicIds = [];
                try {
                    const contentSearchResult = await electronAPI.searchTopicsByContent(currentSelectedItem.id, currentSelectedItem.type, contentQueryTerm);
                    if (contentSearchResult && contentSearchResult.success && Array.isArray(contentSearchResult.matchedTopicIds)) {
                        contentMatchedTopicIds = contentSearchResult.matchedTopicIds;
                    } else if (contentSearchResult && !contentSearchResult.success) {
                        console.warn("Topic content search failed:", contentSearchResult.error);
                    }
                } catch (e) {
                    console.error("Error calling searchTopicsByContent:", e);
                }

                const finalFilteredTopicIds = new Set(frontendFilteredTopics.map(t => t.id));
                contentMatchedTopicIds.forEach(id => finalFilteredTopicIds.add(id));

                topicsToProcess = topicsToProcess.filter(topic => finalFilteredTopicIds.has(topic.id));
            }

            if (searchQuery.prioritizeUnread || filterUnread || filterCorrespondence) {
                const facets = await projectSidebarFacets(topicsToProcess, currentSelectedItem, {
                    wantUnread: searchQuery.prioritizeUnread || filterUnread,
                    maintainUnread: searchQuery.prioritizeUnread || filterUnread,
                    wantCorrespondence: filterCorrespondence,
                });
                if (loadGeneration !== topicListRenderGeneration || !isTopicSurfaceVisible()) return;
                const matched = facets.filter(row => row && (!filterStates || matchesState(row.topic)
                    || (filterUnread && row.isUnread) || (filterCorrespondence && row.correspondence)));
                if (searchQuery.prioritizeUnread) matched.sort((a, b) => {
                    const pinnedA = pinnedPositions.has(a.topic.id);
                    const pinnedB = pinnedPositions.has(b.topic.id);
                    return Number(pinnedB) - Number(pinnedA) || (pinnedA ? 0 : Number(b.isUnread) - Number(a.isUnread));
                });
                topicsToProcess = matched.map(row => {
                    if (searchQuery.prioritizeUnread || filterUnread) row.topic.__calculatedUnreadCount = row.calculatedUnreadCount;
                    return row.topic;
                });
            }

            if (loadGeneration !== topicListRenderGeneration ||
                currentSelectedItemRef.get()?.id !== currentSelectedItem.id ||
                currentSelectedItemRef.get()?.type !== currentSelectedItem.type) {
                return;
            }

            displayedTopics = [...topicsToProcess];
            snapshotSearch = searchTerm;
            snapshotDirty = false;
            syncManageUi();

            if (topicsToProcess.length === 0) {
                renderTopicListStatus(topicListUl, `${itemNameForLoading} 还没有任何话题${searchTerm ? '匹配当前搜索' : ''}。您可以点击上方的“新建${currentSelectedItem.type === 'group' ? '群聊话题' : '聊天话题'}”按钮创建一个。`);
            } else {
                const currentTopicId = currentTopicIdRef.get();
                renderTopicListProgressively(topicListUl, displayedTopics, currentSelectedItem, currentTopicId, itemConfigFull, searchTerm, sortChanged);
            }
        }
    }

    function setupTopicSearch() {
        let searchInput = document.getElementById('topicSearchInput');
        if (searchInput) {
            setupTopicSearchListener(searchInput);
        }
    }

    function setupTopicSearchListener(inputElement) {
        if (inputElement.dataset.topicSearchBound === 'true') return;
        inputElement.dataset.topicSearchBound = 'true';

        addListener(inputElement, 'input', scheduleTopicSearch);
        addListener(inputElement, 'keydown', (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
                event.preventDefault();
                filterTopicList();
            }
        });
    }

    function scheduleTopicSearch() {
        cancelPendingTopicSearch();
        topicSearchTimer = setTimeout(() => {
            topicSearchTimer = null;
            loadTopicList();
        }, TOPIC_SEARCH_DEBOUNCE_MS);
    }

    function filterTopicList() {
        loadTopicList();
    }

    function setupNextUiTopicTools() {
        const topicsHeader = document.querySelector('#tabContentTopics .topics-header-container');
        const createButton = document.getElementById('nextUiCreateTopicBtn');
        const manageButton = document.getElementById('nextUiManageTopicsBtn');
        const searchButton = document.getElementById('nextUiTopicSearchTrigger');
        const searchCloseButton = document.getElementById('nextUiTopicSearchClose');
        const searchInput = document.getElementById('topicSearchInput');
        const selectAllButton = document.getElementById('nextUiSelectAllTopicsBtn');
        const deleteButton = document.getElementById('nextUiDeleteTopicsBtn');
        const exitButton = document.getElementById('nextUiExitTopicManageBtn');

        if (!topicsHeader || !createButton || !manageButton || !searchButton || !searchCloseButton || !searchInput) return;
        if (topicsHeader.dataset.nextUiToolsBound === 'true') return;
        topicsHeader.dataset.nextUiToolsBound = 'true';

        const setSearchMode = (active, clear = !active) => {
            topicsHeader.classList.toggle('is-searching', active);
            searchButton.setAttribute('aria-expanded', String(active));
            if (clear) {
                searchInput.value = '';
                loadTopicList();
            }
            if (active) requestAnimationFrame(() => searchInput.focus());
            else if (document.activeElement === searchInput) searchButton.focus();
        };

        addListener(createButton, 'click', () => {
            document.getElementById('currentAgentSettingsBtn')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        addListener(createButton, 'contextmenu', (event) => {
            event.preventDefault();
            document.getElementById('currentAgentSettingsBtn')?.dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true,
                clientX: event.clientX,
                clientY: event.clientY
            }));
        });
        const categoryPanel = document.getElementById('topicCategoryPopover');
        addListener(manageButton, 'click', () => {
            if (!categoryPanel?.togglePopover) return;
            const bounds = topicsHeader.getBoundingClientRect();
            const icon = manageButton.getBoundingClientRect();
            const sideInset = 8;
            categoryPanel.style.left = `${bounds.left + sideInset}px`;
            categoryPanel.style.top = `${icon.bottom + 5}px`;
            categoryPanel.style.width = `${Math.max(0, bounds.width - sideInset * 2)}px`;
            categoryPanel.style.maxHeight = `${Math.max(0, window.innerHeight - icon.bottom - 12)}px`;
            categoryPanel.togglePopover({ source: manageButton });
        });
        if (categoryPanel) addListener(categoryPanel, 'toggle', event => manageButton.setAttribute('aria-expanded', String(event.newState === 'open')));
        const toggleManage = event => {
            event.preventDefault();
            categoryPanel?.hidePopover?.();
            setManageMode(!isManageMode);
        };
        addListener(manageButton, 'contextmenu', toggleManage);
        addListener(manageButton, 'keydown', event => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) toggleManage(event);
        });
        addListener(searchButton, 'click', () => setSearchMode(true, false));
        addListener(searchCloseButton, 'click', () => setSearchMode(false, true));
        addListener(searchInput, 'keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                setSearchMode(false, true);
            }
        });
        if (selectAllButton) addListener(selectAllButton, 'click', toggleSelectAllDisplayedTopics);
        if (deleteButton) addListener(deleteButton, 'click', deleteSelectedTopics);
        if (exitButton) addListener(exitButton, 'click', () => setManageMode(false));

        syncManageUi();
    }

    function setManageMode(active, { reload = true } = {}) {
        isManageMode = active;
        if (active) hideTopicMarkerTooltip();
        if (!active) selectedTopicIds.clear();

        const topicListUl = document.getElementById('topicList');
        if (active && topicListUl?.sortableInstance) {
            topicListUl.sortableInstance.destroy();
            topicListUl.sortableInstance = null;
        } else if (!active && reload) {
            loadTopicList();
        }

        syncManageUi();
    }

    function toggleTopicSelection(topicId) {
        if (selectedTopicIds.has(topicId)) selectedTopicIds.delete(topicId);
        else selectedTopicIds.add(topicId);
        syncManageUi();
    }

    function toggleSelectAllDisplayedTopics() {
        const displayedIds = displayedTopics.map(topic => topic.id);
        const allDisplayedSelected = displayedIds.length > 0 && displayedIds.every(topicId => selectedTopicIds.has(topicId));

        if (allDisplayedSelected) displayedIds.forEach(topicId => selectedTopicIds.delete(topicId));
        else displayedIds.forEach(topicId => selectedTopicIds.add(topicId));
        syncManageUi();
    }

    function syncManageUi() {
        const container = document.getElementById('tabContentTopics');
        const manageButton = document.getElementById('nextUiManageTopicsBtn');
        const managePanel = container?.querySelector('.next-ui-topic-manage-panel');
        const count = document.getElementById('nextUiTopicSelectionCount');
        const selectAllButton = document.getElementById('nextUiSelectAllTopicsBtn');
        const deleteButton = document.getElementById('nextUiDeleteTopicsBtn');
        const allDisplayedSelected = displayedTopics.length > 0
            && displayedTopics.every(topic => selectedTopicIds.has(topic.id));

        container?.classList.toggle('is-managing', isManageMode);
        manageButton?.classList.toggle('active', isManageMode);
        manageButton?.setAttribute('aria-pressed', String(isManageMode));
        managePanel?.setAttribute('aria-hidden', String(!isManageMode));
        if (count) count.textContent = `已选择 ${selectedTopicIds.size} 项`;
        if (deleteButton) deleteButton.disabled = selectedTopicIds.size === 0;
        const selectAllIcon = selectAllButton?.querySelector('.vcp-ui-icon');
        if (selectAllIcon) selectAllIcon.textContent = allDisplayedSelected ? 'check_box' : 'check_box_outline_blank';
        if (selectAllButton) selectAllButton.title = allDisplayedSelected ? '取消全选' : '全选话题';

        document.querySelectorAll('#topicList .topic-item').forEach(item => {
            const selected = selectedTopicIds.has(item.dataset.topicId);
            item.classList.toggle('selected', selected);
            item.setAttribute('aria-selected', String(selected));
            const icon = item.querySelector('.next-ui-topic-select-icon');
            if (icon) icon.textContent = selected ? 'check_box' : 'check_box_outline_blank';
        });
    }

    async function deleteSelectedTopics() {
        if (!isManageMode || selectedTopicIds.size === 0 || !currentItemConfig) return;

        const currentSelectedItem = currentSelectedItemRef.get();
        const topicsToDelete = availableTopics.filter(topic => selectedTopicIds.has(topic.id));
        if (topicsToDelete.length === 0) return;
        if (topicsToDelete.length >= availableTopics.length) {
            uiHelper.showToastNotification('至少需要保留一个话题。', 'warning');
            return;
        }

        const flowlockedTopic = currentSelectedItem.type === 'agent'
            ? topicsToDelete.find(topic => window.flowlockManager?.isTopicLocked?.(currentSelectedItem.id, topic.id))
            : null;
        if (flowlockedTopic) {
            uiHelper.showToastNotification(`话题“${flowlockedTopic.name}”正在心流锁中运行，请先停止对应心流锁。`, 'warning');
            return;
        }

        if (currentSelectedItem.type === 'agent') {
            const protectedTopics = topicsToDelete.filter(topic => normalizeMarkerLocal(topic.marker)?.deleteProtected === true);
            if (protectedTopics.length > 0) {
                const names = protectedTopics.slice(0, 3).map(topic => `“${topic.name}”`).join('、');
                const suffix = protectedTopics.length > 3 ? ` 等 ${protectedTopics.length} 个话题` : '';
                uiHelper.showToastNotification(
                    `选中的 ${names}${suffix} 已开启防误删保护，无法删除。请先取消对应话题的保护勾选。`,
                    'warning'
                );
                return;
            }
        }

        const markedTopicsForWarning = currentSelectedItem.type === 'agent' && topicMarkerSettings.confirmColoredDelete !== false
            ? topicsToDelete
                .map(topic => ({ topic, marker: displayedMarker(topic, currentItemConfig, currentSelectedItem.type) }))
                .filter(({ marker }) => Boolean(marker && (marker.color || marker.label || marker.note)))
            : [];

        const confirmed = await uiHelper.showConfirmDialog(
            `确定要永久删除选中的 ${topicsToDelete.length} 个话题吗？此操作不可撤销。`,
            '批量删除话题',
            '删除',
            '取消',
            true,
            markedTopicsForWarning.length > 0
                ? {
                    warningTitle: `其中包含 ${markedTopicsForWarning.length} 个已标记颜色或备注的话题：`,
                    warningItems: markedTopicsForWarning.map(({ topic, marker }) => ({
                        name: topic.name,
                        color: marker.color,
                        label: marker.label,
                        note: marker.note,
                    })),
                }
                : null
        );
        if (!confirmed) return;

        let deletedCount = 0;
        let remainingTopics = availableTopics;
        // 先收起这些行、退出管理，再逐个删；没删成的重读列表就回来了
        const { id: deletingItemId, type: deletingItemType } = currentSelectedItem;
        const deletingKeys = topicsToDelete.map(topic => deletingKey(deletingItemType, deletingItemId, topic.id));
        deletingKeys.forEach(key => deletingTopics.add(key));
        setManageMode(false, { reload: false });
        hideDeletingTopics(deletingItemType, deletingItemId);
        let firstError = '';
        const activeTopicId = currentTopicIdRef.get();
        let activeTopicDeleted = false;

        for (const topic of topicsToDelete) {
            try {
                const result = currentSelectedItem.type === 'agent'
                    ? await electronAPI.deleteTopic(currentSelectedItem.id, topic.id)
                    : await electronAPI.deleteGroupTopic(currentSelectedItem.id, topic.id);
                if (result?.success) {
                    deletedCount++;
                    if (topic.id === activeTopicId) activeTopicDeleted = true;
                    remainingTopics = result.remainingTopics || remainingTopics.filter(item => item.id !== topic.id);
                } else if (!firstError) {
                    firstError = result?.error || '未知错误';
                }
            } catch (error) {
                if (!firstError) firstError = error.message;
            }
        }

        const deletedTopicIds = topicsToDelete.map(topic => topic.id).filter(id => !remainingTopics.some(item => item.id === id));
        if (deletedTopicIds.length) mainRendererFunctions.onTopicsDeleted?.({ itemId: currentSelectedItem.id, itemType: currentSelectedItem.type, topicIds: deletedTopicIds });
        if (activeTopicDeleted && currentTopicIdRef.get() === activeTopicId) {
            mainRendererFunctions.handleTopicDeletion(remainingTopics, {
                id: currentSelectedItem.id,
                type: currentSelectedItem.type,
                deletedTopicIds: topicsToDelete.map(topic => topic.id),
                fallbackTopicId: topicsToDelete.some(topic => topic.id === activeTopicId) ? null : activeTopicId,
            });
        }

        deletingKeys.forEach(key => deletingTopics.delete(key));
        loadTopicList();
        if (deletedCount > 0) uiHelper.showToastNotification(`已删除 ${deletedCount} 个话题。`, 'success');
        if (firstError) uiHelper.showToastNotification(`部分话题删除失败：${firstError}`, 'error');
    }

    function initializeTopicSortable(itemId, itemType) {
        const topicListUl = document.getElementById('topicList');
        if (!topicListUl) {
            console.warn("[TopicListManager] topicListUl element not found. Skipping Sortable initialization.");
            return;
        }

        if (topicListUl.sortableInstance) {
            topicListUl.sortableInstance.destroy();
        }

        const targetItemId = itemId;
        const targetItemType = itemType;
        const sortGeneration = topicListRenderGeneration;
        topicListUl.sortableInstance = new Sortable(topicListUl, {
            animation: 150,
            draggable: '.topic-item',
            filter: '.topic-position-pinned, .topic-item-editing, .topic-title-edit-wrapper, .topic-title-edit-input, input, textarea, select, button',
            preventOnFilter: false,
            ghostClass: 'sortable-ghost-topic',
            chosenClass: 'sortable-chosen-topic',
            dragClass: 'sortable-drag-topic',
            onStart: async function (evt) {
                draggingTopic = true;
                hideTopicMarkerTooltip();
                virtualView?.setDragging(true);
                // Check original state, store it, and then disable if it was active.
                if (electronAPI?.getSelectionListenerStatus) {
                    wasSelectionListenerActive = await electronAPI.getSelectionListenerStatus();
                    if (wasSelectionListenerActive) {
                        electronAPI.toggleSelectionListener(false);
                    }
                }
            },
            onEnd: async function (evt) {
                // Re-enable selection hook only if it was active before the drag.
                if (electronAPI?.toggleSelectionListener) {
                    if (wasSelectionListenerActive) {
                        electronAPI.toggleSelectionListener(true);
                    }
                    wasSelectionListenerActive = false; // Reset state
                }

                // The DOM contains only a window. Move the dragged topic in the
                // complete model; never persist spacers or a truncated catalog.
                if (sortGeneration !== topicListRenderGeneration ||
                    currentSelectedItemRef.get()?.id !== targetItemId ||
                    currentSelectedItemRef.get()?.type !== targetItemType) return;
                const movedId = evt.item?.dataset.topicId;
                draggingTopic = false;
                const oldIndex = displayedTopics.findIndex(topic => topic.id === movedId);
                if (oldIndex < 0) { virtualView?.setDragging(false); return; }
                const nextId = evt.item.nextElementSibling?.dataset.topicId;
                const previousId = evt.item.previousElementSibling?.dataset.topicId;
                let reordered = displayedTopics.filter(topic => topic.id !== movedId);
                let insertion = nextId ? reordered.findIndex(topic => topic.id === nextId) : -1;
                if (insertion < 0 && previousId) insertion = reordered.findIndex(topic => topic.id === previousId) + 1;
                if (insertion < 0) insertion = oldIndex;
                if (insertion === oldIndex) {
                    virtualView?.setDragging(false);
                    if (activityDuringDrag || snapshotDirty) void loadTopicList();
                    return;
                }
                reordered.splice(insertion, 0, displayedTopics[oldIndex]);
                reordered = keepPinnedPositions(reordered);
                if (reordered.every((topic, i) => topic === displayedTopics[i])) {
                    virtualView?.setDragging(false);
                    if (activityDuringDrag || snapshotDirty) void loadTopicList();
                    return;
                }
                const priorMode = topicSortMode;
                const manualKey = 'vcp.topicManual.' + targetItemType + ':' + targetItemId;
                const previousPreference = readSortPreference(manualKey);
                writeSortPreference(manualKey, '1');
                topicSortMode = 'manual';
                syncSortBell();
                activityDuringDrag = false;
                const ordinary = reordered.filter(topic => !pinnedPositions.has(topic.id));
                let offset = 0;
                availableTopics = availableTopics.map(topic => pinnedPositions.has(topic.id) ? topic : ordinary[offset++]);
                displayedTopics.splice(0, displayedTopics.length, ...reordered);
                if (currentItemConfig) currentItemConfig.topics = availableTopics;
                const orderedTopicIds = availableTopics.map(topic => topic.id);
                virtualView?.setDragging(false);
                try {
                    let result;
                    if (targetItemType === 'agent') {
                        result = await electronAPI.saveTopicOrder(targetItemId, orderedTopicIds);
                    } else if (targetItemType === 'group') {
                        result = await electronAPI.saveGroupTopicOrder(targetItemId, orderedTopicIds);
                    }

                    if (!result?.success) throw new Error(result?.error || '未知错误');
                    publishLibrarySort();
                } catch (error) {
                    if (sortGeneration === topicListRenderGeneration && topicSortMode === 'manual') {
                        writeSortPreference(manualKey, previousPreference);
                        topicSortMode = priorMode;
                        syncSortBell();
                        void loadTopicList();
                    }
                    console.error('Failed to save topic order:', error);
                    uiHelper.showToastNotification(`保存话题顺序失败：${error.message}`, 'error');
                }
            }
        });
    }

    let markerOpenRequest = 0;
    function showTopicContextMenu(event, topicItemElement, itemFullConfig, topic, itemType) {
        // closeContextMenu(); // This function is not available in this module
        closeTopicContextMenu();
        hideTopicMarkerTooltip();

        const menu = document.createElement('div');
        menu.id = 'topicContextMenu';
        menu.classList.add('context-menu');

        // 冻结话题域目标；标题生成允许即时保存，但绝不能跨项目串写。
        const targetItemId = itemFullConfig.id;
        const targetItemType = itemType;
        const targetTopicId = topic.id;
        // "生成话题名" 菜单项：Agent 和 Group 话题均支持
        const regenerateTitleOption = document.createElement('div');
        regenerateTitleOption.classList.add('context-menu-item');
        regenerateTitleOption.innerHTML = `<i class="fas fa-magic"></i> 生成话题名`;
        regenerateTitleOption.onclick = async () => {
            closeTopicContextMenu();
            if (regenerateTitleOption.dataset.loading === 'true') return;

            regenerateTitleOption.dataset.loading = 'true';
            regenerateTitleOption.classList.add('disabled');
            try {
                // 根据话题类型调用对应的 IPC
                const result = targetItemType === 'agent'
                    ? await electronAPI.regenerateAgentTopicTitle(targetItemId, targetTopicId)
                    : await electronAPI.regenerateGroupTopicTitle(targetItemId, targetTopicId);

                if (result?.success && result.newTitle) {
                    // 原话题已保存；离开原项目后不再投影到当前界面，也不误报失败。
                    if (currentSelectedItemRef.get()?.id !== targetItemId ||
                        currentSelectedItemRef.get()?.type !== targetItemType) return;
                    topic.name = result.newTitle;
                    const topicInFullConfig = itemFullConfig.topics?.find(candidate => candidate.id === topic.id);
                    if (topicInFullConfig) topicInFullConfig.name = result.newTitle;

                    const titleDisplayElement = topicItemElement.querySelector('.topic-title-display, .topic-name');
                    if (titleDisplayElement) titleDisplayElement.textContent = result.newTitle;
                    uiHelper.showToastNotification(`话题名已更新为"${result.newTitle}"`, 'success');
                } else {
                    // 失败时不修改 topic、itemFullConfig 或 DOM，保留旧标题。
                    uiHelper.showToastNotification(`生成话题名失败: ${result?.error || 'AI 未返回有效标题'}`, 'error');
                }
            } catch (error) {
                // 请求异常时同样不触碰旧标题。
                console.error('[TopicListManager] 生成话题名失败:', error);
                uiHelper.showToastNotification(`生成话题名失败: ${error.message}`, 'error');
            } finally {
                regenerateTitleOption.dataset.loading = 'false';
                regenerateTitleOption.classList.remove('disabled');
            }
        };

        const editTitleOption = document.createElement('div');
        editTitleOption.classList.add('context-menu-item');
        editTitleOption.innerHTML = `<i class="fas fa-edit"></i> 编辑话题标题`;
        editTitleOption.onclick = () => {
            closeTopicContextMenu();
            if (topicItemElement.querySelector('.topic-title-edit-wrapper')) return;
            const titleDisplayElement = topicItemElement.querySelector('.topic-title-display');
            if (!titleDisplayElement) return;

            const originalTitle = topic.name;
            topicItemElement.classList.add('topic-item-editing');
            titleDisplayElement.style.display = 'none';

            const inputWrapper = document.createElement('div');
            inputWrapper.classList.add('topic-title-edit-wrapper');
            inputWrapper.style.display = 'flex';
            inputWrapper.style.alignItems = 'center';
            inputWrapper.addEventListener('click', (e) => e.stopPropagation());

            const inputField = document.createElement('input');
            inputField.type = 'text';
            inputField.value = originalTitle;
            inputField.classList.add('topic-title-edit-input');
            inputField.style.flexGrow = '1';
            inputField.onclick = (e) => e.stopPropagation();

            const finishTitleEdit = () => {
                topicItemElement.classList.remove('topic-item-editing');
                titleDisplayElement.style.display = '';
                inputWrapper.replaceWith(titleDisplayElement);
                if (snapshotDirty) void loadTopicList();
            };

            const confirmButton = document.createElement('button');
            confirmButton.type = 'button';
            confirmButton.innerHTML = '✓';
            confirmButton.classList.add('topic-title-edit-confirm');
            confirmButton.onclick = async (e) => {
                e.stopPropagation();
                const newTitle = inputField.value.trim();
                if (newTitle && newTitle !== originalTitle) {
                    let saveResult;
                    if (targetItemType === 'agent') {
                        saveResult = await electronAPI.saveAgentTopicTitle(targetItemId, targetTopicId, newTitle);
                    } else if (targetItemType === 'group') {
                        saveResult = await electronAPI.saveGroupTopicTitle(targetItemId, targetTopicId, newTitle);
                    }
                    if (saveResult && saveResult.success) {
                        topic.name = newTitle;
                        titleDisplayElement.textContent = newTitle;
                        if (itemFullConfig.topics) {
                            const topicInFullConfig = itemFullConfig.topics.find(t => t.id === topic.id);
                            if (topicInFullConfig) topicInFullConfig.name = newTitle;
                        }
                    } else {
                        uiHelper.showToastNotification(`更新话题标题失败: ${saveResult?.error || '未知错误'}`, 'error');
                    }
                }
                finishTitleEdit();
            };

            const cancelButton = document.createElement('button');
            cancelButton.type = 'button';
            cancelButton.innerHTML = '✗';
            cancelButton.classList.add('topic-title-edit-cancel');
            cancelButton.onclick = (e) => {
                e.stopPropagation();
                finishTitleEdit();
            };

            inputWrapper.appendChild(inputField);
            inputWrapper.appendChild(confirmButton);
            inputWrapper.appendChild(cancelButton);
            topicItemElement.insertBefore(inputWrapper, titleDisplayElement.nextSibling);
            inputField.focus();
            inputField.select();

            inputField.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    confirmButton.click();
                } else if (e.key === 'Escape') {
                    cancelButton.click();
                }
            });
        };
        menu.appendChild(editTitleOption);
        menu.appendChild(regenerateTitleOption);

        if (targetItemType === 'agent') {
            const markerOption = document.createElement('div');
            markerOption.classList.add('context-menu-item');
            markerOption.innerHTML = `<i class="fas fa-palette"></i> 颜色标记与备注`;
            markerOption.onclick = async () => {
                closeTopicContextMenu();
                hideTopicMarkerTooltip();
                const request = ++markerOpenRequest;
                const ownsView = () => {
                    const current = currentSelectedItemRef.get();
                    return request === markerOpenRequest && topicListContainer && isTopicSurfaceVisible()
                        && current?.id === targetItemId && current?.type === targetItemType;
                };
                let latestConfig;
                try {
                    [, latestConfig] = await Promise.all([
                        ensureTopicMarkerSettingsLoaded(), electronAPI.getAgentConfig(targetItemId),
                    ]);
                } catch (error) {
                    if (ownsView()) uiHelper?.showToastNotification?.(`无法读取当前 Agent 的话题配置：${error.message}`, 'error');
                    return;
                }
                if (!ownsView()) return;
                const latestTopic = latestConfig?.topics?.find(row => row.id === targetTopicId);
                if (!latestTopic || latestConfig.error) {
                    uiHelper?.showToastNotification?.('无法读取当前话题配置，请刷新列表后重试', 'error');
                    return;
                }
                if (!window.topicMarkerModal?.open) {
                    uiHelper?.showToastNotification?.('话题标记弹窗未就绪', 'error');
                    return;
                }
                window.topicMarkerModal.open({
                    agentId: targetItemId,
                    agentName: latestConfig.name || currentSelectedItemRef.get()?.name || '',
                    topic: latestTopic,
                    markerSettings: topicMarkerSettings,
                    categories: Array.isArray(latestConfig.topicCategories) ? latestConfig.topicCategories : [],
                    onApplyCategory: electronAPI.assignTopicLibraryCategory ? categoryId => electronAPI.assignTopicLibraryCategory({
                        itemType: targetItemType, itemId: targetItemId, topicId: targetTopicId, categoryId,
                    }) : null,
                    electronAPI,
                    uiHelper,
                    onSaved: ({ marker, markerSettings, topics }) => {
                        if (markerSettings) {
                            topicMarkerSettings = normalizeMarkerSettingsLocal(markerSettings);
                            topicMarkerSettingsLoaded = true;
                        }
                        if (marker) {
                            topic.marker = marker;
                        } else {
                            delete topic.marker;
                        }
                        if (Array.isArray(topics)) {
                            itemFullConfig.topics = topics;
                        } else if (Array.isArray(itemFullConfig.topics)) {
                            const targetInConfig = itemFullConfig.topics.find(item => item.id === topic.id);
                            if (targetInConfig) {
                                if (marker) targetInConfig.marker = marker;
                                else delete targetInConfig.marker;
                            }
                        }
                        if (managedItemKey === `${targetItemType}:${targetItemId}`) {
                            if (Array.isArray(topics)) {
                                availableTopics = [...topics];
                            }
                            void loadTopicList();
                        }
                    },
                });
            };
            menu.appendChild(markerOption);
        }

        const copyTopicIdOption = document.createElement('div');
        copyTopicIdOption.classList.add('context-menu-item');
        copyTopicIdOption.innerHTML = `<i class="fas fa-copy"></i> 复制话题ID`;
        copyTopicIdOption.onclick = async () => {
            closeTopicContextMenu();
            const topicId = String(topic.id ?? '');
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(topicId);
                } else {
                    const textarea = document.createElement('textarea');
                    textarea.value = topicId;
                    textarea.style.position = 'fixed';
                    textarea.style.opacity = '0';
                    document.body.appendChild(textarea);
                    textarea.focus();
                    textarea.select();
                    document.execCommand('copy');
                    textarea.remove();
                }
                uiHelper.showToastNotification('已复制话题ID', 'success');
            } catch (error) {
                console.error('[TopicListManager] Failed to copy topic ID:', error);
                uiHelper.showToastNotification(`复制话题ID失败: ${error.message}`, 'error');
            }
        };
        menu.appendChild(copyTopicIdOption);

        const positionOption = document.createElement('div');
        positionOption.className = 'context-menu-item';
        const isPinned = pinnedPositions.has(targetTopicId);
        positionOption.innerHTML = isPinned ? '<i class="fas fa-thumbtack"></i> 取消置顶' :
            '<i class="fas fa-thumbtack"></i> 置顶话题';
        positionOption.onclick = () => {
            closeTopicContextMenu();
            if (managedItemKey !== targetItemType + ':' + targetItemId) return;
            if (isPinned) pinnedPositions.delete(targetTopicId);
            else {
                if (!availableTopics.some(t => t.id === targetTopicId)) return;
                pinnedPositions.set(targetTopicId, [...pinnedPositions.values()].reduce((max, rank) => Math.max(max, rank), -1) + 1);
            }
            writeSortPreference('vcp.topicPins.' + managedItemKey, JSON.stringify([...pinnedPositions]));
            void loadTopicList();
        };
        menu.appendChild(positionOption);

        const pendingOption = document.createElement('div');
        pendingOption.className = 'context-menu-item';
        const isPending = pendingTopics.has(targetTopicId);
        pendingOption.innerHTML = isPending ? '<i class="fas fa-underline"></i> 取消待续' : '<i class="fas fa-underline"></i> 标记为待续';
        pendingOption.onclick = () => {
            closeTopicContextMenu();
            if (managedItemKey !== `${targetItemType}:${targetItemId}` || !availableTopics.some(t => t.id === targetTopicId)) return;
            if (isPending) pendingTopics.delete(targetTopicId);
            else pendingTopics.add(targetTopicId);
            try {
                const key = 'vcp.topicPending.' + managedItemKey;
                if (pendingTopics.size) window.localStorage.setItem(key, JSON.stringify([...pendingTopics]));
                else window.localStorage.removeItem(key);
            } catch { /* Keep state usable in this session. */ }
            void loadTopicList();
        };
        menu.appendChild(pendingOption);

        // Part C: 标记为未读/已读选项（仅 Agent 单聊话题支持持久化未读）
        if (targetItemType === 'agent') {
            const toggleUnreadOption = document.createElement('div');
            toggleUnreadOption.classList.add('context-menu-item');
            const isUnread = topic.unread === true;
            toggleUnreadOption.innerHTML = isUnread
                ? `<i class="fas fa-check"></i> 标记为已读`
                : `<i class="fas fa-envelope"></i> 标记为未读`;
            toggleUnreadOption.onclick = async () => {
                closeTopicContextMenu();
                try {
                    const result = await electronAPI.setTopicUnread(targetItemId, targetTopicId, !isUnread);
                    if (result.success) {
                        const applyUnreadState = (target) => {
                            if (!target) return;
                            target.unread = result.unread;
                            if (result.unreadSource) {
                                target.unreadSource = result.unreadSource;
                            } else {
                                delete target.unreadSource;
                            }
                        };
                        applyUnreadState(topic);
                        if (Array.isArray(itemFullConfig?.topics)) {
                            const nextTopics = itemFullConfig.topics.map(t => {
                                if (t?.id !== targetTopicId) return t;
                                const copy = { ...t };
                                applyUnreadState(copy);
                                return copy;
                            });
                            itemFullConfig.topics = nextTopics;
                            const selectedNow = currentSelectedItemRef.get();
                            if (selectedNow?.type === 'agent' && selectedNow.id === targetItemId) {
                                mainRendererFunctions.updateCurrentItemConfig?.({ ...itemFullConfig, topics: nextTopics });
                            }
                            itemListManager?.updateLoadedItemConfig?.(targetItemId, 'agent', { topics: nextTopics });
                        }
                        uiHelper.showToastNotification(
                            topic.unread ? '已标记为未读' : '已标记为已读',
                            'success'
                        );
                        loadTopicList();
                        if (itemListManager && typeof itemListManager.refreshUnreadCounts === 'function') {
                            itemListManager.refreshUnreadCounts();
                        } else if (itemListManager) {
                            itemListManager.loadItems();
                        }
                    } else {
                        uiHelper.showToastNotification(`操作失败: ${result.error}`, 'error');
                    }
                } catch (error) {
                    uiHelper.showToastNotification(`操作失败: ${error.message}`, 'error');
                }
            };
            menu.appendChild(toggleUnreadOption);
        }

        const deleteTopicPermanentlyOption = document.createElement('div');
        deleteTopicPermanentlyOption.classList.add('context-menu-item', 'danger-item');
        deleteTopicPermanentlyOption.innerHTML = `<i class="fas fa-trash-alt"></i> 删除此话题`;
        deleteTopicPermanentlyOption.onclick = async () => {
            closeTopicContextMenu();

            // 活动 Flowlock Session 仍依赖该话题的历史目录，运行期间禁止删除。
            if (targetItemType === 'agent' && window.flowlockManager?.isTopicLocked?.(targetItemId, targetTopicId)) {
                uiHelper.showToastNotification('该话题正在心流锁中运行，请先停止对应 Agent 的心流锁。', 'warning');
                return;
            }

            const topicMarker = displayedMarker(topic, itemFullConfig, targetItemType);
            if (topicMarker?.deleteProtected === true) {
                uiHelper.showToastNotification(
                    `话题“${topic.name}”已开启防误删保护，请先在“颜色标记与备注”中取消保护勾选后再删除。`,
                    'warning'
                );
                return;
            }

            const hasMarkerWarning = Boolean(
                topicMarker
                && topicMarkerSettings.confirmColoredDelete !== false
                && (topicMarker.color || topicMarker.label || topicMarker.note)
            );

            // 使用自定义确认对话框替代原生 confirm()，避免 Electron 焦点问题
            const confirmed = await uiHelper.showConfirmDialog(
                `确定要永久删除话题 "${topic.name}" 吗？此操作不可撤销。`,
                '删除话题',
                '删除',
                '取消',
                true, // isDanger
                hasMarkerWarning
                    ? {
                        warningTitle: '此话题包含颜色标记或备注信息：',
                        warningItems: [{
                            name: topic.name,
                            color: topicMarker.color,
                            label: topicMarker.label,
                            note: topicMarker.note,
                        }],
                    }
                    : null
            );
            const deleting = deletingKey(targetItemType, targetItemId, targetTopicId);
            if (confirmed && !deletingTopics.has(deleting)) {
                // 先收起这一行再删，没删成重读列表就回来了
                deletingTopics.add(deleting);
                hideDeletingTopics(targetItemType, targetItemId);
                let result;
                try {
                    if (targetItemType === 'agent') {
                        result = await electronAPI.deleteTopic(targetItemId, targetTopicId);
                    } else if (targetItemType === 'group') {
                        result = await electronAPI.deleteGroupTopic(targetItemId, targetTopicId);
                    }
                } catch (error) {
                    result = { success: false, error: error.message };
                }
                deletingTopics.delete(deleting);

                if (result && result.success) {
                    mainRendererFunctions.onTopicsDeleted?.({ itemId: targetItemId, itemType: targetItemType, topicIds: [targetTopicId] });
                    if (currentSelectedItemRef.get()?.id === targetItemId &&
                        currentSelectedItemRef.get()?.type === targetItemType &&
                        currentTopicIdRef.get() === targetTopicId) {
                        mainRendererFunctions.handleTopicDeletion(result.remainingTopics, {
                            id: targetItemId,
                            type: targetItemType,
                            topicId: targetTopicId,
                            fallbackTopicId: itemFullConfig.topics?.find(candidate => candidate.id !== topic.id)?.id || null,
                        });
                    }
                    loadTopicList();
                } else {
                    loadTopicList();
                    uiHelper.showToastNotification(`删除话题 "${topic.name}" 失败: ${result ? result.error : '未知错误'}`, 'error');
                }
            }
        };
        menu.appendChild(deleteTopicPermanentlyOption);

        const exportTopicOption = document.createElement('div');
        exportTopicOption.classList.add('context-menu-item');
        exportTopicOption.innerHTML = `<i class="fas fa-file-export"></i> 导出此话题`;
        exportTopicOption.onclick = () => {
            closeTopicContextMenu();
            handleExportTopic(targetItemId, targetItemType, targetTopicId, topic.name, itemFullConfig);
        };
        menu.appendChild(exportTopicOption);

        const exportFullTopicOption = document.createElement('div');
        exportFullTopicOption.classList.add('context-menu-item');
        exportFullTopicOption.innerHTML = `<i class="fas fa-file-code"></i> 导出此话题(完整)`;
        exportFullTopicOption.onclick = () => {
            closeTopicContextMenu();
            handleExportFullTopic(itemFullConfig, itemType, topic.id, topic.name);
        };
        menu.appendChild(exportFullTopicOption);

        // 智能定位逻辑：先隐藏菜单以测量尺寸
        menu.style.visibility = 'hidden';
        menu.style.position = 'absolute';
        document.body.appendChild(menu);

        // 获取菜单和窗口尺寸
        const menuWidth = menu.offsetWidth;
        const menuHeight = menu.offsetHeight;
        const windowWidth = window.innerWidth;
        const windowHeight = window.innerHeight;

        let top = event.clientY;
        let left = event.clientX;

        // 检查菜单是否会超出窗口底部
        if (top + menuHeight > windowHeight) {
            // 将菜单显示在鼠标上方
            top = event.clientY - menuHeight;
            // 如果上方空间也不够，则贴近顶部
            if (top < 0) top = 5;
        }

        // 检查菜单是否会超出窗口右侧
        if (left + menuWidth > windowWidth) {
            // 将菜单显示在鼠标左侧
            left = event.clientX - menuWidth;
            // 如果左侧空间也不够，则贴近左边
            if (left < 0) left = 5;
        }

        // 应用最终位置并显示菜单
        menu.style.top = `${top}px`;
        menu.style.left = `${left}px`;
        menu.style.visibility = 'visible';
        wireTopicMenuKeyboard(menu, topicItemElement);

        document.addEventListener('click', closeTopicContextMenuOnClickOutside, true);
    }

    function closeTopicContextMenu() {
        const existingMenu = document.getElementById('topicContextMenu');
        if (existingMenu) {
            existingMenu.remove();
            document.removeEventListener('click', closeTopicContextMenuOnClickOutside, true);
        }
    }

    function closeTopicContextMenuOnClickOutside(event) {
        const menu = document.getElementById('topicContextMenu');
        if (menu && !menu.contains(event.target)) {
            closeTopicContextMenu();
        }
    }

    function plainTextFromHtmlBlock(html) {
        // template.content is inert: never mount chat HTML or load its resources for export.
        const template = document.createElement('template');
        template.innerHTML = html;
        const root = template.content;
        root.querySelectorAll('style, script, template, noscript, defs, [hidden]').forEach(node => node.remove());
        root.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
        root.querySelectorAll('div, p, section, article, header, footer, h1, h2, h3, h4, h5, h6, li, tr, svg, svg text')
            .forEach(node => { node.before('\n'); node.after('\n'); });
        root.querySelectorAll('span, b, strong, td, th').forEach(node => node.after(' '));
        return root.textContent.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
    }

    function cleanExportHtmlBlocks(source) {
        const panelTag = /<(?:div|style|svg)\b/i;
        const mediaTag = /<\/?(?:img|audio|video|picture|source|track)\b/i;
        if (!panelTag.test(source) && !mediaTag.test(source)) return source;
        // Only replace block HTML identified by the Markdown lexer. Slice the
        // original so fences, inline code and link definitions stay verbatim.
        const text = source.replace(/\r\n?/g, '\n');
        function cleanTokens(input, tokens) {
            let cursor = 0;
            let copied = 0;
            let output = '';
            for (const token of tokens) {
                const raw = token.raw;
                const start = input.indexOf(raw, cursor);
                if (start < 0) continue;
                cursor = start + raw.length;
                if (!panelTag.test(raw) && !mediaTag.test(raw)) continue;

                let replacement;
                if (token.type === 'html' && token.block) {
                    replacement = plainTextFromHtmlBlock(raw) + (raw.match(/\n+$/)?.[0] || '');
                } else if (token.type === 'html' && /^<\/?(?:img|audio|video|picture|source|track)\b/i.test(raw)) {
                    replacement = '';
                } else if (token.tokens || token.items) {
                    replacement = cleanTokens(raw, token.tokens || token.items);
                } else {
                    continue;
                }
                output += input.slice(copied, start) + replacement;
                copied = cursor;
            }
            return copied ? output + input.slice(copied) : input;
        }
        return cleanTokens(text, window.marked.lexer(text));
    }

    async function handleExportTopic(itemId, itemType, topicId, topicName, config) {
        try {
            const history = await getHistory(itemId, itemType, topicId);
            if (!Array.isArray(history)) throw new Error(history?.error || '无法读取话题历史');

            const entries = [];
            for (const message of history) {
                if (!message || message.role === 'system' || message.isThinking) continue;
                const content = cleanExportHtmlBlocks(getRawMessageContent(message))
                    .replace(/^[ \t]*\[--- VCP元思考链(?::\s*"[^"]*")?\s*---\][ \t]*\r?\n[\s\S]*?^[ \t]*\[--- 元思考链结束 ---\][ \t]*(?:\r?\n|$)/gm, '')
                    .replace(/^[ \t]*<think(?:ing)?>[ \t]*\r?\n[\s\S]*?^[ \t]*<\/think(?:ing)?>[ \t]*(?:\r?\n|$)/gim, '')
                    .trim();
                if (!content) continue;
                const { name } = resolveFullExportAgentInfo(message, config, itemType);
                entries.push(`**${name}**: ${content}\n\n---\n\n`);
            }
            if (!entries.length) {
                uiHelper.showToastNotification('此话题没有可导出的对话内容。', 'info');
                return;
            }

            const result = await electronAPI.exportTopicAsMarkdown({
                topicName,
                markdownContent: `# 话题: ${topicName}\n\n${entries.join('')}`
            });

            if (result.success) {
                uiHelper.showToastNotification(`话题 "${topicName}" 已成功导出到: ${result.path}`);
            } else {
                uiHelper.showToastNotification(`导出话题失败: ${result.error}`, 'error');
            }
        } catch (error) {
            console.error(`[TopicListManager] 导出话题时发生错误:`, error);
            uiHelper.showToastNotification(`导出话题时发生前端错误: ${error.message}`, 'error');
        }
    }

    function getRawMessageContent(message) {
        if (typeof message?.content === 'string') return message.content;
        if (typeof message?.content?.text === 'string') return message.content.text;
        if (Array.isArray(message?.content)) {
            return message.content
                .filter(part => part && part.type === 'text' && typeof part.text === 'string')
                .map(part => part.text)
                .join('\n');
        }
        if (message?.content === null || message?.content === undefined) return '';
        try {
            return JSON.stringify(message.content, null, 2);
        } catch {
            return String(message.content);
        }
    }

    function resolveFullExportAgentInfo(message, itemFullConfig, itemType) {
        if (message.role === 'user') {
            return {
                name: message.name || '用户',
                model: 'N/A'
            };
        }

        if (itemType === 'group') {
            const agentId = message.agentId || message.agentID;
            const member = (itemFullConfig.agents || []).find(agent =>
                agent.id === agentId || agent.agentId === agentId
            );
            const usesUnifiedModel = itemFullConfig.useUnifiedModel === true;
            return {
                name: message.name || member?.name || agentId || 'Assistant',
                model: message.model || message.modelName ||
                    (usesUnifiedModel ? itemFullConfig.unifiedModel : member?.model) ||
                    '未知模型'
            };
        }

        return {
            name: message.name || itemFullConfig.name || itemFullConfig.id || 'Assistant',
            model: message.model || message.modelName || itemFullConfig.model || '未知模型'
        };
    }

    async function handleExportFullTopic(itemFullConfig, itemType, topicId, topicName) {
        console.log(`[TopicListManager] Exporting full raw topic: ${topicName} (ID: ${topicId})`);

        try {
            const history = await getHistory(itemFullConfig.id, itemType, topicId);

            if (!Array.isArray(history)) {
                throw new Error(history?.error || '无法读取话题历史');
            }

            const messages = history.filter(message =>
                message &&
                message.role !== 'system' &&
                message.isThinking !== true
            );

            if (messages.length === 0) {
                uiHelper.showToastNotification('此话题没有可导出的对话内容。', 'info');
                return;
            }

            let exportContent = `# 话题: ${topicName}\n\n`;
            exportContent += `> 导出模式: 完整（保留原始消息内容）\n\n`;

            messages.forEach((message, index) => {
                const { name, model } = resolveFullExportAgentInfo(message, itemFullConfig, itemType);
                const rawContent = getRawMessageContent(message);

                exportContent += `===== 消息 ${index + 1} =====\n`;
                exportContent += `Role: ${message.role || 'unknown'}\n`;
                exportContent += `Agent: ${name}\n`;
                exportContent += `Model: ${model}\n`;
                if (message.timestamp) {
                    exportContent += `Timestamp: ${new Date(message.timestamp).toISOString()}\n`;
                }
                exportContent += `\n${rawContent}\n\n`;
            });

            const result = await electronAPI.exportTopicAsMarkdown({
                topicName: `${topicName}-完整`,
                markdownContent: exportContent
            });

            if (result.success) {
                uiHelper.showToastNotification(`话题 "${topicName}" 已完整导出到: ${result.path}`);
            } else if (result.error !== '用户取消了导出操作。') {
                uiHelper.showToastNotification(`完整导出话题失败: ${result.error}`, 'error');
            }
        } catch (error) {
            console.error('[TopicListManager] 完整导出话题时发生错误:', error);
            uiHelper.showToastNotification(`完整导出话题失败: ${error.message}`, 'error');
        }
    }

    /**
     * 设置鼠标快捷键事件监听器
     */
    function setupMouseShortcuts() {
        const topicsContainer = document.getElementById('tabContentTopics');
        if (!topicsContainer) {
            console.warn('[TopicListManager] 话题容器未找到，跳过鼠标快捷键设置');
            return;
        }

        let lastLeftClickTime = 0;

        // 双击左键：进入设置页面
        addListener(topicsContainer, 'click', (e) => {
            if (isManageMode) return;
            if (e.target.closest('button, input, .topic-item-editing, .topic-title-edit-wrapper, .topics-header-container, .next-ui-topic-manage-panel')) return;
            if (e.button === 0) { // 左键
                const currentTime = Date.now();
                const timeDiff = currentTime - lastLeftClickTime;

                if (timeDiff < 300) { // 双击检测（300ms内）
                    console.log('[TopicListManager] 检测到双击左键，进入设置页面');
                    e.preventDefault();
                    e.stopPropagation();

                    // 切换到设置页面
                    if (uiManager && typeof uiManager.switchToTab === 'function') {
                        uiManager.switchToTab('settings');
                    } else {
                        console.warn('[TopicListManager] uiManager不可用，无法切换到设置页面');
                    }
                }

                lastLeftClickTime = currentTime;
            }
        });

        // 中键点击：返回助手页面
        addListener(topicsContainer, 'auxclick', (e) => {
            if (e.button === 1) { // 中键
                console.log('[TopicListManager] 检测到中键点击，返回助手页面');
                e.preventDefault();
                e.stopPropagation();

                // 切换到助手页面
                if (uiManager && typeof uiManager.switchToTab === 'function') {
                    uiManager.switchToTab('agents');
                    // 重置助手页面的鼠标事件状态，确保双击功能正常工作
                    if (itemListManager && typeof itemListManager.resetMouseEventStates === 'function') {
                        itemListManager.resetMouseEventStates();
                    }
                } else {
                    console.warn('[TopicListManager] uiManager不可用，无法切换到助手页面');
                }
            }
        });

        // 防止中键点击的默认行为
        addListener(topicsContainer, 'mousedown', (e) => {
            if (e.button === 1) { // 中键
                e.preventDefault();
            }
        });

        console.log('[TopicListManager] 鼠标快捷键设置完成');
    }

    function dispose() {
        stopTopicActivity?.();
        stopTopicActivity = null;
        stopAgentTopicsChanged?.();
        stopAgentTopicsChanged = null;
        stopLibraryOwnerChanged?.();
        stopLibraryOwnerChanged = null;
        classificationActivity = null;
        classificationEpoch++;
        stopTopicMarkerSettings?.();
        stopTopicMarkerSettings = null;
        activityTimes.clear();
        if (typeof chatRepositorySubscription === 'function') {
            chatRepositorySubscription();
            chatRepositorySubscription = null;
        }
        surfaceObserver?.disconnect();
        surfaceObserver = null;
        cancelPendingTopicSearch();
        cleanupProgressiveTopicRendering();
        hideTopicMarkerTooltip();
        window.topicMarkerModal?.close?.();
        topicMarkerSettingsLoaded = false;
        topicMarkerSettingsPromise = null;
        topicSummaryCache.clear();
        topicSummaryEpochs.clear();
        clearingLegacyUnreadKeys.clear();
        closeTopicContextMenu();
        selectedTopicIds.clear();
        displayedTopics = [];
        availableTopics = [];
        currentItemConfig = null;
        categoryPanelKey = null;
        categoryFilter.clear();
        document.getElementById('topicCategoryPopover')?.hidePopover?.();
        managedItemKey = '';
        topicListContainer = null;
        listenerOwner = null;
    }

    function openLibrary() {
        const item = currentSelectedItemRef?.get?.();
        electronAPI?.openTopicLibrary?.(item?.id ? { itemType: item.type, itemId: item.id } : null, librarySortPreferences());
    }

    // --- Public API ---
    return {
        init,
        openLibrary,
        loadTopicList,
        setupTopicSearch,
        syncSurfaceVisibility,
        showTopicContextMenu,
        handleExportTopic,
        setupMouseShortcuts,
        updateTopicMessageCount,
        noteTopicActivity: onTopicActivityChanged,
        getTopicMeta,
        markTopicReadInMemory,
        markTopicsReadInMemory,
        dispose
    };
})();
