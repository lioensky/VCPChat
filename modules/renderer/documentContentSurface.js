import { createContentProcessor } from './contentProcessor.js';
import { createRenderTemplateCompiler } from './renderTemplateCompiler.js';
import { applyMarkdownPolicy } from './markdownPolicy.js';
import { renderHostedAssistantSegments } from './hostedToolCallRendering.js';
import { createMathRenderer } from './mathRenderer.js';
import { normalizePeleSource } from './peleRepair.js';
import { protectDocumentAnimationIslands, mountDocumentAnimationIsland } from './documentAnimationIslands.js';

// A complete-document host. No conversation, preload, or stream dependencies.
// 放行本地文档与笔记常用的 file:// 图片/附件地址，同时继续拦截 javascript: 及危险 data: 链接
// （注：DOMPurify 原生内置了对 img[src^="data:image/"] 的安全放行，此处不向 <a> 放开 data:/blob:）
const SAFE_DOCUMENT_URI_REGEXP = /^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i;

export function createDocumentContentSurface({ root, parser, sanitize, animationIslands = false }) {
    if (typeof sanitize !== 'function') throw new TypeError('Document content requires a sanitizer');
    const document = root.ownerDocument;
    const win = document.defaultView;
    const processor = createContentProcessor();
    const math = createMathRenderer();
    const compiler = createRenderTemplateCompiler({
        mainRendererReferences: { document, markedInstance: applyMarkdownPolicy(parser) },
        contentProcessor: processor,
    });
    let revision = 0;
    let disposed = false;
    let cached;
    const mountedIslands = [];
    const unmountIslands = () => mountedIslands.splice(0).forEach(dispose => dispose());
    root.classList.add('vcp-rich-content');

    function clear() {
        revision++;
        unmountIslands();
        root.replaceChildren();
    }

    function mount(text, { assistantSegments, role = 'assistant' } = {}) {
        if (disposed) return () => false;
        const generation = ++revision;
        const isCurrent = () => !disposed && generation === revision && root.isConnected;
        if (!cached || cached.text !== text || cached.segments !== assistantSegments || cached.role !== role) {
            const islands = new Map();
            const compile = source => compiler.renderMarkdownToHtmlUncached(
                animationIslands ? protectDocumentAnimationIslands(source, islands) : source,
                { settings: {}, messageRole: role });
            const html = assistantSegments?.length
                ? renderHostedAssistantSegments(assistantSegments, compile, document)
                : compile(text);
            const fragment = sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'link', 'base', 'form'], ADD_ATTR: ['data-mermaid-code'], ALLOWED_URI_REGEXP: SAFE_DOCUMENT_URI_REGEXP });
            fragment.querySelectorAll('.vcp-tool-result-toggle-btn').forEach(node => node.remove());
            cached = { text, segments: assistantSegments, role, fragment, islands };
        }
        unmountIslands();
        root.replaceChildren(cached.fragment.cloneNode(true));
        for (const placeholder of root.querySelectorAll('[data-vcp-document-island]')) {
            const island = cached.islands.get(placeholder.dataset.vcpDocumentIsland);
            if (!island) continue;
            const { source, hasScript } = island;
            if (!hasScript || animationIslands !== 'on-demand') {
                mountedIslands.push(mountDocumentAnimationIsland(placeholder, source, sanitize));
                continue;
            }
            const preview = sanitize(source, { RETURN_DOM_FRAGMENT: true,
                FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'link', 'base', 'form', 'button', 'input', 'textarea', 'select'],
                ALLOWED_URI_REGEXP: SAFE_DOCUMENT_URI_REGEXP });
            preview.querySelectorAll('[style]').forEach(node => node.removeAttribute('style'));
            const snapshot = document.createElement('div');
            snapshot.className = 'vcp-animation-static-preview';
            snapshot.inert = true;
            snapshot.append(preview);
            const play = document.createElement('button');
            play.type = 'button';
            play.className = 'vcp-animation-play';
            play.textContent = '▶ 播放动画';
            play.addEventListener('click', () => {
                if (isCurrent()) mountedIslands.push(mountDocumentAnimationIsland(placeholder, source, sanitize));
            }, { once: true });
            placeholder.replaceChildren(play, snapshot);
        }
        for (const card of root.querySelectorAll('.vcp-tool-use-bubble')) {
            const template = card.querySelector(':scope > template.vcp-tool-details-template');
            if (template) card.querySelector(':scope > .vcp-tool-details')?.append(template.content.cloneNode(true));
            card.classList.add('expanded');
        }
        root.querySelectorAll('.vcp-tool-result-bubble').forEach(node => node.classList.add('expanded'));
        return isCurrent;
    }

    function renderDiagram(node, source) {
        node.classList.add('mermaid', 'pele-diagram');
        try {
            if (source.length > 100000) throw new Error('图表源码超过 100,000 字符限制');
            if (!win.pele?.render) throw new Error('本地 Pele 渲染依赖未加载');
            let result;
            try { result = win.pele.render(source); }
            catch (error) {
                const normalized = normalizePeleSource(source);
                if (normalized === source) throw error;
                result = win.pele.render(normalized);
            }
            node.replaceChildren(sanitize(result.svg, { RETURN_DOM_FRAGMENT: true, USE_PROFILES: { svg: true, svgFilters: true } }));
        } catch (error) {
            node.classList.add('mermaid-error');
            const pre = document.createElement('pre');
            pre.textContent = source;
            node.replaceChildren(`Pele 图表渲染失败：${error.message}`, pre);
        }
    }

    function renderDiagrams(isCurrent) {
        if (!isCurrent()) return;
        for (const node of root.querySelectorAll('.mermaid-placeholder[data-mermaid-code], .mermaid:not(.pele-diagram)')) {
            if (node.closest('.vcp-tool-result-bubble, pre, code')) continue;
            let source = node.textContent.trim();
            if (node.hasAttribute('data-mermaid-code')) {
                try { source = decodeURIComponent(node.dataset.mermaidCode); }
                catch { source = node.dataset.mermaidCode; }
            }
            renderDiagram(node, source);
        }
    }

    function highlightCode(node) {
        if (node.isConnected && !node.dataset.highlighted) win.hljs?.highlightElement(node);
    }

    return Object.freeze({
        mount, clear, renderDiagrams, renderDiagram, highlightCode,
        renderMath: isCurrent => math.processAsync(root, { isValid: isCurrent }),
        dispose() {
            disposed = true;
            cached = undefined;
            math.dispose();
            processor.dispose();
            clear();
        },
    });
}
