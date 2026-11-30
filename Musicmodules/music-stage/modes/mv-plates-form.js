/**
 * 映画（mv）舞台的分镜库（五）：纸张表格（任务单、勾选、签名、手指相触小窗）。
 * 从 mv-plates.js 挪出来，给那边留出余量；工具都从 MusicStageMvPlates.util 取。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    if (!E || !P) return;
    const { clamp, ease, prog, rgba, font, hud, wordsOf, isLatin, linear } = E;
    const { display, translationOf, neon, BUST, figure, plateFrame, fitStr } = P.util;
    P.register('paper', (ctx) => {
        const { eng } = ctx;
        // 整屏米色纸：细方格 + 纤维 + 四角微暗
        const bg = new eng.Pass(`
uniform vec3 uPaper; uniform float uT;
void main() {
    vec2 px = fragPx();
    float fib = fbm(px * 0.03) * 0.6 + fbm(px * 0.22) * 0.4;
    vec3 col = uPaper * (0.94 + 0.07 * fib);
    vec2 g = 12.0 - abs(mod(px, 24.0) - 12.0);
    col -= vec3(0.025, 0.02, 0.012) * pxLine(min(g.x, g.y), 0.8);
    vec2 d = vUv - 0.5;
    col *= 1.0 - dot(d, d) * 0.35;
    gl_FragColor = vec4(col, 1.0);
}`, { uPaper: { value: new eng.T.Vector3() }, uT: { value: 0 } });
        const INK = 'rgba(30,30,40,0.92)', FAINT = 'rgba(40,40,52,0.5)', RED = '#d23a5e';
        // 打字机：按词的时间逐字敲出来，返回已敲出的字符串和是否敲完
        const typed = (line, t) => {
            if (!line || t < line.startTime - 0.05) return { s: '', done: false };
            const words = wordsOf(line);
            let s = '';
            for (const w of words) {
                const gs = E.graphemes(w.text);
                const k = clamp((t - w.start) / Math.max(0.08, (w.end - w.start) * 0.8));
                s += gs.slice(0, Math.round(gs.length * k)).join('');
                if (k < 1) return { s, done: false };
            }
            return { s, done: true };
        };
        const box = (a, x, y, on, label, k) => {
            a.strokeStyle = INK; a.lineWidth = 1; a.strokeRect(x, y - 10, 12, 12);
            if (on > 0) {
                a.strokeStyle = RED; a.lineWidth = 2; a.beginPath();
                a.moveTo(x - 1, y - 5); a.lineTo(x + 4, y + 1);
                if (on > 0.5) a.lineTo(x + 15, y - 15);
                a.stroke();
            }
            a.font = font('mono', 10, 700); a.fillStyle = FAINT; a.fillText(label, x + 20, y);
            void k;
        };
        return {
            render(f, out) {
                const { t, lt } = f;
                bg.set({ uPaper: linear('#ebe4d4'), uT: t }).render(out);
                const [la] = eng.layers;
                const a = la.clear();
                // 整张表按 1.3 倍画
                const S = 1.3, W = f.W / S, H = f.H / S;
                const x0 = W * 0.05, x1 = W * 0.95, y0 = H * 0.2;
                const drift = Math.sin(lt * 0.3) * 3;
                // 盖章那一下整张纸被砸得一震（衰减的抖动）
                const st0 = Math.max(2, (f.entry.end - f.entry.start) * 0.7) + 0.14, hitAge = lt - st0;
                const shake = hitAge > 0 && hitAge < 0.35 ? Math.exp(-hitAge * 14) * 5 : 0;
                a.save(); a.scale(S, S); a.translate(drift + Math.sin(hitAge * 90) * shake, Math.cos(hitAge * 70) * shake * 0.8);
                // 装订孔
                a.fillStyle = 'rgba(20,20,26,0.9)';
                [0.22, 0.48, 0.74].forEach(v => { a.beginPath(); a.arc(W * 0.025, H * v, 7, 0, Math.PI * 2); a.fill(); });
                // 表头：黑底白字 FORM 3.1-A + 标题，右边 LOGGED 方章
                a.fillStyle = 'rgba(22,22,28,0.95)'; a.fillRect(x0, y0, x1 - x0, 30);
                a.font = font('display', 20, 900); a.fillStyle = '#f3ede0'; a.fillText('FORM 3.1-A', x0 + 12, y0 + 22);
                a.font = font('mono', 10, 700); a.fillText('ORBITAL DEPARTURE & MEMORY RELEASE RECORD', x0 + 170, y0 + 13);
                a.font = font('mono', 9, 500); a.fillStyle = 'rgba(243,237,224,0.6)'; a.fillText('LINER NOTES EDITION  //  CARBON COPY  //  VCP-MV', x0 + 170, y0 + 25);
                a.save(); a.translate(x1 - 120, y0 + 46); a.rotate(-0.04);
                a.strokeStyle = INK; a.lineWidth = 2; a.strokeRect(0, -18, 110, 30);
                a.font = font('display', 16, 900); a.fillStyle = INK; a.fillText('LOGGED', 14, 3);
                a.font = font('mono', 7, 600); a.fillText(`NO. ${String(f.entry.index + 1).padStart(3, '0')}  CERTIFIED`, 18, 10); a.restore();
                // 纸上的小物件：夹在表头上的回形针、角落一圈淡淡的咖啡杯印
                a.save(); a.translate(x1 - W * 0.3, y0 - 6); a.rotate(0.12);
                a.strokeStyle = 'rgba(120,124,136,0.95)'; a.lineWidth = 2.2; a.lineCap = 'round';
                a.beginPath(); a.moveTo(4, 12); a.lineTo(4, 30); a.arc(7, 30, 3, Math.PI, 0, true); a.lineTo(10, 6); a.arc(5, 6, 5, 0, -Math.PI, true); a.lineTo(0, 36); a.arc(6, 36, 6, Math.PI, 0, true); a.lineTo(12, 16); a.stroke();
                a.strokeStyle = 'rgba(255,255,255,0.55)'; a.lineWidth = 0.7; a.beginPath(); a.moveTo(-0.8, 8); a.lineTo(-0.8, 34); a.stroke(); a.restore();
                a.save(); a.translate(W * 0.34, H * 0.85);
                for (let i = 0; i < 3; i += 1) { a.strokeStyle = `rgba(120,78,40,${0.07 - i * 0.02})`; a.lineWidth = 3 - i; a.beginPath(); a.arc(i * 0.8, i * 0.5, 40 - i * 2.5, 0.3 + i, 0.3 + i + Math.PI * (1.6 - i * 0.3)); a.stroke(); }
                a.restore();
                // 表头下的三栏小字
                const meta = [['ISSUED BY', 'DEPT. OF STARLIGHT DEPARTURES'], ['REF. CODE', `NVA-${String(f.entry.index).padStart(3, '0')}/${(f.track.title || 'X').length}`], ['SEASON', 'LAST WINTER']];
                meta.forEach(([k, v], i) => {
                    const mx = x0 + i * W * 0.17;
                    a.font = font('mono', 8, 600); a.fillStyle = FAINT; a.fillText(k, mx, y0 + 46);
                    a.font = font('mono', 10, 700); a.fillStyle = INK; a.fillText(v, mx, y0 + 60);
                });
                hud.rule(a, x0, y0 + 70, x1, 'rgba(30,30,40,0.5)');
                const lines = f.shot.length ? f.shot : (f.line ? [f.line] : []);
                const l1 = lines[0] || f.line;
                // 第二栏：这一镜的第二句；没有就放上一句（已经写好的）
                const l2 = lines[1] || (f.prevLines || [])[0] || null;
                const upper1 = l1 && isLatin(l1.fullText);
                // 1. REALIZATION：打字机第一句 + 光标 + 译文
                const sec = (n, name, hint, y) => {
                    a.font = font('mono', 9, 700); a.fillStyle = INK; a.fillText(`${n}. ${name}`, x0, y);
                    a.font = font('mono', 8, 500); a.fillStyle = FAINT; a.fillText(hint, x0 + 150, y);
                };
                const yA = H * 0.36;
                sec(1, 'REALIZATION', '(state the threshold between greeting and farewell)', yA);
                const ty1 = typed(l1, t);
                a.font = font('mono', upper1 ? 24 : 26, 600); a.fillStyle = INK;
                const tx = x0 + 40;
                a.fillText(ty1.s, tx, yA + 38);
                const cw = a.measureText(ty1.s).width;
                if (l1 && !ty1.done && (t * 2.2) % 1 < 0.6) a.fillRect(tx + cw + 2, yA + 18, 2.5, 26);
                hud.rule(a, x0 + 30, yA + 46, x0 + (x1 - x0) * 0.62, 'rgba(30,30,40,0.35)');
                const tr1 = l1 && translationOf(l1);
                if (tr1) { a.font = font('sans', 12, 500); a.fillStyle = FAINT; a.fillText(fitStr(a, tr1, W * 0.5), tx, yA + 64); }
                // 2. EQUIVALENCE：四个勾选框，第一句唱到一半开始逐个打勾
                const yB = H * 0.49;
                sec(2, 'EQUIVALENCE', '', yB);
                const labels = ['GREETING', 'MEMORY', 'HELLO = GOODBYE', 'PERMANENT'];
                const lp = l1 ? clamp((t - l1.startTime) / Math.max(0.5, l1.endTime - l1.startTime)) : 0;
                labels.forEach((lab, i) => {
                    const on = (i === 2 || i === 3) ? clamp((lp - (i === 2 ? 0.55 : 0.85)) * 8) : 0;
                    box(a, x0 + 150 + i * W * 0.12, yB + 1, on, lab, lp);
                });
                // 3. DEPARTURE ACTION：第二句（下一句）打字 + 粉色译文
                const yC = H * 0.57;
                sec(3, 'DEPARTURE ACTION', '', yC);
                const ty2 = typed(l2, t);
                if (l2) {
                    a.font = font('mono', 18, 600); a.fillStyle = INK; a.fillText(fitStr(a, ty2.s, W * 0.5), x0 + 14, yC + 34);
                    if (!ty2.done && ty2.s && (t * 2.2) % 1 < 0.6) a.fillRect(x0 + 16 + a.measureText(ty2.s).width, yC + 18, 2, 20);
                    const tr2 = translationOf(l2);
                    if (tr2 && ty2.done) { a.font = font('sans', 11, 500); a.fillStyle = 'rgba(210,58,94,0.75)'; a.fillText(fitStr(a, tr2, W * 0.45), x0 + 14, yC + 54); }
                }
                hud.rule(a, x0, yC + 40, x0 + (x1 - x0) * 0.42, 'rgba(30,30,40,0.3)');
                // 4. SIGNATURE：签名在后半段写出来
                const yD = H * 0.72;
                sec(4, 'SIGNATURE OF VOYAGER', '', yD);
                const sk = prog(lt, Math.max(1.5, (f.entry.end - f.entry.start) * 0.45), Math.max(2.6, (f.entry.end - f.entry.start) * 0.6), ease.inOutSine);
                if (sk > 0) {
                    a.save(); a.beginPath(); a.rect(x0 + 10, yD + 8, 220 * sk, 50); a.clip();
                    a.font = font('serif', 34, 400, 'italic'); a.fillStyle = INK; a.fillText('Nova', x0 + 20, yD + 44);
                    a.restore();
                    if (sk < 0.4) { a.fillStyle = 'rgba(210,58,94,.9)'; a.beginPath(); a.arc(x0 + 10 + 220 * sk, yD + 34 + Math.sin(lt * 40) * 5, 2.5, 0, 7); a.fill(); } // 笔尖
                }
                hud.rule(a, x0, yD + 52, x0 + (x1 - x0) * 0.3, 'rgba(30,30,40,0.45)');
                a.font = font('mono', 8, 500); a.fillStyle = FAINT; a.fillText('SIGN HERE  ·  VOYAGER ID / NOVA', x0, yD + 66);
                // 右边：接触印记草图框（Nova 侧脸线稿，深墨 + 粉）
                const bx = W * 0.6, by = H * 0.53, bw = W * 0.35, bh = H * 0.3;
                a.fillStyle = 'rgba(250,247,240,0.9)'; a.fillRect(bx, by, bw, bh);
                a.strokeStyle = 'rgba(30,30,40,0.6)'; a.lineWidth = 1; a.strokeRect(bx, by, bw, bh);
                a.fillStyle = 'rgba(22,22,28,0.9)'; a.fillRect(bx, by, bw, 14);
                a.font = font('mono', 8, 700); a.fillStyle = '#f3ede0'; a.fillText('CONTACT & TACTILE IMPRINT', bx + 6, by + 10);
                a.textAlign = 'right'; a.fillText('SKETCH 01', bx + bw - 6, by + 10); a.textAlign = 'left';
                const hands = ctx.art?.handsReach;
                const fig = hands?.ready ? null : figure(ctx, eng, 'bustSide', 'bust', BUST);
                const ln = fig?.rec?.ready ? neon(eng, fig.rec, fig.key, fig.opts, [[0, '#2a2a36'], [1, '#d23a5e']]) : null;
                if (hands?.ready) {
                    // 两只手隔着一点距离伸向对方（插画在才用）：先慢慢靠近，盖章（放手）之后右边那只手往外退开；
                    // 右手描成红色铅笔线
                    const im = hands.img, iw = bw - 12, ih = iw * im.height / im.width;
                    const ch = Math.min(ih, bh - 24), cw = ch * im.width / im.height;
                    const sd = Math.max(4, f.entry.end - f.entry.start);
                    const near = prog(lt, 0.4, sd * 0.45, ease.inOutSine);
                    const away = prog(lt, sd * 0.62, sd * 0.98, ease.inOutSine);
                    const gap = (1 - near) * cw * 0.08;
                    a.save(); a.beginPath(); a.rect(bx + 1, by + 15, bw - 2, bh - 16); a.clip();
                    a.globalAlpha = 0.92;
                    const ix = bx + bw / 2 - cw / 2, iy = by + 18 + (bh - 22 - ch) / 2;
                    a.drawImage(im, 0, 0, im.width / 2, im.height, ix - gap, iy, cw / 2, ch);
                    // 右半只手染成暖色：滤镜只在第一次算一张图缓存起来，不每帧现算
                    const sc = eng.size.scale, wk = `${cw.toFixed(1)}x${ch.toFixed(1)}@${sc.toFixed(3)}`;
                    if (im.__warmHalf?.key !== wk) {
                        const c = document.createElement('canvas'); c.width = Math.ceil(cw / 2 * sc); c.height = Math.ceil(ch * sc);
                        const g = c.getContext('2d');
                        if ('filter' in g) g.filter = 'grayscale(1) sepia(1) saturate(5) hue-rotate(-38deg) brightness(1.05)';
                        g.drawImage(im, im.width / 2, 0, im.width / 2, im.height, 0, 0, cw / 2 * sc, ch * sc);
                        im.__warmHalf = { key: wk, canvas: c };
                    }
                    a.drawImage(im.__warmHalf.canvas, 0, 0, cw / 2 * sc, ch * sc, ix + cw / 2 + gap + away * cw * 0.12, iy, cw / 2, ch);
                    a.restore();
                } else if (ln) {
                    const h = bh - 26, w = h * ln.w / ln.h;
                    const dk = prog(lt, 0.3, 2.5, ease.inOutCubic);
                    a.save(); a.beginPath(); a.rect(bx + 1, by + 15, bw - 2, (bh - 16) * dk); a.clip();
                    a.globalAlpha = 0.85; a.drawImage(ln.tinted, bx + bw / 2 - w / 2, by + 20, w, h); a.restore();
                }
                // 底部：距离读数，越来越远
                hud.rule(a, x0, H * 0.86, x1, 'rgba(30,30,40,0.4)');
                a.font = font('mono', 8, 500); a.fillStyle = FAINT; a.fillText('* "Softly let go" includes irreversible orbital drift. Do not return.', x0, H * 0.88);
                const ly = (0.01 + Math.max(0, lt - 1) * 0.4 * (1 + f.p * 8));
                a.font = font('mono', 18, 700); a.fillStyle = INK; a.textAlign = 'right';
                a.fillText(`${ly.toFixed(2)} ly`, x1, H * 0.885); a.textAlign = 'left';
                a.font = font('mono', 8, 600); a.fillStyle = FAINT; a.fillText('5. SEPARATION', x1 - 200, H * 0.885);
                // RELEASED 粉章：快结束时盖下来
                const rk = prog(lt, Math.max(2, (f.entry.end - f.entry.start) * 0.7), Math.max(2.2, (f.entry.end - f.entry.start) * 0.7) + 0.18, ease.outBack);
                if (rk > 0) {
                    a.save(); a.translate(W * 0.47, H * 0.76); a.rotate(-0.12); a.scale(1.6 - 0.6 * rk, 1.6 - 0.6 * rk);
                    a.globalAlpha = Math.min(1, rk * 1.5) * 0.85;
                    a.fillStyle = 'rgba(240,120,160,0.28)'; a.fillRect(-92, -26, 184, 46); // 这里的章是粉底的，不是只有一圈框
                    a.strokeStyle = RED; a.lineWidth = 3; a.strokeRect(-92, -26, 184, 46);
                    a.lineWidth = 1; a.strokeRect(-86, -20, 172, 34);
                    a.font = font('display', 26, 900); a.fillStyle = RED; a.textAlign = 'center'; a.fillText('RELEASED', 0, 7);
                    // 印泥溅出的几粒小点 + 落下瞬间的一圈压痕
                    if (hitAge > 0) {
                        const Rr = P.util.rng(77); a.fillStyle = RED;
                        for (let i = 0; i < 9; i += 1) { const an = Rr() * Math.PI * 2, d = 100 + Rr() * 30; a.globalAlpha = 0.5; a.beginPath(); a.arc(Math.cos(an) * d, Math.sin(an) * d * 0.35, 1 + Rr() * 2, 0, Math.PI * 2); a.fill(); }
                        if (hitAge < 0.3) { a.globalAlpha = 0.35 * (1 - hitAge / 0.3); a.strokeStyle = RED; a.lineWidth = 2; const e = 1 + hitAge * 1.2; a.strokeRect(-92 * e, -26 * e, 184 * e, 46 * e); }
                    }
                    a.restore();
                }
                a.restore();
                plateFrame(a, f, f.W, f.H, { tag: 'MEMORY RELEASE RECORD', accent: '#d23a5e', dark: false });
                // 收镜前半秒纸面整张压暗
                const toCut = f.entry.end - f.t, dim = toCut < 0.7 ? 1 - Math.max(0, toCut) / 0.7 : 0;
                if (dim > 0) { a.fillStyle = `rgba(30,28,34,${0.5 * dim})`; a.fillRect(0, 0, f.W, f.H); }
                eng.comp(la.upload(), out);
                return { bloom: 0.1, threshold: 1.5, halation: 0, vignette: 0.35, grain: 0.5, ca: 0.04 };
            }
        };
    });
})(window);
