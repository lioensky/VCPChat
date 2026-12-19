import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const root = new URL('../', import.meta.url);
const css = readFileSync(new URL('styles/messageRenderer.css', root), 'utf8');
const themesCss = readFileSync(new URL('styles/themes.css', root), 'utf8');
const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('vendor/pele.global.js', root), 'utf8'), context);
const code = `timeline
    title 两个割裂的印度平行宇宙
    10% 顶层高种姓掠夺者 : 纯正英音/美音 : 垄断欧美科技高管/政客席位 : 在推特用抽象民主价值观高谈阔论
    90% 底层达利特/首陀罗 : 露天排便与假牛奶 : 人肉清理下水道与种姓压迫 : 被完全剥夺国际英文发声通道`;
const svg = context.pele.render(code).svg;

test('chat Pele background token binds to defined --primary-bg across dark and light themes', () => {
    const mermaidBlock = css.match(/^\.mermaid\s*\{([^}]+)\}/m)?.[1];
    const viewerBlock = css.match(/^\.mermaid-viewer\s*\{([^}]+)\}/m)?.[1];
    const lightViewerBlock = css.match(/^body\[data-vcp-theme="light"\]\s+\.mermaid-viewer\s*\{([^}]+)\}/m)?.[1];

    assert.ok(mermaidBlock);
    assert.ok(viewerBlock);
    assert.ok(lightViewerBlock);

    assert.match(mermaidBlock, /--pele-bg:\s*var\(--primary-bg,\s*#20252A\)\s*;/);
    assert.doesNotMatch(mermaidBlock, /--pele-bg:\s*(transparent|none)\s*;/);
    assert.doesNotMatch(mermaidBlock, /--bg-color\b/);
    assert.doesNotMatch(viewerBlock, /--bg-color\b/);
    assert.doesNotMatch(lightViewerBlock, /--bg-color\b/);
    assert.match(viewerBlock, /var\(--primary-bg,\s*#202124\)/);
    assert.match(lightViewerBlock, /color-mix\(in srgb,\s*var\(--primary-bg,\s*#ffffff\)\s*96%,\s*transparent\)/);
    assert.doesNotMatch(lightViewerBlock, /rgba\(30,\s*64,\s*100/);

    const lightToolbarBlock = css.match(/^body\[data-vcp-theme="light"\]\s+\.mermaid-viewer-toolbar\s*\{([^}]+)\}/m)?.[1];
    const lightBtnBlock = css.match(/^body\[data-vcp-theme="light"\]\s+\.mermaid-viewer-btn\s*\{([^}]+)\}/m)?.[1];
    const lightBtnHoverBlock = css.match(/^body\[data-vcp-theme="light"\]\s+\.mermaid-viewer-btn:hover\s*\{([^}]+)\}/m)?.[1];
    assert.ok(lightToolbarBlock && lightBtnBlock && lightBtnHoverBlock);
    assert.match(lightToolbarBlock, /var\(--secondary-bg,/);
    assert.match(lightBtnBlock, /color:\s*var\(--primary-text,/);
    assert.match(lightBtnHoverBlock, /var\(--highlight-text,/);
    for (const block of [lightToolbarBlock, lightBtnBlock, lightBtnHoverBlock]) {
        assert.doesNotMatch(block, /rgba\(30,\s*64,\s*100|rgba\(25,\s*118,\s*210|#1f2a37/i);
    }

    const darkThemeBlock = themesCss.match(/^:root\s*\{([^}]+)\}/m)?.[1];
    const lightThemeBlock = themesCss.match(/^body\.light-theme\s*\{([^}]+)\}/m)?.[1];
    assert.ok(darkThemeBlock, 'expected :root block in styles/themes.css');
    assert.ok(lightThemeBlock, 'expected body.light-theme block in styles/themes.css');
    const concreteBgPattern = /--primary-bg\s*:\s*(?!(?:transparent|none|var\())[^;]+;/i;
    assert.match(darkThemeBlock, concreteBgPattern);
    assert.match(lightThemeBlock, concreteBgPattern);
});

test('real timeline period labels use the background token, not the foreground token', () => {
    const dom = new JSDOM(`<div class="mermaid">${svg}</div>`);
    try {
        const labels = [...dom.window.document.querySelectorAll('.pele-period > text')];
        assert.equal(labels.length, 2);
        assert.ok(labels[0].textContent.includes('10%'));
        assert.ok(labels[1].textContent.includes('90%'));
        for (const label of labels) assert.equal(label.getAttribute('fill'), 'var(--_bg)');
        assert.match(dom.window.document.querySelector('svg').getAttribute('style'),
            /--_bg:var\(--pele-bg,#fff\)/);
        // A nontransparent palette token does not itself paint the SVG canvas.
        assert.equal(dom.window.document.querySelector('svg > rect'), null);
    } finally {
        dom.window.close();
    }
});

test('real flowchart edge labels and kanban cards rely on the background token', () => {
    const flowchartSvg = context.pele.render('flowchart LR\n  A["甲"] -->|"标签"| B{"乙"}').svg;
    const kanbanSvg = context.pele.render('kanban\n  todo[待办]\n    t1[写代码]').svg;
    const dom = new JSDOM(`<div class="fc">${flowchartSvg}</div><div class="kb">${kanbanSvg}</div>`);
    try {
        const edgeRects = [...dom.window.document.querySelectorAll('.fc .pele-edge-label > rect')];
        assert.equal(edgeRects.length, 1);
        assert.equal(edgeRects[0].getAttribute('fill'), 'var(--_bg)');

        const cardRects = [...dom.window.document.querySelectorAll('.kb .pele-node.pele-card > rect')];
        assert.equal(cardRects.length, 1);
        assert.equal(cardRects[0].getAttribute('fill'), 'var(--_bg)');
    } finally {
        dom.window.close();
    }
});

test('chat viewport enhancement preserves real timeline labels and inline palette', () => {
    const source = readFileSync(new URL('modules/messageRenderer.js', root), 'utf8');
    const start = source.indexOf('function enhanceMermaidDiagram(');
    const end = source.indexOf('\nfunction cleanupMermaidViewers(', start);
    assert.ok(start >= 0 && end > start);
    const enhance = new Function(`${source.slice(start, end)}; return enhanceMermaidDiagram;`)();
    const dom = new JSDOM(`<div class="mermaid">${svg}</div>`);
    try {
        const element = dom.window.document.querySelector('.mermaid');
        const before = element.querySelector('svg');
        const text = before.textContent;
        const palette = before.style.getPropertyValue('--_bg');
        enhance(element);
        assert.equal(element.querySelector('.mermaid-viewer-canvas > svg'), before);
        assert.equal(before.textContent, text);
        assert.equal(before.style.getPropertyValue('--_bg'), palette);
        assert.equal(before.querySelectorAll('.pele-period > text').length, 2);
    } finally {
        dom.window.close();
    }
});
