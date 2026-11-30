/*
 * 映画（mv）舞台的氛围叠层：盖在每个镜头上面的一层「天气」和章节卡。
 *
 *   create(eng, style) → { render(target, f, tl, s), dispose() }
 *
 * 天气跟着歌词意象走（mv-motifs.js 给每个镜头记下的 motifs）：唱雪落雪、唱雨下雨、唱花飘花瓣、
 * 唱光和火飘火星、唱星划流星。粒子位置只由时间算（不存状态），拖进度条、暂停都对得上。
 * 换段时右上角打一张章节卡（第几章 + 这段的关键词 + 时间码），像电影的章节标题。
 */
(function (global) {
    'use strict';

    const E = global.MusicStageMvEngine;
    if (!E) return;
    const { clamp, prog, ease, rgba, font, hash, timecode } = E;

    // 意象 → 天气；镜头本身已经有这种东西时不再叠
    const WEATHER = Object.freeze({ snow: 'snow', rain: 'rain', flower: 'petals', light: 'embers', star: 'meteors', night: 'meteors' });
    const OWN = Object.freeze({
        snow: ['snowtouch', 'snowflake', 'finale'],
        meteors: ['starroad', 'crystal', 'blackhole', 'title', 'cloudsea'],
        embers: ['crystal'],
        rain: ['fogwindow'],
        petals: []
    });
    const TYPES = Object.freeze(['snow', 'rain', 'petals', 'embers', 'meteors']);
    const NAME = Object.freeze({ snow: 'SNOW', star: 'STARS', sea: 'SEA', sky: 'SKY', city: 'CITY', rain: 'RAIN', light: 'LIGHT', flower: 'BLOOM', letter: 'LETTERS', time: 'TIME', heart: 'HEART', road: 'ROAD', night: 'NIGHT', wind: 'WIND', music: 'MUSIC' });
    const KIND = Object.freeze({ verse: 'VERSE', chorus: 'CHORUS', bridge: 'BRIDGE' });

    const weatherOf = (entry) => {
        if (!entry?.motifs?.length) return null;
        for (const { m, s } of entry.motifs) {
            const w = WEATHER[m];
            if (w && s >= 2 && !OWN[w].includes(entry.plate)) return w;
        }
        return null;
    };

    // 每段第一镜记下章节号和标题（按时间轴缓存一次）
    const chaptersOf = (tl) => {
        const out = new Map();
        let n = 0;
        tl.entries.forEach((e, i) => {
            if (!KIND[e.kind]) return;
            const prev = tl.entries[i - 1];
            if (prev && prev.section === e.section && KIND[prev.kind]) return;
            n += 1;
            // 标题：这一整段里最突出的意象词；没有就用段落名
            const sec = tl.entries.filter(x => x.section === e.section && KIND[x.kind]);
            const score = new Map(), word = new Map();
            sec.forEach(x => (x.motifs || []).forEach(({ m, s, w }) => { score.set(m, (score.get(m) || 0) + s); if (!word.has(m) && w) word.set(m, w); }));
            const top = [...score.entries()].sort((a, b) => b[1] - a[1])[0];
            out.set(e, { n, word: top ? word.get(top[0]) : '', tag: top ? NAME[top[0]] : KIND[e.kind], kind: KIND[e.kind] });
        });
        return out;
    };

    const create = (eng, style = 'mv') => {
        const T = eng.T;
        const mk = () => {
            const canvas = document.createElement('canvas');
            const g = canvas.getContext('2d');
            const tex = new T.CanvasTexture(canvas);
            tex.colorSpace = T.NoColorSpace ?? '';
            tex.premultiplyAlpha = true;
            tex.generateMipmaps = false;
            tex.minFilter = T.LinearFilter;
            tex.magFilter = T.LinearFilter;
            return { canvas, g, tex, dirty: false };
        };
        const flat = mk(), glow = mk();
        const level = Object.fromEntries(TYPES.map(k => [k, 0]));
        let chapters = null, chaptersTl = null, lastT = null;

        const begin = (L, w, h, scale) => {
            if (L.canvas.width !== w || L.canvas.height !== h) { L.canvas.width = w; L.canvas.height = h; L.tex.dispose(); L.dirty = true; }
            const g = L.g;
            if (L.dirty) { g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, w, h); }
            g.setTransform(scale, 0, 0, scale, 0, 0);
            g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
            L.dirty = false;
            return g;
        };

        /* ---------- 天气 ---------- */
        const snow = (g, f, k) => {
            const { W, H, t } = f, n = Math.round(70 * k) + 10;
            g.fillStyle = 'rgba(244,246,255,1)';
            for (let i = 0; i < n; i += 1) {
                const z = 0.35 + hash(i * 3.1) * 0.65, v = 40 + 70 * z;
                const y = ((hash(i * 7.7) * (H + 80) + t * v) % (H + 80)) - 40;
                const x = (hash(i * 1.3) * (W + 120) + Math.sin(t * 0.6 + i) * 30 * z + t * 12) % (W + 120) - 60;
                g.globalAlpha = k * (0.35 + 0.55 * z);
                g.beginPath(); g.arc(x, y, 1.2 + 2.6 * z, 0, Math.PI * 2); g.fill();
            }
        };
        const rain = (g, f, k) => {
            const { W, H, t } = f, n = Math.round(110 * k) + 20;
            g.strokeStyle = 'rgba(200,220,255,1)';
            g.lineCap = 'round';
            for (let i = 0; i < n; i += 1) {
                const z = 0.3 + hash(i * 5.3) * 0.7, v = 900 + 900 * z, len = 30 + 60 * z;
                const y = ((hash(i * 2.9) * (H + 200) + t * v) % (H + 200)) - 100;
                const x = (hash(i * 9.1) * (W + 200) - y * 0.18 + W) % (W + 200) - 100;
                g.globalAlpha = k * (0.12 + 0.28 * z);
                g.lineWidth = 0.8 + 1.4 * z;
                g.beginPath(); g.moveTo(x, y); g.lineTo(x - len * 0.18, y + len); g.stroke();
            }
            // 地上一层薄薄的水汽
            const fog = g.createLinearGradient(0, H * 0.7, 0, H);
            fog.addColorStop(0, 'rgba(150,170,210,0)'); fog.addColorStop(1, 'rgba(150,170,210,0.16)');
            g.globalAlpha = k; g.fillStyle = fog; g.fillRect(0, H * 0.7, W, H * 0.3);
        };
        const petals = (g, f, k) => {
            const { W, H, t } = f, n = Math.round(34 * k) + 6;
            for (let i = 0; i < n; i += 1) {
                const z = 0.4 + hash(i * 4.1) * 0.6, v = 50 + 60 * z;
                const y = ((hash(i * 6.3) * (H + 100) + t * v) % (H + 100)) - 50;
                const x = (hash(i * 8.9) * (W + 200) + t * (60 + 40 * z) + Math.sin(t * 1.1 + i * 2) * 40) % (W + 200) - 100;
                const rot = t * (1 + hash(i) * 2) + i, flip = Math.abs(Math.cos(t * 1.7 + i * 1.3));
                g.save(); g.translate(x, y); g.rotate(rot); g.scale(1, 0.25 + 0.75 * flip);
                g.globalAlpha = k * (0.55 + 0.4 * z);
                g.fillStyle = i % 3 ? 'rgba(255,183,206,1)' : 'rgba(255,222,232,1)';
                const r = 5 + 7 * z;
                g.beginPath(); g.moveTo(0, -r); g.quadraticCurveTo(r, 0, 0, r); g.quadraticCurveTo(-r * 0.7, 0, 0, -r); g.fill();
                g.restore();
            }
        };
        const embers = (g, f, k) => {
            const { W, H, t } = f, n = Math.round(46 * k) + 8, kick = 1 + (f.audio?.impact || 0) * 1.5;
            for (let i = 0; i < n; i += 1) {
                const z = 0.3 + hash(i * 2.2) * 0.7, v = 40 + 90 * z;
                const y = H + 40 - ((hash(i * 5.5) * (H + 80) + t * v) % (H + 80));
                const x = hash(i * 3.7) * W + Math.sin(t * 0.9 + i * 1.7) * 50;
                const life = clamp(1 - Math.abs(y / H - 0.55) * 1.6);
                const fl = 0.6 + 0.4 * Math.sin(t * 9 + i * 3);
                g.globalAlpha = clamp(k * life * fl * (0.4 + 0.6 * z) * kick);
                g.fillStyle = i % 4 ? 'rgba(255,170,80,1)' : 'rgba(255,230,170,1)';
                g.beginPath(); g.arc(x, y, 1.4 + 2.4 * z, 0, Math.PI * 2); g.fill();
            }
        };
        const meteors = (g, f, k) => {
            const { W, H, t } = f;
            // 大约每 2.5 秒一颗，从右上往左下划过
            const P = 2.5, n0 = Math.floor(t / P);
            for (let j = n0 - 1; j <= n0; j += 1) {
                const st = j * P + hash(j * 1.9) * 1.2, a = (t - st) / 0.9;
                if (a < 0 || a > 1) continue;
                const x0 = W * (0.35 + hash(j * 4.4) * 0.6), y0 = H * (0.04 + hash(j * 2.7) * 0.3), L = 260 + hash(j) * 220;
                const hx = x0 - a * L * 1.4, hy = y0 + a * L * 0.55;
                const fade = Math.sin(a * Math.PI) * k;
                const grad = g.createLinearGradient(hx, hy, hx + L * 0.6, hy - L * 0.24);
                grad.addColorStop(0, `rgba(255,240,250,${fade})`); grad.addColorStop(1, 'rgba(255,140,190,0)');
                g.globalAlpha = 1; g.strokeStyle = grad; g.lineWidth = 2.2; g.lineCap = 'round';
                g.beginPath(); g.moveTo(hx, hy); g.lineTo(hx + L * 0.6, hy - L * 0.24); g.stroke();
                g.fillStyle = `rgba(255,250,255,${fade})`; g.beginPath(); g.arc(hx, hy, 2.6, 0, Math.PI * 2); g.fill();
            }
        };
        const DRAW = { snow: [snow, false], rain: [rain, false], petals: [petals, false], embers: [embers, true], meteors: [meteors, true] };

        /* ---------- 章节卡 ---------- */
        // 浅底的镜头（纸、笔记本）用墨色字，其余用骨白
        const LIGHT = new Set(['paper', 'notebook']);
        const chapterCard = (g, f, card, lt) => {
            const a = prog(lt, 0.3, 0.9, ease.outCubic) * (1 - prog(lt, 3.4, 4.2, ease.inCubic));
            if (a <= 0.003) return;
            const { W, H } = f, cx = W / 2, y = H * 0.095;
            const light = LIGHT.has(f.entry.plate);
            const ink = light ? 'rgba(40,30,28,' : 'rgba(239,232,220,';
            g.save();
            g.globalAlpha = a;
            g.textAlign = 'center'; g.textBaseline = 'alphabetic';
            const head = `CHAPTER ${String(card.n).padStart(2, '0')}`;
            g.font = font('mono', 14, 600);
            g.fillStyle = light ? 'rgba(190,40,80,0.95)' : rgba('pink', 0.95);
            g.fillText(head, cx, y);
            // 两边细线从中间往外长
            const hw = g.measureText(head).width / 2 + 14, lw = 150 * prog(lt, 0.35, 1.4, ease.outCubic);
            g.fillStyle = `${ink}0.5)`;
            g.fillRect(cx - hw - lw, y - 5, lw, 1.2); g.fillRect(cx + hw, y - 5, lw, 1.2);
            const word = card.word || card.tag;
            const latin = /^[\x20-\x7e]+$/.test(word);
            const rise = (1 - prog(lt, 0.3, 1.2, ease.outCubic)) * 14;
            g.font = latin ? font('serif', 50, 400, 'italic') : font('serif', 52, 700);
            if (!light) { g.shadowColor = 'rgba(0,0,0,0.6)'; g.shadowBlur = 16; }
            g.fillStyle = `${ink}0.96)`;
            // 字距拉开一点，像片名
            const text = latin ? word.toLowerCase() : [...word].join('\u2009');
            g.fillText(text, cx, y + 60 + rise);
            g.shadowBlur = 0;
            g.font = font('mono', 12, 400);
            g.fillStyle = `${ink}0.6)`;
            g.fillText(`${card.tag === card.kind ? '' : `${card.tag}  ·  `}${card.kind}  ·  ${timecode(f.entry.start).slice(0, 5)}`, cx, y + 88);
            g.restore();
        };

        // 海报版章节卡：红块里米色字，从左边推进来
        const posterCard = (g, f, card, lt) => {
            const a = prog(lt, 0.15, 0.45, ease.outExpo) * (1 - prog(lt, 3.2, 3.6, ease.inCubic));
            if (a <= 0.003) return;
            const { W, H } = f;
            const word = card.word || card.tag;
            g.save();
            g.font = font('sans', 44, 900);
            const tw = g.measureText(word).width;
            const w = tw + 200, h = 64, x = W / 2 - w / 2 - (1 - a) * 80, y = H * 0.075;
            g.globalAlpha = Math.min(1, a * 1.2);
            g.fillStyle = '#e23a2e'; g.fillRect(x, y, w * a, h);
            g.fillStyle = '#141214'; g.fillRect(x, y + h, w * a, 6);
            g.fillStyle = '#efe6d6';
            g.font = font('narrow', 18, 700); g.textBaseline = 'middle';
            g.fillText(`第 ${String(card.n).padStart(2, '0')} 章`, x + 22, y + h / 2 + 1);
            g.font = font('sans', 44, 900);
            g.fillText(word, x + 150, y + h / 2 + 2);
            g.restore();
        };
        // 调色：按这一镜的意象给画面四周染一层颜色（小画布放大，便宜）
        const GRADE = Object.freeze({ snow: [150, 190, 255], rain: [90, 160, 190], flower: [255, 150, 190], light: [255, 170, 90], star: [190, 160, 255], night: [110, 90, 220], sea: [80, 170, 220], sky: [170, 200, 240], city: [255, 120, 170], heart: [255, 110, 150], letter: [255, 210, 160], time: [220, 200, 150], road: [120, 220, 230], wind: [180, 230, 220], music: [255, 120, 200] });
        const tint = mk();
        tint.canvas.width = 32; tint.canvas.height = 18;
        const tintCol = [0, 0, 0];
        let tintLevel = 0, tintKey = '';
        const gradeOf = (entry) => {
            const m = entry?.motifs?.find(x => GRADE[x.m] && x.s >= 1.5);
            return m ? GRADE[m.m] : null;
        };
        // 最后一段副歌：前面各章的关键词像回忆一样从下面慢慢飘上来（很淡）
        let memo = null, memoTl = null;
        const memoryOf = (tl) => {
            if (memoTl === tl) return memo;
            memoTl = tl;
            const chs = [...chaptersOf(tl).entries()];
            let last = -1;
            tl.entries.forEach((e) => { if (e.kind === 'chorus') last = Math.max(last, e.section); });
            const words = [];
            chs.forEach(([e, c]) => { if (e.section !== last && c.word && !words.includes(c.word)) words.push(c.word); });
            memo = last >= 0 && words.length >= 2 ? { section: last, words } : null;
            return memo;
        };
        const memories = (g, f, mem) => {
            const { W, H, t } = f;
            const k = prog(f.t - f.entry.start, 0, 2.5, ease.inOutSine);
            const n = Math.min(10, mem.words.length * 3);
            g.save();
            g.textAlign = 'center';
            for (let i = 0; i < n; i += 1) {
                const w = mem.words[i % mem.words.length];
                const latin = /^[\x20-\x7e]+$/.test(w);
                const size = 60 + hash(i * 4.4) * 90;
                const period = 14 + hash(i * 2.9) * 8, ph = ((t + hash(i * 6.1) * period) % period) / period;
                const x = W * (0.08 + hash(i * 3.3) * 0.84) + Math.sin(t * 0.3 + i) * 20;
                const y = H * (1.1 - ph * 1.3);
                g.globalAlpha = k * Math.sin(ph * Math.PI) * (0.06 + 0.07 * hash(i * 8.8));
                g.font = latin ? font('serif', size, 400, 'italic') : font('serif', size, 700);
                g.fillStyle = 'rgba(255,225,235,1)';
                g.fillText(latin ? w.toLowerCase() : w, x, y);
            }
            g.restore();
        };
        const render = (target, f, tl, s = {}) => {
            const w = eng.size.w, h = eng.size.h;
            if (!w || !h) return;
            const scale = h / f.H;
            const entry = f.entry;
            // 拖动进度条或跳歌时不要慢慢淡：直接跳到目标
            const jump = lastT === null || Math.abs(f.t - lastT) > 1;
            const dt = jump ? 1 : clamp(f.t - lastT, 0, 0.1);
            lastT = f.t;
            const want = s.reducedMotion || style !== 'mv' ? null : weatherOf(entry);
            const power = f.audio?.power || 0;
            TYPES.forEach((k) => {
                const goal = k === want ? clamp(0.75 + power * 0.5, 0, 1.2) : 0;
                level[k] = jump ? goal : level[k] + (goal - level[k]) * Math.min(1, dt * 1.6);
            });
            if (tl !== chaptersTl) { chaptersTl = tl; chapters = chaptersOf(tl); }
            const card = chapters.get(entry) || null;
            const lt = f.t - entry.start;
            // 调色层：颜色和强度都慢慢跟过去
            const gc = style === 'mv' && !s.reducedMotion ? gradeOf(entry) : null;
            const gl = gc ? 1 : 0;
            tintLevel = jump ? gl : tintLevel + (gl - tintLevel) * Math.min(1, dt * 1.2);
            if (gc) for (let i = 0; i < 3; i += 1) tintCol[i] = jump || tintLevel < 0.02 ? gc[i] : tintCol[i] + (gc[i] - tintCol[i]) * Math.min(1, dt * 1.2);
            if (tintLevel > 0.01) {
                const key = `${tintCol.map(Math.round).join(',')}|${tintLevel.toFixed(2)}`;
                if (key !== tintKey) {
                    tintKey = key;
                    const g = tint.g, c = tintCol.map(Math.round).join(',');
                    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, 32, 18);
                    const rg = g.createRadialGradient(16, 9, 4, 16, 9, 19);
                    rg.addColorStop(0, `rgba(${c},0)`); rg.addColorStop(1, `rgba(${c},${0.16 * tintLevel})`);
                    g.fillStyle = rg; g.fillRect(0, 0, 32, 18);
                    tint.tex.needsUpdate = true;
                }
                eng.comp(tint.tex, target, { mode: 'normal' });
            }
            const mem = style === 'mv' && !s.reducedMotion ? memoryOf(tl) : null;
            const recall = Boolean(mem && entry.section === mem.section && entry.kind === 'chorus');
            const anyFlat = TYPES.some(k => !DRAW[k][1] && level[k] > 0.01) || (card && lt < 4.3) || recall;
            const anyGlow = TYPES.some(k => DRAW[k][1] && level[k] > 0.01);
            if (anyFlat || flat.drawn) {
                const g = begin(flat, w, h, scale);
                flat.dirty = true;
                if (anyFlat) {
                    TYPES.forEach((k) => { if (!DRAW[k][1] && level[k] > 0.01) { g.save(); DRAW[k][0](g, f, Math.min(1, level[k])); g.restore(); } });
                    if (recall) memories(g, f, mem);
                    if (card && lt < 4.3) (style === 'mv' ? chapterCard : posterCard)(g, f, card, lt);
                    flat.tex.needsUpdate = true;
                    eng.comp(flat.tex, target, { mode: 'normal' });
                }
                flat.drawn = anyFlat;
            }
            if (anyGlow || glow.drawn) {
                const g = begin(glow, w, h, scale);
                glow.dirty = true;
                if (anyGlow) {
                    TYPES.forEach((k) => { if (DRAW[k][1] && level[k] > 0.01) { g.save(); DRAW[k][0](g, f, Math.min(1, level[k])); g.restore(); } });
                    glow.tex.needsUpdate = true;
                    eng.comp(glow.tex, target, { mode: 'add', gain: 1.8 });
                }
                glow.drawn = anyGlow;
            }
        };

        const dispose = () => { flat.tex.dispose(); glow.tex.dispose(); tint.tex.dispose(); };
        return { render, dispose, levels: level };
    };

    global.MusicStageMvAtmos = Object.freeze({ create, weatherOf, chaptersOf, WEATHER });
})(window);
