/**
 * SVG 图块：已闭合的 ```svg 代码块直接显示成图，图上方一行图标按钮可切换源码、复制源码，会动的图还可暂停。
 * ```xml 与 ```html 只在整块恰好是一个 <svg> 元素时同样处理。仍在流式输出、尚未闭合的围栏保持普通代码块。
 *
 * 图块 HTML 由调用方封存为占位符（见 contentPipeline 的 transform-svg-blocks），整段绕过 Markdown，
 * 解析完成后原样还原，因此 SVG 内部的空行、星号、美元符号等都不会被改写。
 * 本模块不依赖 DOM，可在渲染 Worker 中运行；按钮交互由 installSvgBlockActions 在页面中统一委托。
 */
import { collectMarkdownCodeDomains } from './markdownCodeDomainScanner.js';

const SVG_LANGUAGES = new Set(['svg', 'xml', 'html']);
const SVG_ROOT = /^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b[\s\S]*<\/svg>$/i;
const ANIMATED = /<(?:animate|animateTransform|animateMotion|set)\b|@keyframes|\banimation\s*:/i;

const ICON_PATHS = Object.freeze({
    code: '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    warning: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>',
});

function icon(name) {
    return '<svg class="vcp-svg-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"'
        + ` stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

const escapeHtml = text => String(text).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

function withNamespace(svg) {
    return /<svg\b[^>]*\sxmlns\s*=/i.test(svg) ? svg : svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

/** 图的原始宽度：根元素的 width（像素），否则取 viewBox 的宽；都没有时为 0。 */
export function svgNaturalWidth(svg) {
    const root = /<svg\b[^>]*>/i.exec(String(svg))?.[0] || '';
    const width = /\swidth\s*=\s*["']?\s*([\d.]+)\s*(?:px)?\s*["'\s/>]/i.exec(root);
    if (width) return Number(width[1]);
    const box = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+[\d.]+\s*["']/i.exec(root);
    return box ? Number(box[1]) : 0;
}

// 结构检查只看会让页面排版出错的问题：标签没写完（含引号未闭合）、注释未结束、标签未闭合或前后不配对。
// 图直接以 HTML 方式画在页面上，未声明的 xlink 前缀、未加引号的属性值等 HTML 能容忍的写法不算错。
const MARKUP = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=/>"'<]+(?:\s*=\s*(?:"[^"<]*"|'[^'<]*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const MARKUP_START = /<[A-Za-z_/!?]/g;
const VOID_TAGS = new Set(['area', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);

function position(text, index) {
    const before = text.slice(0, index);
    const line = before.split('\n').length;
    return `第 ${line} 行第 ${index - before.lastIndexOf('\n')} 列`;
}

/** 返回一句说明 SVG 在哪里出错的话；没有问题时返回空字符串。 */
export function findSvgProblem(svg) {
    const text = String(svg ?? '');
    const open = [];
    MARKUP_START.lastIndex = 0;
    for (let start = MARKUP_START.exec(text); start; start = MARKUP_START.exec(text)) {
        MARKUP.lastIndex = start.index;
        const tag = MARKUP.exec(text);
        if (!tag) {
            const what = text.startsWith('<!--', start.index) ? '注释没有结束' : '标签没有写完（可能缺少 > 或引号）';
            return `${position(text, start.index)}：${what}`;
        }
        MARKUP_START.lastIndex = MARKUP.lastIndex;
        const [, closing, rawName, , selfClosing] = tag;
        const name = rawName?.toLowerCase();
        if (!name || selfClosing || VOID_TAGS.has(name)) continue;
        if (!closing) {
            open.push({ name, index: start.index });
            continue;
        }
        const last = open.pop();
        if (!last) return `${position(text, start.index)}：多出一个 </${name}>`;
        if (last.name !== name) {
            return `${position(text, start.index)}：</${name}> 与${position(text, last.index)}的 <${last.name}> 不配对`;
        }
    }
    const last = open.pop();
    return last ? `${position(text, last.index)}：<${last.name}> 没有闭合` : '';
}

function button(action, label, iconName, pressed) {
    const pressedAttr = pressed === undefined ? '' : ` aria-pressed="${pressed}"`;
    return `<button type="button" class="vcp-svg-btn" data-vcp-system-control="true" data-svg-action="${action}"${pressedAttr}`
        + ` aria-label="${label}">${icon(iconName)}</button>`;
}

export function svgBlockHtml(source) {
    const svg = String(source).trim();
    const code = encodeURIComponent(svg);
    const problem = findSvgProblem(svg);
    if (problem) {
        return `<div class="vcp-svg-block is-broken" data-vcp-block-type="svg-block" data-vcp-preserve-children="true" data-svg-code="${code}">`
            + `<div class="vcp-svg-tools">${button('copy', '复制源码', 'copy')}</div>`
            + `<p class="vcp-svg-broken">这张 SVG 不完整，无法显示（${escapeHtml(problem)}）。以下是源码。</p>`
            + `<div class="vcp-svg-source"><code>${escapeHtml(svg)}</code></div>`
            + '</div>';
    }
    const width = svgNaturalWidth(svg);
    const size = width > 0 ? ` style="width:${Math.round(width)}px"` : '';
    const pause = ANIMATED.test(svg) ? button('pause', '暂停动画', 'pause', false) : '';
    return `<div class="vcp-svg-block" data-vcp-block-type="svg-block" data-vcp-preserve-children="true" data-svg-code="${code}">`
        + `<div class="vcp-svg-tools">${pause}${button('source', '看源码', 'code', false)}${button('copy', '复制源码', 'copy')}</div>`
        + `<div class="vcp-svg-picture" role="img" aria-label="SVG 图"${size}>${withNamespace(svg)}</div>`
        + '</div>';
}

function fencedSvgBody(slice) {
    const firstNewline = slice.indexOf('\n');
    if (firstNewline === -1) return null;
    const opening = slice.slice(0, firstNewline).replace(/\r$/, '');
    const language = /^[ \t]{0,3}(?:`{3,}|~{3,})[^\S\n]*([A-Za-z]+)[^\S\n]*$/.exec(opening)?.[1]?.toLowerCase();
    if (!SVG_LANGUAGES.has(language)) return null;
    const rest = slice.slice(firstNewline + 1);
    const closing = rest.match(/(?:^|\r?\n)[ \t]*(?:`{3,}|~{3,})[ \t]*\r?\n?$/);
    if (!closing) return null;
    const body = rest.slice(0, rest.length - closing[0].length).trim();
    return SVG_ROOT.test(body) ? body : null;
}

/**
 * 把已闭合的 SVG 围栏换成图块。seal 接收图块 HTML、返回放回正文的文字（通常是占位符）。
 * ```svg 中不是单个 <svg> 元素的内容、其他语言的代码块、未闭合的围栏都原样保留。
 */
export function transformSvgBlocks(text, seal = html => html) {
    const source = String(text ?? '');
    if (!/svg/i.test(source)) return source;
    let output = '';
    let cursor = 0;
    for (const domain of collectMarkdownCodeDomains(source)) {
        if (domain.kind !== 'fence' || !domain.closed) continue;
        const body = fencedSvgBody(source.slice(domain.start, domain.end));
        if (body === null) continue;
        output += `${source.slice(cursor, domain.start)}\n\n${seal(svgBlockHtml(body))}\n\n`;
        cursor = domain.end;
    }
    return cursor ? output + source.slice(cursor) : source;
}

function sourceOf(block) {
    try {
        return decodeURIComponent(block.dataset.svgCode || '');
    } catch (_) {
        return '';
    }
}

function toggleSource(block, btn) {
    let box = block.querySelector(':scope > .vcp-svg-source');
    if (!box) {
        box = block.ownerDocument.createElement('div');
        box.className = 'vcp-svg-source';
        const code = block.ownerDocument.createElement('code'); // 正文的引号高亮等文字处理会跳过 code
        code.textContent = sourceOf(block);
        box.append(code);
        box.hidden = true;
        block.append(box);
    }
    const showing = !block.classList.contains('is-source');
    // 源码框占据图原来的位置和大小，整块尺寸不变，按钮位置不动，对话也不会因此滚动。
    // 尺寸写在源码框上而不是外框上：正文里带 style 的顶层 div 会被统一重置宽度。
    if (showing) {
        const rect = block.querySelector(':scope > .vcp-svg-picture')?.getBoundingClientRect();
        box.style.width = rect?.width ? `${rect.width}px` : '';
        box.style.height = rect?.height ? `${rect.height}px` : '';
    }
    block.classList.toggle('is-source', showing);
    box.hidden = !showing;
    btn.innerHTML = icon(showing ? 'image' : 'code');
    btn.setAttribute('aria-pressed', String(showing));
    btn.setAttribute('aria-label', showing ? '看图' : '看源码');
}

function togglePause(block, btn) {
    const svg = block.querySelector(':scope > .vcp-svg-picture > svg');
    const paused = !block.classList.contains('is-paused');
    block.classList.toggle('is-paused', paused); // CSS 动画由样式暂停
    try {
        if (paused) svg?.pauseAnimations?.(); // SMIL 动画
        else svg?.unpauseAnimations?.();
    } catch (_) { /* 仅处理 CSS 动画 */ }
    btn.innerHTML = icon(paused ? 'play' : 'pause');
    btn.setAttribute('aria-pressed', String(paused));
    btn.setAttribute('aria-label', paused ? '继续播放' : '暂停动画');
}

async function copySource(block, btn, view) {
    if (btn.dataset.busy === 'true') return;
    btn.dataset.busy = 'true';
    let ok = false;
    try {
        await view.navigator.clipboard.writeText(sourceOf(block));
        ok = true;
    } catch (error) {
        console.warn('[SvgBlocks] 复制失败:', error);
    }
    btn.innerHTML = icon(ok ? 'check' : 'warning');
    btn.setAttribute('aria-label', ok ? '已复制' : '复制失败');
    view.setTimeout(() => {
        btn.innerHTML = icon('copy');
        btn.setAttribute('aria-label', '复制源码');
        delete btn.dataset.busy;
    }, 1200);
}

const installed = new WeakSet();

/** 每个文档只装一个委托监听，重新渲染后保留下来的图块同样有效。 */
export function installSvgBlockActions(documentRef = globalThis.document) {
    if (!documentRef || installed.has(documentRef)) return;
    installed.add(documentRef);
    documentRef.addEventListener('click', event => {
        const btn = event.target?.closest?.('.vcp-svg-block .vcp-svg-btn[data-svg-action]');
        if (!btn) return;
        const block = btn.closest('.vcp-svg-block');
        event.preventDefault();
        event.stopPropagation();
        const action = btn.dataset.svgAction;
        if (action === 'pause') togglePause(block, btn);
        else if (action === 'source') toggleSource(block, btn);
        else if (action === 'copy') void copySource(block, btn, documentRef.defaultView);
    });
}
