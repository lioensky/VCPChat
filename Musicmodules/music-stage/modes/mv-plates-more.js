/*
 * 映画（mv）舞台的分镜库（四）：星光云海（starroad）、冬日笔记（notebook）、片尾卡（endcard）、信纸（letter）、星图页（atlas）。
 * 约定同 mv-plates.js。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    const { clamp, ease, prog, rgba, font, hud, wordsOf, isLatin } = E;
    const { keyWord, translationOf, display, fitStr, roundRect } = P.util;

    const labelAndWord = (line) => {
        const upper = isLatin(line.fullText);
        const words = wordsOf(line);
        let key = keyWord(line);
        if (key < 0) key = 0;
        if (!upper) key = P.util.cjkTail(words);
        return { upper, pre: words.slice(0, key).map(w => w.text).join('').trim(), big: words.slice(key) };
    };

    /* ───────────── 星光公路 starroad（暗云海上两排巨字：白一排、粉一排，青色射线从下方炸开） ───────────── */

    P.register('starroad', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT; uniform vec2 uFlare; uniform float uFlareK; uniform float uRoll; uniform float uSwell;
void main() {
    vec2 res = uRes / uScale;
    // 镜头侧滚：整片星海绕画面中心转
    vec2 px = fragPx() - res * 0.5;
    px = vec2(cos(uRoll) * px.x - sin(uRoll) * px.y, sin(uRoll) * px.x + cos(uRoll) * px.y) + res * 0.5;
    vec2 uv = px / res;
    vec3 col = vec3(0.006, 0.006, 0.01);
    // 星
    vec2 sc = floor(px / 3.0);
    float st = step(0.9988, hash12(sc));
    col += vec3(0.7, 0.8, 1.0) * st * (0.25 + 0.75 * hash12(sc + 3.0)) * (1.0 - uv.y * 0.6);
    // 暗云海：下半屏透视 fbm，只有云顶被远处的光擦亮一点
    float hz = 0.42;
    if (uv.y > hz) {
        float dz = (uv.y - hz);
        vec2 w = vec2((uv.x - 0.5) / (dz + 0.04), 1.0 / (dz + 0.04)) * 0.9;
        w.y += uT * 0.25;
        float n = fbm(w * 0.6 + vec2(0.0, uT * 0.05));
        float n2 = fbm(w * 1.7 + 4.0);
        float c = smoothstep(0.35, 0.8, n * 0.75 + n2 * 0.35);
        float rim = smoothstep(0.55, 0.62, n) * (1.0 - smoothstep(0.62, 0.78, n));
        float fade = smoothstep(hz, hz + 0.12, uv.y);
        vec3 cloud = vec3(0.03, 0.028, 0.036) * c + vec3(0.06, 0.05, 0.07) * rim;
        cloud += vec3(0.08, 0.05, 0.08) * rim * exp(-length(uv - uFlare) * 3.0) * uFlareK;
        col = mix(col, cloud, fade * 0.95);
    }
    // 远处的大光点（星）
    float sw = 1.0 + uSwell * 2.2;
    float d = length((uv - uFlare) * vec2(res.x / res.y, 1.0)) / sw;
    col += vec3(1.0, 0.82, 0.92) * (0.012 / (d * d + 0.0004)) * 0.02 * uFlareK;
    col += vec3(0.9, 0.5, 0.75) * exp(-d * 9.0) * 0.18 * uFlareK;
    // 四角星芒
    vec2 q = (uv - uFlare) * vec2(res.x / res.y, 1.0) / sw;
    col += vec3(1.0, 0.85, 0.95) * (exp(-abs(q.y) * 500.0) * exp(-abs(q.x) * 7.0) + exp(-abs(q.x) * 500.0) * exp(-abs(q.y) * 9.0)) * 0.5 * uFlareK;
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uFlare: { value: new eng.T.Vector2(0.62, 0.3) }, uFlareK: { value: 1 }, uRoll: { value: 0 }, uSwell: { value: 0 } });
        const R = P.util.rng(77);
        const RAYS = Array.from({ length: 22 }, () => ({ a: -Math.PI * (0.02 + R() * 0.96), len: 0.25 + R() * 0.6, w: 0.6 + R() * 1.4, d: R() * 0.3 }));
        const SHARDS = Array.from({ length: 10 }, () => ({ a: -Math.PI * R(), r: 0.2 + R() * 0.5, s: 4 + R() * 8, rot: R() * 6 }));
        const DOTS = Array.from({ length: 3 }, () => ({ x: 0.55 + R() * 0.4, y: 0.12 + R() * 0.3, r: 3 + R() * 4 }));
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const v = f.entry.variant;
                const impact = f.audio.impact;
                // 光点从右上慢慢移到中间；变体 1 停在左边
                const fx = v === 1 ? 0.3 + lt * 0.006 : 0.66 - lt * 0.01;
                // 星芒是一大团菱形白光，整镜慢慢往左下沉向她，碰到时闪白、地面炸出青色射线
                const sink = prog(lt, 0, Math.max(3, f.entry.end - f.entry.start) * 0.62, ease.inOutSine), flX = clamp(fx, 0.15, 0.85) - sink * 0.12, flY = 0.3 + sink * 0.26 + Math.sin(t * 0.3) * 0.02;
                const roll = v === 1 ? 0 : prog(lt, Math.max(3, f.entry.end - f.entry.start) * 0.5, Math.max(3, f.entry.end - f.entry.start) * 0.88, ease.inOutSine) * 0.42;
                // 切镜前一秒多星芒越涨越大，一下撑满半屏再切
                bg.set({ uT: t, uFlare: new eng.T.Vector2(flX, flY), uFlareK: 1.3 + impact * 0.8, uRoll: roll, uSwell: prog(lt, f.entry.end - f.entry.start - 1.8, f.entry.end - f.entry.start - 0.05, ease.inCubic) }).render(out);
                // 星芒在屏幕上的实际位置（跟着侧滚转过去），小 Nova 要落进这里
                const rdx = (flX - 0.5) * W, rdy = (flY - 0.5) * H, sx0 = W * 0.5 + Math.cos(roll) * rdx + Math.sin(roll) * rdy, sy0 = H * 0.5 - Math.sin(roll) * rdx + Math.cos(roll) * rdy;
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 开镜是一片灰白雾，两秒内沉回夜色
                const haze = v === 1 ? 0 : 1 - prog(lt, 0.15, 2.2, ease.inOutSine);
                if (haze > 0.01) { a.fillStyle = `rgba(214,212,218,${0.62 * haze})`; a.fillRect(0, 0, W, H); }
                // 远处几颗青白小光球
                DOTS.forEach((d, i) => {
                    const tw = 0.7 + 0.3 * Math.sin(t * (2.3 + i) + i * 4);
                    const g = b.createRadialGradient(d.x * W, d.y * H, 0, d.x * W, d.y * H, d.r * 4 * tw);
                    g.addColorStop(0, `rgba(230,245,255,${0.95 * tw})`); g.addColorStop(0.25, 'rgba(126,200,255,0.5)'); g.addColorStop(1, 'rgba(126,200,255,0)');
                    b.fillStyle = g; b.beginPath(); b.arc(d.x * W, d.y * H, d.r * 4, 0, Math.PI * 2); b.fill();
                });
                // 流星：每 1.7 秒一颗，从右上往左下划过，尾巴渐隐
                for (let n = Math.floor(t / 1.7) - 1; n <= Math.floor(t / 1.7); n += 1) {
                    const q = (t - n * 1.7) / 0.7;
                    if (q < 0 || q > 1) continue;
                    const h = Math.sin(n * 12.9898) * 43758.5453, rx = h - Math.floor(h);
                    const sx = W * (0.35 + rx * 0.6), sy = H * (0.06 + rx * 0.18), L = W * 0.16;
                    const hx = sx - L * 1.4 * q, hy = sy + L * 0.5 * q, al = Math.sin(q * Math.PI);
                    const g = b.createLinearGradient(hx, hy, hx + L * 0.5, hy - L * 0.18);
                    g.addColorStop(0, `rgba(235,245,255,${0.9 * al})`); g.addColorStop(1, 'rgba(126,200,255,0)');
                    b.strokeStyle = g; b.lineWidth = 1.6; b.lineCap = 'round';
                    b.beginPath(); b.moveTo(hx, hy); b.lineTo(hx + L * 0.5, hy - L * 0.18); b.stroke();
                }
                // 小小的 Nova 从右上方朝星芒落下去，越落越小，没进光里
                if (ctx.art?.flyFull?.ready) {
                    const art = P.util.figure(ctx, eng, 'flyFull', 'full', P.util.FULL).art, dur = Math.max(3, f.entry.end - f.entry.start), q = prog(lt, 0, dur * 0.65, ease.inCubic);
                    if (art && q < 1) {
                        const tx = sx0, ty = sy0, h = H * (0.2 - 0.17 * q), w = h * art.w / art.h;
                        const cx = tx + (W * 0.9 - tx) * (1 - q), cy = ty + (H * 0.17 - ty) * (1 - q);
                        a.save(); a.translate(cx, cy); a.rotate(-0.5 - q * 0.4); P.util.drawCel(a, b, art, -w / 2, -h / 2, w, h, { glow: 0.8, tint: '#ffd2e4', alpha: 1 - prog(q, 0.85, 1) }); a.restore();
                        const tr = b.createLinearGradient(cx, cy, cx + W * 0.06, cy - H * 0.04); tr.addColorStop(0, `rgba(255,210,235,${0.5 * (1 - q)})`); tr.addColorStop(1, 'rgba(255,210,235,0)');
                        b.strokeStyle = tr; b.lineWidth = 2; b.beginPath(); b.moveTo(cx, cy); b.lineTo(cx + W * 0.06, cy - H * 0.04); b.stroke();
                    }
                }
                const line = f.line;
                let burst = 0;
                if (line) {
                    const k = P.util.lineIn(f, line);
                    const lw = labelAndWord(line);
                    const upper = lw.upper;
                    // 中文整句拆两排（白一排、粉一排）；英文前半句做小标签
                    const big = upper ? lw.big : wordsOf(line);
                    const pl = (f.lines || []).find(l => l.index === line.index - 1);
                    const pre = upper ? lw.pre : (pl ? (pl.fullText || '') : '');
                    // 第二排开唱的那一刻炸开射线
                    a.font = font('display', 100, 900);
                    const ws = big.map(w => a.measureText(display(w.text, upper)).width);
                    const tot = ws.reduce((m, x) => m + x, 0);
                    let acc = 0, cut = big.length;
                    for (let i = 1; i < big.length; i += 1) { acc += ws[i - 1]; if (acc >= tot * 0.45) { cut = i; break; } }
                    const rows = [big.slice(0, cut), big.slice(cut)].filter(r => r.length);
                    const size = P.util.rowsFit(a, rows, W * 0.6, H * 0.16, 'display', upper);
                    const x0 = W * 0.06, y0 = H * 0.36;
                    a.save(); a.globalAlpha = k;
                    a.font = font('mono', 12, 700); a.fillStyle = rgba('bone', 0.85);
                    if (pre) a.fillText(fitStr(a, display(pre, true), W * 0.5), x0, y0);
                    rows.forEach((r, i) => {
                        P.util.typeWords(a, r, t, x0, y0 + size * (1.05 + i * 1.0), { size, fill: i ? rgba('pink', 1) : rgba('bone', 1), outline: i ? 'rgba(126,200,255,0.55)' : 'rgba(126,200,255,0.4)', upper });
                    });
                    a.restore();
                    const r2 = rows[rows.length - 1];
                    if (r2 && r2[0]) burst = prog(t, r2[0].start - 0.05, r2[0].start + 0.5, ease.outCubic) * (1 - prog(t, r2[0].start + 1.2, r2[0].start + 3.5));
                }
                // 青色射线：从下方中间往上炸开，跟着第二排出来
                if (burst > 0.01) {
                    const cx = W * 0.5, cy = H * 0.86;
                    b.lineCap = 'round';
                    RAYS.forEach((r) => {
                        const k = clamp((burst - r.d) / (1 - r.d));
                        if (k <= 0) return;
                        const L = r.len * H * (0.4 + 0.9 * k);
                        const s0 = L * 0.15 * k;
                        b.strokeStyle = `rgba(126,200,255,${0.75 * k})`; b.lineWidth = r.w;
                        b.beginPath(); b.moveTo(cx + Math.cos(r.a) * s0, cy + Math.sin(r.a) * s0 * 0.6); b.lineTo(cx + Math.cos(r.a) * L * 1.8, cy + Math.sin(r.a) * L * 0.6); b.stroke();
                    });
                    SHARDS.forEach((s) => {
                        const R2 = s.r * H * (0.3 + burst);
                        const x = cx + Math.cos(s.a) * R2 * 1.8, y = cy + Math.sin(s.a) * R2 * 0.7;
                        a.save(); a.translate(x, y); a.rotate(s.rot + t); a.globalAlpha = burst;
                        a.fillStyle = 'rgba(126,200,255,0.8)'; a.beginPath(); a.moveTo(0, -s.s); a.lineTo(s.s * 0.7, s.s * 0.6); a.lineTo(-s.s * 0.7, s.s * 0.6); a.closePath(); a.fill();
                        a.restore();
                    });
                }
                hud.label(a, 'INTERSTELLAR ROUTE  //  STARLIGHT SIGNAL LOCKED', W * 0.965, H * 0.09, { size: 9, align: 'right', colour: rgba('pink', 0.7) });
                hud.label(a, 'TARGET: LONELY ROADS  ·  CLOUD DECK 4.2 AU', W * 0.965, H * 0.09 + 14, { size: 9, align: 'right', colour: rgba('bone', 0.4) });
                P.util.plateFrame(a, f, W, H, { tag: 'STARLIGHT // CLOUD DECK', accent: 'pink' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.5 });
                return { bloom: 0.45, halation: 0.04, vignette: 0.6, threshold: 0.95, grain: 0.05, ca: 0.15 + impact * 0.4 };
            }
        };
    });


    /* ───────────── 冬日笔记 notebook（方格本：手写句子、贴着的雪花速写慢慢化成嫩芽，右上气温回升） ───────────── */

    P.register('notebook', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
void main() {
    vec2 px = fragPx();
    vec2 res = uRes / uScale;
    float fib = fbm(px * 0.03) * 0.6 + fbm(px * 0.2) * 0.4;
    vec3 col = vec3(0.95, 0.9, 0.79) * (0.95 + 0.06 * fib); // 偏奶油黄的纸
    vec2 g = 16.0 - abs(mod(px, 32.0) - 16.0);
    // 方格本：淡蓝细格，每五格一道稍深的
    vec2 g5 = 80.0 - abs(mod(px, 160.0) - 80.0);
    col -= vec3(0.1, 0.075, 0.03) * pxLine(min(g.x, g.y), 0.7) + vec3(0.07, 0.05, 0.015) * pxLine(min(g5.x, g5.y), 0.8);
    // 左边红色页边线
    col = mix(col, vec3(0.86, 0.45, 0.52), pxLine(abs(px.x - res.x * 0.075), 0.8) * 0.75);
    vec2 d = vUv - 0.5;
    col *= 1.0 - dot(d, d) * 0.3;
    gl_FragColor = vec4(col, 1.0);
}`, {});
        const INK = 'rgba(34,32,42,0.92)', FAINT = 'rgba(40,40,52,0.45)', RED = '#d23a5e';
        // d：铅笔画到哪了（0..1），六根主枝一根接一根画出来，枝杈跟着主枝长
        const snowflake = (a, cx, cy, r, k, d = 1) => {
            a.save(); a.translate(cx, cy); a.strokeStyle = `rgba(40,38,50,${0.85 * k})`; a.lineWidth = 1.4; a.lineCap = 'round';
            for (let i = 0; i < 6; i += 1) {
                const q = clamp(d * 6 - i);
                if (q <= 0) break;
                a.save(); a.rotate(i * Math.PI / 3);
                a.beginPath(); a.moveTo(0, 0); a.lineTo(0, -r * q);
                for (const f of [0.35, 0.6, 0.82]) {
                    const b = clamp((q - f) / 0.18); if (b <= 0) continue;
                    const L = r * (0.32 - f * 0.18) * b; a.moveTo(0, -r * f); a.lineTo(-L, -r * f - L); a.moveTo(0, -r * f); a.lineTo(L, -r * f - L);
                }
                a.stroke(); a.restore();
            }
            if (d < 1) { // 笔尖
                const i = Math.min(5, Math.floor(d * 6)), q = clamp(d * 6 - i), an = i * Math.PI / 3;
                a.fillStyle = `rgba(30,28,36,${0.8 * k})`; a.beginPath(); a.arc(Math.sin(an) * r * q, -Math.cos(an) * r * q, 1.8, 0, Math.PI * 2); a.fill();
            }
            a.fillStyle = `rgba(224,69,122,${0.5 * k})`; a.beginPath(); a.arc(0, 0, r * 0.08, 0, Math.PI * 2); a.fill();
            a.restore();
        };
        // 落点长出的芽：茎先往上长，两片叶子张开，顶上一朵五瓣粉花开出来
        const sprout = (a, x, y, h, k, bloom) => {
            if (k <= 0) return;
            a.save(); a.strokeStyle = 'rgba(60,92,70,0.9)'; a.lineWidth = 1.8; a.lineCap = 'round';
            const top = y - h * k, sw = Math.sin(k * 3) * 3;
            a.beginPath(); a.moveTo(x, y); a.quadraticCurveTo(x - 6 + sw, (y + top) / 2, x + sw * 0.5, top); a.stroke();
            const lk = clamp((k - 0.35) / 0.5), my = y - h * k * 0.45;
            a.fillStyle = 'rgba(90,150,110,0.85)';
            a.beginPath(); a.ellipse(x - 9 * lk, my, 10 * lk, 3.6 * lk, -0.55, 0, Math.PI * 2); a.fill();
            a.beginPath(); a.ellipse(x + 8 * lk, my - h * 0.12, 9 * lk, 3.2 * lk, 0.5, 0, Math.PI * 2); a.fill();
            if (bloom > 0) {
                const fx = x + sw * 0.5, r = h * 0.2 * ease.outBack(bloom);
                const g = a.createRadialGradient(fx, top, 0, fx, top, r * 4); g.addColorStop(0, `rgba(255,170,150,${0.3 * bloom})`); g.addColorStop(1, 'rgba(255,170,150,0)');
                a.fillStyle = g; a.beginPath(); a.arc(fx, top, r * 4, 0, Math.PI * 2); a.fill();
                a.translate(fx, top); a.rotate(bloom * 0.6);
                for (let i = 0; i < 5; i += 1) { a.rotate(Math.PI * 0.4); a.fillStyle = 'rgba(232,92,138,0.88)'; a.beginPath(); a.ellipse(0, -r * 0.62, r * 0.42, r * 0.62, 0, 0, Math.PI * 2); a.fill(); }
                a.fillStyle = 'rgba(255,214,120,0.95)'; a.beginPath(); a.arc(0, 0, r * 0.26, 0, Math.PI * 2); a.fill();
            } else { a.fillStyle = 'rgba(232,92,138,0.85)'; a.beginPath(); a.ellipse(x + sw * 0.5, top - 2, 2.6 * lk, 4 * lk, 0, 0, Math.PI * 2); a.fill(); }
            a.restore();
        };
        // 水滴：上尖下圆，s 往下拉长（下落时）
        const drop = (a, x, y, r, s, al) => {
            a.save(); a.translate(x, y); a.scale(1 / Math.sqrt(s), s);
            const g = a.createRadialGradient(-r * 0.3, -r * 0.1, 0, 0, 0, r * 1.2); g.addColorStop(0, `rgba(235,248,255,${al})`); g.addColorStop(0.5, `rgba(130,190,240,${0.85 * al})`); g.addColorStop(1, `rgba(70,130,200,${0.9 * al})`);
            a.fillStyle = g; a.beginPath(); a.moveTo(0, -r * 1.9); a.quadraticCurveTo(r * 1.05, -r * 0.4, r, r * 0.15); a.arc(0, r * 0.15, r, 0, Math.PI); a.quadraticCurveTo(-r * 1.05, -r * 0.4, 0, -r * 1.9); a.fill();
            a.fillStyle = `rgba(255,255,255,${0.8 * al})`; a.beginPath(); a.ellipse(-r * 0.35, -r * 0.05, r * 0.18, r * 0.3, -0.3, 0, Math.PI * 2); a.fill();
            a.restore();
        };
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const dur = Math.max(3, f.entry.end - f.entry.start);
                const p = clamp(lt / dur);
                bg.set({}).render(out);
                const [la] = eng.layers;
                const a = la.clear();
                // 花开时纸面慢慢变暖
                const warm = prog(p, 0.7, 0.95, ease.inOutSine);
                if (warm > 0) { // 这里整页转成桃粉色，右下花那边更暖
                    a.fillStyle = `rgba(255,222,196,${0.3 * warm})`; a.fillRect(0, 0, W, H);
                    const wg = a.createRadialGradient(W * 0.75, H * 0.72, 0, W * 0.75, H * 0.72, W * 0.5); wg.addColorStop(0, `rgba(255,200,210,${0.3 * warm})`); wg.addColorStop(1, 'rgba(255,170,190,0)');
                    a.fillStyle = wg; a.fillRect(0, 0, W, H);
                }
                // 打孔
                for (const y of [0.3, 0.55, 0.8]) { a.fillStyle = 'rgba(20,18,24,0.85)'; a.beginPath(); a.arc(W * 0.035, H * y, 7, 0, Math.PI * 2); a.fill(); }
                // 页眉
                a.font = font('mono', 9, 700); a.fillStyle = FAINT;
                a.fillText(`STUDENT: NOVA   ·   NOTEBOOK NO. ${String(21 + f.entry.index).padStart(3, '0')}   ·   WINTER → SPRING OBSERVATION`, W * 0.17, H * 0.2);
                // 右上气温：从零下慢慢回到零上
                const temp = -12.4 + p * 23.2;
                a.font = font('mono', 22, 700); a.textAlign = 'right';
                a.fillStyle = temp < 0 ? 'rgba(70,170,230,0.95)' : 'rgba(224,69,122,0.95)';
                a.fillText(`${temp >= 0 ? '+' : ''}${temp.toFixed(1)}°C`, W * 0.92, H * 0.21); a.textAlign = 'left';
                // 贴着的卡片：雪花速写，后半段化掉、旁边长出嫩芽
                const cx = W * 0.72, cy = H * 0.4, cw = W * 0.17, ch = H * 0.3;
                a.save(); a.translate(cx, cy); a.rotate(-0.02);
                a.shadowColor = 'rgba(0,0,0,0.12)'; a.shadowBlur = 10; a.shadowOffsetY = 3;
                a.fillStyle = '#fbfaf7'; a.fillRect(-cw / 2, -ch / 2, cw, ch); a.shadowColor = 'transparent';
                a.font = font('mono', 7, 700); a.fillStyle = FAINT; a.fillText('SPECIMEN 001  ·  SNOW CRYSTAL SKETCH (6x)', -cw / 2 + 8, -ch / 2 + 14);
                // 雪花速写先缩成一颗水滴（0.38..0.58），水滴从卡片里掉出去（0.6..0.7），落点溅开、长芽、开花
                const melt = prog(p, 0.38, 0.58, ease.inOutSine), fr = Math.min(cw, ch) * 0.3, dr = Math.min(cw, ch) * 0.045;
                if (melt < 1) snowflake(a, 0, 4, fr * (1 - melt), 1 - melt * 0.6, prog(lt, 0.3, 2.6, ease.inOutSine));
                const fall = prog(p, 0.6, 0.7, ease.inCubic);
                if (melt > 0.3 && fall <= 0) drop(a, 0, 4 - dr * 0.4, dr * prog(melt, 0.3, 1, ease.outBack), 1, 1);
                if (melt > 0.6 && fall < 1) { a.fillStyle = `rgba(110,160,210,${0.18 * (1 - fall)})`; a.beginPath(); a.ellipse(0, 4 + dr * 1.3, dr * 1.8, dr * 0.5, 0, 0, Math.PI * 2); a.fill(); }
                a.fillStyle = 'rgba(236,222,190,0.75)';
                a.save(); a.translate(-cw / 2 + 6, -ch / 2 - 2); a.rotate(-0.6); a.fillRect(-22, -7, 44, 14); a.restore();
                a.save(); a.translate(cw / 2 - 6, ch / 2 + 2); a.rotate(-0.6); a.fillRect(-22, -7, 44, 14); a.restore();
                a.restore();
                {
                    const lx = cx + cw * 0.08, ly = cy + ch * 0.82, y0 = cy + 4 - dr * 0.4;
                    if (fall > 0 && fall < 1) drop(a, lx * fall + cx * (1 - fall), y0 + (ly - y0) * fall, dr, 1 + fall * 0.6, 1);
                    const sp = prog(p, 0.7, 0.76);
                    if (sp > 0 && sp < 1) { // 溅开：一圈水环往外扩，几粒水珠弹起
                        a.strokeStyle = `rgba(110,170,230,${0.6 * (1 - sp)})`; a.lineWidth = 1.5; a.beginPath(); a.ellipse(lx, ly, dr * (1 + sp * 5), dr * (0.3 + sp * 1.4), 0, 0, Math.PI * 2); a.stroke();
                        for (let i = 0; i < 5; i += 1) { const an = -Math.PI * (0.15 + i * 0.175), d = dr * 4 * sp; a.fillStyle = `rgba(130,185,235,${0.8 * (1 - sp)})`; a.beginPath(); a.arc(lx + Math.cos(an) * d, ly + Math.sin(an) * d * 0.9 + sp * sp * dr * 4, 1.6, 0, Math.PI * 2); a.fill(); }
                    }
                    if (p > 0.7) { a.fillStyle = 'rgba(110,160,210,0.16)'; a.beginPath(); a.ellipse(lx, ly + 2, dr * 3, dr * 0.8, 0, 0, Math.PI * 2); a.fill(); }
                    sprout(a, lx, ly, H * 0.13, prog(p, 0.72, 0.84, ease.outCubic), prog(p, 0.8, 0.9));
                }
                // 手写句子：这一镜已经唱过的句子一行行写下来
                const shot = f.shot || [];
                const x0 = W * 0.13;
                let y = H * 0.33;
                const cur = f.line;
                shot.forEach((l) => {
                    if (t < l.startTime - 0.1) return;
                    const words = wordsOf(l);
                    let key = keyWord(l); if (key < 0) key = words.length - 1;
                    const size = Math.round(H * 0.044);
                    let x = x0;
                    words.forEach((w, i) => {
                        const on = prog(t, w.start - 0.05, w.start + 0.25);
                        if (on <= 0) return;
                        const hot = i >= key && !isLatin(l.fullText) ? i >= words.length - 2 : i === key;
                        a.font = font('serif', size, 400, 'italic');
                        a.fillStyle = hot ? `rgba(224,69,122,${on})` : `rgba(34,32,42,${0.9 * on})`;
                        a.fillText(w.text, x, y);
                        x += a.measureText(w.text).width;
                    });
                    const tr = translationOf(l);
                    if (tr) { a.font = font('sans', 12, 400); a.fillStyle = l === cur ? 'rgba(40,40,52,0.6)' : 'rgba(40,40,52,0.35)'; a.fillText(fitStr(a, tr, W * 0.45), x0, y + size * 0.85); }
                    y += size * 2.1;
                });
                // 歌词下面一张铅笔画的气温小图：零度虚线，曲线跟右上角的读数一起往上爬，笔尖是一颗点
                {
                    const gx = x0, gw = W * 0.24, gh = H * 0.1, gy = Math.max(H * 0.58, y - H * 0.02);
                    if (gy + gh < H * 0.7) {
                        const ty = (v) => gy + gh * (1 - (v + 14) / 28);
                        a.save(); a.strokeStyle = FAINT; a.lineWidth = 1; a.lineCap = 'round';
                        a.beginPath(); a.moveTo(gx, gy - 4); a.lineTo(gx, gy + gh); a.lineTo(gx + gw, gy + gh); a.stroke();
                        a.setLineDash([3, 4]); a.beginPath(); a.moveTo(gx, ty(0)); a.lineTo(gx + gw, ty(0)); a.stroke(); a.setLineDash([]);
                        a.font = font('mono', 8, 700); a.fillStyle = FAINT; a.fillText('0°', gx - 16, ty(0) + 3); a.fillText('TEMP / DAY', gx + 4, gy - 6);
                        a.strokeStyle = INK; a.lineWidth = 1.4; a.beginPath();
                        const n = Math.max(1, Math.round(p * 40));
                        for (let i = 0; i <= n; i += 1) { const q = i / 40, v = -12.4 + q * 23.2 + Math.sin(q * 23) * 1.4; i ? a.lineTo(gx + gw * q, ty(v)) : a.moveTo(gx, ty(v)); }
                        a.stroke();
                        const q = n / 40, v = -12.4 + q * 23.2 + Math.sin(q * 23) * 1.4;
                        a.fillStyle = v < 0 ? 'rgba(70,170,230,0.95)' : RED; a.beginPath(); a.arc(gx + gw * q, ty(v), 3, 0, Math.PI * 2); a.fill();
                        a.restore();
                    }
                }
                // 花开以后，歌词下面补一行粉色手写批注
                const nk = prog(p, 0.84, 0.92);
                if (nk > 0) { const txt = '— the first sign of spring.', n = Math.ceil(txt.length * nk); a.font = font('serif', Math.round(H * 0.026), 400, 'italic'); a.fillStyle = 'rgba(224,69,122,0.85)'; a.fillText(txt.slice(0, n), x0 + 4, Math.min(H * 0.56, y)); }
                // 红勾 + 批注
                const ck = prog(p, 0.25, 0.4);
                if (ck > 0) {
                    const bx = W * 0.48, by = H * 0.33;
                    a.strokeStyle = RED; a.lineWidth = 3; a.lineCap = 'round'; a.beginPath();
                    a.moveTo(bx, by); a.lineTo(bx + 10 * Math.min(1, ck * 2), by + 12 * Math.min(1, ck * 2));
                    if (ck > 0.5) a.lineTo(bx + 10 + 26 * (ck - 0.5) * 2, by + 12 - 34 * (ck - 0.5) * 2);
                    a.stroke();
                    a.font = font('serif', 13, 400, 'italic'); a.fillStyle = `rgba(224,69,122,${ck})`; a.fillText('← Good work.  (Nova)', bx + 46, by - 4);
                }
                // 页面中间一张贴着的 Nova 铅笔速写（插画在才画），后半段慢慢显出来
                const sk = ctx.art?.novaSketch;
                if (sk?.ready) {
                    const sh = H * 0.38, sw = sh * sk.img.width / sk.img.height;
                    const sx = W * 0.44, sy = H * 0.34;
                    const kk = prog(p, 0.15, 0.5, ease.outCubic);
                    a.save(); a.translate(sx + sw / 2, sy + sh / 2); a.rotate(0.035);
                    a.globalAlpha = kk;
                    a.drawImage(sk.img, -sw / 2, -sh / 2, sw, sh);
                    a.globalAlpha = kk * 0.6; a.drawImage(sk.img, -sw / 2, -sh / 2, sw, sh);
                    a.globalAlpha = kk; a.fillStyle = 'rgba(236,222,190,0.75)'; a.fillRect(-26, -sh / 2 - 8, 52, 14);
                    a.restore();
                    a.font = font('serif', 12, 400, 'italic'); a.fillStyle = `rgba(40,40,52,${0.5 * kk})`;
                    a.fillText('fig. 2  —  me, last winter', sx, sy + sh + 18);
                }
                // 左下 Q 版贴纸
                const chibi = ctx.chibi?.(P.util.expressionOf(cur));
                if (chibi?.ready) {
                    const sx = W * 0.1, sy = H * 0.72, ss = H * 0.11;
                    a.save(); a.translate(sx + ss / 2, sy + ss / 2); a.rotate(-0.05);
                    a.fillStyle = '#fff'; a.shadowColor = 'rgba(0,0,0,0.15)'; a.shadowBlur = 6; roundRect(a, -ss / 2 - 6, -ss / 2 - 6, ss + 12, ss + 12, 10); a.fill(); a.shadowColor = 'transparent';
                    a.drawImage(chibi.img, -ss / 2, -ss / 2, ss, ss);
                    a.restore();
                }
                P.util.plateFrame(a, f, W, H, { tag: "NOVA'S WINTER NOTEBOOK  //  SNOWFLAKE MELT", accent: 'pink', dark: false });
                eng.comp(la.upload(), out);
                return { bloom: 0.08, halation: 0, vignette: 0.25, threshold: 1.2, grain: 0.05, ca: 0 };
            }
        };
    });

    /* ───────────── 片尾卡 endcard（暗网格底 + 大半身发光 + 右边 Bon voyage / 曲名 / 小字框；由 finale 后半段调用） ───────────── */

    P.register('endcard', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT;
void main() {
    vec2 px = fragPx();
    vec3 col = vec3(0.0055, 0.0055, 0.0075);
    vec2 g = abs(mod(px, 44.0) - 22.0);
    col += vec3(0.55, 0.6, 0.7) * 0.007 * step(21.0, max(g.x, g.y));
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 } });
        const sparkle = (a, x, y, r, colour) => {
            a.save(); a.fillStyle = colour; a.beginPath();
            a.moveTo(x, y - r); a.quadraticCurveTo(x, y, x + r * 0.32, y); a.quadraticCurveTo(x, y, x, y + r);
            a.quadraticCurveTo(x, y, x - r * 0.32, y); a.quadraticCurveTo(x, y, x, y - r); a.fill(); a.restore();
        };
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({ uT: t }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const kIn = prog(lt, 0, 1.4, ease.outCubic);
                // 片尾慢慢下的雪：小点为主，偶尔一片近处的失焦大雪花
                const SR = P.util.rng(613);
                for (let i = 0; i < 48; i += 1) {
                    const near = i >= 44, sp = near ? 0.06 + 0.03 * SR() : 0.018 + 0.025 * SR(), x0 = SR(), ph = SR(), r = near ? 8 + 8 * SR() : 0.9 + 1.3 * SR();
                    const u = (ph + t * sp) % 1, x = W * ((x0 + Math.sin(t * 0.4 + i) * 0.012 + u * 0.04) % 1), y = H * (u * 1.1 - 0.05);
                    if (near) { const g = b.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, rgba('bone', 0.22 * kIn)); g.addColorStop(1, rgba('bone', 0)); b.fillStyle = g; } else b.fillStyle = rgba('bone', 0.6 * kIn);
                    b.beginPath(); b.arc(x, y, r, 0, Math.PI * 2); b.fill();
                }
                // 四角细括号
                a.strokeStyle = rgba('bone', 0.35); a.lineWidth = 1.2;
                [[0.02, 0.06, 1, 1], [0.98, 0.06, -1, 1], [0.02, 0.96, 1, -1], [0.98, 0.96, -1, -1]].forEach(([u, v, sx, sy]) => {
                    const x = W * u, y = H * v; a.beginPath(); a.moveTo(x, y + sy * 12); a.lineTo(x, y); a.lineTo(x + sx * 12, y); a.stroke();
                });
                // 半身：白粉外发光，从下面浮上来
                const fig = P.util.figure(ctx, eng, ctx.art?.bustSide?.ready ? 'bustSide' : 'bustFront', 'bust', P.util.BUST);
                const art = fig.art;
                let headX = W * 0.25, headY = H * 0.2;
                if (art) {
                    // 按原图比例缩放（只等比缩小，绝不单独压宽度，否则宽屏下人物会被横向压扁）
                    const sc = Math.min(H * (0.74 + 0.03 * prog(lt, 0, 14, ease.inOutSine)) / art.h, W * 0.56 / art.w), h = art.h * sc, w = art.w * sc;
                    const x = W * 0.25 - w / 2, y = H * 0.97 - h + (1 - kIn) * 24;
                    // 胸前一团暖光
                    const gx = x + w * 0.72, gy = y + h * 0.58, gr = h * 0.75, wg = b.createRadialGradient(gx, gy, 0, gx, gy, gr);
                    wg.addColorStop(0, `rgba(255,176,128,${0.3 * kIn})`); wg.addColorStop(0.45, `rgba(240,120,150,${0.12 * kIn})`); wg.addColorStop(1, 'rgba(240,120,150,0)');
                    b.fillStyle = wg; b.fillRect(gx - gr, gy - gr, gr * 2, gr * 2);
                    P.util.drawCel(a, b, art, x, y, w, h, { glow: 0.95, tint: '#ffe0ee', alpha: kIn });
                    headX = x + w * 0.66; headY = y + H * 0.01;
                }
                // 头顶一颗四角星 + 右上一朵慢慢转的雪花
                const tw = 0.75 + 0.25 * Math.sin(t * 2.2);
                sparkle(b, headX, headY - H * 0.035, H * 0.03 * tw, rgba('pink', 0.9 * kIn));
                const fx = W * 0.47, fy = H * 0.16, fr = H * 0.022;
                b.save(); b.translate(fx, fy); b.rotate(t * 0.3); b.strokeStyle = rgba('bone', 0.8 * kIn); b.lineWidth = 1.2;
                for (let i = 0; i < 6; i += 1) { b.rotate(Math.PI / 3); b.beginPath(); b.moveTo(0, 0); b.lineTo(0, fr); b.moveTo(0, fr * 0.55); b.lineTo(fr * 0.25, fr * 0.75); b.moveTo(0, fr * 0.55); b.lineTo(-fr * 0.25, fr * 0.75); b.stroke(); }
                b.restore();
                // 右边字块
                const k2 = prog(lt, 2.2, 3.4, ease.outCubic);
                const tx = W * 0.56, ty = H * 0.45;
                // 字号随画面高度走
                const u = H / 720;
                a.save(); a.globalAlpha = k2;
                hud.label(a, '◆ 03  NOVA  ·  FINAL CONTACT', tx + 2, ty - 46 * u, { size: 8, colour: rgba('cyan', 0.75) }); // 放在字块正上方，别压在头发上
                a.font = font('serif', Math.round(34 * u), 400, 'italic'); a.fillStyle = rgba('gold', 1);
                // Bon voyage 像手写一样从左往右写出来，笔尖一颗金点
                const bw = a.measureText('Bon voyage.').width, hw = prog(lt, 2.3, 3.5, ease.inOutSine);
                a.save(); a.beginPath(); a.rect(tx - 4, ty - 40 * u, (bw + 8) * hw, 54 * u); a.clip(); a.fillText('Bon voyage.', tx, ty); a.restore();
                if (hw > 0 && hw < 1) { a.fillStyle = rgba('gold', 1); a.beginPath(); a.arc(tx + bw * hw, ty - 10 * u + Math.sin(lt * 30) * 6 * u, 2.5 * u, 0, Math.PI * 2); a.fill(); }
                const title = String(f.track.title || '').replace(/\.[a-z0-9]{2,4}$/i, '');
                const upper = isLatin(title);
                a.font = font('sans', Math.round(32 * u), 600); a.fillStyle = rgba('bone', 0.95);
                if (!upper && 'letterSpacing' in a) a.letterSpacing = `${Math.round(8 * u)}px`;
                // 曲名一个字一个字打出来
                const tg = E.graphemes(fitStr(a, display(title, false), W * 0.36)), tn = Math.ceil(tg.length * prog(lt, 3.3, 3.3 + 0.09 * tg.length, ease.linear));
                a.fillText(tg.slice(0, tn).join(''), tx, ty + 44 * u);
                // 刚打出来的几个字先是粉的，0.7 秒内褪回白
                for (let i = Math.max(0, tn - 8); i < tn; i += 1) {
                    const pk = 1 - clamp((lt - 3.3 - 0.09 * i) / 0.7, 0, 1);
                    if (pk <= 0) continue;
                    a.save(); a.globalAlpha = k2 * pk; a.fillStyle = rgba('pink', 1);
                    a.fillText(tg[i], tx + (i ? a.measureText(tg.slice(0, i).join('')).width : 0), ty + 44 * u); a.restore();
                }
                if ('letterSpacing' in a) a.letterSpacing = '0px';
                hud.rule(a, tx, ty + 64 * u, tx + W * 0.32 * k2, rgba('bone', 0.22));
                const meta1 = [f.track.artist, f.track.album].filter(Boolean).join('  ·  ').toUpperCase().slice(0, 52) || 'VCP MUSIC VIDEO';
                hud.label(a, meta1, tx, ty + 84 * u, { size: Math.round(10 * u), colour: rgba('bone', 0.45) });
                hud.label(a, `RUNTIME ${hud.timecode(f.duration)}  ·  LINES ${f.lines?.length ?? '--'}  ·  VCP-MV`, tx, ty + 100 * u, { size: Math.round(10 * u), colour: rgba('bone', 0.45) });
                a.strokeStyle = rgba('bone', 0.45); a.lineWidth = 1; a.strokeRect(tx, ty + 118 * u, Math.max(W * 0.12, 168 * u), 20 * u);
                hud.label(a, `${(t * 1.6) % 1 < 0.55 ? '▸' : ' '}  UNTIL THE SNOW RETURNS`, tx + 7 * u, ty + 131.5 * u, { size: Math.round(9 * u), colour: rgba('bone', 0.75) });
                a.restore();
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.6 });
                const toEnd = f.duration - t;
                return { bloom: 0.5, halation: 0.08, vignette: 0.5, grain: 0.3, threshold: 0.9, fade: Math.max(1 - kIn, f.entry.kind === 'outro' ? 1 - clamp(toEnd / 3) : 0) };
            }
        };
    });

    // 信纸镜从 mv-plates-3d.js 挪来（那份快到单文件上限）；用块作用域取它原来用的工具，免得和本文件重名
    {
        const { clamp, lerp, ease, prog, rgba, font, hud, wordsOf, fit, isLatin, linear } = E;
        const { drawLine, keyWord, lineIn, translationOf, display, fitStr } = P.util;
        /* ───────────── 信纸 letter（一张志愿单从夜空飘落到木桌上，片尾前的一镜） ───────────── */

        P.register('letter', (ctx) => {
            const { eng } = ctx;
            const T = eng.T;
            const scene = new T.Scene();
            const camera = new T.PerspectiveCamera(34, 16 / 9, 0.1, 100);
            const sky = new eng.Pass(`
    uniform float uT;
    void main() {
        vec2 px = fragPx();
        vec3 col = mix(vec3(0.006, 0.006, 0.014), vec3(0.02, 0.012, 0.02), vUv.y * -1.0 + 1.0);
        vec2 c = floor(px / 3.0);
        float h = hash12(c);
        col += vec3(0.8, 0.85, 1.0) * step(0.9965, h) * (0.5 + 0.5 * sin(uT * 2.0 + h * 40.0));
        gl_FragColor = vec4(col, 1.0);
    }`, { uT: { value: 0 } });
            // 桌面：橙褐木纹，近处亮远处暗
            const deskMat = new T.ShaderMaterial({
                uniforms: { uT: { value: 0 } },
                vertexShader: 'varying vec2 vP; varying float vD; void main() { vP = position.xy; vec4 mv = modelViewMatrix * vec4(position, 1.0); vD = -mv.z; gl_Position = projectionMatrix * mv; }',
                fragmentShader: `
    uniform float uT; varying vec2 vP; varying float vD;
    float h1(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(h1(i), h1(i + vec2(1, 0)), f.x), mix(h1(i + vec2(0, 1)), h1(i + vec2(1, 1)), f.x), f.y); }
    void main() {
        vec2 p = vP;
        float warp = n2(p * vec2(0.4, 1.2)) * 2.0 + n2(p * vec2(1.5, 4.0)) * 0.5;
        float g = sin(p.y * 9.0 + warp * 5.0) * 0.5 + 0.5;
        float fine = n2(vec2(p.x * 0.6, p.y * 60.0 + warp * 8.0));
        // 桌面是偏红的橙木（经 gamma 后绿蓝会被抬，所以线性里压得很低）
        vec3 a = vec3(0.28, 0.04, 0.014), b = vec3(0.5, 0.095, 0.034); // 木色偏红褐、不那么黑
        vec3 col = mix(a, b, g * 0.7 + fine * 0.3);
        col *= 0.75 + 0.35 * n2(p * 0.3);
        float sheen = pow(max(0.0, 1.0 - abs(p.x * 0.12 - 0.15) - abs(p.y + 1.0) * 0.15), 4.0);
        col += vec3(0.26, 0.06, 0.014) * sheen;
        col *= exp(-max(0.0, vD - 5.0) * 0.18);
        gl_FragColor = vec4(col, 1.0);
    }`
            });
            const desk = new T.Mesh(new T.PlaneGeometry(40, 30, 1, 1), deskMat);
            desk.rotation.x = -Math.PI / 2;
            scene.add(desk);
            // 信纸：Canvas 贴图，顶点着色器里做一点卷边
            const CW = 600, CH = 840;
            const canvas = document.createElement('canvas'); canvas.width = CW; canvas.height = CH;
            const tex = new T.CanvasTexture(canvas); tex.colorSpace = T.SRGBColorSpace; tex.anisotropy = 4;
            const paperMat = new T.ShaderMaterial({
                transparent: true, side: T.DoubleSide,
                uniforms: { uMap: { value: tex }, uCurl: { value: 0 }, uLight: { value: 1 }, uWave: { value: 0 }, uT: { value: 0 } },
                vertexShader: 'uniform float uCurl; uniform float uWave; uniform float uT; varying vec2 vUv; varying float vS; void main() { vUv = uv; vec3 p = position; float c = uCurl * (pow(abs(p.x) / 1.5, 2.0) * 0.35 + (sin(p.y * 1.3) + 1.0) * 0.06) + uWave * (sin(p.y * 2.1 - uT * 5.0) * 0.2 + sin(p.x * 1.7 + uT * 3.3) * 0.12); p.z += c; vS = c; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }',
                fragmentShader: 'uniform sampler2D uMap; uniform float uLight; varying vec2 vUv; varying float vS; void main() { vec4 c = texture2D(uMap, vUv); c.rgb *= uLight * (0.92 + vS * 0.4) * vec3(1.0, 0.94, 0.93); gl_FragColor = c; }'
            });
            const paper = new T.Mesh(new T.PlaneGeometry(3, 4.2, 24, 24), paperMat);
            scene.add(paper);
            // 纸下的影子
            // 软边：画一张中间实、四周糊开的黑块当贴图，不然是一块硬边深色方块，像纸底下垫了个盒子
            const sCan = document.createElement('canvas'); sCan.width = 128; sCan.height = 168;
            { const g = sCan.getContext('2d'); g.filter = 'blur(10px)'; g.fillStyle = '#000'; g.fillRect(22, 22, 84, 124); }
            const sTex = new T.CanvasTexture(sCan);
            const shadowMat = new T.MeshBasicMaterial({ map: sTex, transparent: true, opacity: 0.35, depthWrite: false });
            const shadow = new T.Mesh(new T.PlaneGeometry(3.3 * 1.5, 4.5 * 1.36), shadowMat);
            shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.005;
            scene.add(shadow);
            [desk.geometry, deskMat, paper.geometry, paperMat, tex, shadow.geometry, shadowMat, sTex].forEach(eng.track);
            const R = P.util.rng(31);
            const PETALS = Array.from({ length: 26 }, () => ({ x: R(), y: R(), s: 2 + R() * 4, v: 0.02 + R() * 0.05, ph: R() * 6 }));
            let drawn = '', written = '';
            const base = document.createElement('canvas'); base.width = CW; base.height = CH;
            const paint = (title, big, chibi) => {
                const sheet = ctx.art?.letterPaper?.ready ? ctx.art.letterPaper.img : null;
                const key = `${title}|${big}|${chibi ? 1 : 0}|${sheet ? 1 : 0}`;
                if (key === drawn) return;
                drawn = key; written = '';
                const c = base.getContext('2d');
                c.clearRect(0, 0, CW, CH);
                if (sheet) {
                    // 有画好的信纸底图（樱花角饰、小猫、火漆都在图里）：只往上写标题和手写大字
                    c.drawImage(sheet, 0, 0, CW, CH);
                    c.fillStyle = '#c23a62'; c.font = font('serif', 26, 600); c.textAlign = 'center';
                    c.fillText(fitStr(c, `${title}  ·  星途志愿单`, CW * 0.6), CW * 0.57, CH * 0.083);
                    c.save(); c.translate(CW / 2, CH * 0.34); c.rotate(-0.06);
                    let sz2 = 92; c.font = font('display', sz2, 700);
                    while (c.measureText(big).width > CW - 150 && sz2 > 40) { sz2 -= 4; c.font = font('display', sz2, 700); }
                    c.fillStyle = '#e0457a'; c.fillText(big, 0, 0);
                    c.strokeStyle = '#e0457a'; c.lineWidth = 5; c.lineCap = 'round';
                    const bw2 = Math.min(CW - 150, c.measureText(big).width);
                    c.beginPath(); c.moveTo(-bw2 / 2, sz2 * 0.32); c.quadraticCurveTo(0, sz2 * 0.42, bw2 / 2, sz2 * 0.26); c.stroke();
                    c.restore();
                    if (chibi) c.drawImage(chibi, 60, CH - 250, 150, 150);
                    c.textAlign = 'left';
                    return;
                }
                c.fillStyle = '#fbeef0'; c.fillRect(0, 0, CW, CH);
                // 纸纹
                for (let i = 0; i < 1400; i += 1) { c.fillStyle = `rgba(200,150,160,${0.03 + R() * 0.04})`; c.fillRect(R() * CW, R() * CH, 1.5, 1.5); }
                // 粉色描边框
                c.strokeStyle = '#ef9ab4'; c.lineWidth = 6; c.strokeRect(36, 120, CW - 72, CH - 200);
                c.strokeStyle = 'rgba(239,154,180,0.5)'; c.lineWidth = 2; c.strokeRect(48, 132, CW - 96, CH - 224);
                // 顶上的缎带标题
                c.fillStyle = '#f7b3c6'; c.beginPath(); c.moveTo(70, 46); c.lineTo(CW - 70, 46); c.lineTo(CW - 90, 76); c.lineTo(CW - 70, 106); c.lineTo(70, 106); c.lineTo(90, 76); c.closePath(); c.fill();
                c.fillStyle = '#c23a62'; c.font = font('serif', 30, 600); c.textAlign = 'center';
                c.fillText(fitStr(c, `${title}  ·  星途志愿单`, CW - 200), CW / 2, 87);
                // 横线
                c.strokeStyle = 'rgba(214,120,150,0.35)'; c.lineWidth = 1.5;
                for (let y = 420; y < CH - 120; y += 44) { c.beginPath(); c.moveTo(80, y); c.lineTo(CW - 80, y); c.stroke(); }
                // 手写大字 + 下划线 + 小星
                c.save(); c.translate(CW / 2, 300); c.rotate(-0.06);
                let sz = 92; c.font = font('display', sz, 700);
                while (c.measureText(big).width > CW - 150 && sz > 40) { sz -= 4; c.font = font('display', sz, 700); }
                c.fillStyle = '#e0457a'; c.fillText(big, 0, 0);
                c.strokeStyle = '#e0457a'; c.lineWidth = 5; c.lineCap = 'round';
                const bw = Math.min(CW - 150, c.measureText(big).width);
                c.beginPath(); c.moveTo(-bw / 2, sz * 0.32); c.quadraticCurveTo(0, sz * 0.42, bw / 2, sz * 0.26); c.stroke();
                c.beginPath(); c.moveTo(-bw / 2 + 10, sz * 0.48); c.quadraticCurveTo(0, sz * 0.56, bw / 2 - 30, sz * 0.44); c.stroke();
                c.restore();
                // 角落花簇
                const bloom = (x, y, n) => { for (let i = 0; i < n; i += 1) { const r = 8 + R() * 14, px = x + (R() - 0.5) * 120, py = y + (R() - 0.5) * 80; c.fillStyle = `rgba(${240 + R() * 15},${150 + R() * 50},${175 + R() * 40},0.8)`; for (let k = 0; k < 5; k += 1) { const an = k / 5 * Math.PI * 2; c.beginPath(); c.ellipse(px + Math.cos(an) * r * 0.6, py + Math.sin(an) * r * 0.6, r * 0.5, r * 0.32, an, 0, Math.PI * 2); c.fill(); } c.fillStyle = '#fff3c4'; c.beginPath(); c.arc(px, py, r * 0.18, 0, Math.PI * 2); c.fill(); } };
                bloom(90, 150, 9); bloom(CW - 100, CH - 110, 8); bloom(80, CH - 120, 6);
                // 红色火漆
                c.fillStyle = '#d9324f'; c.beginPath(); c.arc(CW - 110, CH - 150, 34, 0, Math.PI * 2); c.fill();
                c.fillStyle = '#f6c24a'; c.font = font('serif', 34, 700); c.fillText('★', CW - 110, CH - 138);
                // 左下 Q 版 Nova
                if (chibi) c.drawImage(chibi, 70, CH - 260, 170, 170);
                c.textAlign = 'left';
            };
            // 横线上一个字一个字写出前面唱过的几句（像在信里抄歌词），字数变了才重画信纸
            const write = (notes, n, sheet) => {
                const key = `${drawn}|${n}`;
                if (key === written) return;
                written = key;
                const c = canvas.getContext('2d');
                c.clearRect(0, 0, CW, CH); c.drawImage(base, 0, 0);
                c.font = font('serif', 23, 500, 'italic'); c.fillStyle = 'rgba(122,62,86,0.88)'; c.textAlign = 'left';
                let left = n;
                notes.forEach((s, i) => {
                    if (left <= 0) return;
                    const y = (sheet ? CH * (0.4263 + i * 0.0522) : 420 + i * 44) - 7, g = E.graphemes(s).slice(0, left);
                    left -= g.length;
                    c.fillText(fitStr(c, g.join(''), CW * 0.74), CW * 0.13 + (i % 2) * 8, y);
                });
                tex.needsUpdate = true;
            };
            return {
                render(f, out) {
                    const { W, H, t, lt } = f;
                    const dur = Math.max(4, f.entry.end - f.entry.start);
                    const title = String(f.track.title || 'NOVA').replace(/\.[a-z0-9]{2,4}$/i, '');
                    const line = f.line;
                    const big = line ? (line.fullText || '').slice(0, 10) : (title || '一路顺风');
                    const chibi = ctx.chibi?.('happy');
                    paint(String(title).slice(0, 14), big, chibi?.ready ? chibi.img : null);
                    const notes = (f.lines || []).filter(l => l.startTime < f.entry.start && (l.fullText || '').trim()).slice(-5).map(l => l.fullText.trim());
                    write(notes, Math.floor(Math.max(0, lt - Math.min(5.5, dur * 0.45)) * 9), Boolean(ctx.art?.letterPaper?.ready));
                    // 前 4.2 秒像落叶一样左右荡着、翻着、纸面起伏着飘下来，落到桌上后静止，镜头慢慢推近
                    const FALL = Math.min(5.5, dur * 0.45), fall = prog(lt, 0, FALL, ease.inOutSine), air = 1 - fall;
                    const push = prog(lt, FALL, dur, ease.inOutSine), sw = Math.sin(lt * 2.3), sw2 = Math.sin(lt * 2.3 + 0.9);
                    // 开头镜头先平视：上半是夜空，信纸从星空里飘下来；随后镜头低头看向桌面
                    const tilt = 1 - prog(lt, 0.5, FALL - 0.3, ease.inOutCubic);
                    if (tilt > 0) sky.set({ uT: t }).render(out);
                    camera.aspect = W / H; camera.updateProjectionMatrix();
                    // 落定后镜头看向信纸偏下方，整张纸（底下的小猫和火漆章）停在播放条上方
                    camera.position.set(-0.6 + push * 0.5, 6.6 - push * 0.7 - tilt * 5.0, 5.6 - push * 0.6 + tilt * 2.6);
                    camera.lookAt(0.3, tilt * 2.6, 0.62 - tilt * 6.42);
                    paper.rotation.set(-Math.PI / 2 + air * (1.1 + sw2 * 0.55), sw * air * 0.85, -0.35 + air * (0.9 + sw2 * 0.4) + push * 0.2);
                    paper.position.set(0.6 + air * (1.5 + sw * 1.1), 0.04 + air * 4.5 - Math.abs(sw2) * air * 0.35, 0.2 - air * 2);
                    paperMat.uniforms.uCurl.value = 0.3 + air * 1.2 + Math.sin(t * 1.3) * 0.04;
                    paperMat.uniforms.uWave.value = air * 1.1 + clamp(1 - Math.abs(lt - FALL) / 0.35) * 0.15; // 落地那一下纸面再轻轻弹一下
                    paperMat.uniforms.uT.value = t;
                    shadow.position.set(paper.position.x + 0.12, 0.004, paper.position.z + 0.12);
                    shadow.rotation.z = paper.rotation.z;
                    shadowMat.opacity = 0.55 * fall;
                    deskMat.uniforms.uT.value = t;
                    eng.render3d(scene, camera, out);
                    const [la, lb] = eng.layers;
                    const a = la.clear();
                    const b = lb.clear();
                    // 飘着的粉色光点
                    PETALS.forEach((q) => {
                        const x = ((q.x + Math.sin(t * 0.3 + q.ph) * 0.02) % 1) * W, y = ((q.y + t * q.v) % 1) * H;
                        const g = b.createRadialGradient(x, y, 0, x, y, q.s * 3); g.addColorStop(0, 'rgba(255,190,210,0.8)'); g.addColorStop(1, 'rgba(255,120,170,0)');
                        b.fillStyle = g; b.beginPath(); b.arc(x, y, q.s * 3, 0, Math.PI * 2); b.fill();
                    });
                    // 左上衬线字
                    const k = prog(lt, 1.2, 2.4);
                    a.save(); a.globalAlpha = k * (1 - prog(lt, dur - 1.2, dur));
                    a.font = font('serif', Math.round(H * 0.04), 400, 'italic'); a.fillStyle = rgba('bone', 0.92);
                    a.fillText('Bon voyage.', W * 0.06, H * 0.26);
                    a.fillStyle = rgba('pink', 0.95);
                    const sub = line ? (translationOf(line) || 'Until the snow returns.') : 'Until the snow returns.';
                    a.fillText(fitStr(a, sub, W * 0.42), W * 0.06, H * 0.31);
                    a.font = font('sans', 13, 500); a.fillStyle = rgba('bone', 0.6);
                    a.fillText(`${title}  ·  星途志愿单`, W * 0.06, H * 0.35);
                    a.restore();
                    eng.comp(la.upload(), out);
                    eng.comp(lb.upload(), out, { mode: 'add', gain: 1.2 });
                    return { bloom: 0.25, halation: 0.05, vignette: 0.75, threshold: 1.0, grain: 0.06, ca: 0.08 };
                }
            };
        });

        void lerp; void P;

    }

    /* ───────────── 星图页 atlas（米色天体星图纸，中间两排大字实心/空心，DEST: FOUND 章） ───────────── */

    P.register('atlas', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
void main() {
    vec2 px = fragPx();
    vec2 c = uRes / uScale * vec2(0.5, 0.55);
    float fib = fbm(px * 0.03) * 0.6 + fbm(px * 0.2) * 0.4;
    vec3 col = vec3(0.86, 0.83, 0.77) * (0.95 + 0.06 * fib);
    float r = length(px - c);
    float rings = abs(mod(r, 110.0) - 55.0);
    col -= vec3(0.085, 0.085, 0.07) * pxLine(55.0 - rings, 1.0);
    float ang = atan(px.y - c.y, px.x - c.x);
    float spokes = abs(mod(ang * 12.0 / 3.14159, 1.0) - 0.5) * r * 0.26;
    col -= vec3(0.06, 0.06, 0.05) * pxLine(spokes, 1.0) * step(80.0, r);
    vec2 d = vUv - 0.5;
    col *= 1.0 - dot(d, d) * 0.3;
    gl_FragColor = vec4(col, 1.0);
}`, {});
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({}).render(out);
                const [la] = eng.layers;
                const a = la.clear();
                const INK = '#26232c';
                // 顶部黑条表头
                a.fillStyle = 'rgba(30,28,36,0.92)'; a.fillRect(W * 0.165, H * 0.08, W * 0.8, 22);
                a.font = font('mono', 10, 700); a.fillStyle = '#efe8da';
                a.fillText(`CELESTIAL ATLAS  //  PLATE ${String(f.entry.index + 1).padStart(3, '0')}  //  NOVA (PINK) & VOYAGER (CYAN) CONVERGENCE`, W * 0.175, H * 0.08 + 15);
                a.textAlign = 'right'; a.fillText('EPOCH: SNOWFALL REUNION  ·  SCALE 1 : 10^9', W * 0.955, H * 0.08 + 15); a.textAlign = 'left';
                // 星图底子：几组小星座（墨点+细连线，开头一笔笔连上）、星名小字，亮星带十字芒
                {
                    const R = P.util.rng(19), NAMES = ['LYRA-7', 'VELA', 'NIX β', 'AURIGA-2', 'SERA', 'HOLLOW γ'];
                    a.save();
                    for (let g = 0; g < 6; g += 1) {
                        const C = [[0.1, 0.34], [0.3, 0.22], [0.7, 0.2], [0.9, 0.6], [0.14, 0.64], [0.74, 0.74]][g], gx = W * C[0], gy = H * C[1], n = 4 + Math.floor(R() * 3), pts = [];
                        for (let i = 0; i < n; i += 1) pts.push([gx + (R() - 0.5) * W * 0.12, gy + (R() - 0.5) * H * 0.16, 1 + R() * 1.8]);
                        const d = clamp((lt - 0.2 - g * 0.25) / 1.4) * (n - 1);
                        a.strokeStyle = 'rgba(38,35,44,0.28)'; a.lineWidth = 0.8; a.beginPath(); a.moveTo(pts[0][0], pts[0][1]);
                        for (let i = 1; i <= Math.ceil(d); i += 1) { const q = Math.min(1, d - i + 1), [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; a.lineTo(x0 + (x1 - x0) * q, y0 + (y1 - y0) * q); }
                        a.stroke();
                        pts.forEach(([x, y, r], i) => {
                            a.fillStyle = `rgba(38,35,44,${0.55 + 0.25 * Math.sin(t * 1.3 + g + i)})`; a.beginPath(); a.arc(x, y, r, 0, Math.PI * 2); a.fill();
                            if (r > 2.4) { a.fillRect(x - r * 3, y - 0.4, r * 6, 0.8); a.fillRect(x - 0.4, y - r * 3, 0.8, r * 6); }
                        });
                        a.font = font('mono', 8, 700); a.fillStyle = 'rgba(38,35,44,0.45)'; a.fillText(NAMES[g], pts[0][0] + 6, pts[0][1] + 12);
                    }
                    a.restore();
                }
                // 两条航迹：粉（Nova）和青（Voyager）从左边两头出发、交错着往右上收，盖章那一刻汇合
                {
                    const dur = f.entry.end - f.entry.start, M = [W * 0.86, H * 0.3];
                    const pk = prog(lt, 0.3, Math.max(1.5, dur * 0.55), ease.inOutSine);
                    const bz = (p, s) => { const u = 1 - s; return [0, 1].map(i => u * u * u * p[0][i] + 3 * u * u * s * p[1][i] + 3 * u * s * s * p[2][i] + s * s * s * M[i]); };
                    const PATHS = [[[[W * 0.05, H * 0.2], [W * 0.3, H * 0.98], [W * 0.62, H * 0.02]], '224,69,122', 'NOVA'], [[[W * 0.08, H * 0.96], [W * 0.36, H * 0.12], [W * 0.64, H * 0.9]], '30,150,190', 'VOYAGER']];
                    a.save(); a.lineWidth = 1.6; a.setLineDash([7, 6]); a.lineDashOffset = -t * 18;
                    PATHS.forEach(([pts, rgb, name]) => {
                        a.strokeStyle = `rgba(${rgb},0.7)`; a.beginPath();
                        for (let i = 0; i <= 60; i += 1) { const [x, y] = bz(pts, pk * i / 60); if (i) a.lineTo(x, y); else a.moveTo(x, y); }
                        a.stroke();
                        if (pk > 0 && pk < 1) {
                            const [x, y] = bz(pts, pk);
                            a.setLineDash([]); a.fillStyle = `rgba(${rgb},0.95)`; a.beginPath(); a.arc(x, y, 4, 0, Math.PI * 2); a.fill();
                            a.font = font('mono', 9, 700); a.fillText(name, x + 8, y - 6); a.setLineDash([7, 6]);
                        }
                    });
                    if (pk >= 1) { // 汇合点：一圈往外扩的细环
                        const q = clamp((lt - Math.max(1.5, dur * 0.55)) / 0.8);
                        a.setLineDash([]); a.strokeStyle = `rgba(224,69,122,${0.8 * (1 - q)})`; a.beginPath(); a.arc(M[0], M[1], 4 + q * 40, 0, Math.PI * 2); a.stroke();
                        a.fillStyle = 'rgba(38,35,44,0.9)'; a.beginPath(); a.arc(M[0], M[1], 4, 0, Math.PI * 2); a.fill();
                        a.font = font('mono', 9, 700); a.fillText('RENDEZVOUS', M[0] + 10, M[1] + 4);
                    }
                    a.restore();
                }
                const line = f.line;
                if (line) {
                    const k = P.util.lineIn(f, line);
                    const upper = isLatin(line.fullText);
                    // 中文整句都做大字（两排），英文前半句做小标签、后半句大字
                    const lw = labelAndWord(line);
                    const pre = upper ? lw.pre : '', big = upper ? lw.big : wordsOf(line);
                    a.save(); a.globalAlpha = k;
                    a.font = font('mono', 12, 700); a.fillStyle = 'rgba(38,35,44,0.7)'; a.textAlign = 'center';
                    if (pre) a.fillText(fitStr(a, display(pre, true), W * 0.5), W / 2, H * 0.34);
                    a.textAlign = 'left';
                    // 按宽度对半分两排
                    a.font = font('display', 100, 900);
                    const ws = big.map(w => a.measureText(display(w.text, upper)).width);
                    const tot = ws.reduce((m, v) => m + v, 0);
                    let acc = 0, cut = big.length;
                    for (let i = 1; i < big.length; i += 1) { acc += ws[i - 1]; if (acc >= tot / 2) { cut = i; break; } }
                    const rows = [big.slice(0, cut), big.slice(cut)];
                    const rowsN = rows.filter(r => r.length);
                    const size = P.util.rowsFit(a, rowsN, W * 0.7, H * 0.12, 'display', upper);
                    const cols = [INK, '#e0457a'];
                    rowsN.forEach((r, i) => {
                        a.font = font('display', size, 900);
                        const wsum = r.reduce((m, w) => m + a.measureText(display(w.text, upper)).width, 0);
                        P.util.typeWords(a, r, t, W / 2 - wsum / 2, H * 0.36 + size * (0.95 + i * 1.02), { size, fill: cols[i], outline: i ? 'rgba(224,69,122,0.6)' : 'rgba(38,35,44,0.45)', upper });
                    });
                    const tr = translationOf(line);
                    if (tr) { a.font = font('serif', 18, 400); a.fillStyle = 'rgba(38,35,44,0.75)'; a.textAlign = 'center'; a.fillText(fitStr(a, tr, W * 0.6), W / 2, H * 0.36 + size * (rowsN.length * 1.02 + 0.6)); a.textAlign = 'left'; }
                    a.restore();
                }
                // DEST: FOUND 章，后半段盖下来
                const rk = prog(lt, Math.max(1.5, (f.entry.end - f.entry.start) * 0.55), Math.max(1.7, (f.entry.end - f.entry.start) * 0.55) + 0.18, ease.outBack);
                if (rk > 0) {
                    a.save(); a.translate(W * 0.76, H * 0.76); a.rotate(-0.08); a.scale(1.5 - 0.5 * rk, 1.5 - 0.5 * rk); a.globalAlpha = Math.min(1, rk * 1.5) * 0.9;
                    a.strokeStyle = '#e0457a'; a.lineWidth = 3; a.strokeRect(-110, -36, 220, 64);
                    a.font = font('mono', 8, 700); a.fillStyle = '#e0457a'; a.textAlign = 'center'; a.fillText('COORDINATES LOCK  ·  VERIFIED', 0, -20);
                    a.font = font('display', 30, 900); a.fillText('DEST: FOUND', 0, 12);
                    a.font = font('mono', 7, 600); a.fillText('NOVA & VOYAGER  ·  ACK', 0, 24);
                    a.restore();
                }
                P.util.plateFrame(a, f, W, H, { tag: 'CELESTIAL ATLAS', accent: '#e0457a', dark: false });
                eng.comp(la.upload(), out);
                return { bloom: 0.08, threshold: 1.5, halation: 0, vignette: 0.3, grain: 0.45, ca: 0.03 };
            }
        };
    });

})(window);
