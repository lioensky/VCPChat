// 从主窗口静态提取消息 DOM、样式表与主题上下文，交给主进程离屏窗口原生光栅化；不触动主窗口活 DOM 排版。

import { cardBlocks, ISLAND, TITLE } from '../cardBlocks.mjs';

export const TOOL_BLOCKS = [
    '.vcp-tool-run-line', '.vcp-tool-use-bubble', '.vcp-tool-result-bubble',
    '.vcp-tool-call-summary-bubble', '.vcp-tool-run-calls', '[data-vcp-tool-run]',
    '[data-vcp-block-type="tool-batch"]', '[data-vcp-tool-data]',
    '[data-vcp-block-type="tool-process"]',
];
export const THOUGHT_BLOCKS = ['.vcp-thought-chain-bubble', '.thinking-indicator'];
export const TIMESTAMP_SELECTOR = '.message-timestamp';
export { ISLAND };

const ROLE_DIVIDER_START = '.vcp-role-divider.type-start';
const ROLE_DIVIDER_END = '.vcp-role-divider.type-end';
const TOOL_SHELL_CLASSES = ['vcp-tool-process', 'vcp-tool-process-body'];

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const OMIT_TAGS = new Set(['script', 'object', 'embed', 'iframe']);

export function contentWidth(item) {
    const style = getComputedStyle(item);
    return item.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

function cardLabel(node) {
    const direct = [...node.children].filter((el) => !el.matches('style,script,template'));
    const title = direct.find((el) => el.matches(TITLE)) || direct.find((el) => el.matches('b,strong')
        || (el.matches('div,span') && parseInt(node.ownerDocument.defaultView.getComputedStyle(el).fontWeight, 10) >= 600));
    const text = title?.innerText || title?.textContent || node.getAttribute('aria-label') || node.innerText || node.textContent || '';
    const line = text.trim().split('\n', 1)[0].replace(/\s+/g, ' ');
    return Array.from(line).slice(0, 32).join('') || '图形或交互内容';
}

// 按消息顺序列出可单独取舍的内容卡片：{ root, node, label }。
export function exportCards(items) {
    const result = [];
    items.forEach((item, index) => {
        const prefix = items.length > 1 ? `消息 ${index + 1} · ` : '';
        for (const root of item.querySelectorAll(ISLAND)) {
            if (root.parentElement?.closest(ISLAND) || root.closest('pre,code')) continue;
            for (const node of cardBlocks(root)) {
                result.push({ root, node, label: `${prefix}${result.length + 1}. ${cardLabel(node)}` });
            }
        }
    });
    return result;
}

function readAttrs(element, { removeClass } = {}) {
    const pairs = [];
    for (const attr of element.attributes || []) {
        if (attr.name.toLowerCase().startsWith('on')) continue;
        if (attr.name === 'class' && removeClass) {
            const cleaned = attr.value.split(/\s+/).filter((token) => token && token !== removeClass).join(' ');
            if (cleaned) pairs.push(['class', cleaned]);
            continue;
        }
        pairs.push([attr.name, attr.value]);
    }
    return pairs;
}

function matchesAny(element, selectors) {
    return selectors.some((selector) => element.matches?.(selector));
}

function snapshotCanvas(doc, sourceCanvas) {
    if (!sourceCanvas.width || !sourceCanvas.height) return null;
    let dataUrl = '';
    try {
        dataUrl = sourceCanvas.toDataURL('image/png');
    } catch {
        return null;
    }
    if (!dataUrl || dataUrl === 'data:,') return null;
    const img = doc.createElement('img');
    for (const [name, value] of readAttrs(sourceCanvas)) {
        if (name === 'width' || name === 'height') continue;
        img.setAttribute(name, value);
    }
    const rect = sourceCanvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
        if (!img.style.width) img.style.width = `${rect.width}px`;
        if (!img.style.height) img.style.height = `${rect.height}px`;
    }
    img.setAttribute('src', dataUrl);
    img.setAttribute('alt', sourceCanvas.getAttribute('aria-label') || '');
    return img;
}

function snapshotBlobImage(doc, sourceImg, rawSrc) {
    if (!rawSrc?.startsWith('blob:') || !sourceImg.complete || !sourceImg.naturalWidth || !sourceImg.naturalHeight) return '';
    try {
        const canvas = doc.createElement('canvas');
        canvas.width = sourceImg.naturalWidth;
        canvas.height = sourceImg.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(sourceImg, 0, 0);
        const dataUrl = canvas.toDataURL('image/png');
        canvas.width = 0;
        canvas.height = 0;
        return dataUrl && dataUrl !== 'data:,' ? dataUrl : '';
    } catch {
        return '';
    }
}

function dividerRole(node) {
    return [...(node.classList || [])].find((name) => name.startsWith('role-')) || '';
}

function isEmptyToolGap(node) {
    if (node.nodeType === 3) return !node.nodeValue.trim();
    if (node.nodeType !== 1) return true;
    if (node.localName === 'br' || node.localName === 'wbr') return true;
    if (node.localName === 'p' && !node.textContent.trim() && !node.children.length) return true;
    return false;
}

function pruneToolRoleDividers(entries) {
    if (!entries.some((entry) => entry.removedTool)) return entries;
    const out = entries.slice();
    for (let i = out.length - 1; i >= 0; i -= 1) {
        const start = out[i].node;
        if (start?.nodeType !== 1 || !start.matches?.(ROLE_DIVIDER_START)) continue;
        const role = dividerRole(start);
        let sawRemovedTool = false;
        let j = i + 1;
        while (j < out.length) {
            const cur = out[j];
            if (cur.removedTool) {
                sawRemovedTool = true;
                j += 1;
                continue;
            }
            if (cur.node && isEmptyToolGap(cur.node)) {
                j += 1;
                continue;
            }
            break;
        }
        const end = out[j]?.node;
        if (!sawRemovedTool || end?.nodeType !== 1 || !end.matches?.(ROLE_DIVIDER_END) || dividerRole(end) !== role) {
            continue;
        }
        out.splice(i, j - i + 1, { node: null, removedTool: true });
    }
    return out;
}

function collapseToolGaps(entries) {
    if (!entries.some((entry) => entry.removedTool)) return entries;
    const drop = new Set();
    let i = 0;
    while (i < entries.length) {
        if (!entries[i].node || !isEmptyToolGap(entries[i].node)) {
            i += 1;
            continue;
        }
        let j = i;
        while (j < entries.length && entries[j].node && isEmptyToolGap(entries[j].node)) j += 1;
        const prevRemoved = i > 0 && entries[i - 1].removedTool;
        const nextRemoved = j < entries.length && entries[j].removedTool;
        if (prevRemoved && nextRemoved) {
            for (let k = i; k < j; k += 1) drop.add(k);
        }
        i = j;
    }
    const markEdge = (start, step) => {
        let sawRemoved = false;
        const gaps = [];
        for (let idx = start; idx >= 0 && idx < entries.length; idx += step) {
            const entry = entries[idx];
            if (entry.removedTool) sawRemoved = true;
            else if (entry.node && isEmptyToolGap(entry.node)) gaps.push(idx);
            else break;
        }
        if (sawRemoved) gaps.forEach((idx) => drop.add(idx));
    };
    markEdge(0, 1);
    markEdge(entries.length - 1, -1);
    return entries.filter((_, idx) => !drop.has(idx));
}

function cloneFilteredNode(doc, sourceNode, settings, rootItem) {
    if (sourceNode.nodeType === 3) return { node: doc.createTextNode(sourceNode.nodeValue), removedTool: false };
    if (sourceNode.nodeType !== 1) return { node: null, removedTool: false };

    const isHtml = sourceNode.namespaceURI === HTML_NS;
    const tag = sourceNode.localName;
    if (OMIT_TAGS.has(tag)) return { node: null, removedTool: false };

    if (isHtml) {
        if (sourceNode.classList?.contains('message-image-pick-box')
            || sourceNode.classList?.contains('message-attachment-drag-handle')
            || sourceNode.classList?.contains('message-attachment-eye-btn')
            || sourceNode.classList?.contains('message-attachment-remove-btn')) {
            return { node: null, removedTool: false };
        }
        if (!settings.tools && matchesAny(sourceNode, TOOL_BLOCKS)) return { node: null, removedTool: true };
        if (!settings.thoughts && matchesAny(sourceNode, THOUGHT_BLOCKS)) return { node: null, removedTool: false };
        if (settings.timestamps === false && sourceNode.matches?.(TIMESTAMP_SELECTOR)) return { node: null, removedTool: false };
        if (sourceNode !== rootItem && tag !== 'style' && tag !== 'link' && tag !== 'br' && tag !== 'wbr') {
            if (getComputedStyle(sourceNode).display === 'none') return { node: null, removedTool: false };
        }
        if (tag === 'canvas') {
            const snapped = snapshotCanvas(doc, sourceNode);
            if (snapped) return { node: snapped, removedTool: false };
        }
        if (tag === 'img') {
            const img = doc.createElement('img');
            for (const [name, value] of readAttrs(sourceNode)) {
                if (name === 'loading' || name === 'srcset') continue;
                img.setAttribute(name, value);
            }
            img.setAttribute('loading', 'eager');
            if (sourceNode.complete && !sourceNode.naturalWidth) {
                img.setAttribute('src', EMPTY_IMAGE);
            } else {
                const rawSrc = sourceNode.currentSrc || sourceNode.getAttribute('src');
                if (rawSrc) {
                    const blobDataUrl = snapshotBlobImage(doc, sourceNode, rawSrc);
                    if (blobDataUrl) {
                        img.setAttribute('src', blobDataUrl);
                    } else {
                        try {
                            img.setAttribute('src', new URL(rawSrc, doc.baseURI).href);
                        } catch {
                            img.setAttribute('src', rawSrc);
                        }
                    }
                } else {
                    img.setAttribute('src', EMPTY_IMAGE);
                }
            }
            return { node: img, removedTool: false };
        }
    }

    const clone = doc.importNode(sourceNode, false);
    const mark = settings.marks?.get(sourceNode);
    if (mark) clone.setAttribute(...mark);
    for (const attr of [...(clone.attributes || [])]) {
        if (attr.name.toLowerCase().startsWith('on')) clone.removeAttribute(attr.name);
    }
    let entries = [];
    for (const child of sourceNode.childNodes) {
        const result = cloneFilteredNode(doc, child, settings, rootItem);
        if (result.node || result.removedTool) entries.push(result);
    }
    const removedTool = entries.some((entry) => entry.removedTool);
    if (!settings.tools && removedTool) {
        entries = collapseToolGaps(pruneToolRoleDividers(entries));
        const isToolShell = isHtml && TOOL_SHELL_CLASSES.some((cls) => sourceNode.classList?.contains(cls));
        if (isToolShell && entries.every((entry) => !entry.node || isEmptyToolGap(entry.node))) {
            return { node: null, removedTool: true };
        }
    }
    for (const entry of entries) {
        if (entry.node) clone.append(entry.node);
    }
    return { node: clone, removedTool: false };
}

function cloneFiltered(doc, sourceNode, settings, rootItem) {
    return cloneFilteredNode(doc, sourceNode, settings, rootItem).node;
}

function serializeStaticItem(source, settings) {
    const doc = source.ownerDocument || document;
    const width = contentWidth(source);
    const clone = cloneFiltered(doc, source, settings, source);
    if (!clone) throw new Error('有一条消息没有内容可画。');
    clone.removeAttribute('data-message-image-picked');
    if (!settings.floorNumbers) {
        clone.querySelector(':scope > .details-and-bubble-wrapper > .name-time-block > .sender-name')
            ?.removeAttribute('data-vcp-message-floor');
    }
    clone.setAttribute('data-message-image-drawing', '');
    for (const [key, value] of Object.entries({
        width: `${width}px`,
        'max-width': 'none',
        'min-width': '0',
        height: 'auto',
        padding: '0',
        margin: '0',
        'box-shadow': 'none',
        'box-sizing': 'border-box',
        'content-visibility': 'visible',
        'align-self': 'flex-start',
    })) {
        clone.style.setProperty(key, value, 'important');
    }
    return { html: clone.outerHTML, width, bubble: Boolean(source.matches?.('.assistant, .user')) };
}

function collectHeadNodes(doc) {
    const headNodes = [];
    for (const node of doc.querySelectorAll('head style, head link[rel="stylesheet"]')) {
        if (node.disabled) continue;
        const media = (node.getAttribute('media') || '').trim();
        if (media && media !== 'all' && media !== 'screen' && !window.matchMedia?.(media)?.matches) continue;
        if (node.localName === 'link') {
            const href = node.getAttribute('href');
            if (!href) continue;
            try {
                headNodes.push({ type: 'link', href: new URL(href, doc.baseURI).href });
            } catch {
                /* ignore malformed link href */
            }
        } else {
            headNodes.push({ type: 'style', id: node.id || '', text: node.textContent || '' });
        }
    }
    return headNodes;
}

function collectAncestors(firstItem, body) {
    const ancestors = [];
    for (let parent = firstItem?.parentElement; parent && parent !== body; parent = parent.parentElement) {
        ancestors.unshift({
            tag: parent.localName || 'div',
            attrs: readAttrs(parent, { removeClass: parent.id === 'chatMessages' ? 'message-image-picking' : '' }),
        });
    }
    return ancestors;
}

// 消息的静态快照：只取决于“消息内容”的几个开关；宽度、字号、留白和取下的卡片由 withSettings 写入，不用重新收集。
export function collectMessages(items, settings, { background, gap = 8, sliceLimit } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > 500) {
        throw new Error('一次请选择 1 至 500 条消息。');
    }
    const doc = items[0].ownerDocument || document;
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const marks = new Map();
    exportCards(items).forEach(({ root, node }, index) => {
        if (root !== node) marks.set(root, ['data-message-image-cards', '']);
        marks.set(node, ['data-message-image-card', String(index)]);
    });
    const serializedItems = items.map((item) => serializeStaticItem(item, { ...settings, marks }));
    return {
        baseHref: doc.baseURI,
        viewportWidth: Math.max(0, Math.ceil(Number(win?.innerWidth) || 0)),
        headNodes: collectHeadNodes(doc),
        htmlAttrs: readAttrs(doc.documentElement),
        bodyAttrs: readAttrs(doc.body),
        ancestors: collectAncestors(items[0], doc.body),
        items: serializedItems,
        background: background ? [background.r, background.g, background.b] : [20, 17, 14],
        gap,
        sliceLimit,
    };
}

export function withSettings(payload, settings) {
    const items = payload.items.map(({ html, width: original, bubble }) => {
        const width = settings.width ?? original;
        const scaledWidth = Math.ceil(Math.ceil(width) * Number(settings.scale || 1));
        if (!(width > 0) || scaledWidth <= 0) throw new Error('有一条消息没有内容可画。');
        if (scaledWidth > 32767 && !settings.font) throw new Error('图片过宽，请减小排版宽度或降低清晰度。');
        // 适应内容保留原排版，按整组消息的可见范围裁切。
        const fit = Boolean(settings.fit || settings.font) && settings.width == null && bubble;
        return fit ? { html, width, fit } : { html, width };
    });
    return {
        ...payload,
        items,
        scale: settings.scale,
        pad: settings.pad,
        layout: {
            fontSize: settings.font || 0,
            stretch: Boolean(settings.page || settings.font),
            omitted: settings.omittedCards || [],
            transparent: Boolean(settings.transparent),
        },
        ...(settings.page ? { page: settings.page } : {}),
    };
}

export function collectCapturePayload(items, settings, options) {
    return withSettings(collectMessages(items, settings, options), settings);
}
