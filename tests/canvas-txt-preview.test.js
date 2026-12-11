'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Canvasmodules/canvas.js 对 .txt 与空白未命名画布开放渲染预览按钮并保持其他后缀行为', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'Canvasmodules', 'canvas.js'), 'utf8');
    const match = src.match(/function updateTopBarButtons\(filePath\)[\s\S]*?\n {4}\}/);
    assert.ok(match, '未找到 updateTopBarButtons 函数');

    const runPyBtn = { style: { display: '' } };
    const renderMdBtn = { style: { display: '' } };
    const renderHtmlBtn = { style: { display: '' } };
    const fn = new Function(
        'runPyBtn',
        'renderMdBtn',
        'renderHtmlBtn',
        `${match[0]}; return updateTopBarButtons;`
    )(runPyBtn, renderMdBtn, renderHtmlBtn);

    // 空白或未保存默认按 txt 处理，开放气泡预览
    fn('');
    assert.equal(renderMdBtn.style.display, 'block');
    assert.equal(runPyBtn.style.display, 'none');

    fn('未保存');
    assert.equal(renderMdBtn.style.display, 'block');

    fn('/tmp/ai_result.txt');
    assert.equal(renderMdBtn.style.display, 'block');
    assert.equal(renderHtmlBtn.style.display, 'none');

    fn('/tmp/note.md');
    assert.equal(renderMdBtn.style.display, 'block');

    fn('/tmp/script.py');
    assert.equal(renderMdBtn.style.display, 'none');
    assert.equal(runPyBtn.style.display, 'block');

    fn('/tmp/page.html');
    assert.equal(renderMdBtn.style.display, 'none');
    assert.equal(renderHtmlBtn.style.display, 'block');
});
