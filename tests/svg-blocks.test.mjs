import test from 'node:test';
import assert from 'node:assert/strict';
import { transformSvgBlocks, svgBlockHtml, svgNaturalWidth, findSvgProblem } from '../modules/renderer/svgBlocks.js';

const svg = [
    '<svg viewBox="0 0 320 160" xmlns="http://www.w3.org/2000/svg">',
    '  <rect x="10" y="10" width="300" height="140" fill="#eef"/>',
    '',
    '  <text x="40" y="90">**不是粗体** $x$</text>',
    '</svg>',
].join('\n');

const render = async text => {
    const { compileRenderJob } = await import('../modules/renderer/renderWorkerRuntime.js');
    return (await compileRenderJob({ text, role: 'assistant', markdown: { gfm: true, breaks: true } })).parts.join('');
};

test('已闭合的 ```svg 围栏在完整渲染中变为图块，SVG 原样保留，前后 Markdown 照常解析', async () => {
    const html = await render(`前面的**文字**。\n\n\`\`\`svg\n${svg}\n\`\`\`\n\n后面的**文字**。`);
    assert.equal(html.match(/class="vcp-svg-block"/g)?.length, 1);
    assert.doesNotMatch(html, /<pre/, 'svg 围栏不再显示为代码块');
    assert.match(html, /class="vcp-svg-picture"[^>]*><svg viewBox="0 0 320 160"[\s\S]*?<text x="40" y="90">\*\*不是粗体\*\* \$x\$<\/text>/,
        'SVG 内的空行、星号与美元符号不经 Markdown 改写');
    assert.equal(decodeURIComponent(html.match(/data-svg-code="([^"]+)"/)[1]), svg);
    assert.equal(html.match(/<strong>文字<\/strong>/g)?.length, 2);
});

test('```xml 与 ```html 只在整块为单个 svg 元素时变为图块', () => {
    const wrap = (lang, body) => `\`\`\`${lang}\n${body}\n\`\`\``;
    assert.match(transformSvgBlocks(wrap('xml', `<?xml version="1.0"?>\n${svg}`)), /vcp-svg-block/);
    assert.match(transformSvgBlocks(wrap('html', `<!-- 示意图 -->\n${svg}`)), /vcp-svg-block/);
    for (const text of [
        wrap('html', `<div>\n${svg}\n</div>`),
        wrap('html', `${svg}\n<p>说明</p>`),
        wrap('html', '<!DOCTYPE html>\n<html><body><p>你好</p></body></html>'),
        wrap('xml', '<note><to>A</to></note>'),
        wrap('js', svg),
        `行内 \`${svg.split('\n')[0]}\` 不算`,
    ]) {
        assert.equal(transformSvgBlocks(text), text);
    }
});

test('非 SVG 的 ```html 代码块在完整渲染中仍是 html 代码块', async () => {
    const html = await render('```html\n<div class="card">\n  <p>你好</p>\n</div>\n```');
    assert.doesNotMatch(html, /vcp-svg-block/);
    assert.match(html, /<pre><code class="language-html">/);
});

test('流式中尚未闭合的围栏保持原样', async () => {
    const streaming = `说明：\n\n\`\`\`svg\n${svg}`;
    assert.equal(transformSvgBlocks(streaming), streaming);
    const html = await render(streaming);
    assert.doesNotMatch(html, /vcp-svg-block/);
});

test('图块 HTML 交给 seal 封存，正文中只留下返回值', () => {
    const sealed = [];
    const out = transformSvgBlocks(`甲\n\`\`\`svg\n${svg}\n\`\`\`\n乙`, html => {
        sealed.push(html);
        return '<!--SEALED-->';
    });
    assert.equal(sealed.length, 1);
    assert.equal(out, '甲\n\n\n<!--SEALED-->\n\n乙');
});

test('结构不完整的 SVG 显示一行出错位置与源码', async () => {
    assert.equal(findSvgProblem(svg), '');
    assert.equal(findSvgProblem('<svg><foreignObject><div>一<br>二</div></foreignObject></svg>'), '');
    assert.match(findSvgProblem('<svg viewBox="0 0 10 10">\n  <rect fill="red/>\n</svg>'), /^第 2 行第 3 列：标签没有写完/);
    assert.match(findSvgProblem('<svg>\n<g>\n<rect/>\n</svg>'), /^第 4 行第 1 列：<\/svg> 与第 2 行第 1 列的 <g> 不配对/);
    assert.match(findSvgProblem('<svg><!-- 注释 </svg>'), /注释没有结束/);

    const broken = '<svg viewBox="0 0 10 10">\n<g>\n<rect/>\n</svg>';
    const html = await render(`\`\`\`svg\n${broken}\n\`\`\``);
    assert.match(html, /class="vcp-svg-block is-broken"/);
    assert.match(html, /<p class="vcp-svg-broken">这张 SVG 不完整，无法显示（第 4 行第 1 列：/);
    assert.match(html, /<div class="vcp-svg-source"><code>&lt;svg viewBox=&quot;0 0 10 10&quot;&gt;/);
    assert.doesNotMatch(html, /vcp-svg-picture/);
    assert.doesNotMatch(html, /data-svg-action="source"/);
});

test('图块宽度取 SVG 原始宽度：width 属性优先，其次 viewBox；会动的图多一个暂停按钮', () => {
    assert.equal(svgNaturalWidth('<svg width="480" height="200" viewBox="0 0 240 100"></svg>'), 480);
    assert.equal(svgNaturalWidth('<svg width="480px" viewBox="0 0 240 100"></svg>'), 480);
    assert.equal(svgNaturalWidth('<svg width="100%" viewBox="0 0 240 100"></svg>'), 240);
    assert.equal(svgNaturalWidth('<svg viewBox="0,0,640,100"></svg>'), 640);
    assert.equal(svgNaturalWidth('<svg><rect/></svg>'), 0);

    assert.match(svgBlockHtml(svg), /class="vcp-svg-picture" role="img" aria-label="SVG 图" style="width:320px">/);
    assert.match(svgBlockHtml('<svg><rect/></svg>'), /aria-label="SVG 图"><svg xmlns="http:\/\/www.w3.org\/2000\/svg">/);
    assert.doesNotMatch(svgBlockHtml(svg), /data-svg-action="pause"/);
    assert.match(svgBlockHtml('<svg viewBox="0 0 9 9"><circle r="2"><animate attributeName="r" values="2;4;2" dur="1s"/></circle></svg>'),
        /data-svg-action="pause" aria-pressed="false" aria-label="暂停动画"/);
    assert.match(svgBlockHtml('<svg viewBox="0 0 9 9"><style>@keyframes s{to{opacity:0}}</style><rect/></svg>'), /data-svg-action="pause"/);
    // 按钮不会被当作 AI 消息里的交互按钮
    assert.equal(svgBlockHtml(svg).match(/<button [^>]*data-vcp-system-control="true"/g)?.length, 2);
});
