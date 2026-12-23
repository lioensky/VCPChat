'use strict';

// 把几张位图竖着拼成一张。位图是 nativeImage.toBitmap() 的格式（每像素 4 字节，B、G、R、A），
// 拼好的交给 nativeImage.createFromBitmap。不依赖 Electron，测试直接用。
// 拼在主进程而不是页面的画布上：画布单边上限约 32767 像素，几条长回复就超了。

const MAX_PIXELS = 80_000_000; // 约 320 MB；与 captureEngine.js 共用同一上限

// 底色 [r, g, b, a]（a 省略时不透明）转成位图里的一个像素：B、G、R、A，颜色预乘不透明度。
function basePixel([red, green, blue, alpha = 255]) {
    const byte = (value) => Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
    const a = byte(alpha);
    return Buffer.from([blue, green, red].map((value) => Math.round(byte(value) * a / 255)).concat(a));
}

// gaps：可选，逐个接缝的间隔（长消息分段画时，同一条消息的段与段之间是 0）；不给就都用 gap。
function stitchBitmaps(parts, { gap = 0, gaps = null, pad = 0, background = [0, 0, 0] } = {}) {
    const list = (Array.isArray(parts) ? parts : []).filter((part) => part && part.width > 0 && part.height > 0);
    if (!list.length) throw new Error('没有可拼的图。');
    for (const part of list) {
        if (part.data.length < part.width * part.height * 4) throw new Error('位图数据不完整。');
    }
    const between = (index) => (Array.isArray(gaps) && Number.isFinite(gaps[index]) ? gaps[index] : gap);
    const width = Math.max(...list.map((part) => part.width)) + pad * 2;
    let height = list.reduce((sum, part) => sum + part.height, 0) + pad * 2;
    for (let index = 0; index < list.length - 1; index += 1) height += between(index);
    if (width * height > MAX_PIXELS) throw new Error('图太大了，少选几条再试。');

    const data = Buffer.alloc(width * height * 4);
    data.fill(basePixel(background));
    let top = pad;
    for (const [index, part] of list.entries()) {
        const rowBytes = part.width * 4;
        for (let row = 0; row < part.height; row += 1) {
            part.data.copy(data, ((top + row) * width + pad) * 4, row * rowBytes, (row + 1) * rowBytes);
        }
        top += part.height + between(index);
    }
    return { width, height, data };
}

// 把几张位图按各自的 x、y 贴到一块 width × height 的底板上（模板分页用），超出底板的部分裁掉。
function placeBitmaps(parts, { width, height, background = [0, 0, 0] } = {}) {
    const W = Math.round(Number(width));
    const H = Math.round(Number(height));
    if (!(W > 0 && H > 0)) throw new Error('页面尺寸无效。');
    if (W * H > MAX_PIXELS) throw new Error('图太大了，少选几条再试。');
    const data = Buffer.alloc(W * H * 4);
    data.fill(basePixel(background));
    for (const part of Array.isArray(parts) ? parts : []) {
        if (!part || !(part.width > 0 && part.height > 0)) continue;
        if (part.data.length < part.width * part.height * 4) throw new Error('位图数据不完整。');
        const x = Math.max(0, Math.round(part.x) || 0);
        const y = Math.round(part.y) || 0;
        const columns = Math.min(part.width, W - x);
        if (columns <= 0) continue;
        for (let row = Math.max(0, -y); row < part.height && y + row < H; row += 1) {
            const from = row * part.width * 4;
            part.data.copy(data, ((y + row) * W + x) * 4, from, from + columns * 4);
        }
    }
    return { width: W, height: H, data };
}

module.exports = { placeBitmaps, stitchBitmaps, MAX_PIXELS };
