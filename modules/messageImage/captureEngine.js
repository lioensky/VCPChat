'use strict';

// 原生离屏光栅化引擎：复用单个 offscreen BrowserWindow + CDP 精确设备缩放比，
// 配合 Page.captureScreenshot(captureBeyondViewport) 绕开前端 DOM 样式克隆与 foreignObject SVG，
// 并按空闲时长自动销毁回收内存。

const crypto = require('crypto');
const path = require('path');
const { placeBitmaps, stitchBitmaps, MAX_PIXELS } = require('./stitch');
const { fitMediaToPage, measureBreaks, planPages } = require('./pagePlan');
const { cardBlocks, ISLAND, TITLE } = require('./cardBlocks.mjs');

const SLICE = 16000;
const GAP = 8;
const VIEWPORT_HEIGHT = 1200;
const DEFAULT_IDLE_MS = 30_000;
const DEFAULT_JOB_MS = 30_000;
const MAX_ITEMS = 500;
const MAX_SCALE = 2;
const MAX_PAGE_SCALE = 4; // 模板分页按设备像素输出，手机模板为 3× 或 4×
const MAX_PAGE_SIDE = 4096;

function clampInt(value, min, max, fallback = 0) {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
}

function normalizeScale(rawScale, max = MAX_SCALE) {
    const parsed = Number(rawScale);
    if (!Number.isFinite(parsed)) return 1;
    return Math.round(Math.min(max, Math.max(1, parsed)) * 100) / 100;
}

// 气泡和沉浸阅读列保留盒子边缘；面板正文铺满整行，量实际文字和配图。
function fittedBounds(item) {
    const wrapper = item.querySelector(':scope > .details-and-bubble-wrapper');
    const body = wrapper?.querySelector(':scope > .md-content');
    if (!body) return null;
    let left = Infinity;
    let right = -Infinity;
    const include = (rect) => {
        if (!rect.width || !rect.height) return;
        left = Math.min(left, rect.left);
        right = Math.max(right, rect.right);
    };
    const doc = item.ownerDocument;
    if (doc.body.classList.contains('chat-presentation-panel')) {
        const range = doc.createRange();
        for (const child of body.childNodes) {
            if (child.nodeType === 3 || child.localName === 'p') {
                range.selectNodeContents(child);
                for (const rect of range.getClientRects()) include(rect);
            } else if (child.nodeType === 1) include(child.getBoundingClientRect());
        }
    } else {
        include(body.getBoundingClientRect());
    }
    for (const node of item.querySelectorAll(':scope > .chat-avatar, :scope > .details-and-bubble-wrapper > :not(.md-content, .name-time-block), :scope > .details-and-bubble-wrapper > .name-time-block > *')) {
        include(node.getBoundingClientRect());
    }
    return right > left ? { left, right } : null;
}

function readPage(page) {
    if (!page || typeof page !== 'object') return null;
    const width = clampInt(page.width, 0, MAX_PAGE_SIDE, 0);
    const height = clampInt(page.height, 0, MAX_PAGE_SIDE, 0);
    if (width < 64 || height < 64) throw new Error('页面尺寸无效。');
    return { width, height };
}

function gcd(a, b) {
    while (b) [a, b] = [b, a % b];
    return a;
}

function sliceHeight(scale, limit = SLICE) {
    const unit = Math.round(Number(scale) * 100);
    if (!Number.isFinite(unit) || unit <= 0) return limit;
    const step = 100 / gcd(100, unit);
    const maxPx = Math.floor(limit / (step * scale)) * step;
    return Math.max(step, maxPx || step);
}

function createAbortError() {
    const error = new Error('已取消生成消息图片');
    error.name = 'AbortError';
    return error;
}

function headSignature(headNodes, baseHref) {
    const hash = crypto.createHash('sha1');
    hash.update(String(baseHref || ''));
    for (const n of headNodes) {
        if (n?.type === 'link') {
            hash.update(`\0L:${n.href || ''}`);
        } else {
            hash.update(`\0S:${n?.id || ''}:`);
            hash.update(String(n?.text || ''));
        }
    }
    return hash.digest('hex');
}

function buildInjectScript(payload, background, { padCss = 0, pageCapacity = 0 } = {}) {
    const headNodes = Array.isArray(payload.headNodes) ? payload.headNodes : [];
    const baseHref = String(payload.baseHref || '');
    const serialized = JSON.stringify({
        baseHref,
        headSig: headSignature(headNodes, baseHref),
        headNodes,
        htmlAttrs: Array.isArray(payload.htmlAttrs) ? payload.htmlAttrs : [],
        bodyAttrs: Array.isArray(payload.bodyAttrs) ? payload.bodyAttrs : [],
        ancestors: Array.isArray(payload.ancestors) ? payload.ancestors : [],
        items: Array.isArray(payload.items) ? payload.items : [],
        bgCss: `rgb(${background[0]}, ${background[1]}, ${background[2]})`,
        gap: clampInt(payload.gap, 0, 200, GAP),
        padCss: Number(padCss) > 0 ? Number(padCss) : 0,
        fit: (Array.isArray(payload.items) ? payload.items : []).map((item) => item?.fit === true),
        pageCapacity: Number(pageCapacity) > 0 ? Math.floor(Number(pageCapacity)) : 0,
    });

    return `(async () => {
        const data = ${serialized};
        ${fittedBounds.toString()}
        const ISLAND = ${JSON.stringify(ISLAND)};
        const TITLE = ${JSON.stringify(TITLE)};
        ${cardBlocks.toString()}
        ${measureBreaks.toString()}
        ${fitMediaToPage.toString()}
        const resetAttrs = (el, pairs) => {
            for (const attr of [...el.attributes]) {
                if (attr.name !== 'lang') el.removeAttribute(attr.name);
            }
            for (const [name, value] of pairs) {
                if (!name || String(name).toLowerCase().startsWith('on')) continue;
                try { el.setAttribute(name, value); } catch {}
            }
        };

        const linkPromises = [];
        if (window.__vcpHeadSig !== data.headSig) {
            for (const node of [...document.head.children]) {
                if (node.tagName === 'META') continue;
                node.remove();
            }
            if (data.baseHref) {
                const base = document.createElement('base');
                base.href = data.baseHref;
                document.head.append(base);
            }
            for (const entry of data.headNodes) {
                if (entry?.type === 'link' && entry.href) {
                    const link = document.createElement('link');
                    link.rel = 'stylesheet';
                    link.href = entry.href;
                    linkPromises.push(new Promise((resolve) => {
                        const timer = setTimeout(resolve, 2500);
                        link.onload = link.onerror = () => { clearTimeout(timer); resolve(); };
                    }));
                    document.head.append(link);
                } else if (entry?.type === 'style' && typeof entry.text === 'string') {
                    const style = document.createElement('style');
                    if (entry.id) style.id = entry.id;
                    style.textContent = entry.text;
                    document.head.append(style);
                }
            }
            window.__vcpHeadSig = data.headSig;
        }

        let overrideStyle = document.getElementById('vcp-message-image-capture-overrides');
        if (!overrideStyle) {
            overrideStyle = document.createElement('style');
            overrideStyle.id = 'vcp-message-image-capture-overrides';
            document.head.append(overrideStyle);
        }
        overrideStyle.textContent = [
            'html, body { display: block !important; margin: 0 !important; padding: 0 !important; width: auto !important; height: auto !important; min-height: 0 !important; max-height: none !important; overflow: visible !important; background-image: none !important; background-color: ' + data.bgCss + ' !important; }',
            '.chat-messages-container, #chatMessages, [data-message-image-ancestor] { display: flex !important; flex-direction: column !important; align-items: flex-start !important; position: static !important; width: auto !important; max-width: none !important; min-width: 0 !important; height: auto !important; min-height: 0 !important; max-height: none !important; overflow: visible !important; margin: 0 !important; padding: 0 !important; gap: 0 !important; background: transparent !important; background-image: none !important; border: none !important; box-shadow: none !important; }',
            '#chatMessages[data-message-image-pad] { padding: ' + data.padCss + 'px !important; }',
            '.chat-messages::before { display: none !important; content: none !important; }',
            '*, *::before, *::after { animation: none !important; transition: none !important; scrollbar-width: none !important; }',
            '*::-webkit-scrollbar { display: none !important; }',
        ].join('\\n');

        resetAttrs(document.documentElement, data.htmlAttrs);
        resetAttrs(document.body, data.bodyAttrs);
        document.body.replaceChildren();

        let parent = document.body;
        for (const ancestor of data.ancestors) {
            const tag = /^[a-z][a-z0-9-]*$/i.test(ancestor?.tag || '') ? ancestor.tag : 'div';
            const el = document.createElement(tag);
            for (const [name, value] of (ancestor?.attrs || [])) {
                if (!name || String(name).toLowerCase().startsWith('on')) continue;
                try { el.setAttribute(name, value); } catch {}
            }
            if (el.id === 'chatMessages') {
                el.classList.remove('message-image-picking');
                if (data.padCss > 0) el.setAttribute('data-message-image-pad', '');
            }
            el.setAttribute('data-message-image-ancestor', '');
            parent.append(el);
            parent = el;
        }
        if (data.padCss > 0 && !data.ancestors.length) {
            parent.style.setProperty('padding', data.padCss + 'px', 'important');
        }

        const targets = [];
        for (const item of data.items) {
            const tpl = document.createElement('template');
            tpl.innerHTML = String(item?.html || '');
            const el = tpl.content.firstElementChild;
            if (!el) continue;
            el.setAttribute('data-message-image-target', String(targets.length));
            parent.append(el);
            targets.push(el);
        }

        if (linkPromises.length) await Promise.all(linkPromises);
        if (document.fonts?.ready) {
            await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]);
        }
        const imgs = [...parent.querySelectorAll('img')].filter((img) => img.getClientRects().length > 0);
        await Promise.all(imgs.map((img) => {
            img.loading = 'eager';
            return Promise.race([img.decode().catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
        }));

        if (data.pageCapacity) fitMediaToPage(targets, data.pageCapacity);

        // 把每条消息的垂直起点对齐到整数 CSS 像素。
        for (let i = 0; i < targets.length; i += 1) {
            const el = targets[i];
            const rect = el.getBoundingClientRect();
            const snapBottom = Math.ceil(rect.bottom) - rect.bottom;
            el.style.setProperty('margin-bottom', (snapBottom + data.gap) + 'px', 'important');
        }

        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        // 用同一对裁边保留多选时的左右对齐。
        const bounds = targets.map((el, i) => (data.fit[i] && fittedBounds(el)) || el.getBoundingClientRect());
        const left = Math.min(...bounds.map((b) => b.left));
        const right = Math.max(...bounds.map((b) => b.right));
        return targets.map((el, index) => {
            const rect = el.getBoundingClientRect();
            const x = data.fit[index] ? Math.max(rect.left, left) : rect.left;
            return {
                x: x + window.scrollX,
                y: rect.top + window.scrollY,
                width: data.fit[index] ? Math.min(rect.right, right) - x : rect.width,
                height: rect.height,
                ...(data.pageCapacity ? { breaks: measureBreaks(el) } : {}),
            };
        });
    })()`;
}

function createCaptureEngine({
    BrowserWindow,
    nativeImage,
    hostFilePath = path.join(__dirname, 'captureHost.html'),
    idleMs = DEFAULT_IDLE_MS,
    defaultSliceLimit = SLICE,
    jobMs = DEFAULT_JOB_MS,
    captureSession,
    prepare,
} = {}) {
    let win = null;
    let hostReadyPromise = null;
    let idleTimer = null;
    let disposed = false;
    let queue = Promise.resolve();
    let active = null;
    const jobs = new Map();

    function clearIdleTimer() {
        if (!idleTimer) return;
        clearTimeout(idleTimer);
        idleTimer = null;
    }

    function scheduleIdleDestroy() {
        clearIdleTimer();
        if (disposed || !win || win.isDestroyed() || idleMs <= 0) return;
        idleTimer = setTimeout(() => {
            idleTimer = null;
            destroyWindow();
        }, idleMs);
        idleTimer.unref?.();
    }

    function destroyWindow() {
        clearIdleTimer();
        const target = win;
        win = null;
        hostReadyPromise = null;
        if (!target || target.isDestroyed()) return;
        try {
            if (target.webContents && !target.webContents.isDestroyed() && target.webContents.debugger.isAttached()) {
                target.webContents.debugger.detach();
            }
        } catch { /* window already tearing down */ }
        try {
            target.destroy();
        } catch { /* ignore destroy error */ }
    }

    async function ensureWindow() {
        if (disposed) throw createAbortError();
        clearIdleTimer();
        if (win && !win.isDestroyed()) {
            const current = win;
            await hostReadyPromise;
            if (win !== current || current.isDestroyed()) throw createAbortError();
            if (!current.webContents.debugger.isAttached()) current.webContents.debugger.attach('1.3');
            return current;
        }
        win = new BrowserWindow({
            width: 900,
            height: VIEWPORT_HEIGHT,
            show: false,
            skipTaskbar: true,
            focusable: false,
            useContentSize: true,
            backgroundColor: '#14110e',
            webPreferences: {
                session: captureSession,
                offscreen: true,
                backgroundThrottling: false,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
            },
        });
        const current = win;
        const contents = current.webContents;
        contents.setAudioMuted?.(true);
        contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
        const denyNavigation = (event) => event.preventDefault();
        contents.on?.('will-frame-navigate', denyNavigation);
        contents.on?.('will-redirect', denyNavigation);
        contents.on?.('will-attach-webview', denyNavigation);
        current.once('closed', () => {
            if (win === current) {
                win = null;
                hostReadyPromise = null;
            }
        });
        current.webContents.once('render-process-gone', () => {
            if (win === current) destroyWindow();
        });
        hostReadyPromise = (async () => {
            await current.loadFile(hostFilePath);
            if (win !== current || current.isDestroyed()) throw createAbortError();
            if (!current.webContents.debugger.isAttached()) {
                current.webContents.debugger.attach('1.3');
            }
        })().catch((err) => {
            if (win === current) destroyWindow();
            throw err;
        });
        await hostReadyPromise;
        return current;
    }

    async function clearHostDom(targetWin) {
        if (!targetWin || targetWin.isDestroyed() || targetWin.webContents.isDestroyed()) return;
        try {
            await targetWin.webContents.executeJavaScript('document.body.replaceChildren();');
        } catch { /* ignore cleanup error if window closed */ }
    }

    function abortRequest(requestId) {
        const job = requestId == null ? null : jobs.get(requestId);
        if (!job) return false;
        job.abort(createAbortError());
        return true;
    }

    async function screenshotRaw(dbg, signal, clip) {
        signal.throwIfAborted();
        const shot = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
        signal.throwIfAborted();
        return Buffer.from(shot.data, 'base64');
    }

    // 每页由若干段拼成：每段按该页的缩放截取（倍率 × 缩放），水平居中贴到页面宽度的底板上。
    // 页高按实际内容，不补页底空白；两条消息之间留 gap，页与页的交界处不留。
    async function capturePages({ clips, rects, page, pageCapacity, scale, gap, background, screenshot, signal }) {
        if (!(pageCapacity > 0)) throw new Error('页面高度无效。');
        const plan = planPages(clips.map((clip, i) => ({ height: clip.height, breaks: rects[i].breaks })), pageCapacity, { gap });
        const pngs = [];
        let total = 0;
        for (const { zoom, height, pieces } of plan) {
            const ratio = scale * zoom;
            const parts = [];
            for (const piece of pieces) {
                const clip = clips[piece.item];
                const bytes = await screenshot({ ...clip, y: clip.y + piece.top, height: piece.bottom - piece.top, scale: zoom });
                const image = nativeImage.createFromBuffer(bytes);
                if (image.isEmpty()) throw new Error('有一页没画出来。');
                const size = image.getSize();
                parts.push({
                    width: size.width, height: size.height, data: image.toBitmap(),
                    x: Math.max(0, Math.round((page.width - size.width) / 2)), y: Math.round(piece.offset * ratio),
                });
            }
            signal.throwIfAborted();
            const placed = placeBitmaps(parts, {
                width: page.width, height: Math.min(page.height, Math.ceil(height * ratio)), background,
            });
            const png = nativeImage.createFromBitmap(placed.data, { width: placed.width, height: placed.height }).toPNG();
            total += png.length;
            if (total > 128 * 1024 * 1024) throw new Error('分页图片合计超过 128 MB，请减少消息。');
            pngs.push(png);
        }
        return pngs;
    }

    async function runCapture(payload, signal) {
        const tStart = Date.now();
        signal.throwIfAborted();
        const items = Array.isArray(payload?.items) ? payload.items : [];
        if (!items.length || items.length > MAX_ITEMS) {
            throw new Error(`一次请选择 1 至 ${MAX_ITEMS} 条消息。`);
        }

        const page = readPage(payload.page);
        const scale = normalizeScale(payload.scale, page ? MAX_PAGE_SCALE : MAX_SCALE);
        const pad = page ? 0 : clampInt(payload.pad, 0, 200, 0);
        const gap = clampInt(payload.gap, 0, 200, GAP);
        const padPx = Math.round(pad * scale);
        const gapPx = Math.round(gap * scale);
        const rawBg = Array.isArray(payload.background) ? payload.background.slice(0, 3) : [20, 17, 14];
        const background = rawBg.map((v) => clampInt(v, 0, 255, 0));
        const padCss = items.length === 1 && pad > 0 ? pad : 0;
        const maxWidth = Math.max(1, ...items.map((item) => Number(item?.width) || 0));
        const hostViewportWidth = clampInt(payload.viewportWidth, 0, 4096, 0);
        const viewportWidth = Math.max(hostViewportWidth, Math.ceil(maxWidth + 2 * padCss));
        const sliceLimit = clampInt(payload.sliceLimit, 64, SLICE, defaultSliceLimit);

        if (prepare) await prepare(signal);
        signal.throwIfAborted();
        const targetWin = await ensureWindow();
        const tWin = Date.now();
        signal.throwIfAborted();

        const dbg = targetWin.webContents.debugger;
        try {
            await dbg.sendCommand('Emulation.setDefaultBackgroundColorOverride', {
                color: { r: background[0], g: background[1], b: background[2], a: 1 },
            });
            await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
                width: viewportWidth,
                height: VIEWPORT_HEIGHT,
                deviceScaleFactor: scale,
                mobile: false,
            });
            const tMetrics = Date.now();
            signal.throwIfAborted();

            const pageCapacity = page ? Math.floor(page.height / scale) : 0;
            const rects = await targetWin.webContents.executeJavaScript(buildInjectScript(payload, background, { padCss, pageCapacity }));
            const tInject = Date.now();
            signal.throwIfAborted();

            if (!Array.isArray(rects) || rects.length !== items.length) {
                throw new Error('有一条消息没有内容可画。');
            }

            // Both paths crop the same box. A single item includes padding in the
            // Chromium clip even when tiled; rounding each padding edge separately
            // in stitchBitmaps changes the result at fractional DPR.
            const clips = rects.map((rect) => {
                const { x, y, width, height } = rect;
                if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
                    throw new Error('有一条消息没有内容可画。');
                }
                const left = Math.max(0, Math.floor(x - padCss));
                const top = Math.max(0, Math.floor(y - padCss));
                return {
                    x: left, y: top,
                    width: Math.ceil(x + width + padCss) - left,
                    height: Math.ceil(y + height + padCss) - top,
                    scale: 1,
                };
            });
            if (page) return await capturePages({ clips, rects, page, pageCapacity, scale, gap, background, screenshot: (clip) => screenshotRaw(dbg, signal, clip), signal });
            const stitchPad = items.length === 1 ? 0 : padPx;
            const maxW = Math.max(...clips.map((clip) => Math.ceil(clip.width * scale)));
            const totalH = clips.reduce((sum, clip) => sum + Math.ceil(clip.height * scale), 0);
            if (maxW + 2 * stitchPad > 32767) throw new Error('图片过宽，请减小排版宽度或降低清晰度。');
            if ((maxW + 2 * stitchPad) * (totalH + 2 * stitchPad + (clips.length - 1) * gapPx) > MAX_PIXELS) {
                throw new Error('图片超过像素上限，请降低清晰度、减小排版宽度或减少消息。');
            }

            const step = sliceHeight(scale, sliceLimit);
            const screenshot = async (clip) => {
                signal.throwIfAborted();
                const shot = await dbg.sendCommand('Page.captureScreenshot', {
                    format: 'png', captureBeyondViewport: true, clip,
                });
                signal.throwIfAborted();
                return Buffer.from(shot.data, 'base64');
            };
            if (clips.length === 1 && clips[0].height <= step) {
                const directPng = await screenshot(clips[0]);
                if (directPng.length >= 24 && directPng.readUInt32BE(0) === 0x89504e47 && directPng.toString('ascii', 12, 16) === 'IHDR') {
                    const pngW = directPng.readUInt32BE(16);
                    const pngH = directPng.readUInt32BE(20);
                    if (!pngW || !pngH || pngW * pngH > MAX_PIXELS) {
                        throw new Error('图片超过像素上限，请降低清晰度、减小排版宽度或减少消息。');
                    }
                    if (process.env.VCPCHAT_MSGIMG_PROFILE === '1') {
                        const now = Date.now();
                        console.log('[MsgImgPerf]', JSON.stringify({
                            winMs: tWin - tStart, metricsMs: tMetrics - tWin,
                            injectMs: tInject - tMetrics, shotsMs: now - tInject,
                            stitchPngMs: 0, totalMs: now - tStart, slices: 1, fastPath: true,
                        }));
                    }
                    return directPng;
                }
            }

            const parts = [];
            const gaps = [];

            for (const clip of clips) {
                let itemSliceWidth = null;
                let sliceIndex = 0;
                for (let top = 0; top < clip.height; top += step) {
                    const bytes = await screenshot({
                        ...clip, y: clip.y + top, height: Math.min(step, clip.height - top),
                    });
                    const image = nativeImage.createFromBuffer(bytes);
                    if (image.isEmpty()) throw new Error('有一条消息没画出来。');
                    const size = image.getSize();
                    const data = image.toBitmap();
                    if (!size.width || !size.height) throw new Error('有一条消息没画出来。');
                    if (itemSliceWidth == null) itemSliceWidth = size.width;
                    else if (size.width !== itemSliceWidth) {
                        throw new Error('分段截图宽度不一致，请重试。');
                    }
                    if (parts.length) gaps.push(sliceIndex ? 0 : gapPx);
                    parts.push({ width: size.width, height: size.height, data });
                    sliceIndex += 1;
                }
            }

            signal.throwIfAborted();
            const tShots = Date.now();
            const stitched = stitchBitmaps(parts, { pad: stitchPad, gap: gapPx, gaps, background });
            const png = nativeImage.createFromBitmap(stitched.data, { width: stitched.width, height: stitched.height }).toPNG();
            if (process.env.VCPCHAT_MSGIMG_PROFILE === '1') {
                const tEnd = Date.now();
                console.log('[MsgImgPerf]', JSON.stringify({
                    winMs: tWin - tStart,
                    metricsMs: tMetrics - tWin,
                    injectMs: tInject - tMetrics,
                    shotsMs: tShots - tInject,
                    stitchPngMs: tEnd - tShots,
                    totalMs: tEnd - tStart,
                    slices: parts.length,
                    headNodes: (payload.headNodes || []).length,
                    htmlKB: Math.round(items.reduce((s, it) => s + String(it?.html || '').length, 0) / 1024),
                }));
            }
            return png;
        } finally {
            if (win === targetWin && !signal.aborted) await clearHostDom(targetWin);
            if (win === targetWin && !signal.aborted) scheduleIdleDestroy();
        }
    }

    function render(payload) {
        if (disposed) return Promise.reject(createAbortError());
        const requestId = payload?.requestId ?? null;
        if (requestId != null && (typeof requestId !== 'string' || !requestId || requestId.length > 128 || jobs.has(requestId))) {
            return Promise.reject(new Error('无效或重复的截图请求。'));
        }
        const controller = new AbortController();
        const { signal } = controller;
        if (requestId != null) jobs.set(requestId, controller);
        const job = queue.then(async () => {
            let timer;
            let stop;
            try {
                if (disposed) throw createAbortError();
                signal.throwIfAborted();
                active = controller;
                const interrupted = new Promise((_, reject) => {
                    stop = () => {
                        reject(signal.reason);
                        // Retire this generation before allowing the next job to start.
                        destroyWindow();
                    };
                    signal.addEventListener('abort', stop, { once: true });
                });
                timer = setTimeout(() => controller.abort(new Error('生成消息图片超时，请重试。')), jobMs);
                return await Promise.race([interrupted, runCapture(payload, signal)]);
            } finally {
                clearTimeout(timer);
                if (stop) signal.removeEventListener('abort', stop);
                if (active === controller) active = null;
                if (requestId != null) jobs.delete(requestId);
            }
        });
        queue = job.catch(() => {});
        return job;
    }

    function dispose() {
        disposed = true;
        active?.abort(createAbortError());
        destroyWindow();
    }

    return {
        render,
        abort: abortRequest,
        dispose,
        _debug: {
            hasWindow: () => Boolean(win && !win.isDestroyed()),
        },
    };
}

module.exports = {
    SLICE,
    GAP,
    VIEWPORT_HEIGHT,
    DEFAULT_IDLE_MS,
    normalizeScale,
    sliceHeight,
    createCaptureEngine,
};
