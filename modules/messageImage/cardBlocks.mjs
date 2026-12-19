// 主窗口列出可选卡片，离屏窗口用相同的层级和纵向排列规则测分页断点。
export const ISLAND = '[id="vcp-root"], .vcp-island, [data-vcp-island], [data-vcp-animation-island]';
export const TITLE = 'h1,h2,h3,h4,h5,h6,[role="heading"],summary';

// 只拆第一组纵向排列的卡片；卡片内部并排的指标、图例、按钮不单列。认不出卡片组就整块算一项。
export function cardBlocks(root, paging = false) {
    const BLOCK = 'div,section,article,header,footer,aside,main,figure,details';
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
                || block.querySelector(`:scope > :is(${TITLE},p,svg,canvas,img)`)
                || parseFloat(css.borderTopWidth) > 0 || parseFloat(css.borderTopLeftRadius) > 0
                || /(?:^|[-_ ])(?:card|panel|section)(?:$|[-_ ])/i.test(block.className);
        });
        // 普通无标题的块也可以作为分页边界，不额外列为可选卡片。
        const candidates = paging && cards.length < 2 ? blocks : cards;
        if (candidates.length < 2) break;
        const rects = candidates.map((card) => card.getBoundingClientRect());
        if (rects.some((rect, i) => i && rect.top < rects[i - 1].bottom - 1)) break;
        return candidates;
    }
    return [root];
}
