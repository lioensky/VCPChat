import { cleanupChatMedia } from './mediaLifecycle.js';

export function createLazyToolRegistry({ surfaceId, contentProcessor, imageHandler, setContentAndProcessImages, getSettings, hashStringFNV1a, renderMarkdownToHtmlUncached, renderToolResultBlock }) {
    // 🟢 大内容截断阈值与缓存
    const toolResultFullContentMap = new Map(); // placeholderId -> { raw: string, fieldKey: string }
    const lazyToolContents = new Map();
    let lazyToolSequence = 0;
    // Only the synchronous template build owns this collector. Cached descriptors never
    // contain DOM, owner callbacks or runtime IDs; each projection gets fresh bindings.
    let lazyToolTemplate = null;

    function registerLazyTool(entry) {
        if (lazyToolTemplate) {
            const id = `template-${lazyToolTemplate.length}-${hashStringFNV1a(entry.raw)}`;
            lazyToolTemplate.push({ id, ...entry });
            return id;
        }
        const id = `${surfaceId}-${++lazyToolSequence}`;
        // 模板描述由缓存持有，显隐操作只能修改本次挂载的运行时副本。
        lazyToolContents.set(id, { ...entry });
        return id;
    }

    function buildRenderTemplate(text, options) {
        const previous = lazyToolTemplate;
        const tools = [];
        lazyToolTemplate = tools;
        try {
            return { html: renderMarkdownToHtmlUncached(text, options), tools };
        } finally {
            lazyToolTemplate = previous;
        }
    }

    function hydrateRenderTemplate(template) {
        // Allocate only IDs present in the final HTML (a malformed Markdown domain may
        // have swallowed a placeholder). Never register data for an unmounted token.
        const tools = new Map(template.tools.map(entry => [entry.id, entry]));
        const ids = new Map();
        return template.html.replace(/data-vcp-lazy-tool-id="([^"]+)"/g, (attribute, id) => {
            const entry = tools.get(id);
            if (!entry) return attribute;
            if (!ids.has(id)) ids.set(id, registerLazyTool(entry));
            return `data-vcp-lazy-tool-id="${ids.get(id)}"`;
        });
    }


    function bindLazyTools(root) {
        root?.querySelectorAll?.('[data-vcp-lazy-tool-id]').forEach(block => {
            const entry = lazyToolContents.get(block.dataset.vcpLazyToolId);
            if (!entry) return;
            block._vcpLazyMeta = entry.meta;
            block._vcpMountTool = expanded => mountLazyTool(block, expanded);
        });
    }

    function mountLazyTool(block, expanded) {
        const entry = lazyToolContents.get(block.dataset.vcpLazyToolId);
        const body = block.querySelector(':scope > .vcp-tool-details, :scope > .vcp-tool-result-collapsible-content');
        if (!entry || !body) return;
        if (!expanded) {
            imageHandler.cleanupContent?.(body);
            cleanupToolResultFullContentForRoot(body);
            cleanupChatMedia(body);
            contentProcessor.cleanupPreviewsInContent(body);
            body.replaceChildren();
            delete body.dataset.vcpLazyMounted;
            return;
        }
        if (body.dataset.vcpLazyMounted === 'true') return;
        if (entry.type === 'request') {
            const pre = body.ownerDocument.createElement('pre');
            pre.textContent = entry.raw;
            body.appendChild(pre);
        } else {
            const template = body.ownerDocument.createElement('template');
            template.innerHTML = renderToolResultBlock(entry.raw, entry.ordinal, false);
            const rendered = template.content.querySelector('.vcp-tool-result-collapsible-content');
            setContentAndProcessImages(body, rendered?.innerHTML || '', block.closest('.message-item')?.dataset.messageId);
            contentProcessor.processRenderedContent(body, getSettings());
        }
        body.dataset.vcpLazyMounted = 'true';
    }

    function releaseLazyTools(root, incomingHtml = '') {
        const keep = new Set();
        for (const match of incomingHtml.matchAll(/data-vcp-lazy-tool-id="([^"]+)"/g)) keep.add(match[1]);
        root?.querySelectorAll?.('[data-vcp-lazy-tool-id]').forEach(block => {
            mountLazyTool(block, false);
            if (!keep.has(block.dataset.vcpLazyToolId)) lazyToolContents.delete(block.dataset.vcpLazyToolId);
        });
    }

    function releaseUnMountedHtml(html) {
        if (typeof html !== 'string') return;
        for (const match of html.matchAll(/data-vcp-lazy-tool-id="([^"]+)"/g)) lazyToolContents.delete(match[1]);
    }

    function cleanupToolResultFullContentForRoot(root) {
        root?.querySelectorAll?.('.vcp-tool-result-truncated-notice[data-content-id]').forEach(notice => {
            const contentId = Number.parseInt(notice.dataset.contentId, 10);
            if (Number.isInteger(contentId)) toolResultFullContentMap.delete(contentId);
        });
    }

    return {
        toolResultFullContentMap, lazyToolContents, registerLazyTool, buildRenderTemplate, hydrateRenderTemplate, bindLazyTools, releaseLazyTools, releaseUnMountedHtml, cleanupToolResultFullContentForRoot
    };
}
