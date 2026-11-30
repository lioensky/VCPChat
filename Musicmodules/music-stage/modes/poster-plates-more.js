/*
 * 海报（poster）舞台的分镜库（二）：同样只用米、黑、红三色。
 *
 *   poster-cover     这首歌的封面印成红黑双色网点（两版网角错开一点，像套印没对准），巨字压上去
 *   poster-vertical  竖排：歌词从右往左一列列竖着印，唱到的字变黑，红竖带 + 圆里的 Nova
 *   poster-ticket    演出票：斜放在黑底上的一张票，曲名当演出名、这一句当标题，重拍盖红章
 *   poster-wall      片尾前的海报墙：整首每一句都做成一张小海报贴满一面墙，镜头慢慢横移
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    const K = global.MusicStagePosterKit;
    if (!E || !P || !K) return;
    const { clamp, ease, prog, font, hud, wordsOf, fit, isLatin } = E;
    const { translationOf, display, fitStr, lineIn, rng } = P.util;
    const { RED, INK, CREAM, INK_A, CREAM_A, POST, paper, keyOf, lyricBar, frame, nova, disc, plate } = K;

    /* ───────────── 网点 ───────────── */

    // 图 → 一版网点（只有圆点）。angle 是网角，cell 是网格大小
    const halftone = (img, S, colour, angle, cell, curve = d => d, shift = [0, 0]) => {
        const src = document.createElement('canvas');
        const n = Math.ceil(S / cell) + 4;
        src.width = n; src.height = n;
        const sg = src.getContext('2d', { willReadFrequently: true });
        const k = Math.max(n / img.width, n / img.height);
        sg.drawImage(img, (n - img.width * k) / 2, (n - img.height * k) / 2, img.width * k, img.height * k);
        const px = sg.getImageData(0, 0, n, n).data;
        const lum = (x, y) => {
            const xi = Math.max(0, Math.min(n - 1, Math.round(x))), yi = Math.max(0, Math.min(n - 1, Math.round(y)));
            const i = (yi * n + xi) * 4;
            const a = px[i + 3] / 255;
            return 1 - a + a * (0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]) / 255;
        };
        const c = document.createElement('canvas');
        c.width = S; c.height = S;
        const g = c.getContext('2d');
        g.fillStyle = colour;
        const ca = Math.cos(angle), sa = Math.sin(angle), half = S / 2, R = S * 0.75;
        for (let v = -R; v <= R; v += cell) {
            for (let u = -R; u <= R; u += cell) {
                const x = half + u * ca - v * sa + shift[0], y = half + u * sa + v * ca + shift[1];
                if (x < -cell || y < -cell || x > S + cell || y > S + cell) continue;
                const d = clamp(curve(1 - lum(x / cell, y / cell)));
                if (d < 0.04) continue;
                g.beginPath(); g.arc(x, y, cell * 0.62 * Math.sqrt(d), 0, Math.PI * 2); g.fill();
            }
        }
        return c;
    };

    P.register('poster-cover', (ctx) => {
        const { eng } = ctx;
        let key = '', plates = null;
        const bake = (img) => {
            const S = 960;
            // 黑版：45° 网角；红版：15° 网角、偏一点（套印没对准）、只印偏红偏暗的地方
            // 黑版只印暗部，红版印中间调（两版分工，红色才露得出来）
            const ink = halftone(img, S, INK, Math.PI / 4, 13, d => Math.pow(clamp((d - 0.42) / 0.58), 1.1) * 1.1);
            const red = halftone(img, S, RED, Math.PI / 12, 15, d => clamp(1.15 - Math.abs(d - 0.42) * 2.6), [7, -5]);
            return { ink, red, S };
        };
        return {
            render(f, out) {
                const [la] = eng.layers;
                const a = la.clear();
                const { W, H, t, lt } = f;
                paper(a, W, H);
                const cover = ctx.cover?.(f.track.cover);
                const fallback = ctx.art?.bustFront?.ready ? ctx.art.bustFront.img : null;
                const img = cover?.img || fallback;
                const k2 = `${f.track.cover || ''}|${cover ? 1 : 0}|${fallback ? 1 : 0}`;
                if (img && k2 !== key) { key = k2; plates = bake(img); }
                const v = f.entry.variant % 2;
                const snap = prog(lt, 0, 0.35, ease.outExpo);
                const S = H * 0.78, x = v ? W * 0.06 : W * 0.94 - S, y = H * 0.11;
                // 两版先后「印」上去：红版先到，黑版从侧面推进来对位
                if (plates) {
                    a.save();
                    a.globalAlpha = prog(lt, 0, 0.25);
                    a.drawImage(plates.red, x + (1 - snap) * 30, y, S, S);
                    a.globalCompositeOperation = 'multiply';
                    const slide = (1 - prog(lt, 0.15, 0.6, ease.outExpo)) * (v ? -1 : 1) * 80;
                    a.drawImage(plates.ink, x + slide + Math.sin(t * 0.7) * 1.5, y, S, S);
                    a.restore();
                } else {
                    disc(a, x + S / 2, y + S / 2, S * 0.42 * snap);
                }
                // 边框 + 角标
                a.strokeStyle = INK; a.lineWidth = 3; a.strokeRect(x, y, S, S);
                hud.label(a, `${f.track.album ? String(f.track.album).toUpperCase().slice(0, 24) : 'SINGLE'}  //  2-COLOUR PRINT`, x, y + S + 26, { size: 12, weight: 700, colour: INK_A(0.75) });
                // 巨字：一半压在封面上，出血
                const word = keyOf(f, f.line);
                const size = Math.min(H * 0.46, fit(a, word, 'sans', 900, W * 0.7, H * 0.46, 80));
                a.font = font('sans', size, 900);
                a.textAlign = v ? 'right' : 'left';
                a.fillStyle = INK;
                const tx = v ? W * 0.97 : W * 0.03;
                a.save(); a.globalCompositeOperation = 'multiply';
                a.fillText(word, tx + (1 - snap) * (v ? 120 : -120), H * 0.56);
                a.restore();
                a.textAlign = 'left';
                // 红色横条 + 歌词
                a.fillStyle = RED;
                a.fillRect(v ? W * 0.5 : 0, H * 0.64, W * 0.5 * prog(lt, 0.2, 0.7, ease.outExpo), H * 0.035);
                lyricBar(a, f, f.line, v ? W * 0.52 : W * 0.05, H * 0.8, W * 0.42);
                frame(a, f, W, H, `PRINT / ${String(f.entry.index).padStart(2, '0')}`);
                eng.comp(la.upload(), out);
                return { ...POST, shake: f.audio.impact * 0.4 };
            },
            dispose() { plates = null; }
        };
    });

    /* ───────────── 竖排 poster-vertical ───────────── */

    plate('poster-vertical', (a, f, ctx) => {
        const { W, H, t, lt } = f;
        paper(a, W, H);
        const line = f.line;
        // 红竖带从上往下落
        const band = prog(lt, 0, 0.45, ease.outExpo);
        a.fillStyle = RED;
        a.fillRect(W * 0.66, 0, W * 0.07, H * band);
        // 左下红圆里 Nova 剪影
        const sil = nova(ctx);
        const r = H * 0.24 * prog(lt, 0.1, 0.5, ease.outBack);
        disc(a, W * 0.2, H * 0.66, r);
        if (sil && r > 1) {
            a.save(); a.beginPath(); a.arc(W * 0.2, H * 0.66, r, 0, Math.PI * 2); a.clip();
            const h = r * 2.4, w = h * sil.w / sil.h;
            a.drawImage(sil.canvas, W * 0.2 - w / 2, H * 0.66 - r * 0.8, w, h);
            a.restore();
        }
        if (line) {
            // 歌词竖排：从右往左一列列，每列最多 7 字；唱到的字黑、没唱的灰；重词红
            const words = wordsOf(line);
            const upper = isLatin(line.fullText);
            const cells = [];
            words.forEach((w) => {
                const gs = E.graphemes(display(w.text, upper)).filter(g => g.trim());
                gs.forEach((g, k) => cells.push({ g, on: w.start + (w.end - w.start) * (k / Math.max(1, gs.length)), core: Boolean(w.core) }));
            });
            const latin = upper;
            const per = latin ? 14 : 7;
            const cols = Math.ceil(cells.length / per);
            const size = Math.min(H * 0.82 / per, W * 0.5 / Math.max(1, cols) * (latin ? 1.4 : 0.9));
            const x0 = W * 0.6;
            a.textAlign = 'center';
            a.font = font('sans', size, 900);
            const k = lineIn(f, line);
            cells.forEach((c, i) => {
                const col = Math.floor(i / per), row = i % per;
                const x = x0 - col * size * (latin ? 0.75 : 1.12), y = H * 0.1 + (row + 0.9) * size * (latin ? 0.78 : 1.0);
                const sung = clamp((t - c.on) / 0.12);
                const drop = (1 - prog(t, line.startTime - 0.3 + i * 0.015, line.startTime + i * 0.015, ease.outCubic)) * 20;
                a.globalAlpha = k;
                a.fillStyle = sung > 0 ? INK : INK_A(0.2);
                if (latin) { a.save(); a.translate(x, y - drop); a.rotate(Math.PI / 2); a.fillText(c.g, 0, size * 0.32); a.restore(); } else a.fillText(c.g, x, y - drop);
            });
            a.globalAlpha = 1;
            a.textAlign = 'left';
            // 竖带里白色小字：曲名竖着走
            a.save(); a.translate(W * 0.695, H * 0.06); a.rotate(Math.PI / 2);
            a.font = font('narrow', 22, 700); a.fillStyle = CREAM;
            a.fillText(fitStr(a, String(f.track.title || 'NOVA').toUpperCase(), H * 0.8), 0, 8);
            a.restore();
            const tr = translationOf(line);
            if (tr) { a.font = font('sans', 18, 600); a.fillStyle = INK_A(0.7); a.fillText(fitStr(a, tr, W * 0.36), W * 0.76, H * 0.86); }
        }
        frame(a, f, W, H, `VERTICAL / ${String(f.entry.index).padStart(2, '0')}`);
        return {};
    });

    /* ───────────── 演出票 poster-ticket ───────────── */

    plate('poster-ticket', (a, f) => {
        const { W, H, t, lt } = f;
        paper(a, W, H, INK);
        const line = f.line;
        const v = f.entry.variant % 2;
        const tw = W * 0.74, th = H * 0.5;
        const drop = prog(lt, 0, 0.5, ease.outBack);
        a.save();
        a.translate(W * 0.5, H * (0.48 - (1 - drop) * 0.6));
        a.rotate((v ? 0.06 : -0.05) + Math.sin(t * 0.5) * 0.004);
        a.translate(-tw / 2, -th / 2);
        // 票面 + 右边撕口（打孔虚线），最后半秒票根撕下来
        const stub = tw * 0.24, tear = prog(lt, (f.entry.end - f.entry.start) - 0.8, (f.entry.end - f.entry.start) - 0.1, ease.inCubic);
        a.fillStyle = CREAM; a.fillRect(0, 0, tw - stub, th);
        a.save(); a.translate(tear * 60, tear * 40); a.rotate(tear * 0.25);
        a.fillStyle = CREAM; a.fillRect(tw - stub, 0, stub, th);
        a.fillStyle = RED; a.fillRect(tw - stub, 0, stub, th * 0.22);
        hud.label(a, 'ADMIT ONE', tw - stub + 18, th * 0.14, { size: 18, weight: 800, colour: CREAM, family: 'narrow' });
        a.font = font('narrow', th * 0.22, 700); a.fillStyle = INK;
        a.fillText(String((f.line?.index ?? f.entry.index) + 1).padStart(3, '0'), tw - stub + 18, th * 0.52);
        hud.label(a, 'SEAT', tw - stub + 18, th * 0.6, { size: 12, colour: INK_A(0.6) });
        hud.barcode(a, tw - stub + 18, th * 0.72, stub - 36, th * 0.16, f.entry.index * 13 + 5, INK);
        a.restore();
        a.fillStyle = INK;
        for (let y = 8; y < th; y += 16) { a.beginPath(); a.arc(tw - stub, y, 3.5, 0, Math.PI * 2); a.fill(); }
        // 票面：左上演出名（曲名），中间这一句当标题，下面日期地点
        const pad = 36;
        hud.label(a, `${String(f.track.artist || 'NOVA').toUpperCase()}  LIVE`, pad, 52, { size: 16, weight: 800, colour: RED, family: 'narrow' });
        const title = String(f.track.title || 'NOVA');
        a.font = font('sans', fit(a, title, 'sans', 900, tw - stub - pad * 2, th * 0.16, 24), 900); a.fillStyle = INK;
        a.fillText(title, pad, 52 + th * 0.17);
        a.fillStyle = INK; a.fillRect(pad, 52 + th * 0.21, tw - stub - pad * 2, 4);
        if (line) {
            const upper = isLatin(line.fullText);
            const text = display(line.fullText, upper);
            const size = fit(a, text, 'sans', 900, tw - stub - pad * 2, th * 0.2, 22);
            a.globalAlpha = lineIn(f, line);
            P.util.typeWords(a, wordsOf(line), t, pad, th * 0.66, { size, family: 'sans', weight: 900, fill: INK, outline: INK_A(0.25), upper });
            a.globalAlpha = 1;
            const tr = translationOf(line);
            if (tr) { a.font = font('sans', 17, 600); a.fillStyle = INK_A(0.65); a.fillText(fitStr(a, tr, tw - stub - pad * 2), pad, th * 0.66 + 30); }
        }
        const d = new Date();
        hud.label(a, `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}  ·  DOORS ${hud.timecode(f.entry.start).slice(0, 5)}  ·  VCP HALL`, pad, th - 30, { size: 13, weight: 700, colour: INK_A(0.75) });
        // 重拍盖章：红圈章砸下来，慢慢淡
        const stamp = Math.max(prog(lt, 0.5, 0.62, ease.outExpo) * (1 - prog(lt, 1.6, 2.4)), f.audio.impact * 0.9);
        if (stamp > 0.02) {
            a.save(); a.translate(tw - stub - 120, th * 0.32); a.rotate(-0.25); a.scale(1.4 - 0.4 * Math.min(1, stamp * 1.2), 1.4 - 0.4 * Math.min(1, stamp * 1.2));
            a.globalAlpha = Math.min(1, stamp) * 0.85; a.strokeStyle = RED; a.lineWidth = 6;
            a.beginPath(); a.arc(0, 0, 70, 0, Math.PI * 2); a.stroke(); a.lineWidth = 2; a.beginPath(); a.arc(0, 0, 58, 0, Math.PI * 2); a.stroke();
            a.font = font('narrow', 30, 700); a.fillStyle = RED; a.textAlign = 'center'; a.fillText('SOLD', 0, 4); a.font = font('narrow', 13, 700); a.fillText('OUT', 0, 26);
            a.restore();
        }
        a.restore();
        frame(a, f, W, H, `TICKET / ${String(f.entry.index).padStart(2, '0')}`, { dark: true });
        return {};
    });

    /* ───────────── 海报墙 poster-wall ───────────── */

    P.register('poster-wall', (ctx) => {
        const { eng } = ctx;
        // 每句一张小海报：三种小版式轮换，画一次缓存
        const TW = 300, TH = 420;
        let tiles = null, tilesKey = '';
        const paint = (line, i, title) => {
            const c = document.createElement('canvas');
            c.width = TW; c.height = TH;
            const g = c.getContext('2d');
            const R = rng(i * 31 + 7);
            const dark = i % 5 === 3;
            g.fillStyle = dark ? INK : CREAM; g.fillRect(0, 0, TW, TH);
            const kind = (i + Math.floor(i / 3)) % 3;
            if (kind === 0) { g.fillStyle = RED; g.beginPath(); g.arc(TW * (0.3 + R() * 0.4), TH * 0.38, TW * 0.32, 0, Math.PI * 2); g.fill(); }
            else if (kind === 1) { g.save(); g.translate(TW / 2, TH * 0.4); g.rotate(-0.4 + R() * 0.8); g.fillStyle = RED; g.fillRect(-TW, -24, TW * 2, 48); g.restore(); }
            else { g.fillStyle = RED; for (let k = 0; k < 6; k += 1) g.fillRect(0, TH * 0.12 + k * 26, TW * (0.3 + R() * 0.7), 12); }
            const upper = isLatin(line.fullText);
            const words = wordsOf(line).filter(w => w.core);
            const word = display((words.sort((p, q) => q.core.length - p.core.length)[0]?.core) || line.fullText, upper).slice(0, 8);
            g.fillStyle = dark ? CREAM : INK;
            g.font = font('sans', fit(g, word, 'sans', 900, TW - 30, 120, 30), 900);
            g.fillText(word, 15, TH * 0.74);
            g.font = font('sans', 14, 700);
            g.fillText(fitStr(g, display(line.fullText, upper), TW - 30), 15, TH * 0.84);
            g.font = font('mono', 11, 600); g.fillStyle = dark ? 'rgba(239,230,214,0.6)' : 'rgba(20,18,20,0.6)';
            g.fillText(`${String(i + 1).padStart(2, '0')}  //  ${hud.timecode(line.startTime).slice(0, 5)}`, 15, TH - 18);
            g.fillText(fitStr(g, String(title).toUpperCase(), TW * 0.6), TW * 0.42, TH - 18);
            return c;
        };
        return {
            render(f, out) {
                const [la] = eng.layers;
                const a = la.clear();
                const { W, H, t, lt } = f;
                const lines = (f.lines || []).filter(l => /[\p{L}\p{N}]/u.test(l.fullText || ''));
                const key = `${f.track.title}|${lines.length}`;
                if (key !== tilesKey) { tilesKey = key; tiles = lines.map((l, i) => paint(l, i, f.track.title || 'NOVA')); }
                paper(a, W, H, '#2a2627');
                if (!tiles.length) return { ...POST };
                // 三排贴满，墙比画面宽，镜头从左慢慢横移到右
                const rows = 3, sc = H * 0.262 / TH, tw = TW * sc, th = TH * sc, gap = 14;
                const cols = Math.ceil(tiles.length / rows);
                const wallW = cols * (tw + gap);
                const dur = Math.max(4, f.entry.end - f.entry.start);
                const pan = Math.max(0, wallW - W + 80) * prog(lt, 0.5, dur - 0.5, ease.inOutSine);
                const R = rng(17);
                tiles.forEach((tile, i) => {
                    const col = Math.floor(i / rows), row = i % rows;
                    const x = 40 + col * (tw + gap) - pan, y = H * 0.045 + row * (th + gap) + (col % 2) * th * 0.06;
                    if (x > W + 20 || x < -tw - 20) return;
                    // 一张张贴上去：按顺序快速出现
                    const k = prog(lt, i * 0.06, i * 0.06 + 0.25, ease.outBack);
                    if (k <= 0) return;
                    const rot = (R() - 0.5) * 0.06;
                    a.save(); a.translate(x + tw / 2, y + th / 2); a.rotate(rot); a.scale(k, k);
                    a.shadowColor = 'rgba(0,0,0,0.45)'; a.shadowBlur = 14; a.shadowOffsetY = 6;
                    a.drawImage(tile, -tw / 2, -th / 2, tw, th);
                    a.shadowBlur = 0; a.shadowOffsetY = 0;
                    // 胶带
                    a.fillStyle = 'rgba(239,230,214,0.55)'; a.fillRect(-18, -th / 2 - 8, 36, 16);
                    a.restore();
                });
                // 正中一条红带：曲名
                const band = prog(lt, 1.0, 1.6, ease.outExpo);
                a.fillStyle = RED; a.fillRect(0, H * 0.93 - 32, W * band, 56);
                hud.label(a, `${String(f.track.title || 'NOVA').toUpperCase()}  —  ${tiles.length} POSTERS`, 40, H * 0.93 + 4, { size: 20, weight: 800, colour: CREAM, family: 'narrow' });
                eng.comp(la.upload(), out);
                return { ...POST, vignette: 0.55 };
            }
        };
    });
})(window);
