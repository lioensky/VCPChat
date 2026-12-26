/**
 * modules/renderer/attachmentTransferCoordinator.js
 * Cross-container attachment drag-and-drop coordinator (single-document Hit-Test &
 * atomic state transfer across Main/Group User blocks, Side-Chat User blocks,
 * Main Composer preview, and Side-Chat Composer preview).
 *
 * Orthogonal to SortableJS intra-container DOM moves:
 *   - While pointer stays inside the origin container, SortableJS handles native
 *     in-place DOM sorting (preserving <audio>/<video> playback).
 *   - Once pointer crosses outside the origin container, this coordinator hit-tests
 *     registered DropZones via `elementFromPoint(x, y)`, renders a precision slot
 *     indicator & `+ 复制` badge (when Ctrl or Alt is held), wakes cold offscreen
 *     user shells via `hold()`, and commits atomic Move / Copy state mutations on drop.
 */

const COPY_BADGE_CLASS = 'vcp-att-copy-mode-badge';
const DROP_INDICATOR_CLASS = 'vcp-att-cross-drop-indicator';
const TARGET_HIGHLIGHT_CLASS = 'is-attachment-drop-target';
const TARGET_COPY_CLASS = 'is-attachment-copy-drop';
const AUTO_SCROLL_EDGE_PX = 46;
const AUTO_SCROLL_MAX_STEP_PX = 14;
function rectContains(rect, x, y, padding = 0) {
    if (!rect || !(rect.width > 0 || rect.height > 0)) return false;
    return x >= rect.left - padding
        && x <= rect.right + padding
        && y >= rect.top - padding
        && y <= rect.bottom + padding;
}

/**
 * Computes insertion index [0..items.length] and indicator geometry { left, top, height }
 * inside a flex-wrap attachment container (`.message-attachments` or `.attachment-preview-area`).
 */
export function computeFlexSlotInsertion(itemElements, clientX, clientY) {
    const items = Array.isArray(itemElements) ? itemElements.filter(el => el?.getBoundingClientRect) : [];
    if (items.length === 0) {
        return { index: 0, indicatorRect: null };
    }

    const boxes = items.map((el, idx) => ({
        idx,
        el,
        rect: el.getBoundingClientRect(),
    })).filter(b => b.rect.width > 0 || b.rect.height > 0);

    if (boxes.length === 0) {
        return { index: items.length, indicatorRect: null };
    }

    // Group items into visual rows by vertical overlap / mid-Y proximity
    const rows = [];
    for (const box of boxes) {
        const midY = (box.rect.top + box.rect.bottom) / 2;
        let placed = false;
        for (const row of rows) {
            if (Math.abs(midY - row.midY) <= Math.max(row.height, box.rect.height) * 0.55) {
                row.items.push(box);
                row.top = Math.min(row.top, box.rect.top);
                row.bottom = Math.max(row.bottom, box.rect.bottom);
                row.height = row.bottom - row.top;
                row.midY = (row.top + row.bottom) / 2;
                placed = true;
                break;
            }
        }
        if (!placed) {
            rows.push({
                top: box.rect.top,
                bottom: box.rect.bottom,
                height: box.rect.height,
                midY,
                items: [box],
            });
        }
    }

    // Pick closest visual row to clientY
    let targetRow = rows[0];
    let bestRowDist = Infinity;
    for (const row of rows) {
        const dist = clientY < row.top
            ? row.top - clientY
            : (clientY > row.bottom ? clientY - row.bottom : 0);
        if (dist < bestRowDist) {
            bestRowDist = dist;
            targetRow = row;
        }
    }

    const rowItems = targetRow.items.slice().sort((a, b) => a.rect.left - b.rect.left);
    for (const box of rowItems) {
        const midX = (box.rect.left + box.rect.right) / 2;
        if (clientX < midX) {
            return {
                index: box.idx,
                indicatorRect: {
                    left: Math.round(box.rect.left - 4),
                    top: Math.round(box.rect.top + 2),
                    height: Math.max(18, Math.round(box.rect.height - 4)),
                },
            };
        }
    }

    const last = rowItems[rowItems.length - 1];
    return {
        index: last.idx + 1,
        indicatorRect: {
            left: Math.round(last.rect.right + 3),
            top: Math.round(last.rect.top + 2),
            height: Math.max(18, Math.round(last.rect.height - 4)),
        },
    };
}

export function createAttachmentTransferCoordinator({ doc = null } = {}) {
    const resolveDoc = () => doc || globalThis.document || null;
    const zones = new Set();

    let activeSession = null;
    let indicatorEl = null;
    let highlightedElement = null;
    let activeOffscreenHoldRelease = null;
    let activeHoverMessageKey = '';
    let autoScrollHandle = null;
    let autoScrollUsesRaf = false;

    function stopAutoScroll(ownerDoc = null) {
        if (autoScrollHandle === null) return;
        const win = ownerDoc?.defaultView || globalThis.window || globalThis;
        if (autoScrollUsesRaf && typeof win?.cancelAnimationFrame === 'function') {
            win.cancelAnimationFrame(autoScrollHandle);
        } else {
            clearTimeout(autoScrollHandle);
        }
        autoScrollHandle = null;
        autoScrollUsesRaf = false;
    }

    function releaseOffscreenHold() {
        if (typeof activeOffscreenHoldRelease === 'function') {
            try { activeOffscreenHoldRelease(); } catch { /* ignore */ }
        }
        activeOffscreenHoldRelease = null;
        activeHoverMessageKey = '';
    }

    function clearVisualFeedback() {
        if (highlightedElement) {
            highlightedElement.classList?.remove?.(TARGET_HIGHLIGHT_CLASS, TARGET_COPY_CLASS);
            highlightedElement = null;
        }
        if (indicatorEl) {
            indicatorEl.remove();
            indicatorEl = null;
        }
    }

    function syncFallbackCopyBadge(ownerDoc, isCopy) {
        if (!ownerDoc) return;
        const fallbackEl = ownerDoc.querySelector?.('.vcp-att-sortable-fallback');
        if (!fallbackEl) return;
        let badge = fallbackEl.querySelector?.(`:scope > .${COPY_BADGE_CLASS}`);
        if (isCopy) {
            if (!badge) {
                badge = ownerDoc.createElement('span');
                badge.className = COPY_BADGE_CLASS;
                badge.textContent = '+ 复制';
                fallbackEl.appendChild(badge);
            }
        } else if (badge) {
            badge.remove();
        }
    }

    function renderSlotIndicator(ownerDoc, indicatorRect, isCopy) {
        if (!ownerDoc?.body || !indicatorRect) {
            if (indicatorEl) {
                indicatorEl.remove();
                indicatorEl = null;
            }
            return;
        }
        if (!indicatorEl) {
            indicatorEl = ownerDoc.createElement('div');
            indicatorEl.className = DROP_INDICATOR_CLASS;
            ownerDoc.body.appendChild(indicatorEl);
        }
        indicatorEl.classList.toggle('is-copy', Boolean(isCopy));
        indicatorEl.style.left = `${indicatorRect.left}px`;
        indicatorEl.style.top = `${indicatorRect.top}px`;
        indicatorEl.style.height = `${indicatorRect.height}px`;
    }

    function resolveCopyIntent(session) {
        if (!session) return false;
        if (session.forceCopyOnly) return true;
        return Boolean(session.ctrlKey || session.altKey);
    }

    function evaluatePointerTarget(session) {
        const ownerDoc = session?.ownerDoc;
        if (!session || !ownerDoc || !session.hasPointerCoords) {
            clearVisualFeedback();
            releaseOffscreenHold();
            if (session) session.resolvedTarget = null;
            return null;
        }

        const { clientX, clientY, sourceEndpoint, sourceContainer } = session;
        const isCopy = resolveCopyIntent(session);
        syncFallbackCopyBadge(ownerDoc, isCopy);

        // 1. Hit-test topmost DOM node beneath pointer FIRST (real 3D Z-order).
        //    When a floating higher-Z surface (such as #chatInputCard) visually occludes an
        //    oversized multi-row `sourceContainer` scrolled behind it, `hitEl` resolves to
        //    `#chatInputCard` rather than `sourceContainer`, lighting up the full composer box
        //    immediately instead of being masked by `sourceContainer`'s occluded 2D rect.
        const hasPointHitApi = typeof ownerDoc.elementFromPoint === 'function';
        const hitEl = hasPointHitApi
            ? ownerDoc.elementFromPoint(clientX, clientY)
            : session.lastEventTarget;
        if (!hitEl) {
            clearVisualFeedback();
            releaseOffscreenHold();
            session.resolvedTarget = null;
            return null;
        }

        // 2. If the unoccluded topmost element belongs to `sourceContainer`, SortableJS
        //    intra-container reorder owns it.
        const insideSourceDom = Boolean(sourceContainer?.contains?.(hitEl));
        const insideSourceFallbackRect = !hasPointHitApi
            && rectContains(sourceContainer?.getBoundingClientRect?.(), clientX, clientY, 2);
        if (insideSourceDom || insideSourceFallbackRect) {
            clearVisualFeedback();
            releaseOffscreenHold();
            session.resolvedTarget = null;
            return null;
        }

        let matchedTarget = null;
        for (const zone of zones) {
            if (typeof zone?.resolveHit !== 'function') continue;
            let candidate = null;
            try {
                candidate = zone.resolveHit(hitEl, {
                    clientX,
                    clientY,
                    sourceEndpoint,
                    isCopy,
                    attachment: session.attachment,
                });
            } catch (err) {
                console.error('[AttachmentTransferCoordinator] DropZone resolveHit error:', err);
                candidate = null;
            }
            if (candidate) {
                matchedTarget = { zone, ...candidate };
                break;
            }
        }

        if (!matchedTarget || matchedTarget.endpointKey === sourceEndpoint?.endpointKey) {
            clearVisualFeedback();
            releaseOffscreenHold();
            session.resolvedTarget = null;
            return null;
        }

        if (matchedTarget.locked) {
            clearVisualFeedback();
            releaseOffscreenHold();
            session.resolvedTarget = { ...matchedTarget, blocked: true };
            return session.resolvedTarget;
        }

        // Wake cold offscreen message shell if needed
        if (matchedTarget.offscreenHoldKey && matchedTarget.offscreenHoldKey !== activeHoverMessageKey) {
            releaseOffscreenHold();
            if (typeof matchedTarget.acquireOffscreenHold === 'function') {
                activeOffscreenHoldRelease = matchedTarget.acquireOffscreenHold();
                activeHoverMessageKey = matchedTarget.offscreenHoldKey;
            }
        } else if (!matchedTarget.offscreenHoldKey) {
            releaseOffscreenHold();
        }

        // Highlight target container
        const highlightEl = matchedTarget.highlightElement || null;
        if (highlightedElement && highlightedElement !== highlightEl) {
            highlightedElement.classList?.remove?.(TARGET_HIGHLIGHT_CLASS, TARGET_COPY_CLASS);
        }
        highlightedElement = highlightEl;
        if (highlightedElement) {
            highlightedElement.classList?.add?.(TARGET_HIGHLIGHT_CLASS);
            highlightedElement.classList?.toggle?.(TARGET_COPY_CLASS, isCopy);
        }

        // Compute slot insertion index
        const listContainer = matchedTarget.itemsContainer || null;
        const itemSelector = matchedTarget.itemSelector || '';
        const itemEls = (listContainer && itemSelector)
            ? [...(listContainer.children || [])].filter(el => el?.nodeType === 1 && el.matches?.(itemSelector))
            : [];
        const { index: insertIndex, indicatorRect } = computeFlexSlotInsertion(itemEls, clientX, clientY);
        renderSlotIndicator(ownerDoc, indicatorRect, isCopy);

        session.resolvedTarget = {
            ...matchedTarget,
            insertIndex,
            isCopy,
            blocked: false,
        };
        return session.resolvedTarget;
    }

    function resolveAutoScrollStep(session) {
        const ownerDoc = session?.ownerDoc;
        if (!session || session !== activeSession || !ownerDoc || !session.hasPointerCoords) return null;
        const { clientX, clientY, sourceContainer } = session;
        const hasPointHitApi = typeof ownerDoc.elementFromPoint === 'function';
        const hitEl = hasPointHitApi
            ? ownerDoc.elementFromPoint(clientX, clientY)
            : session.lastEventTarget;
        if (!hitEl) return null;
        if (sourceContainer?.contains?.(hitEl)) return null;
        if (!hasPointHitApi && rectContains(sourceContainer?.getBoundingClientRect?.(), clientX, clientY, 2)) {
            return null;
        }
        const scrollEl = hitEl.closest?.('.chat-messages-container, .side-chat-messages-container') || null;
        if (!scrollEl || typeof scrollEl.getBoundingClientRect !== 'function') return null;
        const rect = scrollEl.getBoundingClientRect();
        if (!(rect.height > AUTO_SCROLL_EDGE_PX * 2)) return null;
        if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;

        const maxScrollTop = Math.max(0, (Number(scrollEl.scrollHeight) || 0) - (Number(scrollEl.clientHeight) || 0));
        if (maxScrollTop <= 0) return null;

        const currentTop = Number(scrollEl.scrollTop) || 0;
        const distTop = clientY - rect.top;
        const distBottom = rect.bottom - clientY;
        let deltaY = 0;

        if (distTop >= 0 && distTop < AUTO_SCROLL_EDGE_PX && currentTop > 0) {
            const ratio = 1 - (distTop / AUTO_SCROLL_EDGE_PX);
            deltaY = -Math.max(2, Math.round(AUTO_SCROLL_MAX_STEP_PX * ratio * ratio));
        } else if (distBottom >= 0 && distBottom < AUTO_SCROLL_EDGE_PX && currentTop < maxScrollTop - 1) {
            const ratio = 1 - (distBottom / AUTO_SCROLL_EDGE_PX);
            deltaY = Math.max(2, Math.round(AUTO_SCROLL_MAX_STEP_PX * ratio * ratio));
        }
        if (deltaY === 0) return null;
        return { scrollEl, deltaY, maxScrollTop };
    }

    function scheduleAutoScroll(session) {
        const ownerDoc = session?.ownerDoc;
        const step = resolveAutoScrollStep(session);
        if (!step) {
            stopAutoScroll(ownerDoc);
            return;
        }
        if (autoScrollHandle !== null) return;
        const win = ownerDoc?.defaultView || globalThis.window || globalThis;
        const tick = () => {
            autoScrollHandle = null;
            autoScrollUsesRaf = false;
            if (!activeSession || activeSession !== session) return;
            const liveStep = resolveAutoScrollStep(session);
            if (!liveStep) return;
            const prevTop = Number(liveStep.scrollEl.scrollTop) || 0;
            const nextTop = Math.max(0, Math.min(liveStep.maxScrollTop, prevTop + liveStep.deltaY));
            if (nextTop === prevTop) return;
            liveStep.scrollEl.scrollTop = nextTop;
            evaluatePointerTarget(session);
            scheduleAutoScroll(session);
        };
        if (typeof win?.requestAnimationFrame === 'function') {
            autoScrollUsesRaf = true;
            autoScrollHandle = win.requestAnimationFrame(tick);
        } else {
            autoScrollUsesRaf = false;
            autoScrollHandle = setTimeout(tick, 16);
        }
    }

    function onPointerOrMouseMove(event) {
        if (!activeSession) return;
        const x = Number(event?.clientX);
        const y = Number(event?.clientY);
        if (Number.isFinite(x) && Number.isFinite(y)) {
            activeSession.clientX = x;
            activeSession.clientY = y;
            activeSession.hasPointerCoords = true;
        }
        activeSession.ctrlKey = Boolean(event?.ctrlKey);
        activeSession.altKey = Boolean(event?.altKey);
        activeSession.metaKey = Boolean(event?.metaKey);
        if (event?.target?.nodeType === 1) {
            activeSession.lastEventTarget = event.target;
        }
        evaluatePointerTarget(activeSession);
        scheduleAutoScroll(activeSession);
    }

    function onModifierKeyChange(event) {
        if (!activeSession) return;
        if (event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') {
            activeSession.ctrlKey = Boolean(event.ctrlKey);
            activeSession.altKey = Boolean(event.altKey);
            activeSession.metaKey = Boolean(event.metaKey);
            evaluatePointerTarget(activeSession);
        }
    }

    function detachSessionListeners(session) {
        const ownerDoc = session?.ownerDoc;
        if (!ownerDoc) return;
        ownerDoc.removeEventListener('pointermove', onPointerOrMouseMove, true);
        ownerDoc.removeEventListener('mousemove', onPointerOrMouseMove, true);
        ownerDoc.removeEventListener('keydown', onModifierKeyChange, true);
        ownerDoc.removeEventListener('keyup', onModifierKeyChange, true);
    }

    function teardownSession() {
        if (!activeSession) return;
        const sess = activeSession;
        activeSession = null;
        stopAutoScroll(sess.ownerDoc);
        detachSessionListeners(sess);
        clearVisualFeedback();
        releaseOffscreenHold();
        sess.sourceEndpoint?.onCrossDragActiveChange?.(false);
    }
    /**
     * Registers a DropZone descriptor:
     *   `resolveHit(hitEl, ctx) => { endpointKey, kind, surface, scope, messageId?, highlightElement, itemsContainer?, itemSelector?, locked?, lockReason?, acceptTransfer(payload) } | null`
     * Returns an unregister function.
     */
    function registerDropZone(zone) {
        if (!zone || typeof zone.resolveHit !== 'function') return () => {};
        zones.add(zone);
        return () => {
            zones.delete(zone);
        };
    }

    function beginDrag({
        sourceEndpoint,
        sourceContainer,
        dragItemEl,
        sourceIndex = 0,
        sourceUid = '',
        attachment = null,
        initialEvent = null,
    } = {}) {
        teardownSession();
        if (!sourceEndpoint || !attachment) return false;
        const ownerDoc = sourceContainer?.ownerDocument || resolveDoc();
        if (!ownerDoc) return false;

        const forceCopyOnly = typeof sourceEndpoint.canRemoveSource === 'function'
            ? sourceEndpoint.canRemoveSource() === false
            : false;

        activeSession = {
            ownerDoc,
            sourceEndpoint,
            sourceContainer,
            dragItemEl,
            sourceIndex,
            sourceUid,
            attachment,
            forceCopyOnly,
            clientX: Number(initialEvent?.clientX) || 0,
            clientY: Number(initialEvent?.clientY) || 0,
            hasPointerCoords: Number.isFinite(Number(initialEvent?.clientX)) && Number.isFinite(Number(initialEvent?.clientY))
                && (Number(initialEvent?.clientX) !== 0 || Number(initialEvent?.clientY) !== 0),
            ctrlKey: Boolean(initialEvent?.ctrlKey),
            altKey: Boolean(initialEvent?.altKey),
            metaKey: Boolean(initialEvent?.metaKey),
            lastEventTarget: null,
            resolvedTarget: null,
        };

        sourceEndpoint.onCrossDragActiveChange?.(true);
        ownerDoc.addEventListener('pointermove', onPointerOrMouseMove, true);
        ownerDoc.addEventListener('mousemove', onPointerOrMouseMove, true);
        ownerDoc.addEventListener('keydown', onModifierKeyChange, true);
        ownerDoc.addEventListener('keyup', onModifierKeyChange, true);
        return true;
    }

    function cancelDrag() {
        teardownSession();
    }

    /**
     * Called by `attachmentSortable.onEnd` BEFORE committing intra-container order.
     * Returns `{ handled: boolean, promise?: Promise<boolean> }`.
     * When `handled === true`, the origin Sortable MUST restore its initial DOM order
     * and skip intra-container `onReorder` so state-driven transfer owns the commit cleanly.
     */
    function completeDrag(endEvent = null) {
        if (!activeSession) return { handled: false };
        const sess = activeSession;
        let resolved = null;
        try {
            if (endEvent) {
                const orig = endEvent.originalEvent || endEvent;
                if (Number.isFinite(Number(orig?.clientX)) && Number.isFinite(Number(orig?.clientY))
                    && (Number(orig.clientX) !== 0 || Number(orig.clientY) !== 0)) {
                    sess.clientX = Number(orig.clientX);
                    sess.clientY = Number(orig.clientY);
                    sess.hasPointerCoords = true;
                }
                if (typeof orig?.ctrlKey === 'boolean') sess.ctrlKey = orig.ctrlKey;
                if (typeof orig?.altKey === 'boolean') sess.altKey = orig.altKey;
                if (typeof orig?.metaKey === 'boolean') sess.metaKey = orig.metaKey;
                evaluatePointerTarget(sess);
            }
            resolved = sess.resolvedTarget;
        } catch (err) {
            console.error('[AttachmentTransferCoordinator] completeDrag evaluation error:', err);
            resolved = null;
        } finally {
            teardownSession();
        }
        if (!resolved) {
            return { handled: false };
        }

        if (resolved.blocked) {
            if (resolved.lockReason && typeof resolved.onBlockedToast === 'function') {
                resolved.onBlockedToast(resolved.lockReason);
            }
            return { handled: true, promise: Promise.resolve(false) };
        }

        const isCopy = Boolean(resolved.isCopy || sess.forceCopyOnly);
        const mode = isCopy ? 'copy' : 'move';
        const transferPayload = {
            mode,
            attachment: sess.attachment,
            sourceIndex: sess.sourceIndex,
            sourceUid: sess.sourceUid,
            sourceEndpoint: sess.sourceEndpoint,
            targetEndpointKey: resolved.endpointKey,
            insertIndex: Number.isInteger(resolved.insertIndex) ? resolved.insertIndex : 0,
            targetDescriptor: resolved,
        };

        const commitPromise = Promise.resolve()
            .then(() => resolved.acceptTransfer(transferPayload))
            .catch((err) => {
                console.error('[AttachmentTransferCoordinator] Cross-container transfer failed:', err);
                resolved.onErrorToast?.(`转移附件失败：${err?.message || err}`);
                return false;
            });

        return { handled: true, promise: commitPromise };
    }

    return Object.freeze({
        registerDropZone,
        beginDrag,
        cancelDrag,
        completeDrag,
        isDragging: () => Boolean(activeSession),
        dispose() {
            teardownSession();
            zones.clear();
        },
    });
}

let sharedCoordinator = null;

export function getSharedAttachmentTransferCoordinator() {
    if (!sharedCoordinator) {
        sharedCoordinator = createAttachmentTransferCoordinator();
    }
    return sharedCoordinator;
}
