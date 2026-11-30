/*
 * 映画（mv）舞台的分镜库（六）：胶片塔（cards）。从 mv-plates-extra.js 挪出来，给那边留出余量。
 * 约定同 mv-plates.js；工具从 MusicStageMvEngine / MusicStageMvPlates.util 取。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    if (!E || !P) return;
    const { clamp, ease, prog, rgba, font, hud, wordsOf, fit, isLatin } = E;
    const { display, sung, expressionOf } = P.util;

    P.register('cards', (ctx) => {
        const { eng } = ctx;
        const T = eng.T;
        const scene = new T.Scene();
        const camera = new T.PerspectiveCamera(30, 16 / 9, 0.1, 100);
        const CW = 768, CH = 400;
        const N = 4;
        const cards = [];
        for (let i = 0; i < N; i += 1) {
            const canvas = document.createElement('canvas');
            canvas.width = CW; canvas.height = CH;
            const tex = new T.CanvasTexture(canvas);
            // 普通 RGBA8、着色器里解 sRGB：唱的时候这格每帧重画重传，sRGB 格式会走「读回内存再上传」的慢路
            tex.colorSpace = T.NoColorSpace ?? '';
            tex.premultiplyAlpha = true;
            tex.generateMipmaps = false;
            tex.minFilter = T.LinearFilter;
            const mat = new T.ShaderMaterial({
                transparent: true, depthWrite: false, side: T.DoubleSide,
                blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor,
                uniforms: { tMap: { value: tex }, uGain: { value: 1 }, uFade: { value: 1 } },
                vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
                fragmentShader: `
uniform sampler2D tMap; uniform float uGain; uniform float uFade; varying vec2 vUv;
vec3 srgbDecode(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
void main() { vec4 c = texture2D(tMap, vUv); c.rgb = srgbDecode(c.rgb); gl_FragColor = vec4(c.rgb * uGain, c.a) * uFade; }`
            });
            const geo = new T.PlaneGeometry(3.2, 3.2 * CH / CW);
            const mesh = new T.Mesh(geo, mat);
            scene.add(mesh);
            [tex, mat, geo].forEach(eng.track);
            cards.push({ canvas, g: canvas.getContext('2d'), tex, mat, mesh, key: '' });
        }

        // 画一格胶片：插画铺满（cover 裁切）、左上编号条、底部粗黑大字（唱到的填青色，没唱的空心）
        const ILL = ['bustFront', 'touchSnow', 'withCat', 'standFull', 'bustSide', 'runFull', 'flyFull'];
        const paint = (card, line, t, active, slot) => {
            // 有扁长画框专用的整身图就用它（整个人放得进框）；没有再退回方形半身图
            const ck = `card${((line?.index ?? slot) % 6) + 1}`, wide = Boolean(ctx.art?.[ck]?.ready);
            const key0 = wide ? ck : ILL[(line?.index ?? slot) % ILL.length];
            const fig = ctx.art?.[key0]?.ready ? P.util.figure(ctx, eng, key0, 'bust', P.util.BUST) : P.util.figure(ctx, eng, 'bustSide', 'bust', P.util.BUST);
            const art = fig.art;
            const sungKey = active && line ? wordsOf(line).map(w => Math.round(sung(w, t) * 6)).join('') : (line && line.endTime < t ? -2 : -1); // 只在字的亮度档变了才重画、重传贴图
            const key = `${line?.index}|${key0}|${art ? 1 : 0}|${sungKey}|${slot}`;
            if (card.key === key) return;
            card.key = key;
            const g = card.g;
            g.setTransform(1, 0, 0, 1, 0, 0);
            g.clearRect(0, 0, CW, CH);
            // 每格一种描边色（青/粉/黄轮换），底色是灰蓝石板，底部一条深色字带
            const ACC = [[126, 226, 240], [236, 120, 168], [236, 206, 96]];
            const ac = ACC[(line?.index ?? slot) % ACC.length];
            const acc = (a) => `rgba(${ac[0]},${ac[1]},${ac[2]},${a})`;
            const BAND = CH * 0.27;
            g.fillStyle = '#2c3346'; g.fillRect(6, 6, CW - 12, CH - 12);
            if (art) {
                const winH = CH - 12 - BAND - 10;
                const s = wide ? Math.min((CW - 12) * 0.6 / art.w, winH / art.h) : Math.max((CW - 12) / art.w, (CH - 12) / art.h * 0.95) * 0.82;
                const w = art.w * s, h = art.h * s;
                g.save(); g.beginPath(); g.rect(6, 6, CW - 12, CH - 12 - BAND); g.clip();
                const bgG = g.createLinearGradient(0, 0, 0, CH); bgG.addColorStop(0, '#333b52'); bgG.addColorStop(1, '#262c3d');
                g.fillStyle = bgG; g.fillRect(6, 6, CW - 12, CH - 12);
                // 星点 + 一条地平细线
                const R = P.util.rng((line?.index ?? 0) * 13 + 5);
                for (let i = 0; i < 26; i += 1) { g.fillStyle = `rgba(235,240,255,${0.35 + R() * 0.5})`; g.fillRect(R() * CW, R() * CH * 0.6, 3, 3); }
                g.strokeStyle = acc(0.55); g.lineWidth = 2; g.beginPath(); g.moveTo(CW * 0.1, CH * 0.62); g.lineTo(CW * 0.9, CH * 0.5); g.stroke();
                if (wide) g.drawImage(art.canvas, Math.min(CW * 0.68 - w / 2, CW - 24 - w), 6 + 8 + (winH - h) / 2, w, h);
                else g.drawImage(art.canvas, CW * 0.66 - w / 2, 6 - h * 0.02, w, h);
                g.restore();
            }
            // 底部字带
            g.fillStyle = 'rgba(22,26,38,0.92)'; g.fillRect(6, CH - 6 - BAND, CW - 12, BAND);
            // 边框：外圈细的本色线 + 内细线
            g.lineWidth = 4; g.strokeStyle = acc(active ? 1 : 0.7); g.strokeRect(6, 6, CW - 12, CH - 12);
            g.lineWidth = 1.2; g.strokeStyle = acc(0.35); g.strokeRect(18, 18, CW - 36, CH - 36);
            // 编号条
            g.font = font('mono', 15, 700); g.fillStyle = 'rgba(239,232,220,0.85)';
            g.fillText(`L.${String((line?.index ?? 0) + 1).padStart(3, '0')}  //  ${String(expressionOf(line)).toUpperCase()} RESCUE`, 34, 44);
            if (line) {
                const upper = isLatin(line.fullText);
                const words = wordsOf(line);
                const text = words.map(w => display(w.text, upper)).join('');
                const size = Math.min(72, fit(g, text, 'display', 900, CW * 0.8, 72, 22));
                g.font = font('display', size, 900);
                const tw = g.measureText(text).width;
                let px = Math.max(36, (CW - tw) / 2);
                const y = CH - 6 - BAND / 2 + size * 0.36;
                // 字幕：唱到的字填本色，没唱到的是灰字
                words.forEach((w) => {
                    const sTxt = display(w.text, upper);
                    const ww = g.measureText(sTxt).width;
                    const on = active ? sung(w, t) : (line.endTime < t ? 1 : 0);
                    g.fillStyle = on > 0 ? acc(0.55 + on * 0.45) : 'rgba(120,128,148,0.85)';
                    g.fillText(sTxt, px, y);
                    px += ww;
                });
            }
            card.tex.needsUpdate = true;
        };

        const bg = new eng.Pass(`
void main() {
    vec2 px = fragPx();
    vec3 col = vec3(0.006, 0.007, 0.014);
    vec2 sc = floor(px / 3.0);
    col += vec3(0.6) * step(0.9993, hash12(sc)) * 0.3;
    gl_FragColor = vec4(col, 1.0);
}`, {});
        // 塔的四根青色长线（穿过每格胶片的四个角）
        const wireGeo = new T.BufferGeometry();
        const wirePos = new Float32Array(4 * 2 * 3 + N * 8 * 3);
        wireGeo.setAttribute('position', new T.BufferAttribute(wirePos, 3));
        const wireMat = new T.LineBasicMaterial({ color: new T.Color('#8fd8e8'), transparent: true, opacity: 0.4, depthWrite: false });
        const wires = new T.LineSegments(wireGeo, wireMat);
        scene.add(wires);
        [wireGeo, wireMat].forEach(eng.track);
        const corner = new T.Vector3();

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({}).render(out);
                camera.aspect = W / H;
                camera.setViewOffset(W, H, -W * 0.04, 0, W, H);
                camera.updateProjectionMatrix();
                // 从下往上仰看一座斜着的胶片塔，镜头慢慢往上爬
                // 这一镜几乎正对着卡面（只轻轻歪一点），一格卡占半屏宽，字和插画都看得清；镜头沿塔慢慢往上爬一点
                const climb = f.p * 0.35;
                camera.position.set(0.95 + Math.sin(t * 0.12) * 0.1, -1.0 + climb, 7.6);
                camera.lookAt(0.75, 0.35 + climb, 0);
                const shot = f.shot.length ? f.shot : (f.line ? [f.line] : []);
                let cur = 0;
                shot.forEach((l, i) => { if (t >= l.startTime - 0.35) cur = i; });
                // 前面唱过的、这一镜的、下一句连成一条胶片；当前句放在第二格
                let seq = f.lines && f.lines.length ? f.lines : null;
                let act;
                if (seq) {
                    const focus = shot[cur] || f.next || f.line;
                    act = Math.max(0, focus ? seq.findIndex(l => l.index === focus.index) : 0);
                } else {
                    const prev = (f.prevLines || []).slice().reverse();
                    seq = prev.concat(shot);
                    if (f.next && !seq.includes(f.next)) seq.push(f.next);
                    act = shot.length ? prev.length + cur : prev.length;
                }
                const list = [];
                for (let i = 0; i < N; i += 1) list.push(seq[act + i - 1] || null);
                const switchK = shot[cur] ? prog(t, shot[cur].startTime - 0.35, shot[cur].startTime + 0.25, ease.outCubic) : 1;
                let w = 0;
                const put = (v) => { wirePos[w++] = v.x; wirePos[w++] = v.y; wirePos[w++] = v.z; };
                const cornersOf = (mesh) => [[-1.6, -0.833], [1.6, -0.833], [1.6, 0.833], [-1.6, 0.833]].map(([x, y]) => mesh.localToWorld(corner.set(x, y, 0)).clone());
                const all = [];
                cards.forEach((card, i) => {
                    const line = list[i];
                    card.mesh.visible = Boolean(line) || i === 0;
                    const slot = i - 1 + (1 - switchK);
                    // 切进来时整座胶片塔已经在画面里，只留一点点往前落定
                    const enter = 0.88 + 0.12 * prog(lt, 0, 0.35 + i * 0.05, ease.outCubic);
                    card.mesh.position.set(0.4 - slot * 0.32, slot * 2.0, -slot * 0.3);
                    card.mesh.rotation.set(-0.3, 0.12, 0.2);
                    card.mesh.scale.setScalar(Math.max(0.01, enter));
                    card.mesh.updateMatrixWorld();
                    all.push(cornersOf(card.mesh));
                    if (!line) { card.mat.uniforms.uFade.value = 0; return; }
                    paint(card, line, t, i === 1, i);
                    card.mat.uniforms.uGain.value = i === 1 ? 1.1 : 0.85;
                    card.mat.uniforms.uFade.value = clamp(1 - Math.abs(slot) * 0.12);
                    card.mesh.renderOrder = 10 - Math.abs(Math.round(slot));
                });
                // 四根长线：从最下面一格的角延伸到最上面一格之外
                const lo = all[0], hi = all[all.length - 1];
                for (let c = 0; c < 4; c += 1) {
                    const d = hi[c].clone().sub(lo[c]);
                    put(lo[c].clone().addScaledVector(d, -0.6)); put(hi[c].clone().addScaledVector(d, 0.6));
                }
                // 每格外面再框一圈
                all.forEach((cs) => { for (let c = 0; c < 4; c += 1) { put(cs[c]); put(cs[(c + 1) % 4]); } });
                wireGeo.attributes.position.needsUpdate = true;
                wireGeo.setDrawRange(0, w / 3);
                eng.render3d(scene, camera, out);
                camera.clearViewOffset();
                const [la] = eng.layers;
                const a = la.clear();
                const total = Math.max(1, (f.lines?.length) || 8);
                const line = shot[cur];
                hud.label(a, 'MEMORY REEL', W * 0.035, H * 0.25, { size: 10, colour: rgba('bone', 0.5) });
                a.font = font('mono', 30, 700); a.fillStyle = rgba('bone', 0.95);
                a.fillText(`L.${String(((line || list[1])?.index ?? 0) + 1).padStart(3, '0')} / ${String(total).padStart(3, '0')}`, W * 0.035, H * 0.25 + 36);
                hud.label(a, 'SNOW RESCUE  ·  ARCHIVE', W * 0.035, H * 0.25 + 54, { size: 9, colour: rgba('pink', 0.8) });
                // 右边一条往上走的胶片齿孔带 + 竖排的大号空心行号（宽屏下右边不再空着）
                {
                    const sx = W * 0.925, sw = 26, hole = 14, gap = 26, off = (t * 40) % gap;
                    a.fillStyle = 'rgba(126,240,255,0.05)'; a.fillRect(sx, 0, sw, H);
                    a.strokeStyle = 'rgba(126,240,255,0.22)'; a.lineWidth = 1; a.strokeRect(sx, -2, sw, H + 4);
                    for (let y = -off; y < H; y += gap) { a.beginPath(); a.roundRect ? a.roundRect(sx + 6, y, sw - 12, hole, 3) : a.rect(sx + 6, y, sw - 12, hole); a.stroke(); }
                    const no = String(((line || list[1])?.index ?? 0) + 1).padStart(3, '0');
                    a.save(); a.translate(sx - H * 0.125 - 10, H * 0.5); a.rotate(Math.PI / 2); // 转 90° 后字形往右长，锚点放在齿孔带左边一个字高处
                    a.font = font('mono', Math.round(H * 0.16), 700); a.textAlign = 'center';
                    a.strokeStyle = 'rgba(126,240,255,0.18)'; a.lineWidth = 1.2; a.strokeText(no, 0, 0);
                    a.font = font('mono', 10, 700); a.fillStyle = 'rgba(126,240,255,0.45)'; a.fillText("FRAME  ·  SNOW RESCUE  ·  KEEP ROLLING", 0, 16);
                    a.restore();
                }
                P.util.plateFrame(a, f, W, H, { tag: 'CHRONOLOGICAL MEMORY FILM', accent: 'cyan' });
                eng.comp(la.upload(), out);
                return { bloom: 0.45, halation: 0.04, ca: 0.2 + f.audio.impact, vignette: 0.6, threshold: 1.0 };
            }
        };
    });
})(window);
