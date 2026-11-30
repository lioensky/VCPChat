/*
 * 映画（mv）舞台的「导演」：读歌词时间，把整首歌剪成一串镜头。
 *
 *   build(lines, duration, seed, script?) → { entries, at(t) }
 *   entries: [{ plate, start, end, kind, section, lines: [行下标], variant, flash, cut }]
 *
 * 不靠人工：先按长空档切出前奏、段落、间奏、尾声；一句在全曲出现两次以上算「重复句」，
 * 重复句占一半以上的段落当副歌。段落里每两句左右一个镜头，按段落类型从分镜库里挑，
 * 相邻镜头不重样，同样的副歌用同一套分镜（认得出来）。只由歌词和种子决定，结果固定。
 *
 * script（可选，专属分镜脚本）可以逐句指定分镜：
 *   { shots: [{ from: '第一句里的字' | 秒数, plate: 'paper', variant: 1, cut: 'glitch' }] }
 *   from 匹配到的那句开始换成指定分镜，直到下一条。没写到的部分照自动导演。
 */
(function (global) {
    'use strict';

    const readable = s => /[\p{L}\p{N}]/u.test(String(s ?? ''));
    const norm = s => String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    const hashStr = (str) => {
        let h = 2166136261;
        const s = String(str ?? '');
        for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
        return h >>> 0;
    };

    // 每个舞台一套分镜库（顺序就是轮换顺序）：映画是霓虹夜色 MV 那一套，海报是红黑构成那一套。
    // intro/outro 的第一个是片头、片尾分镜；最后一段副歌的最后一镜换成片尾。
    const STYLES = Object.freeze({
        mv: Object.freeze({
            intro: ['title'],
            verse: ['snowtouch', 'portrait', 'paper', 'lake', 'cloudsea', 'tunnel', 'snowflake', 'notebook', 'fogwindow', 'cards', 'record'],
            chorus: ['kinetic', 'crystal', 'runway', 'starroad', 'kinetic', 'blackhole'],
            bridge: ['city', 'mobius', 'record', 'cards', 'atlas', 'paper'],
            interlude: ['scope', 'city', 'blackhole'],
            outro: ['finale', 'letter']
        }),
        poster: Object.freeze({
            intro: ['poster-title'],
            verse: ['poster', 'poster-grid', 'poster-vertical', 'poster', 'poster-cover', 'poster-grid'],
            chorus: ['poster-kinetic', 'poster-sphere', 'poster-kinetic', 'poster-ticket', 'poster'],
            bridge: ['poster-grid', 'poster-cover', 'poster-vertical', 'poster'],
            interlude: ['poster-gauge', 'poster-sphere', 'poster-ticket'],
            outro: ['poster-finale', 'poster-wall']
        })
    });
    const POOLS = STYLES.mv;
    const platesOf = style => [...new Set(Object.values(style).flat())];
    const PLATES = Object.freeze(platesOf(POOLS));

    // 切镜的「材质」：段内切换按段落类型轮换，换段用遮幅/甩镜，副歌开头闪白，
    // 最后一段副歌开头是全片唯一的「收缩 → 爆亮」
    const CUTS = Object.freeze({
        chorus: ['invert', 'hard', 'glitch', 'hard', 'whip', 'hard'],
        verse: ['soft', 'hard', 'whip', 'hard'],
        bridge: ['soft', 'hard'],
        interlude: ['soft'],
        outro: ['soft'],
        intro: ['hard']
    });
    const CUT_TYPES = Object.freeze(['none', 'hard', 'soft', 'whip', 'glitch', 'invert', 'bars', 'flash', 'drop']);

    const GAP_SECTION = 5.5;   // 两句之间空这么久就算换段
    const GAP_INTERLUDE = 8;   // 空这么久中间插一个间奏镜头
    const LEAD = 0.35;         // 镜头比第一句早切进来一点
    const MAX_SHOT = 14;
    const INTERLUDE_SHOT = 12; // 纯音乐段一镜大约这么长
    const INTRO_KEEP = 16;     // 前奏再长，片头卡也只占这么久
    const OUTRO_KEEP = 36;     // 歌词唱完后片尾（信纸+片尾卡）最多占这么久       // 一个镜头最长（秒），太长就拆

    const sectionsOf = (lines, duration) => {
        const idx = [];
        lines.forEach((l, i) => { if (readable(l.fullText)) idx.push(i); });
        if (!idx.length) return { sections: [], idx };
        const count = new Map();
        idx.forEach(i => { const k = norm(lines[i].fullText); count.set(k, (count.get(k) || 0) + 1); });
        const blocks = [];
        let cur = [idx[0]];
        for (let n = 1; n < idx.length; n += 1) {
            const a = lines[idx[n - 1]], b = lines[idx[n]];
            const gap = b.startTime - Math.min(a.endTime, a.startTime + 8);
            if (gap > GAP_SECTION) { blocks.push(cur); cur = []; }
            cur.push(idx[n]);
        }
        blocks.push(cur);
        // 太长的块按重复句的边界再切一刀（主歌直接接副歌的情况）
        const split = [];
        blocks.forEach((b) => {
            if (b.length < 8) { split.push(b); return; }
            const rep = b.map(i => (count.get(norm(lines[i].fullText)) || 0) > 1);
            let part = [b[0]];
            for (let k = 1; k < b.length; k += 1) {
                if (rep[k] !== rep[k - 1] && part.length >= 3 && b.length - k >= 3) { split.push(part); part = []; }
                part.push(b[k]);
            }
            split.push(part);
        });
        const sections = split.map((b) => {
            const reps = b.filter(i => (count.get(norm(lines[i].fullText)) || 0) > 1).length;
            return { lines: b, chorus: reps / b.length >= 0.5, key: b.slice(0, 2).map(i => norm(lines[i].fullText)).join('|') };
        });
        // 没有一段是副歌（歌词不重复）：把最长的那几段之一当副歌，至少有个高潮
        if (!sections.some(s => s.chorus) && sections.length >= 3) {
            const mid = sections.slice(1).reduce((best, s) => (s.lines.length > best.lines.length ? s : best), sections[1]);
            mid.chorus = true;
        }
        let seenChorus = false;
        sections.forEach((s, i) => {
            if (s.chorus) { s.kind = 'chorus'; seenChorus = true; } else if (seenChorus && i === sections.length - 2 && sections[sections.length - 1].chorus) s.kind = 'bridge';
            else s.kind = 'verse';
        });
        return { sections, idx, duration };
    };

    const build = (lines, duration, seed = '', script = null, styleId = 'mv', onsets = null) => {
        const POOLS = STYLES[styleId] || STYLES.mv;
        const INTRO = POOLS.intro[0], OUTRO = POOLS.outro[0];
        lines = Array.isArray(lines) ? lines : [];
        duration = Math.max(1, Number(duration) || (lines.length ? lines[lines.length - 1].endTime + 8 : 240));
        const { sections } = sectionsOf(lines, duration);
        const entries = [];
        const rot = hashStr(seed) % 4;
        const used = new Map();
        let last = '';
        const pick = (kind, chorusKey) => {
            const pool = POOLS[kind] || POOLS.verse;
            if (kind === 'chorus' && chorusKey && used.has(`c:${chorusKey}`)) {
                // 同一段副歌再来：开头那镜不变（认得出是副歌），后面的镜头往后错开，别三遍一模一样
                const first = used.get(`c:${chorusKey}`);
                const rep = (used.get(`r:${chorusKey}`) || 0) + 1;
                used.set(`r:${chorusKey}`, rep);
                const at0 = pool.indexOf(first[1]);
                const list = [first[0]];
                for (let k = 1; k < 6; k += 1) list.push(pool[(Math.max(0, at0) + rep * 2 + k - 1) % pool.length]);
                return { list, reuse: true };
            }
            const n = used.get(kind) || 0;
            used.set(kind, n + 1);
            const list = [];
            // 第一段主歌固定从分镜库开头（人物出场）排起，后面的段落再按歌错开
            const base = kind === 'verse' && n === 0 ? 0 : n * 2 + rot;
            for (let k = 0; k < 6; k += 1) list.push(pool[(base + k) % pool.length]);
            if (kind === 'chorus' && chorusKey) used.set(`c:${chorusKey}`, list);
            return { list, reuse: false };
        };
        const push = (e) => {
            if (e.end - e.start < 0.25) return;
            if (entries.length && entries[entries.length - 1].plate === e.plate && entries[entries.length - 1].kind === e.kind && e.plate !== 'kinetic') {
                // 同分镜接同分镜：换个变体，看起来是换了机位
                e.variant = (entries[entries.length - 1].variant + 1) % 3;
            }
            entries.push(e);
            last = e.plate;
        };

        // 纯音乐段：按 INTERLUDE_SHOT 秒左右切成几镜，间奏镜头轮换，别一个镜头挂半分钟
        const fillInterlude = (iStart, iEnd, si) => {
            const pool = POOLS.interlude;
            // 超过 15 秒左右就拆，一镜别挂到 17 秒
            const n = Math.max(1, Math.round((iEnd - iStart) / INTERLUDE_SHOT + 0.2));
            for (let k = 0; k < n; k += 1) {
                const c = used.get('interlude') || 0;
                used.set('interlude', c + 1);
                let ip = pool[c % pool.length];
                if (ip === last && pool.length > 1) { ip = pool[(c + 1) % pool.length]; used.set('interlude', c + 2); }
                push({ plate: ip, start: iStart + (iEnd - iStart) * k / n, end: iStart + (iEnd - iStart) * (k + 1) / n, kind: 'interlude', section: si, lines: [], variant: 2, flash: false });
            }
        };

        const firstStart = sections.length ? lines[sections[0].lines[0]].startTime : duration;
        // 前奏很长：片头卡只占开头 INTRO_KEEP 秒，剩下的放间奏镜头，别一张字卡挂半分钟
        let introEnd = Math.max(0.5, firstStart - LEAD);
        // 整首没歌词（纯音乐）：最后也留出信纸和片尾卡
        if (!sections.length && duration > INTRO_KEEP + INTERLUDE_SHOT + OUTRO_KEEP) introEnd = duration - OUTRO_KEEP;
        if (introEnd > INTRO_KEEP + INTERLUDE_SHOT) {
            push({ plate: INTRO, start: 0, end: INTRO_KEEP, kind: 'intro', section: -1, lines: [], variant: 0, flash: false });
            fillInterlude(INTRO_KEEP, introEnd, -1);
        } else push({ plate: INTRO, start: 0, end: introEnd, kind: 'intro', section: -1, lines: [], variant: 0, flash: false });

        sections.forEach((s, si) => {
            const isLast = si === sections.length - 1;
            const kind = s.kind;
            const sStart = Math.max(entries.length ? entries[entries.length - 1].end : 0, lines[s.lines[0]].startTime - LEAD);
            const nextSec = sections[si + 1];
            const lastLine = lines[s.lines[s.lines.length - 1]];
            let sEnd = nextSec ? lines[nextSec.lines[0]].startTime - LEAD : Math.min(duration, lastLine.endTime + 1.2);
            // 间奏：段落后空很久，插一个间奏镜头
            // LRC 里一句的结束时间常常就是下一句的开始：唱一句最多按 8 秒算，免得把整段间奏算进最后一句
            const tail = Math.min(Math.min(lastLine.endTime, lastLine.startTime + 8) + 1.0, sEnd);
            const interlude = nextSec && sEnd - tail > GAP_INTERLUDE;
            if (interlude) sEnd = tail;
            // 一个镜头 2 句（句子短就 3 句、长就 1 句），不超过 MAX_SHOT 秒
            const groups = [];
            let g = [];
            s.lines.forEach((li) => {
                const l = lines[li];
                const span = g.length ? l.endTime - lines[g[0]].startTime : 0;
                // 副歌换得勤：短句一句一个镜头
                const per = kind === 'chorus' && l.endTime - l.startTime < 5 ? 1 : 2;
                if (g.length >= per || span > MAX_SHOT) { groups.push(g); g = []; }
                g.push(li);
            });
            if (g.length) groups.push(g);
            let lastChorus = kind === 'chorus' && isLast;
            const { list } = pick(kind, kind === 'chorus' ? s.key : '');
            groups.forEach((grp, gi) => {
                const start = gi === 0 ? sStart : lines[grp[0]].startTime - LEAD;
                const end = gi === groups.length - 1 ? sEnd : lines[groups[gi + 1][0]].startTime - LEAD;
                let plate = list[gi % list.length];
                if (lastChorus && gi === groups.length - 1) plate = OUTRO;
                if (plate === last && plate !== 'kinetic') plate = list[(gi + 1) % list.length];
                push({ plate, start, end, kind, section: si, lines: grp, variant: (gi + si) % 3, flash: gi === 0 && kind === 'chorus' });
            });
            if (interlude) {
                const iStart = sEnd;
                const iEnd = lines[nextSec.lines[0]].startTime - LEAD;
                fillInterlude(iStart, iEnd, si);
            }
        });
        const tailStart = entries.length ? entries[entries.length - 1].end : 0;
        if (duration - tailStart > 0.5) {
            // 尾巴够长、舞台有信纸镜时，先落一张信纸再进片尾
            const LETTER = POOLS.outro[1];
            let ts = tailStart;
            // 歌词早早唱完、后面还有很长的纯音乐：先放间奏镜头，片尾只留最后一段
            if (duration - tailStart > OUTRO_KEEP + INTERLUDE_SHOT) {
                ts = duration - OUTRO_KEEP;
                fillInterlude(tailStart, ts, sections.length);
            }
            const tailFrom = ts;
            if (LETTER && duration - tailFrom > 16) {
                ts = tailFrom + Math.min(12, (duration - tailFrom) * 0.45);
                push({ plate: LETTER, start: tailFrom, end: ts, kind: 'outro', section: sections.length, lines: [], variant: 0, flash: false });
            }
            push({ plate: OUTRO, start: ts, end: duration, kind: 'outro', section: sections.length, lines: [], variant: 1, flash: false });
        }
        // 相邻同为 finale 并成一段
        for (let i = entries.length - 1; i > 0; i -= 1) {
            if (entries[i].plate === OUTRO && entries[i - 1].plate === OUTRO) {
                entries[i - 1].end = entries[i].end;
                entries[i - 1].lines = entries[i - 1].lines.concat(entries[i].lines);
                entries.splice(i, 1);
            }
        }

        // 歌词意象明确的镜头换成对口的分镜（唱雪给雪景、唱城给城景），并记下每镜的意象
        global.MusicStageMvMotifs?.steer(entries, lines, styleId, platesOf(POOLS));
        applyScript(entries, lines, script, platesOf(POOLS));
        assignCuts(entries, sections, rot, OUTRO);
        // 肖像镜按出场次序换构图：第一次是侧身半身 + 左边大字，第二次才是圆形取景框，之后交替
        let portraitN = 0;
        entries.forEach((e) => { if (e.plate === 'portrait' && !e.scripted) { e.variant = portraitN % 2; portraitN += 1; } });

        // 前奏太短（一开口就唱）：片头卡来不及描线，就去掉它，让开场第一镜的人物也一笔笔描出来再上色
        if (entries.length > 1 && entries[0].plate === INTRO && entries[0].end - entries[0].start < 7 && !entries[1].scripted) {
            entries.shift();
            const e0 = entries[0];
            if (!['portrait', 'snowtouch'].includes(e0.plate) && !(e0.plate === 'kinetic' && e0.variant === 1)) { e0.plate = 'portrait'; e0.variant = 0; }
            e0.reveal = true;
        }

        // 首尾相接，不留缝
        for (let i = 1; i < entries.length; i += 1) entries[i].start = entries[i - 1].end;
        snapToOnsets(entries, onsets);
        if (entries.length) { entries[0].start = 0; entries[entries.length - 1].end = Math.max(entries[entries.length - 1].end, duration); }
        entries.forEach((e, i) => { e.index = i; Object.freeze(e.lines); Object.freeze(e); });

        const at = (t) => {
            let lo = 0, hi = entries.length - 1;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (entries[mid].start <= t) lo = mid; else hi = mid - 1;
            }
            return entries[lo] || null;
        };
        return Object.freeze({ entries: Object.freeze(entries), at, sections });
    };

    const assignCuts = (entries, sections, rot, OUTRO) => {
        let lastChorus = -1;
        sections.forEach((s, i) => { if (s.kind === 'chorus') lastChorus = i; });
        let sectionCuts = 0;
        entries.forEach((e, i) => {
            if (e.cut && CUT_TYPES.includes(e.cut)) return;
            if (i === 0) { e.cut = 'none'; return; }
            const prev = entries[i - 1];
            const first = e.section !== prev.section || e.kind !== prev.kind;
            if (e.plate === OUTRO) e.cut = 'soft';
            else if (e.flash) e.cut = e.section === lastChorus && sections.length > 2 ? 'drop' : 'flash';
            else if (first) {
                e.cut = e.kind === 'interlude' || e.kind === 'outro' ? 'soft' : (sectionCuts % 2 === 0 ? 'bars' : 'whip');
                sectionCuts += 1;
            } else {
                const pool = CUTS[e.kind] || CUTS.verse;
                e.cut = pool[(i + rot) % pool.length];
            }
            // 雪花从画面中间一个小点长出来、示波器是一块暗屏：都要干净的暗底硬切进来，不要漏光扫过
            if ((e.plate === 'snowflake' || e.plate === 'scope') && e.cut === 'soft') e.cut = 'hard';
        });
    };

    // 专属分镜脚本：from 匹配到的那句起换成指定分镜
    const applyScript = (entries, lines, script, PLATES) => {
        const shots = Array.isArray(script?.shots) ? script.shots : [];
        if (!shots.length) return;
        const timeOf = (from) => {
            if (typeof from === 'number') return from;
            const q = norm(from);
            if (!q) return NaN;
            const hit = lines.find(l => norm(l.fullText).includes(q));
            return hit ? hit.startTime - LEAD : NaN;
        };
        const marks = shots.map(s => ({ ...s, t: timeOf(s.from) })).filter(s => Number.isFinite(s.t) && PLATES.includes(s.plate)).sort((a, b) => a.t - b.t);
        marks.forEach((m) => {
            const i = entries.findIndex(e => e.start <= m.t + 1e-3 && e.end > m.t + 1e-3);
            if (i < 0) return;
            const e = entries[i];
            if (Math.abs(e.start - m.t) < 0.6) {
                e.plate = m.plate;
                if (Number.isFinite(m.variant)) e.variant = m.variant;
                if (m.cut) e.cut = m.cut;
                e.scripted = true;
            } else {
                const tail = { ...e, start: m.t, cut: m.cut, plate: m.plate, variant: Number.isFinite(m.variant) ? m.variant : e.variant, lines: e.lines.filter(li => lines[li].startTime >= m.t), scripted: true, flash: false };
                e.end = m.t;
                e.lines = e.lines.filter(li => lines[li].startTime < m.t);
                entries.splice(i + 1, 0, tail);
            }
        });
    };

    // 整首歌的起音点（离线从 PCM 算）：每帧的对数能量差（全频 + 一阶差分近似高频），半波整流后按局部均值挑峰。
    // samples 是单声道 Float32Array；返回 [{ t, s }]，s 归一到 0..1
    const onsetsOf = (samples, sampleRate) => {
        const hop = Math.max(64, Math.round(sampleRate * 0.0116)), n = Math.floor(samples.length / hop);
        if (n < 8) return [];
        const flux = new Float32Array(n);
        let pe = 0, ph = 0, prev = 0;
        for (let f = 0; f < n; f += 1) {
            let e = 0, h = 0;
            for (let i = f * hop, end = i + hop; i < end; i += 1) { const x = samples[i], d = x - prev; prev = x; e += x * x; h += d * d; }
            e = Math.log(1e-6 + e / hop); h = Math.log(1e-6 + h / hop);
            if (f) flux[f] = Math.max(0, e - pe) + Math.max(0, h - ph);
            pe = e; ph = h;
        }
        const W = Math.round(0.75 / (hop / sampleRate)), out = [];
        let max = 0;
        for (let f = 2; f < n - 2; f += 1) {
            const v = flux[f];
            if (v <= 0 || v < flux[f - 1] || v < flux[f + 1] || v < flux[f - 2] || v < flux[f + 2]) continue;
            let sum = 0, c = 0;
            for (let k = Math.max(0, f - W); k < Math.min(n, f + W); k += 1) { sum += flux[k]; c += 1; }
            if (v > (sum / c) * 1.8 + 0.05) { out.push({ t: f * hop / sampleRate, s: v }); if (v > max) max = v; }
        }
        out.forEach((o) => { o.s = max ? o.s / max : 0; });
        return out;
    };

    // 切镜点吸到附近最响的起音上：往前最多 0.3 秒、往后最多 0.12 秒，镜头不短于 1 秒
    const snapToOnsets = (entries, onsets) => {
        if (!Array.isArray(onsets) || !onsets.length) return;
        for (let i = 1; i < entries.length; i += 1) {
            const b = entries[i].start, lo = Math.max(entries[i - 1].start + 1, b - 0.3), hi = Math.min(entries[i].end - 1, b + 0.12);
            let best = null, score = 0.12;
            for (const o of onsets) {
                if (o.t < lo) continue;
                if (o.t > hi) break;
                const sc = o.s * (1 - Math.abs(o.t - b) / 0.45);
                if (sc > score) { score = sc; best = o.t; }
            }
            if (best !== null) { entries[i].start = best; entries[i - 1].end = best; entries[i].snapped = true; }
        }
    };

    global.MusicStageMvDirector = Object.freeze({ build, sectionsOf, PLATES, POOLS, STYLES, platesOf, CUT_TYPES, onsetsOf });
})(window);
