/*
 * 海报（poster）舞台的分镜库：红黑构成风。米色纸底、黑色出血巨字、红色几何
 * （圆、斜带、条纹、准星、分格），全片只用三种颜色。约定同 mv-plates.js。
 *
 *   poster-title    片头：巨字标题横穿、红日升起、Nova 剪影，开唱前倒数
 *   poster          主歌：三种构图（斜带红圆 / 准星红圆 + 竖排 / 条纹准星 + 百分比）
 *   poster-grid     分格：粗黑缝分成四格，按顺序遮罩揭开
 *   poster-kinetic  副歌：逐字砸进来，底色随字在米 / 黑 / 红之间翻
 *   poster-gauge    间奏：分段大表盘转动，百分比 + 下一句预告
 *   poster-finale   片尾：红日落下、空心大字、印章
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    const { clamp, ease, prog, font, hud, wordsOf, fit, isLatin } = E;
    const { keyWord, translationOf, display, fitStr, drawLine, solid, FULL, lineIn, glyphs } = P.util;

    const RED = '#e23a2e', INK = '#141214', CREAM = '#efe6d6';
    const INK_A = a => `rgba(20,18,20,${a})`;
    const CREAM_A = a => `rgba(239,230,214,${a})`;
    const POST = Object.freeze({ bloom: 0.08, threshold: 1.6, halation: 0.02, vignette: 0.35, grain: 0.5, ca: 0.08 });

    /* ───────────── 共用 ───────────── */

    const paper = (a, W, H, colour = CREAM) => {
        a.fillStyle = colour;
        a.fillRect(0, 0, W, H);
        // 纸纹：很淡的横线
        a.fillStyle = colour === CREAM ? 'rgba(20,18,20,0.035)' : 'rgba(239,230,214,0.03)';
        for (let y = 0; y < H; y += 6) a.fillRect(0, y, W, 1);
    };

    // 这句里最重的词（没有就用曲名）
    const keyOf = (f, line) => {
        if (!line) return f.track.title || 'NOVA';
        const words = wordsOf(line).filter(w => w.core);
        const ki = keyWord(line);
        const w = words[Math.max(0, Math.min(words.length - 1, ki))];
        return w ? display(w.core, isLatin(line.fullText)) : (f.track.title || 'NOVA');
    };

    // 歌词条：黑底块里米色字，唱到的变亮，重词红
    const lyricBar = (a, f, line, x, y, maxW, { dark = false } = {}) => {
        if (!line) return;
        const t = f.t;
        const upper = isLatin(line.fullText);
        const text = display(line.fullText, upper);
        const size = fit(a, text, 'sans', 800, maxW, 40, 18);
        a.save();
        a.globalAlpha = lineIn(f, line);
        a.font = font('sans', size, 800);
        const w = Math.min(maxW, a.measureText(text).width);
        a.fillStyle = dark ? CREAM : INK;
        a.fillRect(x - 14, y - size * 1.1, w + 28, size * 1.55);
        drawLine(a, line, t, x, y, { size, on: dark ? INK : CREAM, off: dark ? INK_A(0.3) : CREAM_A(0.35), upper, key: keyWord(line), keyColour: RED, lift: 0 });
        const tr = translationOf(line);
        if (tr) {
            a.font = font('sans', 18, 600);
            a.fillStyle = dark ? CREAM_A(0.75) : INK_A(0.7);
            a.textAlign = 'left';
            a.fillText(fitStr(a, tr, maxW), x, y + size * 0.75 + 16);
        }
        a.restore();
    };

    // 版式小件：标签 + 红细线 + 条码 + 时间码 + 裁切线
    const frame = (a, f, W, H, label, { dark = false } = {}) => {
        const c = dark ? CREAM : INK;
        hud.label(a, label, W * 0.05, 64, { size: 14, weight: 700, colour: c });
        hud.rule(a, W * 0.05, 74, W * 0.05 + 180, RED, 2);
        hud.label(a, hud.timecode(f.t), W * 0.95, 64, { size: 13, align: 'right', colour: dark ? CREAM_A(0.6) : INK_A(0.6) });
        hud.barcode(a, W * 0.95 - 120, H - 70, 120, 26, f.entry.index * 7 + 3, dark ? CREAM_A(0.7) : INK_A(0.75));
        hud.cropMarks(a, W, H, { colour: dark ? CREAM_A(0.4) : INK_A(0.45) });
    };

    const sectorOf = f => `SECTOR ${String((f.entry.section ?? 0) + 1).padStart(3, '0')}`;
    const nova = (ctx) => {
        const rec = ctx.art?.maid;
        return rec?.ready ? solid(ctx.eng, rec, 'full-ink', INK, FULL) : null;
    };
    const disc = (a, x, y, r, colour = RED) => { if (r <= 0) return; a.fillStyle = colour; a.beginPath(); a.arc(x, y, r, 0, Math.PI * 2); a.fill(); };
    const crosshair = (a, x, y, r, colour = RED, width = 8) => {
        a.save(); a.strokeStyle = colour; a.lineWidth = width;
        a.beginPath(); a.arc(x, y, r, 0, Math.PI * 2); a.stroke();
        a.beginPath(); a.moveTo(x - r * 1.6, y); a.lineTo(x + r * 1.6, y); a.moveTo(x, y - r * 1.6); a.lineTo(x, y + r * 1.6); a.stroke();
        a.restore();
    };
    const plate = (id, draw, post = POST) => P.register(id, ctx => ({
        render(f, out) {
            const [la] = ctx.eng.layers;
            const a = la.clear();
            const extra = draw(a, f, ctx) || {};
            ctx.eng.comp(la.upload(), out);
            return { ...post, ...extra };
        }
    }));

    /* ───────────── 片头 poster-title ───────────── */

    plate('poster-title', (a, f, ctx) => {
        const { W, H, t, lt } = f;
        paper(a, W, H);
        const firstLine = f.next;
        const until = firstLine ? firstLine.startTime - t : Infinity;
        // 红日从下面升起
        const rise = prog(lt, 0.2, 3.2, ease.outCubic);
        const r = H * 0.3;
        disc(a, W * 0.66, H * (1.25 - 0.62 * rise), r);
        const sil = nova(ctx);
        if (sil) {
            const h = H * 0.9, w = h * sil.w / sil.h;
            a.drawImage(sil.canvas, W * 0.66 - w / 2, H - h * prog(lt, 0.6, 2.6, ease.outCubic) * 0.98, w, h);
        }
        // 巨字标题横穿，出血到画外，从左往右推进来
        const title = String(f.track.title || 'NOVA');
        const size = Math.min(H * 0.42, fit(a, title, 'sans', 900, W * 1.25, H * 0.42, 80));
        a.font = font('sans', size, 900);
        a.fillStyle = INK;
        a.textAlign = 'left';
        const tw = a.measureText(title).width;
        const slide = prog(lt, 0, 0.9, ease.outExpo);
        a.fillText(title, -W * 0.04 - (1 - slide) * tw - lt * 6 - Math.max(0, tw - W) * 0.2, H * 0.44);
        // 黑带压住标题下沿
        a.fillStyle = INK;
        a.fillRect(0, H * 0.47, W * prog(lt, 0.4, 1.0, ease.outExpo), H * 0.05);
        hud.label(a, String(f.track.artist || '').toUpperCase(), W * 0.05, H * 0.505 + 8, { size: 18, weight: 700, colour: CREAM, family: 'narrow' });
        if (f.track.album) hud.label(a, f.track.album, W * 0.05, H * 0.6, { size: 15, colour: INK_A(0.7) });
        // 开唱前倒数：红日里白色大数字
        if (until < 3.5 && until > 0) {
            const n = Math.ceil(until);
            const k = 1 - (until - Math.floor(until));
            a.save();
            a.font = font('narrow', H * 0.32, 700);
            a.textAlign = 'center';
            a.fillStyle = CREAM;
            a.globalAlpha = clamp(1.3 - k * 1.1);
            a.fillText(String(n).padStart(2, '0'), W * 0.66, H * (1.25 - 0.62 * rise) + H * 0.11);
            a.restore();
        }
        frame(a, f, W, H, 'LAUNCH / 000');
        return { flash: (1 - prog(lt, 0, 0.12)) * 0.4 };
    });

    /* ───────────── 主歌 poster（三种构图） ───────────── */

    plate('poster', (a, f, ctx) => {
        const { W, H, t, lt } = f;
        const v = f.entry.variant % 3;
        const impact = f.audio.impact;
        const line = f.line;
        const keyText = keyOf(f, line);
        const snap = prog(lt, 0, 0.3, ease.outExpo);
        paper(a, W, H);
        const sil = nova(ctx);
        if (v === 0) {
            // 红色斜带横穿，巨字从右边砸进来，出血到画外
            a.save();
            a.translate(W * 0.5, H * 0.55); a.rotate(-0.32);
            a.fillStyle = RED;
            a.fillRect(-W * (0.2 + 0.8 * snap), -H * 0.07, W * 1.6 * snap, H * 0.14);
            a.restore();
            a.font = font('sans', H * 0.5, 900);
            a.fillStyle = INK;
            a.textAlign = 'left';
            const tw = a.measureText(keyText).width;
            a.fillText(keyText, W * 0.04 + (1 - snap) * W * 0.5 - lt * 10 - Math.max(0, tw - W * 0.9) * 0.3, H * 0.5);
            if (sil) {
                const h = H * 0.86, w = h * sil.w / sil.h;
                const cx = W * 0.8;
                disc(a, cx, H * 0.62, H * 0.26 * (1 + impact * 0.04) * prog(lt, 0.05, 0.4, ease.outBack));
                a.drawImage(sil.canvas, cx - w / 2, H - h + (1 - snap) * 60, w, h);
            }
            lyricBar(a, f, line, W * 0.05, H * 0.78, W * 0.55);
        } else if (v === 1) {
            // 正中大红圆 + 准星，人物剪影在圆里，重词竖排在左
            const cx = W * 0.58, cy = H * 0.5;
            const r = H * 0.36 * (0.6 + 0.4 * snap) * (1 + impact * 0.05);
            disc(a, cx, cy, r);
            a.strokeStyle = INK; a.lineWidth = 2;
            a.beginPath(); a.moveTo(cx - r * 1.3, cy); a.lineTo(cx + r * 1.3, cy); a.moveTo(cx, cy - r * 1.3); a.lineTo(cx, cy + r * 1.3); a.stroke();
            a.beginPath(); a.arc(cx, cy, r * 1.12, 0, Math.PI * 2); a.stroke();
            if (sil) {
                const h = r * 2.3, w = h * sil.w / sil.h;
                a.save();
                a.beginPath(); a.arc(cx, cy, r, 0, Math.PI * 2); a.clip();
                a.drawImage(sil.canvas, cx - w / 2, cy - r * 0.85, w, h);
                a.restore();
            }
            const gs = E.graphemes(keyText).slice(0, 6);
            const size = Math.min(H * 0.58 / Math.max(1, gs.length), W * 0.15);
            a.font = font('sans', size, 900);
            a.fillStyle = INK;
            a.textAlign = 'center';
            gs.forEach((g, i) => {
                const k = prog(lt, 0.05 + i * 0.05, 0.25 + i * 0.05, ease.outExpo);
                a.globalAlpha = k;
                a.fillText(g, W * 0.16, H * 0.12 + size * (i + 0.85) - (1 - k) * 30);
            });
            a.globalAlpha = 1;
            lyricBar(a, f, line, W * 0.05, H * 0.82, W * 0.44);
        } else {
            // 左边黑白竖条纹 + 红准星 + 大百分比（这句唱到哪）
            a.fillStyle = INK;
            const sw = W * 0.38 * snap;
            for (let x = 0; x < sw; x += 28) a.fillRect(x, 0, 14, H);
            const lp = line ? clamp((t - line.startTime) / Math.max(0.3, line.endTime - line.startTime)) : 0;
            const cx = W * 0.22, cy = H * 0.42, r = H * 0.12;
            disc(a, cx, cy, r * 1.25, CREAM);
            crosshair(a, cx, cy, r, RED, 10);
            a.font = font('narrow', H * 0.15, 700);
            a.fillStyle = INK; a.textAlign = 'left';
            a.fillText(`${String(Math.round(lp * 100)).padStart(2, '0')}%`, W * 0.03, H * 0.84);
            const size = fit(a, keyText, 'sans', 900, W * 0.5, H * 0.34, 60);
            a.font = font('sans', size, 900);
            a.fillStyle = RED;
            a.fillText(keyText, W * 0.46 + (1 - snap) * 80, H * 0.48);
            lyricBar(a, f, line, W * 0.46, H * 0.6, W * 0.44);
        }
        frame(a, f, W, H, sectorOf(f));
    });

    /* ───────────── 分格 poster-grid ───────────── */

    plate('poster-grid', (a, f, ctx) => {
        const { W, H, t, lt } = f;
        const line = f.line;
        const keyText = keyOf(f, line);
        const flip = f.entry.variant % 2 === 1;
        paper(a, W, H, INK);
        const g = 14;
        const cols = flip ? [0.38, 0.62] : [0.62, 0.38];
        const rows = [0.58, 0.42];
        const cells = [];
        let y = g;
        rows.forEach((rh, ri) => {
            let x = g;
            const hh = (H - g * 3) * rh;
            (ri === 0 ? cols : cols.slice().reverse()).forEach((cw) => {
                const ww = (W - g * 3) * cw;
                cells.push([x, y, ww, hh]);
                x += ww + g;
            });
            y += hh + g;
        });
        // 每格按顺序从一侧揭开（遮罩擦入）
        const reveal = i => prog(lt, 0.08 * i, 0.08 * i + 0.32, ease.outExpo);
        const cell = (i, fill, draw) => {
            const [x, cy, w, h] = cells[i];
            const k = reveal(i);
            if (k <= 0) return;
            a.save();
            a.beginPath();
            if (i % 2 === 0) a.rect(x, cy, w * k, h); else a.rect(x, cy + h * (1 - k), w, h * k);
            a.clip();
            a.fillStyle = fill; a.fillRect(x, cy, w, h);
            draw(x, cy, w, h, k);
            a.restore();
        };
        // 1：红格，重词米色出血
        cell(0, RED, (x, cy, w, h) => {
            const size = Math.min(h * 0.86, fit(a, keyText, 'sans', 900, w * 1.15, h * 0.86, 40));
            a.font = font('sans', size, 900);
            a.fillStyle = CREAM; a.textAlign = 'left';
            a.fillText(keyText, x + w * 0.04 - lt * 8, cy + h * 0.5 + size * 0.36);
            hud.label(a, sectorOf(f), x + 24, cy + 40, { size: 13, weight: 700, colour: CREAM });
        });
        // 2：米格，Nova 剪影 + 斜条纹
        cell(1, CREAM, (x, cy, w, h) => {
            a.fillStyle = INK_A(0.9);
            a.save(); a.beginPath(); a.rect(x, cy, w, h); a.clip();
            a.translate(x, cy); a.rotate(-0.6);
            for (let s = -h; s < w + h; s += 36) a.fillRect(s, -h, 12, h * 4);
            a.restore();
            disc(a, x + w * 0.5, cy + h * 0.55, Math.min(w, h) * 0.36, CREAM);
            const sil = nova(ctx);
            if (sil) {
                const hh = h * 0.95, ww = hh * sil.w / sil.h;
                a.drawImage(sil.canvas, x + w * 0.5 - ww / 2, cy + h - hh + h * 0.02, ww, hh);
            }
        });
        // 3：黑格里的歌词条（反色）
        cell(2, INK, (x, cy, w, h) => {
            lyricBar(a, f, line, x + 30, cy + h * 0.5, w - 60, { dark: true });
            hud.label(a, hud.timecode(t), x + 30, cy + h - 24, { size: 12, colour: CREAM_A(0.5) });
        });
        // 4：米格，大号句序号 + 准星
        cell(3, CREAM, (x, cy, w, h) => {
            const n = line ? line.index + 1 : f.entry.index + 1;
            a.font = font('narrow', h * 0.62, 700);
            a.fillStyle = INK; a.textAlign = 'left';
            a.fillText(String(n).padStart(2, '0'), x + 22, cy + h * 0.78);
            crosshair(a, x + w * 0.74, cy + h * 0.48, Math.min(w, h) * 0.16, RED, 6);
        });
        return { vignette: 0.3 };
    });

    /* ───────────── 副歌 poster-kinetic ───────────── */

    const BGS = [[CREAM, INK, RED], [INK, CREAM, RED], [RED, CREAM, INK]];
    plate('poster-kinetic', (a, f) => {
        const { W, H, t } = f;
        let line = null;
        for (const l of f.shot) if (t >= l.startTime - 0.05) line = l;
        if (!line) line = f.line;
        const words = line ? wordsOf(line).filter(w => w.core) : [];
        let cur = -1;
        words.forEach((w, i) => { if (t >= w.start - 0.06) cur = i; });
        // 底色随字翻：米底黑字 → 黑底米字 → 红底米字
        const [bg, fg, accent] = BGS[Math.max(0, cur + f.entry.index) % 3];
        paper(a, W, H, bg);
        const curW = words[cur];
        const upper = line && isLatin(line.fullText);
        // 一根粗色带每个字扫过一次
        if (curW) {
            const k = prog(t, curW.start - 0.06, curW.start + 0.25, ease.outExpo);
            a.fillStyle = accent;
            a.fillRect(0, H * 0.66, W * k, H * 0.035);
        }
        if (curW) {
            const text = display(curW.core, upper);
            const big = fit(a, text, 'sans', 900, W * 0.88, 360, 60);
            glyphs(a, null, text, curW, t, { x: W / 2, y: H * 0.6, big, align: 'center', colour: fg });
            // 之前的词：左上角排成一列，小
            let yy = H * 0.3;
            // 中文一字一词：唱过的字并成一行，不要一字一行
            if (!upper && cur > 0) hud.label(a, words.slice(Math.max(0, cur - 10), cur).map(w => w.core).join(''), W * 0.06, yy, { size: 40, weight: 900, family: 'sans', colour: fg, track: 0 });
            for (let i = Math.max(0, cur - 4); upper && i < cur; i += 1) {
                hud.label(a, display(words[i].core, upper), W * 0.06, yy, { size: 40, weight: 900, family: 'sans', colour: fg, track: 0 });
                yy += 52;
            }
        }
        if (line) {
            a.save();
            a.font = font('mono', 18, 600);
            a.textAlign = 'center';
            a.fillStyle = fg;
            a.globalAlpha = 0.7;
            a.fillText(fitStr(a, display(line.fullText, upper), W * 0.7), W / 2, H * 0.78);
            const tr = translationOf(line);
            if (tr) { a.font = font('sans', 18, 500); a.globalAlpha = 0.55; a.fillText(fitStr(a, tr, W * 0.7), W / 2, H * 0.78 + 28); }
            a.restore();
        }
        frame(a, f, W, H, `${sectorOf(f)} / CHORUS`, { dark: bg !== CREAM });
        return { shake: curW ? (1 - prog(t, curW.start - 0.06, curW.start + 0.12)) * 6 : 0 };
    });

    /* ───────────── 间奏 poster-gauge ───────────── */

    plate('poster-gauge', (a, f, ctx) => {
        const { W, H, t, lt, p } = f;
        paper(a, W, H);
        const cx = W * 0.62, cy = H * 0.5, R = H * 0.36;
        // 分段大表盘：外圈 48 格，进度走过的涂红；内圈反转
        const n = 48;
        for (let i = 0; i < n; i += 1) {
            const a0 = -Math.PI / 2 + i / n * Math.PI * 2 + lt * 0.08;
            a.strokeStyle = i / n <= p ? RED : INK_A(0.85);
            a.lineWidth = i % 4 === 0 ? 26 : 16;
            a.beginPath(); a.arc(cx, cy, R, a0, a0 + Math.PI * 2 / n * 0.62); a.stroke();
        }
        a.strokeStyle = INK; a.lineWidth = 2;
        for (let i = 0; i < 12; i += 1) {
            const a0 = -lt * 0.2 + i / 12 * Math.PI * 2;
            a.beginPath(); a.moveTo(cx + Math.cos(a0) * R * 0.55, cy + Math.sin(a0) * R * 0.55); a.lineTo(cx + Math.cos(a0) * R * 0.75, cy + Math.sin(a0) * R * 0.75); a.stroke();
        }
        disc(a, cx, cy, R * 0.44 * (1 + f.audio.impact * 0.05));
        const sil = nova(ctx);
        if (sil) {
            const h = R * 0.95, w = h * sil.w / sil.h;
            a.save(); a.beginPath(); a.arc(cx, cy, R * 0.44, 0, Math.PI * 2); a.clip();
            a.drawImage(sil.canvas, cx - w / 2, cy - R * 0.4, w, h);
            a.restore();
        }
        a.font = font('narrow', H * 0.22, 700);
        a.fillStyle = INK; a.textAlign = 'left';
        a.fillText(`${String(Math.round(p * 100)).padStart(2, '0')}%`, W * 0.05, H * 0.5);
        hud.label(a, 'INTERLUDE / CHARGING', W * 0.05, H * 0.5 + 40, { size: 15, weight: 700, colour: RED });
        if (f.next) {
            hud.label(a, 'NEXT', W * 0.05, H * 0.72, { size: 13, weight: 700, colour: INK_A(0.6) });
            a.font = font('sans', 30, 800);
            a.fillStyle = INK;
            a.fillText(fitStr(a, f.next.fullText, W * 0.36), W * 0.05, H * 0.72 + 42);
        }
        frame(a, f, W, H, sectorOf(f));
    });

    /* ───────────── 片尾 poster-finale ───────────── */

    plate('poster-finale', (a, f, ctx) => {
        const { W, H, t, lt } = f;
        const line = f.line && t < f.line.endTime + 1.5 ? f.line : null;
        paper(a, W, H);
        // 红日慢慢落下
        const sink = prog(lt, 0, Math.max(6, f.entry.end - f.entry.start), ease.inOutSine);
        disc(a, W * 0.5, H * (0.5 + sink * 0.6), H * 0.34);
        const sil = nova(ctx);
        if (sil) {
            const h = H * 0.78, w = h * sil.w / sil.h;
            a.drawImage(sil.canvas, W * 0.5 - w / 2, H - h, w, h);
        }
        // 空心大字：「终」/ END
        const word = isLatin(String(f.track.title || '')) ? 'END' : '终';
        a.save();
        a.font = font('sans', H * 0.62, 900);
        a.textAlign = 'center';
        a.globalAlpha = prog(lt, 0.3, 1.5);
        a.fillStyle = INK_A(0.07);
        a.fillText(word, W * 0.5, H * 0.62);
        a.lineWidth = 3; a.strokeStyle = INK;
        a.strokeText(word, W * 0.5, H * 0.62);
        a.restore();
        if (line) lyricBar(a, f, line, W * 0.05, H * 0.82, W * 0.5);
        // 印章：曲名 + 歌手
        const k = prog(lt, 1.2, 1.6, ease.outBack);
        if (k > 0) {
            a.save();
            a.translate(W * 0.82, H * 0.3); a.rotate(-0.12); a.scale(1.4 - 0.4 * k, 1.4 - 0.4 * k);
            a.globalAlpha = Math.min(1, k * 1.5);
            a.strokeStyle = RED; a.lineWidth = 4;
            a.strokeRect(-150, -46, 300, 92);
            a.font = font('sans', 30, 900); a.fillStyle = RED; a.textAlign = 'center';
            a.fillText(fitStr(a, f.track.title || 'NOVA', 270), 0, 2);
            a.font = font('narrow', 15, 700);
            a.fillText(fitStr(a, String(f.track.artist || '').toUpperCase(), 270), 0, 30);
            a.restore();
        }
        frame(a, f, W, H, 'SECTOR FIN');
        const end = f.duration ? prog(t, f.duration - 3, f.duration - 0.2) : 0;
        return { fade: end };
    });
    /* ───────────── 3D 六边形球体 poster-sphere ─────────────
     * 金属六边形面板拼成的球壳（少数红板），镜头开始时面板一块块飞来合拢；
     * 外面一圈带辐条的环。背后是出血巨字（夹在球后面），前面是歌词条。 */

    // 给 poster-plates-more.js 用的共用件
    global.MusicStagePosterKit = Object.freeze({ RED, INK, CREAM, INK_A, CREAM_A, POST, paper, keyOf, lyricBar, frame, nova, disc, crosshair, plate, sectorOf });

    P.register('poster-sphere', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(30, 16 / 9, 0.1, 100);
        // 规则的球面镶嵌（Goldberg 多面体）：细分二十面体的每个顶点一块，块的角是周围三角形的中心，
        // 所以 12 块五边形 + 其余六边形严丝合缝铺满球面；每块往里收一圈留出均匀的缝，再挤出厚度、顶上倒角
        const ico = new T.IcosahedronGeometry(1, 4);
        const ip = ico.getAttribute('position');
        const vkey = v => `${v.x.toFixed(4)},${v.y.toFixed(4)},${v.z.toFixed(4)}`;
        const verts = [], vidx = new Map(), faces = [];
        for (let i = 0; i < ip.count; i += 3) {
            const tri = [];
            for (let k = 0; k < 3; k += 1) {
                const v = new T.Vector3(ip.getX(i + k), ip.getY(i + k), ip.getZ(i + k)).normalize();
                const key = vkey(v);
                if (!vidx.has(key)) { vidx.set(key, verts.length); verts.push(v); }
                tri.push(vidx.get(key));
            }
            faces.push(tri);
        }
        ico.dispose();
        const fc = faces.map(([p0, p1, p2]) => new T.Vector3().add(verts[p0]).add(verts[p1]).add(verts[p2]).normalize());
        const around = verts.map(() => []);
        faces.forEach((f3, fi) => f3.forEach(v => around[v].push(fi)));
        const N = verts.length;
        const tilt = new T.Vector3(0.35, 1, 0.15).normalize();
        const R0 = 0.985, R1 = 1.045, BEVEL = 0.014, GAP = 0.075;
        const P3 = [], N3 = [], C3 = [], S2 = [], A2 = [];
        const R = E.rng(17);
        const tmpA = new T.Vector3(), tmpB = new T.Vector3();
        verts.forEach((c, vi) => {
            // 周围三角形中心按绕法线的角度排好，就是这一块的角
            const ax = Math.abs(c.x) < 0.9 ? new T.Vector3(1, 0, 0) : new T.Vector3(0, 1, 0);
            const u = new T.Vector3().crossVectors(c, ax).normalize(), w = new T.Vector3().crossVectors(c, u);
            const ring = around[vi].map(fi => fc[fi]).sort((p, q) => Math.atan2(p.dot(w), p.dot(u)) - Math.atan2(q.dot(w), q.dot(u)));
            // 角落在过块中心、垂直于法线的平面上（顶面是一整块平面，不会出现三角棱）
            const corner = (k, shrink, r) => { const d = new T.Vector3().copy(c).lerp(ring[k], 1 - shrink).normalize(); return d.multiplyScalar(r / d.dot(c)); };
            const seed = R();
            // 红：一条斜着绕球的宽带 + 零星几块
            const band = Math.abs(c.dot(tilt));
            const red = band < 0.1 || (band > 0.5 && seed < 0.03) ? 1 : 0;
            const push = (v, n, part, rr) => { P3.push(v.x, v.y, v.z); C3.push(c.x, c.y, c.z); S2.push(seed, red); A2.push(part, rr); };
            const tri = (a1, b1, c1, part, ra, rb, rc) => { push(a1, null, part, ra); push(b1, null, part, rb); push(c1, null, part, rc); };
            const n = ring.length;
            const top = c.clone().multiplyScalar(R1);
            for (let k = 0; k < n; k += 1) {
                const k2 = (k + 1) % n;
                const t0 = corner(k, GAP + BEVEL * 2.2, R1), t1 = corner(k2, GAP + BEVEL * 2.2, R1);
                const m0 = corner(k, GAP, R1 - BEVEL), m1 = corner(k2, GAP, R1 - BEVEL);
                const b0 = corner(k, GAP, R0), b1 = corner(k2, GAP, R0);
                tri(top, t0, t1, 1, 0, 1, 1);            // 顶面
                tri(t0, m0, m1, 0.5, 1, 1, 1); tri(t0, m1, t1, 0.5, 1, 1, 1);   // 倒角
                tri(m0, b0, b1, 0, 1, 1, 1); tri(m0, b1, m1, 0, 1, 1, 1);       // 侧面
            }
        });
        const panelGeo = new T.BufferGeometry();
        panelGeo.setAttribute('position', new T.Float32BufferAttribute(P3, 3));
        panelGeo.setAttribute('aCentre', new T.Float32BufferAttribute(C3, 3));
        panelGeo.setAttribute('aSeed', new T.Float32BufferAttribute(S2, 2));
        panelGeo.setAttribute('aPart', new T.Float32BufferAttribute(A2, 2));
        panelGeo.computeVertexNormals();
        const panelMat = new T.ShaderMaterial({
            uniforms: { uRed: { value: new T.Vector3(...E.linear(RED)) }, uPulse: { value: 0 }, uBuild: { value: 1 } },
            vertexShader: `
attribute vec3 aCentre; attribute vec2 aSeed; attribute vec2 aPart;
uniform float uBuild;
varying vec3 vN; varying vec3 vV; varying vec2 vSeed; varying vec2 vPart; varying vec3 vC;
void main() {
    vSeed = aSeed; vPart = aPart; vC = aCentre;
    // 飞来合拢：每块按种子错开，沿法线从外面落位，落位前缩小
    float k = clamp(uBuild * 1.35 - aSeed.x * 0.35, 0.0, 1.0);
    float e = 1.0 - pow(1.0 - k, 3.0);
    vec3 p = mix(aCentre * 1.02, position, max(e, 0.001)) + aCentre * (1.0 - e) * (2.5 + aSeed.x * 3.0);
    vec4 wp = modelMatrix * vec4(p, 1.0);
    vN = normalize(mat3(modelMatrix) * normal);
    vV = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
}`,
            fragmentShader: `
uniform vec3 uRed; uniform float uPulse;
varying vec3 vN; varying vec3 vV; varying vec2 vSeed; varying vec2 vPart; varying vec3 vC;
void main() {
    vec3 n = normalize(vN);
    vec3 L = normalize(vec3(-0.55, 0.75, 0.55));
    vec3 L2 = normalize(vec3(0.8, -0.2, 0.4));
    float d = max(dot(n, L), 0.0), d2 = max(dot(n, L2), 0.0);
    vec3 h = normalize(L + vV);
    float topF = step(0.75, vPart.x), bevF = step(0.25, vPart.x) * (1.0 - topF);
    // 顶面：一圈细刻线 + 车削纹
    float r = vPart.y;
    float groove = topF * smoothstep(0.55, 0.58, r) * (1.0 - smoothstep(0.62, 0.65, r));
    float lathe = topF * (sin(r * 48.0) * 0.5 + 0.5) * 0.018;
    bool red = vSeed.y > 0.5;
    vec3 base = red ? uRed * 0.85 : vec3(0.16, 0.158, 0.155) * (0.88 + 0.24 * vSeed.x);
    float amb = mix(0.32, 1.0, topF + bevF * 0.85);   // 侧面在缝里，暗
    vec3 col = base * (0.22 + 0.9 * d + 0.25 * d2) * amb;
    col *= 1.0 - groove * 0.6;
    col += lathe * (0.5 + d);
    float spec = pow(max(dot(n, h), 0.0), red ? 60.0 : 36.0) * (red ? 0.9 : 0.55);
    col += vec3(1.0, 0.97, 0.93) * min(spec * amb * (1.0 + bevF * 0.7), 0.6);
    float fres = pow(1.0 - max(dot(n, vV), 0.0), 4.0);
    col += fres * vec3(0.5, 0.48, 0.46) * 0.35 * amb;
    if (red) col += uRed * uPulse * 0.5 * topF;
    gl_FragColor = vec4(col, 1.0);
}`
        });
        const panels = new T.Mesh(panelGeo, panelMat);
        scene.add(panels);
        // 缝底：比块的底面略小的暗球，缝里看下去是均匀的深色
        const coreGeo = new T.SphereGeometry(R0 - 0.004, 96, 48);
        const coreMat = new T.ShaderMaterial({
            uniforms: { uRed: { value: new T.Vector3(...E.linear(RED)) }, uGlow: { value: 1 } },
            vertexShader: 'varying vec3 vN; varying vec3 vV; void main() { vec4 wp = modelMatrix * vec4(position, 1.0); vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - wp.xyz); gl_Position = projectionMatrix * viewMatrix * wp; }',
            fragmentShader: 'uniform vec3 uRed; uniform float uGlow; varying vec3 vN; varying vec3 vV; void main() { float f = max(dot(normalize(vN), vV), 0.0); gl_FragColor = vec4(vec3(0.008) + uRed * 0.12 * uGlow * f, 1.0); }'
        });
        scene.add(new T.Mesh(coreGeo, coreMat));
        // 轨道：两道干净的细环（一道实线、一道虚线），环上几颗小珠子跑
        const ringGroup = new T.Group();
        const ringMat = new T.MeshBasicMaterial({ color: new T.Color(0.035, 0.032, 0.035) });
        const torusGeo = new T.TorusGeometry(1.72, 0.0085, 10, 360);
        ringGroup.add(new T.Mesh(torusGeo, ringMat));
        const dashGeo = new T.TorusGeometry(1.86, 0.005, 8, 6, Math.PI * 2 / 96 * 0.55);
        for (let i = 0; i < 96; i += 1) { const m = new T.Mesh(dashGeo, ringMat); m.rotation.z = i / 96 * Math.PI * 2; ringGroup.add(m); }
        const beadGeo = new T.SphereGeometry(0.035, 20, 12);
        const beadMat = new T.MeshBasicMaterial({ color: new T.Color(...E.linear(RED)) });
        const beads = [0, 1, 2].map(() => { const m = new T.Mesh(beadGeo, beadMat); ringGroup.add(m); return m; });
        scene.add(ringGroup);
        const ring2 = new T.Group();
        const torusGeo2 = new T.TorusGeometry(1.42, 0.005, 8, 300);
        ring2.add(new T.Mesh(torusGeo2, ringMat));
        scene.add(ring2);
        [panelGeo, panelMat, coreGeo, coreMat, ringMat, torusGeo, torusGeo2, dashGeo, beadGeo, beadMat].forEach(eng.track);
        // 球单独画进一张 4 倍多重采样的图（边缘干净），再叠回画面
        const rt = new T.WebGLRenderTarget(2, 2, { type: T.HalfFloatType, samples: 4, depthBuffer: true });
        eng.track(rt);
        const blit = new eng.Pass('uniform sampler2D tSrc; void main() { gl_FragColor = texture2D(tSrc, vUv); }', { tSrc: { value: null } }, 'normal');
        const clear0 = new T.Color(0, 0, 0);

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const dark = f.entry.variant % 2 === 1;
                const line = f.line;
                const keyText = keyOf(f, line);
                const impact = f.audio.impact;
                // 背面：纸 + 出血巨字（夹在球后面）
                const [la, lb] = eng.layers;
                const a = la.clear();
                paper(a, W, H, dark ? INK : CREAM);
                a.save();
                a.font = font('sans', H * 0.56, 900);
                a.textAlign = 'left';
                a.fillStyle = dark ? 'rgba(239,230,214,0.09)' : INK_A(0.9);
                const tw = a.measureText(keyText).width;
                a.fillText(keyText, W * 0.03 - lt * 18 - Math.max(0, tw - W) * 0.25, H * 0.7);
                a.restore();
                if (!dark) { a.fillStyle = RED; a.fillRect(0, H * 0.74, W, H * 0.02); }
                eng.comp(la.upload(), out);
                // 面板飞来合拢（顶点着色器里按种子错开）
                const build = f.entry.kind === 'interlude' ? prog(f.p, 0, 0.85) : prog(lt, 0, 1.6);
                panelMat.uniforms.uBuild.value = build;
                panelMat.uniforms.uPulse.value = impact;
                coreMat.uniforms.uGlow.value = 0.6 + impact * 0.8;
                const spin = t * 0.18;
                panels.rotation.set(0.3, spin, 0);
                ringGroup.rotation.set(1.15 + Math.sin(t * 0.2) * 0.05, 0.25, t * 0.1);
                ring2.rotation.set(0.35, -0.6, -t * 0.06);
                beads.forEach((m, i) => { const a = t * (0.5 + i * 0.13) + i * 2.1; m.position.set(Math.cos(a) * 1.72, Math.sin(a) * 1.72, 0); });
                camera.aspect = W / H;
                camera.setViewOffset(W, H, -W * 0.16, 0, W, H);
                camera.updateProjectionMatrix();
                const dist = 7.4 - prog(lt, 0, 6, ease.inOutSine) * 0.8;
                camera.position.set(Math.sin(f.entry.index) * 1.5, 0.6, dist);
                camera.lookAt(0, 0, 0);
                if (rt.width !== eng.size.w || rt.height !== eng.size.h) rt.setSize(eng.size.w, eng.size.h);
                const r3 = eng.renderer;
                r3.setRenderTarget(rt); r3.setClearColor(clear0, 0); r3.clear(true, true, false);
                r3.render(scene, camera);
                blit.set({ tSrc: rt.texture }).render(out);
                camera.clearViewOffset();
                // 前面：歌词条 + 版式
                const b = lb.clear();
                lyricBar(b, f, line, W * 0.05, H * 0.86, W * 0.5, { dark });
                frame(b, f, W, H, `MATRIX / ${String(f.entry.index).padStart(2, '0')}`, { dark });
                hud.label(b, `${String(Math.round(build * N)).padStart(3, '0')} / ${N}`, W * 0.95, H * 0.2, { size: 15, weight: 700, align: 'right', colour: RED });
                eng.comp(lb.upload(), out);
                return { ...POST, bloom: 0.25, threshold: 1.1, vignette: dark ? 0.5 : 0.3 };
            }
        };
    });
})(window);
