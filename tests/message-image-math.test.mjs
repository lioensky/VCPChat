// 消息图片分屏与清晰度纯计算（modules/messageImage/renderer/exportMath.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScale, sliceHeight } from '../modules/messageImage/renderer/exportMath.js';

test('规范化目标清晰度到两位小数并限制区间', () => {
    assert.equal(normalizeScale(Math.fround(1.2)), 1.2);
    assert.equal(normalizeScale(Math.fround(4 / 3)), 1.33);
    assert.equal(normalizeScale(0.5), 1);
    assert.equal(normalizeScale(3.5), 2);
    assert.equal(normalizeScale(NaN), 1);
});

test('长消息分段：每段乘清晰度是整数像素，且不超过上限', () => {
    for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
        const css = sliceHeight(scale);
        assert.ok(Number.isInteger(css));
        assert.ok(Math.abs(css * scale - Math.round(css * scale)) < 1e-9, `scale ${scale}`);
        assert.ok(css * scale <= 16000);
        assert.ok(css * scale > 15000);
    }
    assert.equal(sliceHeight(1.5, 997), 664);

    // 32-bit float DPR from Chromium fractional scaling (e.g. 120% / 133%) must never collapse into tiny strips
    const floatDpr12 = Math.fround(1.2); // 1.2000000476837158
    assert.ok(sliceHeight(floatDpr12) >= 13000, `floatDpr12 collapsed to ${sliceHeight(floatDpr12)}`);
    const floatDpr133 = Math.fround(4 / 3);
    assert.ok(sliceHeight(floatDpr133) >= 11000, `floatDpr133 collapsed to ${sliceHeight(floatDpr133)}`);
});
