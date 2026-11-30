/*
 * 映画（mv）舞台的分镜库（七）：线框隧道（tunnel）、雪落鼻尖（snowtouch）。分别从 mv-plates-3d.js / mv-plates-extra.js 挪出来，给那边留出余量。
 * 约定同 mv-plates.js；工具从 MusicStageMvEngine / MusicStageMvPlates.util 取。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    if (!E || !P) return;
    const { clamp, ease, prog, rgba, font, hud, wordsOf, fit, isLatin, linear } = E;
    const { keyWord, display, sung } = P.util;

    /* ───────────── 线框隧道 tunnel ───────────── */

    P.register('tunnel', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(60, 16 / 9, 0.05, 200);
        // 敞开的长廊：地面格线、顶上一排灯板，两侧是线框楼块
        const DEPTH = 60;
        const verts = [];
        const HW = 2.6, HH = 1.6;
        const seg = (x0, y0, z0, x1, y1, z1) => verts.push(x0, y0, -z0, x1, y1, -z1);
        for (let x = -HW; x <= HW + 1e-6; x += HW / 3) seg(x, -HH, 0, x, -HH, DEPTH);
        for (let z = 0; z < DEPTH; z += 1.5) seg(-HW, -HH, z, HW, -HH, z);
        for (let z = 2; z < DEPTH; z += 5) {
            const w = 1.1, d = 1.2;
            seg(-w, HH, z, w, HH, z); seg(-w, HH, z + d, w, HH, z + d); seg(-w, HH, z, -w, HH, z + d); seg(w, HH, z, w, HH, z + d);
        }
        const box = (x0, x1, h, z0, z1) => {
            const y0 = -HH, y1 = -HH + h;
            [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].forEach(([x, z], i, arr) => {
                const [nx, nz] = arr[(i + 1) % 4];
                seg(x, y0, z, nx, y0, nz); seg(x, y1, z, nx, y1, nz); seg(x, y0, z, x, y1, z);
            });
            // 楼层线
            for (let y = y0 + 0.6; y < y1; y += 0.6) { seg(x0, y, z0, x1, y, z0); const xi = Math.abs(x0) < Math.abs(x1) ? x0 : x1; seg(xi, y, z0, xi, y, z1); }
        };
        const BR = P.util.rng(5);
        for (const side of [-1, 1]) {
            let z = 0.5;
            while (z < DEPTH) {
                const d = 1.6 + BR() * 2.6, h = 1.8 + BR() * 4.5, w = 1.4 + BR() * 2.2, gap = 0.4 + BR() * 1.2;
                const xa = side * (HW + 0.3 + BR() * 0.4), xb = xa + side * w;
                box(Math.min(xa, xb), Math.max(xa, xb), h, z, z + d);
                z += d + gap;
            }
        }
        const geo = new T.BufferGeometry();
        geo.setAttribute('position', new T.BufferAttribute(new Float32Array(verts), 3));
        const mat = new T.ShaderMaterial({
            transparent: true, depthWrite: false, blending: T.AdditiveBlending,
            uniforms: { uT: { value: 0 }, uA: { value: new T.Vector3(...linear('#8ea6b8')) }, uB: { value: new T.Vector3(...linear('#e6e4e2')) }, uScroll: { value: 0 }, uPulse: { value: 0 } },
            vertexShader: `
uniform float uScroll; varying float vZ; varying float vRing;
void main() {
    vec3 p = position;
    vZ = -p.z;
    vRing = fract((vZ - uScroll) / 3.0);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`,
            fragmentShader: `
uniform vec3 uA; uniform vec3 uB; uniform float uPulse; varying float vZ; varying float vRing;
void main() {
    float fade = exp(-vZ * 0.05) * smoothstep(0.0, 1.5, vZ);
    float band = smoothstep(0.9, 1.0, vRing);
    vec3 col = mix(uA * 0.4, uB, band * 0.7) * fade * (0.7 + band * (1.4 + uPulse * 2.0));
    gl_FragColor = vec4(col, 1.0);
}`
        });
        const lines = new T.LineSegments(geo, mat);
        scene.add(lines);
        [geo, mat].forEach(eng.track);
        const bg = new eng.Pass(`
uniform vec3 uCol;
void main() { vec2 d = vUv - 0.5; gl_FragColor = vec4(uCol * (1.0 - dot(d, d) * 1.4), 1.0); }`, { uCol: { value: new T.Vector3() } });

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const impact = f.audio.impact;
                bg.set({ uCol: linear('#0a0810') }).render(out);
                camera.aspect = W / H;
                camera.updateProjectionMatrix();
                const v = f.entry.variant;
                const sway = 0.25 + 0.1 * v;
                // 整镜镜头慢慢往后退，吊牌跟着退向走廊深处
                const back = prog(lt, 0.3, Math.max(3, f.entry.end - f.entry.start) * 0.75, ease.inOutSine); // 吊牌三秒内就退到走廊深处，之后停在远处
                camera.position.set(Math.sin(t * 0.21) * sway, -0.3 + Math.cos(t * 0.17) * sway * 0.4, 1.8 + back * 3.2);
                camera.lookAt(Math.sin(t * 0.13) * 0.4, -0.1, -20);
                camera.rotation.z += Math.sin(t * 0.11) * 0.04 + (v === 2 ? 0.12 : 0);
                mat.uniforms.uScroll.value = t * 1.6;
                mat.uniforms.uPulse.value = impact;
                eng.render3d(scene, camera, out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 走廊尽头：粉色发光方门 + 门前一个小小的发光人影（要奔向的那个人）
                {
                    const vx = W * 0.5, vy = H * 0.5, pw = W * 0.045, ph = H * 0.12;
                    const pulse = 0.75 + 0.25 * Math.sin(t * 2.4) + f.audio.impact * 0.4;
                    b.save(); b.shadowColor = rgba('pink', 1); b.shadowBlur = 24;
                    b.strokeStyle = rgba('pink', 0.9 * pulse); b.lineWidth = 2.5; b.strokeRect(vx - pw / 2, vy - ph / 2, pw, ph);
                    b.restore();
                    const g = b.createRadialGradient(vx, vy, 0, vx, vy, W * 0.08); g.addColorStop(0, rgba('pink', 0.35 * pulse)); g.addColorStop(1, rgba('pink', 0));
                    b.fillStyle = g; b.fillRect(vx - W * 0.08, vy - W * 0.08, W * 0.16, W * 0.16);
                    const sf = ctx.art?.standFull?.ready ? P.util.figure(ctx, eng, 'standFull', 'full', P.util.FULL) : null;
                    if (sf?.art) {
                        const fh = H * 0.15, fw = fh * sf.art.w / sf.art.h;
                        P.util.neonFigure(a, b, eng, sf, vx - fw / 2, vy + ph / 2 - fh + H * 0.01, fw, fh, { fill: 0.2 });
                    }
                }
                const line = f.line;
                const k = prog(lt, 0.1, 0.7, ease.outCubic);
                // 吊在长廊里的指示牌：青框黑底，上面一条粉色编号条，里面是这句词
                const sw = W * 0.44, sh = H * 0.2;
                const sx = W / 2 - sw / 2 + Math.sin(t * 0.21) * -8, sy = H * 0.2 + (1 - k) * -40;
                a.save();
                a.globalAlpha = k;
                { const sk = 1.08 - back * 0.63; a.translate(W / 2, H * 0.46); a.scale(sk, sk); a.translate(-W / 2, -H * 0.46); }
                a.strokeStyle = rgba('bone', 0.35); a.lineWidth = 1;
                a.beginPath(); a.moveTo(sx + sw * 0.2, 0); a.lineTo(sx + sw * 0.2, sy); a.moveTo(sx + sw * 0.8, 0); a.lineTo(sx + sw * 0.8, sy); a.stroke();
                a.fillStyle = 'rgba(92,92,102,0.9)'; a.fillRect(sx, sy, sw, sh);
                // 玻璃感：上亮下暗的竖向渐变 + 很淡的扫描线，四角四颗铆钉
                {
                    const gg = a.createLinearGradient(0, sy, 0, sy + sh); gg.addColorStop(0, 'rgba(255,255,255,0.07)'); gg.addColorStop(0.45, 'rgba(255,255,255,0)'); gg.addColorStop(1, 'rgba(0,0,0,0.22)');
                    a.fillStyle = gg; a.fillRect(sx, sy, sw, sh);
                    a.fillStyle = 'rgba(0,0,0,0.07)'; for (let y = sy + 20; y < sy + sh; y += 4) a.fillRect(sx, y, sw, 1);
                    a.fillStyle = rgba('bone', 0.55); for (const [px, py] of [[sx + 8, sy + 26], [sx + sw - 8, sy + 26], [sx + 8, sy + sh - 8], [sx + sw - 8, sy + sh - 8]]) { a.beginPath(); a.arc(px, py, 2.2, 0, Math.PI * 2); a.fill(); }
                }
                a.strokeStyle = rgba('bone', 0.85); a.lineWidth = 3; a.strokeRect(sx, sy, sw, sh);
                a.fillStyle = rgba('pink', 0.95); a.fillRect(sx, sy, sw, 18);
                a.font = font('mono', 11, 700); a.fillStyle = '#16060c';
                a.fillText(`SECTOR ${String(f.entry.index).padStart(2, '0')}  //  ${line ? 'NOW PASSING' : 'INTERLUDE'}`, sx + 10, sy + 13);
                a.textAlign = 'right'; a.fillText('→ ' + hud.timecode(t), sx + sw - 10, sy + 13); a.textAlign = 'left';
                if (line) {
                    const upper = isLatin(line.fullText);
                    // 英文长句像字牌那样拆两排；按 typeWords 实际排出来的宽度量，免得出框
                    const ws = wordsOf(line);
                    const rows = upper && ws.length > 3 ? P.util.splitRows(a, line, 100, 'display', upper).filter(r => r.length) : [ws];
                    const size = P.util.rowsFit(a, rows, sw - 48, rows.length > 1 ? sh * 0.3 : sh * 0.42, 'display', upper);
                    const cy0 = sy + 18 + (sh - 18) * 0.5 + size * 0.36 - (rows.length - 1) * size * 0.52;
                    rows.forEach((r, i) => P.util.typeWords(a, r, t, W / 2, cy0 + i * size * 1.04, { size, align: 'center', fill: rgba('bone', 1), outline: 'rgba(230,226,236,0.45)', upper }));
                    // 牌子底边一条青色进度细条：这句唱到哪儿了（加在叠加层，带一点光）
                    const lp = clamp((t - line.startTime) / Math.max(0.1, line.endTime - line.startTime));
                    b.fillStyle = rgba('cyan', 0.8 * k); b.fillRect(sx + 3, sy + sh - 6, (sw - 6) * lp, 3);
                } else {
                    const title = String(f.track.title || '').replace(/\.[a-z0-9]{2,4}$/i, '');
                    const size = fit(a, title, 'serif', 400, sw - 48, sh * 0.36, 20, 'italic');
                    a.font = font('serif', size, 400, 'italic'); a.fillStyle = rgba('pink', 0.95); a.textAlign = 'center';
                    a.fillText(title, W / 2, sy + 18 + (sh - 18) * 0.5 + size * 0.35);
                    const remain = Math.max(0, (f.next?.startTime ?? f.entry.end) - t);
                    a.font = font('mono', 12, 500); a.fillStyle = rgba('bone', 0.5);
                    a.fillText(`NEXT LINE IN ${remain.toFixed(1)} S`, W / 2, sy + sh + 22);
                    a.textAlign = 'left';
                }
                a.restore();
                // 长廊里奔跑的 Nova（插画在才画）
                if (ctx.art?.runFull?.ready) {
                    const run = P.util.figure(ctx, eng, 'runFull', 'full', P.util.FULL).art;
                    if (run) {
                        const h = H * 0.42, w = h * run.w / run.h;
                        const bob = Math.abs(Math.sin(t * 5.2)) * H * 0.012, rx = W * 0.14 - (1 - k) * 80, ry = H * 0.88 - h - bob;
                        // 地板上的倒影：上下翻转、压扁、很淡，跟着人一起颠
                        a.save(); a.beginPath(); a.rect(0, H * 0.88, W, H * 0.055); a.clip(); a.globalAlpha = 0.16 * k; a.translate(rx, H * 0.88 + bob * 0.5); a.scale(1, -0.32); // 只留脚下一小截，别压到左下角的字
                        a.drawImage(run.canvas, 0, -h, w, h); a.restore();
                        // 跑动残影：身后两道发光的淡影（叠加层），带一点青光
                        [[0.16, 0.3], [0.32, 0.12]].forEach(([dx, al]) => {
                            b.globalAlpha = al * k; b.drawImage(run.canvas, rx + w * dx, ry + H * 0.005, w, h);
                            if (run.tinted) { const p = run.pad * w / run.w; b.globalAlpha = al * k * 1.5; b.drawImage(run.tinted, rx + w * dx - p, ry - p, w + p * 2, h + p * 2); }
                        });
                        b.globalAlpha = 1;
                        P.util.drawCel(a, null, run, rx, ry, w, h, { glow: 0.6, tint: '#9fe8ff', alpha: k });
                    }
                }
                P.util.plateFrame(a, f, W, H, { tag: 'TRANSIT CORRIDOR', accent: 'cyan' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.4 });
                return { bloom: 0.7, halation: 0.15, ca: 0.25 + impact, vignette: 0.5 };
            }
        };
    });

    /* ───────────── 雪落鼻尖 snowtouch（侧脸仰头，一片雪花停在鼻尖；左上两行小字，关键词粉色） ───────────── */

    // 线稿手 → 实心剪影：四分之一分辨率上做一次形态学闭运算（先胀后缩，把指缝以外的开口合上），再把围住的洞灌满
    const handFill = (src) => {
        const w = Math.max(2, Math.round(src.width / 4)), h = Math.max(2, Math.round(src.height / 4)), n = w * h, R = 6;
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(src, 0, 0, w, h);
        const d = g.getImageData(0, 0, w, h), px = d.data;
        let m = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) m[i] = px[i * 4 + 3] > 90 ? 1 : 0;
        const pass = (src2, grow, horiz) => { const o = new Uint8Array(n); for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { let v = grow ? 0 : 1; for (let k = -R; k <= R; k += 1) { const xx = horiz ? x + k : x, yy = horiz ? y : y + k; const s2 = xx < 0 || yy < 0 || xx >= w || yy >= h ? 0 : src2[yy * w + xx]; if (grow ? s2 : !s2) { v = grow ? 1 : 0; break; } } o[y * w + x] = v; } return o; };
        m = pass(pass(pass(pass(m, true, true), true, false), false, true), false, false);
        const out = new Uint8Array(n), q = new Int32Array(n); let qh = 0, qt = 0;
        const push = (i) => { if (!m[i] && !out[i]) { out[i] = 1; q[qt++] = i; } };
        for (let x = 0; x < w; x += 1) { push(x); push((h - 1) * w + x); }
        for (let y = 0; y < h; y += 1) { push(y * w); push(y * w + w - 1); }
        while (qh < qt) { const i = q[qh++], x = i % w; if (x > 0) push(i - 1); if (x < w - 1) push(i + 1); if (i >= w) push(i - w); if (i < n - w) push(i + w); }
        let inside = 0;
        for (let i = 0; i < n; i += 1) { const on = !out[i]; inside += on; px[i * 4] = 255; px[i * 4 + 1] = 246; px[i * 4 + 2] = 250; px[i * 4 + 3] = on ? 255 : 0; }
        if (inside > n * 0.6 || inside < n * 0.03) return null; // 灌漏了或者没灌进去：宁可不填
        g.putImageData(d, 0, 0);
        return c;
    };

    P.register('snowtouch', (ctx) => {
        let handSprite = null;
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT;
float flake(vec2 px, float size, float speed, float seed) {
    vec2 q = px / size;
    q.y -= uT * speed;
    q.x += sin(q.y * 0.6 + seed) * 0.3;
    vec2 cell = floor(q);
    vec2 f = fract(q) - 0.5;
    float h = hash12(cell + seed);
    vec2 o = vec2(hash12(cell + seed + 3.1), hash12(cell + seed + 9.7)) - 0.5;
    return step(0.8, h) * smoothstep(0.06, 0.0, length(f - o * 0.6));
}
void main() {
    vec2 px = fragPx();
    vec3 col = mix(vec3(0.012, 0.012, 0.03), vec3(0.003, 0.003, 0.01), vUv.y);
    float s = flake(px, 120.0, 0.25, 1.0) * 0.4 + flake(px, 70.0, 0.4, 5.0) * 0.6;
    col += vec3(0.85, 0.9, 1.0) * s * 0.5;
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 } });
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({ uT: t }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 星形小雪花（六根细枝，带小叉），慢慢飘、慢慢转
                {
                    const R = P.util.rng(77 + f.entry.index);
                    b.lineCap = 'round';
                    for (let i = 0; i < 16; i += 1) {
                        const sx = W * (0.06 + 0.88 * R()), sy0 = H * R(), sp = 6 + 10 * R(), r = H * (0.007 + 0.011 * R()), al = 0.35 + 0.45 * R(), rs = (R() - 0.5) * 0.6;
                        const sy = (sy0 + lt * sp) % (H * 1.05), x0 = sx + Math.sin(lt * 0.4 + i) * 8;
                        const pink = i % 7 === 3;
                        b.strokeStyle = pink ? rgba('pink', al) : `rgba(228,232,244,${al})`; b.lineWidth = 1;
                        b.save(); b.translate(x0, sy); b.rotate(lt * rs + i);
                        b.beginPath();
                        for (let k = 0; k < 6; k += 1) {
                            const c = Math.cos(k * Math.PI / 3), s2 = Math.sin(k * Math.PI / 3);
                            b.moveTo(0, 0); b.lineTo(c * r, s2 * r);
                            const mx = c * r * 0.6, my = s2 * r * 0.6, q = r * 0.3;
                            b.moveTo(mx, my); b.lineTo(mx + Math.cos(k * Math.PI / 3 + 0.7) * q, my + Math.sin(k * Math.PI / 3 + 0.7) * q);
                            b.moveTo(mx, my); b.lineTo(mx + Math.cos(k * Math.PI / 3 - 0.7) * q, my + Math.sin(k * Math.PI / 3 - 0.7) * q);
                        }
                        b.stroke(); b.restore();
                    }
                }
                const has = ctx.art?.touchSnow?.ready;
                const fig = has ? P.util.figure(ctx, eng, 'touchSnow', 'bust', P.util.BUST) : P.util.figure(ctx, eng, 'bustSide', 'bust', P.util.BUST);
                const art = fig.art;
                if (art) {
                    const push = prog(lt, 0, Math.max(4, f.entry.end - f.entry.start), ease.inOutSine);
                    const hands = ctx.art?.handsReach;
                    const h = H * ((hands?.ready ? 0.94 : 1.02) + 0.05 * push), w = h * art.w / art.h;
                    // 有手的插画时：Nova 挪到左边、面朝右，手从右边伸过来
                    const x = (hands?.ready ? W * 0.47 - w * 0.8 : W * 0.97 - w) + (1 - prog(lt, 0, 1, ease.outCubic)) * 40, y = H - h + H * 0.03;
                    P.util.drawCel(a, b, art, x, y, w, h, { glow: 0.55, tint: '#bfe8ff', alpha: prog(lt, 0, 0.8) });
                    if (has) {
                        // 鼻尖那片雪：一点青白闪光（插画里雪花大约在 0.79, 0.43）
                        const box = fig.rec.box || [0, 0, 1, 1];
                        const u = (0.79 - box[0]) / (box[2] - box[0]), v = (0.43 - box[1]) / (box[3] - box[1]);
                        const sx = x + w * u, sy = y + h * v;
                        const tw = 0.6 + 0.4 * Math.sin(t * 3.1) + f.audio.impact * 0.6;
                        const g = b.createRadialGradient(sx, sy, 0, sx, sy, 40 * tw);
                        g.addColorStop(0, rgba('bone', 0.9)); g.addColorStop(0.25, rgba('cyan', 0.45)); g.addColorStop(1, rgba('cyan', 0));
                        b.fillStyle = g; b.beginPath(); b.arc(sx, sy, 40 * tw, 0, Math.PI * 2); b.fill();
                        // 冬夜呼气：嘴边（约 0.83, 0.495）
                        E.breath(b, x + w * (0.83 - box[0]) / (box[2] - box[0]), y + h * (0.495 - box[1]) / (box[3] - box[1]), h, t);
                        if (hands?.ready) {
                            // 一只手从右边伸进来，指尖慢慢靠近鼻尖那片雪，停在差一点的地方（取手的插画右半边）
                            const im = hands.img, cx0 = im.width * 0.5, cw = im.width * 0.5, ch = im.height * 0.5, cy0 = im.height * 0.25;
                            const hw = W * 0.42, hh = hw * ch / cw;
                            const near = prog(lt, 0.2, Math.max(3, (f.entry.end - f.entry.start) * 0.7), ease.outCubic);
                            const tipX = sx + 26 + (1 - near) * W * 0.2, tipY = sy + 6;
                            const hx = tipX - hw * 0.02, hy = tipY - hh * ((im.height * 0.477 - cy0) / ch);
                            // 手的插画皮肤是透明的（只有线），在夜里改成白色发光线稿；袖口照原色画
                            const cut = 0.68, al = prog(lt, 0, 0.8);
                            // 白色发光手和它的柔光只算一次（滤镜+阴影每帧现算要几十毫秒），之后每帧只贴图
                            const sc = eng.size.scale, pad = 24, sw = hw * cut, key = `${sw.toFixed(1)}x${hh.toFixed(1)}@${sc.toFixed(3)}`;
                            if (handSprite?.key !== key || handSprite.im !== im) {
                                const mk = (fx, twice, glow) => {
                                    const c = document.createElement('canvas');
                                    c.width = Math.ceil((sw + pad * 2) * sc); c.height = Math.ceil((hh + pad * 2) * sc);
                                    const g = c.getContext('2d');
                                    g.setTransform(sc, 0, 0, sc, pad * sc, pad * sc); g.filter = fx;
                                    if (glow) { g.shadowColor = 'rgba(255,150,200,0.9)'; g.shadowBlur = 14; }
                                    for (let n = twice ? 2 : 1; n > 0; n -= 1) g.drawImage(im, cx0, cy0, cw * cut, ch, 0, 0, sw, hh);
                                    return c;
                                };
                                handSprite = { key, im, line: mk('brightness(0) invert(1)', true, true), soft: mk('brightness(0) invert(1) blur(2px)', false, false) };
                                handSprite.fill = handFill(handSprite.line);
                                // 手心的两层柔光也先烤好（每帧现做 blur 滤镜一帧要二三十毫秒）
                                const soften = (src, px) => {
                                    if (!src) return null;
                                    const c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
                                    const g = c.getContext('2d'); g.filter = `blur(${(px * sc).toFixed(2)}px)`; g.drawImage(src, 0, 0, c.width, c.height);
                                    return c;
                                };
                                handSprite.fillSoft = soften(handSprite.fill, 3.5); handSprite.fillGlow = soften(handSprite.fill, 10);
                            }
                            // 手心整块慢慢亮成白
                            const lit = prog(lt, 0.3, 1.6, ease.inOutSine);
                            if (handSprite.fill && lit > 0) {
                                a.save(); a.globalAlpha = al * lit * 0.78; a.drawImage(handSprite.fillSoft, hx - pad, hy - pad, sw + pad * 2, hh + pad * 2);
                                a.globalAlpha = al * lit * 0.45; a.drawImage(im, cx0, cy0, cw * cut, ch, hx, hy, sw, hh); a.restore(); // 手里的指节线淡淡留着
                                b.save(); b.globalAlpha = al * lit * 0.35; b.drawImage(handSprite.fillGlow, hx - pad, hy - pad, sw + pad * 2, hh + pad * 2); b.restore();
                            }
                            a.save(); a.globalAlpha = al; a.drawImage(handSprite.line, hx - pad, hy - pad, sw + pad * 2, hh + pad * 2); a.restore();
                            b.save(); b.globalAlpha = al * 0.8; b.drawImage(handSprite.soft, hx - pad, hy - pad, sw + pad * 2, hh + pad * 2); b.restore();
                            a.save(); a.globalAlpha = al;
                            a.drawImage(im, cx0 + cw * cut, cy0, cw * (1 - cut), ch, hx + hw * cut, hy, hw * (1 - cut), hh);
                            a.restore();
                            // 碰到的那一下：手轻轻一颤留下残影，一圈亮屑从鼻尖炸开
                            const Tn = Math.max(3, (f.entry.end - f.entry.start) * 0.7), age = lt - (0.2 + 0.632 * (Tn - 0.2));
                            if (age > 0 && age < 1.2) {
                                const jt = Math.exp(-age * 5);
                                a.save(); a.globalAlpha = 0.4 * jt; a.drawImage(handSprite.line, hx - pad + Math.sin(age * 60) * 6 * jt + 5 * jt, hy - pad - 3 * jt, sw + pad * 2, hh + pad * 2); a.restore();
                                const RB = P.util.rng(41);
                                for (let j = 0; j < 16; j += 1) {
                                    const an = RB() * Math.PI * 2, sp = 120 + RB() * 220, d = sp * (1 - Math.exp(-age * 3)) * 0.8, al2 = (1 - age / 1.2) ** 1.5, px = sx + Math.cos(an) * d, py = sy + Math.sin(an) * d + age * age * 30, r = 2 + RB() * 3;
                                    b.fillStyle = rgba(j % 3 ? 'cyan' : 'pink', al2); b.beginPath(); b.arc(px, py, r, 0, Math.PI * 2); b.fill();
                                    if (j % 4 === 0) { b.strokeStyle = rgba('bone', al2 * 0.8); b.lineWidth = 1; b.beginPath(); b.moveTo(px - r * 3, py); b.lineTo(px + r * 3, py); b.moveTo(px, py - r * 3); b.lineTo(px, py + r * 3); b.stroke(); }
                                }
                                const fl = b.createRadialGradient(sx, sy, 0, sx, sy, 90); fl.addColorStop(0, `rgba(255,255,255,${0.7 * jt})`); fl.addColorStop(1, 'rgba(160,230,255,0)'); b.fillStyle = fl; b.fillRect(sx - 90, sy - 90, 180, 180);
                            }
                            // 指尖碰到雪：一圈圈细光环往外扩，几粒冰屑闪
                            if (near > 0.9) {
                                const cx = sx, k0 = (near - 0.9) * 10;
                                b.lineWidth = 1.6;
                                for (let j = 0; j < 2; j += 1) {
                                    const ph = (lt * 0.6 + j * 0.5) % 1;
                                    b.strokeStyle = rgba('cyan', 0.95 * k0 * (1 - ph) ** 1.5); b.beginPath(); b.arc(cx, sy, 14 + ph * 70, 0, Math.PI * 2); b.stroke();
                                }
                                for (let j = 0; j < 5; j += 1) {
                                    const an = j * 1.26 + 0.4, ph = (lt * 0.45 + j * 0.2) % 1, r = 18 + ph * 50;
                                    b.fillStyle = rgba('bone', 0.8 * k0 * Math.sin(ph * Math.PI));
                                    b.beginPath(); b.arc(cx + Math.cos(an) * r, sy + Math.sin(an) * r - ph * 10, 1.9, 0, Math.PI * 2); b.fill();
                                }
                            }
                        }
                    }
                }
                // 远处几颗粉色星
                const R = P.util.rng(f.entry.index * 3 + 11);
                for (let i = 0; i < 7; i += 1) {
                    const sx = W * R() * 0.55, sy = H * (0.1 + R() * 0.8), r = 1.2 + R() * 2;
                    b.fillStyle = rgba(i % 3 ? 'bone' : 'pink', 0.5 + 0.5 * Math.sin(t * (1 + R()) + i));
                    b.beginPath(); b.arc(sx, sy, r, 0, Math.PI * 2); b.fill();
                }
                const line = f.line;
                if (line) {
                    const k = P.util.lineIn(f, line);
                    const upper = isLatin(line.fullText);
                    const words = wordsOf(line);
                    const key = keyWord(line);
                    a.save(); a.globalAlpha = k;
                    const size = Math.round(H * 0.034);
                    const rows = P.util.splitRows(a, line, size, 'sans', upper);
                    rows.forEach((r, i) => {
                        let px = ctx.art?.handsReach?.ready && ctx.art?.touchSnow?.ready ? W * 0.6 : W * 0.07;
                        r.forEach((w) => {
                            a.font = font('sans', size, 700);
                            const s = display(w.text, false);
                            const on = P.util.sung(w, t);
                            const kw = words[key];
                            const isKey = !!kw && w.start === kw.start && w.text === kw.text;
                            a.fillStyle = rgba(isKey ? 'pink' : 'bone', 0.25 + 0.75 * on);
                            a.fillText(s, px, H * 0.25 + i * size * 1.5);
                            px += a.measureText(s).width;
                        });
                    });
                    a.restore();
                }
                P.util.plateFrame(a, f, W, H, { tag: 'FIRST SNOW  //  NOSE CONTACT', accent: 'pink' });
                // 切走前半秒整屏提成灰白
                const toCut = f.entry.end - t, fl = toCut < 0.6 ? 1 - Math.max(0, toCut) / 0.6 : 0;
                if (fl > 0) { a.fillStyle = `rgba(196,196,202,${0.6 * fl * fl})`; a.fillRect(0, 0, W, H); }
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.3 });
                return { bloom: 0.5, halation: 0.03, vignette: 0.6, threshold: 1.0 };
            }
        };
    });
})(window);
