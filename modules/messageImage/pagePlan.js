'use strict';

// 模板分页：先在捕获窗口里按阅读宽度排好每条消息并量出可以断开的位置，再由主进程决定每页装哪一段、缩多少。
// - 断点优先落在卡片之间，其次卡片内段落之间，再次段落内的行之间；文字行、图片、表格行中间不断。
// - 每页单独缩放，最低 70%：稍高一点的卡片缩一缩装进一页，两张卡缩一缩能同页就同页。
// - 页高按内容，不补空白；页数最少优先，其次少拆卡片、少缩小。
// 全部按 CSS 像素计算。

const { cardBlocks, ISLAND } = require('./cardBlocks.mjs');
const { mainFont } = require('./captureDocument.mjs');
const MAX_PAGES = 100;
const MIN_ZOOM = 0.7;
// 断点级别：0 卡片之间，1 卡片内段落之间，2 段落内的行之间。
const BREAK_COST = [0, 300, 600];
const COST = { page: 1000, cut: 5000, shrink: 300 };

// 在捕获窗口里执行（captureEngine 连同 cardBlocks、mainFont 一起注入）。返回 [[y, 级别, 续页起点], ...]，均为相对消息上沿的整数 CSS 像素：
// 本页可以在 y 处结束，下一页从续页起点开始。卡片之间的空白不放在页首或页尾，此时续页起点为下一张卡的上沿。
function measureBreaks(item) {
    const CARDS = [
        '.vcp-tool-run-line', '.vcp-tool-use-bubble', '.vcp-tool-result-bubble', '.vcp-tool-call-summary-bubble',
        '.vcp-tool-run-calls', '[data-vcp-tool-run]', '[data-vcp-block-type="tool-batch"]',
        '.vcp-tool-process', '[data-vcp-block-type="tool-process"]',
        '.vcp-thought-chain-bubble', '.name-time-block',
    ].join(',');
    const HEADINGS = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
    const BLOCKS = `p,li,pre,blockquote,figure,table,${HEADINGS}`;
    const ATOMS = 'img,canvas,svg,video,tr,hr,.frac-line';
    const WHOLE = 240; // 带边框或底色的小块不超过这个高度时不从中间断开
    const CLEAR = /^$|^transparent$|^rgba\(.*,\s*0\)$|\/\s*0\)$/;
    const box = item.getBoundingClientRect();
    const origin = box.top;
    const full = Math.ceil(box.height);
    const body = item.querySelector('.md-content');
    const bottom = body ? body.getBoundingClientRect().bottom - origin : 0;
    let lastLine = 0;
    const levels = { card: [], block: [], atom: [] };
    const add = (level, rect, node) => {
        const start = rect.top - origin;
        const end = rect.bottom - origin;
        if (!(end > start)) return;
        levels[level].push([start, end]);
        // 末行到气泡底边不能单独成页。只保护尾部，保留正文内部的卡片级别。
        if (node && end > lastLine && end <= bottom && body?.contains(node)) lastLine = end;
    };
    const cards = [];
    for (const root of item.querySelectorAll(ISLAND)) {
        if (root.parentElement?.closest(ISLAND) || root.closest('pre,code')) continue;
        cards.push(...cardBlocks(root, true));
    }
    const boxes = cards.map((card) => card.getBoundingClientRect());
    for (const rect of boxes) add('card', rect);
    for (const node of item.querySelectorAll(CARDS)) add('card', node.getBoundingClientRect());
    for (const node of item.querySelectorAll(BLOCKS)) add('block', node.getBoundingClientRect());
    const doc = item.ownerDocument;
    const view = doc.defaultView;
    // 标题、紧挨着的上方小标签和下一块的开头算一个整体，不把标题留在页底。
    // HTML 内容里不少标题只是一行大字的 div，按字号认。
    const large = mainFont([item]) * 1.2;
    const isTitle = (node) => node.matches(HEADINGS) || (node.textContent.length <= 80 && node.textContent.trim()
        && parseFloat(view.getComputedStyle(node).fontSize) >= large
        && [...node.children].every((child) => view.getComputedStyle(child).display === 'inline'));
    for (const heading of item.querySelectorAll(`${HEADINGS},div,p`)) {
        if (!isTitle(heading)) continue;
        const rect = heading.getBoundingClientRect();
        const before = heading.previousElementSibling?.getBoundingClientRect();
        const after = heading.nextElementSibling?.getBoundingClientRect();
        const top = before && before.height && before.height < 40 ? Math.min(before.top, rect.top) : rect.top;
        const bottom = after && after.height ? after.top + Math.min(after.height, 60) : rect.bottom;
        add('atom', { top, bottom });
    }
    // 带边框或底色的小块（并排小卡、公式框）看上去是一个整体：矮的不断开，高的尽量不断。
    for (const node of item.querySelectorAll(':not(:empty)')) {
        if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || cards.some((card) => node.contains(card))) continue;
        const css = view.getComputedStyle(node);
        if (['inline', 'contents'].includes(css.display) || ['absolute', 'fixed'].includes(css.position)) continue;
        if (node === body || node.matches('.details-and-bubble-wrapper')) continue;
        const framed = ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(css[`border${side}Width`]) > 0
            && css[`border${side}Style`] !== 'none' && !CLEAR.test(css[`border${side}Color`]));
        if (!framed && CLEAR.test(css.backgroundColor) && (css.backgroundImage || 'none') === 'none') continue;
        const rect = node.getBoundingClientRect();
        add(rect.height <= WHOLE ? 'atom' : 'block', rect);
        if (rect.height > WHOLE) boxes.push(rect);
    }
    // 空盒子也可能画了背景或边框（例如纯样式分割条）；跳过绝对/固定定位的空装饰遮罩，超高流内空条归入 block 以免锁死内部断点。
    for (const node of item.querySelectorAll(ATOMS)) {
        if (node.parentElement?.closest('svg')) continue;
        add('atom', node.getBoundingClientRect(), node);
    }
    for (const node of item.querySelectorAll(':empty')) {
        if (node.matches(ATOMS) || node.parentElement?.closest('svg')) continue;
        const css = view?.getComputedStyle(node);
        if (css && (css.position === 'absolute' || css.position === 'fixed')) continue;
        const rect = node.getBoundingClientRect();
        add(rect.height > 120 ? 'block' : 'atom', rect, node);
    }
    const walker = doc.createTreeWalker(item, 4 /* NodeFilter.SHOW_TEXT */);
    const range = doc.createRange();
    const lines = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        if (!text.length || text.parentElement?.closest('style,script,svg')) continue;
        range.selectNodeContents(text);
        for (const rect of range.getClientRects()) {
            add('atom', rect, text);
            if (text.data.trim()) lines.push(rect);
        }
    }
    // 头像、名字和正文开头算一个整体，不单独留在页底。
    if (body) {
        const start = body.getBoundingClientRect().top;
        const first = lines.filter((line) => line.top >= start && line.top < origin + 200).map((line) => line.bottom);
        if (first.length) add('atom', { top: origin, bottom: Math.min(...first) });
    }
    // 框的上沿跟着第一行字，下沿跟着最后一行字，不把一条空边单独留在另一页。
    for (const { top, bottom: end } of boxes) {
        const head = lines.filter((line) => line.top >= top && line.top < top + 80).map((line) => line.bottom);
        const tail = lines.filter((line) => line.bottom <= end && line.bottom > end - 80).map((line) => line.top);
        if (head.length) add('atom', { top, bottom: Math.min(...head) });
        if (tail.length) add('atom', { top: Math.max(...tail), bottom: end });
    }
    // 区间按上沿、下沿各自排序，二分求“上沿 < y < 下沿”的区间数。
    const below = (list, value, strict) => {
        let lo = 0;
        let hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (strict ? list[mid] < value : list[mid] <= value) lo = mid + 1; else hi = mid;
        }
        return lo;
    };
    const sorted = {};
    for (const [key, rows] of Object.entries(levels)) {
        sorted[key] = [rows.map((r) => r[0]).sort((a, b) => a - b), rows.map((r) => r[1]).sort((a, b) => a - b)];
    }
    const inside = (key, y) => below(sorted[key][0], y, true) - below(sorted[key][1], y, false);
    const ys = new Set();
    for (const rows of Object.values(levels)) {
        for (const [a, b] of rows) {
            ys.add(Math.floor(a));
            ys.add(Math.ceil(b));
        }
    }
    // 检查整个候选空隙，不能只抽查中点，细线可能偏在一侧。
    const empty = (a, b) => Object.values(sorted).every(([starts, ends]) => below(starts, b, true) === below(ends, a, false));
    const breaks = [];
    for (const y of [...ys].sort((a, b) => a - b)) {
        if (y <= 0 || y >= full || inside('atom', y)) continue;
        if (lastLine && y >= lastLine && y < bottom) continue;
        const level = inside('block', y) ? 2 : inside('card', y) ? 1 : 0;
        const last = breaks[breaks.length - 1];
        if (last && !level && !last[1] && empty(last[2], y)) last[2] = y;
        else breaks.push([y, level, y]);
    }
    // 切在卡片里面时上下各留一点空隙，文字不贴着页边。
    const [starts, ends] = [0, 1].map((side) => Object.values(sorted).flatMap((rows) => rows[side]).sort((a, b) => a - b));
    const result = [];
    for (const [y, level, resume] of breaks) {
        const from = Math.ceil(ends[below(ends, y, false) - 1] ?? y);
        const to = Math.floor(starts[below(starts, y, true)] ?? y);
        const room = level ? Math.min(10, Math.floor((to - from) / 2)) : 0;
        const next = room > 0 ? [from + room, level, to - room] : [y, level, resume];
        const last = result[result.length - 1];
        if (last && last[0] === next[0] && last[2] === next[2]) last[1] = Math.min(last[1], level);
        else result.push(next);
    }
    return result;
}

// 在捕获窗口里执行：比一页还高的图片、视频、画布、SVG 等比缩到一页内（留 16px），分页时整块保留，
// 不再从中间切开。只改确实超高的，小图标和普通配图不变。
function fitMediaToPage(targets, capacity) {
    const page = Math.floor(capacity) - 16;
    if (!(page > 0)) return;
    const tall = [];
    for (const target of targets) {
        for (const media of target.querySelectorAll('img,video,canvas,svg')) {
            if (media.parentElement?.closest('svg')) continue;
            const { width, height } = media.getBoundingClientRect();
            if (height > page) tall.push([media, width, height]);
        }
    }
    for (const [media, originalWidth, height] of tall) {
        // 内联 SVG 的 CSS 宽高只改视口，补上原坐标系才能连同图形一起缩放。
        if (media.localName === 'svg' && !media.hasAttribute('viewBox') && originalWidth > 0) {
            media.setAttribute('viewBox', `0 0 ${originalWidth} ${height}`);
        }
        const width = originalWidth * page / height;
        for (const [key, value] of Object.entries({ width: `${width}px`, height: `${page}px`, 'max-width': '100%', 'object-fit': 'contain' })) {
            media.style.setProperty(key, value, 'important');
        }
    }
}

// items: [{ height, breaks }]（breaks 为 measureBreaks 的结果）；capacity：一页不缩放时可装的 CSS 高度；
// gap：两条消息之间的间隔，页与页的交界处不计入页高。
// 返回 [{ zoom, height, pieces: [{ item, top, bottom, offset }] }]：height 为该页内容在缩放前的 CSS 高度，
// offset 为该段在页内的纵坐标（缩放前）。
function planPages(items, capacity, { gap = 8, minZoom = MIN_ZOOM } = {}) {
    const room = Number(capacity);
    if (!(room > 0)) throw new Error('页面高度无效。');
    const limit = room / minZoom;
    const step = Math.floor(limit);
    if (step < 1) throw new Error('页面高度无效。');
    const starts = [];
    // 每个候选断点：start 为下一页的起点，end 为本页的终点（消息之间两者相差一个间隔）。
    const nodes = [{ start: 0, end: 0, cost: 0 }];
    let offset = 0;
    items.forEach((entry, index) => {
        const full = Math.max(0, Math.ceil(Number(entry?.height) || 0));
        starts.push(offset);
        if (!full) return;
        let last = 0;
        const push = (y, cost, resume = y) => {
            // 无自然断点时按所需页数均分，避免最后一页只剩几像素底边。
            while (y - last > limit) {
                const remaining = y - last;
                last += Math.ceil(remaining / Math.ceil(remaining / step));
                nodes.push({ start: offset + last, end: offset + last, cost: COST.cut });
            }
            if (y < full) nodes.push({ start: offset + resume, end: offset + y, cost });
            last = resume;
        };
        const breaks = Array.isArray(entry.breaks) ? entry.breaks : [];
        for (const [y, level, resume = y] of breaks) {
            if (y > last && y < full) push(y, BREAK_COST[level] ?? BREAK_COST[2], Math.min(full - 1, Math.max(y, resume)));
        }
        push(full, 0);
        nodes.push({ start: offset + full + gap, end: offset + full, cost: 0 });
        offset += full + gap;
    });
    const tail = nodes[nodes.length - 1];
    tail.start = tail.end; // 最后一条消息之后没有间隔
    const best = new Array(nodes.length).fill(Infinity);
    const from = new Array(nodes.length).fill(-1);
    best[0] = 0;
    for (let k = 1; k < nodes.length; k += 1) {
        for (let j = k - 1; j >= 0; j -= 1) {
            const height = nodes[k].end - nodes[j].start;
            if (height > limit) break;
            if (height <= 0 || best[j] === Infinity) continue;
            const zoom = Math.min(1, room / height);
            const cost = best[j] + COST.page + nodes[k].cost + COST.shrink * (1 - zoom) / (1 - minZoom);
            if (cost < best[k]) {
                best[k] = cost;
                from[k] = j;
            }
        }
    }
    const cuts = [];
    for (let k = nodes.length - 1; k > 0; k = from[k]) {
        if (from[k] < 0) throw new Error('无法分页：有一段内容放不进一页。');
        cuts.unshift([from[k], k]);
    }
    if (cuts.length > MAX_PAGES) throw new Error(`分页超过 ${MAX_PAGES} 页，请减少消息或换用更大的页面。`);
    return cuts.map(([j, k]) => {
        const top = nodes[j].start;
        const bottom = nodes[k].end;
        const height = bottom - top;
        const pieces = [];
        items.forEach((entry, item) => {
            const full = Math.ceil(Number(entry?.height) || 0);
            const a = Math.max(top, starts[item]);
            const b = Math.min(bottom, starts[item] + full);
            if (b - a >= 1) pieces.push({ item, top: a - starts[item], bottom: b - starts[item], offset: a - top });
        });
        return { zoom: Math.min(1, room / height), height, pieces };
    });
}

module.exports = { MAX_PAGES, MIN_ZOOM, fitMediaToPage, measureBreaks, planPages };
