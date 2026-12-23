// 排版副本：同一份消息负载在预览里（主窗口的 iframe）和成图时（离屏窗口）用这里的函数排版，两边因此一致。
// 每个函数都会被 captureEngine.js 转成源码注入离屏窗口：只用参数、DOM 和本文件列在 CAPTURE_FUNCTIONS 里的函数，
// 常量写在函数内部。

// 计算样式里的颜色可能是 rgb()、color(srgb r g b) 等任何写法，画到 1×1 的画布上读回来最稳。返回 [r, g, b, a]，均为 0～255。
export function readColor(doc, color) {
    const canvas = doc.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
}

// 样式表、主题属性、祖先容器和消息写进空文档。返回消息元素，以及还在载入的样式表。
export function mountCapture(doc, data) {
    const view = doc.defaultView;
    const resetAttrs = (el, pairs) => {
        for (const attr of [...el.attributes]) {
            if (attr.name !== 'lang') el.removeAttribute(attr.name);
        }
        for (const [name, value] of pairs) {
            if (!name || String(name).toLowerCase().startsWith('on')) continue;
            try { el.setAttribute(name, value); } catch { /* 不合法的属性名 */ }
        }
    };

    const links = [];
    if (view.__vcpHeadSig !== data.headSig) {
        for (const node of [...doc.head.children]) {
            if (node.tagName !== 'META') node.remove();
        }
        if (data.baseHref) {
            const base = doc.createElement('base');
            base.href = data.baseHref;
            doc.head.append(base);
        }
        for (const entry of data.headNodes) {
            if (entry?.type === 'link' && entry.href) {
                const link = doc.createElement('link');
                link.rel = 'stylesheet';
                link.href = entry.href;
                links.push(new Promise((resolve) => {
                    const timer = setTimeout(resolve, 2500);
                    link.onload = link.onerror = () => { clearTimeout(timer); resolve(); };
                }));
                doc.head.append(link);
            } else if (entry?.type === 'style' && typeof entry.text === 'string') {
                const style = doc.createElement('style');
                if (entry.id) style.id = entry.id;
                style.textContent = entry.text;
                doc.head.append(style);
            }
        }
        view.__vcpHeadSig = data.headSig;
    }

    let overrides = doc.getElementById('vcp-message-image-capture-overrides');
    if (!overrides) {
        overrides = doc.createElement('style');
        overrides.id = 'vcp-message-image-capture-overrides';
        doc.head.append(overrides);
    }
    overrides.textContent = [
        'html, body { display: block !important; margin: 0 !important; padding: 0 !important; width: auto !important; height: auto !important; min-height: 0 !important; max-height: none !important; overflow: visible !important; background-image: none !important; background-color: ' + data.bgCss + ' !important; }',
        '.chat-messages-container, #chatMessages, [data-message-image-ancestor] { display: flex !important; flex-direction: column !important; align-items: flex-start !important; position: static !important; width: auto !important; max-width: none !important; min-width: 0 !important; height: auto !important; min-height: 0 !important; max-height: none !important; overflow: visible !important; margin: 0 !important; padding: 0 !important; gap: 0 !important; background: transparent !important; background-image: none !important; border: none !important; box-shadow: none !important; }',
        '#chatMessages[data-message-image-pad] { padding: ' + data.padCss + 'px !important; }',
        '.chat-messages::before { display: none !important; content: none !important; }',
        '*, *::before, *::after { animation: none !important; transition: none !important; scrollbar-width: none !important; }',
        '*::-webkit-scrollbar { display: none !important; }',
    ].join('\n');

    resetAttrs(doc.documentElement, data.htmlAttrs);
    resetAttrs(doc.body, data.bodyAttrs);
    doc.body.replaceChildren();

    let parent = doc.body;
    for (const ancestor of data.ancestors) {
        const tag = /^[a-z][a-z0-9-]*$/i.test(ancestor?.tag || '') ? ancestor.tag : 'div';
        const el = doc.createElement(tag);
        resetAttrs(el, ancestor?.attrs || []);
        if (el.id === 'chatMessages') {
            el.classList.remove('message-image-picking');
            if (data.padCss > 0) el.setAttribute('data-message-image-pad', '');
        }
        el.setAttribute('data-message-image-ancestor', '');
        parent.append(el);
        parent = el;
    }
    if (data.padCss > 0 && !data.ancestors.length) {
        parent.style.setProperty('padding', data.padCss + 'px', 'important');
    }

    const targets = [];
    for (const item of data.items) {
        const tpl = doc.createElement('template');
        tpl.innerHTML = String(item?.html || '');
        const el = tpl.content.firstElementChild;
        if (!el) continue;
        el.setAttribute('data-message-image-target', String(targets.length));
        parent.append(el);
        targets.push(el);
    }
    return { targets, links };
}

// 等样式表、图片和字体。字体要排过一次版才开始载入，所以排版后再看一次；字体没到位就量，行高会按替代字体算。
export async function settleCapture(doc, targets, links) {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    if (links.length) await Promise.all(links);
    const images = targets.flatMap((el) => [...el.querySelectorAll('img')]).filter((img) => img.getClientRects().length > 0);
    await Promise.all(images.map((img) => {
        img.loading = 'eager';
        return Promise.race([img.decode().catch(() => {}), wait(2500)]);
    }));
    const until = Date.now() + 2000;
    do {
        doc.body.getBoundingClientRect();
        await wait(0);
        if (doc.fonts?.status !== 'loading') return;
        await Promise.race([doc.fonts.ready, wait(2000)]);
    } while (Date.now() < until);
}

// 正文字号：按字数取占得最多的一档，图形和代码里的字不算。
export function mainFont(targets) {
    const sizes = new Map();
    const seen = new Map();
    for (const target of targets) {
        const doc = target.ownerDocument;
        const walker = doc.createTreeWalker(target, 4 /* NodeFilter.SHOW_TEXT */);
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const length = text.data.trim().length;
            const parent = text.parentElement;
            if (!length || !parent) continue;
            if (!seen.has(parent)) {
                seen.set(parent, parent.closest('svg,pre,style,script,.message-timestamp') ? 0
                    : parseFloat(doc.defaultView.getComputedStyle(parent).fontSize) || 0);
            }
            const size = seen.get(parent);
            if (size) sizes.set(size, (sizes.get(size) || 0) + length);
        }
    }
    return [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] || 16;
}

// 按字号排版：图片在 400 px 宽的手机上铺满时，正文显示为 fontSize px。返回排版宽度（不含四周留白）。
// 表格、代码这类压不窄的内容还差一点时放宽到刚好放下，最多放宽六成。
export function widthForFont(targets, fontSize, pad) {
    const PHONE_WIDTH = 400;
    const base = Math.max(240, Math.round(PHONE_WIDTH / fontSize * mainFont(targets) - 2 * pad));
    for (const el of targets) el.style.setProperty('width', base + 'px', 'important');
    let excess = 0;
    for (const el of targets) {
        for (const node of el.querySelectorAll('pre,pre code,table,.table-wrapper,[style*="overflow"]')) {
            excess = Math.max(excess, node.scrollWidth - node.clientWidth);
            if (node.localName === 'table') excess = Math.max(excess, node.getBoundingClientRect().right - el.getBoundingClientRect().right);
        }
    }
    return excess > 1 && base + excess <= base * 1.6 ? Math.ceil(base + excess) : base;
}

// 按设置排版，可反复调用：previous 是上一次的返回值，先还原再重排。
// options: { widths, fontSize, pad, stretch, omitted, transparent, background }
export function arrangeCapture(targets, options, previous) {
    previous?.undo();
    const doc = targets[0].ownerDocument;
    const css = (node) => doc.defaultView.getComputedStyle(node);
    const CARD = '[data-message-image-card]';
    const MEDIA = 'svg,img,canvas,video,audio,table,hr,input,button,math';
    const VEIL = 0.9; // 透明背景时，文字下面仍垫九成的主题底色
    const steps = [];
    const set = (node, key, value) => {
        const old = [node.style.getPropertyValue(key), node.style.getPropertyPriority(key)];
        steps.push(() => node.style.setProperty(key, ...old));
        node.style.setProperty(key, value, 'important');
    };

    // 取下卡片，原位留一个注释；一块内容的卡片全部取下时去掉整块。
    const omitted = new Set(options.omitted);
    const holes = [];
    const cut = (node) => {
        const hole = doc.createComment('');
        node.replaceWith(hole);
        holes.push(hole);
        steps.push(() => hole.replaceWith(node));
    };
    if (omitted.size) {
        const all = (selector) => targets.flatMap((el) => [...el.querySelectorAll(selector)]);
        for (const card of all(CARD)) if (omitted.has(Number(card.dataset.messageImageCard))) cut(card);
        for (const root of all('[data-message-image-cards]')) if (!root.querySelector(CARD)) cut(root);
    }

    targets.forEach((el, i) => {
        set(el, 'margin-bottom', '0px');
        if (options.widths[i] > 0) set(el, 'width', options.widths[i] + 'px');
        if (!options.stretch) return;
        // 页面较窄时让助手正文占满宽度，不再按聊天区的气泡比例收窄。
        const body = el.querySelector(':scope.assistant > .details-and-bubble-wrapper > .md-content');
        if (body) for (const key of ['width', 'max-width']) set(body, key, '100%');
    });
    if (options.fontSize) {
        const width = widthForFont(targets, options.fontSize, options.pad || 0);
        for (const el of targets) el.style.setProperty('width', width + 'px', 'important');
    }

    // 取下卡片后，它后面的空行、开头和结尾的空行与外边距一起去掉。
    const blank = (node) => !node.matches(MEDIA) && !node.textContent.trim() && !node.querySelector(MEDIA)
        && (node.localName === 'br' || ((css(node).backgroundImage || 'none') === 'none' && !parseFloat(css(node).borderTopWidth)));
    // display: contents 的容器自己没有方框，看里面有没有显示出来的。
    const hollow = (node) => css(node).display === 'contents' && [...node.querySelectorAll('*')].every((child) => !child.getClientRects().length);
    const skip = (start, next) => {
        for (let node = start; node; node = node[next]) {
            if (node.nodeType === 3 && node.data.trim()) return node;
            if (node.nodeType !== 1 || node.matches('style,script,template,link')) continue;
            const { display, position } = css(node);
            if (display === 'none' || position === 'absolute' || position === 'fixed' || hollow(node)) continue;
            if (!blank(node)) return node;
            set(node, 'display', 'none');
        }
        return null;
    };
    for (const hole of holes) if (hole.isConnected) skip(hole.nextSibling, 'nextSibling');
    for (const el of holes.length ? targets : []) {
        if (!holes.some((hole) => el.contains(hole))) continue;
        for (const [edge, next, side] of [['firstChild', 'nextSibling', 'top'], ['lastChild', 'previousSibling', 'bottom']]) {
            for (let node = skip(el[edge], next); node?.nodeType === 1; node = skip(node[edge], next)) {
                set(node, 'margin-' + side, '0');
                if (node.matches(CARD) || node.matches(MEDIA)) break;
            }
        }
    }

    // 透明背景：文字都在卡片里时，卡片之间和圆角外面全透明，卡片自己垫底色（很多卡片只有百分之几的底色）；
    // 卡片外还有文字时整张垫底色。返回的 alpha 是卡片外的不透明度。
    let alpha = 1;
    if (options.transparent) {
        const [r, g, b] = options.background;
        const loose = targets.some((el) => {
            const texts = doc.createTreeWalker(el, 5 /* 元素和文字 */, (node) => (node.nodeType === 3 ? 1 : node.matches(CARD + ',style,script,svg') ? 2 : 3));
            while (texts.nextNode()) {
                if (texts.currentNode.data.trim() && texts.currentNode.parentElement.getClientRects().length) return true;
            }
            return false;
        });
        alpha = loose ? VEIL : 0;
        set(doc.documentElement, 'background-color', 'rgba(' + [r, g, b, alpha].join(',') + ')');
        set(doc.body, 'background-color', 'transparent');
        for (const card of loose ? [] : targets.flatMap((el) => [...el.querySelectorAll(CARD)])) {
            const own = readColor(doc, css(card).backgroundColor);
            const top = own[3] / 255;
            const total = top + VEIL * (1 - top);
            const mix = (i, under) => Math.round((own[i] * top + under * VEIL * (1 - top)) / total);
            set(card, 'background-color', 'rgba(' + [mix(0, r), mix(1, g), mix(2, b), total.toFixed(3)].join(',') + ')');
        }
    }
    return { alpha, undo: () => { while (steps.length) steps.pop()(); } };
}

// 气泡和沉浸阅读列保留盒子边缘；面板正文铺满整行，量实际文字和配图。
export function fittedBounds(item) {
    const wrapper = item.querySelector(':scope > .details-and-bubble-wrapper');
    const body = wrapper?.querySelector(':scope > .md-content');
    if (!body) return null;
    let left = Infinity;
    let right = -Infinity;
    const include = (rect) => {
        if (!rect.width || !rect.height) return;
        left = Math.min(left, rect.left);
        right = Math.max(right, rect.right);
    };
    const doc = item.ownerDocument;
    if (doc.body.classList.contains('chat-presentation-panel')) {
        const range = doc.createRange();
        for (const child of body.childNodes) {
            if (child.nodeType === 3 || child.localName === 'p') {
                range.selectNodeContents(child);
                for (const rect of range.getClientRects()) include(rect);
            } else if (child.nodeType === 1) include(child.getBoundingClientRect());
        }
    } else {
        include(body.getBoundingClientRect());
    }
    for (const node of item.querySelectorAll(':scope > .chat-avatar, :scope > .details-and-bubble-wrapper > :not(.md-content, .name-time-block), :scope > .details-and-bubble-wrapper > .name-time-block > *')) {
        include(node.getBoundingClientRect());
    }
    return right > left ? { left, right } : null;
}

// 把每条消息的垂直起点对齐到整数 CSS 像素。
export function snapCapture(targets, gap) {
    for (const el of targets) {
        const rect = el.getBoundingClientRect();
        el.style.setProperty('margin-bottom', (Math.ceil(rect.bottom) - rect.bottom + gap) + 'px', 'important');
    }
}

// 每条消息在文档里的范围。“适应内容”用同一对裁边，保留多选时的左右对齐。
export function captureRects(targets, fit) {
    const view = targets[0].ownerDocument.defaultView;
    const bounds = targets.map((el, i) => (fit[i] && fittedBounds(el)) || el.getBoundingClientRect());
    const left = Math.min(...bounds.map((b) => b.left));
    const right = Math.max(...bounds.map((b) => b.right));
    return targets.map((el, i) => {
        const rect = el.getBoundingClientRect();
        const x = fit[i] ? Math.max(rect.left, left) : rect.left;
        return {
            x: x + view.scrollX,
            y: rect.top + view.scrollY,
            width: fit[i] ? Math.min(rect.right, right) - x : rect.width,
            height: rect.height,
        };
    });
}

export const CAPTURE_FUNCTIONS = [
    readColor, mountCapture, settleCapture, mainFont, widthForFont, arrangeCapture, fittedBounds, snapCapture, captureRects,
];
