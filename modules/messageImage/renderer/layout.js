// 从主窗口静态提取消息 DOM、样式表与主题上下文，交给主进程离屏窗口原生光栅化；不触动主窗口活 DOM 排版。

export const TOOL_BLOCKS = [
    '.vcp-tool-run-line', '.vcp-tool-use-bubble', '.vcp-tool-result-bubble',
    '.vcp-tool-call-summary-bubble', '.vcp-tool-run-calls', '[data-vcp-tool-run]',
    '[data-vcp-block-type="tool-batch"]',
];
export const THOUGHT_BLOCKS = ['.vcp-thought-chain-bubble', '.thinking-indicator'];
export const TIMESTAMP_SELECTOR = '.message-timestamp';
// 回复里的 HTML 内容（#vcp-root 等）。外层按纵向排列的卡片可以逐张取舍。
export const ISLAND = '[id="vcp-root"], .vcp-island, [data-vcp-island]';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const OMIT_TAGS = new Set(['script', 'object', 'embed', 'iframe']);

export function contentWidth(item) {
    const style = getComputedStyle(item);
    return item.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

const BLOCK = 'div,section,article,header,footer,aside,main,figure,details';
const TITLE = 'h1,h2,h3,h4,h5,h6,[role="heading"],summary';

// 只拆第一组纵向排列的卡片；卡片内部并排的指标、图例、按钮不单列。认不出卡片组就整块算一项。
function cardBlocks(root) {
    const view = root.ownerDocument.defaultView;
    for (let layer = root; layer; ) {
        const children = [...layer.children].filter((child) => !child.matches('script,style,template,link,br,[hidden]')
            && view.getComputedStyle(child).display !== 'none');
        const blocks = children.filter((child) => child.matches(BLOCK));
        if (children.length === 1 && blocks.length === 1) {
            layer = blocks[0];
            continue;
        }
        if (blocks.length < 2) break;
        const cards = blocks.filter((block) => {
            const css = view.getComputedStyle(block);
            if (css.position === 'absolute' || css.position === 'fixed') return false;
            return block.matches(`section,article,header,footer,figure,details,${ISLAND}`)
                || block.querySelector(`:scope > :is(${TITLE}),p,svg,canvas,img`)
                || parseFloat(css.borderTopWidth) > 0 || parseFloat(css.borderTopLeftRadius) > 0
                || /(?:^|[-_ ])(?:card|panel|section)(?:$|[-_ ])/i.test(block.className);
        });
        if (cards.length < 2) break;
        const rects = cards.map((card) => card.getBoundingClientRect());
        if (rects.some((rect, i) => i && rect.top < rects[i - 1].bottom - 1)) break;
        return cards;
    }
    return [root];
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

function cloneFiltered(doc, sourceNode, settings, rootItem) {
    if (sourceNode.nodeType === 3) return doc.createTextNode(sourceNode.nodeValue);
    if (sourceNode.nodeType !== 1) return null;

    const isHtml = sourceNode.namespaceURI === HTML_NS;
    const tag = sourceNode.localName;
    if (OMIT_TAGS.has(tag)) return null;

    if (isHtml) {
        if (sourceNode.classList?.contains('message-image-pick-box')) return null;
        if (settings.excluded?.has(sourceNode)) return null;
        if (!settings.tools && matchesAny(sourceNode, TOOL_BLOCKS)) return null;
        if (!settings.thoughts && matchesAny(sourceNode, THOUGHT_BLOCKS)) return null;
        if (settings.timestamps === false && sourceNode.matches?.(TIMESTAMP_SELECTOR)) return null;
        if (sourceNode !== rootItem && tag !== 'style' && tag !== 'link' && tag !== 'br' && tag !== 'wbr') {
            if (getComputedStyle(sourceNode).display === 'none') return null;
        }
        if (tag === 'canvas') {
            const snapped = snapshotCanvas(doc, sourceNode);
            if (snapped) return snapped;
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
            return img;
        }
    }

    const clone = doc.importNode(sourceNode, false);
    for (const attr of [...(clone.attributes || [])]) {
        if (attr.name.toLowerCase().startsWith('on')) clone.removeAttribute(attr.name);
    }
    for (const child of sourceNode.childNodes) {
        const clonedChild = cloneFiltered(doc, child, settings, rootItem);
        if (clonedChild) clone.append(clonedChild);
    }
    return clone;
}

function serializeStaticItem(source, settings) {
    const doc = source.ownerDocument || document;
    const width = settings.width ?? contentWidth(source);
    const scaledWidth = Math.ceil(Math.ceil(width) * Number(settings.scale || 1));
    if (!(width > 0) || scaledWidth <= 0) throw new Error('有一条消息没有内容可画。');
    if (scaledWidth > 32767) throw new Error('图片过宽，请减小排版宽度或降低清晰度。');

    const clone = cloneFiltered(doc, source, settings, source);
    if (!clone) throw new Error('有一条消息没有内容可画。');
    clone.removeAttribute('data-message-image-picked');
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
    // 模板分页：页面较窄，让助手正文占满页宽，不再按聊天区的气泡比例收窄。
    if (settings.page) {
        const body = clone.querySelector(':scope.assistant > .details-and-bubble-wrapper > .md-content');
        for (const key of ['width', 'max-width']) body?.style.setProperty(key, '100%', 'important');
    }
    // 适应内容：排版不变，只把输出裁到助手正文与名字、时间的右沿。
    const fit = Boolean(settings.fit) && settings.width == null && source.matches?.('.assistant');
    return fit ? { html: clone.outerHTML, width, fit } : { html: clone.outerHTML, width };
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

export function collectCapturePayload(items, settings, { background, gap = 8, sliceLimit, page } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > 500) {
        throw new Error('一次请选择 1 至 500 条消息。');
    }
    const doc = items[0].ownerDocument || document;
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const serializedItems = items.map((item) => serializeStaticItem(item, settings));
    return {
        baseHref: doc.baseURI,
        viewportWidth: Math.max(0, Math.ceil(Number(win?.innerWidth) || 0)),
        headNodes: collectHeadNodes(doc),
        htmlAttrs: readAttrs(doc.documentElement),
        bodyAttrs: readAttrs(doc.body),
        ancestors: collectAncestors(items[0], doc.body),
        items: serializedItems,
        background: background ? [background.r, background.g, background.b] : [20, 17, 14],
        scale: settings.scale,
        pad: settings.pad,
        gap,
        sliceLimit,
        ...(page ? { page } : {}),
    };
}
