/*
 * 映画（mv）舞台的分镜库（三）：示波器（scope）、雪花（snowflake）、湖面（lake）等；胶片塔（cards）在 mv-plates-film.js，雪落鼻尖（snowtouch）在 mv-plates-corridor.js。
 * 约定同 mv-plates.js。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    const { clamp, ease, prog, rgba, font, hud, wordsOf, fit, isLatin, linear } = E;
    const { keyWord, translationOf, display, fitStr, roundRect, sung, expressionOf } = P.util;

    // 最多两行，字号自适应
    const wrapTwo = (g, text, maxW, maxSize) => {
        for (let size = maxSize; size >= 24; size -= 2) {
            g.font = font('sans', size, 850);
            if (g.measureText(text).width <= maxW) return { size, rows: [text] };
            const rows = E.wrap(g, text, maxW);
            if (rows.length <= 2) return { size, rows };
        }
        g.font = font('sans', 24, 850);
        const rows = E.wrap(g, text, maxW);
        return { size: 24, rows: rows.length > 2 ? [rows[0], fitStr(g, rows.slice(1).join(''), maxW)] : rows };
    };

    /* ───────────── 示波器 scope ───────────── */

    P.register('scope', (ctx) => {
        const { eng } = ctx;
        const trail = { list: [], at: 0 };
        const bg = new eng.Pass(`
uniform vec4 uBox;
void main() {
    vec2 px = fragPx();
    // 框外近黑；框里是一块微微发蓝的示波器屏，细网格只在屏里
    vec2 lo = uBox.xy, hi = uBox.zw;
    float inside = step(lo.x, px.x) * step(px.x, hi.x) * step(lo.y, px.y) * step(px.y, hi.y);
    vec3 col = vec3(0.006, 0.007, 0.011);
    vec2 q = (px - lo) / (hi - lo);
    vec3 scr = mix(vec3(0.011, 0.016, 0.03), vec3(0.006, 0.009, 0.017), length(q - 0.5) * 1.2);
    vec2 g = 21.0 - abs(mod(px - lo, 42.0) - 21.0);
    scr += vec3(0.004, 0.007, 0.011) * pxLine(min(g.x, g.y), 1.0);
    col = mix(col, scr, inside);
    // 屏幕边缘一圈很淡的外发光
    vec2 dd = max(lo - px, px - hi);
    float out_ = length(max(dd, 0.0));
    col += vec3(0.004, 0.007, 0.012) * exp(-out_ * 0.12) * (1.0 - inside);
    gl_FragColor = vec4(col, 1.0);
}`, { uBox: { value: new eng.T.Vector4() } });
        const smooth = new Float32Array(96);
        let lastT = null;
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const x0 = W * 0.1, x1 = W * 0.9, cy = H * 0.5, amp = H * 0.2;
                bg.set({ uBox: [x0, cy - amp * 1.6, x1, cy + amp * 1.6] }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const open = prog(lt, 0, 0.8, ease.outCubic);
                const dur = Math.max(2, f.entry.end - f.entry.start);
                // 段尾 1.6 秒：波形收成一条白亮的横线，切到下一镜
                const collapse = prog(lt, dur - 1.6, dur - 0.5, ease.inOutSine);
                // 然后像老 CRT 关机：亮线从两头往中间缩成一个亮点，屏幕一起暗下去
                const crt = prog(lt, dur - 0.55, dur - 0.12, ease.inCubic);
                // 框
                a.strokeStyle = 'rgba(150,175,210,0.42)'; a.lineWidth = 1;
                a.strokeRect(x0, cy - amp * 1.6, (x1 - x0), amp * 3.2);
                hud.ticks(a, x0, cy + amp * 1.6, x1, 60, 5, rgba('bone', 0.25));
                hud.rule(a, x0, cy, x1, rgba('bone', 0.12));
                // 频谱当波形：按位置混几个正弦，静音时是一条平线
                const spec = f.audio.spectrum || [];
                const dt = lastT === null ? 0 : Math.abs(t - lastT);
                lastT = t;
                const n = smooth.length;
                for (let i = 0; i < n; i += 1) {
                    const v = spec.length ? Number(spec[Math.floor(i / n * spec.length * 0.7)]) || 0 : 0;
                    smooth[i] += (v - smooth[i]) * (dt > 0.5 || dt === 0 ? 1 : 1 - Math.exp(-dt * 12));
                }
                const pts = [];
                const steps = 360;
                for (let s = 0; s <= steps; s += 1) {
                    const u = s / steps;
                    const env = Math.sin(Math.PI * u);
                    let y = 0;
                    for (let k = 0; k < 6; k += 1) {
                        const m = smooth[Math.min(n - 1, k * 12 + 2)] || 0;
                        y += Math.sin(u * (6 + k * 9) * Math.PI + t * (2 + k) + k) * m / (1 + k * 0.4);
                    }
                    y = y * 0.6 + Math.sin(u * 14 + t * 1.3) * 0.04;
                    // 没有频谱（静音或拿不到数据）时用一条缓慢呼吸的长正弦，别成一条死线
                    if (!spec.length || f.audio.power < 0.02) y += (Math.sin(u * 7 * Math.PI - t * 1.4) * 0.26 + Math.sin(u * 11.3 * Math.PI + t * 0.9 + 1.7) * 0.12 + Math.sin(u * 3.1 * Math.PI - t * 0.5) * 0.1) * (0.8 + 0.2 * Math.sin(t * 0.7));
                    y *= 1 - collapse;
                    pts.push([W / 2 + (x0 + (x1 - x0) * u * open - W / 2) * (1 - crt * 0.985), cy - y * amp * env]);
                }
                // 荧光余辉：留几帧前的波形，越旧越淡（示波器屏的拖影）
                if (t - (trail.at || 0) > 0.07 || t < trail.at) { trail.list.unshift(pts); trail.list.length = Math.min(trail.list.length, 5); trail.at = t; }
                b.lineWidth = 1.5;
                trail.list.forEach((q, j) => { if (!j) return; b.strokeStyle = rgba('cyan', 0.28 * (1 - j / 5) * (1 - collapse)); b.beginPath(); q.forEach(([x, y], k) => (k ? b.lineTo(x, y) : b.moveTo(x, y))); b.stroke(); });
                // 扫描亮点：沿着波形从左往右跑
                const hp = pts[Math.floor(((t * 0.45) % 1) * (pts.length - 1))];
                if (hp && collapse < 0.5) { const g = b.createRadialGradient(hp[0], hp[1], 0, hp[0], hp[1], 16); g.addColorStop(0, 'rgba(235,255,255,0.95)'); g.addColorStop(1, rgba('cyan', 0)); b.fillStyle = g; b.fillRect(hp[0] - 16, hp[1] - 16, 32, 32); }
                b.lineWidth = 2.5 + collapse * 6; b.strokeStyle = collapse > 0.5 ? `rgba(255,240,250,${0.6 + collapse * 0.4})` : rgba('cyan', 0.95);
                b.beginPath(); pts.forEach(([x, y], i) => (i ? b.lineTo(x, y) : b.moveTo(x, y))); b.stroke();
                // 绯红李萨如曲线：x、y 按 3:2 振荡，相位慢慢漂，形状在竖 8 字、交叉椭圆和 X 之间来回变
                const lw = (x1 - x0) * 0.1 * (1 - collapse) * (1 + f.audio.impact * 0.15), lh = amp * 0.5 * (1 - collapse), ph = t * 0.55;
                b.strokeStyle = 'rgba(232,58,104,0.9)'; b.lineWidth = 1.8;
                b.beginPath();
                for (let i = 0; i <= 360; i += 1) {
                    const u = i / 360 * Math.PI * 2, px = W / 2 + Math.sin(3 * u + ph) * lw, py = cy + Math.sin(2 * u) * lh;
                    if (i) b.lineTo(px, py); else b.moveTo(px, py);
                }
                b.stroke();
                // 框内细网格 + 框顶的一排小字
                a.strokeStyle = rgba('cyan', 0.08); a.lineWidth = 1;
                for (let gx = 1; gx < 8; gx += 1) { const xx = x0 + (x1 - x0) * gx / 8; a.beginPath(); a.moveTo(xx, cy - amp * 1.6); a.lineTo(xx, cy + amp * 1.6); a.stroke(); }
                for (let gy = 1; gy < 4; gy += 1) { const yy = cy - amp * 1.6 + amp * 3.2 * gy / 4; a.beginPath(); a.moveTo(x0, yy); a.lineTo(x1, yy); a.stroke(); }
                hud.label(a, `CH1: NOVA (PINK)  ·  CH2: VOICE (CYAN)  ·  10ms/DIV  ·  ${(40 + f.audio.power * 20).toFixed(0)}mV`, Math.max(x0, W * 0.17), cy - amp * 1.6 - 14, { size: 10, colour: rgba('cyan', 0.75) });
                hud.label(a, `${f.entry.kind === 'interlude' ? 'INTERLUDE' : String(f.entry.kind).toUpperCase()}  ·  ${hud.timecode(t)}  ·  F 9.9Hz`, x1, cy - amp * 1.6 - 14, { size: 10, align: 'right', colour: rgba('bone', 0.5) });
                // 框内底部一行衬线斜体引文
                let line = f.line;
                // 间奏里没有正在唱的句子：引上一句唱过的词，像回声
                let echo = false;
                if (!line) { for (const l of (f.lines || [])) if (l.startTime < t) line = l; echo = !!line; }
                const nextL = (f.lines || []).find(l => l.startTime > t);
                if (nextL && !f.line) hud.label(a, `NEXT SIGNAL IN ${(nextL.startTime - t).toFixed(1)}s`, x1, cy + amp * 1.6 + 30, { size: 10, align: 'right', colour: rgba('pink', 0.8) });
                a.textAlign = 'center';
                const q = line ? `“${line.fullText}”` : `“${f.track.title || ''}”`;
                const size = fit(a, q, 'serif', 400, (x1 - x0) * 0.8, 24, 14, 'italic');
                a.font = font('serif', size, 400, 'italic');
                a.fillStyle = rgba('bone', (echo ? 0.6 : 0.75) * (line && !echo ? prog(t, line.startTime - 0.3, line.startTime + 0.3) : 1) * (1 - collapse));
                a.fillText(q, W / 2, cy + amp * 1.6 - 22);
                const off = Math.max(crt, prog(collapse, 0.6, 1)); // 线一收平，屏幕框和网格就先黑掉，只剩那条亮线
                if (off > 0) { a.fillStyle = `rgba(0,0,0,${0.85 * off})`; a.fillRect(0, 0, W, H); }
                if (crt > 0) {
                    const r = 10 + 50 * crt, g = b.createRadialGradient(W / 2, cy, 0, W / 2, cy, r); g.addColorStop(0, `rgba(255,255,255,${crt})`); g.addColorStop(0.25, `rgba(200,240,255,${0.6 * crt})`); g.addColorStop(1, 'rgba(120,200,255,0)');
                    b.fillStyle = g; b.fillRect(W / 2 - r, cy - r, r * 2, r * 2);
                }
                P.util.plateFrame(a, f, W, H, { tag: 'HARMONIC OSCILLOSCOPE', accent: 'pink' });
                a.textAlign = 'left';
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.8 });
                return { bloom: 0.55, ca: 0.15, vignette: 0.5, threshold: 1.0, halation: 0 };
            }
        };
    });

    /* ───────────── 雪花 snowflake（青粉两色的分形枝从中心长出来，左边小字 + 巨字一个个填满） ───────────── */

    // 一根主枝：沿途两侧长小枝，小枝再长一层；返回线段（按离中心的距离排好，好逐段画出来）
    const flakeSegments = (seed) => {
        const R = P.util.rng(seed);
        const segs = [];
        const grow = (x, y, ang, len, depth, d0) => {
            const x1 = x + Math.cos(ang) * len, y1 = y + Math.sin(ang) * len;
            segs.push({ x0: x, y0: y, x1, y1, d0, d1: d0 + len, depth });
            if (depth >= 3) return;
            const n = depth === 0 ? 4 : 2;
            for (let i = 1; i <= n; i += 1) {
                const u = i / (n + 1) + (R() - 0.5) * 0.08;
                const bx = x + (x1 - x) * u, by = y + (y1 - y) * u;
                const spread = 0.9 + (R() - 0.5) * 0.3;
                const l = len * (0.42 - depth * 0.06) * (1 - u * 0.5) * (0.85 + R() * 0.3);
                grow(bx, by, ang + spread, l, depth + 1, d0 + len * u);
                grow(bx, by, ang - spread, l, depth + 1, d0 + len * u);
            }
        };
        grow(0, 0, 0, 1, 0, 0);
        return segs.sort((p, q) => p.d0 - q.d0);
    };

    P.register('snowflake', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
void main() {
    vec2 px = fragPx();
    // 这一镜是纯黑底，只有贴边一圈细红框：不铺网格
    vec3 col = vec3(0.006, 0.005, 0.009);
    gl_FragColor = vec4(col, 1.0);
}`, {});
        let cache = { key: null, segs: null };
        const CURL = 0.5;
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({}).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                if (cache.key !== f.entry.index) cache = { key: f.entry.index, segs: flakeSegments(1000 + f.entry.index * 7) };
                const cx = W * 0.7, cy = H * 0.5, rad = H * 0.44;
                const dur = Math.max(3, f.entry.end - f.entry.start);
                // 雪花大约一秒半就从中心长满，之后才慢慢转起来
                const g = prog(lt, 0.1, Math.min(dur * 0.5, 1.9), ease.outCubic) * 1.25;
                const rot = t * 0.02 + prog(lt, 1.9, Math.max(2.5, dur), ease.inCubic) * 0.5;
                const tips = []; let tipsN = 0;
                b.lineCap = 'round';
                for (let arm = 0; arm < 6; arm += 1) {
                    const c = arm % 2 ? 'pink' : 'cyan';
                    const ang = rot + arm * Math.PI / 3 - Math.PI / 2;
                    const ca = Math.cos(ang), sa = Math.sin(ang);
                    b.strokeStyle = rgba(c, 0.95);
                    // 越往外越往一边卷
                    const pt = (x, y) => { const r = Math.hypot(x, y), cw = Math.cos(CURL * r), sw = Math.sin(CURL * r), X = x * cw - y * sw, Y = x * sw + y * cw; return [cx + (X * ca - Y * sa) * rad, cy + (X * sa + Y * ca) * rad]; };
                    cache.segs.forEach((sg) => {
                        if (sg.d0 > g) return;
                        const u = Math.min(1, (g - sg.d0) / Math.max(0.001, sg.d1 - sg.d0));
                        const ex = sg.x0 + (sg.x1 - sg.x0) * u, ey = sg.y0 + (sg.y1 - sg.y0) * u;
                        b.lineWidth = Math.max(0.8, 2.2 - sg.depth * 0.55);
                        b.beginPath();
                        const n = sg.depth ? 1 : 6;
                        for (let j = 0; j <= n; j += 1) { const [px, py] = pt(sg.x0 + (ex - sg.x0) * j / n, sg.y0 + (ey - sg.y0) * j / n); if (j) b.lineTo(px, py); else b.moveTo(px, py); }
                        b.stroke();
                        if (u < 1 && tipsN < 90) { tips[tipsN++] = pt(ex, ey); }
                    });
                    // 长完以后，一颗光点沿主枝从中心往外跑（每 2 秒一趟）
                    const q = (t * 0.5 + arm * 0.08) % 1;
                    if (g >= 1.2) { const qq = q * 0.95, ang2 = ang + CURL * qq; tips[tipsN++] = [cx + Math.cos(ang2) * qq * rad, cy + Math.sin(ang2) * qq * rad, 1 - q]; }
                }
                // 正在长的枝尖亮一点（结晶的生长前沿）
                for (let n = 0; n < tipsN; n += 1) {
                    const [x, y, al = 1] = tips[n], gr = b.createRadialGradient(x, y, 0, x, y, 7);
                    gr.addColorStop(0, `rgba(255,255,255,${0.9 * al})`); gr.addColorStop(1, 'rgba(200,230,255,0)');
                    b.fillStyle = gr; b.fillRect(x - 7, y - 7, 14, 14);
                }
                b.fillStyle = rgba('bone', 1); b.beginPath(); b.arc(cx, cy, 4 + f.audio.impact * 6, 0, Math.PI * 2); b.fill();
                const line = f.line;
                if (line) {
                    const k = P.util.lineIn(f, line);
                    const upper = isLatin(line.fullText);
                    const words = wordsOf(line);
                    void words;
                    const { pre, big } = labelAndWord(line);
                    const x = W * 0.035;
                    a.save();
                    a.globalAlpha = k;
                    a.font = font('mono', 13, 700);
                    a.fillStyle = rgba('cyan', 0.9);
                    if (pre) a.fillText(fitStr(a, display(pre, true), W * 0.5), x + 4, H * 0.38);
                    const bigText = big.map(w => display(w.text, upper)).join('');
                    const size = fit(a, bigText, 'display', 900, W * 0.5, H * 0.3, 40);
                    P.util.typeWords(a, big, t, x, H * 0.38 + size * 0.95, { size, fill: rgba('bone', 1), outline: rgba('bone', 0.4), upper });
                    a.font = font('display', size, 900);
                    const tw = a.measureText(bigText).width;
                    a.restore();
                    // 雪花枝条在字的位置淡掉（叠加层擦出一块柔边），伸到字后面的枝不再盖住没唱到的空心字
                    b.save(); b.globalCompositeOperation = 'destination-out'; b.translate(x + tw / 2, H * 0.38 + size * 0.55); b.scale(tw * 0.72, size * 0.9);
                    const er = b.createRadialGradient(0, 0, 0, 0, 0, 1); er.addColorStop(0, `rgba(0,0,0,${0.95 * k})`); er.addColorStop(0.78, `rgba(0,0,0,${0.85 * k})`); er.addColorStop(1, 'rgba(0,0,0,0)');
                    b.fillStyle = er; b.beginPath(); b.arc(0, 0, 1, 0, Math.PI * 2); b.fill(); b.restore();
                }
                // 贴边细红框，顶边中间留一小段缺口放刻度字
                const fi = Math.round(Math.min(W, H) * 0.032);
                a.strokeStyle = 'rgba(224,58,98,0.85)'; a.lineWidth = 1.2;
                a.beginPath();
                a.moveTo(W / 2 - 60, fi); a.lineTo(fi, fi); a.lineTo(fi, H - fi); a.lineTo(W - fi, H - fi); a.lineTo(W - fi, fi); a.lineTo(W / 2 + 60, fi);
                a.stroke();
                hud.label(a, 'GROWTH  //  ' + hud.timecode(t), W / 2, fi + 3, { size: 9, align: 'center', colour: 'rgba(214,52,92,0.7)' });
                P.util.plateFrame(a, f, W, H, { tag: 'CRYSTAL GROWTH', accent: 'cyan' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.2 });
                return { bloom: 0.6, halation: 0.05, ca: 0.25 + f.audio.impact, vignette: 0.55, threshold: 0.9 };
            }
        };
    });

    /* ───────────── 湖面 lake（平涂全身站在夜湖上，倒影、涟漪、两侧枝丫剪影、身后空心大字） ───────────── */

    // 左上「小字一行 + 巨字」：关键词之前的词做小字，关键词起做巨字（中文取最后几个字）
    const labelAndWord = (line, { wide = false } = {}) => {
        const upper = isLatin(line.fullText);
        const words = wordsOf(line);
        let key = keyWord(line);
        if (key < 0) key = 0;
        if (!upper) {
            // 中文：从后往前取，大字至少 4 个字、最多 8 个字（短句整句都做大字）
            let n = 0, k = words.length;
            while (k > 0 && n + [...(words[k - 1].text || '').trim()].length <= 8) { n += [...(words[k - 1].text || '').trim()].length; k -= 1; }
            if (n < 4 && k > 0) k -= 1;
            key = [...line.fullText.replace(/\s/g, '')].length <= 8 ? 0 : k;
        }
        if (upper && !wide) {
            // 英文：整句做小标签，只把重词（太短就带上下一个词）放大
            const n = (words[key]?.core || words[key]?.text || '').length < 4 && words[key + 1] ? 2 : 1;
            return { upper, pre: words.map(w => w.text).join('').trim(), big: words.slice(key, key + n) };
        }
        return { upper, pre: words.slice(0, key).map(w => w.text).join('').trim(), big: words.slice(key) };
    };

    P.register('lake', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT; uniform float uHorizon; uniform vec2 uStar;
void main() {
    vec2 px = fragPx();
    float hy = uHorizon;
    vec3 col = mix(vec3(0.012, 0.016, 0.04), vec3(0.003, 0.004, 0.012), smoothstep(hy, 0.0, px.y));
    if (px.y > hy) {
        float d = (px.y - hy) / (uRes.y / uScale - hy);
        col = mix(vec3(0.01, 0.016, 0.036), vec3(0.004, 0.006, 0.016), d);
        // 平静的暗水：只有很淡的大块微光慢慢晃（不画密密的横纹）
        float n = fbm(vec2(px.x * 0.003, px.y * 0.022 / (0.2 + d) - uT * 0.12));
        col += vec3(0.016, 0.028, 0.06) * smoothstep(0.5, 0.85, n) * (1.0 - d * 0.7);
        // 星星在水里的倒影
        float rx = abs(px.x - uStar.x);
        col += vec3(0.4, 0.6, 1.0) * exp(-rx * rx / 30.0) * exp(-(px.y - hy) / 160.0) * 0.12 * (0.6 + 0.4 * sin(px.y * 0.5 - uT * 3.0));
    }
    // 远处一线地平线和远山
    float hill = hy - 18.0 - 14.0 * sin(px.x * 0.004 + 1.3) - 8.0 * sin(px.x * 0.011);
    col = mix(col, vec3(0.006, 0.008, 0.02), step(hill, px.y) * step(px.y, hy));
    col += vec3(0.2, 0.32, 0.55) * exp(-pow((px.y - hy) / 1.2, 2.0)) * 0.25;
    vec2 sc = floor(px / 3.0);
    col += vec3(0.7) * step(0.999, hash12(sc)) * step(px.y, hill) * 0.5;
    // 一颗亮星
    float r = length(px - uStar);
    col += vec3(0.7, 0.85, 1.0) * (exp(-r * r / 18.0) * 2.0 + exp(-r / 40.0) * 0.08);
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uHorizon: { value: 500 }, uStar: { value: new eng.T.Vector2() } });
        const branches = (c, x, y, ang, len, depth, R) => {
            const x1 = x + Math.cos(ang) * len, y1 = y + Math.sin(ang) * len;
            c.lineWidth = Math.max(0.8, depth * 1.5);
            c.beginPath(); c.moveTo(x, y); c.lineTo(x1, y1); c.stroke();
            if (depth <= 0) return;
            branches(c, x1, y1, ang - 0.35 - R() * 0.3, len * (0.62 + R() * 0.15), depth - 1, R);
            branches(c, x1, y1, ang + 0.3 + R() * 0.3, len * (0.55 + R() * 0.15), depth - 1, R);
        };
        let ripples = [];
        let lastBeat = -1;
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                // 变体 1 且有「飞起」插画：SOAR 版（人物腾空、腰间一圈光环、粉色空心字）
                const soar = f.entry.variant === 1 && ctx.art?.flyFull?.ready;
                const hy = H * 0.5;
                const star = [W * 0.84, H * 0.22];
                bg.set({ uT: t, uHorizon: hy, uStar: star }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const line = f.line;
                const k = line ? P.util.lineIn(f, line) : prog(lt, 0, 1);
                // 两侧枝丫剪影（很暗，几乎融进夜色）
                a.save(); a.strokeStyle = 'rgba(12,16,30,0.9)'; a.lineCap = 'round';
                branches(a, -20, H * 0.05, 0.25, W * 0.12, 6, P.util.rng(77));
                branches(a, W + 20, H * 0.02, Math.PI - 0.3, W * 0.11, 6, P.util.rng(91));
                a.restore();
                const cx = W * 0.5, fy = H * 0.74;
                // 水面上的同心圆：几圈静的 + 每拍荡开一圈
                for (let i = 1; i <= 6; i += 1) {
                    const r = W * (0.045 + 0.075 * (i - 1) + 0.012 * (i - 1) * (i - 1));
                    b.strokeStyle = rgba('cyan', 0.5 - i * 0.06); b.lineWidth = 1.2;
                    b.beginPath(); b.ellipse(cx, fy, r, r * 0.16, 0, 0, Math.PI * 2); b.stroke();
                }
                const beat = Math.floor(t / 1.6);
                if (beat !== lastBeat) { ripples.push(t); lastBeat = beat; }
                ripples = ripples.filter(r0 => t - r0 < 5 && t >= r0);
                ripples.forEach((r0) => {
                    const u = (t - r0) / 5;
                    const r = 30 + u * W * 0.45;
                    b.strokeStyle = rgba('cyan', 0.5 * (1 - u)); b.lineWidth = 1.5;
                    b.beginPath(); b.ellipse(cx, fy, r, r * 0.16, 0, 0, Math.PI * 2); b.stroke();
                });
                // 水面上慢慢飘起来的光点（像萤火），飘高了就淡掉
                for (let i = 0; i < 16; i += 1) {
                    const h = Math.sin(i * 91.7) * 43758.5, rx = h - Math.floor(h), sp = 0.05 + rx * 0.05;
                    const q = (t * sp + i * 0.37) % 1, x = W * (0.1 + ((rx * 7.3) % 1) * 0.8) + Math.sin(t * 0.7 + i) * 14;
                    const y = H * (0.86 - (0.86 - 0.32) * q * (0.5 + rx * 0.5)), al = Math.sin(q * Math.PI) * (0.5 + 0.5 * Math.sin(t * 3 + i * 2));
                    const g = b.createRadialGradient(x, y, 0, x, y, 7);
                    g.addColorStop(0, `rgba(220,245,255,${0.8 * al})`); g.addColorStop(0.3, `rgba(126,200,255,${0.3 * al})`); g.addColorStop(1, 'rgba(126,200,255,0)');
                    b.fillStyle = g; b.fillRect(x - 7, y - 7, 14, 14);
                }
                // 人物
                const fig = soar ? P.util.figure(ctx, eng, 'flyFull', 'full', P.util.FULL) : P.util.figure(ctx, eng, 'standFull', 'full', P.util.FULL);
                const art = fig.art;
                if (art) {
                    const fh = H * (soar ? 0.5 : 0.38), fw = fh * art.w / art.h;
                    const lift = soar ? H * 0.06 + Math.sin(t * 0.9) * 8 + (1 - prog(lt, 0, 2.5, ease.outCubic)) * H * 0.1 : 0;
                    const fx = cx - fw / 2, top = fy - fh - lift;
                    // 飞起这一句快结束时，人从脚往上化成粉色光点飘散
                    const ds = soar ? prog(t, f.entry.end - 1.3, f.entry.end - 0.3, ease.inOutSine) : 0;
                    if (soar) {
                        // 腰间光环：后半在人物后面，前半在前面
                        const ry = top + fh * 0.5, rr = fw * 0.95;
                        b.strokeStyle = rgba('cyan', 0.85 * (1 - ds)); b.lineWidth = 2;
                        b.beginPath(); b.ellipse(cx, ry, rr, rr * 0.2, 0, Math.PI, Math.PI * 2); b.stroke();
                    }
                    // 倒影
                    a.save(); a.globalAlpha = (soar ? 0.12 : 0.22) * (1 - ds);
                    const slices = 40, rh = fh * 0.6;
                    for (let i = 0; i < slices; i += 1) {
                        const sy = art.canvas.height * (1 - (i + 1) / slices), sh = art.canvas.height / slices;
                        const off = Math.sin(t * 2 + i * 0.6) * (1 + i * 0.12);
                        a.save(); a.translate(fx + off, fy + lift * 0.5 + rh * i / slices); a.scale(1, -1);
                        a.drawImage(art.canvas, 0, sy, art.canvas.width, sh, 0, -rh / slices, fw, rh / slices);
                        a.restore();
                    }
                    a.restore();
                    const fa = prog(lt, 0, 0.8);
                    if (ds > 0) { const cy0 = top + fh * (1 - ds) + 2; for (const g of [a, b]) { g.save(); g.beginPath(); g.rect(0, 0, W, cy0); g.clip(); } }
                    if (ds < 1 && !P.util.neonFigure(a, b, eng, fig, fx, top, fw, fh, { alpha: fa, fill: 0.32, tint: soar ? '#ff9cc8' : '#9fe8ff' })) {
                        P.util.drawCel(a, b, art, fx, top, fw, fh, { glow: 0.6, tint: soar ? '#ff9cc8' : '#9fe8ff', alpha: fa });
                    }
                    if (ds > 0) {
                        a.restore(); b.restore();
                        if (!art.dust) { // 只在人物不透明处取点，取一次
                            const c = art.canvas, g = c.getContext('2d'), d = g.getImageData(0, 0, c.width, c.height).data, pts = [];
                            for (let n = 0; n < 8000 && pts.length < 1100; n += 1) { const u = Math.random(), v = Math.random(); if (d[((v * c.height | 0) * c.width + (u * c.width | 0)) * 4 + 3] > 140) pts.push([u, v, Math.random(), Math.random()]); }
                            art.dust = pts;
                        }
                        const cut = 1 - ds;
                        b.strokeStyle = `rgba(255,170,215,${0.7 * (1 - ds)})`; b.lineWidth = 1.5; b.beginPath(); b.moveTo(fx + fw * 0.1, top + fh * cut); b.lineTo(fx + fw * 0.9, top + fh * cut); b.stroke();
                        art.dust.forEach(([u, v, r1, r2]) => {
                            const q = clamp((v - cut) / 0.3); if (q <= 0 || q >= 1) return;
                            const x = fx + u * fw + (r1 - 0.5) * W * 0.1 * q + Math.sin(t * 3 + r2 * 9) * 4 * q, y = top + v * fh - H * (0.06 + r2 * 0.14) * q;
                            const al = Math.min(1, (1 - q) * (0.7 + r1 * 0.6)), sz = 1.4 + r2 * 2.4;
                            b.fillStyle = r1 > 0.8 ? `rgba(160,235,255,${al})` : `rgba(255,${150 + r2 * 80 | 0},210,${al})`; b.fillRect(x - sz / 2, y - sz / 2, sz, sz);
                        });
                    }
                    if (soar) {
                        const ry = top + fh * 0.5, rr = fw * 0.95;
                        b.strokeStyle = rgba('cyan', 0.95 * (1 - ds)); b.lineWidth = 2.5;
                        b.beginPath(); b.ellipse(cx, ry, rr, rr * 0.2, 0, 0, Math.PI); b.stroke();
                    }
                }
                // 站着这一句快结束时，脚下水面一圈青色光线贴着水面往两边炸开（紧接着闪白、飞起）
                if (!soar) {
                    const bk = prog(t, f.entry.end - 0.9, f.entry.end - 0.05, ease.outCubic);
                    if (bk > 0) {
                        b.lineWidth = 1.4; const RL = P.util.rng(19);
                        for (let i = 0; i < 18; i += 1) { const an = (RL() - 0.5) * Math.PI * 0.5 + (i % 2 ? Math.PI : 0), L = W * (0.08 + RL() * 0.22) * bk, ox = Math.cos(an), oy = Math.sin(an) * 0.12;
                            const g = b.createLinearGradient(cx, fy, cx + ox * L, fy + oy * L); g.addColorStop(0, rgba('cyan', 0.9 * (1 - bk * 0.4))); g.addColorStop(1, rgba('cyan', 0));
                            b.strokeStyle = g; b.beginPath(); b.moveTo(cx + ox * L * 0.15, fy + oy * L * 0.15); b.lineTo(cx + ox * L, fy + oy * L); b.stroke(); }
                        b.strokeStyle = rgba('cyan', 0.7 * (1 - bk)); b.beginPath(); b.ellipse(cx, fy, W * 0.2 * bk, H * 0.025 * bk, 0, 0, Math.PI * 2); b.stroke();
                    }
                }
                // 左上：小字 + 空心巨字（唱到的字填上颜色）
                if (line) {
                    const { upper, pre, big } = labelAndWord(line);
                    const x = W * 0.035, y0 = H * 0.25;
                    a.save(); a.globalAlpha = k;
                    a.font = font('mono', 12, 700); a.fillStyle = rgba(soar ? 'pink' : 'bone', 0.8);
                    if (pre) a.fillText(fitStr(a, display(pre, true), W * 0.5), x + 3, y0);
                    const text = big.map(w => display(w.text, upper)).join('');
                    const size = fit(a, text, 'display', 900, Math.min(W * 0.5, W * 0.48 - H * (soar ? 0.17 : 0.12) - x), H * 0.13, 30); // 右边停在人物头发前
                    // 湖面的巨字是空心的（只有一圈描边），唱到的字也只是描边变亮、里面透一点
                    const col = soar ? 'pink' : '#7090c6'; // 夜色里原来的灰蓝几乎看不见，提亮一档
                    P.util.typeWords(a, big, t, x, y0 + size * 0.95, { size, fill: soar ? rgba('pink', 0.95) : rgba('bone', 0.96), outline: rgba(col, soar ? 0.6 : 0.62), upper, pop: false });
                    // 唱到的字再描一圈亮边（描边才是这一镜的字）
                    let sungTo = 0;
                    big.forEach((w) => { if (t >= w.start - 0.03) sungTo += E.graphemes(display(w.text, upper)).length; });
                    if (sungTo) {
                        const gs = E.graphemes(text).slice(0, sungTo).join('');
                        a.font = font('display', size, 900); a.lineJoin = 'round';
                        const st = rgba(soar ? 'pink' : '#c4d9f8', 0.95), lw = Math.max(1.2, size * 0.022), sk = Math.round(Math.hypot(a.getTransform().a, a.getTransform().b) * 4) / 4 || 1;
                        let gx = x;
                        for (const g of E.graphemes(gs)) { const wd = a.measureText(g).width; if (g.trim()) { const o = P.util.hollow(g, a.font, wd, size, st, sk, lw); a.drawImage(o, gx - o.pad, y0 + size * 0.95 - o.base, o.w, o.h); } gx += wd; }
                    }
                    a.restore();
                }
                hud.label(a, `SURFACE DEPTH  ${(12 + f.audio.power * 3).toFixed(1)} M  //  MIRROR LAKE`, W * 0.965, H * 0.86, { size: 9, align: 'right', colour: rgba('bone', 0.35) });
                P.util.plateFrame(a, f, W, H, { tag: soar ? 'ASCENSION' : 'STILL WATER', accent: soar ? 'pink' : 'cyan' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.4 });
                return { bloom: 0.55, halation: 0.03, vignette: 0.7, threshold: 1.0 };
            }
        };
    });

    /* ───────────── 星海 cloudsea（灰色云海 + 中间一颗爆亮的星，左下小字 + 巨字） ───────────── */

    P.register('cloudsea', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT; uniform float uHorizon; uniform vec2 uStar; uniform float uFlare; uniform float uDark; uniform float uRoll;
void main() {
    float Hh = uRes.y / uScale, Ww = uRes.x / uScale;
    vec2 cc = vec2(Ww, Hh) * 0.5, px = fragPx() - cc;
    px = cc + vec2(cos(uRoll) * px.x - sin(uRoll) * px.y, sin(uRoll) * px.x + cos(uRoll) * px.y) * (1.0 - abs(uRoll) * 0.15); // 镜头横滚：整个世界绕画面中心转
    float hy = uHorizon;
    // 天空：上灰下更亮，接近雾灰
    vec3 col = mix(vec3(0.16, 0.16, 0.17), vec3(0.06, 0.06, 0.065), smoothstep(hy, 0.0, px.y));
    if (px.y > hy) {
        // 透视云海：越近越大，起伏的云头受光、背面发暗
        float z = 120.0 / max(px.y - hy, 0.5);
        vec2 q = vec2((px.x - Ww * 0.5) * z / 320.0, z + uT * 0.05) * 2.2;
        float n = fbm(q);
        float m = fbm(q * 2.3 + vec2(n * 1.2, 0.0));
        float n2 = fbm(q + vec2(0.0, 0.05));
        // 云海是平灰底上稀疏的小云头，不是满屏条纹
        float ridge = smoothstep(0.48, 0.86, n * 0.65 + m * 0.45);
        // 朝光的一面亮：用沿视线方向的差分当坡度
        float slope = clamp((n - n2) * 14.0, -1.0, 1.0);
        ridge = clamp(ridge * (0.75 + 0.5 * slope), 0.0, 1.0);
        float dist = clamp((px.y - hy) / (Hh - hy), 0.0, 1.0);
        vec3 lo = mix(vec3(0.125, 0.125, 0.13), vec3(0.02, 0.02, 0.026), uDark), hi = vec3(0.34, 0.34, 0.36);
        float under = smoothstep(0.0, 0.6, -slope) * smoothstep(0.3, 0.6, n * 0.65 + m * 0.45);
        col = mix(lo, hi, ridge * (0.45 + 0.55 * (1.0 - dist)));
        col *= 1.0 - under * 0.45;
        col = mix(col, vec3(0.15, 0.15, 0.16), exp(-(px.y - hy) / 70.0) * 0.92); // 远处云头糊进地平线的雾里
        // 场景是线性色，经 gamma 后压暗要狠一点才看得出
        col *= 1.0 - uDark * (0.72 + dist * 0.2);
        col += vec3(0.5, 0.5, 0.54) * uDark * pow(ridge, 3.0) * 0.12 * (1.0 - dist);
    } else {
        col = mix(col, vec3(0.15, 0.15, 0.16), exp(-(hy - px.y) / 26.0) * 0.9);
        col *= 1.0 - uDark * 0.88;
    }
    // 星：核 + 光晕 + 水平拉丝
    vec2 d = px - uStar;
    float r = length(d);
    // 这里的星是一团粉白的菱形柔光，十字芒很短
    vec3 starCol = vec3(1.0, 0.82, 0.94);
    float dm = abs(d.x) * 0.8 + abs(d.y) * 1.1;
    col += starCol * (exp(-r * r / (40.0 * uFlare)) * 6.0 + exp(-dm / (34.0 * uFlare)) * 0.9 + exp(-r / 200.0) * 0.1 * (1.0 - uDark));
    col += vec3(0.9, 0.5, 0.75) * exp(-dm / (90.0 * uFlare)) * 0.32;
    col += starCol * exp(-abs(d.y) / 2.0) * exp(-abs(d.x) / (110.0 * uFlare)) * 0.9;
    col += starCol * exp(-abs(d.x) / 2.5) * exp(-abs(d.y) / (55.0 * uFlare)) * 0.5;
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uHorizon: { value: 300 }, uStar: { value: new eng.T.Vector2() }, uFlare: { value: 1 }, uDark: { value: 0 }, uRoll: { value: 0 } });
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const v = f.entry.variant;
                const dur = Math.max(3, f.entry.end - f.entry.start);
                const star = [W * 0.5, H * (v === 1 ? 0.56 : 0.64)];
                // 飞向星的小 Nova 落进星里那一下，星芒猛地涨一下
                const dive = prog(lt, dur * 0.3, dur * 0.72, ease.inCubic), hit = v === 1 ? clamp(1 - Math.abs(lt - dur * 0.72) / 0.5) : 0;
                const flare = 0.8 + f.audio.impact * 0.8 + Math.sin(t * 1.7) * 0.08 + prog(lt, 0, 0.6) * 0.2 + hit * 0.9;
                // 后半镜头大幅横滚
                const roll = -prog(lt, dur * 0.65, dur, ease.inOutSine) * 0.36;
                bg.set({ uT: t, uHorizon: H * (v === 1 ? 0.28 : 0.2), uStar: star, uFlare: flare * 1.25 * (1 + 1.6 * prog(lt, f.entry.end - f.entry.start - 1.8, f.entry.end - f.entry.start - 0.05, ease.inCubic)), uDark: v === 1 ? 1 : prog(lt, 0.6, 2.4, ease.inOutSine) * 0.85, uRoll: roll }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 画布层跟着一起转：着色器里是把屏幕点反着转去取世界，这里世界正着转 -roll
                const zs = 1 / (1 - Math.abs(roll) * 0.15), world = (g) => { g.translate(W / 2, H / 2); g.rotate(-roll); g.scale(zs, zs); g.translate(-W / 2, -H / 2); };
                a.save(); b.save(); world(a); world(b);
                // 星光穿过云缝的光束：几道很淡的长楔形，慢慢转，重拍时亮一下
                b.save(); b.translate(star[0], star[1]);
                for (let r = 0; r < 9; r += 1) {
                    const an = r * 0.7 + Math.sin(t * 0.08 + r) * 0.25 + t * 0.02, L = W * (0.45 + 0.25 * Math.sin(r * 3.1)), wd = 0.018 + 0.012 * Math.sin(r * 1.7);
                    const gr = b.createLinearGradient(0, 0, Math.cos(an) * L, Math.sin(an) * L);
                    gr.addColorStop(0, `rgba(255,220,240,${0.1 + f.audio.impact * 0.12})`); gr.addColorStop(1, 'rgba(255,220,240,0)');
                    b.fillStyle = gr; b.beginPath(); b.moveTo(0, 0);
                    b.lineTo(Math.cos(an - wd) * L, Math.sin(an - wd) * L); b.lineTo(Math.cos(an + wd) * L, Math.sin(an + wd) * L); b.fill();
                }
                b.restore();
                // 变体 1：一个很小的 Nova 从左上方朝星飞下去，越飞越小，落进星里
                if (v === 1 && ctx.art?.flyFull?.ready && dive < 1) {
                    const art = P.util.figure(ctx, eng, 'flyFull', 'full', P.util.FULL).art;
                    if (art) {
                        const h = H * (0.15 - 0.12 * dive), w = h * art.w / art.h;
                        const cx = star[0] + W * 0.15 * (1 - dive) - Math.sin(dive * 3) * W * 0.02, cy = star[1] - H * 0.36 * (1 - dive);
                        P.util.drawCel(a, b, art, cx - w / 2, cy - h * 0.6, w, h, { glow: 0.8, tint: '#ffd2e4', alpha: 1 - prog(dive, 0.85, 1) });
                        if (dive > 0) { // 身后一道粉白尾迹
                            const gr = b.createLinearGradient(cx, cy, cx + W * 0.05, cy - H * 0.12); gr.addColorStop(0, 'rgba(255,200,230,0.5)'); gr.addColorStop(1, 'rgba(255,200,230,0)');
                            b.strokeStyle = gr; b.lineWidth = 2; b.beginPath(); b.moveTo(cx, cy); b.lineTo(cx + W * 0.05 * dive + 6, cy - H * 0.12 * dive - 10); b.stroke();
                        }
                    }
                }
                a.restore(); b.restore();
                const line = f.line;
                if (line) {
                    const k = P.util.lineIn(f, line);
                    const { upper, pre, big } = labelAndWord(line);
                    const x = W * 0.035, y0 = H * 0.62; // 大字整行停在播放条上方
                    a.save(); a.globalAlpha = k;
                    a.font = font('mono', 12, 700); a.fillStyle = rgba('cyan', 0.85);
                    if (pre) a.fillText(fitStr(a, display(pre, true), W * 0.5), x + 3, y0);
                    const text = big.map(w => display(w.text, upper)).join('');
                    // 字收在星的左边（星在正中），身后垫一层很淡的暗雾，免得没唱到的空心字被星光吃掉
                    const size = fit(a, text, 'display', 900, W * 0.38, H * 0.12, 30);
                    const sg = a.createRadialGradient(x + W * 0.2, y0 + size * 0.6, 0, x + W * 0.2, y0 + size * 0.6, W * 0.3);
                    sg.addColorStop(0, 'rgba(8,8,12,0.38)'); sg.addColorStop(1, 'rgba(8,8,12,0)');
                    a.fillStyle = sg; a.fillRect(0, y0 - W * 0.3, W * 0.55, W * 0.6);
                    P.util.typeWords(a, big, t, x, y0 + size * 0.95, { size, fill: rgba('bone', 1), outline: 'rgba(228,230,238,0.6)', upper });
                    a.restore();
                }
                P.util.plateFrame(a, f, W, H, { tag: 'STARRY OCEAN', accent: 'pink' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.3 });
                return { bloom: v === 1 ? 0.6 : 0.8, halation: 0.05, vignette: v === 1 ? 0.75 : 0.5, threshold: 0.9, grain: 0.6 };
            }
        };
    });

    /* ───────────── 冬夜城 city（整幅学院城夜景，Nova 站在左下，右上衬线斜体两行） ───────────── */

    P.register('city', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
void main() { gl_FragColor = vec4(0.01, 0.014, 0.04, 1.0); }`, {});
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({}).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const city = ctx.art?.city;
                if (city?.ready) {
                    // 慢慢横移 + 推近
                    const img = city.img;
                    const k = prog(lt, 0, Math.max(4, f.entry.end - f.entry.start), ease.inOutSine);
                    const sc = Math.max(W / img.width, H / img.height) * (1.08 + 0.05 * k);
                    const w = img.width * sc, h = img.height * sc;
                    const ox = (W - w) * (0.15 + 0.7 * k), oy = H - h;
                    // 城更暗更沉：楼体压成深藏青、反差拉开，只有窗灯是亮的（压暗版和窗灯光晕各烤一次）
                    if (!city.graded) {
                        const cw = Math.min(1920, img.width), ch = Math.round(cw * img.height / img.width);
                        const g0 = document.createElement('canvas'); g0.width = cw; g0.height = ch;
                        const gg = g0.getContext('2d', { willReadFrequently: true });
                        gg.filter = 'brightness(0.6) contrast(1.25) saturate(1.12)'; gg.drawImage(img, 0, 0, cw, ch); gg.filter = 'none';
                        const src = document.createElement('canvas'); src.width = cw; src.height = ch;
                        const sg = src.getContext('2d', { willReadFrequently: true }); sg.drawImage(img, 0, 0, cw, ch);
                        const id = sg.getImageData(0, 0, cw, ch), d = id.data;
                        for (let i = 0; i < d.length; i += 4) { // 只留暖色亮窗
                            const r = d[i], gr = d[i + 1], bl = d[i + 2], warm = r > 170 && gr > 120 && r - bl > 60;
                            if (!warm) d[i + 3] = 0;
                        }
                        sg.putImageData(id, 0, 0);
                        const li = document.createElement('canvas'); li.width = cw; li.height = ch;
                        const lg = li.getContext('2d'); lg.filter = 'blur(5px)'; lg.drawImage(src, 0, 0); lg.filter = 'none'; lg.drawImage(src, 0, 0);
                        city.graded = g0; city.lights = li;
                    }
                    a.drawImage(city.graded, ox, oy, w, h);
                    b.save(); b.globalAlpha = 0.5 + 0.08 * Math.sin(t * 0.9); b.drawImage(city.lights, ox, oy, w, h); b.restore();
                    // 天文台望远镜口打出一道很淡的光束，慢慢扫过夜空
                    const tx = ox + w * 0.6626, ty = oy + h * 0.714, an = -0.85 + Math.sin(t * 0.25) * 0.18, L = W * 0.9, sp = 0.05;
                    const gb = b.createLinearGradient(tx, ty, tx + Math.cos(an) * L, ty + Math.sin(an) * L);
                    gb.addColorStop(0, rgba('gold', 0.2)); gb.addColorStop(0.5, rgba('gold', 0.05)); gb.addColorStop(1, rgba('gold', 0));
                    b.fillStyle = gb; b.beginPath(); b.moveTo(tx, ty);
                    b.lineTo(tx + Math.cos(an - sp) * L, ty + Math.sin(an - sp) * L); b.lineTo(tx + Math.cos(an + sp) * L, ty + Math.sin(an + sp) * L); b.fill();
                    // 压暗一层夜色，让窗灯更突出
                    a.fillStyle = 'rgba(4,8,30,0.16)'; a.fillRect(0, 0, W, H);
                    // 后半镜：一颗粉色的星从天文台后面慢慢升起来，身后拖一道淡淡的光痕
                    const rs = prog(lt, Math.max(4, f.entry.end - f.entry.start) * 0.62, Math.max(4, f.entry.end - f.entry.start), ease.outCubic);
                    if (rs > 0) {
                        const px = tx + W * 0.01 + rs * W * 0.03, py = ty - H * 0.03 - rs * H * 0.36, fl = prog(rs, 0, 0.25) * (0.85 + 0.15 * Math.sin(t * 3));
                        const tr = b.createLinearGradient(px, py, px - W * 0.03 * rs, ty - H * 0.03); tr.addColorStop(0, rgba('pink', 0.35 * fl)); tr.addColorStop(1, rgba('pink', 0));
                        b.strokeStyle = tr; b.lineWidth = 3; b.beginPath(); b.moveTo(px, py); b.lineTo(px - W * 0.03 * rs, ty - H * 0.03); b.stroke();
                        const gs = b.createRadialGradient(px, py, 0, px, py, H * 0.06); gs.addColorStop(0, `rgba(255,240,248,${fl})`); gs.addColorStop(0.15, rgba('pink', 0.8 * fl)); gs.addColorStop(1, rgba('pink', 0));
                        b.fillStyle = gs; b.fillRect(px - H * 0.06, py - H * 0.06, H * 0.12, H * 0.12);
                        const L = H * (0.05 + 0.02 * f.audio.impact); b.strokeStyle = `rgba(255,215,235,${0.8 * fl})`; b.lineWidth = 1.2;
                        b.beginPath(); b.moveTo(px - L, py); b.lineTo(px + L, py); b.moveTo(px, py - L * 0.7); b.lineTo(px, py + L * 0.7); b.stroke();
                    }
                    // 远处窗灯闪一闪
                    const R = P.util.rng(f.entry.index * 5 + 1);
                    for (let i = 0; i < 14; i += 1) {
                        const x = W * R(), y = H * (0.55 + R() * 0.35);
                        const tw = Math.max(0, Math.sin(t * (0.8 + R() * 1.5) + R() * 9));
                        const g = b.createRadialGradient(x, y, 0, x, y, 14);
                        g.addColorStop(0, rgba('gold', 0.5 * tw)); g.addColorStop(1, rgba('gold', 0));
                        b.fillStyle = g; b.fillRect(x - 14, y - 14, 28, 28);
                    }
                }
                // 夜里在下的细雪：远处小点慢慢落，近处几片大的失焦雪花
                {
                    const R = P.util.rng(907);
                    for (let i = 0; i < 70; i += 1) {
                        const near = i >= 62, sp = near ? 0.09 + 0.05 * R() : 0.025 + 0.035 * R(), x0 = R(), ph = R(), r = near ? 9 + 9 * R() : 1 + 1.5 * R();
                        const u = (ph + t * sp) % 1, x = W * ((x0 + Math.sin(t * 0.5 + i) * 0.01 + u * 0.05) % 1), y = H * (u * 1.1 - 0.05);
                        if (near) { const g = b.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, rgba('bone', 0.32)); g.addColorStop(1, rgba('bone', 0)); b.fillStyle = g; } else b.fillStyle = rgba('bone', 0.8);
                        b.beginPath(); b.arc(x, y, r, 0, Math.PI * 2); b.fill();
                    }
                }
                // 天上一颗十字星
                const sx = W * 0.82, sy = H * 0.3, st = 0.6 + 0.4 * Math.sin(t * 1.3) + f.audio.impact;
                b.strokeStyle = rgba('bone', 0.9); b.lineWidth = 1.5;
                b.beginPath(); b.moveTo(sx - 16 * st, sy); b.lineTo(sx + 16 * st, sy); b.moveTo(sx, sy - 16 * st); b.lineTo(sx, sy + 16 * st); b.stroke();
                const g2 = b.createRadialGradient(sx, sy, 0, sx, sy, 18); g2.addColorStop(0, rgba('bone', 1)); g2.addColorStop(1, rgba('pink', 0));
                b.fillStyle = g2; b.beginPath(); b.arc(sx, sy, 18, 0, Math.PI * 2); b.fill();
                // Nova 站在左下：深色剪影 + 青色发光描线
                const sf = P.util.figure(ctx, eng, 'standFull', 'full', P.util.FULL);
                const fig = sf.art;
                if (fig) {
                    const h = H * 0.34, w = h * fig.w / fig.h, x = W * 0.13, y = H * 0.845 - h, al = prog(lt, 0, 1); // 脚停在底栏上沿，不被播放条挡住
                    if (!P.util.neonFigure(a, b, eng, sf, x, y, w, h, { alpha: al, fill: 0.3, tint: '#7ef0ff', stops: [[0, '#e8fdff'], [0.6, '#7ef0ff'], [1, '#41e2ff']] })) {
                        P.util.drawCel(a, b, fig, x, y, w, h, { glow: 0.6, tint: '#7ef0ff', alpha: al });
                    }
                }
                const line = f.line;
                if (line) {
                    const k = P.util.lineIn(f, line);
                    a.save(); a.globalAlpha = k; a.textAlign = 'right';
                    const size = fit(a, line.fullText, 'serif', 400, W * 0.4, H * 0.04, 18, 'italic');
                    a.font = font('serif', size, 400, 'italic'); a.fillStyle = rgba('bone', 0.95);
                    a.fillText(line.fullText, W * 0.95, H * 0.24);
                    const tr = translationOf(line);
                    if (tr) { a.font = font('serif', size * 0.6, 400, 'italic'); a.fillStyle = rgba('pink', 0.85); a.fillText(fitStr(a, tr, W * 0.4), W * 0.95, H * 0.24 + size * 1.1); }
                    a.restore();
                } else {
                    // 间奏里没在唱：引上一句当回声，右下角倒数下一句
                    let echo = null; for (const l of (f.lines || [])) if (l.startTime < t) echo = l;
                    const nextL = (f.lines || []).find(l => l.startTime > t);
                    const k = prog(lt, 0.4, 1.6);
                    a.save(); a.globalAlpha = k; a.textAlign = 'right';
                    const q = echo ? echo.fullText : String(f.track.title || '');
                    const size = fit(a, q, 'serif', 400, W * 0.4, H * 0.04, 18, 'italic');
                    a.font = font('serif', size, 400, 'italic'); a.fillStyle = rgba('bone', 0.8);
                    a.fillText(q, W * 0.95, H * 0.24);
                    a.font = font('serif', size * 0.6, 400, 'italic'); a.fillStyle = rgba('pink', 0.8);
                    a.fillText(echo ? '— an echo from the last verse' : (f.track.artist || ''), W * 0.95, H * 0.24 + size * 1.1);
                    if (nextL) hud.label(a, `NEXT LINE IN ${(nextL.startTime - t).toFixed(1)}s`, W * 0.95, H * 0.24 + size * 1.1 + 22, { size: 9, align: 'right', colour: rgba('gold', 0.8) });
                    a.restore();
                }
                hud.label(a, 'LANDS-END NIGHT SKYLINE  //  CHOSEN WORLD', W * 0.95, H * 0.16, { size: 9, align: 'right', colour: rgba('bone', 0.45) });
                P.util.plateFrame(a, f, W, H, { tag: 'ACADEMY CITY AT NIGHT', accent: 'gold' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.4 });
                return { bloom: 0.45, halation: 0.03, vignette: 0.55, threshold: 0.95 };
            }
        };
    });


})(window);
