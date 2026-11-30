/*
 * 映画（mv）舞台的分镜库（九）：雾窗（fogwindow）。约定同 mv-plates.js。
 *
 * 夜里坐在车窗边：窗外的街灯和车灯糊成一团团光斑往后退，玻璃上一层水汽，
 * 歌词像是用手指在雾上一笔笔写出来的（写到哪里，哪里就透出清楚的夜景），
 * 水珠顺着玻璃往下滑、拖出一道清亮的痕；玻璃上淡淡映着 Nova 的侧脸。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    if (!E || !P) return;
    const { clamp, ease, prog, rgba, font, hud, wordsOf, isLatin, hash } = E;
    const { translationOf, display, fitStr, lineIn } = P.util;

    const COLOURS = [[255, 184, 92], [255, 120, 160], [120, 220, 255], [255, 236, 200], [255, 150, 80]];
    // 光斑贴图：清楚的（有一圈亮边，像镜头里的散景）和糊的（更大更淡）
    const sprite = (rgb, soft) => {
        const S = 128, c = document.createElement('canvas');
        c.width = S; c.height = S;
        const g = c.getContext('2d'), r = S / 2;
        const gr = g.createRadialGradient(r, r, 0, r, r, r);
        const [R, G, B] = rgb;
        if (soft) {
            gr.addColorStop(0, `rgba(${R},${G},${B},0.55)`); gr.addColorStop(0.5, `rgba(${R},${G},${B},0.22)`); gr.addColorStop(1, `rgba(${R},${G},${B},0)`);
        } else {
            gr.addColorStop(0, `rgba(${R},${G},${B},0.5)`); gr.addColorStop(0.78, `rgba(${R},${G},${B},0.62)`); gr.addColorStop(0.9, `rgba(${R},${G},${B},0.9)`); gr.addColorStop(1, `rgba(${R},${G},${B},0)`);
        }
        g.fillStyle = gr; g.fillRect(0, 0, S, S);
        return c;
    };

    P.register('fogwindow', (ctx) => {
        const { eng } = ctx;
        const sharp = COLOURS.map(c => sprite(c, false)), soft = COLOURS.map(c => sprite(c, true));
        const mk = () => { const c = document.createElement('canvas'); return { c, g: c.getContext('2d') }; };
        const sceneA = mk(), sceneB = mk(), mask = mk(), tmp = mk();
        // 水汽的颗粒：一张静态噪点图，画一次
        const fogTex = (() => {
            const c = document.createElement('canvas'); c.width = 512; c.height = 512;
            const g = c.getContext('2d'); const R = P.util.rng(91);
            for (let i = 0; i < 2600; i += 1) { g.fillStyle = `rgba(235,240,250,${0.025 + R() * 0.05})`; const s = 1 + R() * 3; g.beginPath(); g.arc(R() * 512, R() * 512, s, 0, Math.PI * 2); g.fill(); }
            return c;
        })();
        const fit = (o, w, h) => { if (o.c.width !== w || o.c.height !== h) { o.c.width = w; o.c.height = h; } o.g.setTransform(1, 0, 0, 1, 0, 0); o.g.globalCompositeOperation = 'source-over'; o.g.globalAlpha = 1; o.g.clearRect(0, 0, w, h); };

        // 一句拆成一个个字的位置（一行放不下就拆两行）
        let layout = null, layoutKey = '';
        const layoutOf = (line, W, H) => {
            const key = `${line.index}|${W}|${H}`;
            if (layout && layoutKey === key) return layout;
            layoutKey = key;
            const upper = isLatin(line.fullText);
            const cells = [];
            wordsOf(line).forEach((w) => {
                const gs = E.graphemes(display(w.text, upper));
                const n = Math.max(1, gs.filter(g => g.trim()).length);
                let k = 0;
                gs.forEach((g) => { cells.push({ g, on: w.start + (w.end - w.start) * (k / n), sp: !g.trim() }); if (g.trim()) k += 1; });
            });
            const m = tmp.g;
            const total = cells.length;
            const rows = total > (upper ? 22 : 9) ? 2 : 1;
            const per = Math.ceil(total / rows);
            const rowsCells = [cells.slice(0, per), cells.slice(per)].filter(r => r.length);
            let size = upper ? 110 : 130;
            m.font = font(upper ? 'serif' : 'kai', size, 700, upper ? 'italic' : '');
            const widest = Math.max(...rowsCells.map(r => r.reduce((s, c) => s + m.measureText(c.g).width, 0)));
            size = Math.min(size, size * W * 0.74 / Math.max(1, widest));
            m.font = font(upper ? 'serif' : 'kai', size, 700, upper ? 'italic' : '');
            const out = [];
            rowsCells.forEach((r, ri) => {
                const rw = r.reduce((s, c) => s + m.measureText(c.g).width, 0);
                let x = W / 2 - rw / 2 + (ri ? size * 0.4 : -size * 0.2);
                const y = H * (rows === 1 ? 0.47 : 0.38) + ri * size * 1.15;
                r.forEach((c) => { const w = m.measureText(c.g).width; out.push({ ...c, x, y, w, tilt: (hash(out.length * 3.3 + line.index) - 0.5) * 0.12 }); x += w; });
            });
            layout = { cells: out, size, upper };
            return layout;
        };

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const sc = 0.5, w2 = Math.max(2, Math.round(W * sc)), h2 = Math.max(2, Math.round(H * sc));
                // 1. 窗外：暗蓝夜色 + 往后退的光斑（清楚的一份、糊的一份）
                fit(sceneA, w2, h2); fit(sceneB, w2, h2);
                [sceneA.g, sceneB.g].forEach((g) => {
                    const bg = g.createLinearGradient(0, 0, 0, h2);
                    bg.addColorStop(0, '#04050c'); bg.addColorStop(0.6, '#0b0d1c'); bg.addColorStop(1, '#1a1020');
                    g.fillStyle = bg; g.fillRect(0, 0, w2, h2);
                    g.globalCompositeOperation = 'lighter';
                });
                const speed = 0.06 + 0.04 * (f.audio?.power || 0);
                for (let i = 0; i < 46; i += 1) {
                    const z = 0.3 + hash(i * 2.1) * 0.7, ci = Math.floor(hash(i * 5.7) * COLOURS.length);
                    const r = (14 + 46 * z) * sc * (H / 1080) * 2;
                    const x = (((hash(i * 1.7) - t * speed * (0.4 + z)) % 1) + 1) % 1 * (w2 + r * 2) - r;
                    const y = h2 * (0.35 + hash(i * 3.9) * 0.5) + Math.sin(t * 0.8 + i) * 2;
                    const flick = 0.75 + 0.25 * Math.sin(t * (1 + hash(i)) * 3 + i);
                    sceneA.g.globalAlpha = flick; sceneA.g.drawImage(sharp[ci], x - r, y - r, r * 2, r * 2);
                    sceneB.g.globalAlpha = flick; sceneB.g.drawImage(soft[ci], x - r * 1.8, y - r * 1.8, r * 3.6, r * 3.6);
                }
                // 2. 隔着水汽看到的（糊的）铺满
                a.drawImage(sceneB.c, 0, 0, W, H);
                // 3. 水汽：一层灰蓝 + 颗粒
                const fogIn = prog(lt, 0, 1.0, ease.outCubic);
                a.fillStyle = `rgba(150,165,190,${0.2 + 0.1 * fogIn})`; a.fillRect(0, 0, W, H);
                a.globalAlpha = 0.9; a.drawImage(fogTex, 0, 0, W, W); a.globalAlpha = 1;
                // 4. 擦出来的地方：手指写的字 + 水珠滑过的痕（遮罩），透出清楚的夜景
                fit(mask, w2, h2); fit(tmp, w2, h2);
                const m = mask.g;
                m.setTransform(sc, 0, 0, sc, 0, 0);
                m.lineCap = 'round'; m.lineJoin = 'round';
                m.strokeStyle = '#fff'; m.fillStyle = '#fff';
                const line = f.line;
                let lay = null;
                if (line) {
                    lay = layoutOf(line, W, H);
                    m.font = font(lay.upper ? 'serif' : 'kai', lay.size, 700, lay.upper ? 'italic' : '');
                    m.lineWidth = lay.size * 0.035;
                    m.textBaseline = 'alphabetic';
                    lay.cells.forEach((c) => {
                        if (c.sp) return;
                        const k = clamp((t - c.on + 0.05) / 0.22);
                        if (k <= 0) return;
                        // 一笔笔写出来：从上往下露出
                        m.save(); m.translate(c.x + c.w / 2, c.y); m.rotate(c.tilt);
                        m.beginPath(); m.rect(-c.w, -lay.size, c.w * 2, lay.size * 1.25 * k); m.clip();
                        m.strokeText(c.g, -c.w / 2, 0); m.fillText(c.g, -c.w / 2, 0);
                        m.restore();
                    });
                }
                // 水珠：每颗按时间往下滑，拖一道擦亮的痕
                const drops = [];
                for (let i = 0; i < 9; i += 1) {
                    const period = 5 + hash(i * 7.1) * 6, ph = ((t + hash(i * 1.3) * period) % period) / period;
                    const x = W * (0.06 + hash(i * 4.3) * 0.88), y0 = H * (0.05 + hash(i * 2.2) * 0.3);
                    const y = y0 + ph * ph * H * 0.9, r = 5 + hash(i) * 5;
                    m.globalAlpha = 0.55; m.lineWidth = r * 0.55; m.beginPath(); m.moveTo(x, y0); m.lineTo(x + Math.sin(i) * 6, y); m.stroke(); m.globalAlpha = 1;
                    drops.push([x + Math.sin(i) * 6, y, r]);
                }
                const tg = tmp.g;
                tg.drawImage(sceneA.c, 0, 0);
                tg.globalCompositeOperation = 'destination-in';
                tg.drawImage(mask.c, 0, 0);
                a.drawImage(tmp.c, 0, 0, W, H);
                // 字边上一圈凝出来的细水，让字看得出是「写在玻璃上」
                if (lay) {
                    a.save();
                    a.font = font(lay.upper ? 'serif' : 'kai', lay.size, 700, lay.upper ? 'italic' : '');
                    a.lineWidth = lay.size * 0.11; a.lineJoin = 'round';
                    a.strokeStyle = `rgba(230,238,255,${0.1 * lineIn(f, line)})`;
                    lay.cells.forEach((c) => { if (c.sp || t < c.on) return; a.save(); a.translate(c.x + c.w / 2, c.y); a.rotate(c.tilt); a.strokeText(c.g, -c.w / 2, 0); a.restore(); });
                    a.restore();
                }
                // 水珠本身：暗芯 + 亮边（亮边走 lb，会发一点光）
                drops.forEach(([x, y, r]) => {
                    a.fillStyle = 'rgba(10,14,24,0.3)'; a.beginPath(); a.arc(x, y, r * 0.8, 0, Math.PI * 2); a.fill();
                    b.fillStyle = 'rgba(220,235,255,0.5)'; b.beginPath(); b.arc(x - r * 0.3, y - r * 0.35, r * 0.35, 0, Math.PI * 2); b.fill();
                });
                // 5. 玻璃上映着的 Nova：镜像、很淡
                const fig = P.util.figure(ctx, eng, ctx.art?.bustSide?.ready ? 'bustSide' : 'bustFront', 'bust', P.util.BUST);
                if (fig.art?.canvas) {
                    const art = fig.art, h = H * 0.95, w = h * art.w / art.h;
                    a.save(); a.globalAlpha = 0.13 * prog(lt, 0.4, 2.0); a.globalCompositeOperation = 'screen';
                    a.translate(W * 0.86 + w / 2, H - h + H * 0.08); a.scale(-1, 1);
                    a.drawImage(art.canvas, 0, 0, w, h);
                    a.restore();
                }
                // 窗框：左右两根暗柱 + 底下一条窗沿
                a.fillStyle = 'rgba(4,4,8,0.92)'; a.fillRect(0, 0, W * 0.025, H); a.fillRect(W * 0.975, 0, W * 0.025, H);
                a.fillRect(0, H * 0.93, W, H * 0.07);
                a.fillStyle = 'rgba(255,255,255,0.05)'; a.fillRect(0, H * 0.93, W, 2);
                hud.label(a, `NIGHT LINE  //  WINDOW SEAT  //  ${hud.timecode(t).slice(0, 5)}`, W * 0.05, H * 0.965, { size: 11, colour: rgba('bone', 0.4) });
                if (line) {
                    const tr = translationOf(line);
                    if (tr) { a.font = font('sans', 18, 500); a.fillStyle = rgba('bone', 0.62 * lineIn(f, line)); a.textAlign = 'center'; a.fillText(fitStr(a, tr, W * 0.7), W / 2, H * 0.84); a.textAlign = 'left'; }
                }
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.4 });
                return { bloom: 0.7, halation: 0.18, vignette: 0.6, grain: 0.45, ca: 0.2 };
            }
        };
    });
})(window);
