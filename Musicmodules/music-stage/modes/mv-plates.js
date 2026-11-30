/*
 * 映画（mv）舞台的分镜库（一）：片头、霓虹线稿、逐字大字；以及海报舞台也用的小工具（util）。
 * 3D 的几个在 mv-plates-3d.js，纸张表格在 mv-plates-form.js。
 *
 * 每个分镜是 factory(ctx) → { render(f, out) → 后期参数 }：
 *   ctx.eng   渲染核心（MusicStageMvEngine.createEngine 的返回）
 *   ctx.art   Nova 的图（maid 全身、chibi Q 版），加载完之前是 null，分镜要能不带图画
 *   f         这一帧：t 歌曲时间、lt 镜头内时间、p 镜头进度、entry 镜头、shot 镜头里的句子、
 *             line 当前句、prev 上一句、audio {power, bass, impact}、track、W/H 逻辑尺寸
 * render 必须盖满 out（HDR 线性色），只由 f 决定。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const { clamp, lerp, ease, prog, rgba, font, hud, wordsOf, fit, wrap, isLatin, rng, hash, linear } = E;
    const registry = new Map();
    const register = (id, factory) => registry.set(id, factory);

    /* ───────────── 歌词小工具 ───────────── */

    // 一句在 t 时每个词唱了多少（0..1）
    const sung = (w, t) => clamp((t - w.start) / Math.max(0.05, w.end - w.start));
    const display = (s, upper) => (upper && isLatin(s) ? s.toUpperCase() : s);

    // 逐词画一句：已唱的亮、没唱的暗，词进来时上浮。返回总宽
    const drawLine = (c, line, t, x, y, { size, family = 'sans', weight = 800, on = rgba('bone', 1), off = rgba('bone', 0.22), upper = false, align = 'left', lift = 10, key = null, keyColour = rgba('pink', 1), style = '' } = {}) => {
        const words = wordsOf(line);
        c.font = font(family, size, weight, style);
        const texts = words.map(w => display(w.text, upper));
        const widths = texts.map(s => c.measureText(s).width);
        const total = widths.reduce((a, b) => a + b, 0);
        let px = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
        c.textAlign = 'left';
        words.forEach((w, i) => {
            const k = sung(w, t);
            const appear = prog(t, w.start - 0.12, w.start + 0.12);
            const dy = (1 - appear) * lift;
            c.fillStyle = off;
            c.fillText(texts[i], px, y);
            if (k > 0) {
                const isKey = key !== null && i === key;
                c.save();
                c.fillStyle = isKey ? keyColour : on;
                c.beginPath();
                // 唱到哪亮到哪：词内按进度从左往右揭开
                c.rect(px - 2, y - size * 1.2 - lift, widths[i] * ease.outCubic(k) + 4, size * 1.7 + lift * 2);
                c.clip();
                c.fillText(texts[i], px, y - dy * 0.0);
                c.restore();
            }
            px += widths[i];
        });
        return total;
    };

    // 一句里「最重的词」：最长的实词，一样长取靠后的
    const keyWord = (line) => {
        const words = wordsOf(line);
        let best = -1, len = 0;
        words.forEach((w, i) => {
            const n = w.core.length;
            const minor = /^(the|a|an|of|to|in|on|at|and|or|my|me|you|i|is|it|的|了|在|是|我|你|他|她|吗|呢|吧|啊)$/i.test(w.core);
            if (!minor && n >= len && /[\p{L}\p{N}]/u.test(w.core)) { best = i; len = n; }
        });
        return best;
    };

    const lineIn = (f, line) => (line ? prog(f.t, line.startTime - 0.35, line.startTime + 0.25) : 0);
    const translationOf = (line) => {
        const tr = String(line?.translation || '').trim();
        return /[\p{L}\p{N}]/u.test(tr) && tr !== line.fullText ? tr : '';
    };

    /* ───────────── Nova 的图 ───────────── */

    // 霓虹线稿：上半身（头到胸）或全身，青 → 粉渐变
    const neon = (eng, rec, key, opts, stops) => eng.derive(rec, `neon:${key}`, (img) => {
        const art = opts?.lineImg ? E.lineCrop(opts.lineImg, opts) : (E.inkArt || E.lineArt)(img, opts);
        return { ...art, tinted: E.tintCanvas(art.canvas, stops, Math.PI * 0.35) };
    });
    const solid = (eng, rec, key, colour, opts) => eng.derive(rec, `solid:${key}`, img => E.silhouette(img, colour, opts));
    const BUST = { crop: [0.2, 0.0, 0.8, 0.3], height: 1000 };
    const FULL = { crop: [0, 0, 1, 1], height: 1400 };
    const NEON_STOPS = [[0, '#7ef0ff'], [0.55, '#41e2ff'], [1, '#ff5a9b']];

    /* ───────────── 背景着色器 ───────────── */

    const nightBg = (eng) => new eng.Pass(`
uniform vec3 uA; uniform vec3 uB; uniform vec3 uGlow; uniform vec2 uGlowAt; uniform float uGlowR; uniform float uT; uniform float uGrid; uniform float uPulse;
void main() {
    vec2 px = fragPx();
    vec2 uv = vUv;
    vec3 col = mix(uB, uA, smoothstep(0.0, 1.0, uv.y));
    float d = length((px - uGlowAt) / uGlowR);
    col += uGlow * exp(-d * d * 1.6) * (0.55 + 0.45 * uPulse);
    // 点阵
    vec2 g = mod(px, 24.0) - 12.0;
    col += vec3(0.5, 0.7, 1.0) * 0.010 * uGrid * (1.0 - smoothstep(0.6, 1.4, length(g)));
    // 漂浮的光尘
    for (int i = 0; i < 2; i++) {
        float s = 70.0 + float(i) * 55.0;
        vec2 q = px / s + vec2(0.0, -uT * (0.05 + 0.03 * float(i)));
        vec2 cell = floor(q);
        vec2 f = fract(q) - 0.5;
        float h = hash12(cell + float(i) * 13.0);
        vec2 o = vec2(hash12(cell + 7.1), hash12(cell + 3.3)) - 0.5;
        float r = length(f - o * 0.7);
        float tw = 0.5 + 0.5 * sin(uT * (1.0 + h * 2.0) + h * 30.0);
        col += mix(vec3(0.25, 0.8, 1.0), vec3(1.0, 0.35, 0.6), h) * step(0.82, h) * smoothstep(0.06, 0.0, r) * 0.35 * tw;
    }
    gl_FragColor = vec4(col, 1.0);
}`, {
        uA: { value: new eng.T.Vector3() }, uB: { value: new eng.T.Vector3() }, uGlow: { value: new eng.T.Vector3() }, uGlowAt: { value: new eng.T.Vector2() },
        uGlowR: { value: 600 }, uT: { value: 0 }, uGrid: { value: 1 }, uPulse: { value: 0 }
    });

    /* ───────────── 平涂人物、排版小件 ───────────── */

    // 平涂的 Nova（engine.celArt），图没好时 null
    const cel = (eng, rec, key, opts) => (rec?.ready ? eng.derive(rec, `cel:${key}`, img => E.celArt(img, opts)) : null);
    // 专门画的插画（assets/deskpet/nova/mv/*.png）到了就用它，没有就退回立绘裁切
    // 插画四周常留大片透明边：按 alpha 外框裁掉（缩小到 256 采样，算一次缓存在 rec 上）
    const alphaBox = (rec) => {
        if (rec.box) return rec.box;
        const img = rec.img, n = 256;
        const sw = Math.max(1, Math.round(n * img.width / Math.max(img.width, img.height)));
        const sh = Math.max(1, Math.round(n * img.height / Math.max(img.width, img.height)));
        const c = document.createElement('canvas'); c.width = sw; c.height = sh;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0, sw, sh);
        const d = g.getImageData(0, 0, sw, sh).data;
        let x0 = sw, y0 = sh, x1 = -1, y1 = -1;
        for (let y = 0; y < sh; y += 1) for (let x = 0; x < sw; x += 1) {
            if (d[(y * sw + x) * 4 + 3] > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        rec.box = x1 < 0 ? [0, 0, 1, 1] : [Math.max(0, (x0 - 1) / sw), Math.max(0, (y0 - 1) / sh), Math.min(1, (x1 + 2) / sw), Math.min(1, (y1 + 2) / sh)];
        return rec.box;
    };
    const { blink } = E;
    const figure = (ctx, eng, key, fbKey, fbOpts) => {
        const il = ctx.art?.[key];
        if (il?.ready) {
            const ln = ctx.art?.[`${key}Line`];
            const opts = { crop: alphaBox(il), height: 1200, colours: 24, clean: true, lineImg: ln?.ready ? ln.img : null };
            const art = cel(eng, il, `il:${key}`, opts);
            if (art && opts.lineImg) art.lineSrc = { img: opts.lineImg, crop: opts.crop };
            if (art && !art.eyes) art.eyes = E.eyesFor(key, opts.crop);
            return { rec: il, key: `il:${key}${opts.lineImg ? ':L' : ''}`, opts, art };
        }
        const rec = ctx.art?.maid;
        return { rec, key: fbKey, opts: fbOpts, art: cel(eng, rec, fbKey, fbOpts) };
    };
    // 画平涂人物：外发光（模糊同形）先垫在人物后面，人物本身不加亮，颜色保持平涂原样
    // 半身像：底边一整排是实的，画面里会露出一道硬切。第一次画时把底下 8% 往透明淡掉（同形和发光一起）
    const fadeBust = (art) => {
        art.fadeChecked = true;
        const c = art.canvas; if (!c?.getContext) return;
        const cg = c.getContext('2d'), W0 = c.width, H0 = c.height, band = Math.round(H0 * 0.06), px = cg.getImageData(0, H0 - band, W0, band).data;
        let base = -1; // 从下往上找第一排「实」的：底下可能留了几排透明边
        for (let r = band - 1; r >= 0 && base < 0; r -= 1) { let n = 0; for (let i = r * W0 * 4 + 3, e = i + W0 * 4; i < e; i += 4) if (px[i] > 128) n += 1; if (n > W0 * 0.15) base = H0 - band + r + 1; }
        if (base < 0) return;
        const cut = (g, top, fh, wd) => { const gr = g.createLinearGradient(0, top, 0, top + fh); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,1)'); g.save(); g.globalCompositeOperation = 'destination-out'; g.fillStyle = gr; g.fillRect(0, top, wd, fh); g.fillStyle = '#000'; g.fillRect(0, top + fh, wd, 1e4); g.restore(); };
        const fh = Math.max(4, Math.round(H0 * 0.08));
        cut(cg, base - fh, fh, W0);
        if (art.glow?.getContext) cut(art.glow.getContext('2d'), (base - fh) * art.glow.height / H0, fh * art.glow.height / H0, art.glow.width);
        if (art.halo?.getContext) { const sc = art.halo.height / (H0 + (art.pad || 0) * 2); cut(art.halo.getContext('2d'), ((art.pad || 0) + base - fh * 1.6) * sc, fh * 1.6 * sc, art.halo.width); }
    };
    const drawCel = (a, b, art, x, y, w, h, { glow = 0.5, alpha = 1, tint = '#ffd2e4', sway = 1 } = {}) => {
        if (!art) return;
        if (!art.fadeChecked) fadeBust(art);
        const rv = E.live.reveal;
        if (rv && rv.fill < 1 && !rv.busy && b) {
            rv.busy = true;
            E.revealCel(a, b, art, x, y, w, h, rv.draw, rv.fill, (ga, gb) => drawCel(ga, gb, art, x, y, w, h, { glow, alpha, tint, sway }));
            rv.busy = false; return;
        }
        const s = w / art.w, p = art.pad * s;
        if (glow > 0) {
            if (!art.tinted || art.tintKey !== tint) {
                const c = document.createElement('canvas');
                c.width = art.halo.width; c.height = art.halo.height;
                const g = c.getContext('2d');
                g.drawImage(art.halo, 0, 0);
                g.globalCompositeOperation = 'source-in';
                g.fillStyle = tint; g.fillRect(0, 0, c.width, c.height);
                art.tinted = c; art.tintKey = tint;
            }
            a.save(); a.globalAlpha = glow * alpha; a.drawImage(art.tinted, x - p, y - p, w + p * 2, h + p * 2); a.restore();
        }
        a.save(); a.globalAlpha = alpha; E.liveDraw(a, art.canvas, x, y, w, h, sway); a.restore();
        blink(a, art, x, y, w, h, alpha);
        // 入镜扫光：人物同形的白剪影只露出一条斜着走的亮带，叠在加亮层上
        const sw = E.live.sweep;
        if (b && sw > 0 && sw < 1 && art.glow) {
            const k = b.getTransform().a || 1;
            const cw = Math.max(1, Math.ceil(w * k)), ch = Math.max(1, Math.ceil(h * k));
            const c = sweepCanvas || (sweepCanvas = document.createElement('canvas'));
            if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
            const g = c.getContext('2d');
            g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, cw, ch);
            g.drawImage(art.glow, 0, 0, cw, ch);
            g.globalCompositeOperation = 'source-in';
            const bx = (-0.2 + 1.4 * sw) * cw, band = cw * 0.1;
            const gr = g.createLinearGradient(bx - band, 0, bx + band, band * 0.9);
            gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.38, 'rgba(255,236,246,0.12)');
            gr.addColorStop(0.5, 'rgba(255,255,255,0.8)'); gr.addColorStop(0.62, 'rgba(255,236,246,0.12)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
            g.fillStyle = gr; g.fillRect(0, 0, cw, ch);
            b.save(); b.globalAlpha = alpha * Math.sin(sw * Math.PI); b.drawImage(c, x, y, w, h); b.restore();
        }
    };
    let sweepCanvas = null;

    // 霓虹线稿人：外发光 + 深色剪影 + 一层淡原色 + 白→粉发光描线（夜景里只剩轮廓发光）；图没好返回 false
    const NEON_FIG_STOPS = [[0, '#ffffff'], [0.6, '#ffd6e8'], [1, '#ff5a9b']];
    const neonFigure = (a, b, eng, fg, x, y, w, h, { alpha = 1, fill = 0.28, tint = '#ff6fae', stops = NEON_FIG_STOPS, glow = 0.55 } = {}) => {
        const art = fg?.art;
        if (!art || !fg.rec?.ready) return false;
        const dark = solid(eng, fg.rec, fg.key, '#0c0a12', fg.opts);
        const lines = neon(eng, fg.rec, `${fg.key}:${stops.map(s => s[1]).join('')}`, fg.opts, stops);
        if (!dark || !lines) return false;
        drawCel(a, b, art, x, y, w, h, { glow, tint, alpha });
        a.save(); a.globalAlpha = alpha; a.drawImage(dark.canvas, x, y, w, h); a.restore();
        drawCel(a, null, art, x, y, w, h, { glow: 0, alpha: fill * alpha });
        // 发光只算一次：描线连同外发光预先烤进一张带边距的图，每帧只贴图（不用每帧 shadowBlur）
        if (!lines.glow) {
            const src = lines.tinted, pad = Math.round(src.height * 0.03);
            const c = document.createElement('canvas'); c.width = src.width + pad * 2; c.height = src.height + pad * 2;
            const g = c.getContext('2d');
            g.shadowColor = stops[stops.length - 1][1]; g.shadowBlur = pad * 0.6;
            g.drawImage(src, pad, pad); g.shadowColor = 'transparent'; g.drawImage(src, pad, pad);
            lines.glow = { canvas: c, pad };
        }
        const k = w / lines.tinted.width, gp = lines.glow.pad * k;
        b.save(); b.globalAlpha = alpha; b.drawImage(lines.glow.canvas, x - gp, y - gp, w + gp * 2, h + gp * 2); b.restore();
        return true;
    };

    // 中文句子做大字的起点：从句尾往前取到 8 个字（至少 4 个字）；短句就是整句
    const cjkTail = (words) => {
        const len = w => [...String(w.text || '').trim()].length;
        let n = 0, k = words.length;
        while (k > 0 && n + len(words[k - 1]) <= 8) { n += len(words[k - 1]); k -= 1; }
        if (n < 4 && k > 0) k -= 1;
        return k;
    };

    // 一排字按唱的进度逐字从空心变实心（没唱到的只有描边）
    // 空心字：只留外轮廓（字形笔画互相重叠的地方不出现内部线），按字缓存
    const hollowCache = new Map();
    const hollow = (g, fnt, wd, size, style, k = 1, lw = Math.max(1, size * 0.018)) => {
        const key = `${g}|${fnt}|${style}|${k}|${lw}`;
        let c = hollowCache.get(key);
        if (c) return c;
        if (hollowCache.size > 240) hollowCache.clear();
        const pad = Math.ceil(lw + 2), base = Math.ceil(size * 1.05);
        c = document.createElement('canvas'); c.w = Math.ceil(wd + pad * 2); c.h = Math.ceil(size * 1.4) + pad; c.width = Math.ceil(c.w * k); c.height = Math.ceil(c.h * k);
        const x = c.getContext('2d'); x.scale(k, k);
        x.font = fnt; x.lineJoin = 'round'; x.lineWidth = lw * 2; x.strokeStyle = style;
        x.strokeText(g, pad, base);
        x.globalCompositeOperation = 'destination-out'; x.fillText(g, pad, base);
        c.pad = pad; c.base = base;
        hollowCache.set(key, c);
        return c;
    };
    const typeWords = (a, words, t, x, y, { size, family = 'display', weight = 900, fill = rgba('bone', 1), outline = rgba('bone', 0.35), align = 'left', upper = true, pop = true } = {}) => {
        a.save();
        a.font = font(family, size, weight);
        a.textAlign = 'left';
        a.lineJoin = 'round';
        const items = [];
        words.forEach((w) => {
            const gs = E.graphemes(display(w.text, upper));
            const n = Math.max(1, gs.filter(g => g.trim()).length);
            let k = 0;
            gs.forEach((g) => {
                const on = g.trim() ? w.start + (w.end - w.start) * (k / n) : w.start;
                if (g.trim()) k += 1;
                items.push({ g, on, wd: a.measureText(g).width });
            });
        });
        const total = items.reduce((m, it) => m + it.wd, 0);
        let px = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
        items.forEach((it) => {
            if (it.g.trim()) {
                const k = prog(t, it.on - 0.03, it.on + 0.09, ease.outCubic);
                if (k > 0) {
                    a.save();
                    const sc = pop ? 1 + (1 - k) * 0.25 : 1;
                    a.translate(px + it.wd / 2, y);
                    a.scale(sc, sc);
                    a.fillStyle = fill;
                    a.globalAlpha = Math.min(1, 0.3 + k);
                    a.fillText(it.g, -it.wd / 2, 0);
                    a.restore();
                } else {
                    const o = hollow(it.g, a.font, it.wd, size, outline, Math.round(Math.hypot(a.getTransform().a, a.getTransform().b) * 4) / 4 || 1);
                    a.drawImage(o, px - o.pad, y - o.base, o.w, o.h);
                }
            }
            px += it.wd;
        });
        a.restore();
        return total;
    };
    // 一句拆两排（按宽度对半），返回 [前半词, 后半词]
    const splitRows = (a, line, size, family = 'display', upper = true) => {
        const words = wordsOf(line);
        a.font = font(family, size, 900);
        const ws = words.map(w => a.measureText(display(w.text, upper)).width);
        const total = ws.reduce((m, v) => m + v, 0);
        let acc = 0, cut = words.length;
        for (let i = 0; i < words.length; i += 1) { if (acc + ws[i] / 2 > total / 2 && i > 0) { cut = i; break; } acc += ws[i]; }
        return [words.slice(0, cut), words.slice(cut)];
    };
    const rowsFit = (a, rows, maxW, maxSize, family = 'display', upper = true) => {
        let size = maxSize;
        rows.forEach((r) => {
            const s = r.map(w => display(w.text, upper)).join('');
            if (s) size = Math.min(size, fit(a, s, family, 900, maxW, maxSize, 28));
        });
        return size;
    };

    // 版式：左下「PLATE nn // 标签」+ 一行中文字幕，左上几行小字，四角细角标
    const plateFrame = (a, f, W, H, { no, tag, accent = 'pink', caption = null, dark = true } = {}) => {
        const ink = dark ? 'bone' : '#2a2630';
        const line = f.line;
        const cap = caption ?? (line ? (translationOf(line) || '') : '');
        hud.cropMarks(a, W, H, { inset: 28, len: 14, colour: rgba(ink, 0.35) });
        hud.label(a, `PLATE ${String(no ?? f.entry.index + 1).padStart(2, '0')}  //  ${tag}`, W * 0.035, H - 70, { size: 11, colour: rgba(accent, 0.9), weight: 600 });
        if (cap) {
            a.save(); a.font = font('sans', 17, 600); a.fillStyle = rgba(ink, 0.82);
            a.fillText(fitStr(a, cap, W * 0.5), W * 0.035, H - 44); a.restore();
        }
        const top = [`${String(f.track.title || 'UNTITLED').toUpperCase().slice(0, 40)}  //  ${String(f.track.artist || 'NOVA').toUpperCase().slice(0, 24)}`,
            `SEQ ${String(f.entry.index).padStart(3, '0')}  ·  ${String(f.entry.kind).toUpperCase()}  ·  ${hud.timecode(f.t)}`];
        top.forEach((s, i) => hud.label(a, s, W * 0.035, 52 + i * 16, { size: 10, colour: rgba(ink, 0.38) }));
        hud.label(a, `${(f.t / Math.max(1, f.duration) * 100).toFixed(1)}%  //  VCP-MV`, W * 0.965, H - 44, { size: 10, align: 'right', colour: rgba(ink, 0.35) });
    };

    // 竖直上升的星光细线
    const starRain = (b, W, H, t, seed, { n = 40, colour = 'cyan', x0 = 0, x1 = 1 } = {}) => {
        const R = rng(seed);
        for (let i = 0; i < n; i += 1) {
            const x = W * (x0 + (x1 - x0) * R()), sp = 40 + R() * 90, len = 30 + R() * 90, ph = R();
            const y = H * 1.1 - ((t * sp + ph * H * 1.3) % (H * 1.3));
            const g = b.createLinearGradient(x, y, x, y + len);
            g.addColorStop(0, rgba(colour, 0.9)); g.addColorStop(1, rgba(colour, 0));
            b.fillStyle = g; b.fillRect(x - 0.6, y, 1.2, len);
            if (R() > 0.6) { b.fillStyle = rgba('bone', 0.9); b.fillRect(x - 1.2, y - 1.2, 2.4, 2.4); }
        }
    };

    /* ───────────── 片头 title（线稿画出来 → 平涂上色，右边标题块） ───────────── */

    register('title', (ctx) => {
        const { eng } = ctx;
        const bg = nightBg(eng);
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({ uA: linear('#06060b'), uB: linear('#0a0a14'), uGlow: linear('#2a0f22').map(v => v * 0.4), uGlowAt: [W * 0.3, H * 0.45], uGlowR: 620, uT: t, uGrid: 0.35, uPulse: f.audio.power }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const fig = figure(ctx, eng, 'bustSide', 'bust', BUST);
                const line = fig.rec && neon(eng, fig.rec, fig.key, fig.opts, [[0, '#7ef0ff'], [1, '#41e2ff']]);
                const art = fig.art;
                const dur = Math.max(4, f.entry.end - f.entry.start);
                // 放慢节奏：先只有流星，再一笔笔描出线稿，最后才上色（前奏短就按比例压缩）
                const draw = prog(lt, Math.min(1.6, dur * 0.12), dur * 0.58, ease.inOutSine);
                // 收镜前颜色又退掉、只剩青色线稿
                const fill = prog(lt, dur * 0.56, dur * 0.86, ease.inOutSine) * (1 - prog(lt, Math.max(dur * 0.88, dur - 1.5), dur - 0.45, ease.inOutSine));
                // 等比缩放；窄一些的宽高比下右边缘不压到右侧标题栏（W*0.56 起）
                const sc = art ? Math.min(H * 0.86 / art.h, W * 0.48 / art.w) : 0, h = art ? art.h * sc : H * 0.86, w = art ? art.w * sc : h * 0.6;
                const x = W * 0.06, y = H * 0.1;
                // 一颗流星从左边沿着弧线划上来，留下一道慢慢褪掉的青色轨迹，头上一颗粉色星
                const mt = Math.min(4.2, dur * 0.3);
                const mk = prog(lt, 0.2, mt, ease.outCubic);
                const fade = 1 - prog(lt, mt, mt + Math.min(4, dur * 0.3));
                if (fade > 0) {
                    const p0 = [W * 0.14, H * 0.46], pc = [W * 0.16, H * 0.1], p1 = [W * 0.34, H * 0.08];
                    const qp = (u) => [(1 - u) * (1 - u) * p0[0] + 2 * u * (1 - u) * pc[0] + u * u * p1[0], (1 - u) * (1 - u) * p0[1] + 2 * u * (1 - u) * pc[1] + u * u * p1[1]];
                    b.lineCap = 'round';
                    for (let i = 0; i < 48; i += 1) {
                        const u1 = mk * (1 - i / 48), u0 = mk * (1 - (i + 1) / 48);
                        const [x0, y0] = qp(u0), [x1, y1] = qp(u1);
                        b.strokeStyle = rgba('cyan', 0.85 * (1 - i / 48) * fade); b.lineWidth = 2.2 * (1 - i / 60);
                        b.beginPath(); b.moveTo(x0, y0); b.lineTo(x1, y1); b.stroke();
                    }
                    const [hx, hy] = qp(mk);
                    const hg = b.createRadialGradient(hx, hy, 0, hx, hy, 16); hg.addColorStop(0, 'rgba(255,255,255,1)'); hg.addColorStop(0.35, rgba('pink', 0.9)); hg.addColorStop(1, rgba('pink', 0));
                    b.globalAlpha = fade; b.fillStyle = hg; b.beginPath(); b.arc(hx, hy, 16, 0, Math.PI * 2); b.fill(); b.globalAlpha = 1;
                }
                // 先一笔笔把线稿画出来（笔尖带一颗亮点），再从上往下慢慢铺上颜色，线最后才退掉
                if (art) { E.live.reveal = { draw, fill }; drawCel(a, b, art, x, y, w, h, { glow: 0.5 }); E.live.reveal = null; }
                // 上完色后，一颗粉色四角星绕着她头部慢慢漂
                const sk = prog(lt, dur * 0.82, dur * 0.92) * (1 - prog(lt, dur - 0.6, dur));
                if (sk > 0) {
                    const sx = x + w * (0.56 + 0.3 * Math.sin(t * 0.42)), sy = y + h * (0.2 + 0.13 * Math.sin(t * 0.67 + 1)), r = H * 0.028 * (0.75 + 0.25 * Math.sin(t * 2.6)) * sk;
                    b.save(); b.translate(sx, sy); b.rotate(Math.sin(t * 0.5) * 0.3);
                    b.fillStyle = rgba('pink', 0.95 * sk); b.beginPath();
                    for (let i = 0; i < 4; i += 1) { const an = i * Math.PI / 2; b.moveTo(0, 0); b.quadraticCurveTo(Math.cos(an + 0.785) * r * 0.16, Math.sin(an + 0.785) * r * 0.16, Math.cos(an) * r, Math.sin(an) * r); b.quadraticCurveTo(Math.cos(an - 0.785) * r * 0.16, Math.sin(an - 0.785) * r * 0.16, 0, 0); }
                    b.fill(); const sg = b.createRadialGradient(0, 0, 0, 0, 0, r * 0.8); sg.addColorStop(0, `rgba(255,255,255,${sk})`); sg.addColorStop(1, rgba('pink', 0)); b.fillStyle = sg; b.fillRect(-r, -r, r * 2, r * 2); b.restore();
                }
                else if (line && fill < 1) {
                    b.save(); b.globalAlpha = 1 - fill; b.beginPath(); b.rect(x - 10, y - 10, w + 20, (h + 20) * draw); b.clip();
                    b.drawImage(line.tinted, x, y, w, h); b.restore();
                }
                // 标题块
                const tx = W * 0.56, maxW = W * 0.38;
                // 右边先出小字、波形和数据表，曲名等线稿描到一半才亮
                const tk = Math.min(5, dur * 0.36);
                const k1 = prog(lt, tk, tk + 1.0);
                hud.label(a, `PLATE 01  //  ${String(f.track.album || 'SINGLE').toUpperCase().slice(0, 30)}  //  VCP MUSIC VIDEO`, tx, H * 0.3, { size: 10, colour: rgba('bone', 0.45 * k1) });
                const title = String(f.track.title || '未命名').replace(/\.[a-z0-9]{2,4}$/i, '');
                a.save();
                a.globalAlpha = k1;
                const size = fit(a, title, 'serif', 700, maxW, 72, 30);
                a.font = font('serif', size, 700);
                a.fillStyle = rgba('bone', 1);
                a.fillText(title, tx, H * 0.3 + 18 + size);
                a.restore();
                const k2 = prog(lt, tk + 0.6, tk + 1.6);
                const ay = H * 0.3 + 18 + size + 40;
                if (f.track.artist) {
                    a.save(); a.globalAlpha = k2; a.font = font('serif', 26, 400, 'italic'); a.fillStyle = rgba('pink', 1);
                    a.fillText(fitStr(a, f.track.artist, maxW), tx + 2, ay); a.restore();
                }
                hud.rule(a, tx, ay + 22, tx + maxW * ease.outCubic(k2), rgba('bone', 0.25));
                const meta = [['VOCALS', f.track.artist || '—'], ['SYSTEM', `LENGTH ${hud.timecode(f.duration).slice(0, 5)}  ·  ${f.lines.length} LINES`], ['ROUTE', 'VCP  →  STAGE  →  MV']];
                meta.forEach(([kk, v], i) => {
                    const yy = ay + 52 + i * 18;
                    const k3 = prog(lt, 0.8 + i * 0.15, 1.4 + i * 0.15);
                    hud.label(a, kk, tx, yy, { size: 10, colour: rgba('dim', 0.9 * k3) });
                    hud.label(a, String(v).slice(0, 48), tx + 70, yy, { size: 10, colour: rgba('bone', 0.7 * k3) });
                });
                // 小波形
                const wy = ay + 128, k4 = prog(lt, 0.6, 1.6);
                hud.label(a, '♪ vcp_signal  //  live', tx, wy - 8, { size: 10, colour: rgba('cyan', 0.7 * k4) });
                a.strokeStyle = rgba('bone', 0.5 * k4); a.lineWidth = 1.2; a.beginPath();
                for (let i = 0; i <= 120; i += 1) {
                    const u = i / 120;
                    const v = Math.sin(u * 30 + t * 3) * Math.sin(u * 7 - t) * (8 + f.audio.power * 18) * Math.sin(Math.PI * u);
                    (i ? a.lineTo : a.moveTo).call(a, tx + 150 + u * (maxW - 150), wy + v);
                }
                a.stroke();
                // 数据表
                const rows = ['LAYER  CHN  HUE  STATUS', 'NV-01  0x41E2FF  CYAN  ACTIVE', 'NV-02  0xFF5A9B  PINK  ACTIVE', 'NV-03  0xEFE8DC  BONE  STANDBY'];
                rows.forEach((r, i) => hud.label(a, r, tx, wy + 40 + i * 15, { size: 10, colour: i && i < 3 ? rgba('pink', 0.75 * k4) : rgba('bone', 0.4 * k4) }));
                plateFrame(a, f, W, H, { no: 1, tag: 'OPENING TITLE', caption: f.track.title || '' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.6 });
                const end = f.entry.end - f.t;
                return { bloom: 0.42, threshold: 1.1, halation: 0.04, fade: 1 - prog(lt, 0, 1.0) + (end < 0.4 ? (0.4 - end) * 0.5 : 0), vignette: 0.55 };
            }
        };
    });

    /* ───────────── 平涂人物 + 大字 portrait ─────────────
     * 变体 0/2：人物在右，左边两排大字逐字由空心变实心（第二排换色），星光细线往上飘。
     * 变体 1：人物放进圆框，右边三排大字（骨白 / 青 / 粉）。 */

    register('portrait', (ctx) => {
        const { eng } = ctx;
        const bg = nightBg(eng);
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const ring = f.entry.variant === 1;
                const impact = f.audio.impact;
                bg.set({ uA: linear('#05060b'), uB: linear('#0a0c18'), uGlow: linear(ring ? '#16304a' : '#2a0f2a').map(v => v * (ring ? 0.45 : 1)), uGlowAt: [ring ? W * 0.3 : W * 0.74, H * 0.45], uGlowR: 600, uT: t, uGrid: 0.5, uPulse: Math.min(1, f.audio.power + impact) }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const art = figure(ctx, eng, ring ? 'bustFront' : 'bustSide', 'bust', BUST).art;
                const enter = prog(lt, 0, 0.7, ease.outCubic);
                const line = f.line;
                const upper = line && isLatin(line.fullText);
                if (!ring) {
                    starRain(b, W, H, t, f.entry.index * 13 + 1, { n: 46, x0: 0.05, x1: 0.95 });
                    const h = H * 0.94, w = art ? h * art.w / art.h : h * 0.6;
                    const x = W - w - W * 0.02 + (1 - enter) * 60 + Math.sin(t * 0.3) * 4, y = H * 0.08 + f.p * 10;
                    // 一道弧形流光掠过人物头顶
                    // 淡淡一整条轨迹 + 一颗带尾巴的彗星沿着它反复掠过
                    const qa = [W * 0.34, H * 0.44], qc = [W * 0.6, H * -0.04], qb = [W * 1.02, H * 0.16];
                    const qp = (u) => [(1 - u) * (1 - u) * qa[0] + 2 * u * (1 - u) * qc[0] + u * u * qb[0], (1 - u) * (1 - u) * qa[1] + 2 * u * (1 - u) * qc[1] + u * u * qb[1]];
                    b.strokeStyle = rgba('cyan', 0.16); b.lineWidth = 1.2;
                    b.beginPath(); b.moveTo(...qa); b.quadraticCurveTo(...qc, ...qb); b.stroke();
                    const hu = ((lt * 0.32) % 1.5);
                    if (hu < 1.05) {
                        b.lineCap = 'round';
                        for (let i = 0; i < 36; i += 1) {
                            const u0 = hu - i * 0.012, u1 = hu - (i + 1) * 0.012;
                            if (u1 < 0 || u0 > 1) continue;
                            const [x0, y0] = qp(u0), [x1, y1] = qp(u1);
                            b.strokeStyle = rgba('cyan', 0.95 * (1 - i / 36)); b.lineWidth = 3 * (1 - i / 36) + 0.5;
                            b.beginPath(); b.moveTo(x0, y0); b.lineTo(x1, y1); b.stroke();
                        }
                        if (hu <= 1) {
                            const [hx, hy] = qp(hu);
                            const g = b.createRadialGradient(hx, hy, 0, hx, hy, 14); g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.3, rgba('pink', 0.9)); g.addColorStop(1, rgba('pink', 0));
                            b.fillStyle = g; b.beginPath(); b.arc(hx, hy, 14, 0, Math.PI * 2); b.fill();
                        }
                    }
                    drawCel(a, b, art, x, y, w, h, { glow: 0.55 });
                    // 侧脸耳坠的水晶：隔一会儿闪一道十字星芒，重拍时也亮一下
                    if (art && !ring) {
                        const ex = x + w * 0.605, ey = y + h * 0.574, pk = Math.max(Math.pow(Math.max(0, Math.sin(t * 1.7)), 24), f.audio.impact), L = 16 + 56 * pk;
                        b.save(); b.translate(ex, ey); b.rotate(0.3);
                        for (const [sx, sy] of [[L, 2.4], [2.4, L * 0.7], [L * 0.3, L * 0.3]]) {
                            const g = b.createRadialGradient(0, 0, 0, 0, 0, 1); g.addColorStop(0, rgba('bone', 0.6 + 0.4 * pk)); g.addColorStop(0.4, rgba('cyan', 0.6 * pk + 0.2)); g.addColorStop(1, rgba('cyan', 0));
                            b.save(); b.scale(sx, sy); b.fillStyle = g; b.beginPath(); b.arc(0, 0, 1, 0, Math.PI * 2); b.fill(); b.restore();
                        }
                        b.restore();
                    }
                    if (line) {
                        const rows = splitRows(a, line, 120, 'display', upper);
                        const size = rowsFit(a, rows, W * 0.5, H * (upper ? 0.13 : 0.12), 'display', upper);
                        const tx = W * 0.07, ty = H * 0.48;
                        hud.label(a, f.entry.kind === 'chorus' ? 'NOW FLYING' : 'NOW PLAYING', tx + 4, ty - size * 1.05, { size: 11, colour: rgba('bone', 0.6), weight: 600 });
                        typeWords(a, rows[0], t, tx, ty, { size, upper, fill: rgba('bone', 1), outline: rgba('bone', 0.45) });
                        if (rows[1].length) typeWords(a, rows[1], t, tx, ty + size * 0.98, { size, upper, fill: rgba('cyan', 1), outline: rgba('cyan', 0.5) });
                        hud.label(a, `L.${String(line.index + 1).padStart(3, '0')}  //  ${hud.timecode(line.startTime)}  //  SIGNAL ${(80 + f.audio.power * 20).toFixed(1)}`, tx + 4, ty + size * (rows[1].length ? 1.98 : 1) + 18, { size: 10, colour: rgba('bone', 0.4) });
                    }
                } else {
                    // 圆框人物
                    const cx = W * 0.3, cy = H * 0.5, R = H * 0.34;
                    const rk = prog(lt, 0, 0.9, ease.inOutCubic);
                    b.strokeStyle = rgba('cyan', 0.75); b.lineWidth = 2;
                    b.beginPath(); b.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * rk); b.stroke();
                    b.strokeStyle = rgba('pink', 0.6); b.lineWidth = 1;
                    b.beginPath(); b.arc(cx, cy, R * 1.08, t * 0.2, t * 0.2 + Math.PI * 1.2 * rk); b.stroke();
                    for (let i = 0; i < 60; i += 1) {
                        const an = i / 60 * Math.PI * 2 - t * 0.05;
                        const l = i % 5 ? 5 : 12;
                        a.strokeStyle = rgba('bone', 0.3); a.lineWidth = 1;
                        a.beginPath(); a.moveTo(cx + Math.cos(an) * (R * 1.14), cy + Math.sin(an) * (R * 1.14)); a.lineTo(cx + Math.cos(an) * (R * 1.14 + l), cy + Math.sin(an) * (R * 1.14 + l)); a.stroke();
                    }
                    if (art) {
                        const h = R * 2.5, w = h * art.w / art.h;
                        a.save(); a.beginPath(); a.arc(cx, cy, R - 4, 0, Math.PI * 2); a.clip();
                        a.fillStyle = 'rgba(10,12,22,0.9)'; a.fillRect(cx - R, cy - R, R * 2, R * 2);
                        a.drawImage(art.canvas, cx - w / 2 + (1 - enter) * 30, cy - R * 0.92, w, h);
                        blink(a, art, cx - w / 2 + (1 - enter) * 30, cy - R * 0.92, w, h);
                        a.restore();
                    }
                    [[cx - R, cy - R - 30], [cx + R, cy + R + 30]].forEach(([px, py]) => hud.cross(a, px, py, 8, rgba('bone', 0.5)));
                    if (line) {
                        const tx = W * 0.58;
                        const words = wordsOf(line);
                        const third = Math.ceil(words.length / 3);
                        const rows = [words.slice(0, third), words.slice(third, third * 2), words.slice(third * 2)].filter(r => r.length);
                        const size = rowsFit(a, rows, W * 0.37, H * (upper ? 0.09 : 0.1), 'display', upper);
                        const cols = [['bone', 1], ['cyan', 1], ['pink', 1]];
                        hud.label(a, 'OPTICAL LOCK ENGAGED  //  HOLD THIS LINE', tx, H * 0.5 - size * rows.length * 0.55 - 14, { size: 10, colour: rgba('bone', 0.5) });
                        rows.forEach((r, i) => typeWords(a, r, t, tx, H * 0.5 - size * rows.length * 0.55 + size * (i + 0.95), { size, upper, fill: rgba(cols[i][0], 1), outline: rgba(cols[i][0], 0.48) }));
                        hud.label(a, `DEPARTURE ANGLE  ${(line.index * 7.3 % 90).toFixed(1)}°   //   GAZE ${(100 - f.p * 100).toFixed(0)}%`, tx, H * 0.5 + size * rows.length * 0.5 + 24, { size: 10, colour: rgba('pink', 0.7) });
                    }
                }
                plateFrame(a, f, W, H, { tag: ring ? 'OPTICAL LOCK' : 'NOW FLYING', accent: ring ? 'cyan' : 'pink' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.4 + impact });
                return { bloom: 0.42, threshold: 1.1, halation: 0.05, ca: 0.2 + impact * 0.8, vignette: 0.55 };
            }
        };
    });

    const fitStr = (c, s, maxW) => {
        if (c.measureText(s).width <= maxW) return s;
        const gs = E.graphemes(s);
        let lo = 0, hi = gs.length;
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (c.measureText(`${gs.slice(0, m).join('')}…`).width <= maxW) lo = m; else hi = m - 1; }
        return `${gs.slice(0, lo).join('')}…`;
    };

    /* ───────────── 逐词大字 kinetic ───────────── */

    /* ───────────── 逐字大字（借镜：逐字错开入场、空心预告、挤压回弹） ───────────── */

    const F24 = 1 / 24;
    // 助词、语气词、假名：小一号，让实字更突出
    const PARTICLE = /^[的了吗呢啊吧着过地得之呀哦嘛啦哟\p{Script=Hiragana}ー、，。！？!?,.\s]$/u;
    const glyphs = (a, glow, text, w, t, { x, y, big, align, colour, glowColour = 'pink', family = 'sans', weight = 900, outline = null }) => {
        const gs = E.graphemes(text);
        const sizes = gs.map(g => big * (PARTICLE.test(g) ? 0.72 : 1));
        const widths = gs.map((g, i) => { a.font = font(family, sizes[i], weight); return a.measureText(g).width; });
        const total = widths.reduce((m, v) => m + v, 0);
        let px = align === 'center' ? x - total / 2 : x;
        // 每个字错开 2.5 帧，整词错开不超过词长的一半
        const step = Math.min(2.5 * F24, Math.max(0.02, (w.end - w.start) * 0.5 / Math.max(1, gs.length)));
        gs.forEach((g, i) => {
            const t0 = w.start - 0.06 + i * step;
            const pre = prog(t, t0 - 3 * F24, t0, ease.linear);
            const k = clamp((t - t0) / 0.28);
            const cx = px + widths[i] / 2;
            px += widths[i];
            if (pre <= 0) return;
            a.save();
            a.translate(cx, y);
            a.font = font(family, sizes[i], weight);
            a.textAlign = 'center';
            if (k <= 0) {
                // 空心预告：先出描边
                a.globalAlpha = pre * 0.55;
                const wd = a.measureText(g).width, o = hollow(g, a.font, wd, sizes[i], rgba(colour, 1), Math.round(Math.hypot(a.getTransform().a, a.getTransform().b) * 4) / 4 || 1, 2);
                a.drawImage(o, -wd / 2 - o.pad, -o.base, o.w, o.h);
                a.restore();
                return;
            }
            // 挤压回弹：先拉长落下，砸扁，再回正
            const sy = 1 + 0.28 * Math.exp(-k * 7) * Math.cos(k * 15);
            const sx = 1 / Math.sqrt(sy);
            const drop = (1 - ease.outExpo(clamp(k * 3))) * -sizes[i] * 0.25;
            a.translate(0, drop);
            a.scale(sx, sy);
            a.fillStyle = rgba(colour, 1);
            a.fillText(g, 0, 0);
            if (outline) { a.lineWidth = 2; a.strokeStyle = rgba(outline, 1); a.strokeText(g, 0, 0); }
            a.restore();
            if (glow) {
                glow.save(); glow.translate(cx, y + drop); glow.scale(sx, sy);
                glow.font = font(family, sizes[i], weight); glow.textAlign = 'center';
                glow.globalAlpha = 0.35 + 0.4 * (1 - clamp(k * 2));
                glow.fillStyle = rgba(glowColour, 1);
                glow.fillText(g, 0, 0);
                glow.restore();
            }
        });
    };

    const ghostWord = (a, line, f, W, H, colour = 'bone', alpha = 0.055) => {
        const words = wordsOf(line).filter(w => w.core);
        const ki = keyWord(line);
        const w = words[Math.max(0, Math.min(words.length - 1, ki))] || words[0];
        if (!w) return;
        const text = display(w.core, isLatin(line.fullText));
        a.save();
        a.font = font('sans', H * 0.78, 900);
        a.textAlign = 'left';
        a.globalAlpha = alpha * lineIn(f, line);
        a.fillStyle = rgba(colour, 1);
        a.fillText(text, -W * 0.06 - f.lt * 14, H * 0.86);
        a.restore();
    };

    register('kinetic', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT; uniform float uWash; uniform vec3 uWashCol; uniform float uLines; uniform float uWarp; uniform float uGrey; uniform float uPink;
void main() {
    vec2 px = fragPx();
    vec3 col = vec3(0.004, 0.004, 0.008);
    // 超空间流线：从画面中心放射出去的细线段
    vec2 d = px - uRes / uScale * 0.5;
    float r = length(d);
    float an = (atan(d.y, d.x) / 6.2831 + 0.5) * 180.0;
    float id = floor(an);
    float h = hash12(vec2(id, 3.0));
    float lane = abs(fract(an) - 0.5) * r * 0.035;
    float dash = fract(r / (260.0 + 380.0 * h) - uT * (0.5 + h) - h * 7.0);
    float streak = step(0.72, h) * (1.0 - smoothstep(0.0, 0.9, lane)) * smoothstep(0.55, 1.0, dash) * smoothstep(60.0, 420.0, r);
    col += mix(vec3(0.55, 0.85, 1.0), vec3(1.0, 0.45, 0.7), step(0.5, hash12(vec2(id, 9.0)))) * streak * uWarp;
    float scan = 0.5 + 0.5 * sin(px.y * 3.14159 / 2.0);
    col += vec3(0.002, 0.0025, 0.004) * scan * uLines;
    // 大格子
    vec2 g = 60.0 - abs(mod(px + vec2(uT * 12.0, 0.0), 120.0) - 60.0);
    col += vec3(0.012, 0.015, 0.025) * pxLine(min(g.x, g.y), 1.0);
    col += uWashCol * uWash * (0.4 + 0.6 * vUv.y);
    // 灰底版
    vec2 dd = vUv - vec2(0.5, 0.6);
    vec3 gc = vec3(0.17, 0.17, 0.175) * (1.0 - dot(dd, dd) * 1.2) + fbm(px * 0.004 + uT * 0.02) * 0.03; // 这一闪是中灰，不是深灰
    if (uGrey > 0.0) { // 灰底里慢慢往上飘的失焦尘点
        vec2 q = px / 150.0 + vec2(0.0, uT * 0.12); vec2 ci = floor(q); vec2 o = vec2(hash12(ci), hash12(ci + 7.1));
        float dd2 = length(fract(q) - 0.2 - o * 0.6), sz = 0.05 + 0.1 * hash12(ci + 3.3);
        gc += vec3(0.028, 0.027, 0.032) * step(0.8, hash12(ci + 1.9)) * smoothstep(sz, sz * 0.55, dd2);
    }
    col = mix(col, gc, uGrey);
    // 粉底版
    vec3 pc = mix(vec3(0.7, 0.1, 0.22), vec3(0.5, 0.04, 0.13), clamp(vUv.y * 0.6 + dot(dd, dd) * 1.4, 0.0, 1.0)) + fbm(px * 0.003 + uT * 0.02) * 0.03;
    col = mix(col, pc, uPink);
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uWash: { value: 0 }, uWashCol: { value: new eng.T.Vector3() }, uLines: { value: 1 }, uWarp: { value: 0 }, uGrey: { value: 0 }, uPink: { value: 0 } });
        return {
            render(f, out) {
                const { W, H, t } = f;
                const impact = f.audio.impact;
                // 大字只跟着真正开唱的句子走：下一句还没开口时，上一句的最后一个词留着
                let line = null;
                for (const l of f.shot) if (t >= l.startTime - 0.05) line = l;
                if (!line) line = f.line;
                const words = line ? wordsOf(line).filter(w => w.core) : [];
                let cur = -1;
                words.forEach((w, i) => { if (t >= w.start - 0.06) cur = i; });
                const curW = words[cur];
                const slam = curW ? prog(t, curW.start - 0.06, curW.start + 0.16, ease.outExpo) : 1;
                const wash = curW ? (1 - prog(t, curW.start, curW.start + 0.35)) * 0.06 : 0;
                // 一个长镜（9 秒以上、两句以上）：最后一句硬切成灰底巨字版，别十几秒一个样
                let vEff = f.entry.variant;
                const shot = f.shot || [];
                if (vEff === 0 && shot.length >= 2 && f.entry.end - f.entry.start > 9 && line === shot[shot.length - 1]) vEff = 2;
                const grey = vEff === 2 ? 1 : 0;
                // 灰底只是句头一闪
                const g0 = line ? line.startTime : f.entry.start, greyK = grey ? 1 - prog(t, g0 + 0.7, g0 + 1.3, ease.inOutSine) : 0;
                // 整镜一开始就是灰底版（不是长镜末句临时换的）：灰一闪之后翻成粉底，上排深莓色、下排白字
                const pink = grey && f.entry.variant === 2, pinkK = pink ? prog(t, f.entry.start + 0.3, f.entry.start + 0.6, ease.outCubic) : 0;
                bg.set({ uT: t, uWash: wash + impact * 0.05, uWashCol: linear('#ff5a9b'), uLines: 1 - grey, uWarp: (0.55 + impact * 0.8) * (1 - grey) * (vEff === 1 ? 0.15 : 1), uGrey: greyK, uPink: pinkK }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const poster = vEff === 1;
                // 底层巨字：这句的重词，出血到画外，透明度很低，慢慢漂
                                // 左对齐那版：右下侧脸半身 + 一根根往上升的青色光丝，左边两排大字
                if (poster) {
                    const R = rng(31 + f.entry.index);
                    for (let i = 0; i < 46; i += 1) {
                        const x = W * (0.04 + 0.92 * R()), sp = 0.05 + 0.09 * R(), ph = R();
                        const u = (ph + t * sp) % 1, y = H * (1.05 - u * 1.2), len = H * (0.03 + 0.08 * R());
                        const al = Math.min(1, Math.sin(u * Math.PI) * (0.55 + 0.6 * R()));
                        b.strokeStyle = rgba('cyan', al * 0.9); b.lineWidth = 1.2;
                        b.beginPath(); b.moveTo(x, y); b.lineTo(x, y + len); b.stroke();
                        b.fillStyle = rgba(R() < 0.25 ? 'pink' : 'cyan', al); b.beginPath(); b.arc(x, y, 1.6, 0, Math.PI * 2); b.fill();
                    }
                    const bf = figure(ctx, eng, 'bustSide', 'bust', BUST).art;
                    if (bf) {
                        const sc = Math.min(H * 0.78 / bf.h, W * 0.5 / bf.w), h = bf.h * sc, w = bf.w * sc; // 等比缩放，不单独压宽
                        const rise = prog(f.lt, 0, 1.4, ease.outCubic);
                        drawCel(a, b, bf, W * 0.97 - w, H - h + (1 - rise) * 30, w, h, { glow: 0.75, alpha: rise });
                        // 一道青色彗星从人物头顶划过
                        const ck = (f.lt * 0.35) % 1;
                        const cx = W * (0.6 + 0.36 * ck), cy = H * (0.36 - 0.24 * Math.sin(ck * Math.PI * 0.9));
                        const tg = b.createRadialGradient(cx, cy, 0, cx, cy, 14); tg.addColorStop(0, 'rgba(255,255,255,1)'); tg.addColorStop(0.4, rgba('cyan', 0.8)); tg.addColorStop(1, rgba('cyan', 0));
                        b.fillStyle = tg; b.beginPath(); b.arc(cx, cy, 14, 0, Math.PI * 2); b.fill();
                        b.strokeStyle = rgba('cyan', 0.55); b.lineWidth = 1.5; b.beginPath();
                        for (let k = 0; k <= 20; k += 1) { const q = Math.max(0, ck - k * 0.012); const qx = W * (0.6 + 0.36 * q), qy = H * (0.36 - 0.24 * Math.sin(q * Math.PI * 0.9)); if (k) b.lineTo(qx, qy); else b.moveTo(qx, qy); }
                        b.stroke();
                    }
                }
                if (line && words.length) {
                    const key = keyWord(line);
                    const upper = isLatin(line.fullText);
                    // 现在这个词：大
                    if (grey) {
                        // 灰底版：整句拆两排撑满画面，唱到的字实心白，没唱到的只剩一圈细描边
                        const rows = splitRows(a, line, 200, 'display', upper);
                        const rs = [rows[0], rows[1]].filter(r => r.length);
                        const size = rowsFit(a, rs, W * 0.84, H * 0.23, 'display', upper);
                        const gapK = upper ? 1.12 : 1.08;
                        const y0 = H * 0.44 - (rs.length - 1) * size * gapK * 0.5 + size * 0.36;
                        // 唱完以后还要撑几秒：两排字慢慢往前推，不定格
                        const push = 1 + 0.07 * prog(t, line.endTime, f.entry.end, ease.inOutSine);
                        a.save(); a.translate(W / 2, H * 0.44); a.scale(push, push); a.translate(-W / 2, -H * 0.44);
                        rs.forEach((r, i) => typeWords(a, r, t, W / 2, y0 + i * size * gapK, pink && pinkK > 0.5 ? { size, align: 'center', fill: i ? 'rgba(255,250,252,1)' : 'rgba(78,22,40,1)', outline: i ? 'rgba(255,250,252,0.5)' : 'rgba(78,22,40,0.32)', upper } : { size, align: 'center', fill: rgba(i ? 'pink' : 'bone', 1), outline: i ? 'rgba(255,90,155,0.3)' : 'rgba(240,238,244,0.5)', upper }));
                        a.restore();
                        // 一颗粉色小光点在左上慢慢游
                        const px = W * (0.28 + 0.04 * Math.sin(t * 0.4)), py = H * (0.2 + 0.03 * Math.cos(t * 0.5));
                        const g = b.createRadialGradient(px, py, 0, px, py, 18); g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.3, rgba('pink', 0.9)); g.addColorStop(1, rgba('pink', 0));
                        b.fillStyle = g; b.beginPath(); b.arc(px, py, 18, 0, Math.PI * 2); b.fill();
                    } else if (poster) {
                        const rows = splitRows(a, line, 200, 'display', upper);
                        const rs = [rows[0], rows[1]].filter(r => r.length);
                        const size = rowsFit(a, rs, W * 0.56, H * 0.14, 'display', upper);
                        const x = W * 0.05, y0 = H * 0.4;
                        const nxt = f.next && f.next.text ? display(f.next.text, true).slice(0, 40) : '';
                        hud.label(a, nxt ? 'NOW FLYING  ·  NEXT  ' + nxt : 'NOW FLYING', x + 3, y0 - size * 0.95, { size: 11, colour: rgba('bone', 0.6) });
                        rs.forEach((r, i) => typeWords(a, r, t, x, y0 + i * size * 1.02, { size, fill: rgba(i ? 'cyan' : 'bone', 1), outline: i ? 'rgba(65,226,255,0.35)' : 'rgba(235,232,240,0.3)', upper }));
                    } else {
                        // 星芒镜：中间一颗大星芒，左下一行等宽小字领起、下面两排粗大字（唱到实心白，没唱到只剩描边）
                        // （左上两排白/粉那种留给星光云海 starroad，免得两镜连着一个样）
                        const all = wordsOf(line);
                        let k0 = upper ? Math.max(0, all.length - 3) : cjkTail(all);
                        if (upper && all.length <= 4) k0 = 0;
                        const pre = all.slice(0, k0).map(w => w.text).join(upper ? ' ' : '').trim();
                        const big = all.slice(k0);
                        a.font = font('display', 100, 900);
                        const ws = big.map(w => a.measureText(display(w.text, upper)).width);
                        const tot = ws.reduce((m, v) => m + v, 0);
                        let acc = 0, cut = big.length;
                        for (let i = 1; i < big.length; i += 1) { acc += ws[i - 1]; if (acc >= tot * 0.45) { cut = i; break; } }
                        const rs = [big.slice(0, cut), big.slice(cut)].filter(r => r.length);
                        const size = rowsFit(a, rs, W * 0.62, H * 0.12, 'display', upper);
                        const x = W * 0.06, y0 = H * 0.84 - (rs.length - 1) * size * 1.04;
                        if (pre) hud.label(a, display(pre, true).slice(0, 48), x + 3, y0 - size * 0.98, { size: 13, colour: rgba('bone', 0.75) });
                        rs.forEach((r, i) => typeWords(a, r, t, x, y0 + i * size * 1.04, { size, fill: rgba('bone', 1), outline: 'rgba(235,232,240,0.34)', upper }));
                        // 画面中间一颗粉白大星芒，跟着重拍亮一下
                        const fx = W * 0.5, fy = H * 0.4, fr = H * (0.2 + 0.1 * impact + 0.02 * Math.sin(t * 2));
                        const fg = b.createRadialGradient(fx, fy, 0, fx, fy, fr);
                        fg.addColorStop(0, 'rgba(255,255,255,0.95)'); fg.addColorStop(0.18, rgba('pink', 0.55)); fg.addColorStop(1, rgba('pink', 0));
                        b.fillStyle = fg; b.fillRect(fx - fr, fy - fr, fr * 2, fr * 2);
                        b.save(); b.translate(fx, fy); b.rotate(0.12); b.fillStyle = 'rgba(255,236,246,0.8)';
                        for (let q = 0; q < 4; q += 1) { b.rotate(Math.PI / 2); b.beginPath(); b.moveTo(0, -3); b.lineTo(fr * 1.3, 0); b.lineTo(0, 3); b.fill(); }
                        b.restore();
                    }
                    // 底下整句字幕 + 进度（左对齐版两排已是整句，不再重复）
                    const sub = '';
                    a.save();
                    a.font = font('mono', 18, 500);
                    a.textAlign = 'center';
                    a.fillStyle = rgba('bone', 0.55);
                    a.fillText(fitStr(a, sub, W * 0.7), W / 2, H * 0.8);
                    const tr = translationOf(line);
                    if (tr && poster) { a.textAlign = 'left'; a.font = font('sans', 16, 500); a.fillStyle = rgba('bone', 0.5); a.fillText(fitStr(a, tr, W * 0.5), W * 0.055, H * 0.72); }
                    else if (tr) { a.textAlign = grey ? 'center' : 'left'; a.font = font('sans', 16, 500); a.fillStyle = rgba('bone', 0.45); a.fillText(fitStr(a, tr, W * 0.6), grey ? W / 2 : W * 0.065, grey ? H * 0.8 + 28 : H * 0.92); }
                    a.restore();
                    const lp = clamp((t - line.startTime) / Math.max(0.3, line.endTime - line.startTime));
                    if (!poster && grey) {
                        hud.rule(a, W * 0.3, H * 0.8 - 30, W * 0.7, rgba('bone', 0.3)); // 底轨要看得见，不然粉色进度像一截孤零零的线
                        a.fillStyle = rgba('bone', 0.45); for (const x of [W * 0.3, W * 0.5, W * 0.7]) a.fillRect(x - 0.5, H * 0.8 - 35, 1, 10);
                        hud.rule(a, W * 0.3, H * 0.8 - 30, W * 0.3 + W * 0.4 * lp, rgba('pink', 0.9), 2);
                    }
                }
                hud.cropMarks(a, W, H, { colour: rgba('bone', 0.3) });
                hud.label(a, hud.timecode(t), W - 60, 74, { size: 13, align: 'right', colour: rgba('bone', 0.45) });
                hud.label(a, `${String(f.entry.kind).toUpperCase()} / ${String(f.entry.index).padStart(2, '0')}`, 60, 74, { size: 13, colour: rgba('pink', 0.8) });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 2.0 });
                return { bloom: 0.6, ca: 0.15 + (1 - slam) * 1.2 + impact * 0.6, vignette: 0.45, shake: (1 - slam) * 4 };
            }
        };
    });

    // 按歌词挑 Nova 的表情
    const EXPRESSIONS = ['happy', 'calm', 'thinking', 'shy', 'curious', 'excited', 'affectionate', 'surprised'];
    const expressionOf = (line) => {
        const s = String(line?.fullText || '');
        if (/[?？]|为什么|怎么|是否|吗|why|how|what/i.test(s)) return 'curious';
        if (/泪|哭|痛|伤|离开|再见|告别|孤单|寂寞|cry|tear|goodbye|alone|lonely/i.test(s)) return 'sad';
        if (/爱|喜欢|想你|拥抱|love|heart|hold/i.test(s)) return 'affectionate';
        if (/[!！]|飞|跑|冲|燃|fly|run|fire/i.test(s)) return 'excited';
        if (/梦|星|夜|月|dream|star|night|moon/i.test(s)) return 'calm';
        return EXPRESSIONS[(line?.index ?? 0) % 4];
    };

    const roundRect = (c, x, y, w, h, r) => {
        c.beginPath();
        c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
        c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
    };

    global.MusicStageMvPlates = Object.freeze({
        register, registry, get: id => registry.get(id),
        util: Object.freeze({ cel, figure, drawCel, blink, neonFigure, cjkTail, typeWords, splitRows, rowsFit, plateFrame, starRain, drawLine, keyWord, lineIn, translationOf, display, sung, fitStr, roundRect, neon, solid, nightBg, BUST, FULL, NEON_STOPS, rng, hash, glyphs, hollow, ghostWord, expressionOf, EXPRESSIONS })
    });
})(window);
