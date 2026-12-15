import { retainMessagePreview, releaseMessagePreview } from './messagePreviewText.js';

/** One viewport owner. Keeps shells, never keeps detached content subtrees. */
export function createOffscreenDomWindow({ canEvict, evict, restore, onEvicted = null, coldMargin = 3000, warmMargin = 1500, batchSize = 3, evictBatchSize = batchSize, wakeHeightBudget = 2400 } = {}) {
    let root = null;
    let win = null;
    let frame = null;
    let disposed = false;
    let mutationObserver = null;
    let suspended = false;
    let evictionDeferred = false;
    let restoreAllTask = null;
    const yields = new Map();
    let scrollRevision = 0;
    let layoutRevision = 0;
    const entries = new Map();
    // 导出图片等需要整段 DOM 的功能先 hold 住消息：冷的立即恢复，持有期间不再回收。
    const held = new Map();
    const stats = { evicted: 0, restored: 0, protected: 0, failures: 0 };
    const properties = ['height', 'minHeight', 'maxHeight', 'boxSizing', 'overflow', 'contentVisibility'];
    const saveStyle = node => Object.fromEntries(properties.map(key => [key, node.style[key]]));
    const restoreStyle = (node, style) => { for (const key of properties) node.style[key] = style[key]; };
    const effectiveEvictBatchSize = Math.max(1, Number(evictBatchSize) || batchSize);
    const effectiveWakeHeightBudget = Number.isFinite(wakeHeightBudget) && wakeHeightBudget > 0 ? wakeHeightBudget : Infinity;
    function schedule() {
        if (disposed || !root || frame !== null) return;
        frame = win.requestAnimationFrame(() => { frame = null; void check(); });
    }
    // 测量远处未知高度的消息会强制排版：滚动停下约 100ms 后再测，近处恢复不受影响。
    let measurementTimer = null;
    // 恢复正文是异步的，快速连续滑动时视口先到、正文后到，会露出一瞬间的空白占位。
    // 按滚动速度向前多恢复一段：提前量 = 速度 × 约 0.4 秒，最多 12000 像素；回收也让开这一段，免得刚恢复又被收走。
    let lastScroll = null;
    let velocity = 0;
    function trackVelocity() {
        const now = win.performance.now();
        const top = root.scrollTop;
        if (lastScroll && now > lastScroll.at) {
            const sample = (top - lastScroll.top) / Math.max(4, now - lastScroll.at);
            velocity = Math.abs(sample) < Math.abs(velocity) ? velocity * 0.7 + sample * 0.3 : sample;
        }
        lastScroll = { at: now, top };
    }
    function lead() {
        if (!lastScroll || win.performance.now() - lastScroll.at > 300) return { up: 0, down: 0 };
        const distance = Math.min(12000, Math.abs(velocity) * 400);
        return velocity > 0 ? { up: 0, down: distance } : { up: distance, down: 0 };
    }
    function onScroll() {
        trackVelocity();
        scrollRevision++;
        suspended = false;
        if (measurementTimer !== null) win.clearTimeout(measurementTimer);
        measurementTimer = win.setTimeout(() => {
            measurementTimer = null;
            schedule();
        }, 100);
        schedule();
    }
    function anchor(preferred) {
        const bounds = root.getBoundingClientRect();
        function measure(item) {
            const rect = item.getBoundingClientRect();
            return rect.bottom > bounds.top && rect.top < bounds.bottom
                ? { item, top: rect.top, revision: scrollRevision } : null;
        }
        if (preferred?.isConnected && entries.has(preferred)) {
            const current = measure(preferred);
            if (current) return current;
        }
        for (const item of entries.keys()) {
            if (!item.isConnected || item === preferred) continue;
            const current = measure(item);
            if (current) return current;
        }
        return null;
    }
    function compensate(saved) {
        if (!saved || saved.revision !== scrollRevision || !saved.item.isConnected) return;
        // Chromium may already have applied automatic scroll anchoring. Compare
        // actual viewport positions, never add a second estimated height delta.
        const delta = saved.item.getBoundingClientRect().top - saved.top;
        // 按设备像素补偿：两倍缩放下半个 CSS 像素就是一个物理像素。
        const scale = root.ownerDocument.defaultView?.devicePixelRatio || 1;
        const pixels = Math.round(delta * scale);
        if (pixels) root.scrollTop += pixels / scale;
    }
    function wake(item, entry, preferredItem) {
        if (entry.restoring) return entry.wait;
        if (!entry.cold || !item.isConnected) return Promise.resolve();
        const version = entry.version;
        entry.restoring = true;
        entry.wait = (async () => {
            try {
                await restore(item, () => entries.get(item) === entry && entry.version === version && !disposed);
                if (entries.get(item) !== entry || entry.version !== version || disposed) return;
                // 等待正文期间滚动位置可能已经变化，scroll 事件却还没派发。
                // 解锁占位前重新量锚点位置，只补偿本次布局造成的差值。
                const savedAnchor = anchor(preferredItem);
                restoreStyle(item, entry.shellStyle);
                restoreStyle(entry.content, entry.contentStyle);
                delete item.dataset.vcpDomEvicted;
                releaseMessagePreview(entry.content);
                entry.cold = false;
                stats.restored++;
                compensate(savedAnchor);
            } catch (error) {
                stats.failures++;
                console.warn('[OffscreenDomWindow] Restore failed; retained placeholder for retry:', error);
            } finally {
                entry.restoring = false;
                entry.wait = null;
            }
        })();
        return entry.wait;
    }
    let deferredFor = null;
    async function check() {
        if (disposed || suspended || restoreAllTask || !root?.isConnected) return;
        const bounds = root.getBoundingClientRect();
        const rootWidth = root.clientWidth;
        let wakeCount = 0;
        let wakeHeight = 0;
        let remaining = false;
        let savedAnchor = null;
        const toWake = [];
        const toEvictKnown = [];
        const toEvictMeasure = [];
        const knownBudget = Math.max(effectiveEvictBatchSize, 64);
        const ahead = lead();

        // Pass 1: single pure-read classification sweep (no interleaved layout invalidations).
        for (const [item, entry] of entries) {
            if (!item.isConnected) { unobserve(item); continue; }
            const rect = item.getBoundingClientRect();
            if (!savedAnchor && rect.bottom > bounds.top && rect.top < bounds.bottom) {
                savedAnchor = { item, top: rect.top, revision: scrollRevision };
            }
            if (entry.cold) {
                const near = rect.bottom >= bounds.top - warmMargin - ahead.up && rect.top <= bounds.bottom + warmMargin + ahead.down;
                if (near && !entry.restoring) {
                    const height = Math.max(1, rect.height || Number.parseFloat(item.dataset?.vcpMeasuredHeight) || 400);
                    const distance = Math.max(0, bounds.top - rect.bottom, rect.top - bounds.bottom);
                    toWake.push({ item, entry, height, distance });
                }
                continue;
            }
            if (evictionDeferred) continue;
            const far = rect.bottom < bounds.top - coldMargin - ahead.up || rect.top > bounds.bottom + coldMargin + ahead.down;
            if (!far || entry.restoring || held.has(item)) continue;
            const knownShell = Number.parseFloat(item.dataset?.vcpKnownShellHeight);
            const knownContent = Number.parseFloat(item.dataset?.vcpKnownContentHeight);
            const knownWidth = Number.parseFloat(item.dataset?.vcpKnownWidth);
            const hasKnownDims = Number.isFinite(knownShell) && knownShell > 0
                && Number.isFinite(knownContent) && knownContent > 0
                && Number.isFinite(knownWidth) && rootWidth > 0
                && Math.abs(knownWidth - rootWidth) <= 2;
            if (hasKnownDims) {
                toEvictKnown.push({ item, entry, shellHeight: knownShell, contentHeight: knownContent });
                continue;
            }
            if (measurementTimer === null) toEvictMeasure.push([item, entry]);
        }

        // Registration order can put distant previews ahead of visible text after a jump.
        toWake.sort((a, b) => a.distance - b.distance);
        for (const { item, entry, height } of toWake) {
            if (wakeCount >= batchSize || (wakeCount && wakeHeight + height > effectiveWakeHeightBudget + ahead.up + ahead.down)) {
                remaining = true;
                continue;
            }
            wakeCount++;
            wakeHeight += height;
            void wake(item, entry, savedAnchor?.item);
        }
        // Measuring distant shells forces layout; don't charge it to the restore frame.
        const previous = deferredFor;
        deferredFor = null;
        if (wakeCount && toWake[0].item !== previous && (toEvictKnown.length || toEvictMeasure.length)) {
            deferredFor = toWake[0].item;
            schedule();
            return;
        }

        if (toEvictKnown.length > 0 || toEvictMeasure.length > 0) {
            // Read global focus/selection once while layout is still clean so per-item
            // canEvict() checks never inspect Selection after contentVisibility writes.
            const doc = root.ownerDocument;
            const view = doc?.defaultView;
            const rawSelection = view?.getSelection?.() || null;
            const hasActiveSelection = Boolean(rawSelection && rawSelection.rangeCount > 0 && !rawSelection.isCollapsed);
            const activeElement = doc?.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
            const evictContext = {
                selection: hasActiveSelection ? rawSelection : null,
                activeElement,
            };

            const ready = [];
            for (const { item, entry, shellHeight, contentHeight } of toEvictKnown) {
                if (!canEvict?.(item, evictContext)) { stats.protected++; continue; }
                const content = item.querySelector('.md-content');
                if (!content) continue;
                if (ready.length >= knownBudget) { remaining = true; break; }
                ready.push({
                    item,
                    entry,
                    content,
                    shellStyle: saveStyle(item),
                    contentStyle: saveStyle(content),
                    shellHeight,
                    contentHeight,
                });
            }

            if (toEvictMeasure.length > 0) {
                // Stage 1 (pure read): filter all evictable candidates before mutating any styles.
                const candidates = [];
                for (const [item, entry] of toEvictMeasure) {
                    if (!canEvict?.(item, evictContext)) { stats.protected++; continue; }
                    const content = item.querySelector('.md-content');
                    if (!content) continue;
                    if (candidates.length >= effectiveEvictBatchSize) { remaining = true; break; }
                    candidates.push({
                        item,
                        entry,
                        content,
                        shellStyle: saveStyle(item),
                        contentStyle: saveStyle(content),
                    });
                }
                // Stage 2 (pure write): reveal offscreen subtrees in one batch before reading rects.
                for (const candidate of candidates) {
                    candidate.item.style.contentVisibility = 'visible';
                }
                // Stage 3 (batch read): measure all revealed nodes with a single Blink layout pass.
                for (const candidate of candidates) {
                    const shellHeight = candidate.item.getBoundingClientRect().height;
                    const contentHeight = candidate.content.getBoundingClientRect().height;
                    if (!(shellHeight > 0) || !(contentHeight > 0)) {
                        restoreStyle(candidate.item, candidate.shellStyle);
                        continue;
                    }
                    ready.push({ ...candidate, shellHeight, contentHeight });
                }
            }

            let evictedInBatch = 0;
            for (const { item, entry, content, shellStyle, contentStyle, shellHeight, contentHeight } of ready) {
                entry.shellStyle = shellStyle;
                entry.contentStyle = contentStyle;
                entry.content = content;
                entry.layoutRevision = layoutRevision;
                try {
                    retainMessagePreview(content);
                    evict(item);
                    for (const [node, height] of [[item, shellHeight], [content, contentHeight]]) {
                        node.style.height = node.style.minHeight = node.style.maxHeight = `${height}px`;
                        node.style.boxSizing = 'border-box';
                        node.style.overflow = 'hidden';
                    }
                    item.dataset.vcpDomEvicted = 'true';
                    item.dataset.vcpMeasuredHeight = String(shellHeight);
                    content.replaceChildren();
                    entry.cold = true;
                    stats.evicted++;
                    evictedInBatch++;
                    onEvicted?.(item, { shellHeight, contentHeight, rootWidth });
                } catch (error) {
                    releaseMessagePreview(content);
                    restoreStyle(item, shellStyle);
                    restoreStyle(content, contentStyle);
                    stats.failures++;
                    console.warn('[OffscreenDomWindow] Eviction failed:', error);
                }
            }
            if (evictedInBatch > 0) compensate(savedAnchor);
        }
        if (remaining) schedule();
    }
    function unobserve(item) {
        const entry = entries.get(item);
        if (!entry) return;
        entry.version++;
        entries.delete(item);
        if (entry.cold) {
            restoreStyle(item, entry.shellStyle);
            restoreStyle(entry.content, entry.contentStyle);
        }
        releaseMessagePreview(entry.content);
        delete item.dataset.vcpDomEvicted;
    }
    // 返回 release()；恢复失败的消息仍带 data-vcp-dom-evicted，调用方据此报错。
    async function hold(items) {
        const list = [...new Set(items)].filter(item => item?.isConnected);
        for (const item of list) held.set(item, (held.get(item) || 0) + 1);
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            for (const item of list) {
                const count = (held.get(item) || 1) - 1;
                if (count > 0) held.set(item, count);
                else held.delete(item);
            }
            schedule();
        };
        try {
            await Promise.all(list.map(item => {
                const entry = entries.get(item);
                return entry?.cold || entry?.restoring ? wake(item, entry) : undefined;
            }));
        } catch (error) {
            release();
            throw error;
        }
        return release;
    }
    function observe(item) {
        if (!root?.contains(item)) return;
        if (!entries.has(item)) entries.set(item, { cold: false, restoring: false, version: 0 });
        schedule();
    }
    function observeCold(item, { shellHeight, contentHeight, content, rootWidth } = {}) {
        if (disposed || !root?.contains(item) || !content) return false;
        if (!(shellHeight > 0) || !(contentHeight > 0)) return false;
        if (entries.has(item)) return entries.get(item).cold === true;
        const shellStyle = saveStyle(item);
        const contentStyle = saveStyle(content);
        for (const [node, height] of [[item, shellHeight], [content, contentHeight]]) {
            node.style.height = node.style.minHeight = node.style.maxHeight = `${height}px`;
            node.style.boxSizing = 'border-box';
            node.style.overflow = 'hidden';
        }
        item.dataset.vcpDomEvicted = 'true';
        item.dataset.vcpMeasuredHeight = String(shellHeight);
        item.dataset.vcpKnownShellHeight = String(shellHeight);
        item.dataset.vcpKnownContentHeight = String(contentHeight);
        if (Number.isFinite(rootWidth) && rootWidth > 0) {
            item.dataset.vcpKnownWidth = String(rootWidth);
        }
        entries.set(item, {
            cold: true,
            restoring: false,
            version: 0,
            shellStyle,
            contentStyle,
            content,
            layoutRevision,
        });
        stats.evicted++;
        return true;
    }
    function destroy() {
        disposed = true;
        if (frame !== null) win?.cancelAnimationFrame(frame);
        frame = null;
        for (const [id, resolve] of yields) { win.cancelAnimationFrame(id); resolve(); }
        yields.clear();
        mutationObserver?.disconnect();
        mutationObserver = null;
        root?.removeEventListener('scroll', onScroll);
        if (measurementTimer !== null) win.clearTimeout(measurementTimer);
        measurementTimer = null;
        win?.removeEventListener('resize', onResize);
        for (const item of entries.keys()) unobserve(item);
        root = null;
    }
    function onResize() {
        layoutRevision++;
        // Cold heights are stale after width/font changes. Restore bounded chunks;
        // never erase their dimensions before the replacement is ready.
        void restoreAll().then(() => { suspended = false; schedule(); });
    }
    function restoreAll() {
        if (restoreAllTask) return restoreAllTask;
        suspended = true;
        restoreAllTask = (async () => {
            let count = 0;
            for (const [item, entry] of entries) {
                if (disposed) return;
                if (!entry.cold) continue;
                await wake(item, entry);
                if (++count % batchSize === 0) {
                    await new Promise(resolve => {
                        const id = win.requestAnimationFrame(() => { yields.delete(id); resolve(); });
                        yields.set(id, resolve);
                    });
                }
            }
        })().finally(() => { restoreAllTask = null; });
        return restoreAllTask;
    }
    return Object.freeze({
        initialize(container) {
            root = container;
            win = root.ownerDocument.defaultView;
            disposed = false;
            root.addEventListener('scroll', onScroll, { passive: true });
            win.addEventListener('resize', onResize);
            mutationObserver = new win.MutationObserver(records => {
                for (const { target } of records) {
                    if (entries.get(target)?.cold && target.matches('.streaming, .thinking, .editing')) unobserve(target);
                }
            });
            mutationObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ['class'] });
        },
        observe, observeCold, unobserve, check, restoreAll, hold, invalidateLayout: onResize, destroy,
        setEvictionDeferred(deferred) {
            const next = Boolean(deferred);
            if (evictionDeferred === next) return;
            evictionDeferred = next;
            if (!next) schedule();
        },
        getStats: () => ({ ...stats, tracked: entries.size, cold: [...entries.values()].filter(entry => entry.cold).length }),
    });
}