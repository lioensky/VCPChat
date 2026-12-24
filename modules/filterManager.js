window.filterManager = (() => {
    // --- Private Variables ---
    let _electronAPI;
    let _uiHelper;
    let _globalSettingsRef;
    const FLOATING_MODAL_IDS = ['filterRulesModal', 'filterRuleEditorModal', 'toolAutoApprovalRuleEditorModal'];
    const FLOATING_POS_STORAGE_PREFIX = 'vcp_floating_modal_pos_';
    const FLOATING_SIZE_STORAGE_PREFIX = 'vcp_floating_modal_size_';
    const FLOATING_Z_BASE = 1410;
    const FLOATING_Z_MIN = 1405;
    const FLOATING_Z_MAX = 1489;
    let floatingGlobalListenersBound = false;

    function getFloatingModalIdsSet() {
        return new Set(FLOATING_MODAL_IDS);
    }

    function readSavedFloatingPosition(modalId) {
        try {
            const raw = window.localStorage?.getItem(`${FLOATING_POS_STORAGE_PREFIX}${modalId}`);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (Number.isFinite(parsed?.left) && Number.isFinite(parsed?.top)) {
                return { left: parsed.left, top: parsed.top };
            }
        } catch {
            // Ignore malformed or restricted storage entries
        }
        return null;
    }

    function writeSavedFloatingPosition(modalId, pos) {
        if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) return;
        try {
            window.localStorage?.setItem(
                `${FLOATING_POS_STORAGE_PREFIX}${modalId}`,
                JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) })
            );
        } catch {
            // Ignore storage quota or private mode errors
        }
    }

    function readSavedFloatingSize(modalId) {
        try {
            const raw = window.localStorage?.getItem(`${FLOATING_SIZE_STORAGE_PREFIX}${modalId}`);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (Number.isFinite(parsed?.width) && Number.isFinite(parsed?.height)) {
                return { width: parsed.width, height: parsed.height };
            }
        } catch {
            // Ignore malformed or restricted storage entries
        }
        return null;
    }

    function writeSavedFloatingSize(modalId, size) {
        if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height)) return;
        try {
            window.localStorage?.setItem(
                `${FLOATING_SIZE_STORAGE_PREFIX}${modalId}`,
                JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) })
            );
        } catch {
            // Ignore storage quota or private mode errors
        }
    }

    function clampFloatingSize(width, height) {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const maxWidth = Math.max(240, vw - 16);
        const maxHeight = Math.max(200, vh - 16);
        const minWidth = Math.min(300, maxWidth);
        const minHeight = Math.min(240, maxHeight);
        return {
            width: Math.round(Math.min(Math.max(width, minWidth), maxWidth)),
            height: Math.round(Math.min(Math.max(height, minHeight), maxHeight)),
        };
    }

    function applySavedFloatingSize(modalId) {
        const modal = document.getElementById(modalId);
        const content = modal?.querySelector('.modal-content');
        if (!modal || !content) return;

        let rawSize = readSavedFloatingSize(modalId);
        if (!rawSize && content.classList.contains('has-floating-custom-size')) {
            const w = parseFloat(content.style.width);
            const h = parseFloat(content.style.height);
            if (Number.isFinite(w) && Number.isFinite(h)) {
                rawSize = { width: w, height: h };
            }
        }
        if (!rawSize) return;

        const clamped = clampFloatingSize(rawSize.width, rawSize.height);
        content.classList.add('has-floating-custom-size');
        content.style.width = `${clamped.width}px`;
        content.style.height = `${clamped.height}px`;
    }

    function measureFloatingContentSize(modalId, content) {
        const rect = content.getBoundingClientRect?.() || { width: 0, height: 0 };
        const fallbackWidth = modalId === 'filterRulesModal' ? 760 : 520;
        const fallbackHeight = modalId === 'filterRulesModal' ? 560 : 440;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        return {
            width: rect.width > 0 ? rect.width : (content.offsetWidth || Math.min(fallbackWidth, Math.max(240, vw - 16))),
            height: rect.height > 0 ? rect.height : (content.offsetHeight || Math.min(fallbackHeight, Math.max(200, vh - 16))),
            measured: rect.width > 0 && rect.height > 0,
        };
    }

    function clampFloatingPosition(modalId, left, top, content, sizeOverride = null) {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const { width, height } = sizeOverride || measureFloatingContentSize(modalId, content);

        const minVisibleX = Math.min(140, width);
        const minLeft = -(width - minVisibleX);
        const maxLeft = vw - minVisibleX;

        const minTop = 4;
        const minVisibleHeaderY = Math.min(52, height);
        const maxTop = Math.max(minTop, vh - minVisibleHeaderY);

        return {
            left: Math.round(Math.min(Math.max(left, minLeft), maxLeft)),
            top: Math.round(Math.min(Math.max(top, minTop), maxTop)),
        };
    }

    function getEffectiveFloatingZIndex(modal) {
        const inlineZ = Number.parseInt(modal?.style?.zIndex || '', 10);
        if (Number.isFinite(inlineZ) && inlineZ > 0) return inlineZ;
        const computedZ = Number.parseInt(window.getComputedStyle?.(modal)?.zIndex || '', 10);
        return Number.isFinite(computedZ) && computedZ > 0 ? computedZ : FLOATING_Z_BASE;
    }

    function getOtherActiveFloatingModals(modal) {
        return Array.from(document.querySelectorAll('.modal.modal-floating-nonmodal.active'))
            .filter(node => node && node !== modal);
    }

    function bringFloatingModalToFront(modal) {
        if (!modal || !modal.classList?.contains('modal-floating-nonmodal')) return;
        const currentZ = getEffectiveFloatingZIndex(modal);
        const others = getOtherActiveFloatingModals(modal);
        if (others.length === 0) {
            if (currentZ !== FLOATING_Z_BASE) {
                modal.style.zIndex = String(FLOATING_Z_BASE);
            }
            return;
        }
        const maxOther = others.reduce((highest, node) => Math.max(highest, getEffectiveFloatingZIndex(node)), 0);
        if (currentZ >= FLOATING_Z_BASE && currentZ > maxOther && currentZ <= FLOATING_Z_MAX) return;
        modal.style.zIndex = String(Math.min(FLOATING_Z_MAX, Math.max(FLOATING_Z_BASE, maxOther) + 1));
    }

    function yieldFloatingModalBelow(modal, otherModal) {
        if (!modal || !otherModal || modal === otherModal) return;
        if (!modal.classList?.contains('active') || !modal.classList?.contains('modal-floating-nonmodal')) return;
        const otherZ = getEffectiveFloatingZIndex(otherModal);
        const currentZ = getEffectiveFloatingZIndex(modal);
        if (otherZ > 0 && currentZ >= otherZ) {
            modal.style.zIndex = String(Math.max(FLOATING_Z_MIN, otherZ - 1));
        }
    }

    function yieldManagedFloatingModalsBelow(otherModal) {
        if (!otherModal) return;
        FLOATING_MODAL_IDS.forEach((modalId) => {
            const modal = document.getElementById(modalId);
            if (modal && modal !== otherModal) {
                yieldFloatingModalBelow(modal, otherModal);
            }
        });
    }

    function positionFloatingModal(modalId) {
        const modal = document.getElementById(modalId);
        const content = modal?.querySelector('.modal-content');
        if (!modal || !content || !modal.classList.contains('active')) return;

        const saved = readSavedFloatingPosition(modalId);
        let rawPos = null;
        let usedSavedOrExisting = false;

        if (saved) {
            rawPos = saved;
            usedSavedOrExisting = true;
        } else if (content.dataset.floatingPositioned === 'true') {
            const currentLeft = parseFloat(content.style.left);
            const currentTop = parseFloat(content.style.top);
            if (Number.isFinite(currentLeft) && Number.isFinite(currentTop)) {
                rawPos = { left: currentLeft, top: currentTop };
                usedSavedOrExisting = true;
            }
        }

        const size = measureFloatingContentSize(modalId, content);
        if (!rawPos) {
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;
            let left = (vw - size.width) / 2;
            let top = (vh - size.height) / 2;
            if (modalId !== 'filterRulesModal') {
                const parentModal = document.getElementById('filterRulesModal');
                if (parentModal?.classList.contains('active')) {
                    left += 32;
                    top += 32;
                }
            }
            rawPos = { left, top };
        }

        const clamped = clampFloatingPosition(modalId, rawPos.left, rawPos.top, content, size);
        content.style.left = `${clamped.left}px`;
        content.style.top = `${clamped.top}px`;
        content.dataset.floatingPositioned = 'true';
        if (!usedSavedOrExisting && !size.measured) {
            content.dataset.floatingNeedsMeasureCenter = 'true';
        } else {
            delete content.dataset.floatingNeedsMeasureCenter;
        }
    }

    function bindFloatingModalBehavior(modalId) {
        const modal = document.getElementById(modalId);
        const content = modal?.querySelector('.modal-content');
        if (!modal || !content || modal.dataset.floatingBound === 'true') return;
        modal.dataset.floatingBound = 'true';

        content.addEventListener('pointerdown', () => {
            bringFloatingModalToFront(modal);
        });

        let resizeHandle = content.querySelector(':scope > .floating-resize-handle');
        if (!resizeHandle) {
            resizeHandle = document.createElement('span');
            resizeHandle.className = 'floating-resize-handle';
            resizeHandle.setAttribute('aria-hidden', 'true');
            resizeHandle.title = '拖动调整窗口大小';
            content.appendChild(resizeHandle);
        }

        let resizeState = null;

        const finishResize = (persistSize) => {
            if (!resizeState) return;
            const activeResize = resizeState;
            resizeState = null;
            window.removeEventListener('pointermove', onResizeMove);
            window.removeEventListener('pointerup', onResizeUp);
            window.removeEventListener('pointercancel', onResizeCancel);
            window.removeEventListener('blur', onResizeBlur);
            content.classList.remove('is-floating-resizing');
            try {
                if (typeof resizeHandle.releasePointerCapture === 'function' && activeResize.pointerId !== undefined) {
                    resizeHandle.releasePointerCapture(activeResize.pointerId);
                }
            } catch {
                // Ignore if pointer capture is already released
            }
            if (persistSize) {
                const finalWidth = parseFloat(content.style.width);
                const finalHeight = parseFloat(content.style.height);
                if (Number.isFinite(finalWidth) && Number.isFinite(finalHeight)) {
                    writeSavedFloatingSize(modalId, { width: finalWidth, height: finalHeight });
                }
                if (activeResize.positionShifted) {
                    const finalLeft = parseFloat(content.style.left);
                    const finalTop = parseFloat(content.style.top);
                    if (Number.isFinite(finalLeft) && Number.isFinite(finalTop)) {
                        writeSavedFloatingPosition(modalId, { left: finalLeft, top: finalTop });
                    }
                }
            }
        };

        const onResizeMove = (moveEvent) => {
            if (!resizeState) return;
            if (resizeState.pointerId !== undefined && moveEvent.pointerId !== undefined && moveEvent.pointerId !== resizeState.pointerId) {
                return;
            }
            const nextWidth = resizeState.originWidth + (moveEvent.clientX - resizeState.startX);
            const nextHeight = resizeState.originHeight + (moveEvent.clientY - resizeState.startY);
            const clampedSize = clampFloatingSize(nextWidth, nextHeight);
            content.classList.add('has-floating-custom-size');
            content.style.width = `${clampedSize.width}px`;
            content.style.height = `${clampedSize.height}px`;

            const currentLeft = parseFloat(content.style.left);
            const currentTop = parseFloat(content.style.top);
            if (Number.isFinite(currentLeft) && Number.isFinite(currentTop)) {
                const clampedPos = clampFloatingPosition(modalId, currentLeft, currentTop, content, clampedSize);
                if (clampedPos.left !== Math.round(currentLeft) || clampedPos.top !== Math.round(currentTop)) {
                    content.style.left = `${clampedPos.left}px`;
                    content.style.top = `${clampedPos.top}px`;
                    resizeState.positionShifted = true;
                }
            }
        };

        const onResizeUp = (upEvent) => {
            if (!resizeState) return;
            if (resizeState.pointerId !== undefined && upEvent.pointerId !== undefined && upEvent.pointerId !== resizeState.pointerId) {
                return;
            }
            finishResize(true);
        };

        const onResizeCancel = (cancelEvent) => {
            if (!resizeState) return;
            if (resizeState.pointerId !== undefined && cancelEvent.pointerId !== undefined && cancelEvent.pointerId !== resizeState.pointerId) {
                return;
            }
            finishResize(true);
        };

        const onResizeBlur = () => {
            finishResize(true);
        };

        resizeHandle.addEventListener('pointerdown', (event) => {
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            if (event.button !== undefined && event.button !== 0) return;

            event.preventDefault();
            bringFloatingModalToFront(modal);

            const rect = content.getBoundingClientRect?.() || {};
            const measured = measureFloatingContentSize(modalId, content);
            const parsedLeft = parseFloat(content.style.left);
            const parsedTop = parseFloat(content.style.top);
            if (!Number.isFinite(parsedLeft) && Number.isFinite(rect.left)) {
                content.style.left = `${Math.round(rect.left)}px`;
                content.dataset.floatingPositioned = 'true';
            }
            if (!Number.isFinite(parsedTop) && Number.isFinite(rect.top)) {
                content.style.top = `${Math.round(rect.top)}px`;
                content.dataset.floatingPositioned = 'true';
            }
            delete content.dataset.floatingNeedsMeasureCenter;

            resizeState = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                originWidth: measured.width,
                originHeight: measured.height,
                positionShifted: false,
            };

            content.classList.add('is-floating-resizing', 'has-floating-custom-size');
            content.style.width = `${Math.round(measured.width)}px`;
            content.style.height = `${Math.round(measured.height)}px`;

            try {
                if (typeof resizeHandle.setPointerCapture === 'function' && event.pointerId !== undefined) {
                    resizeHandle.setPointerCapture(event.pointerId);
                }
            } catch {
                // Ignore in non-supporting environments
            }

            window.addEventListener('pointermove', onResizeMove);
            window.addEventListener('pointerup', onResizeUp);
            window.addEventListener('pointercancel', onResizeCancel);
            window.addEventListener('blur', onResizeBlur);
        });

        const dragHandle = content.querySelector(':scope > .modal-header, :scope > h2');
        if (!dragHandle) return;

        let dragState = null;

        const finishDrag = (persistPosition) => {
            if (!dragState) return;
            const activeDrag = dragState;
            dragState = null;
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', onPointerUp);
            window.removeEventListener('pointercancel', onPointerCancel);
            window.removeEventListener('blur', onWindowBlur);
            content.classList.remove('is-floating-dragging');
            try {
                if (typeof dragHandle.releasePointerCapture === 'function' && activeDrag.pointerId !== undefined) {
                    dragHandle.releasePointerCapture(activeDrag.pointerId);
                }
            } catch {
                // Ignore if pointer capture is already released
            }
            if (persistPosition) {
                const finalLeft = parseFloat(content.style.left);
                const finalTop = parseFloat(content.style.top);
                if (Number.isFinite(finalLeft) && Number.isFinite(finalTop)) {
                    writeSavedFloatingPosition(modalId, { left: finalLeft, top: finalTop });
                }
            }
        };

        const onPointerMove = (moveEvent) => {
            if (!dragState) return;
            if (dragState.pointerId !== undefined && moveEvent.pointerId !== undefined && moveEvent.pointerId !== dragState.pointerId) {
                return;
            }
            const nextLeft = dragState.originLeft + (moveEvent.clientX - dragState.startX);
            const nextTop = dragState.originTop + (moveEvent.clientY - dragState.startY);
            const clamped = clampFloatingPosition(modalId, nextLeft, nextTop, content);
            content.style.left = `${clamped.left}px`;
            content.style.top = `${clamped.top}px`;
            content.dataset.floatingPositioned = 'true';
            delete content.dataset.floatingNeedsMeasureCenter;
        };

        const onPointerUp = (upEvent) => {
            if (!dragState) return;
            if (dragState.pointerId !== undefined && upEvent.pointerId !== undefined && upEvent.pointerId !== dragState.pointerId) {
                return;
            }
            finishDrag(true);
        };

        const onPointerCancel = (cancelEvent) => {
            if (!dragState) return;
            if (cancelEvent.pointerId !== undefined && cancelEvent.pointerId !== dragState.pointerId) {
                return;
            }
            finishDrag(true);
        };

        const onWindowBlur = () => {
            finishDrag(true);
        };

        dragHandle.addEventListener('pointerdown', (event) => {
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            if (event.button !== undefined && event.button !== 0) return;
            if (event.target?.closest?.('.close-button, button, a, input, select, textarea')) return;

            event.preventDefault();
            bringFloatingModalToFront(modal);

            const rect = content.getBoundingClientRect?.() || {};
            const parsedLeft = parseFloat(content.style.left);
            const parsedTop = parseFloat(content.style.top);
            const originLeft = Number.isFinite(parsedLeft) ? parsedLeft : (Number.isFinite(rect.left) ? rect.left : 0);
            const originTop = Number.isFinite(parsedTop) ? parsedTop : (Number.isFinite(rect.top) ? rect.top : 0);

            dragState = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                originLeft,
                originTop,
            };

            content.classList.add('is-floating-dragging');
            try {
                if (typeof dragHandle.setPointerCapture === 'function' && event.pointerId !== undefined) {
                    dragHandle.setPointerCapture(event.pointerId);
                }
            } catch {
                // Ignore in non-supporting environments
            }

            window.addEventListener('pointermove', onPointerMove);
            window.addEventListener('pointerup', onPointerUp);
            window.addEventListener('pointercancel', onPointerCancel);
            window.addEventListener('blur', onWindowBlur);
        });
    }

    function activateFloatingModal(modalId) {
        if (!getFloatingModalIdsSet().has(modalId)) return;
        const modal = document.getElementById(modalId);
        if (!modal) return;
        modal.classList.add('modal-floating-nonmodal');
        bindFloatingModalBehavior(modalId);
        bringFloatingModalToFront(modal);
        applySavedFloatingSize(modalId);
        positionFloatingModal(modalId);

        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => {
                const activeModal = document.getElementById(modalId);
                const content = activeModal?.querySelector('.modal-content');
                if (!activeModal?.classList.contains('active') || !content) return;
                if (content.classList.contains('is-floating-dragging') || content.classList.contains('is-floating-resizing')) return;
                if (content.dataset.floatingNeedsMeasureCenter === 'true') {
                    delete content.dataset.floatingPositioned;
                }
                applySavedFloatingSize(modalId);
                positionFloatingModal(modalId);
            });
        }
    }

    function ensureFloatingModalGlobalListeners() {
        if (floatingGlobalListenersBound) return;
        floatingGlobalListenersBound = true;

        document.addEventListener('modal-visibility-changed', (event) => {
            const { modalId, active } = event.detail || {};
            if (!modalId || !active) return;
            if (getFloatingModalIdsSet().has(modalId)) {
                activateFloatingModal(modalId);
                return;
            }
            queueMicrotask(() => {
                const other = document.getElementById(modalId);
                if (other?.classList?.contains('modal-floating-nonmodal') && other.classList.contains('active')) {
                    yieldManagedFloatingModalsBelow(other);
                }
            });
        });

        document.addEventListener('pointerdown', (event) => {
            const other = event.target?.closest?.('.modal.modal-floating-nonmodal.active');
            if (!other) return;
            yieldManagedFloatingModalsBelow(other);
        });

        window.addEventListener('resize', () => {
            FLOATING_MODAL_IDS.forEach((modalId) => {
                const modal = document.getElementById(modalId);
                if (modal?.classList.contains('active')) {
                    applySavedFloatingSize(modalId);
                    positionFloatingModal(modalId);
                }
            });
        });
    }
    const stateChannel = window.VCPStateChannels?.create('notification-filter', Object.freeze({
        ready: false, enabled: false, ruleCount: 0
    })) || null;

    // --- Helper Functions to access refs ---
    // VCPLog 订阅早于 renderer 主初始化挂载。初始化窗口内过滤查询必须
    // fail-open（不过滤、不自动审批），不能因 settings ref 尚未注入而中断消费者。
    const getGlobalSettings = () => _globalSettingsRef?.get?.() || {};
    const setGlobalSettings = (newSettings) => {
        if (!_globalSettingsRef?.set) {
            throw new Error('FilterManager settings are not initialized');
        }
        return _globalSettingsRef.set(newSettings);
    };
    const saveSettingsPatch = patch => _electronAPI.saveSettings({
        __vcpSettingsOps: Object.entries(patch || {}).map(([key, value]) => ({ op: 'set', path: [key], value })),
    });

    function publishFilterState(source = 'filter-manager') {
        const settings = _globalSettingsRef ? getGlobalSettings() : {};
        const state = Object.freeze({
            ready: Boolean(_globalSettingsRef),
            enabled: settings?.filterEnabled === true,
            ruleCount: Array.isArray(settings?.filterRules) ? settings.filterRules.filter(rule => rule.enabled).length : 0,
        });
        stateChannel?.publish(state, {
            source,
            equals: (left, right) => left?.ready === right.ready
                && left?.enabled === right.enabled
                && left?.ruleCount === right.ruleCount,
        });
        window.dispatchEvent(new CustomEvent('notification-filter-changed', { detail: state }));
        return state;
    }

    /**
     * 过滤规则数据结构
     * @typedef {Object} FilterRule
     * @property {string} id - 规则唯一标识符
     * @property {string} name - 规则名称
     * @property {string} type - 规则类型：'whitelist'
     * @property {string} pattern - 匹配模式（正则表达式字符串）
     * @property {string[]} matchPositions - 匹配位置：['start', 'end', 'contain']
     * @property {number} duration - 消息停留时间（秒），0表示立即消失
     * @property {boolean} durationInfinite - 是否永久显示
     * @property {boolean} enabled - 是否启用此规则
     * @property {number} order - 规则顺序（数字越小优先级越高）
     */

    /**
     * 打开过滤规则设置模态框
     */
    function openFilterRulesModal() {
        _uiHelper.openModal('filterRulesModal');
        
        const modal = document.getElementById('filterRulesModal');
        if (!modal) {
            console.error("[FilterManager] Modal elements not found even after openModal!");
            return;
        }
        activateFloatingModal('filterRulesModal');

        bindNotificationCollapseSettings();
        // 更新状态显示
        updateFilterStatusDisplay();
        updateToolAutoApprovalStatusDisplay();

        // 渲染规则列表
        renderFilterRulesList();
        renderToolAutoApprovalRulesList();
    }

    /**
     * 更新过滤状态显示
     */
    function updateFilterStatusDisplay() {
        const statusElement = document.getElementById('filterStatus');
        if (!statusElement) return;

        const settings = getGlobalSettings();
        const isEnabled = settings.filterEnabled;
        const ruleCount = settings.filterRules.filter(rule => rule.enabled).length;

        if (isEnabled) {
            statusElement.textContent = `已启用 - ${ruleCount}条活跃规则`;
            statusElement.style.color = 'var(--success-color, #28a745)';
        } else {
            statusElement.textContent = '已禁用';
            statusElement.style.color = 'var(--text-secondary)';
        }
    }

    /**
     * 更新工具自动审批状态显示
     */
    function updateToolAutoApprovalStatusDisplay() {
        const statusElement = document.getElementById('toolAutoApprovalStatus');
        if (!statusElement) return;

        const settings = getGlobalSettings();
        const rules = Array.isArray(settings.toolAutoApprovalRules) ? settings.toolAutoApprovalRules : [];
        const isEnabled = settings.toolAutoApprovalEnabled === true;
        const ruleCount = rules.filter(rule => rule.enabled).length;

        if (isEnabled) {
            statusElement.textContent = `已启用 - ${ruleCount}条默认允许规则`;
            statusElement.style.color = 'var(--success-color, #28a745)';
        } else {
            statusElement.textContent = '已禁用';
            statusElement.style.color = 'var(--text-secondary)';
        }
    }

    function normalizeToolAutoApprovalRules(settings) {
        if (!Array.isArray(settings.toolAutoApprovalRules)) {
            settings.toolAutoApprovalRules = [];
        }
        if (typeof settings.toolAutoApprovalEnabled !== 'boolean') {
            settings.toolAutoApprovalEnabled = false;
        }
        return settings;
    }

    function isFilterEnabled() {
        return _globalSettingsRef?.get?.()?.filterEnabled === true;
    }

    async function toggleFilterMode(forceEnabled) {
        const settings = getGlobalSettings();
        const previousValue = settings.filterEnabled === true;
        const isActive = typeof forceEnabled === 'boolean' ? forceEnabled : !previousValue;
        settings.filterEnabled = isActive;
        setGlobalSettings(settings);
        localStorage.setItem('filterEnabled', isActive.toString());

        try {
            const result = await saveSettingsPatch({ filterEnabled: isActive });
            if (!result?.success) throw new Error(result?.error || '未知错误');
            updateFilterStatusDisplay();
            _uiHelper.showToastNotification(`过滤模式已${isActive ? '开启' : '关闭'}`, 'info');
            publishFilterState('toggle-committed');
            return { success: true, enabled: isActive };
        } catch (error) {
            settings.filterEnabled = previousValue;
            setGlobalSettings(settings);
            localStorage.setItem('filterEnabled', previousValue.toString());
            _uiHelper.showToastNotification(`设置过滤模式失败: ${error.message}`, 'error');
            publishFilterState('toggle-rollback');
            return { success: false, enabled: previousValue, error: error.message };
        }
    }

    /**
     * 渲染过滤规则列表
     */
    function renderFilterRulesList() {
        const rulesList = document.getElementById('filterRulesList');
        if (!rulesList) return;
        
        rulesList.innerHTML = '';
        const settings = getGlobalSettings();

        if (settings.filterRules.length === 0) {
            rulesList.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 20px;">暂无过滤规则，点击上方按钮添加规则</div>';
            return;
        }

        // 按顺序排序规则
        const sortedRules = [...settings.filterRules].sort((a, b) => a.order - b.order);

        sortedRules.forEach(rule => {
            const ruleElement = createFilterRuleElement(rule);
            rulesList.appendChild(ruleElement);
        });
    }

    /**
     * 创建过滤规则元素
     * @param {FilterRule} rule
     */
    function createFilterRuleElement(rule) {
        const ruleDiv = document.createElement('div');
        ruleDiv.className = `filter-rule-item ${rule.enabled ? 'enabled' : 'disabled'}`;
        ruleDiv.dataset.ruleId = rule.id;

        const ruleHeader = document.createElement('div');
        ruleHeader.className = 'filter-rule-header';

        const ruleTitle = document.createElement('div');
        ruleTitle.className = 'filter-rule-title';
        ruleTitle.innerHTML = `
            <strong>${rule.name}</strong>
            <span class="rule-type ${rule.type}">白名单</span>
        `;

        const ruleActions = document.createElement('div');
        ruleActions.className = 'filter-rule-actions';

        const editBtn = document.createElement('button');
        editBtn.className = 'small-button';
        editBtn.textContent = '编辑';
        editBtn.onclick = () => editFilterRule(rule.id);

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'small-button danger-button';
        deleteBtn.textContent = '删除';
        deleteBtn.onclick = () => deleteFilterRule(rule.id);

        const toggleBtn = document.createElement('button');
        toggleBtn.className = `small-button ${rule.enabled ? 'success-button' : 'secondary-button'}`;
        toggleBtn.textContent = rule.enabled ? '启用' : '禁用';
        toggleBtn.onclick = () => toggleFilterRule(rule.id);

        ruleActions.appendChild(editBtn);
        ruleActions.appendChild(deleteBtn);
        ruleActions.appendChild(toggleBtn);

        ruleHeader.appendChild(ruleTitle);
        ruleHeader.appendChild(ruleActions);

        const ruleDetails = document.createElement('div');
        ruleDetails.className = 'filter-rule-details';
        ruleDetails.innerHTML = `
            <div class="rule-pattern">匹配模式: ${rule.pattern}</div>
            <div class="rule-positions">匹配位置: ${rule.matchPositions.join(', ')}</div>
            <div class="rule-duration">停留时间: ${rule.durationInfinite ? '永久' : rule.duration + '秒'}</div>
        `;

        ruleDiv.appendChild(ruleHeader);
        ruleDiv.appendChild(ruleDetails);

        return ruleDiv;
    }

    /**
     * 添加新的过滤规则
     */
    function addFilterRule() {
        openFilterRuleEditor();
    }

    /**
     * 编辑过滤规则
     * @param {string} ruleId
     */
    function editFilterRule(ruleId) {
        const rule = getGlobalSettings().filterRules.find(r => r.id === ruleId);
        if (rule) {
            openFilterRuleEditor(rule);
        }
    }

    /**
     * 删除过滤规则
     * @param {string} ruleId
     */
    async function deleteFilterRule(ruleId) {
        if (await _uiHelper.showConfirmDialog('确定要删除这条过滤规则吗？', '删除确认', '删除', '取消', true)) {
            const settings = getGlobalSettings();
            settings.filterRules = settings.filterRules.filter(r => r.id !== ruleId);
            setGlobalSettings(settings);
            await saveFilterSettings();
            renderFilterRulesList();
            updateFilterStatusDisplay();
        }
    }

    /**
     * 切换过滤规则启用状态
     * @param {string} ruleId
     */
    async function toggleFilterRule(ruleId) {
        const settings = getGlobalSettings();
        const rule = settings.filterRules.find(r => r.id === ruleId);
        if (rule) {
            rule.enabled = !rule.enabled;
            setGlobalSettings(settings);
            await saveFilterSettings();
            renderFilterRulesList();
            updateFilterStatusDisplay();
        }
    }

    /**
     * 打开过滤规则编辑器
     * @param {FilterRule|null} ruleToEdit
     */
    function openFilterRuleEditor(ruleToEdit = null) {
        _uiHelper.openModal('filterRuleEditorModal');
        
        const modal = document.getElementById('filterRuleEditorModal');
        const form = document.getElementById('filterRuleEditorForm');
        const title = document.getElementById('filterRuleEditorTitle');

        if (ruleToEdit) {
            title.textContent = '编辑过滤规则';
            document.getElementById('editingFilterRuleId').value = ruleToEdit.id;
            document.getElementById('filterRuleName').value = ruleToEdit.name;
            document.querySelector(`input[name="ruleType"][value="whitelist"]`).checked = true;
            document.getElementById('filterRulePattern').value = ruleToEdit.pattern;

            document.querySelectorAll('input[name="matchPosition"]').forEach(checkbox => {
                checkbox.checked = ruleToEdit.matchPositions.includes(checkbox.value);
            });

            document.getElementById('filterRuleDuration').value = ruleToEdit.duration;
            document.getElementById('filterRuleDurationInfinite').checked = ruleToEdit.durationInfinite;
            document.getElementById('filterRuleEnabled').checked = ruleToEdit.enabled;
        } else {
            title.textContent = '添加过滤规则';
            document.getElementById('editingFilterRuleId').value = '';
            form.reset();
            document.querySelector('input[name="ruleType"][value="whitelist"]').checked = true;
            document.getElementById('filterRuleDuration').value = 7;
            document.getElementById('filterRuleDurationInfinite').checked = false;
            document.getElementById('filterRuleEnabled').checked = true;
        }
        activateFloatingModal('filterRuleEditorModal');
    }

    /**
     * 保存过滤规则
     */
    async function saveFilterRule() {
        const form = document.getElementById('filterRuleEditorForm');
        const ruleId = document.getElementById('editingFilterRuleId').value;
        const settings = getGlobalSettings();

        const ruleData = {
            name: document.getElementById('filterRuleName').value.trim(),
            type: 'whitelist',
            pattern: document.getElementById('filterRulePattern').value.trim(),
            matchPositions: Array.from(document.querySelectorAll('input[name="matchPosition"]:checked')).map(cb => cb.value),
            duration: parseInt(document.getElementById('filterRuleDuration').value) || 0,
            durationInfinite: document.getElementById('filterRuleDurationInfinite').checked,
            enabled: document.getElementById('filterRuleEnabled').checked,
            order: ruleId ? settings.filterRules.find(r => r.id === ruleId)?.order : Date.now()
        };

        if (!ruleData.name || !ruleData.pattern || ruleData.matchPositions.length === 0) {
            _uiHelper.showToastNotification('请填写所有必填字段', 'error');
            return;
        }
        if (ruleData.duration < 0 || ruleData.duration > 300) {
            _uiHelper.showToastNotification('停留时间必须在0到300秒之间', 'error');
            return;
        }

        if (ruleId) {
            const ruleIndex = settings.filterRules.findIndex(r => r.id === ruleId);
            if (ruleIndex !== -1) {
                settings.filterRules[ruleIndex] = { ...settings.filterRules[ruleIndex], ...ruleData };
            }
        } else {
            const newRule = {
                id: `rule_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                ...ruleData
            };
            settings.filterRules.push(newRule);
        }
        
        setGlobalSettings(settings);
        await saveFilterSettings();
        _uiHelper.closeModal('filterRuleEditorModal');
        renderFilterRulesList();
        updateFilterStatusDisplay();
    }

    function renderToolAutoApprovalRulesList() {
        const rulesList = document.getElementById('toolAutoApprovalRulesList');
        if (!rulesList) return;

        rulesList.innerHTML = '';
        const settings = normalizeToolAutoApprovalRules(getGlobalSettings());

        if (settings.toolAutoApprovalRules.length === 0) {
            rulesList.innerHTML = '<div style="text-align: center; color: var(--text-secondary); padding: 20px;">暂无默认允许工具规则，点击上方按钮添加规则</div>';
            return;
        }

        const sortedRules = [...settings.toolAutoApprovalRules].sort((a, b) => a.order - b.order);
        sortedRules.forEach(rule => {
            rulesList.appendChild(createToolAutoApprovalRuleElement(rule));
        });
    }

    function createToolAutoApprovalRuleElement(rule) {
        const ruleDiv = document.createElement('div');
        ruleDiv.className = `filter-rule-item ${rule.enabled ? 'enabled' : 'disabled'}`;
        ruleDiv.dataset.ruleId = rule.id;

        const ruleHeader = document.createElement('div');
        ruleHeader.className = 'filter-rule-header';

        const ruleTitle = document.createElement('div');
        ruleTitle.className = 'filter-rule-title';
        ruleTitle.innerHTML = `
            <strong>${rule.name}</strong>
            <span class="rule-type whitelist">默认允许</span>
        `;

        const ruleActions = document.createElement('div');
        ruleActions.className = 'filter-rule-actions';

        const editBtn = document.createElement('button');
        editBtn.className = 'small-button';
        editBtn.textContent = '编辑';
        editBtn.onclick = () => openToolAutoApprovalRuleEditor(rule);

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'small-button danger-button';
        deleteBtn.textContent = '删除';
        deleteBtn.onclick = () => deleteToolAutoApprovalRule(rule.id);

        const toggleBtn = document.createElement('button');
        toggleBtn.className = `small-button ${rule.enabled ? 'success-button' : 'secondary-button'}`;
        toggleBtn.textContent = rule.enabled ? '启用' : '禁用';
        toggleBtn.onclick = () => toggleToolAutoApprovalRule(rule.id);

        ruleActions.appendChild(editBtn);
        ruleActions.appendChild(deleteBtn);
        ruleActions.appendChild(toggleBtn);

        ruleHeader.appendChild(ruleTitle);
        ruleHeader.appendChild(ruleActions);

        const ruleDetails = document.createElement('div');
        ruleDetails.className = 'filter-rule-details';
        ruleDetails.innerHTML = `
            <div class="rule-pattern">工具名称匹配: ${rule.toolPattern}</div>
            <div class="rule-positions">匹配方式: ${formatToolPatternMode(rule.matchMode)}</div>
            <div class="rule-duration">说明: ${rule.description || '无'}</div>
        `;

        ruleDiv.appendChild(ruleHeader);
        ruleDiv.appendChild(ruleDetails);

        return ruleDiv;
    }

    function formatToolPatternMode(mode) {
        if (mode === 'exact') return '完全匹配';
        if (mode === 'regex') return '正则表达式';
        return '包含关键字';
    }

    function addToolAutoApprovalRule() {
        openToolAutoApprovalRuleEditor();
    }

    function openToolAutoApprovalRuleEditor(ruleToEdit = null) {
        _uiHelper.openModal('toolAutoApprovalRuleEditorModal');
        activateFloatingModal('toolAutoApprovalRuleEditorModal');

        const form = document.getElementById('toolAutoApprovalRuleEditorForm');
        const title = document.getElementById('toolAutoApprovalRuleEditorTitle');
        if (!form || !title) return;

        if (ruleToEdit) {
            title.textContent = '编辑默认允许工具';
            document.getElementById('editingToolAutoApprovalRuleId').value = ruleToEdit.id;
            document.getElementById('toolAutoApprovalRuleName').value = ruleToEdit.name || '';
            document.getElementById('toolAutoApprovalPattern').value = ruleToEdit.toolPattern || '';
            document.getElementById('toolAutoApprovalMatchMode').value = ruleToEdit.matchMode || 'contain';
            document.getElementById('toolAutoApprovalDescription').value = ruleToEdit.description || '';
            document.getElementById('toolAutoApprovalRuleEnabled').checked = ruleToEdit.enabled !== false;
        } else {
            title.textContent = '添加默认允许工具';
            document.getElementById('editingToolAutoApprovalRuleId').value = '';
            form.reset();
            document.getElementById('toolAutoApprovalMatchMode').value = 'contain';
            document.getElementById('toolAutoApprovalRuleEnabled').checked = true;
        }
    }

    async function saveToolAutoApprovalRule() {
        const ruleId = document.getElementById('editingToolAutoApprovalRuleId').value;
        const settings = normalizeToolAutoApprovalRules(getGlobalSettings());

        const ruleData = {
            name: document.getElementById('toolAutoApprovalRuleName').value.trim(),
            toolPattern: document.getElementById('toolAutoApprovalPattern').value.trim(),
            matchMode: document.getElementById('toolAutoApprovalMatchMode').value,
            description: document.getElementById('toolAutoApprovalDescription').value.trim(),
            enabled: document.getElementById('toolAutoApprovalRuleEnabled').checked,
            order: ruleId ? settings.toolAutoApprovalRules.find(r => r.id === ruleId)?.order : Date.now()
        };

        if (!ruleData.name || !ruleData.toolPattern) {
            _uiHelper.showToastNotification('请填写规则名称和工具名称匹配条件', 'error');
            return;
        }

        if (ruleData.matchMode === 'regex') {
            try {
                new RegExp(ruleData.toolPattern);
            } catch (error) {
                _uiHelper.showToastNotification(`正则表达式无效: ${error.message}`, 'error');
                return;
            }
        }

        if (ruleId) {
            const ruleIndex = settings.toolAutoApprovalRules.findIndex(r => r.id === ruleId);
            if (ruleIndex !== -1) {
                settings.toolAutoApprovalRules[ruleIndex] = { ...settings.toolAutoApprovalRules[ruleIndex], ...ruleData };
            }
        } else {
            settings.toolAutoApprovalRules.push({
                id: `auto_approval_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                ...ruleData
            });
        }

        setGlobalSettings(settings);
        await saveFilterSettings();
        _uiHelper.closeModal('toolAutoApprovalRuleEditorModal');
        renderToolAutoApprovalRulesList();
        updateToolAutoApprovalStatusDisplay();
    }

    async function deleteToolAutoApprovalRule(ruleId) {
        if (await _uiHelper.showConfirmDialog('确定要删除这条默认允许工具规则吗？', '删除确认', '删除', '取消', true)) {
            const settings = normalizeToolAutoApprovalRules(getGlobalSettings());
            settings.toolAutoApprovalRules = settings.toolAutoApprovalRules.filter(r => r.id !== ruleId);
            setGlobalSettings(settings);
            await saveFilterSettings();
            renderToolAutoApprovalRulesList();
            updateToolAutoApprovalStatusDisplay();
        }
    }

    async function toggleToolAutoApprovalRule(ruleId) {
        const settings = normalizeToolAutoApprovalRules(getGlobalSettings());
        const rule = settings.toolAutoApprovalRules.find(r => r.id === ruleId);
        if (rule) {
            rule.enabled = !rule.enabled;
            setGlobalSettings(settings);
            await saveFilterSettings();
            renderToolAutoApprovalRulesList();
            updateToolAutoApprovalStatusDisplay();
        }
    }

    /**
     * 保存过滤设置到文件
     */
    async function saveFilterSettings() {
        const settings = normalizeToolAutoApprovalRules(getGlobalSettings());
        try {
            // 默认允许的开关和规则也由这里写盘，漏掉会在重启后变回旧值
            const result = await saveSettingsPatch({
                filterRules: settings.filterRules,
                toolAutoApprovalEnabled: settings.toolAutoApprovalEnabled,
                toolAutoApprovalRules: settings.toolAutoApprovalRules,
            });
            if (!result?.success) throw new Error(result?.error || '未知错误');
        } catch (error) {
            _uiHelper.showToastNotification(`保存过滤设置失败: ${error.message}`, 'error');
            return false;
        }
        publishFilterState('rules-saved');
        return true;
    }

    /**
     * 检查工具审批请求是否命中默认允许规则
     * @param {Object} approvalData
     * @returns {Object|null}
     */
    function checkToolAutoApproval(approvalData) {
        // 自动审批必须 fail-closed：设置能力未就绪时绝不自行批准工具。
        if (!_globalSettingsRef?.get) return null;
        const settings = normalizeToolAutoApprovalRules(getGlobalSettings());
        if (!settings.toolAutoApprovalEnabled || !approvalData) {
            return null;
        }

        const toolName = String(approvalData.toolName || approvalData.tool_name || '').trim();
        if (!toolName) return null;

        for (const rule of settings.toolAutoApprovalRules) {
            if (!rule.enabled) continue;
            const pattern = String(rule.toolPattern || '').trim();
            if (!pattern) continue;

            let matches = false;
            if (rule.matchMode === 'exact') {
                matches = toolName === pattern;
            } else if (rule.matchMode === 'regex') {
                try {
                    matches = new RegExp(pattern).test(toolName);
                } catch (error) {
                    console.warn('[FilterManager] 忽略无效自动审批正则:', pattern, error);
                    matches = false;
                }
            } else {
                matches = toolName.includes(pattern);
            }

            if (matches) {
                return { rule, action: 'approve' };
            }
        }

        return null;
    }

    /**
     * 检查消息是否匹配过滤规则
     * @param {string} messageTitle - 消息标题
     * @returns {Object|null} 匹配的规则，如果过滤未启用则返回null，如果匹配白名单则返回show，否则返回hide
     */
    function checkMessageFilter(messageTitle) {
        // 通知过滤必须 fail-open：初始化期间保留通知，不让日志消费者抛错。
        if (!_globalSettingsRef?.get) return null;
        const settings = getGlobalSettings();
        if (!settings.filterEnabled) {
            return null;
        }

        const rules = Array.isArray(settings.filterRules) ? settings.filterRules : [];
        for (const rule of rules) {
            if (!rule.enabled) continue;

            let matches = false;
            for (const position of rule.matchPositions) {
                if (position === 'contain' && messageTitle.includes(rule.pattern)) {
                    matches = true; break;
                } else if (position === 'start' && messageTitle.startsWith(rule.pattern)) {
                    matches = true; break;
                } else if (position === 'end' && messageTitle.endsWith(rule.pattern)) {
                    matches = true; break;
                }
            }

            if (matches) {
                return {
                    rule: rule,
                    action: 'show',
                    duration: rule.durationInfinite ? 0 : rule.duration
                };
            }
        }

        return {
            rule: null,
            action: 'hide',
            duration: 0
        };
    }

    function getNotificationCollapseSettings() {
        const settings = getGlobalSettings();
        return {
            collapseFloatingNotifications: settings.collapseFloatingNotifications === true,
            collapsePanelNotifications: settings.collapsePanelNotifications === true,
        };
    }

    function bindNotificationCollapseSettings() {
        for (const key of ['collapseFloatingNotifications', 'collapsePanelNotifications']) {
            const checkbox = document.getElementById(key);
            if (!checkbox) continue;
            checkbox.checked = getGlobalSettings()[key] === true;
            checkbox.dispatchEvent(new Event('vcp-uiux-sync', { bubbles: true }));
            if (checkbox.dataset.boundCollapseToggle) continue;
            checkbox.dataset.boundCollapseToggle = 'true';
            checkbox.addEventListener('change', async () => {
                checkbox.disabled = true;
                const previous = getGlobalSettings()[key] === true;
                const value = checkbox.checked;
                try {
                    const result = await saveSettingsPatch({ [key]: value });
                    if (!result?.success) throw new Error(result?.error || '保存失败');
                    setGlobalSettings({ ...getGlobalSettings(), [key]: value });
                    window.notificationRenderer?.refreshNotificationCollapse?.();
                } catch (error) {
                    checkbox.checked = previous;
                    checkbox.dispatchEvent(new Event('vcp-uiux-sync', { bubbles: true }));
                    _uiHelper.showToastNotification(`保存通知折叠设置失败: ${error.message}`, 'error');
                } finally {
                    checkbox.disabled = false;
                }
            });
        }

    }

    function init(dependencies) {
        _electronAPI = dependencies.electronAPI;
        _uiHelper = dependencies.uiHelper;
        _globalSettingsRef = dependencies.refs.globalSettingsRef;

        normalizeToolAutoApprovalRules(getGlobalSettings());
        publishFilterState('initialized');
        window.notificationRenderer?.refreshNotificationCollapse?.();
        ensureFloatingModalGlobalListeners();

        // 🟢 监听模态框就绪事件，动态绑定延迟加载的元素
        document.addEventListener('modal-ready', (e) => {
            const { modalId } = e.detail;
            if (modalId === 'filterRulesModal') {
                bindNotificationCollapseSettings();
                const toolAutoApprovalEnabledCheckbox = document.getElementById('toolAutoApprovalEnabled');
                if (toolAutoApprovalEnabledCheckbox && !toolAutoApprovalEnabledCheckbox.dataset.boundAutoApprovalToggle) {
                    toolAutoApprovalEnabledCheckbox.checked = getGlobalSettings().toolAutoApprovalEnabled === true;
                    toolAutoApprovalEnabledCheckbox.addEventListener('change', async () => {
                        const enabled = toolAutoApprovalEnabledCheckbox.checked;
                        const previous = getGlobalSettings().toolAutoApprovalEnabled === true;
                        toolAutoApprovalEnabledCheckbox.disabled = true;
                        setGlobalSettings({ ...getGlobalSettings(), toolAutoApprovalEnabled: enabled });
                        const saved = await saveFilterSettings();
                        if (!saved) {
                            setGlobalSettings({ ...getGlobalSettings(), toolAutoApprovalEnabled: previous });
                            toolAutoApprovalEnabledCheckbox.checked = previous;
                            toolAutoApprovalEnabledCheckbox.dispatchEvent(new Event('vcp-uiux-sync', { bubbles: true }));
                        }
                        toolAutoApprovalEnabledCheckbox.disabled = false;
                        updateToolAutoApprovalStatusDisplay();
                        if (saved) _uiHelper.showToastNotification(`工具默认允许已${enabled ? '开启' : '关闭'}`, 'info');
                    });
                    toolAutoApprovalEnabledCheckbox.dataset.boundAutoApprovalToggle = 'true';
                }

                const addToolAutoApprovalRuleBtn = document.getElementById('addToolAutoApprovalRuleBtn');
                if (addToolAutoApprovalRuleBtn && !addToolAutoApprovalRuleBtn.dataset.boundAddAutoApprovalRule) {
                    addToolAutoApprovalRuleBtn.addEventListener('click', addToolAutoApprovalRule);
                    addToolAutoApprovalRuleBtn.dataset.boundAddAutoApprovalRule = 'true';
                }

                updateToolAutoApprovalStatusDisplay();
                renderToolAutoApprovalRulesList();

                const addFilterRuleBtn = document.getElementById('addFilterRuleBtn');
                if (addFilterRuleBtn) {
                    addFilterRuleBtn.addEventListener('click', addFilterRule);
                }
                const closeFilterRulesBtn = document.getElementById('closeFilterRulesModal');
                if (closeFilterRulesBtn) {
                    closeFilterRulesBtn.addEventListener('click', () => {
                        _uiHelper.closeModal('filterRulesModal');
                    });
                }
            }
            if (modalId === 'filterRuleEditorModal') {
                const filterRuleEditorForm = document.getElementById('filterRuleEditorForm');
                if (filterRuleEditorForm) {
                    filterRuleEditorForm.addEventListener('submit', (e) => {
                        e.preventDefault();
                        saveFilterRule();
                    });
                }
                const cancelFilterRuleEditorBtn = document.getElementById('cancelFilterRuleEditor');
                if (cancelFilterRuleEditorBtn) {
                    cancelFilterRuleEditorBtn.addEventListener('click', () => {
                        _uiHelper.closeModal('filterRuleEditorModal');
                    });
                }
                const closeFilterRuleEditorBtn = document.getElementById('closeFilterRuleEditorModal');
                if (closeFilterRuleEditorBtn) {
                    closeFilterRuleEditorBtn.addEventListener('click', () => {
                        _uiHelper.closeModal('filterRuleEditorModal');
                    });
                }
            }
            if (modalId === 'toolAutoApprovalRuleEditorModal') {
                const toolAutoApprovalRuleEditorForm = document.getElementById('toolAutoApprovalRuleEditorForm');
                if (toolAutoApprovalRuleEditorForm && !toolAutoApprovalRuleEditorForm.dataset.boundSubmit) {
                    toolAutoApprovalRuleEditorForm.addEventListener('submit', (e) => {
                        e.preventDefault();
                        saveToolAutoApprovalRule();
                    });
                    toolAutoApprovalRuleEditorForm.dataset.boundSubmit = 'true';
                }
                const cancelToolAutoApprovalRuleEditorBtn = document.getElementById('cancelToolAutoApprovalRuleEditor');
                if (cancelToolAutoApprovalRuleEditorBtn) {
                    cancelToolAutoApprovalRuleEditorBtn.addEventListener('click', () => {
                        _uiHelper.closeModal('toolAutoApprovalRuleEditorModal');
                    });
                }
                const closeToolAutoApprovalRuleEditorBtn = document.getElementById('closeToolAutoApprovalRuleEditorModal');
                if (closeToolAutoApprovalRuleEditorBtn) {
                    closeToolAutoApprovalRuleEditorBtn.addEventListener('click', () => {
                        _uiHelper.closeModal('toolAutoApprovalRuleEditorModal');
                    });
                }
            }
        });

        // The canonical notification menu owns the filter toggle entry.
    }

    // --- Public API ---
    return {
        init,
        openFilterRulesModal,
        toggleFilterMode,
        isFilterEnabled,
        getState: () => stateChannel?.get() || publishFilterState('query'),
        subscribe: (listener, options) => stateChannel?.subscribe(listener, options) || (() => false),
        checkMessageFilter,
        getNotificationCollapseSettings,
        checkToolAutoApproval
    };
})();
