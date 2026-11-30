/*
 * 映画（mv）舞台的分镜库（八）：片尾字幕（credits，片尾够长时由 finale 在片尾卡之后调用）、唱片（record）。
 * 约定同 mv-plates.js；工具从 MusicStageMvEngine / MusicStageMvPlates.util 取。
 *
 * 像电影的片尾：曲名、主演、歌手、专辑，然后是这首歌的「镜头表」（每一镜的时间码和名字）
 * 和「章节」（每段的关键词），最后停在 thank you for listening。内容全由这首歌的时间轴生成。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    const P = global.MusicStageMvPlates;
    if (!E || !P) return;
    const { clamp, ease, prog, rgba, font, timecode, isLatin, hud } = E;
    const display = (s, upper) => (upper && isLatin(s) ? s.toUpperCase() : s);

    // 每种分镜在镜头表里的名字
    const NAMES = Object.freeze({
        title: 'OPENING TITLE', snowtouch: 'FIRST SNOW', portrait: 'PORTRAIT', paper: 'RELEASE FORM', lake: 'MIRROR LAKE',
        cloudsea: 'SEA OF CLOUDS', tunnel: 'SIGNAL CORRIDOR', snowflake: 'SNOWFLAKE', notebook: 'NOTEBOOK', cards: 'FILM TOWER',
        kinetic: 'TYPE IN MOTION', crystal: 'CRYSTAL', runway: 'RUNWAY', starroad: 'STAR ROAD', blackhole: 'EVENT HORIZON',
        city: 'CITY AT NIGHT', mobius: 'MÖBIUS', atlas: 'ATLAS', scope: 'OSCILLOSCOPE', finale: 'FINALE', letter: 'LETTER',
        record: 'RECORD SLEEVE', fogwindow: 'FOGGED WINDOW', credits: 'CREDITS'
    });
    const nameOf = id => NAMES[id] || String(id || '').toUpperCase();

    P.register('credits', (ctx) => {
        const { eng } = ctx;
        const bg = new eng.Pass(`
uniform float uT;
void main() {
    vec2 px = fragPx();
    vec2 uv = vUv - 0.5;
    vec3 col = vec3(0.006, 0.005, 0.009);
    // 中间一条很淡的暖光带，像放映机漏出来的光
    col += vec3(0.02, 0.009, 0.013) * exp(-uv.x * uv.x * 18.0) * (0.8 + 0.2 * sin(uT * 0.4));
    col += (hash12(floor(px / 3.0) + floor(uT * 12.0)) - 0.5) * 0.004;
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 } });

        // 按时间轴排一次字幕表：[{ kind, a, b }]
        let rows = null, rowsKey = '';
        const build = (f) => {
            const tl = ctx.timeline;
            const key = `${f.track.title}|${tl?.entries?.length || 0}|${f.duration}`;
            if (rows && rowsKey === key) return rows;
            rowsKey = key;
            const out = [];
            const title = String(f.track.title || 'UNTITLED').replace(/\.[a-z0-9]{2,4}$/i, '');
            out.push({ kind: 'title', a: title });
            out.push({ kind: 'sub', a: 'a VCP lyric film' });
            out.push({ kind: 'gap' });
            out.push({ kind: 'role', a: 'STARRING', b: 'Nova' });
            if (f.track.artist) out.push({ kind: 'role', a: 'VOCALS', b: f.track.artist });
            if (f.track.album) out.push({ kind: 'role', a: 'FROM THE ALBUM', b: f.track.album });
            const sung = (f.lines || []).filter(l => /[\p{L}\p{N}]/u.test(l.fullText || '')).length;
            out.push({ kind: 'role', a: 'LYRICS', b: `${sung} lines` });
            out.push({ kind: 'role', a: 'RUNNING TIME', b: timecode(f.duration).slice(0, 5) });
            out.push({ kind: 'role', a: 'DIRECTED BY', b: 'the music itself' });
            const shots = (tl?.entries || []).filter(e => e.plate !== 'credits');
            if (shots.length) {
                out.push({ kind: 'gap' });
                out.push({ kind: 'head', a: 'SHOT LIST' });
                const seen = new Map();
                shots.forEach((e, i) => {
                    const n = (seen.get(e.plate) || 0) + 1;
                    seen.set(e.plate, n);
                    out.push({ kind: 'shot', a: timecode(e.start).slice(0, 5), b: `${String(i + 1).padStart(2, '0')}  ${nameOf(e.plate)}${n > 1 ? ` ${['', '', 'II', 'III', 'IV', 'V', 'VI'][n] || n}` : ''}`, cut: e.cut });
                });
            }
            const chapters = tl && global.MusicStageMvAtmos?.chaptersOf ? [...global.MusicStageMvAtmos.chaptersOf(tl).values()] : [];
            if (chapters.length) {
                out.push({ kind: 'gap' });
                out.push({ kind: 'head', a: 'CHAPTERS' });
                chapters.forEach(c => out.push({ kind: 'role', a: `CHAPTER ${String(c.n).padStart(2, '0')}`, b: c.word || c.tag }));
            }
            out.push({ kind: 'gap' }); out.push({ kind: 'gap' });
            out.push({ kind: 'end', a: 'thank you for listening' });
            rows = out;
            return out;
        };
        const HEIGHT = { title: 96, sub: 44, gap: 46, role: 40, head: 58, shot: 30, end: 60 };

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({ uT: t }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const list = build(f);
                const total = list.reduce((s, r) => s + HEIGHT[r.kind], 0);
                const dur = Math.max(6, f.creditsDur || (f.entry.end - f.entry.start));
                // 从画面底下滚上来，最后一行在结束前 3 秒停在画面中间
                // 片名先出现在画面中下方，最后一行在结束前 3 秒停在画面中间
                const travel = total + H * 0.12;
                const y0 = H * 0.62 - travel * prog(lt, 1.2, dur - 3, x => x);
                const cx = W / 2;
                const kIn = prog(lt, 0, 1.2, ease.outCubic);
                a.save(); a.globalAlpha = kIn;
                let y = y0;
                list.forEach((r) => {
                    const h = HEIGHT[r.kind];
                    const yy = y + h * 0.7;
                    y += h;
                    if (yy < -60 || yy > H + 60) return;
                    // 上下边缘渐隐
                    const edge = clamp(Math.min(yy / (H * 0.16), (H - yy) / (H * 0.16)));
                    a.globalAlpha = kIn * edge;
                    if (r.kind === 'title') {
                        const latin = isLatin(r.a);
                        a.font = font(latin ? 'serif' : 'sans', 64, latin ? 400 : 700, latin ? 'italic' : '');
                        a.textAlign = 'center'; a.fillStyle = rgba('bone', 0.98);
                        a.fillText(r.a, cx, yy);
                    } else if (r.kind === 'sub') {
                        a.font = font('serif', 22, 400, 'italic'); a.textAlign = 'center'; a.fillStyle = rgba('pink', 0.9);
                        a.fillText(r.a, cx, yy);
                    } else if (r.kind === 'head') {
                        a.font = font('mono', 14, 700); a.textAlign = 'center'; a.fillStyle = rgba('gold', 0.95);
                        a.fillText(`—  ${r.a}  —`, cx, yy);
                    } else if (r.kind === 'role') {
                        a.font = font('mono', 13, 500); a.textAlign = 'right'; a.fillStyle = rgba('bone', 0.5);
                        a.fillText(r.a, cx - 18, yy);
                        a.font = font('serif', 24, 400); a.textAlign = 'left'; a.fillStyle = rgba('bone', 0.95);
                        a.fillText(r.b, cx + 18, yy);
                    } else if (r.kind === 'shot') {
                        a.font = font('mono', 13, 400); a.textAlign = 'right'; a.fillStyle = rgba('cyan', 0.7);
                        a.fillText(r.a, cx - 18, yy);
                        a.textAlign = 'left'; a.fillStyle = rgba('bone', 0.8);
                        a.fillText(r.b, cx + 18, yy);
                    } else if (r.kind === 'end') {
                        a.font = font('serif', 36, 400, 'italic'); a.textAlign = 'center'; a.fillStyle = rgba('gold', 1);
                        a.fillText(r.a, cx, yy);
                        b.globalAlpha = a.globalAlpha * 0.5;
                        b.font = a.font; b.textAlign = 'center'; b.fillStyle = rgba('gold', 0.6);
                        b.fillText(r.a, cx, yy);
                        b.globalAlpha = 1;
                    }
                });
                a.restore();
                a.textAlign = 'left';
                // 中缝一根细竖线，像胶片的片边
                a.fillStyle = rgba('bone', 0.06 * kIn); a.fillRect(cx - 0.5, 0, 1, H);
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.6 });
                const toEnd = f.duration - t;
                return { bloom: 0.5, halation: 0.1, vignette: 0.7, grain: 0.45, fade: f.entry.kind === 'outro' ? 1 - clamp(toEnd / 3) : 0 };
            }
        };
    });

    /* ───────────── 唱片 record（这首歌的封面做成唱片封套，黑胶滑出来转，唱臂落下；歌词压在左下） ───────────── */

    P.register('record', (ctx) => {
        const { eng } = ctx;
        const { drawLine, translationOf, lineIn, fitStr, rng } = P.util;
        const bg = new eng.Pass(`
uniform float uT; uniform float uPow;
void main() {
    vec2 px = fragPx();
    vec2 uv = vUv;
    // 暗房间：左上冷、右下一盏粉色霓虹灯打过来
    vec3 col = mix(vec3(0.012, 0.012, 0.026), vec3(0.03, 0.012, 0.03), uv.x);
    float d = length((uv - vec2(0.86, 0.22)) * vec2(1.6, 1.0));
    col += vec3(0.5, 0.08, 0.22) * exp(-d * d * 6.0) * (0.08 + 0.05 * uPow);
    // 桌面：下三分之一一块深色木纹
    float desk = smoothstep(0.33, 0.325, uv.y);
    float grain = fbm(vec2(px.x * 0.004, px.y * 0.06)) * 0.5 + 0.5;
    col = mix(col, vec3(0.022, 0.011, 0.009) * (0.7 + 0.5 * grain), desk);
    col += vec3(0.4, 0.1, 0.2) * desk * exp(-pow((uv.x - 0.7) * 3.0, 2.0)) * 0.05;
    gl_FragColor = vec4(col, 1.0);
}`, { uT: { value: 0 }, uPow: { value: 0 } });

        // 封面：有就用这首歌的封面；没有就画一张 Nova 配色的默认封套
        let sleeve = null, sleeveKey = '';
        const makeSleeve = (f, img) => {
            const S = 900, c = document.createElement('canvas');
            c.width = S; c.height = S;
            const g = c.getContext('2d');
            if (img) {
                const k = Math.max(S / img.width, S / img.height);
                g.drawImage(img, (S - img.width * k) / 2, (S - img.height * k) / 2, img.width * k, img.height * k);
            } else {
                const gr = g.createLinearGradient(0, 0, S, S);
                gr.addColorStop(0, '#0d1230'); gr.addColorStop(1, '#2a0d2a');
                g.fillStyle = gr; g.fillRect(0, 0, S, S);
                g.fillStyle = '#ff5a9b'; g.beginPath(); g.arc(S * 0.62, S * 0.4, S * 0.26, 0, Math.PI * 2); g.fill();
                g.strokeStyle = '#41e2ff'; g.lineWidth = 6; g.beginPath(); g.arc(S * 0.62, S * 0.4, S * 0.33, 0, Math.PI * 2); g.stroke();
                const title = String(f.track.title || 'UNTITLED').replace(/\.[a-z0-9]{2,4}$/i, '');
                g.fillStyle = '#efe8dc';
                g.font = font('display', E.fit(g, title, 'display', 900, S * 0.84, 120, 40), 900);
                g.fillText(title, S * 0.08, S * 0.84);
                g.font = font('mono', 26, 600); g.fillStyle = 'rgba(239,232,220,0.7)';
                g.fillText(`${String(f.track.artist || 'NOVA').toUpperCase()}  ·  VCP RECORDS`, S * 0.08, S * 0.92);
            }
            // 封套磨旧：边缘一圈暗、几道折痕、一层细噪
            const vg = g.createRadialGradient(S / 2, S / 2, S * 0.45, S / 2, S / 2, S * 0.75);
            vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.38)');
            g.fillStyle = vg; g.fillRect(0, 0, S, S);
            const R = rng(77);
            g.strokeStyle = 'rgba(255,255,255,0.07)'; g.lineWidth = 2;
            for (let i = 0; i < 3; i += 1) { g.beginPath(); const y = S * R(); g.moveTo(0, y); g.lineTo(S, y + (R() - 0.5) * 60); g.stroke(); }
            g.fillStyle = 'rgba(255,255,255,0.05)';
            for (let i = 0; i < 1800; i += 1) g.fillRect(R() * S, R() * S, 1.5, 1.5);
            return c;
        };
        // 黑胶：一圈圈纹路 + 中间小圆标（封面缩小）
        let disc = null, discKey = '';
        const makeDisc = (art) => {
            const S = 1000, c = document.createElement('canvas');
            c.width = S; c.height = S;
            const g = c.getContext('2d'), r = S / 2;
            g.translate(r, r);
            g.fillStyle = '#060608'; g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill();
            const R = rng(5);
            for (let k = r * 0.36; k < r * 0.97; k += 2.2) {
                g.strokeStyle = `rgba(255,255,255,${0.025 + R() * 0.035})`;
                g.lineWidth = 0.8; g.beginPath(); g.arc(0, 0, k, 0, Math.PI * 2); g.stroke();
            }
            // 几道空白的曲间隔圈
            [0.5, 0.64, 0.8].forEach((u) => { g.strokeStyle = 'rgba(0,0,0,0.9)'; g.lineWidth = 5; g.beginPath(); g.arc(0, 0, r * u, 0, Math.PI * 2); g.stroke(); });
            g.save(); g.beginPath(); g.arc(0, 0, r * 0.33, 0, Math.PI * 2); g.clip();
            g.drawImage(art, -r * 0.33, -r * 0.33, r * 0.66, r * 0.66);
            g.restore();
            g.strokeStyle = 'rgba(255,255,255,0.25)'; g.lineWidth = 2; g.beginPath(); g.arc(0, 0, r * 0.33, 0, Math.PI * 2); g.stroke();
            g.fillStyle = '#060608'; g.beginPath(); g.arc(0, 0, r * 0.025, 0, Math.PI * 2); g.fill();
            return c;
        };

        return {
            render(f, out) {
                const { W, H, t, lt } = f;
                bg.set({ uT: t, uPow: f.audio?.power || 0 }).render(out);
                const [la, lb] = eng.layers;
                const a = la.clear();
                const b = lb.clear();
                const cover = ctx.cover?.(f.track.cover);
                const key = `${f.track.cover || ''}|${f.track.title}|${cover ? 1 : 0}`;
                if (key !== sleeveKey) { sleeveKey = key; sleeve = makeSleeve(f, cover?.img || null); disc = null; }
                if (!disc || discKey !== key) { discKey = key; disc = makeDisc(sleeve); }
                const dur = f.entry.end - f.entry.start, v = f.entry.variant % 2;
                // 封套在左、唱片往右滑出；第二种机位反过来、整体稍微侧一点
                const S = H * 0.6, sx = v ? W * 0.58 : W * 0.1, sy = H * 0.1;
                const slide = prog(lt, 0.15, 1.5, ease.outCubic);
                const D = S * 0.97, dx = sx + (v ? -1 : 1) * (S * 0.5 + slide * S * 0.55) + S / 2 - (v ? 0 : 0), dy = sy + S / 2;
                const push = prog(lt, 0, Math.max(4, dur), ease.inOutSine);
                a.save();
                a.translate(W / 2, H / 2); a.scale(1 + 0.05 * push, 1 + 0.05 * push); a.translate(-W / 2, -H / 2);
                // 桌面上的影子
                a.fillStyle = 'rgba(0,0,0,0.45)';
                a.beginPath(); a.ellipse(dx, sy + S + 18, D * 0.5, 16, 0, 0, Math.PI * 2); a.fill();
                // 唱片：33⅓ 转（每秒约 0.55 圈），慢慢起转
                const spin = (t - f.entry.start) * 3.49 * prog(lt, 0.8, 2.4, ease.inOutSine) + f.entry.index;
                a.save(); a.translate(dx, dy); a.rotate(spin);
                a.drawImage(disc, -D / 2, -D / 2, D, D);
                a.restore();
                // 不跟着转的反光：两道扇形高光，看起来唱片在转
                a.save(); a.translate(dx, dy);
                [[-0.9, 0.06], [2.24, 0.04]].forEach(([ang, al]) => {
                    const gr = a.createRadialGradient(0, 0, D * 0.18, 0, 0, D * 0.5);
                    gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.6, `rgba(255,220,235,${al + 0.03 * (f.audio?.power || 0)})`); gr.addColorStop(1, 'rgba(255,255,255,0)');
                    a.fillStyle = gr; a.beginPath(); a.moveTo(0, 0); a.arc(0, 0, D * 0.49, ang - 0.28, ang + 0.28); a.closePath(); a.fill();
                });
                a.restore();
                // 唱片边缘一圈粉色霓虹反光，跟着音量亮
                b.save(); b.strokeStyle = `rgba(255,90,155,${0.25 + 0.35 * (f.audio?.power || 0) + 0.3 * (f.audio?.impact || 0)})`; b.lineWidth = 3;
                b.beginPath(); b.arc(dx, dy, D * 0.493, -2.4, -0.6); b.stroke(); b.restore();
                // 封套：盖在唱片上面（唱片从封套口滑出来）
                a.save();
                a.shadowColor = 'rgba(0,0,0,0.6)'; a.shadowBlur = 40; a.shadowOffsetY = 16;
                a.drawImage(sleeve, sx, sy, S, S);
                a.restore();
                // Q 版 Nova 趴在封套角上，跟着拍子轻轻点头
                const chibi = ctx.chibi?.(P.util.expressionOf(f.line));
                if (chibi?.ready) {
                    const ch = S * 0.36, bob = Math.sin(t * 4.2) * 4 + (f.audio?.impact || 0) * 8, cxx = v ? sx + S * 0.02 : sx + S * 0.98 - ch;
                    a.save(); a.translate(cxx + ch / 2, sy + S - ch * 0.52 + bob); a.rotate((v ? -1 : 1) * 0.08);
                    a.shadowColor = 'rgba(0,0,0,0.5)'; a.shadowBlur = 18;
                    a.drawImage(chibi.img, -ch / 2, -ch / 2, ch, ch);
                    a.restore();
                }
                // 封套上斜着扫过一道光
                const sweep = (lt * 0.35) % 1.6 - 0.3;
                a.save(); a.beginPath(); a.rect(sx, sy, S, S); a.clip();
                const sg = a.createLinearGradient(sx + S * sweep - S * 0.3, sy, sx + S * sweep + S * 0.3, sy + S);
                sg.addColorStop(0, 'rgba(255,255,255,0)'); sg.addColorStop(0.5, 'rgba(255,255,255,0.12)'); sg.addColorStop(1, 'rgba(255,255,255,0)');
                a.fillStyle = sg; a.fillRect(sx, sy, S, S);
                a.restore();
                // 唱臂：支点在唱片外侧上方，静止时竖着靠在唱片边上，开唱时转进来，唱针落在外圈
                const armK = prog(lt, 1.3, 2.4, ease.inOutCubic), side = v ? -1 : 1;
                const px0 = dx + side * D * 0.6, py0 = dy - D * 0.4;
                const nx = dx + side * D * 0.36, ny = dy + D * 0.12;
                const L = Math.hypot(nx - px0, ny - py0);
                const aPlay = Math.atan2(ny - py0, nx - px0), aRest = Math.atan2(L, side * D * 0.02);
                const ang = aRest + (aPlay - aRest) * armK;
                a.save(); a.translate(px0, py0);
                // 底座
                a.fillStyle = '#16171c'; a.beginPath(); a.arc(0, 0, 30, 0, Math.PI * 2); a.fill();
                a.strokeStyle = 'rgba(255,255,255,0.18)'; a.lineWidth = 2; a.stroke();
                a.rotate(ang);
                // 配重在支点后面
                a.fillStyle = '#2a2c33'; a.fillRect(-58, -13, 34, 26);
                const mg = a.createLinearGradient(0, -6, 0, 6);
                mg.addColorStop(0, '#f2f3f7'); mg.addColorStop(0.5, '#a9acb7'); mg.addColorStop(1, '#5d606b');
                a.strokeStyle = mg; a.lineWidth = 9; a.lineCap = 'round';
                a.beginPath(); a.moveTo(-24, 0); a.lineTo(L * 0.86, 0); a.lineTo(L, -side * L * 0.05); a.stroke();
                a.save(); a.translate(L, -side * L * 0.05); a.rotate(-side * 0.3);
                a.fillStyle = '#d9dbe2'; a.fillRect(-12, -10, 34, 20);
                a.fillStyle = '#ff5a9b'; a.fillRect(16, -3, 6, 6);
                a.restore();
                a.fillStyle = '#0c0d10'; a.beginPath(); a.arc(0, 0, 9, 0, Math.PI * 2); a.fill();
                a.restore();
                a.restore();
                // 标签
                hud.label(a, `SIDE ${v ? 'B' : 'A'}  //  33⅓ RPM  //  ${String(f.track.album || 'SINGLE').toUpperCase().slice(0, 28)}`, W * 0.07, H * 0.755, { size: 12, colour: rgba('cyan', 0.75) });
                // 歌词压在左下（封套下面）
                const line = f.line;
                if (line) {
                    const k = lineIn(f, line);
                    a.save(); a.globalAlpha = k;
                    const upper = isLatin(line.fullText);
                    a.font = font('display', 58, 900);
                    const size = Math.min(58, 58 * (W * 0.84) / Math.max(1, a.measureText(display(line.fullText, upper)).width));
                    drawLine(a, line, t, W * 0.07, H * 0.84, { size, family: 'display', weight: 900, upper, on: rgba('bone', 1), off: rgba('bone', 0.24), keyColour: rgba('pink', 1) });
                    const tr = translationOf(line);
                    if (tr) { a.font = font('sans', 18, 500); a.fillStyle = rgba('bone', 0.55); a.fillText(fitStr(a, tr, W * 0.8), W * 0.07, H * 0.84 + 36); }
                    a.restore();
                }
                eng.comp(la.upload(), out);
                eng.comp(lb.upload(), out, { mode: 'add', gain: 1.8 });
                return { bloom: 0.6, halation: 0.14, vignette: 0.6, grain: 0.42 };
            }
        };
    });

    global.MusicStageMvCredits = Object.freeze({ NAMES, nameOf });
})(window);
