export function createHistoryRenderScheduler({
    getReferences, getOffscreenWindow, streamManager, emoticonUrlFixer, projectForgeTopicSurface,
    renderHtmlCacheStats, buildTurnDepthMap, layout, renderTaskOwner, sessionRemovedIdsByRoot,
    invalidateRenderSession, isRenderSessionActive, getActiveRenderSessionId, isHistoryStale,
    replaceStaleHistory, renderMessageBatch,
}) {
    const { knownMessageHeights, refreshCachedScrollbarMetrics, resolveExpectedOverflowShellWidth,
        matchesShellWidth, computeMessageSourceSignature } = layout;

    /**
     * Renders a complete chat history with progressive loading for better UX.
     * First shows the latest 5 messages, then loads older messages in batches of 10.
     * @param {Array<Message>} history The chat history to render.
     * @param {Object} options Rendering options
     * @param {number} options.initialBatch - Number of latest messages to show first (default: 5)
     * @param {number} options.batchSize - Size of subsequent batches (default: 10)
     * @param {number} options.batchDelay - Delay between batches in ms (default: 100)
     * @param {boolean} options.replaceExisting - 旧内容（markHistoryStale）留到首批挂载的同一帧再撤
     * @param {[string, string]|null} options.anchorRange - 续读：首批只画这两条消息之间（从前一条的上一条起），更新的随后接在下面
     * @param {Function|null} options.resumeReading - 首批挂上后定位到续读位置，返回 false 时照常落底
     * @param {Function|null} options.onFirstMount - 首批挂上的同一帧调用
     */
    async function renderHistory(history, options = {}) {
        const renderRoot = options.root || getReferences().chatMessagesDiv;
        layout.cachedShellWidth = renderRoot?.clientWidth || layout.cachedShellWidth;
        renderRoot.setAttribute('data-vcp-projectforge-root', '');
        projectForgeTopicSurface.replaceHistory(renderRoot, history || []);
        // 让新会话之前先看旧内容是否在等替换：作废旧会话会清掉这个标记。
        const replaceExisting = options.replaceExisting === true && isHistoryStale(renderRoot);
        const renderSessionId = invalidateRenderSession(renderRoot);
        const sessionRemovedIds = new Set();
        if (renderRoot) sessionRemovedIdsByRoot.set(renderRoot, sessionRemovedIds);
        getReferences().uiHelper.resetChatScrollFollow?.();
        // One presentation boundary per history load, not one animation per card.
        // Reveal the mounted base before time-sliced math; keep layout available
        // for the existing scroll scheduler throughout preparation.
        renderRoot.dataset.vcpHistoryPresentation = replaceExisting ? 'stale' : 'preparing';
        const revealFirstBatch = async () => {
            await renderTaskOwner.animationFrame(renderRoot, () => {
                if (!isRenderSessionActive(renderSessionId)) return;
                renderRoot.dataset.vcpHistoryPresentation = 'ready';
            });
        };

        try {
            const {
                batchSize = 10,
                batchDelay = 100
            } = options;
            // 续读：首批从锚点的上一条画到多记的那半屏，newerCount 条更新的消息随后接在下面。
            const indexOf = id => (id ? (history || []).findIndex(message => message?.id === id) : -1);
            const anchorIndex = indexOf(options.anchorRange?.[0]);
            const lastIndex = Math.max(anchorIndex, indexOf(options.anchorRange?.[1]));
            const anchorBatch = anchorIndex < 0 ? 0 : history.length - Math.max(0, anchorIndex - 1);
            const initialBatch = anchorBatch || (options.initialBatch ?? 5);
            const newerCount = anchorBatch ? history.length - 1 - lastIndex : 0;
            const lockHistoryPhase = !anchorBatch
                && renderRoot === getReferences().chatMessagesDiv
                && history?.length > initialBatch;

            // 核心修复：在开始批量渲染前，只等待一次依赖项。
            await emoticonUrlFixer.initialize(getReferences().electronAPI);
            if (!isRenderSessionActive(renderSessionId)) return;

            if (!history || history.length === 0) {
                if (replaceExisting && isHistoryStale(renderRoot)) {
                    replaceStaleHistory(renderRoot);
                    getReferences().messageCommands.syncNextUiEmptyStateWithMessages?.();
                }
                return;
            }

            const expectedShellWidth = resolveExpectedOverflowShellWidth(renderRoot, history.length);
            const renderContext = {
                depthMap: buildTurnDepthMap(history),
                root: options.root || null,
                deferHeavy: true,
                expectedShellWidth,
                // 只在第一次挂载时撤旧内容；后面补更早消息的批次沿用同一个上下文。
                beforeFirstMount: replaceExisting ? () => { if (isHistoryStale(renderRoot)) replaceStaleHistory(renderRoot); } : null,
                onFirstBatchMounted: async () => {
                    if (!isRenderSessionActive(renderSessionId)) return;
                    if (lockHistoryPhase) {
                        const anchor = renderRoot.querySelector(':scope > .message-item');
                        if (anchor) {
                            const spacer = renderRoot.ownerDocument.createElement('div');
                            spacer.className = 'vcp-subpixel-spacer';
                            spacer.setAttribute('aria-hidden', 'true');
                            spacer.style.cssText = 'height:0;flex:none;pointer-events:none;overflow-anchor:none';
                            renderRoot.prepend(spacer);
                            renderRoot._vcpHistoryPhase = { anchor, spacer, active: true };
                        }
                    }
                    options.onFirstMount?.();
                    // Commit the starting viewport before any first-batch hot-zone decision.
                    if (!options.resumeReading?.()) {
                        getReferences().uiHelper.scrollToBottom({ immediate: true });
                    }
                    if (!replaceExisting) await revealFirstBatch();
                    // 首批已在画面上：告诉调用方可以往后面接内容了（进行中的回复）。
                    options.onFirstBatchMounted?.();
                    // A second frame gives the revealed base content a paint
                    // opportunity before formula compilation starts in microtasks.
                    await renderTaskOwner.animationFrame(renderRoot, () => {});
                },
            };

            // 如果消息数量很少，直接使用原来的方式渲染
            if (history.length <= initialBatch && !newerCount) {
                return await renderMessageBatch(history, true, renderSessionId, renderContext);
            }

            // 若已知尾部少于 initialBatch 条消息的累计实测高度已超 3200px，则 initialBatch 内
            // 更靠上的已淘汰大消息不必先全量挂载再立即回收，直接归入 olderMessages 走冷壳直出。
            let effectiveInitialCount = Math.min(initialBatch, history.length);
            if (!anchorBatch && getOffscreenWindow() && expectedShellWidth > 0 && effectiveInitialCount > 2) {
                const liveWidth = renderRoot?.clientWidth || layout.cachedShellWidth || 0;
                let tailHeight = 0;
                let keepCount = 0;
                for (let i = history.length - 1; i >= history.length - effectiveInitialCount; i--) {
                    const msg = history[i];
                    const known = msg?.id ? knownMessageHeights.get(msg.id) : null;
                    const widthMatches = Boolean(known && matchesShellWidth(known.width, expectedShellWidth, liveWidth));
                    if (keepCount >= 2
                        && tailHeight > 3200
                        && widthMatches
                        && known.evictable === true
                        && known.shellHeight > 0
                        && known.contentHeight > 0
                        && typeof known.previewText === 'string'
                        && !msg.isThinking
                        && !streamManager.isMessageActive?.(msg.id)
                        && known.signature === computeMessageSourceSignature(msg)) {
                        break;
                    }
                    keepCount++;
                    tailHeight += widthMatches ? known.shellHeight : 180;
                }
                if (keepCount >= 2 && keepCount < effectiveInitialCount) {
                    effectiveInitialCount = keepCount;
                }
            }

            console.debug(`[MessageRenderer] 开始分批渲染 ${history.length} 条消息，首批 ${effectiveInitialCount} 条，后续每批 ${batchSize} 条`);

            // 分离最新的消息和历史消息
            const latestMessages = history.slice(-effectiveInitialCount);
            const olderMessages = history.slice(0, -effectiveInitialCount);

            // 第一阶段：立即渲染最新的消息
            const hitsBeforeInitial = renderHtmlCacheStats.hits;
            const missesBeforeInitial = renderHtmlCacheStats.misses;
            const skipsBeforeInitial = renderHtmlCacheStats.skips;
            const firstMessages = latestMessages.slice(0, latestMessages.length - newerCount);
            const newerMessages = latestMessages.slice(firstMessages.length);
            const firstMounted = await renderMessageBatch(firstMessages, true, renderSessionId, {
                ...renderContext, anchored: anchorBatch > 0,
            });
            if (!isRenderSessionActive(renderSessionId)) return;
            // 接在首批最后一条后面；这期间新发的消息已经在末尾，不会被插到前面。
            let tail = firstMounted?.at?.(-1) || null;
            for (let i = 0; i < newerMessages.length; i += 5) {
                const mounted = await renderMessageBatch(newerMessages.slice(i, i + 5), false, renderSessionId, {
                    ...renderContext, beforeFirstMount: null, onFirstBatchMounted: null, insertAfter: tail,
                });
                if (!isRenderSessionActive(renderSessionId)) return;
                tail = mounted?.at?.(-1) || tail;
            }
            const initialCacheSignal = {
                hits: renderHtmlCacheStats.hits - hitsBeforeInitial,
                misses: renderHtmlCacheStats.misses - missesBeforeInitial,
                skips: renderHtmlCacheStats.skips - skipsBeforeInitial,
            };
            console.debug(`[MessageRenderer] 首批 ${latestMessages.length} 条最新消息已渲染`);

            // 第二阶段：分批渲染历史消息（从旧到新）
            if (olderMessages.length > 0) {
                const deferEvictionForWarm = (initialCacheSignal.hits > 0
                    && initialCacheSignal.misses === 0
                    && initialCacheSignal.skips === 0)
                    || olderMessages.some(msg => msg?.id && knownMessageHeights.get(msg.id)?.evictable === true);
                if (deferEvictionForWarm) getOffscreenWindow()?.setEvictionDeferred?.(true);
                try {
                    await renderOlderMessagesInBatches(olderMessages, batchSize, batchDelay, renderSessionId, {
                        ...renderContext,
                        latestMessages,
                        initialCacheSignal,
                    });
                } finally {
                    if (deferEvictionForWarm) getOffscreenWindow()?.setEvictionDeferred?.(false);
                }
            }

            if (!isRenderSessionActive(renderSessionId)) return;

            // 最终滚动到底部
            getReferences().uiHelper.scrollToBottom({ immediate: !!renderRoot._vcpHistoryPhase?.active });
            console.debug(`[MessageRenderer] 所有 ${history.length} 条消息渲染完成`);
        } finally {
            if (renderRoot && sessionRemovedIdsByRoot.get(renderRoot) === sessionRemovedIds) {
                sessionRemovedIdsByRoot.delete(renderRoot);
            }
            // Retain the final spacer height until navigation, but stop adjusting it.
            if (isRenderSessionActive(renderSessionId) && renderRoot._vcpHistoryPhase) {
                renderRoot._vcpHistoryPhase.active = false;
            }
            // 失败时不保留无法交互的旧话题；过期任务不能撤下更新一代的内容。
            if (isRenderSessionActive(renderSessionId)) {
                if (replaceExisting && isHistoryStale(renderRoot)) {
                    replaceStaleHistory(renderRoot);
                    getReferences().messageCommands.syncNextUiEmptyStateWithMessages?.();
                } else if (renderRoot.dataset.vcpHistoryPresentation === 'preparing') {
                    delete renderRoot.dataset.vcpHistoryPresentation;
                }
            }
            if (isRenderSessionActive(renderSessionId)) {
                const Ev = renderRoot?.ownerDocument?.defaultView?.CustomEvent;
                if (typeof Ev === 'function') {
                    renderRoot.dispatchEvent(new Ev('vcp:history-render-settled'));
                }
            }
        }
    }

    /**
     * 分批渲染历史消息
     * @param {Array<Message>} olderMessages 历史消息数组
     * @param {number} batchSize 每批大小
     * @param {number} batchDelay 批次间延迟
     */
    /**
     * 智能批量渲染：使用 requestIdleCallback 在浏览器空闲时渲染
     */
    async function renderOlderMessagesInBatches(olderMessages, batchSize, batchDelay, renderSessionId = null, renderContext = {}) {
        renderSessionId ||= getActiveRenderSessionId(renderContext.root || getReferences().chatMessagesDiv);
        const initialSignal = renderContext.initialCacheSignal;
        let warmMode = Boolean(
            initialSignal && initialSignal.hits > 0 && initialSignal.misses === 0 && initialSignal.skips === 0
        );
        const safeBatchSize = Math.max(1, Number(batchSize) || 10);
        const baseWarmBatchSize = batchDelay > 0 ? Math.max(safeBatchSize * 6, 72) : safeBatchSize;
        const preEvictMap = new Map();
        const batchRenderRoot = renderContext.root || getReferences().chatMessagesDiv;
        refreshCachedScrollbarMetrics(batchRenderRoot);
        const totalHistoryCount = (Array.isArray(renderContext.latestMessages) ? renderContext.latestMessages.length : 0) + olderMessages.length;
        const expectedWidth = renderContext.expectedShellWidth || resolveExpectedOverflowShellWidth(batchRenderRoot, totalHistoryCount);
        const liveWidth = batchRenderRoot?.clientWidth || layout.cachedShellWidth || 0;
        if (getOffscreenWindow() && (expectedWidth > 0 || liveWidth > 0)) {
            let distanceBelow = 0;
            const latestList = Array.isArray(renderContext.latestMessages) ? renderContext.latestMessages : [];
            for (const latestMsg of latestList) {
                const knownLatest = latestMsg?.id ? knownMessageHeights.get(latestMsg.id) : null;
                distanceBelow += (knownLatest && matchesShellWidth(knownLatest.width, expectedWidth, liveWidth))
                    ? knownLatest.shellHeight
                    : 180;
            }
            for (let i = olderMessages.length - 1; i >= 0; i--) {
                const msg = olderMessages[i];
                const known = msg?.id ? knownMessageHeights.get(msg.id) : null;
                const widthMatches = Boolean(known && matchesShellWidth(known.width, expectedWidth, liveWidth));
                if (distanceBelow > 3200
                    && widthMatches
                    && known.evictable === true
                    && known.shellHeight > 0
                    && known.contentHeight > 0
                    && typeof known.previewText === 'string'
                    && !msg.isThinking
                    && !streamManager.isMessageActive?.(msg.id)
                    && known.signature === computeMessageSourceSignature(msg)) {
                    preEvictMap.set(msg.id, known);
                }
                distanceBelow += widthMatches ? known.shellHeight : 180;
            }
        }
        const warmBatchSize = (batchDelay > 0 && preEvictMap.size > 0 && preEvictMap.size >= olderMessages.length * 0.5)
            ? Math.max(baseWarmBatchSize, 160)
            : baseWarmBatchSize;
        let cursor = olderMessages.length;

        while (cursor > 0) {
            if (!isRenderSessionActive(renderSessionId)) return;

            const step = warmMode ? warmBatchSize : safeBatchSize;
            const startIndex = Math.max(0, cursor - step);
            const batch = olderMessages.slice(startIndex, cursor);
            cursor = startIndex;

            const hitsBefore = renderHtmlCacheStats.hits;
            const missesBefore = renderHtmlCacheStats.misses;
            const skipsBefore = renderHtmlCacheStats.skips;
            let preEvictedInBatch = 0;
            if (preEvictMap.size > 0) {
                for (const msg of batch) {
                    if (preEvictMap.has(msg?.id)) preEvictedInBatch++;
                }
            }

            const renderRoot = renderContext.root || getReferences().chatMessagesDiv;
            await renderMessageBatch(batch, false, renderSessionId, {
                ...renderContext,
                preEvictMap,
                prependHistory: true,
                deferHeavy: true,
                warmBatch: warmMode,
            });

            if (!isRenderSessionActive(renderSessionId)) return;

            const batchHits = renderHtmlCacheStats.hits - hitsBefore;
            const batchMisses = renderHtmlCacheStats.misses - missesBefore;
            const batchSkips = renderHtmlCacheStats.skips - skipsBefore;
            const batchFullyCached = (batchHits + preEvictedInBatch) > 0 && batchMisses === 0 && batchSkips === 0;

            if (batchMisses > 0 || batchSkips > 0) {
                warmMode = false;
            } else if (batchFullyCached) {
                warmMode = true;
            }

            // 冷渲染维持温和退避；已命中模板缓存的批次元数据就绪，仅靠动画帧让出绘制窗口即可，不再空等 80ms。
            if (cursor > 0 && batchDelay > 0 && !batchFullyCached) {
                const actualDelay = batch.length < safeBatchSize / 2 ? batchDelay / 2 : batchDelay;
                const ownerWindow = renderRoot.ownerDocument?.defaultView;
                if (typeof ownerWindow?.setTimeout !== 'function') return;
                await new Promise(resolve => ownerWindow.setTimeout(resolve, actualDelay));
            }
        }
    }

    return renderHistory;
}
