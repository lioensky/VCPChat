// 消息图片长图分屏像素对齐计算（保证每段高乘以清晰度为整数像素，且不超上限）。

export const SLICE = 16000;

// 规范化目标清晰度到两位小数（抹平 Chromium 非整数 DPR 32 位浮点尾差，如 1.2000000476837158）。
export function normalizeScale(rawScale, { min = 1, max = 2 } = {}) {
    const parsed = Number(rawScale);
    if (!Number.isFinite(parsed)) return min;
    return Math.round(Math.min(max, Math.max(min, parsed)) * 100) / 100;
}

// 找一个能整除成整数设备像素的高度：每段长不超过 limit，且和清晰度相乘为整数像素，避免接缝错半像素。
export function sliceHeight(scale, limit = SLICE) {
    const unit = Math.round(Number(scale) * 100);
    if (!Number.isFinite(unit) || unit <= 0) return limit;
    const step = 100 / gcd(100, unit);
    const maxPx = Math.floor(limit / (step * scale)) * step;
    return Math.max(step, maxPx || step);
}

function gcd(a, b) {
    while (b) [a, b] = [b, a % b];
    return a;
}
