/*
 * 映画（mv）舞台的分镜库（二）：3D 水晶、黑洞、尾声雪夜、莫比乌斯、奔跑（信纸在 mv-plates-more.js，线框隧道在 mv-plates-corridor.js）。
 * 约定同 mv-plates.js。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    const { clamp, lerp, ease, prog, rgba, font, hud, wordsOf, fit, isLatin, linear } = E;
    const { drawLine, keyWord, lineIn, translationOf, display, fitStr } = P.util;

    /* ───────────── 3D 水晶 crystal（刻纹八面体 + 绳纹圆环 + 小八面体 + 右上 HUD 框） ───────────── */

    // 刻纹：每个面一组细条纹（方向随面变），亮条银白、暗条近黑，边缘粉色菲涅尔
    const STRIPE_VS = `
varying vec3 vN; varying vec3 vV; varying vec3 vL; varying vec3 vFN;
void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vL = position; vFN = normal;
    vN = normalize(mat3(modelMatrix) * normal);
    vV = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
}`;
    const STRIPE_FS = `
uniform float uFreq; uniform vec3 uPink; uniform vec3 uCyan; uniform float uPulse; uniform float uWarm;
varying vec3 vN; varying vec3 vV; varying vec3 vL; varying vec3 vFN;
void main() {
    vec3 n = normalize(vN);
    vec3 fn = normalize(vFN);
    vec3 dir = normalize(cross(fn, normalize(vec3(0.31, 1.0, 0.17) + fn.zxy * 0.6)));
    float s = sin(dot(vL, dir) * uFreq);
    float aa = fwidth(dot(vL, dir) * uFreq) * 1.2;
    float m = smoothstep(-aa, aa, s - 0.3);
    vec3 L1 = normalize(vec3(-0.5, 0.8, 0.6)), L2 = normalize(vec3(0.8, -0.2, 0.4));
    float d1 = max(dot(n, L1), 0.0), d2 = max(dot(n, L2), 0.0);
    float fr = pow(1.0 - max(dot(n, vV), 0.0), 3.0);
    vec3 silver = vec3(0.9, 0.89, 0.93) * (0.26 + 0.9 * d1) + uCyan * d2 * 0.25;
    // 八面体的银面带一层粉：背光那几面和下半更粉
    silver = mix(silver, silver * vec3(1.0, 0.7, 0.82) + vec3(0.06, 0.0, 0.02), uWarm * (0.45 + 0.55 * (1.0 - d1)));
    vec3 col = mix(vec3(0.03, 0.025, 0.035) + vec3(0.05, 0.0, 0.02) * uWarm, silver, m);
    col += uPink * fr * (0.45 + uPulse) * (0.4 + 0.6 * m);
    float spec = pow(max(dot(reflect(-L1, n), vV), 0.0), 30.0);
    col += vec3(1.0, 0.92, 0.96) * spec * m * 1.6;
    gl_FragColor = vec4(col, 1.0);
}`;
    // 绳纹圆环：沿环身斜着走的细纹
    const ROPE_FS = `
uniform vec3 uPink; uniform float uT; uniform float uPulse; uniform float uHot;
varying vec3 vN; varying vec3 vV; varying vec2 vUv;
void main() {
    vec3 n = normalize(vN);
    // 细密的斜绞纹：远处自然糊成金属灰，近处看得见一股股
    float u = vUv.x * 2100.0 + vUv.y * 6.2831 * 7.0 - uT * 2.0;
    float aa = fwidth(u) * 1.2;
    float m = smoothstep(-aa, aa, sin(u) + 0.12);
    vec3 L1 = normalize(vec3(-0.5, 0.8, 0.6)), Lp = normalize(vec3(0.9, 0.35, 0.2));
    float d1 = max(dot(n, L1), 0.0);
    float fr = pow(1.0 - max(dot(n, vV), 0.0), 3.0);
    // 这里的绳环是亮白的：环境光抬高，背光面也不掉成灰
    vec3 base = vec3(0.95, 0.94, 0.98) * (0.34 + 0.85 * d1);
    vec3 col = mix(base * 0.08, base, m);
    float spec = pow(max(dot(reflect(-L1, n), vV), 0.0), 18.0);
    col += vec3(1.0) * spec * (0.35 + 0.65 * m) * 0.9;
    col += uPink * (fr * 0.6 + pow(max(dot(n, Lp), 0.0), 3.0) * 0.7) * (0.8 + uPulse) * (0.3 + 0.7 * m);
    // 一段粉色霓虹沿环身慢慢绕
    float hot = pow(0.5 + 0.5 * cos((vUv.x - uT * 0.07) * 6.2831), 10.0);
    col += vec3(2.0, 0.2, 0.62) * hot * uHot * (0.7 + 0.3 * m);
    gl_FragColor = vec4(col, 1.0);
}`;
    const ROPE_VS = `
varying vec3 vN; varying vec3 vV; varying vec2 vUv;
void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vUv = uv;
    vN = normalize(mat3(modelMatrix) * normal);
    vV = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
}`;

    P.register('crystal', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(34, 16 / 9, 0.1, 100);
        const uni = () => ({ uWarm: { value: 0.6 }, uFreq: { value: 175 }, uPink: { value: new T.Vector3(...linear('#ff5a9b')) }, uCyan: { value: new T.Vector3(...linear('#41e2ff')) }, uPulse: { value: 0 } });
        const gemMat = new T.ShaderMaterial({ uniforms: uni(), vertexShader: STRIPE_VS, fragmentShader: STRIPE_FS, extensions: { derivatives: true } });
        const smallMat = new T.ShaderMaterial({ uniforms: { ...uni(), uFreq: { value: 320 } }, vertexShader: STRIPE_VS, fragmentShader: STRIPE_FS, extensions: { derivatives: true } });
        const gemGeo = new T.OctahedronGeometry(1.25, 0).toNonIndexed();
        gemGeo.computeVertexNormals();
        gemGeo.scale(1, 1.25, 1);
        const gem = new T.Mesh(gemGeo, gemMat);
        scene.add(gem);
        const smallGeo = new T.OctahedronGeometry(0.26, 0).toNonIndexed();
        smallGeo.computeVertexNormals();
        const smalls = [];
        for (let i = 0; i < 5; i += 1) { const m = new T.Mesh(smallGeo, smallMat); scene.add(m); smalls.push(m); }
        const ropeMat = new T.ShaderMaterial({ uniforms: { uPink: { value: new T.Vector3(...linear('#ff5a9b')) }, uT: { value: 0 }, uPulse: { value: 0 }, uHot: { value: 0.9 } }, vertexShader: ROPE_VS, fragmentShader: ROPE_FS, extensions: { derivatives: true } });
        const ringGeo1 = new T.TorusGeometry(2.45, 0.16, 24, 300);
        const ringGeo2 = new T.TorusGeometry(2.05, 0.12, 20, 260);
        const ring1 = new T.Mesh(ringGeo1, ropeMat);
        const ring2 = new T.Mesh(ringGeo2, ropeMat);
        scene.add(ring1); scene.add(ring2);
        [gemGeo, gemMat, smallGeo, smallMat, ropeMat, ringGeo1, ringGeo2].forEach(eng.track);
        const bg = new eng.Pass(`
uniform vec2 uC;
void main() {
    vec2 px = fragPx();
    vec3 col = vec3(0.005, 0.0045, 0.007);
    float r = length(px - uC);
    col += vec3(0.014, 0.005, 0.01) * exp(-r * r / 160000.0);
    gl_FragColor = vec4(col, 1.0);
}`, { uC: { value: new T.Vector2() } });

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const impact = f.audio.impact;
                const v = f.entry.variant;
                bg.set({ uC: [W * 0.55, H * 0.5] }).render(out);
                camera.aspect = W / H;
                camera.setViewOffset(W, H, -W * 0.06, 0, W, H);
                camera.updateProjectionMatrix();
                // 这一镜镜头绕着水晶转了将近 90 度，机位也慢慢抬高
                const dur = Math.max(4, f.entry.end - f.entry.start), sweep = prog(lt, 0, dur, ease.inOutSine);
                const orbit = t * 0.03 + v * 1.7 + sweep * 1.5;
                // 先快推一下，再整镜慢慢贴近，结尾圆环冲出画面
                const push = prog(lt, 0, 2.5, ease.outCubic);
                const creep = prog(lt, 0, Math.max(4, f.entry.end - f.entry.start), ease.inOutSine);
                const dist = 8.6 - push * 1.2 - creep * 1.6;
                camera.position.set(Math.sin(orbit) * dist, 0.2 + sweep * 1.8 + Math.sin(t * 0.21) * 0.3, Math.cos(orbit) * dist);
                camera.lookAt(0, 0, 0);
                const spin = t * 0.32;
                gem.rotation.set(0.35 + Math.sin(t * 0.3) * 0.15, spin, 0.2);
                const enter = prog(lt, 0, 0.9, ease.outBack);
                gem.scale.setScalar(0.5 + 0.5 * enter + impact * 0.06);
                ring1.rotation.set(1.1 + Math.sin(t * 0.23) * 0.2, 0.3 + t * 0.18, 0.5);
                ring2.rotation.set(0.2, -0.6 + Math.cos(t * 0.19) * 0.3, 1.25 + t * 0.12);
                smalls.forEach((m, i) => {
                    const a = t * (0.25 + i * 0.04) + i * 1.26;
                    const r = 2.9 + (i % 2) * 0.6;
                    m.position.set(Math.cos(a) * r, Math.sin(a * 1.3 + i) * 1.4, Math.sin(a) * r);
                    m.rotation.set(t * 0.6 + i, t * 0.8, i);
                    m.scale.setScalar((0.7 + (i % 3) * 0.35) * enter);
                });
                gemMat.uniforms.uPulse.value = impact * 1.5;
                ropeMat.uniforms.uT.value = t;
                { const c0 = linear('#ff5a9b'), c1 = linear('#6fb8ff'); ropeMat.uniforms.uPink.value.set(...c0.map((c, j) => (c + (c1[j] - c0[j]) * sweep) * 2.2)); } // 环边从粉慢慢转蓝
                ropeMat.uniforms.uPulse.value = impact;
                eng.render3d(scene, camera, out);
                // 宝石六个尖角投到屏幕上，轮流闪一下星芒（转到正对镜头的尖更亮）
                const tips = [[0, 1.5625, 0], [0, -1.5625, 0], [1.25, 0, 0], [-1.25, 0, 0], [0, 0, 1.25], [0, 0, -1.25]].map(([x, y, z]) => {
                    const p = new T.Vector3(x, y, z).applyMatrix4(gem.matrixWorld).project(camera);
                    return [(p.x + 1) / 2 * W, (1 - p.y) / 2 * H, p.z];
                });
                camera.clearViewOffset();

                const [la] = eng.layers;
                const a = la.clear();
                // 右上 HUD 框：笑脸（有 Q 版图就放 Q 版）
                const bx = W * 0.71, by = H * 0.12, bw = W * 0.12, bh = bw * 0.82;
                const kb = prog(lt, 0.3, 0.9, ease.outCubic);
                a.save();
                a.globalAlpha = kb;
                a.fillStyle = rgba('pink', 0.95); a.fillRect(bx, by - 16, bw * 0.38, 12);
                a.font = font('mono', 9, 700); a.fillStyle = '#16060c'; a.fillText('SPECIMEN  ·  ' + (v + 1), bx + 5, by - 6.5);
                a.strokeStyle = rgba('bone', 0.55); a.lineWidth = 1; a.strokeRect(bx, by, bw, bh);
                // 镜头后半：框里换成粉底的 Nova 半身
                const portrait = lt > Math.max(1.5, (f.entry.end - f.entry.start) * 0.5) ? P.util.figure(ctx, eng, 'bustFront', 'bust', P.util.BUST).art : null;
                if (portrait) {
                    const pk = prog(lt, Math.max(1.5, (f.entry.end - f.entry.start) * 0.5), Math.max(1.5, (f.entry.end - f.entry.start) * 0.5) + 0.25);
                    a.save(); a.beginPath(); a.rect(bx + 1, by + 1, bw - 2, bh - 2); a.clip();
                    a.globalAlpha = pk; a.fillStyle = rgba('pink', 0.9); a.fillRect(bx, by, bw, bh);
                    const ph = bh * 1.25, pw = ph * portrait.w / portrait.h;
                    a.drawImage(portrait.canvas, bx + bw * 0.62 - pw / 2, by + bh * 0.04, pw, ph);
                    P.util.blink(a, portrait, bx + bw * 0.62 - pw / 2, by + bh * 0.04, pw, ph);
                    a.restore();
                    a.strokeStyle = rgba('bone', 0.8); a.lineWidth = 1; a.strokeRect(bx, by, bw, bh);
                } else {
                    const cx = bx + bw / 2, cy = by + bh / 2, r = bh * 0.3;
                    a.strokeStyle = rgba('bone', 0.9); a.lineWidth = 2;
                    a.beginPath(); a.arc(cx, cy, r, 0, Math.PI * 2); a.stroke();
                    a.beginPath(); a.arc(cx, cy + r * 0.05, r * 0.55, 0.15 * Math.PI, 0.85 * Math.PI); a.stroke();
                    const blink = (t % 3.2) < 0.12 ? 0.15 : 1;
                    a.fillStyle = rgba('bone', 0.95);
                    [-1, 1].forEach(sx => { a.beginPath(); a.ellipse(cx + sx * r * 0.33, cy - r * 0.22, r * 0.07, r * 0.13 * blink, 0, 0, Math.PI * 2); a.fill(); });
                }
                hud.label(a, 'UNIT ' + String(f.entry.index).padStart(2, '0') + '  ·  STABLE', bx + bw, by + bh + 14, { size: 9, align: 'right', colour: rgba('bone', 0.5) });
                a.restore();
                // 左侧小字栏
                ['STAR-01', 'CRYSTALLINE', 'STAR-02', 'SMILE LOCK', 'STAR-03', 'WORLD: ON'].forEach((s, i) => {
                    hud.label(a, s, W * 0.035, H * 0.27 + i * 14 + (i >> 1) * 8, { size: 9, colour: rgba(i % 2 ? 'bone' : 'pink', i % 2 ? 0.45 : 0.8) });
                });
                // 歌词：两排粗黑体，上排骨白实心、下排粉色描边→填色
                const line = f.line;
                if (line) {
                    const k = lineIn(f, line);
                    const upper = isLatin(line.fullText);
                    const maxW = W * 0.5;
                    const rows = P.util.splitRows(a, line, 100, 'display', upper);
                    const size = P.util.rowsFit(a, rows, maxW, H * 0.12, 'display', upper);
                    const x = W * 0.035, y = H * 0.62;
                    a.save();
                    a.globalAlpha = k;
                    // 字后面压一层往右淡出的暗底：圆环的条纹从字后面穿过时，没唱到的空心字也看得清
                    a.save(); a.translate(W * 0.2, y + (rows[1].length ? size * 0.1 : -size * 0.35)); a.scale(W * 0.4, size * (rows[1].length ? 1.9 : 1.3));
                    const sh = a.createRadialGradient(0, 0, 0, 0, 0, 1); sh.addColorStop(0, 'rgba(8,6,12,0.85)'); sh.addColorStop(0.72, 'rgba(8,6,12,0.72)'); sh.addColorStop(1, 'rgba(8,6,12,0)'); // 窄窗口里圆环会压到第二排后半句，暗底往外多撑一点
                    a.fillStyle = sh; a.beginPath(); a.arc(0, 0, 1, 0, Math.PI * 2); a.fill(); a.restore();
                    const nxt = f.next && f.next.text ? display(f.next.text, true).slice(0, 48) : '';
                    hud.label(a, nxt ? 'NEXT · ' + nxt : 'LINE ' + String(line.index + 1).padStart(3, '0'), x + 2, y - size - 14, { size: 11, colour: rgba('cyan', 0.85) });
                    // 空心字里面先垫一层实心暗色：圆环亮条纹从字后穿过时，透进空心字里会把字搅花
                    a.font = font('display', size, 900); a.fillStyle = 'rgba(10,8,14,0.82)';
                    rows.forEach((r, i) => { if (r.length) a.fillText(r.map(w => display(w.text, upper)).join(''), x, y + i * size * 0.98); });
                    P.util.typeWords(a, rows[0], t, x, y, { size, fill: rgba('bone', 1), outline: rgba('bone', 0.4), upper });
                    if (rows[1].length) P.util.typeWords(a, rows[1], t, x, y + size * 0.98, { size, fill: rgba('pink', 1), outline: rgba('pink', 0.55), upper });
                    a.restore();
                }
                const b = eng.layers[1].clear();
                tips.forEach(([x, y], i) => {
                    const q = ((t * 0.55 + i * 0.37) % 1.6) / 0.35;
                    if (q > 1) return;
                    const g = Math.sin(q * Math.PI) * enter, L = 26 + 40 * g + impact * 30;
                    b.save(); b.translate(x, y); b.rotate(t * 0.4 + i);
                    b.strokeStyle = `rgba(255,235,245,${0.85 * g})`; b.lineWidth = 1.4;
                    b.beginPath(); b.moveTo(-L, 0); b.lineTo(L, 0); b.moveTo(0, -L * 0.6); b.lineTo(0, L * 0.6); b.stroke();
                    const rg = b.createRadialGradient(0, 0, 0, 0, 0, 14); rg.addColorStop(0, `rgba(255,255,255,${g})`); rg.addColorStop(1, 'rgba(255,90,155,0)');
                    b.fillStyle = rg; b.fillRect(-14, -14, 28, 28); b.restore();
                });
                P.util.plateFrame(a, f, W, H, { tag: 'REFRACTION CHAMBER' });
                eng.comp(la.upload(), out);
                eng.comp(eng.layers[1].upload(), out, { mode: 'add', gain: 1.3 });
                return { bloom: 0.2, halation: 0, ca: 0.2 + impact * 1.0, vignette: 0.7, threshold: 1.2, grain: 0.15 };
            }
        };
    });

    /* ───────────── 黑洞 blackhole（吸积盘 + 光子环 + 歌词绕着盘转） ───────────── */

    P.register('blackhole', (ctx) => {
        let ringGlyph = { key: '', map: new Map() }, ringSung = null;
        const { eng } = ctx;
        const T = eng.T;
        const pass = new eng.Pass(`
uniform float uT; uniform vec2 uC; uniform float uR; uniform float uTilt; uniform float uPulse;
float disk(vec2 q, float a0) {
    float rd = length(q);
    float band = smoothstep(1.15, 1.35, rd) * (1.0 - smoothstep(1.9, 2.7, rd));
    float ang = atan(q.y, q.x);
    float streak = 0.55 + 0.45 * sin(ang * 23.0 + rd * 31.0 - uT * 1.7 + a0) * sin(ang * 7.0 - rd * 12.0 + uT * 0.6);
    float inner = exp(-pow((rd - 1.3) / 0.08, 2.0));
    return band * (0.45 + 0.55 * streak) + inner * 1.4;
}
void main() {
    vec2 px = fragPx();
    vec2 p = (px - uC) / uR;
    float r = length(p);
    vec3 col = vec3(0.008, 0.007, 0.012);
    // 星点
    vec2 sc = floor(px / 3.0);
    float st = step(0.9965, hash12(sc));
    col += vec3(0.8) * st * 0.6 * (1.0 - exp(-r * r * 0.3));
    // 远处细圆
    for (int i = 0; i < 4; i++) {
        float fi = float(i);
        float rr = 1.8 + fi * 0.62;
        float arc = smoothstep(0.2, 0.6, sin(atan(p.y, p.x) + uT * (0.05 + fi * 0.03) + fi * 2.0) + 0.6);
        col += vec3(0.45, 0.42, 0.46) * (1.0 - smoothstep(0.0, 0.006, abs(r - rr))) * 0.35 * arc;
    }
    vec3 hot = vec3(1.0, 0.92, 0.82), warm = vec3(1.0, 0.55, 0.22);
    // 盘面（压扁的环）
    float c = cos(uTilt), s = sin(uTilt);
    vec2 pr = vec2(c * p.x + s * p.y, -s * p.x + c * p.y);
    vec2 q = vec2(pr.x, pr.y / 0.16);
    float dop = 0.65 + 0.55 * (-pr.x / max(0.3, length(q)));
    float dk = disk(q, 0.0) * dop;
    // 透镜弯过来的盘（光晕圈）
    float lens = exp(-pow((r - 1.1) / 0.075, 2.0)) * (0.55 + 0.45 * (-p.y / max(r, 0.01)) * 0.6 + 0.2 * sin(atan(p.y, p.x) * 9.0 - uT));
    float photon = exp(-pow((r - 1.02) / 0.012, 2.0));
    float hole = smoothstep(1.0, 0.97, r);
    // 盘的后半被引力弯到洞的上下，成一圈厚厚的暖色光带，带同样的流纹
    float ly = -p.y / max(r, 0.01);
    float lband = smoothstep(1.0, 1.08, r) * (1.0 - smoothstep(1.22 + 0.22 * max(ly, 0.0), 1.55 + 0.3 * max(ly, 0.0), r));
    float la = atan(p.y, p.x), lstreak = 0.62 + 0.38 * sin(r * 58.0 + sin(la * 3.0 + uT * 0.3) * 2.2 - uT * 0.25) * (0.7 + 0.3 * sin(la * 11.0 - uT * 1.1));
    float lensed = lband * lstreak * (0.35 + 0.65 * smoothstep(-0.6, 0.9, ly));
    vec3 back = mix(warm, hot, 0.5) * lens * 0.9 + hot * photon * 1.6 + mix(warm, hot, 0.35) * lensed * 0.75;
    col += back * (1.0 - hole);
    col *= 1.0 - hole;
    // 盘的前半（pr.y > 0）盖在洞上，后半被洞挡住
    float front = step(0.0, pr.y);
    float vis = mix(1.0 - hole, 1.0, front);
    col += mix(warm, hot, clamp(dk - 0.6, 0.0, 1.0)) * dk * vis * (1.1 + uPulse * 0.6);
    // 外圈暖光
    col += warm * 0.02 * exp(-r * r * 0.35) * (1.0 - hole);
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uC: { value: new T.Vector2() }, uR: { value: 300 }, uTilt: { value: 0 }, uPulse: { value: 0 } });

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const v = f.entry.variant;
                // 整镜慢慢推近：开头环在画面中间，结尾环几乎撑满画面
                const R = H * (0.27 + 0.15 * prog(lt, 0, Math.max(4, f.entry.end - f.entry.start), ease.inOutSine));
                const cx = W * 0.5, cy = H * 0.5;
                const tilt = -0.12 + (v % 2) * 0.22 + Math.sin(t * 0.1) * 0.03;
                pass.set({ uT: t, uC: [cx, cy], uR: R, uTilt: tilt, uPulse: f.audio.impact }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 两颗绕洞的小星：粉、青，各带一段轨迹
                [['pink', 0.42, 0.0], ['cyan', 0.6, 2.4]].forEach(([c, rr, ph], i) => {
                    const ang = t * (0.5 + i * 0.2) + ph;
                    b.strokeStyle = rgba(c, 0.7); b.lineWidth = 1.5;
                    b.beginPath(); b.ellipse(cx, cy, R * rr, R * rr * 0.75, 0.3, ang - 1.6, ang); b.stroke();
                    const px = cx + Math.cos(0.3) * Math.cos(ang) * R * rr - Math.sin(0.3) * Math.sin(ang) * R * rr * 0.75;
                    const py = cy + Math.sin(0.3) * Math.cos(ang) * R * rr + Math.cos(0.3) * Math.sin(ang) * R * rr * 0.75;
                    const g = b.createRadialGradient(px, py, 0, px, py, 14);
                    g.addColorStop(0, rgba('bone', 1)); g.addColorStop(0.3, rgba(c, 0.9)); g.addColorStop(1, rgba(c, 0));
                    b.fillStyle = g; b.beginPath(); b.arc(px, py, 14, 0, Math.PI * 2); b.fill();
                });
                // 盘面上一粒粒火星螺旋着往里掉，越近越快、到视界前熄掉；两极各一道淡喷流，重拍亮一下
                {
                    const c0 = Math.cos(tilt), s0 = Math.sin(tilt);
                    for (let i = 0; i < 28; i += 1) {
                        const ph = (t * 0.09 + i * 0.6180339) % 1, rr = R * (2.3 - 1.25 * ph * ph), th = i * 2.4 + t * 0.22 + ph * ph * 5;
                        const ex = Math.cos(th) * rr, ey = Math.sin(th) * rr * 0.2;
                        const x = cx + c0 * ex - s0 * ey, y = cy + s0 * ex + c0 * ey;
                        if (Math.sin(th) < 0 && Math.hypot(x - cx, y - cy) < R * 1.02) continue;
                        b.fillStyle = rgba(i % 4 ? 'gold' : 'bone', Math.sin(ph * Math.PI) * (0.4 + 0.6 * (Math.sin(th) > 0)));
                        b.beginPath(); b.arc(x, y, 1.6 + ph * 1.8, 0, Math.PI * 2); b.fill();
                    }
                    const jl = H * 0.55, ja = 0.07 + f.audio.impact * 0.18;
                    [-1, 1].forEach((d) => {
                        const x0 = cx - s0 * R * d, y0 = cy + c0 * R * d, x1 = cx - s0 * (R + jl) * d, y1 = cy + c0 * (R + jl) * d;
                        const g = b.createLinearGradient(x0, y0, x1, y1);
                        g.addColorStop(0, rgba('cyan', ja)); g.addColorStop(1, rgba('cyan', 0));
                        b.strokeStyle = g; b.lineCap = 'round';
                        b.lineWidth = 10; b.beginPath(); b.moveTo(x0, y0); b.lineTo(x1, y1); b.stroke();
                        b.lineWidth = 2; b.beginPath(); b.moveTo(x0, y0); b.lineTo(x1, y1); b.stroke();
                    });
                }
                // 歌词沿盘面转：前半在洞前、后半被洞挡住
                const line = f.line;
                if (line) {
                    const k = lineIn(f, line);
                    const upper = isLatin(line.fullText);
                    const text = display(line.fullText, upper);
                    const unit = E.graphemes(text + '   ✦   ');
                    const words = wordsOf(line);
                    const rr = R * 1.62, sq = 0.2;
                    const size = Math.round(R * 0.2);
                    a.font = font('display', size, 900);
                    // 每个字形只量一次（整圈是同一句重复，逐字 measureText 每帧要上百次）
                    const wOf = new Map();
                    const mw = (g) => { let v = wOf.get(g); if (v === undefined) { v = a.measureText(g).width; wOf.set(g, v); } return v; };
                    const unitW = unit.reduce((m, g) => m + mw(g), 0);
                    const circ = Math.PI * 2 * rr;
                    // 一句不够绕一圈就重复，绕满整圈
                    const reps = Math.max(1, Math.floor(circ / Math.max(1, unitW)));
                    const gs = Array.from({ length: reps }, () => unit).flat();
                    const scale = circ / (unitW * reps);
                    let acc = 0;
                    const ct = Math.cos(tilt), st = Math.sin(tilt);
                    // 每个字形什么时候唱到：一句算一次，缓存在这一句上
                    if (ringSung?.line !== line || ringSung.upper !== upper) {
                        const at = [];
                        for (const w of words) {
                            const n = E.graphemes(display(w.text, upper)).length;
                            for (let i = 0; i < n; i += 1) at.push(w.start + (w.end - w.start) * (i / Math.max(1, n)));
                        }
                        ringSung = { line, upper, at };
                    }
                    const sungAt = (gj) => { const v = ringSung.at[gj % unit.length]; return v === undefined ? Infinity : v; };
                    // 环上的字先画成小图（每个字两种颜色各一张），之后每帧只贴图：大号中文逐字 fillText 是这一镜最贵的部分
                    const kScale = Math.round(Math.hypot(b.getTransform().a, b.getTransform().b) * 4) / 4 || 1;
                    if (ringGlyph.key !== `${size}|${kScale}`) ringGlyph = { key: `${size}|${kScale}`, map: new Map() };
                    const sprite = (g, on) => {
                        const id = `${g}|${on}`;
                        let c = ringGlyph.map.get(id);
                        if (!c) {
                            const wd = mw(g), pad = Math.ceil(size * 0.15);
                            c = document.createElement('canvas'); c.w = wd + pad * 2; c.h = size * 1.4; c.width = Math.ceil(c.w * kScale); c.height = Math.ceil(c.h * kScale); c.ox = c.w / 2; c.oy = size * 1.05 - size * 0.35;
                            const x = c.getContext('2d'); x.scale(kScale, kScale); x.font = font('display', size, 900); x.textAlign = 'center';
                            x.fillStyle = on ? '#ffd9a6' : '#ffb070'; x.fillText(g, c.w / 2, size * 1.05);
                            ringGlyph.map.set(id, c);
                        }
                        return c;
                    };
                    gs.forEach((g, gi) => {
                        const wd = mw(g) * scale;
                        // 角度往回走：洞前那半圈从左往右读
                        const th = t * 0.22 - (acc + wd / 2) / rr + Math.PI * 0.5;
                        acc += wd;
                        if (!g.trim()) return;
                        const ex = Math.cos(th) * rr, ey = Math.sin(th) * rr * sq;
                        const x = cx + ct * ex - st * ey, y = cy + st * ex + ct * ey;
                        const front = Math.sin(th) > 0;
                        if (!front && Math.hypot(x - cx, y - cy) < R * 1.02) return;
                        const on = prog(t, sungAt(gi) - 0.05, sungAt(gi) + 0.1);
                        const depth = 0.55 + 0.45 * Math.sin(th);
                        const c = b;
                        c.save();
                        c.translate(x, y);
                        c.rotate(Math.atan2(Math.cos(th) * rr * sq, -Math.sin(th) * rr) + tilt + Math.PI);
                        c.scale(scale, scale * (0.45 + 0.35 * Math.abs(Math.sin(th))));
                        c.globalAlpha = k * depth * (on > 0 ? 0.35 + 0.65 * on : 0.22);
                        const sp = sprite(g, on > 0);
                        c.drawImage(sp, -sp.ox, -sp.oy, sp.w, sp.h);
                        c.restore();
                    });
                }
                hud.label(a, 'SCHWARZSCHILD RADIUS  ·  ' + (R / H * 10).toFixed(2) + ' AU', W * 0.965, 52, { size: 10, align: 'right', colour: rgba('gold', 0.7) });
                hud.label(a, 'ACCRETION FLOW  ·  ' + (2.4 + f.audio.power).toFixed(2) + ' C', W * 0.965, 68, { size: 10, align: 'right', colour: rgba('bone', 0.4) });
                P.util.plateFrame(a, f, W, H, { tag: 'GRAVITATIONAL VEIL', accent: 'gold' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.6 });
                return { bloom: 0.32, halation: 0, ca: 0.2 + f.audio.impact * 0.8, vignette: 0.6, threshold: 1.0 };
            }
        };
    });

    /* ───────────── 尾声雪夜 finale ───────────── */

    P.register('finale', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const sky = new eng.Pass(`
uniform float uT; uniform vec3 uTop; uniform vec3 uBottom; uniform vec3 uWarm; uniform vec2 uLight; uniform float uSnow;
float flake(vec2 px, float size, float speed, float seed) {
    vec2 q = px / size;
    q.y -= uT * speed;
    q.x += sin(q.y * 0.7 + seed) * 0.35 + uT * 0.05 * speed;
    vec2 cell = floor(q);
    vec2 f = fract(q) - 0.5;
    float h = hash12(cell + seed);
    vec2 o = vec2(hash12(cell + seed + 3.1), hash12(cell + seed + 9.7)) - 0.5;
    float r = length(f - o * 0.6);
    return step(0.78, h) * smoothstep(0.05 + 0.04 * h, 0.0, r);
}
void main() {
    vec2 px = fragPx();
    vec3 col = mix(uTop, uBottom, smoothstep(0.0, 1.0, vUv.y * -1.0 + 1.0));
    float d = length((px - uLight) / vec2(700.0, 420.0));
    col += uWarm * exp(-d * d * 2.0) * 0.9;
    // 远处暖色光斑
    for (int i = 0; i < 9; i++) {
        float fi = float(i);
        vec2 c = vec2(hash12(vec2(fi, 1.3)) * uRes.x / uScale, uRes.y / uScale * (0.55 + 0.25 * hash12(vec2(fi, 7.7))));
        float r = 30.0 + 50.0 * hash12(vec2(fi, 4.1));
        float b = smoothstep(r, r * 0.8, length(px - c));
        col += uWarm * b * 0.10 * (0.6 + 0.4 * sin(uT * 0.7 + fi));
    }
    float s = flake(px, 150.0, 0.22, 1.0) * 0.45 + flake(px, 95.0, 0.35, 7.0) * 0.7 + flake(px, 62.0, 0.55, 13.0);
    col += vec3(1.0, 0.97, 0.95) * s * 0.9 * uSnow;
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uTop: { value: new T.Vector3() }, uBottom: { value: new T.Vector3() }, uWarm: { value: new T.Vector3() }, uLight: { value: new T.Vector2() }, uSnow: { value: 1 } });

        let card = null, credits = null;
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                // 够长的纯片尾：信纸之后直接是暗底片尾卡，不再先放一张城景字卡
                const dur = f.entry.end - f.entry.start, sw = 0;
                if (!f.line && dur >= 14 && P.get('endcard')) {
                    // 片尾够长：片尾卡之后滚一段片尾字幕（镜头表、章节），中间黑场过渡
                    const cs = dur >= 20 && P.get('credits') ? Math.min(11, dur * 0.42) : Infinity;
                    if (lt >= cs) { credits = credits || P.get('credits')(ctx); return credits.render({ ...f, lt: lt - cs, creditsDur: dur - cs }, out); }
                    if (lt >= sw) {
                        card = card || P.get('endcard')(ctx);
                        const r = card.render({ ...f, lt: lt - sw }, out) || {};
                        if (cs - lt < 0.9) r.fade = Math.max(r.fade || 0, 1 - (cs - lt) / 0.9);
                        return r;
                    }
                }
                const dark = !f.line && dur >= 14 ? clamp((lt - (sw - 0.8)) / 0.8) : 0;
                sky.set({ uT: t, uTop: linear(f.line ? '#120a1c' : '#0c0a1c'), uBottom: linear(f.line ? '#3a1d30' : '#2a1626'), uWarm: f.line ? linear('#d9907a').map(v => v * 0.42) : linear('#ff9a4a').map(v => v * 0.6), uLight: [f.line ? W * 0.5 : W * 0.62, H * 0.85], uSnow: f.line ? 0.22 : 1 }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 平涂 Nova 半身，暖色外发光，慢慢推近
                // 远处的冬夜城（插画在才画）：上沿渐隐，压暗
                // 唱词时是一片暗紫红的空场，只在纯片尾才垫城
                const city = f.line ? null : ctx.art?.city;
                if (city?.ready) {
                    if (!city.faded) {
                        const img = city.img, c = document.createElement('canvas');
                        c.width = 1600; c.height = Math.round(1600 * img.height / img.width * 0.55);
                        const g = c.getContext('2d');
                        g.drawImage(img, 0, img.height * 0.45, img.width, img.height * 0.55, 0, 0, c.width, c.height);
                        g.globalCompositeOperation = 'destination-in';
                        const gr = g.createLinearGradient(0, 0, 0, c.height);
                        gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(0.35, 'rgba(0,0,0,1)'); gr.addColorStop(1, 'rgba(0,0,0,1)');
                        g.fillStyle = gr; g.fillRect(0, 0, c.width, c.height);
                        city.faded = c;
                    }
                    const ch = W * city.faded.height / city.faded.width;
                    a.save(); a.globalAlpha = 0.55; a.drawImage(city.faded, 0, H - ch, W, ch);
                    a.fillStyle = 'rgba(10,6,20,0.35)'; a.fillRect(0, H - ch, W, ch); a.restore();
                }
                const cat = ctx.art?.withCat?.ready;
                const fg = cat ? P.util.figure(ctx, eng, 'withCat', 'bust', P.util.BUST) : P.util.figure(ctx, eng, 'bustSide', 'bust', P.util.BUST);
                const art = fg.art;
                if (art && f.line) {
                    // 唱词时：暗色人影 + 青色描线，手边一团暖金光
                    const push = prog(lt, 0, Math.max(6, dur), ease.inOutSine);
                    // 底下压着播放条，人整个放在播放条上方（不让下半身被挡）
                    const h = H * ((cat ? 0.41 : 0.6) + (cat ? 0.03 : 0.04) * push), w = h * art.w / art.h; // 猫耳顶要低于上方两排字和译文（窄窗口里会撞）
                    const x = W * 0.5 - w / 2, y = H * 0.835 - h + (1 - prog(lt, 0, 1.6, ease.outCubic)) * 30;
                    const al = prog(lt, 0, 1.2);
                    const gx = x + w * (cat ? 0.3 : 0.6), gy = y + h * (cat ? 0.72 : 0.6), gr = h * (0.42 + 0.06 * Math.sin(t * 1.7) + 0.08 * f.audio.impact);
                    const g = b.createRadialGradient(gx, gy, 0, gx, gy, gr);
                    g.addColorStop(0, `rgba(255,214,150,${0.75 * al})`); g.addColorStop(0.3, `rgba(255,160,80,${0.3 * al})`); g.addColorStop(1, 'rgba(255,120,60,0)');
                    b.fillStyle = g; b.fillRect(gx - gr, gy - gr, gr * 2, gr * 2);
                    if (!P.util.neonFigure(a, b, eng, fg, x, y, w, h, { alpha: al, fill: 0.62, glow: 0.3, tint: '#ffc78a', stops: [[0, '#3a9fb8'], [1, '#1a7f9c']] })) {
                        P.util.drawCel(a, b, art, x, y, w, h, { glow: 0.65, tint: '#ffc78a', alpha: al });
                    }
                    // 暖光里飘几点金色火星
                    const R = P.util.rng(f.entry.index * 7 + 3);
                    for (let i = 0; i < 16; i += 1) {
                        const ph = (t * (0.08 + R() * 0.12) + R()) % 1, px = gx + (R() - 0.5) * gr * 1.6 + Math.sin(t + i) * 8, py = gy - ph * gr * 1.4;
                        b.fillStyle = `rgba(255,${180 + (i % 3) * 25},120,${(1 - ph) * 0.8 * al})`;
                        b.beginPath(); b.arc(px, py, 1.2 + R() * 1.8, 0, Math.PI * 2); b.fill();
                    }
                } else if (art) {
                    const push = prog(lt, 0, Math.max(6, f.entry.end - f.entry.start), ease.inOutSine);
                    const h = H * ((cat ? (f.line ? 0.54 : 0.74) : 0.9) + 0.06 * push), w = h * art.w / art.h;
                    const x = (f.line ? W * 0.5 : W * 0.66) - w / 2, y = H - h + (1 - prog(lt, 0, 1.6, ease.outCubic)) * 30;
                    P.util.drawCel(a, b, art, x, y, w, h, { glow: 0.65, tint: '#ffc78a', alpha: prog(lt, 0, 1.2) });
                }
                const line = f.line;
                const k = line ? lineIn(f, line) : 0;
                a.save();
                if (line) {
                    a.globalAlpha = k;
                    const words = wordsOf(line);
                    const key = keyWord(line);
                    const upper = isLatin(line.fullText);
                    // 雪夜镜：居中，上面一行斜体衬线小字，下面两排粗黑大字（上排骨白、下排金色，没唱到的空心）
                    let kidx = key < 0 ? 0 : key;
                    if (!upper) kidx = P.util.cjkTail(words);
                    const pre = words.slice(0, kidx).map(w => w.text).join('').trim();
                    const big = words.slice(kidx);
                    a.font = font('display', 100, 900);
                    const ws = big.map(w => a.measureText(display(w.text, upper)).width);
                    const tot = ws.reduce((m, v) => m + v, 0);
                    let acc = 0, cut = big.length;
                    for (let i = 1; i < big.length; i += 1) { acc += ws[i - 1]; if (acc >= tot / 2) { cut = i; break; } }
                    const rows = [big.slice(0, cut), big.slice(cut)].filter(r => r.length);
                    // 字整块收在人物头顶上方（宽屏下也不压到头），翻译紧跟在字下面、不落到播放条里
                    // 这里的字很大；人物收小一点给字让位，字高按人物头顶留出的空算，译文永远不压到猫耳
                    const headTop = H * (0.835 - (cat ? 0.44 : 0.64)), y0 = H * 0.115;
                    const size = Math.min(P.util.rowsFit(a, rows, W * 0.62, H * 0.095, 'display', upper), (headTop - y0 - 40) / (rows.length + 0.35));
                    if (pre) { a.font = font('serif', 26, 400, 'italic'); a.fillStyle = rgba('bone', 0.85); a.textAlign = 'center'; a.fillText(fitStr(a, pre, W * 0.6), W / 2, y0); a.textAlign = 'left'; }
                    const cols = ['bone', 'gold'];
                    rows.forEach((r, i) => {
                        a.font = font('display', size, 900);
                        const wsum = r.reduce((m, w) => m + a.measureText(display(w.text, upper)).width, 0);
                        P.util.typeWords(a, r, t, W / 2 - wsum / 2, y0 + 18 + size * (0.9 + i), { size, fill: rgba(cols[i], 1), outline: rgba(cols[i], 0.5), upper });
                    });
                    const tr = translationOf(line);
                    if (tr) { a.font = font('sans', 16, 500); a.fillStyle = rgba('bone', 0.55); a.textAlign = 'center'; a.fillText(fitStr(a, tr, W * 0.5), W / 2, y0 + 18 + size * (rows.length + 0.35)); a.textAlign = 'left'; }
                } else {
                    // 片尾字卡：细框里 FIN. / 曲名 / 歌手 / 一条细线
                    const kk = prog(lt, 0.5, 2.0, ease.outCubic);
                    const cx = W * 0.07, cy = H * 0.3, cw = W * 0.36, ch = H * 0.36;
                    a.globalAlpha = kk;
                    a.strokeStyle = rgba('bone', 0.35); a.lineWidth = 1; a.strokeRect(cx, cy, cw, ch);
                    a.fillStyle = rgba('gold', 0.95); a.fillRect(cx, cy - 18, 120, 14);
                    a.font = font('mono', 10, 700); a.fillStyle = '#1a1004'; a.fillText('END CARD  ·  FIN.', cx + 6, cy - 7.5);
                    a.font = font('serif', 26, 400, 'italic'); a.fillStyle = rgba('bone', 0.75);
                    a.fillText('thank you for listening', cx + 28, cy + 52);
                    const title = String(f.track.title || '').replace(/\.[a-z0-9]{2,4}$/i, '');
                    const size = fit(a, display(title, isLatin(title)), 'display', 900, cw - 56, 92, 28);
                    a.font = font('display', size, 900); a.fillStyle = rgba('gold', 1);
                    a.fillText(display(title, isLatin(title)), cx + 28, cy + 64 + size);
                    hud.rule(a, cx + 28, cy + 84 + size, cx + 28 + (cw - 56) * kk, rgba('gold', 0.6));
                    if (f.track.artist) { a.font = font('serif', 22, 400, 'italic'); a.fillStyle = rgba('pink', 0.9); a.fillText(f.track.artist, cx + 28, cy + 118 + size); }
                    hud.label(a, `RUNTIME ${hud.timecode(f.duration)}  ·  LINES ${f.lines?.length ?? '--'}  ·  VCP-MV`, cx + 28, cy + ch - 20, { size: 10, colour: rgba('bone', 0.45) });
                }
                a.restore();
                // 每句一起头整屏闪一下暖白雾
                if (f.line) {
                    const since = t - f.line.startTime, fl = since >= -0.05 && since < 0.6 ? Math.exp(-Math.max(0, since) * 6) : 0;
                    if (fl > 0.01) { a.fillStyle = `rgba(255,236,228,${0.32 * fl})`; a.fillRect(0, 0, W, H); }
                }
                hud.label(a, hud.timecode(t), W - 60, 74, { size: 13, align: 'right', colour: rgba('bone', 0.45) });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 2.0 });
                const toEnd = f.duration - t;
                return { bloom: 0.55, halation: 0.12, vignette: 0.65, grain: 0.4, fade: Math.max(dark, f.entry.kind === 'outro' ? 1 - clamp(toEnd / 3) : 0) };
            }
        };
    });

    /* ───────────── 莫比乌斯环 mobius（线框莫比乌斯带 + 沿带跑的光点和标签，粉色斜体关键词 / 大字） ───────────── */

    P.register('mobius', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(32, 16 / 9, 0.1, 100);
        const R0 = 2.2, HW = 0.36, NU = 200, NV = 9;
        const at = (u, v, o = new T.Vector3()) => o.set((R0 + v * Math.cos(u / 2)) * Math.cos(u), v * Math.sin(u / 2), (R0 + v * Math.cos(u / 2)) * Math.sin(u));
        const verts = [];
        const p0 = new T.Vector3(), p1 = new T.Vector3();
        for (let j = 0; j < NV; j += 1) {
            const v = -HW + 2 * HW * j / (NV - 1);
            for (let i = 0; i < NU; i += 1) {
                at(i / NU * Math.PI * 2, v, p0); at((i + 1) / NU * Math.PI * 2, v, p1);
                verts.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
            }
        }
        for (let i = 0; i < NU; i += 3) {
            at(i / NU * Math.PI * 2, -HW, p0); at(i / NU * Math.PI * 2, HW, p1);
            verts.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
        }
        const geo = new T.BufferGeometry();
        geo.setAttribute('position', new T.BufferAttribute(new Float32Array(verts), 3));
        const mat = new T.ShaderMaterial({
            transparent: true, depthWrite: false, blending: T.AdditiveBlending,
            uniforms: { uCol: { value: new T.Vector3(...linear('#d8d4e0')) } },
            vertexShader: 'varying float vD; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vD = -mv.z; gl_Position = projectionMatrix * mv; }',
            fragmentShader: 'uniform vec3 uCol; varying float vD; void main() { gl_FragColor = vec4(uCol * (0.32 * exp(-(vD - 8.0) * 0.2)), 1.0); }'
        });
        const mesh = new T.LineSegments(geo, mat);
        scene.add(mesh);
        [geo, mat].forEach(eng.track);
        const bg = new eng.Pass('void main() { vec2 d = vUv - 0.5; gl_FragColor = vec4(vec3(0.012, 0.011, 0.016) * (1.0 - dot(d, d)), 1.0); }', {});
        const NODES = [['pink', 'RETURN TO ORIGIN', '回到原点'], ['cyan', 'NOVA OF MEMORY', '记忆中的星'], ['bone', 'RETURN TO THE PAST', '回到过去'], ['gold', 'BOUND BY FATE', '被命运系住'], ['pink', 'ORBIT OF LOVE', '爱的轨道']];
        const tmp = new T.Vector3();
        const proj = (v3, W, H) => { tmp.copy(v3).applyMatrix4(mesh.matrixWorld).project(camera); return [(tmp.x * 0.5 + 0.5) * W, (-tmp.y * 0.5 + 0.5) * H, tmp.z]; };
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                const v = f.entry.variant;
                bg.set({}).render(out);
                camera.aspect = W / H; camera.updateProjectionMatrix();
                // 开场先贴得很近（带子撑出画面），2.6 秒内拉远到全景
                const pull = prog(lt, 0, 2.6, ease.outCubic), cz = 4.2 + 5.4 * pull;
                camera.position.set(1.4 * (1 - pull), 0.9 + 1.2 * pull, cz);
                camera.lookAt(0, -0.2 - 0.3 * (1 - pull), 0);
                mesh.rotation.set(0.12, t * 0.1 + v, -0.1); mesh.scale.set(1.3, 1, 1.0);
                mesh.position.set(0, v === 2 ? 0.45 : (v === 1 ? -0.55 : -0.7), 0);
                mesh.updateMatrixWorld();
                eng.render3d(scene, camera, out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 沿带中线跑的光点：粉色带尾巴，再加几个带标签的节点
                const run = (t * 0.35) % (Math.PI * 4);
                b.lineWidth = 2;
                for (let i = 0; i < 40; i += 1) {
                    const u0 = run - i * 0.03, u1 = run - (i + 1) * 0.03;
                    const [x0, y0] = proj(at(u0, 0, p0), W, H), [x1, y1] = proj(at(u1, 0, p1), W, H);
                    b.strokeStyle = rgba('pink', 0.9 * (1 - i / 40)); b.beginPath(); b.moveTo(x0, y0); b.lineTo(x1, y1); b.stroke();
                }
                // 光球：白芯 + 一大圈软光；另有一颗青白的反向跑
                const orb = (u, c, r) => {
                    const [hx, hy, hz] = proj(at(u, 0, p0), W, H);
                    if (hz > 1) return;
                    const g = b.createRadialGradient(hx, hy, 0, hx, hy, r);
                    g.addColorStop(0, rgba('bone', 1)); g.addColorStop(0.12, rgba('bone', 0.95)); g.addColorStop(0.3, rgba(c, 0.55)); g.addColorStop(1, rgba(c, 0));
                    b.fillStyle = g; b.beginPath(); b.arc(hx, hy, r, 0, Math.PI * 2); b.fill();
                };
                orb(run, 'pink', 44 + 14 * f.audio.impact);
                orb(-t * 0.22 + 2.1, 'cyan', 30);
                const show = prog(lt, 0.3, 1.5);
                NODES.forEach(([c, en, zh], i) => {
                    const u = i / NODES.length * Math.PI * 2 + 0.4;
                    const [x, y, z] = proj(at(u, (i % 2 ? 1 : -1) * HW, p0), W, H);
                    if (z > 1) return;
                    a.save(); a.globalAlpha = show;
                    const ng = b.createRadialGradient(x, y, 0, x, y, 24); ng.addColorStop(0, rgba(c, 0.4 * show)); ng.addColorStop(1, rgba(c, 0));
                    b.fillStyle = ng; b.fillRect(x - 24, y - 24, 48, 48);
                    a.strokeStyle = rgba(c, 0.9); a.lineWidth = 1.5; a.beginPath(); a.arc(x, y, 6, 0, Math.PI * 2); a.stroke();
                    a.fillStyle = rgba(c, 0.9); a.beginPath(); a.arc(x, y, 2.2, 0, Math.PI * 2); a.fill();
                    const lx = x + (x > W / 2 ? 18 : -18), al = x > W / 2 ? 'left' : 'right';
                    hud.label(a, `[0${i + 1}] ${en}`, lx, y - 6, { size: 9, align: al, colour: rgba(c, 0.85) });
                    a.font = font('sans', 11, 500); a.fillStyle = rgba('bone', 0.6); a.textAlign = al; a.fillText(zh, lx, y + 9); a.textAlign = 'left';
                    a.restore();
                });
                const line = f.line;
                if (line) {
                    const k = lineIn(f, line);
                    const upper = isLatin(line.fullText);
                    const words = wordsOf(line);
                    let key = keyWord(line); if (key < 0) key = words.length - 1;
                    if (!upper) key = P.util.cjkTail(words);
                    const pre = words.slice(0, key).map(w => w.text).join('').trim();
                    const big = words.slice(key);
                    a.save(); a.globalAlpha = k;
                    if (v === 0) {
                        // 小号大写字 + 粉色衬线斜体关键词，居中在环的上方
                        a.textAlign = 'center';
                        a.font = upper ? font('mono', 12, 700) : font('sans', Math.round(H * 0.034), 600); a.fillStyle = rgba('bone', 0.85);
                        if (pre) a.fillText(fitStr(a, display(pre, true), W * 0.5), W / 2, H * 0.15);
                        const kt = big.map(w => w.text).join('').trim();
                        const size = fit(a, kt, 'serif', 400, W * 0.56, H * 0.12, 28, 'italic');
                        a.font = font('serif', size, 400, 'italic');
                        const on = prog(t, big[0]?.start - 0.05, big[0]?.start + 0.3);
                        a.fillStyle = rgba('pink', 0.45 + 0.55 * on); a.fillText(kt, W / 2, H * 0.15 + size * 1.02);
                        b.font = a.font; b.textAlign = 'center'; b.fillStyle = rgba('pink', 0.35 * on); b.fillText(kt, W / 2, H * 0.15 + size * 1.02); b.textAlign = 'left';
                        a.textAlign = 'left';
                    } else {
                        // 粗黑大字：变体 1 在环上方，变体 2 在环下方
                        const text = big.map(w => display(w.text, upper)).join('');
                        const size = fit(a, text, 'display', 900, W * 0.6, H * 0.1, 30);
                        a.font = font('display', size, 900);
                        const tw = a.measureText(text).width;
                        const y = v === 1 ? H * 0.2 : H * 0.84;
                        if (pre) { a.font = font('mono', 11, 700); a.fillStyle = rgba('bone', 0.7); a.textAlign = 'center'; a.fillText(fitStr(a, display(pre, true), W * 0.5), W / 2, y - size - 6); a.textAlign = 'left'; }
                        P.util.typeWords(a, big, t, W / 2 - tw / 2, y, { size, fill: rgba('bone', 1), outline: rgba('bone', 0.45), upper });
                    }
                    a.restore();
                }
                hud.label(a, 'TOPOLOGY: MÖBIUS BAND (1 SURFACE, 1 BOUNDARY)', W * 0.035, H * 0.27, { size: 9, colour: rgba('bone', 0.45) });
                hud.label(a, 'CAUSAL EQUATION: PAST = FUTURE  //  NOVA (PINK) & VOYAGER (CYAN) ON ONE SURFACE', W * 0.035, H * 0.27 + 14, { size: 9, colour: rgba('cyan', 0.6) });
                P.util.plateFrame(a, f, W, H, { tag: 'MÖBIUS CAUSAL LOOP', accent: 'pink' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.5 });
                return { bloom: 0.5, halation: 0.03, vignette: 0.55, threshold: 0.95, ca: 0.15 };
            }
        };
    });

    /* ───────────── 奔跑 runway（斜着的绳纹带，Nova 在上面奔跑，歌词沿带子弯着写） ───────────── */

    P.register('runway', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(35, 16 / 9, 0.1, 100);
        const curve = new T.CatmullRomCurve3(Array.from({ length: 27 }, (_, i) => { const x = -6.5 + i * 0.5; return new T.Vector3(x, -0.5 + x * 0.2 + Math.sin(x * 1.7) * 0.16, Math.cos(x * 1.3) * 0.35); }));
        // Both strands wind around the original lyric/runner axis; no solid core.
        const clock = { value: 0 };
        const rails = [];
        for (const side of [0, 1]) {
            const phase = side * Math.PI;
            const strand = new T.CatmullRomCurve3(Array.from({ length: 161 }, (_, i) => {
                const s = i / 160, p = curve.getPointAt(s), tangent = curve.getTangentAt(s);
                const up = new T.Vector3(-tangent.y, tangent.x, 0).normalize();
                const front = new T.Vector3().crossVectors(tangent, up).normalize();
                const angle = s * 6 * Math.PI + phase, radius = 0.05 + 0.115 * s;
                return p.addScaledVector(up, radius * Math.sin(angle)).addScaledVector(front, radius * Math.cos(angle));
            }));
            rails.push(strand);
            const geo = new T.TubeGeometry(strand, 320, side ? 0.009 : 0.012, 6, false);
            const mat = new T.ShaderMaterial({ uniforms: { uT: clock, uSide: { value: side }, uTint: { value: new T.Vector3(...linear(side ? '#c56a91' : '#ddd7df')) } },
                vertexShader: 'varying float vS; void main(){ vS=uv.x; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
                fragmentShader: `varying float vS; uniform float uT,uSide; uniform vec3 uTint;
                    void main(){ float nearSide=.5+.5*cos(18.84956*vS+3.14159*uSide);
                        float d=fract(vS-uT*.13+uSide*.43+.5)-.5;
                        float light=exp(-d*d*950.0);
                        gl_FragColor=vec4(uTint*(.28+.52*nearSide+1.3*light)*mix(.6,1.,vS),1.); }` });
            scene.add(new T.Mesh(geo, mat)); [geo, mat].forEach(eng.track);
        }
        const bg = new eng.Pass('void main() { vec2 d = vUv - vec2(0.5, 0.4); gl_FragColor = vec4(vec3(0.004, 0.0035, 0.006) + vec3(0.009, 0.0025, 0.007) * exp(-dot(d, d) * 6.0), 1.0); }', {});
        let metrics = null;
        const tmp = new T.Vector3();
        const proj = (v3, W, H) => { tmp.copy(v3).project(camera); return [(tmp.x * 0.5 + 0.5) * W, (-tmp.y * 0.5 + 0.5) * H]; };
        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({}).render(out);
                // One continuous traversal per shot, also for historical footfall samples.
                const duration = Math.max(0.001, f.entry.end - f.entry.start);
                const uAt = tt => 0.95 - 0.92 * clamp((tt - f.entry.start) / duration);
                const u = uAt(t);
                camera.aspect = W / H; camera.updateProjectionMatrix();
                const pan = (u - 0.5) * 1.1;
                camera.position.set(0.6 + pan + Math.sin(t * 0.1) * 0.3, 0.6, 8.5);
                camera.lookAt(0.3 + pan, -0.3, 0);
                clock.value = t;
                eng.render3d(scene, camera, out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                // 带子中线投到屏幕上
                const pts = [];
                for (let i = 0; i <= 120; i += 1) pts.push(proj(curve.getPointAt(i / 120), W, H));
                const along = (u) => {
                    const fi = clamp(u) * 120, i = Math.min(119, Math.floor(fi)), r = fi - i;
                    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
                    return { x: x0 + (x1 - x0) * r, y: y0 + (y1 - y0) * r, ang: Math.atan2(y1 - y0, x1 - x0) };
                };
                // 背景往右流的速度线和远星（她往左跑，世界往右退）
                for (let i = 0; i < 22; i += 1) {
                    const h1 = Math.sin(i * 78.233) * 43758.5, r = h1 - Math.floor(h1), sp = 0.25 + r * 0.6, far = i < 12;
                    const x = ((r * 3.7 + t * sp * (far ? 0.25 : 1)) % 1.2 - 0.1) * W, y = H * (0.08 + ((r * 13.1) % 1) * 0.84);
                    if (far) { b.fillStyle = `rgba(235,225,255,${0.25 + 0.35 * r})`; b.fillRect(x, y, 2, 2); continue; }
                    const L = W * (0.05 + 0.1 * r), gs = b.createLinearGradient(x - L, y, x, y);
                    gs.addColorStop(0, 'rgba(255,90,155,0)'); gs.addColorStop(1, `rgba(255,200,230,${0.18 + 0.2 * r})`);
                    b.strokeStyle = gs; b.lineWidth = 1; b.beginPath(); b.moveTo(x - L, y); b.lineTo(x, y); b.stroke();
                }
                // A single hollow facet, sized by the projected opening. Fold away at crossings.
                const age = Math.max(0, t - f.entry.start), slot = Math.floor(age / 3.7);
                const phase = (age - slot * 3.7 - 0.18) / 1.95;
                if (phase > 0 && phase < 1) {
                    const s = 0.49 + phase * 0.31;
                    const [x0, y0] = proj(rails[0].getPoint(s), W, H), [x1, y1] = proj(rails[1].getPoint(s), W, H);
                    const gap = Math.hypot(x1 - x0, y1 - y0), r = Math.min(H * 0.008, gap * 0.26);
                    if (r > 0.5) {
                        const sides = slot % 2 ? 3 : 4;
                        a.save(); a.translate((x0 + x1) / 2, (y0 + y1) / 2);
                        a.rotate(along(s).ang + phase * 0.7); a.scale(1.45, 1);
                        a.strokeStyle = rgba(slot % 2 ? 'pink' : 'bone', 0.62 * Math.sin(Math.PI * phase) * Math.min(1, r / 3));
                        a.lineWidth = Math.min(r * 0.42, Math.max(1, H * 0.0013)); a.beginPath();
                        for (let j = 0; j < sides; j++) {
                            const angle = j * 2 * Math.PI / sides, x = r * Math.cos(angle), y = r * Math.sin(angle);
                            if (j) a.lineTo(x, y); else a.moveTo(x, y);
                        }
                        a.closePath(); a.stroke(); a.restore();
                    }
                }
                // Nova：在带子上往左跑（插画本来就朝左）
                const pos = along(u);
                const sil = prog(t, f.entry.end - 1.8, f.entry.end - 0.6); // 这一镜最后，人慢慢暗成剪影
                const fg = ctx.art?.runFull?.ready ? P.util.figure(ctx, eng, 'runFull', 'full', P.util.FULL) : null;
                const fig = fg?.art;
                if (fig) {
                    // 霓虹线稿人：深色剪影 + 淡淡一层原色 + 白→粉的发光描线（像夜里只剩轮廓在跑）
                    const h = H * 0.34, w = h * fig.w / fig.h;
                    const bob = Math.abs(Math.sin(t * 6)) * H * 0.012;
                    const x = pos.x - w * 0.55, y = pos.y - h * 0.97 - bob;
                    // 身后一团粉色光晕
                    const hg = b.createRadialGradient(x + w * 0.5, y + h * 0.45, 0, x + w * 0.5, y + h * 0.45, h * 0.6); hg.addColorStop(0, rgba('pink', 0.32 * (1 - sil))); hg.addColorStop(1, rgba('pink', 0));
                    b.fillStyle = hg; b.fillRect(x + w * 0.5 - h * 0.6, y + h * 0.45 - h * 0.6, h * 1.2, h * 1.2);
                    if (!P.util.neonFigure(a, b, eng, fg, x, y, w, h, { alpha: 1 - sil * 0.85 })) {
                        P.util.drawCel(a, b, fig, x, y, w, h, { glow: 0.7, tint: '#ff9cc8', alpha: 1 - sil * 0.85 });
                    }
                    if (sil > 0) { a.save(); a.globalAlpha = sil; a.filter = 'brightness(0.06)'; a.drawImage(fig.canvas, x, y, w, h); a.restore(); }
                }
                // Footfall light belongs to the runner, never to an empty rail.
                if (fig) {
                    b.save(); b.globalAlpha = 1; b.globalCompositeOperation = 'source-over'; b.filter = 'none'; b.shadowBlur = 0;
                    const step = Math.PI / 6, n0 = Math.floor(t / step);
                    for (let n = n0; n > n0 - 4; n -= 1) {
                        const tc = n * step, age = t - tc, lc = lt - age;
                        if (lc < 0.3 || age > 0.9) continue;
                        const p0 = along(uAt(tc)), R = P.util.rng(n * 13 + 7);
                        if (age < 0.18) { const fl = b.createRadialGradient(p0.x, p0.y, 0, p0.x, p0.y, 26); fl.addColorStop(0, rgba('bone', 0.7 * (1 - age / 0.18))); fl.addColorStop(1, rgba('pink', 0)); b.fillStyle = fl; b.beginPath(); b.arc(p0.x, p0.y, 26, 0, Math.PI * 2); b.fill(); }
                        for (let i = 0; i < 9; i += 1) {
                            const vx = 60 + 120 * R(), vy = -(50 + 110 * R()), q = age / 0.9;
                            const x = p0.x + vx * age, y = p0.y + vy * age + 260 * age * age, r = 1.8 + 2.2 * R();
                            b.fillStyle = rgba(R() < 0.5 ? 'pink' : 'bone', (1 - q * q) * 0.95); b.beginPath(); b.arc(x, y, r * (1 - q * 0.5), 0, Math.PI * 2); b.fill();
                        }
                    }
                    b.restore();
                }
                // 歌词沿带子下方弯着排：唱到的词粉色放大，没唱的灰
                const line = f.line;
                if (line) {
                    const k = lineIn(f, line);
                    const nominal = Math.round(H * 0.05);
                    a.save(); a.globalAlpha = k;
                    if (metrics?.line !== line || metrics.nominal !== nominal) {
                        a.font = font('serif', nominal, 700);
                        let width = 0;
                        const runs = wordsOf(line).map(w => ({ w, glyphs: E.graphemes(w.text).map(text => {
                            const advance = a.measureText(text).width;
                            width += advance * 1.02;
                            return { text, advance };
                        }) }));
                        metrics = { line, nominal, width, runs };
                    }
                    // 按屏幕上的弧长排字（原来按曲线参数走，带子陡的地方字挤、缓的地方字散，第一个字还会歪出去）
                    // 字排在带子下方一条平行线上，弧长也按这条线量：带子往上拱的地方内侧短，按带子本身量字会挤成一团
                    const off = pts.map((pp, q) => { const A = pts[Math.max(0, q - 1)], B = pts[Math.min(120, q + 1)], an = Math.atan2(B[1] - A[1], B[0] - A[0]); return [pp[0] - Math.sin(an) * H * 0.07, pp[1] + Math.cos(an) * H * 0.07]; });
                    const cum = [0]; for (let q = 1; q <= 120; q += 1) cum.push(cum[q - 1] + Math.hypot(off[q][0] - off[q - 1][0], off[q][1] - off[q - 1][1]));
                    const at = (L) => { let q = 1; while (q < 120 && cum[q] < L) q += 1; const r = clamp((L - cum[q - 1]) / Math.max(1e-3, cum[q] - cum[q - 1])); return { x: off[q - 1][0] + (off[q][0] - off[q - 1][0]) * r, y: off[q - 1][1] + (off[q][1] - off[q - 1][1]) * r }; };
                    // Interpolate the left margin instead of stepping the whole line by 4px.
                    const margin = W * 0.07;
                    let j = 0;
                    while (j < 119 && off[j + 1][0] < margin) j++;
                    const frac = clamp((margin - off[j][0]) / Math.max(1e-6, off[j + 1][0] - off[j][0]));
                    let L0 = cum[j] + frac * (cum[j + 1] - cum[j]);
                    const room = cum[120] * 0.94 - L0;
                    const base = Math.min(nominal, Math.max(14, nominal * room / Math.max(1, metrics.width * 1.12)));
                    a.font = font('serif', nominal, 700);
                    for (const { w, glyphs } of metrics.runs) {
                        const on = sungNow(w, t);
                        const hot = on * (1 - clamp((t - (w.end ?? w.start + 0.4)) / 0.35));
                        const scale = base / nominal, emphasis = scale * (1 + hot * 0.35);
                        a.fillStyle = hot > 0.05 ? rgba('pink', 0.5 + 0.5 * hot) : rgba('bone', on > 0 ? 0.85 : 0.3);
                        for (const { text, advance } of glyphs) {
                            const cw = advance * scale, mid = at(L0 + cw / 2);
                            const pa = at(L0), pb = at(L0 + cw);
                            a.save(); a.translate(mid.x, mid.y); a.rotate(Math.atan2(pb.y - pa.y, pb.x - pa.x));
                            a.scale(emphasis, emphasis); a.fillText(text, -advance / 2, 0); a.restore();
                            L0 += cw * 1.02;
                        }
                    }
                    a.restore();
                }
                P.util.plateFrame(a, f, W, H, { tag: 'LAST SPRINT  //  RIBBON ROAD', accent: 'pink' });
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.4 });
                return { bloom: 0.5, halation: 0.03, vignette: 0.6, threshold: 1.0, ca: 0.2 + f.audio.impact };
            }
        };
    });
    const sungNow = (w, t) => clamp((t - w.start + 0.05) / 0.2);

})(window);
