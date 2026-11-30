/*
 * 映画（mv）舞台的分镜库（八）：片尾字幕（credits）。片尾够长时由 finale 在片尾卡之后调用。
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
    const { clamp, ease, prog, rgba, font, timecode, isLatin } = E;

    // 每种分镜在镜头表里的名字
    const NAMES = Object.freeze({
        title: 'OPENING TITLE', snowtouch: 'FIRST SNOW', portrait: 'PORTRAIT', paper: 'RELEASE FORM', lake: 'MIRROR LAKE',
        cloudsea: 'SEA OF CLOUDS', tunnel: 'SIGNAL CORRIDOR', snowflake: 'SNOWFLAKE', notebook: 'NOTEBOOK', cards: 'FILM TOWER',
        kinetic: 'TYPE IN MOTION', crystal: 'CRYSTAL', runway: 'RUNWAY', starroad: 'STAR ROAD', blackhole: 'EVENT HORIZON',
        city: 'CITY AT NIGHT', mobius: 'MÖBIUS', atlas: 'ATLAS', scope: 'OSCILLOSCOPE', finale: 'FINALE', letter: 'LETTER',
        record: 'RECORD SLEEVE', credits: 'CREDITS'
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

    global.MusicStageMvCredits = Object.freeze({ NAMES, nameOf });
})(window);
