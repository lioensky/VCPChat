export function createMessageLayoutCache({ getReferences, visibilityOptimizer, buildRenderSourceFingerprint }) {
    const KNOWN_MESSAGE_HEIGHT_MAX_ENTRIES = 2500;
    const knownMessageHeights = new Map();
    let cachedShellWidth = 0;
    let cachedOverflowShellWidth = 0;
    let cachedScrollbarWidth = 0;
    let cachedVerticalChrome = null;

    function refreshCachedScrollbarMetrics(renderRoot = null) {
        const root = renderRoot || getReferences()?.chatMessagesDiv;
        if (!root) return 0;
        const scrollContainer = root.closest?.('.chat-messages-container') || root;
        const rootWidth = root.clientWidth || 0;
        if (rootWidth > 0 && scrollContainer.scrollHeight > scrollContainer.clientHeight) {
            const sb = Math.max(0, (scrollContainer.offsetWidth || 0) - (scrollContainer.clientWidth || 0));
            if (sb >= 0 && sb <= 32) cachedScrollbarWidth = sb;
            cachedOverflowShellWidth = rootWidth;
            cachedShellWidth = rootWidth;
        }
        return rootWidth;
    }

    function resolveExpectedOverflowShellWidth(renderRoot = null, messageCount = 0) {
        const root = renderRoot || getReferences()?.chatMessagesDiv;
        const liveWidth = root?.clientWidth || cachedShellWidth || 0;
        if (!(liveWidth > 0)) return cachedOverflowShellWidth || 0;
        const scrollContainer = root?.closest?.('.chat-messages-container') || root;
        if (scrollContainer && scrollContainer.scrollHeight > scrollContainer.clientHeight) {
            return liveWidth;
        }
        if (messageCount > 5 && cachedScrollbarWidth > 0) {
            const predicted = Math.max(1, liveWidth - cachedScrollbarWidth);
            if (cachedOverflowShellWidth > 0 && Math.abs(cachedOverflowShellWidth - predicted) <= 2) {
                return cachedOverflowShellWidth;
            }
            return predicted;
        }
        return liveWidth;
    }

    function matchesShellWidth(knownWidth, targetWidth, altWidth = 0) {
        if (!(knownWidth > 0)) return false;
        if (targetWidth > 0 && Math.abs(knownWidth - targetWidth) <= 2) return true;
        if (altWidth > 0 && Math.abs(knownWidth - altWidth) <= 2) return true;
        return false;
    }

    function readVerticalChromeOnce(item) {
        if (cachedVerticalChrome !== null) return cachedVerticalChrome;
        const view = item?.ownerDocument?.defaultView;
        if (!view?.getComputedStyle) return 0;
        const cs = view.getComputedStyle(item);
        const total = (Number.parseFloat(cs.paddingTop) || 0)
            + (Number.parseFloat(cs.paddingBottom) || 0)
            + (Number.parseFloat(cs.borderTopWidth) || 0)
            + (Number.parseFloat(cs.borderBottomWidth) || 0);
        cachedVerticalChrome = Number.isFinite(total) && total >= 0 ? total : 0;
        return cachedVerticalChrome;
    }

    function computeMessageSourceSignature(message) {
        if (!message || typeof message !== 'object') return '';
        const contentSig = typeof message.content === 'string'
            ? `s:${buildRenderSourceFingerprint(message.content)}`
            : `o:${typeof message.content?.text === 'string' ? buildRenderSourceFingerprint(message.content.text) : '0'}`;
        let segSig = 'g:0';
        if (Array.isArray(message.assistantSegments)) {
            const parts = [String(message.assistantSegments.length)];
            for (let i = 0; i < message.assistantSegments.length; i++) {
                const seg = message.assistantSegments[i];
                if (seg?.tool_call_draft) parts.push(`d:${buildRenderSourceFingerprint(JSON.stringify(seg.tool_call_draft))}`);
                if (typeof seg?.content === 'string') {
                    parts.push(`c:${buildRenderSourceFingerprint(seg.content)}`);
                } else if (Array.isArray(seg?.tool_calls)) {
                    const tcSig = seg.tool_calls.map(tc => {
                        const name = tc?.function?.name || tc?.name || '';
                        const args = typeof tc?.function?.arguments === 'string'
                            ? tc.function.arguments
                            : JSON.stringify(tc?.function?.arguments ?? tc?.arguments ?? '');
                        return `${tc?.id || ''}:${name}:${buildRenderSourceFingerprint(args)}`;
                    }).join(',');
                    parts.push(`t:${seg.tool_calls.length}:${tcSig}`);
                } else {
                    parts.push(`k:${seg?.type || ''}`);
                }
            }
            segSig = `g:${parts.join(';')}`;
        }
        let attSig = 'a:0';
        if (Array.isArray(message.attachments) && message.attachments.length > 0) {
            const parts = message.attachments.map(att => {
                const fp = `${att?.id || ''}|${att?._clientEditUid || ''}|${att?.name || ''}|${att?.type || ''}|${att?.src || ''}|${att?.internalPath || ''}|${att?.size || ''}|${att?.hiddenInContext === true ? 1 : 0}|${att?.excludedFromContext === true ? 1 : 0}|${att?.isLiveReference === true ? 1 : 0}|${att?.updatedAt || ''}`;
                return buildRenderSourceFingerprint(fp);
            });
            attSig = `a:${message.attachments.length}:${parts.join(';')}`;
        }
        return `${message.role || ''}|${message.isThinking ? 1 : 0}|${message.excludedFromContext === true ? 1 : 0}|${contentSig}|${segSig}|${attSig}`;
    }

    function recordKnownMessageHeight(item, explicitDims = null) {
        const id = item?.dataset?.messageId;
        const renderRoot = getReferences()?.chatMessagesDiv;
        const rootWidth = Number.isFinite(explicitDims?.shellWidth) && explicitDims.shellWidth > 0
            ? explicitDims.shellWidth
            : (renderRoot?.clientWidth || cachedShellWidth || (Number.isFinite(explicitDims?.rootWidth) ? explicitDims.rootWidth : 0));
        const containerWidth = Number.isFinite(explicitDims?.rootWidth) && explicitDims.rootWidth > 0
            ? explicitDims.rootWidth
            : (renderRoot?.closest?.('.chat-messages-container')?.clientWidth || rootWidth);
        if (!id || !(rootWidth > 0)) return;
        const explicitHeight = typeof explicitDims === 'number' ? explicitDims : explicitDims?.shellHeight;
        const explicitContent = typeof explicitDims === 'object' && explicitDims ? explicitDims.contentHeight : null;
        const height = Number.isFinite(explicitHeight) && explicitHeight > 0
            ? explicitHeight
            : Number.parseFloat(item.dataset?.vcpMeasuredHeight);
        if (!Number.isFinite(height) || !(height > 0)) return;
        const reliable = (Number.isFinite(explicitHeight) && explicitHeight > 0)
            || item.dataset?.vcpDomEvicted === 'true'
            || height > 120
            || visibilityOptimizer.isMessageInHotZone?.(item) === true;
        if (!reliable) return;
        const prev = knownMessageHeights.get(id);
        const sameWidthPrev = prev && Math.abs(prev.width - rootWidth) <= 2 ? prev : null;
        const contentHeight = Number.isFinite(explicitContent) && explicitContent > 0
            ? explicitContent
            : (sameWidthPrev?.contentHeight ?? null);
        const chrome = readVerticalChromeOnce(item);
        const intrinsicHeight = Math.max(1, height - chrome);
        const evictable = explicitDims?.evictable === true ? true : Boolean(sameWidthPrev?.evictable);
        const previewText = typeof explicitDims?.previewText === 'string'
            ? explicitDims.previewText
            : (sameWidthPrev?.previewText ?? null);
        const signature = typeof explicitDims?.signature === 'string'
            ? explicitDims.signature
            : (sameWidthPrev?.signature ?? null);
        if (knownMessageHeights.has(id)) knownMessageHeights.delete(id);
        knownMessageHeights.set(id, {
            shellHeight: height,
            contentHeight,
            intrinsicHeight,
            width: rootWidth,
            containerWidth,
            evictable,
            previewText,
            signature,
        });
        while (knownMessageHeights.size > KNOWN_MESSAGE_HEIGHT_MAX_ENTRIES) {
            const oldest = knownMessageHeights.keys().next().value;
            if (oldest === undefined) break;
            knownMessageHeights.delete(oldest);
        }
    }

    function applyKnownMessageHeight(messageItem, message, renderRoot, expectedWidthHint = 0) {
        const messageId = message?.id;
        if (!messageItem || !messageId) return;
        const known = knownMessageHeights.get(messageId);
        if (!known) return;
        const liveWidth = renderRoot?.clientWidth || cachedShellWidth || 0;
        const expectedWidth = expectedWidthHint > 0
            ? expectedWidthHint
            : resolveExpectedOverflowShellWidth(renderRoot, getReferences()?.currentChatHistoryRef?.get?.()?.length || 0);
        if (!matchesShellWidth(known.width, expectedWidth, liveWidth)) return;
        knownMessageHeights.delete(messageId);
        knownMessageHeights.set(messageId, known);
        const intrinsic = known.intrinsicHeight > 0 ? known.intrinsicHeight : known.shellHeight;
        messageItem.style.containIntrinsicSize = `auto ${intrinsic}px`;
        messageItem.dataset.vcpMeasuredHeight = String(known.shellHeight);
        if (known.contentHeight > 0 && known.signature && known.signature === computeMessageSourceSignature(message)) {
            messageItem.dataset.vcpKnownShellHeight = String(known.shellHeight);
            messageItem.dataset.vcpKnownContentHeight = String(known.contentHeight);
            messageItem.dataset.vcpKnownWidth = String(known.containerWidth || known.width);
        }
    }

    function refreshKnownMessageSignature(messageId, updatedMessage) {
        if (!messageId || !updatedMessage || !knownMessageHeights.has(messageId)) return;
        const prev = knownMessageHeights.get(messageId);
        if (prev) {
            knownMessageHeights.set(messageId, {
                ...prev,
                signature: computeMessageSourceSignature(updatedMessage),
            });
        }
    }

    function clearLayoutCache() {
        knownMessageHeights.clear();
        cachedShellWidth = 0;
        cachedOverflowShellWidth = 0;
        cachedScrollbarWidth = 0;
        cachedVerticalChrome = null;
    }

    return {
        knownMessageHeights, refreshCachedScrollbarMetrics, resolveExpectedOverflowShellWidth, matchesShellWidth, computeMessageSourceSignature, recordKnownMessageHeight, applyKnownMessageHeight, refreshKnownMessageSignature, clearLayoutCache,
        get cachedShellWidth() { return cachedShellWidth; },
        set cachedShellWidth(value) { cachedShellWidth = value; },
        get cachedOverflowShellWidth() { return cachedOverflowShellWidth; },
    };
}
