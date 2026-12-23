// 消息图片长图分屏像素对齐计算（保证每段高乘以清晰度为整数像素，且不超上限）。

export const SLICE = 16000;

// 字号是图片铺满手机屏宽（约 400 px）时正文显示的 px。
export const FONT = { min: 8, max: 22, normal: 15 };
const MAX_PIXELS = 79_000_000; // 主进程上限 80_000_000（stitch.js），留出取整的余量
const MAX_FONT_SCALE = 6; // 与 captureEngine.js 的 MAX_PAGE_SCALE 一致

// 按字号排版的长图：倍率 = 输出像素宽 ÷ 排版总宽；像素总数超过上限时降到放得下的最大倍率。
export function scaleForPixels(pixels, width, height) {
    const wanted = Math.min(MAX_FONT_SCALE, Math.ceil(pixels / width * 100 - 1e-6) / 100);
    const most = Math.floor(Math.sqrt(MAX_PIXELS / (width * height)) * 100) / 100;
    return Math.max(1, Math.min(wanted, most));
}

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
