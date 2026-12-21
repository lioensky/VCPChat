const DEFAULT_BASE_Z = 1410;
const DEFAULT_MIN_Z = 1405;
const DEFAULT_MAX_Z = 1489;
const DEFAULT_MIN_WIDTH = 560;
const DEFAULT_MIN_HEIGHT = 360;
const MIN_VISIBLE_X = 140;
const MIN_VISIBLE_Y = 48;
const VIEWPORT_MARGIN = 8;

const INTERACTIVE_EXCLUDE_SELECTOR = [
    'button',
    'input',
    'textarea',
    'select',
    'option',
    'a',
    '[role="button"]',
    '[contenteditable="true"]',
    '.close-button',
    '.vcp-uiux-settings-close',
    '.vcp-uiux-settings-search',
    '.vcp-uiux-settings-search-button',
    '.vcp-uiux-settings-search-input',
    '.floating-resize-handle',
].join(', ');

const floatingStates = new WeakMap();

function readStorage(storageKey) {
    if (!storageKey) return null;
    try {
        const raw = globalThis.localStorage?.getItem(storageKey);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

function writeStorage(storageKey, value) {
    if (!storageKey) return;
    try {
        globalThis.localStorage?.setItem(storageKey, JSON.stringify(value));
    } catch {
        // Ignore quota / privacy mode storage failures.
    }
}

function getEffectiveZIndex(element) {
    if (!element) return 0;
    const raw = globalThis.getComputedStyle?.(element)?.zIndex;
    const parsed = Number.parseInt(raw || '0', 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function clampPosition(left, top, width) {
    const vw = Math.max(globalThis.innerWidth || 0, 320);
    const vh = Math.max(globalThis.innerHeight || 0, 240);
    const safeWidth = Math.max(width || 0, MIN_VISIBLE_X);
    const minLeft = Math.min(VIEWPORT_MARGIN, vw - Math.min(safeWidth, MIN_VISIBLE_X));
    const maxLeft = Math.max(minLeft, vw - Math.min(safeWidth, MIN_VISIBLE_X));
    const minTop = VIEWPORT_MARGIN;
    const maxTop = Math.max(minTop, vh - MIN_VISIBLE_Y);
    const effectiveMinLeft = vw > safeWidth + VIEWPORT_MARGIN * 2
        ? -(safeWidth - MIN_VISIBLE_X)
        : minLeft;

    return {
        left: Math.round(Math.min(maxLeft, Math.max(effectiveMinLeft, left))),
        top: Math.round(Math.min(maxTop, Math.max(minTop, top))),
    };
}

function clampSize(width, height, left, top, minWidth, minHeight) {
    const vw = Math.max(globalThis.innerWidth || 0, 320);
    const vh = Math.max(globalThis.innerHeight || 0, 240);
    const floorWidth = Math.min(minWidth, Math.max(320, vw - VIEWPORT_MARGIN * 2));
    const floorHeight = Math.min(minHeight, Math.max(240, vh - VIEWPORT_MARGIN * 2));
    const maxWidth = Math.max(floorWidth, vw - Math.max(0, left) - VIEWPORT_MARGIN);
    const maxHeight = Math.max(floorHeight, vh - Math.max(0, top) - VIEWPORT_MARGIN);
    return {
        width: Math.round(Math.min(maxWidth, Math.max(floorWidth, width))),
        height: Math.round(Math.min(maxHeight, Math.max(floorHeight, height))),
    };
}

function ensureStyleElement(modal) {
    let styleEl = modal.querySelector(':scope > style[data-vcp-floating-vars="true"]');
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.setAttribute('data-vcp-floating-vars', 'true');
        modal.prepend(styleEl);
    }
    return styleEl;
}

function ensureResizeHandle(content) {
    if (!content) return null;
    let handle = content.querySelector(':scope > .floating-resize-handle');
    if (!handle) {
        handle = document.createElement('span');
        handle.className = 'floating-resize-handle';
        handle.setAttribute('aria-hidden', 'true');
        handle.title = '拖动调整窗口大小';
        content.append(handle);
    }
    return handle;
}

function renderRuntimeStyles(state) {
    const { modal, styleEl, modalId } = state;
    if (!modal || !styleEl || !modalId) return;
    const content = modal.querySelector(':scope > .modal-content');
    const vars = [`--vcp-fw-z: ${state.zIndex};`];

    const hasPos = isFiniteNumber(state.left) && isFiniteNumber(state.top);
    const hasSize = isFiniteNumber(state.width) && isFiniteNumber(state.height);

    if (content) {
        content.classList.toggle('has-floating-position', hasPos);
        content.classList.toggle('has-floating-custom-size', hasSize);
    }

    if (hasPos) {
        vars.push(`--vcp-fw-left: ${state.left}px;`, `--vcp-fw-top: ${state.top}px;`);
    }
    if (hasSize) {
        vars.push(`--vcp-fw-width: ${state.width}px;`, `--vcp-fw-height: ${state.height}px;`);
    }

    const rules = [
        `#${modalId}.modal-floating-nonmodal { ${vars.join(' ')} z-index: var(--vcp-fw-z, ${state.zIndex}); }`,
    ];
    const panelDecls = [];
    if (hasPos) {
        panelDecls.push('inset: auto;', 'margin: 0;', 'left: var(--vcp-fw-left);', 'top: var(--vcp-fw-top);');
    }
    if (hasSize) {
        panelDecls.push('width: var(--vcp-fw-width);', 'height: var(--vcp-fw-height);');
    }
    if (panelDecls.length) {
        rules.push(`#${modalId}.modal-floating-nonmodal > .modal-content { ${panelDecls.join(' ')} }`);
    }

    styleEl.textContent = rules.join('\n');
}

function persistGeometry(state) {
    const payload = {};
    if (isFiniteNumber(state.left) && isFiniteNumber(state.top)) {
        payload.left = state.left;
        payload.top = state.top;
    }
    if (isFiniteNumber(state.width) && isFiniteNumber(state.height)) {
        payload.width = state.width;
        payload.height = state.height;
    }
    if (Object.keys(payload).length > 0) {
        writeStorage(state.storageKey, payload);
    }
}

function loadSavedGeometry(state) {
    const saved = readStorage(state.storageKey);
    if (!saved) return;
    if (isFiniteNumber(saved.left) && isFiniteNumber(saved.top)) {
        state.left = saved.left;
        state.top = saved.top;
    }
    if (isFiniteNumber(saved.width) && isFiniteNumber(saved.height)) {
        state.width = saved.width;
        state.height = saved.height;
    }
}

function getOtherActiveFloatingModals(modal) {
    return [...document.querySelectorAll('.modal-floating-nonmodal.active')]
        .filter(node => node !== modal);
}

export function attachFloatingWindow(modal, options = {}) {
    if (!modal || !modal.id) return null;
    const existing = floatingStates.get(modal);
    if (existing) {
        existing.sync();
        return existing.api;
    }

    const abortController = new AbortController();
    const { signal } = abortController;
    const minWidth = options.minWidth ?? DEFAULT_MIN_WIDTH;
    const minHeight = options.minHeight ?? DEFAULT_MIN_HEIGHT;
    const baseZ = options.baseZ ?? DEFAULT_BASE_Z;
    const maxZ = options.maxZ ?? DEFAULT_MAX_Z;
    const dragHandleSelector = options.handleSelector
        || options.dragHandleSelector
        || '.vcp-uiux-settings-title-row, .vcp-uiux-settings-header, .modal-content > h2, .modal-content > .modal-header';
    const interactiveExcludeSelector = options.interactiveSelector
        ? `${INTERACTIVE_EXCLUDE_SELECTOR}, ${options.interactiveSelector}`
        : INTERACTIVE_EXCLUDE_SELECTOR;

    const state = {
        modal,
        modalId: modal.id,
        storageKey: options.storageKey || `vcp_floating_modal_${modal.id}`,
        styleEl: ensureStyleElement(modal),
        zIndex: baseZ,
        left: null,
        top: null,
        width: null,
        height: null,
        interaction: null,
        wasActive: modal.classList.contains('active'),
        api: null,
    };

    loadSavedGeometry(state);

    const clampToViewport = ({ persist = false } = {}) => {
        const content = modal.querySelector(':scope > .modal-content');
        if (!content || !modal.classList.contains('active')) return;
        const rect = content.getBoundingClientRect();
        const currentWidth = isFiniteNumber(state.width) ? state.width : rect.width;

        if (isFiniteNumber(state.left) && isFiniteNumber(state.top)) {
            const clampedPos = clampPosition(state.left, state.top, currentWidth);
            state.left = clampedPos.left;
            state.top = clampedPos.top;
        }
        if (isFiniteNumber(state.width) && isFiniteNumber(state.height)) {
            const anchorLeft = isFiniteNumber(state.left) ? state.left : rect.left;
            const anchorTop = isFiniteNumber(state.top) ? state.top : rect.top;
            const clampedSize = clampSize(state.width, state.height, anchorLeft, anchorTop, minWidth, minHeight);
            state.width = clampedSize.width;
            state.height = clampedSize.height;
        }
        renderRuntimeStyles(state);
        if (persist) persistGeometry(state);
    };

    const bringToFront = () => {
        const others = getOtherActiveFloatingModals(modal);
        if (others.length === 0) {
            if (state.zIndex !== baseZ) {
                state.zIndex = baseZ;
                renderRuntimeStyles(state);
            }
            return;
        }
        const maxOther = others.reduce((highest, node) => Math.max(highest, getEffectiveZIndex(node)), 0);
        if (state.zIndex > maxOther) return;
        state.zIndex = Math.min(maxZ, Math.max(baseZ, maxOther) + 1);
        renderRuntimeStyles(state);
    };

    const yieldBelow = otherModal => {
        if (!modal.classList.contains('active') || !otherModal || otherModal === modal) return;
        const otherZ = getEffectiveZIndex(otherModal);
        if (otherZ > 0 && state.zIndex >= otherZ) {
            state.zIndex = Math.max(DEFAULT_MIN_Z, otherZ - 1);
            renderRuntimeStyles(state);
        }
    };

    const endInteraction = ({ commit = true } = {}) => {
        const active = state.interaction;
        if (!active) return;
        state.interaction = null;
        active.content?.classList.remove('is-floating-dragging', 'is-floating-resizing');
        try {
            if (active.pointerId != null && active.captureEl?.hasPointerCapture?.(active.pointerId)) {
                active.captureEl.releasePointerCapture(active.pointerId);
            }
        } catch {
            // Ignore pointer capture release errors on detached nodes.
        }
        if (commit) persistGeometry(state);
    };

    const sync = ({ bringFront = false } = {}) => {
        state.styleEl = ensureStyleElement(modal);
        const content = modal.querySelector(':scope > .modal-content');
        if (content) ensureResizeHandle(content);
        const isActive = modal.classList.contains('active');
        if (isActive && (!state.wasActive || bringFront)) {
            bringToFront();
        }
        state.wasActive = isActive;
        renderRuntimeStyles(state);
        if (isActive) clampToViewport();
    };

    modal.addEventListener('pointerdown', event => {
        if (!modal.classList.contains('active')) return;
        const content = modal.querySelector(':scope > .modal-content');
        if (!content || !content.contains(event.target)) return;

        bringToFront();

        if (event.pointerType === 'mouse' && event.button !== 0) return;

        const resizeHandle = event.target.closest('.floating-resize-handle');
        if (resizeHandle && content.contains(resizeHandle)) {
            event.preventDefault();
            const rect = content.getBoundingClientRect();
            const startLeft = isFiniteNumber(state.left) ? state.left : Math.round(rect.left);
            const startTop = isFiniteNumber(state.top) ? state.top : Math.round(rect.top);

            content.classList.add('is-floating-resizing');
            state.interaction = {
                type: 'resize',
                pointerId: event.pointerId,
                captureEl: resizeHandle,
                content,
                startX: event.clientX,
                startY: event.clientY,
                startLeft,
                startTop,
                startWidth: rect.width,
                startHeight: rect.height,
                moved: false,
            };
            try {
                resizeHandle.setPointerCapture?.(event.pointerId);
            } catch {
                // Fallback to window pointermove/pointerup listeners.
            }
            return;
        }

        const dragZone = event.target.closest(dragHandleSelector);
        if (!dragZone || !content.contains(dragZone)) return;
        const interactive = event.target.closest(interactiveExcludeSelector);
        if (interactive && dragZone.contains(interactive)) return;

        event.preventDefault();
        const rect = content.getBoundingClientRect();
        const startLeft = isFiniteNumber(state.left) ? state.left : Math.round(rect.left);
        const startTop = isFiniteNumber(state.top) ? state.top : Math.round(rect.top);

        content.classList.add('is-floating-dragging');
        state.interaction = {
            type: 'drag',
            pointerId: event.pointerId,
            captureEl: dragZone,
            content,
            startX: event.clientX,
            startY: event.clientY,
            startLeft,
            startTop,
            width: rect.width,
            height: rect.height,
            moved: false,
        };
        try {
            dragZone.setPointerCapture?.(event.pointerId);
        } catch {
            // Fallback to window pointermove/pointerup listeners.
        }
    }, { signal });

    window.addEventListener('pointermove', event => {
        const active = state.interaction;
        if (!active) return;
        if (active.pointerId != null && event.pointerId != null && event.pointerId !== active.pointerId) return;

        const dx = event.clientX - active.startX;
        const dy = event.clientY - active.startY;
        if (!active.moved && dx === 0 && dy === 0) return;
        active.moved = true;

        if (active.type === 'drag') {
            const clamped = clampPosition(active.startLeft + dx, active.startTop + dy, active.width);
            state.left = clamped.left;
            state.top = clamped.top;
            renderRuntimeStyles(state);
        } else if (active.type === 'resize') {
            state.left = active.startLeft;
            state.top = active.startTop;
            const clamped = clampSize(
                active.startWidth + dx,
                active.startHeight + dy,
                active.startLeft,
                active.startTop,
                minWidth,
                minHeight
            );
            state.width = clamped.width;
            state.height = clamped.height;
            renderRuntimeStyles(state);
        }
    }, { signal });

    window.addEventListener('pointerup', event => {
        const active = state.interaction;
        if (!active) return;
        if (active.pointerId != null && event.pointerId != null && event.pointerId !== active.pointerId) return;
        endInteraction({ commit: active.moved });
    }, { signal });

    window.addEventListener('pointercancel', () => endInteraction({ commit: Boolean(state.interaction?.moved) }), { signal });
    window.addEventListener('blur', () => endInteraction({ commit: Boolean(state.interaction?.moved) }), { signal });
    window.addEventListener('resize', () => clampToViewport({ persist: false }), { signal });

    document.addEventListener('pointerdown', event => {
        if (!modal.classList.contains('active')) return;
        const other = event.target?.closest?.('.modal-floating-nonmodal.active');
        if (other && other !== modal) {
            yieldBelow(other);
        }
    }, { signal });

    document.addEventListener('modal-visibility-changed', event => {
        const targetId = event.detail?.modalId;
        if (!targetId) return;
        if (targetId === state.modalId) {
            if (event.detail?.active !== false) {
                sync({ bringFront: true });
            } else {
                state.wasActive = false;
                endInteraction({ commit: false });
            }
            return;
        }
        if (modal.classList.contains('active')) {
            globalThis.queueMicrotask?.(() => {
                if (event.detail?.active !== false) {
                    const other = document.getElementById(targetId);
                    if (other?.classList.contains('modal-floating-nonmodal') && other.classList.contains('active')) {
                        yieldBelow(other);
                    }
                } else if (getOtherActiveFloatingModals(modal).length === 0 && state.zIndex !== baseZ) {
                    state.zIndex = baseZ;
                    renderRuntimeStyles(state);
                }
            });
        }
    }, { signal });

    const destroy = () => {
        endInteraction({ commit: false });
        abortController.abort();
        state.styleEl?.remove?.();
        const content = modal.querySelector(':scope > .modal-content');
        content?.querySelector(':scope > .floating-resize-handle')?.remove?.();
        content?.classList.remove('has-floating-position', 'has-floating-custom-size', 'is-floating-dragging', 'is-floating-resizing');
        floatingStates.delete(modal);
    };

    state.sync = sync;
    state.api = {
        sync,
        bringToFront,
        clampToViewport,
        destroy,
    };

    floatingStates.set(modal, state);
    sync({ bringFront: modal.classList.contains('active') });
    return state.api;
}

if (typeof globalThis !== 'undefined') {
    globalThis.VCPFloatingWindow = Object.freeze({
        attach: attachFloatingWindow,
    });
}
