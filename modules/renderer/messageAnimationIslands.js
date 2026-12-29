import { collectStrictAnimationIslands } from './strictAnimationIsland.js';
import { processAnimationsInContent as processOwnedAnimations, cleanupAnimationsInContent as cleanupOwnedAnimations } from './animation.js';

export function createMessageAnimationIslands({ surfaceId, visibilityOptimizer, isDisposed }) {
    const ownedAnimationContents = new Set();

    function processAnimationsInContent(content, animationOptions = {}) {
        if (isDisposed()) return;
        const controller = processOwnedAnimations(content, visibilityOptimizer, animationOptions);
        if (controller && !ownedAnimationContents.has(content)) {
            ownedAnimationContents.add(content);
            controller.own(() => ownedAnimationContents.delete(content));
        }
        return controller;
    }
    function cleanupAnimationsInContent(content) {
        // Mount roots may be independent stable islands, not just .md-content.
        const records = animationIslandsByMessage.get(content?.closest?.('.message-item'));
        if (records) {
            for (const [key, record] of records) {
                if (record.node && (record.node === content || content?.contains?.(record.node))) records.delete(key);
            }
        }
        for (const root of [...ownedAnimationContents]) {
            if (root === content || content?.contains?.(root)) {
                ownedAnimationContents.delete(root);
                cleanupOwnedAnimations(root);
            }
        }
        cleanupOwnedAnimations(content);
    }

    const animationIslandsByMessage = new WeakMap();
    let animationIslandSequence = 0;
    function prepareAnimationIslands(source, messageItem, { terminal = false } = {}) {
        if (!messageItem) return source;
        let records = animationIslandsByMessage.get(messageItem);
        if (!records) animationIslandsByMessage.set(messageItem, records = new Map());
        const used = new Set();
        let output = '';
        let cursor = 0;
        for (const range of collectStrictAnimationIslands(source)) {
            const raw = source.slice(range.start, range.end);
            let record = terminal && [...records.values()].find(entry =>
                !used.has(entry.key) && entry.source === raw && entry.node?.isConnected
                && entry.controller?.isCurrent() && entry.controller.executionStatus === 'ready');
            if (!record) {
                // Terminal-only/failed islands continue through the normal script path.
                if (terminal) continue;
                const key = `${surfaceId}-island-${++animationIslandSequence}`;
                record = { key, source: raw, node: null, controller: null };
                records.set(key, record);
            }
            used.add(record.key);
            output += source.slice(cursor, range.start)
                + raw.replace(/^<div\b/i, match => `${match} data-vcp-animation-island="${record.key}"`);
            cursor = range.end;
        }
        return output + source.slice(cursor);
    }

    function mountStableAnimationIslands(contentDiv) {
        const item = contentDiv.closest('.message-item');
        const records = animationIslandsByMessage.get(item);
        if (!records) return;
        for (const node of contentDiv.querySelectorAll('[data-vcp-animation-island]')) {
            const record = records.get(node.dataset.vcpAnimationIsland);
            if (!record || record.node?.contains(node)) continue;
            // Scripts written for canonical message rendering query the authored
            // outer DIV as a descendant of `container`. Keep a real, per-island
            // container (not the shared stable block) alive through terminal adoption.
            const host = node.ownerDocument.createElement('div');
            host.style.display = 'contents';
            node.replaceWith(host);
            host.appendChild(node);
            record.node = host;
            record.controller = processAnimationsInContent(host, { strictExecution: true });
        }
    }

    function replaceWithRetainedIslands(contentDiv, messageItem, rawHtml, processScripts, replace) {
        // Preserve exact-source island instances across the canonical replacement.
        // Detach/replace/reattach synchronously: no callback sees a disconnected root.
        const retained = [];
        const records = animationIslandsByMessage.get(messageItem);
        if (processScripts && records) {
            for (const record of records.values()) {
                if (record.node && contentDiv.contains(record.node)
                    && record.controller?.isCurrent()
                    && record.controller.executionStatus === 'ready'
                    && rawHtml.includes(`data-vcp-animation-island="${record.key}"`)) {
                    record.node.remove();
                    retained.push(record);
                }
            }
        }
        try {
            cleanupAnimationsInContent(contentDiv);
            replace();
            for (const record of retained) {
                const replacement = [...contentDiv.querySelectorAll('[data-vcp-animation-island]')]
                    .find(node => node.dataset.vcpAnimationIsland === record.key);
                if (replacement) replacement.replaceWith(record.node);
                else cleanupAnimationsInContent(record.node);
            }
        } catch (error) {
            for (const record of retained) cleanupAnimationsInContent(record.node);
            throw error;
        } finally {
            if (records) {
                for (const [key, record] of records) {
                    if (record.node && !record.node.isConnected) records.delete(key);
                }
            }
        }
    }

    function disposeAnimations() {
        for (const content of [...ownedAnimationContents]) {
            try { cleanupAnimationsInContent(content); } catch (error) { console.warn('[Animation] renderer cleanup failed:', error); }
        }
    }

    return { processAnimationsInContent, cleanupAnimationsInContent, prepareAnimationIslands, mountStableAnimationIslands, replaceWithRetainedIslands, disposeAnimations };
}
