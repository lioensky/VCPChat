/**
 * modules/renderer/attachmentSortable.js
 * Shared attachment card drag-and-drop & keyboard reorder adapter.
 *
 * Reuses the bundled SortableJS 1.15.6 engine (`forceFallback: true` mode so it
 * never collides with external OS HTML5 File Drop or inner <img>/<a href> native
 * drag), integrates Next-Shell EscapeDispatcher cancellation, pauses the global
 * Rust selection-assistant mouse hook during active drags, preserves active
 * <audio>/<video> playback across Chromium insertBefore moves, and swallows
 * post-drop synthetic clicks so image viewers / external editors never misfire.
 */

let attachmentUidSeq = 0;
const frozenUidMap = new WeakMap();

let selectionPauseDepth = 0;
let selectionWasActiveBeforePause = false;
let selectionPauseEpoch = 0;

function acquireSelectionListenerPause(electronAPI) {
    if (!electronAPI || typeof electronAPI.getSelectionListenerStatus !== 'function'
        || typeof electronAPI.toggleSelectionListener !== 'function') {
        return () => {};
    }
    selectionPauseDepth += 1;
    const epoch = ++selectionPauseEpoch;
    if (selectionPauseDepth === 1) {
        Promise.resolve(electronAPI.getSelectionListenerStatus())
            .then((isActive) => {
                // Guard against fast flick-drags that already released before IPC resolved.
                if (selectionPauseDepth <= 0 || epoch !== selectionPauseEpoch) return;
                if (isActive) {
                    selectionWasActiveBeforePause = true;
                    electronAPI.toggleSelectionListener(false);
                }
            })
            .catch(() => { /* non-fatal */ });
    }

    let released = false;
    return () => {
        if (released) return;
        released = true;
        selectionPauseDepth = Math.max(0, selectionPauseDepth - 1);
        if (selectionPauseDepth === 0) {
            ++selectionPauseEpoch;
            if (selectionWasActiveBeforePause) {
                selectionWasActiveBeforePause = false;
                try {
                    electronAPI.toggleSelectionListener(true);
                } catch { /* non-fatal */ }
            }
        }
    };
}

export function getAttachmentIdentityKey(att) {
    if (!att || typeof att !== 'object') return null;
    if (typeof att._clientEditUid === 'string' && att._clientEditUid) return att._clientEditUid;
    if (typeof att._fileManagerData?._clientEditUid === 'string' && att._fileManagerData._clientEditUid) {
        return att._fileManagerData._clientEditUid;
    }
    return frozenUidMap.get(att) || null;
}

export function ensureAttachmentClientEditUid(att, prefix = 'att_uid') {
    if (!att || typeof att !== 'object') return null;
    const existing = getAttachmentIdentityKey(att);
    if (existing) {
        if (!att._clientEditUid && !Object.isFrozen(att)) {
            att._clientEditUid = existing;
        }
        if (att._fileManagerData && typeof att._fileManagerData === 'object'
            && !att._fileManagerData._clientEditUid && !Object.isFrozen(att._fileManagerData)) {
            att._fileManagerData._clientEditUid = existing;
        }
        return existing;
    }
    const uid = `${prefix}_${Date.now().toString(36)}_${++attachmentUidSeq}`;
    if (!Object.isFrozen(att)) {
        att._clientEditUid = uid;
    } else {
        frozenUidMap.set(att, uid);
    }
    if (att._fileManagerData && typeof att._fileManagerData === 'object' && !Object.isFrozen(att._fileManagerData)) {
        att._fileManagerData._clientEditUid = uid;
    }
    return uid;
}

export function reorderArrayByMove(list, fromIndex, toIndex) {
    if (!Array.isArray(list)) return [];
    const len = list.length;
    if (len < 2) return [...list];
    if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return [...list];
    if (fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len || fromIndex === toIndex) {
        return [...list];
    }
    const next = [...list];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    return next;
}

/**
 * Reconciles a user-requested UID order against the latest authoritative
 * attachments array (e.g. inside HistoryMutationQueue.mutate or sentDrafts),
 * preserving concurrent CoW hash/content updates and any newly appended items.
 */
export function reconcileAttachmentsOrder(latestAttachments, orderedUids = [], fallbackMove = null) {
    if (!Array.isArray(latestAttachments) || latestAttachments.length < 2) {
        return Array.isArray(latestAttachments) ? [...latestAttachments] : [];
    }

    const cleanUids = Array.isArray(orderedUids) ? orderedUids.filter(Boolean) : [];
    if (cleanUids.length >= 2) {
        const buckets = new Map();
        const uidSet = new Set(cleanUids);
        let matchedCount = 0;

        for (const item of latestAttachments) {
            const uid = getAttachmentIdentityKey(item);
            if (uid && uidSet.has(uid)) {
                const list = buckets.get(uid) || [];
                list.push(item);
                buckets.set(uid, list);
                matchedCount += 1;
            }
        }

        if (matchedCount >= 2) {
            const orderedMatched = [];
            for (const uid of cleanUids) {
                const bucket = buckets.get(uid);
                if (bucket && bucket.length > 0) {
                    orderedMatched.push(bucket.shift());
                }
            }
            for (const bucket of buckets.values()) {
                while (bucket.length > 0) orderedMatched.push(bucket.shift());
            }

            let cursor = 0;
            return latestAttachments.map((item) => {
                const uid = getAttachmentIdentityKey(item);
                if (uid && uidSet.has(uid) && cursor < orderedMatched.length) {
                    return orderedMatched[cursor++];
                }
                return item;
            });
        }
    }

    if (fallbackMove && Number.isInteger(fallbackMove.fromIndex) && Number.isInteger(fallbackMove.toIndex)) {
        return reorderArrayByMove(latestAttachments, fallbackMove.fromIndex, fallbackMove.toIndex);
    }
    return [...latestAttachments];
}

function attachmentSlotMatches(a, b) {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const hashA = a.hash || a._fileManagerData?.hash || '';
    const hashB = b.hash || b._fileManagerData?.hash || '';
    if (hashA && hashB) return String(hashA).toLowerCase() === String(hashB).toLowerCase();
    const srcA = a.src || a.internalPath || a._fileManagerData?.internalPath || a.sourcePath || a._fileManagerData?.sourcePath || '';
    const srcB = b.src || b.internalPath || b._fileManagerData?.internalPath || b.sourcePath || b._fileManagerData?.sourcePath || '';
    if (srcA && srcB) return srcA === srcB;
    return (a.name || '') === (b.name || '') && (a.type || '') === (b.type || '');
}

/**
 * Seeds any missing `_clientEditUid` on freshly-read disk attachments from the
 * renderer's pre-reorder memory snapshot (when slot signatures match), then
 * applies UID-first order reconciliation with index-move fallback.
 */
export function seedAndReconcileMessageAttachments(
    diskAttachments,
    memoryAttachmentsBefore = [],
    { orderedUids = [], fromIndex = -1, toIndex = -1 } = {}
) {
    if (!Array.isArray(diskAttachments) || diskAttachments.length < 2) {
        return { changed: false, attachments: Array.isArray(diskAttachments) ? [...diskAttachments] : [] };
    }

    const memList = Array.isArray(memoryAttachmentsBefore) ? memoryAttachmentsBefore : [];
    const seeded = diskAttachments.map((diskAtt, idx) => {
        if (!diskAtt || typeof diskAtt !== 'object') return diskAtt;
        const existingUid = getAttachmentIdentityKey(diskAtt);
        if (existingUid) {
            if (diskAtt._clientEditUid === existingUid) return diskAtt;
            return {
                ...diskAtt,
                _clientEditUid: existingUid,
                ...(diskAtt._fileManagerData && typeof diskAtt._fileManagerData === 'object'
                    ? { _fileManagerData: { ...diskAtt._fileManagerData, _clientEditUid: existingUid } }
                    : {}),
            };
        }
        const memCandidate = memList[idx];
        const memUid = getAttachmentIdentityKey(memCandidate);
        if (memUid && attachmentSlotMatches(diskAtt, memCandidate)) {
            return {
                ...diskAtt,
                _clientEditUid: memUid,
                ...(diskAtt._fileManagerData && typeof diskAtt._fileManagerData === 'object'
                    ? { _fileManagerData: { ...diskAtt._fileManagerData, _clientEditUid: memUid } }
                    : {}),
            };
        }
        return diskAtt;
    });

    const reordered = reconcileAttachmentsOrder(seeded, orderedUids, { fromIndex, toIndex });
    // Stamp orderedUids onto reordered items that still lack a persisted UID when lengths align.
    const cleanUids = Array.isArray(orderedUids) ? orderedUids : [];
    const finalized = reordered.map((att, idx) => {
        if (!att || typeof att !== 'object') return att;
        const uid = getAttachmentIdentityKey(att) || (cleanUids.length === reordered.length ? cleanUids[idx] : '') || ensureAttachmentClientEditUid(att);
        if (!uid || att._clientEditUid === uid) return att;
        return {
            ...att,
            _clientEditUid: uid,
            ...(att._fileManagerData && typeof att._fileManagerData === 'object'
                ? { _fileManagerData: { ...att._fileManagerData, _clientEditUid: uid } }
                : {}),
        };
    });

    const changed = finalized.length === diskAttachments.length
        && finalized.some((att, idx) => {
            const orig = diskAttachments[idx];
            if (att === orig) return false;
            const uidA = getAttachmentIdentityKey(att);
            const uidB = getAttachmentIdentityKey(orig);
            if (uidA && uidB && uidA !== uidB) return true;
            return !attachmentSlotMatches(att, orig)
                || Boolean(att?.hiddenInContext) !== Boolean(orig?.hiddenInContext);
        });

    // Also treat pure index move of same-hash twins as changed!
    const orderMoved = finalized.some((att, idx) => seeded[idx] !== reordered[idx]);
    return {
        changed: changed || orderMoved,
        attachments: finalized,
    };
}

export function syncContainerAttachmentIndices(container, itemSelector) {
    if (!container?.children) return [];
    const items = [...container.children].filter(el => el?.nodeType === 1 && el.matches?.(itemSelector));
    const canReorder = items.length >= 2;
    items.forEach((el, idx) => {
        if (el.dataset) el.dataset.attachmentIndex = String(idx);
        if (canReorder && !el.hasAttribute?.('tabindex')) {
            el.setAttribute?.('tabindex', '0');
        }
    });
    return items;
}

function silenceCloneMedia(ghostRoot) {
    if (!ghostRoot?.querySelectorAll) return;
    ghostRoot.querySelectorAll('audio, video').forEach((media) => {
        try { media.pause?.(); } catch { /* ignore */ }
        media.removeAttribute('src');
        media.removeAttribute('controls');
        media.muted = true;
    });
}

function snapshotPlayingMedia(container) {
    if (!container?.querySelectorAll) return [];
    return [...container.querySelectorAll('audio, video')].filter((media) => {
        try {
            return media.paused === false && media.ended !== true;
        } catch {
            return false;
        }
    });
}

function resumeSnapshottedMedia(playingMedia) {
    if (!Array.isArray(playingMedia) || playingMedia.length === 0) return;
    for (const media of playingMedia) {
        if (!media?.isConnected) continue;
        try {
            if (media.paused && !media.ended) {
                const p = media.play?.();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            }
        } catch { /* autoplay or test stub guard */ }
    }
}

export function disableInnerNativeHtmlDrag(root) {
    if (!root?.querySelectorAll) return;
    root.querySelectorAll('img, a').forEach((el) => {
        el.draggable = false;
    });
}

export function mountAttachmentSortable({
    container,
    itemSelector,
    ignoreSelector = '',
    shouldFilter = null,
    isLocked = null,
    onReorder = null,
    onDragStateChange = null,
    electronAPI = null,
    SortableClass = null,
    fallbackTolerance = 6,
    animationMs = 150,
    transferEndpoint = null,
    transferCoordinator = null,
} = {}) {
    if (!container || !itemSelector) {
        return Object.freeze({ isDragging: () => false, refreshIndices: () => [], destroy() {} });
    }

    const doc = container.ownerDocument || globalThis.document;
    const win = doc?.defaultView || globalThis.window || globalThis;
    const ResolvedSortable = SortableClass || win?.Sortable || globalThis.Sortable || null;

    let disposed = false;
    let dragging = false;
    let cancelledByEscape = false;
    let initialNodes = [];
    let playingMediaSnapshot = [];
    let releaseSelectionPause = null;
    let unregisterEscape = null;
    let suppressNextClick = false;
    let suppressClickTimer = null;
    let suppressNextContextMenu = false;
    let suppressContextMenuTimer = null;
    let sortableInstance = null;
    let activeTapOrigin = null;
    disableInnerNativeHtmlDrag(container);
    syncContainerAttachmentIndices(container, itemSelector);

    const getItems = () => [...(container.children || [])].filter(
        el => el?.nodeType === 1 && el.matches?.(itemSelector)
    );

    const pinTrailingNonItemNodes = () => {
        const trailing = [...(container.children || [])].filter(
            el => el?.nodeType === 1 && !el.matches?.(itemSelector)
        );
        for (const node of trailing) {
            if (node.parentNode === container && container.lastElementChild !== node) {
                container.appendChild(node);
            }
        }
    };

    const clearClickSuppression = () => {
        suppressNextClick = false;
        if (suppressClickTimer !== null) {
            win?.clearTimeout?.(suppressClickTimer);
            suppressClickTimer = null;
        }
    };

    const armClickSuppression = () => {
        clearClickSuppression();
        suppressNextClick = true;
        suppressClickTimer = (win?.setTimeout || setTimeout)(() => {
            suppressClickTimer = null;
            suppressNextClick = false;
        }, 140);
        suppressClickTimer?.unref?.();
    };

    const restoreInitialDomOrder = () => {
        if (!Array.isArray(initialNodes) || initialNodes.length === 0) return;
        for (const node of initialNodes) {
            if (node?.parentNode === container) {
                container.appendChild(node);
            }
        }
        pinTrailingNonItemNodes();
        syncContainerAttachmentIndices(container, itemSelector);
        resumeSnapshottedMedia(playingMediaSnapshot);
    };

    const clearContextMenuSuppression = () => {
        suppressNextContextMenu = false;
        if (suppressContextMenuTimer !== null) {
            win?.clearTimeout?.(suppressContextMenuTimer);
            suppressContextMenuTimer = null;
        }
    };

    const armContextMenuSuppression = () => {
        clearContextMenuSuppression();
        suppressNextContextMenu = true;
        suppressContextMenuTimer = (win?.setTimeout || setTimeout)(() => {
            suppressContextMenuTimer = null;
            suppressNextContextMenu = false;
        }, 220);
        suppressContextMenuTimer?.unref?.();
    };

    const onContextMenuSuppressCapture = (event) => {
        if (dragging) {
            event.preventDefault?.();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            cancelActiveDrag();
            return;
        }
        if (!suppressNextContextMenu) return;
        clearContextMenuSuppression();
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
    };

    const onActiveDragSecondaryButtonCancel = (event) => {
        if (!dragging || event?.button !== 2) return;
        armContextMenuSuppression();
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        cancelActiveDrag();
    };

    const teardownActiveDragGuards = () => {
        if (unregisterEscape) {
            unregisterEscape();
            unregisterEscape = null;
        }
        doc?.removeEventListener?.('keydown', onDocumentEscapeKeyDown, true);
        doc?.removeEventListener?.('pointerdown', onActiveDragSecondaryButtonCancel, true);
        doc?.removeEventListener?.('mousedown', onActiveDragSecondaryButtonCancel, true);
        if (releaseSelectionPause) {
            releaseSelectionPause();
            releaseSelectionPause = null;
        }
    };

    const cancelActiveDrag = () => {
        if (!dragging) return false;
        cancelledByEscape = true;
        transferCoordinator?.cancelDrag?.();
        restoreInitialDomOrder();
        try {
            if (ResolvedSortable?.ghost?.parentNode) {
                ResolvedSortable.ghost.parentNode.removeChild(ResolvedSortable.ghost);
            }
            // SortableJS 只在收到事件时才清除选中和占位样式并触发 onEnd
            sortableInstance?._onDrop?.(new win.Event('pointercancel', { cancelable: true }));
        } catch {
            try {
                const Evt = win?.PointerEvent || win?.MouseEvent || globalThis.Event;
                if (Evt) {
                    doc?.dispatchEvent?.(new Evt('pointerup', { bubbles: true, cancelable: true }));
                    doc?.dispatchEvent?.(new Evt('mouseup', { bubbles: true, cancelable: true }));
                }
            } catch { /* ignore */ }
        }
        if (dragging) {
            dragging = false;
            container.classList?.remove?.('is-attachment-sorting');
            teardownActiveDragGuards();
            onDragStateChange?.(false);
        }
        return true;
    };

    function onDocumentEscapeKeyDown(event) {
        if (!dragging || event?.key !== 'Escape') return;
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        cancelActiveDrag();
    }

    const onPointerDownResetSuppression = (event) => {
        if (!dragging && suppressNextClick) {
            clearClickSuppression();
        }
        if (event && (event.button === undefined || event.button === 0)) {
            const rawTarget = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
            const hitIgnored = Boolean(ignoreSelector && rawTarget?.closest?.(ignoreSelector));
            const itemEl = rawTarget?.closest?.(itemSelector);
            const hitFiltered = Boolean(itemEl && typeof shouldFilter === 'function' && shouldFilter(event, itemEl, rawTarget));
            if (itemEl && itemEl.parentNode === container && !hitIgnored && !hitFiltered && isLocked?.() !== true) {
                activeTapOrigin = { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 };
                doc?.addEventListener?.('mousemove', onTapMoveGuard, true);
                doc?.addEventListener?.('pointermove', onTapMoveGuard, true);
                doc?.addEventListener?.('mouseup', clearTapOriginGuard, true);
                doc?.addEventListener?.('pointerup', clearTapOriginGuard, true);
                doc?.addEventListener?.('pointercancel', clearTapOriginGuard, true);
            }
        }
    };

    function clearTapOriginGuard() {
        activeTapOrigin = null;
        doc?.removeEventListener?.('mousemove', onTapMoveGuard, true);
        doc?.removeEventListener?.('pointermove', onTapMoveGuard, true);
        doc?.removeEventListener?.('mouseup', clearTapOriginGuard, true);
        doc?.removeEventListener?.('pointerup', clearTapOriginGuard, true);
        doc?.removeEventListener?.('pointercancel', clearTapOriginGuard, true);
    }

    function onTapMoveGuard(event) {
        if (!activeTapOrigin) return;
        const dx = (Number(event.clientX) || 0) - activeTapOrigin.x;
        const dy = (Number(event.clientY) || 0) - activeTapOrigin.y;
        if (Math.max(Math.abs(dx), Math.abs(dy)) >= fallbackTolerance) {
            // Sub-frame flick-drag crossed threshold before Sortable's 0ms _dragStarted timer:
            // arm click suppression immediately so rapid release cannot misfire viewer/editor.
            armClickSuppression();
            clearTapOriginGuard();
        }
    }

    const onClickCapture = (event) => {
        if (!suppressNextClick) return;
        clearClickSuppression();
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
    };

    const onNativeDragStartGuard = (event) => {
        const targetEl = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
        if (targetEl && container.contains(targetEl)) {
            event.preventDefault?.();
        }
    };

    // 连续调序时每次提交的都是完整顺序。等全部结果返回后，以最后一次保存成功的顺序为准，
    // 旧的失败不能撤销后面已经保存的顺序。
    let batch = null;
    const settleOrder = () => {
        if (!batch || batch.pending > 0 || dragging || disposed) return;
        const { latest, saved } = batch;
        batch = null;
        const current = getItems();
        const expected = latest.filter(node => current.includes(node));
        if (current.length !== expected.length || current.some((node, idx) => node !== expected[idx])) return;
        const restored = saved.filter(node => current.includes(node));
        if (restored.every((node, idx) => node === current[idx])) return;
        const mediaPlaying = snapshotPlayingMedia(container);
        const focused = container.contains(doc?.activeElement) ? doc.activeElement : null;
        restored.forEach(node => container.appendChild(node));
        pinTrailingNonItemNodes();
        syncContainerAttachmentIndices(container, itemSelector);
        focused?.focus?.({ preventScroll: true });
    };

    const commitDomOrderChange = (beforeNodes, afterNodes) => {
        syncContainerAttachmentIndices(container, itemSelector);
        if (beforeNodes.length !== afterNodes.length || beforeNodes.length < 2) return;
        const changed = afterNodes.some((node, idx) => node !== beforeNodes[idx]);
        if (!changed) return;

        let fromIndex = -1;
        let toIndex = -1;
        for (let i = 0; i < beforeNodes.length; i++) {
            const movedNode = beforeNodes[i];
            const newPos = afterNodes.indexOf(movedNode);
            if (newPos !== i) {
                const hypothetically = reorderArrayByMove(beforeNodes, i, newPos);
                if (hypothetically.every((n, idx) => n === afterNodes[idx])) {
                    fromIndex = i;
                    toIndex = newPos;
                    break;
                }
            }
        }
        if (fromIndex < 0) {
            fromIndex = beforeNodes.findIndex((n, idx) => n !== afterNodes[idx]);
            toIndex = afterNodes.indexOf(beforeNodes[fromIndex]);
        }

        const orderedUids = afterNodes.map(el => el.dataset?.clientEditUid || '');
        if (typeof onReorder === 'function') {
            batch ??= { pending: 0, revision: 0, savedRevision: 0, saved: [...beforeNodes], latest: null };
            const current = batch;
            const revision = ++current.revision;
            current.latest = afterNodes;
            current.pending += 1;
            let settled = false;
            const settle = (saved) => {
                if (settled) return;
                settled = true;
                if (saved && revision > current.savedRevision) {
                    current.savedRevision = revision;
                    current.saved = afterNodes;
                }
                current.pending -= 1;
                settleOrder();
            };
            const rollback = () => settle(false);
            Promise.resolve(onReorder({
                fromIndex,
                toIndex,
                orderedUids,
                orderedElements: afterNodes,
                rollback,
            })).then((result) => {
                settle(!(result === false || (result && typeof result === 'object' && result.success === false)));
            }).catch((err) => {
                console.error('[AttachmentSortable] Reorder commit failed, rolling back DOM:', err);
                rollback();
            });
        }
    };

    const onKeyDown = (event) => {
        if (disposed || dragging) return;
        if (!event?.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        if (isLocked?.() === true) return;

        const targetEl = event.target?.nodeType === 1 ? event.target : null;
        if (!targetEl) return;
        if (targetEl.matches?.('input, textarea, select')) return;

        const item = targetEl.closest?.(itemSelector);
        if (!item || item.parentNode !== container) return;

        const items = getItems();
        if (items.length < 2) return;
        const currentIdx = items.indexOf(item);
        if (currentIdx < 0) return;

        const delta = event.key === 'ArrowLeft' ? -1 : 1;
        const nextIdx = currentIdx + delta;
        if (nextIdx < 0 || nextIdx >= items.length) return;

        event.preventDefault?.();
        event.stopPropagation?.();

        const mediaPlaying = snapshotPlayingMedia(container);
        if (delta < 0) {
            container.insertBefore(item, items[nextIdx]);
        } else {
            container.insertBefore(item, items[nextIdx].nextSibling);
        }
        resumeSnapshottedMedia(mediaPlaying);
        try { item.focus?.({ preventScroll: true }); } catch { item.focus?.(); }

        const afterNodes = getItems();
        commitDomOrderChange(items, afterNodes);
    };

    container.addEventListener('pointerdown', onPointerDownResetSuppression, true);
    container.addEventListener('mousedown', onPointerDownResetSuppression, true);
    container.addEventListener('click', onClickCapture, true);
    doc?.addEventListener?.('contextmenu', onContextMenuSuppressCapture, true);
    container.addEventListener('dragstart', onNativeDragStartGuard);
    container.addEventListener('keydown', onKeyDown);

    if (typeof ResolvedSortable === 'function') {
        const reducedMotion = Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        sortableInstance = new ResolvedSortable(container, {
            draggable: itemSelector,
            animation: reducedMotion ? 0 : animationMs,
            forceFallback: true,
            fallbackOnBody: true,
            fallbackTolerance,
            touchStartThreshold: 5,
            scroll: true,
            scrollSensitivity: 28,
            scrollSpeed: 10,
            swapThreshold: 0.62,
            ghostClass: 'vcp-att-sortable-ghost',
            chosenClass: 'vcp-att-sortable-chosen',
            dragClass: 'vcp-att-sortable-drag',
            fallbackClass: 'vcp-att-sortable-fallback',
            preventOnFilter: false,
            filter(event, itemEl) {
                const minDraggable = transferEndpoint ? 1 : 2;
                if (disposed || getItems().length < minDraggable) return true;
                if (isLocked?.() === true) return true;
                const rawTarget = event?.target?.nodeType === 1
                    ? event.target
                    : event?.target?.parentElement || null;
                if (ignoreSelector && rawTarget?.closest?.(ignoreSelector)) {
                    return true;
                }
                if (typeof shouldFilter === 'function' && shouldFilter(event, itemEl, rawTarget)) {
                    return true;
                }
                return false;
            },
            onStart(evt) {
                if (disposed) return;
                dragging = true;
                cancelledByEscape = false;
                initialNodes = getItems();
                playingMediaSnapshot = snapshotPlayingMedia(container);
                armClickSuppression();
                container.classList?.add?.('is-attachment-sorting');

                silenceCloneMedia(ResolvedSortable.ghost);
                releaseSelectionPause = acquireSelectionListenerPause(electronAPI);

                try {
                    if (transferEndpoint && transferCoordinator && typeof transferCoordinator.beginDrag === 'function') {
                        const draggedEl = evt?.item
                            || (Number.isInteger(evt?.oldIndex) ? initialNodes[evt.oldIndex] : null)
                            || initialNodes[0]
                            || null;
                        const srcIdx = draggedEl ? Math.max(0, initialNodes.indexOf(draggedEl)) : 0;
                        const srcUid = draggedEl?.dataset?.clientEditUid || '';
                        const att = typeof transferEndpoint.getAttachment === 'function'
                            ? transferEndpoint.getAttachment(srcIdx, srcUid)
                            : null;
                        if (att) {
                            transferCoordinator.beginDrag({
                                sourceEndpoint: transferEndpoint,
                                sourceContainer: container,
                                dragItemEl: draggedEl,
                                sourceIndex: srcIdx,
                                sourceUid: srcUid,
                                attachment: att,
                                initialEvent: evt?.originalEvent || null,
                            });
                        }
                    }
                } catch (err) {
                    console.error('[AttachmentSortable] beginDrag error:', err);
                }

                const escapeDispatcher = win?.VCPNextShell?.escapeDispatcher;
                if (escapeDispatcher && typeof escapeDispatcher.register === 'function') {
                    unregisterEscape = escapeDispatcher.register({
                        priority: 1200,
                        isActive: () => dragging && !disposed,
                        close: () => cancelActiveDrag(),
                    });
                }
                doc?.addEventListener?.('keydown', onDocumentEscapeKeyDown, true);
                doc?.addEventListener?.('pointerdown', onActiveDragSecondaryButtonCancel, true);
                doc?.addEventListener?.('mousedown', onActiveDragSecondaryButtonCancel, true);
                onDragStateChange?.(true);
            },
            onChange() {
                if (disposed) return;
                pinTrailingNonItemNodes();
                resumeSnapshottedMedia(playingMediaSnapshot);
            },
            onEnd(evt) {
                const wasCancelled = cancelledByEscape;
                const beforeNodes = [...initialNodes];
                dragging = false;
                cancelledByEscape = false;
                initialNodes = [];
                container.classList?.remove?.('is-attachment-sorting');
                teardownActiveDragGuards();
                resumeSnapshottedMedia(playingMediaSnapshot);
                playingMediaSnapshot = [];
                try {
                    onDragStateChange?.(false);
                } catch (err) {
                    console.error('[AttachmentSortable] onDragStateChange error:', err);
                }

                if (disposed) {
                    try { transferCoordinator?.cancelDrag?.(); } catch { /* ignore */ }
                    return;
                }
                armClickSuppression();

                try {
                    if (wasCancelled) {
                        transferCoordinator?.cancelDrag?.();
                        pinTrailingNonItemNodes();
                        syncContainerAttachmentIndices(container, itemSelector);
                        settleOrder();
                        return;
                    }

                    if (transferEndpoint && transferCoordinator && typeof transferCoordinator.completeDrag === 'function') {
                        const crossResult = transferCoordinator.completeDrag(evt);
                        if (crossResult?.handled) {
                            // Restore origin container DOM to its pre-drag snapshot so Copy leaves origin untouched
                            // and Move delegates clean state-driven removal without dual intra-container writes.
                            for (const node of beforeNodes) {
                                if (node?.parentNode === container) {
                                    container.appendChild(node);
                                }
                            }
                            pinTrailingNonItemNodes();
                            syncContainerAttachmentIndices(container, itemSelector);
                            settleOrder();
                            return;
                        }
                    }

                    pinTrailingNonItemNodes();
                    const afterNodes = getItems();
                    commitDomOrderChange(beforeNodes, afterNodes);
                    settleOrder();
                } catch (err) {
                    console.error('[AttachmentSortable] onEnd error (isolated to preserve Sortable _nulling):', err);
                    for (const node of beforeNodes) {
                        if (node?.parentNode === container) {
                            container.appendChild(node);
                        }
                    }
                    pinTrailingNonItemNodes();
                    syncContainerAttachmentIndices(container, itemSelector);
                    settleOrder();
                }
            },
        });
    }

    return Object.freeze({
        isDragging: () => dragging,
        cancel: cancelActiveDrag,
        refreshIndices: () => {
            disableInnerNativeHtmlDrag(container);
            return syncContainerAttachmentIndices(container, itemSelector);
        },
        destroy() {
            if (disposed) return;
            if (dragging) {
                cancelActiveDrag();
            }
            disposed = true;
            clearClickSuppression();
            clearContextMenuSuppression();
            clearTapOriginGuard();
            teardownActiveDragGuards();
            container.removeEventListener('pointerdown', onPointerDownResetSuppression, true);
            container.removeEventListener('mousedown', onPointerDownResetSuppression, true);
            container.removeEventListener('click', onClickCapture, true);
            doc?.removeEventListener?.('contextmenu', onContextMenuSuppressCapture, true);
            container.removeEventListener('dragstart', onNativeDragStartGuard);
            container.removeEventListener('keydown', onKeyDown);
            if (sortableInstance) {
                try { sortableInstance.destroy(); } catch { /* ignore */ }
                sortableInstance = null;
            }
        },
    });
}

export {
    mintFreshAttachmentUid,
    resolveLiveReferenceMeta,
    toMessageAttachment,
    toComposerAttachment,
    cloneAttachmentForCopy,
    areAttachmentListsEquivalent,
} from './attachmentModelAdapter.js';
