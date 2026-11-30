/*
 * 映画（mv）舞台的「意象」：从歌词里认出这首歌在唱什么（雪、星、海、城、雨、花……），
 *
 *   motifsOf(text)             → [{ m, w, n }]：意象、命中的那个词、次数，按次数从多到少
 *   steer(entries, lines, id)  → 导演排好镜头后调用：歌词意象明确的镜头换成对口的分镜，
 *                                并给每个镜头记下 motifs（氛围叠层、章节卡用）
 *
 * 只由歌词决定，结果固定；同一段副歌歌词一样，换出来的分镜也一样（认得出来）。
 */
(function (global) {
    'use strict';

    // 意象词表：中文 / 日文按子串认，英文按整词认（snow 认 snowy、snowing，不认 snowball 以外的乱拼）
    const LEXICON = Object.freeze({
        snow: ['雪', 'ゆき', '冬', '寒', '冰', 'snow', 'winter', 'frozen', 'freez', 'ice', 'cold'],
        star: ['星', 'ほし', '银河', '銀河', '宇宙', '流星', '彗星', 'star', 'galaxy', 'cosmos', 'universe', 'comet', 'constellation', 'meteor'],
        sea: ['海', 'うみ', '浪', '波', '潮', '岸', '湖', 'sea', 'ocean', 'wave', 'tide', 'shore', 'lake', 'river'],
        sky: ['天空', '空', 'そら', '云', '雲', '飞', '飛', '翼', '羽', '鸟', '鳥', 'sky', 'cloud', 'fly', 'flying', 'wing', 'bird', 'soar', 'heaven'],
        city: ['城市', '街', '路灯', '霓虹', '车站', '駅', '電車', '电车', '窗', '楼', 'city', 'street', 'neon', 'station', 'train', 'town', 'window', 'downtown'],
        rain: ['雨', 'あめ', '伞', '傘', '泪', '涙', '淚', '哭', 'rain', 'umbrella', 'tear', 'tears', 'cry', 'crying', 'storm'],
        light: ['光', '灯', '燈', '火', '燃', '焰', '闪', '輝', '亮', 'light', 'shine', 'shining', 'glow', 'fire', 'burn', 'burning', 'flame', 'spark', 'bright'],
        flower: ['花', '樱', '桜', '櫻', '春', '叶', '葉', 'flower', 'sakura', 'spring', 'petal', 'petals', 'bloom', 'blossom', 'rose', 'leaf', 'leaves'],
        letter: ['信纸', '来信', '情书', '手紙', '写', '寫', '書', '纸', '紙', '日记', '日記', '笔', '筆', 'letter', 'write', 'writing', 'paper', 'diary', 'page', 'pen', 'words'],
        time: ['时间', '時間', '时光', '钟', '時計', '昨天', '昨日', '明天', '明日', '记忆', '記憶', '回忆', '思い出', '过去', '永远', '永遠', 'time', 'clock', 'yesterday', 'tomorrow', 'memory', 'memories', 'remember', 'forever', 'past'],
        heart: ['心', '爱', '愛', '梦', '夢', '魂', '想你', 'heart', 'love', 'dream', 'dreams', 'soul'],
        road: ['跑', '奔', '路', '旅', '前进', '前へ', '走', 'run', 'running', 'road', 'path', 'journey', 'way', 'walk', 'walking', 'far'],
        night: ['夜', '月', '晚', '黑', '闇', '影', '暗', 'night', 'moon', 'dark', 'darkness', 'midnight', 'shadow'],
        wind: ['风', '風', '吹', 'wind', 'breeze', 'blow'],
        music: ['歌', '唱', '旋律', '音乐', '音樂', '曲', '唱片', 'song', 'sing', 'singing', 'melody', 'music', 'record', 'vinyl', 'radio']
    });
    // 每个意象对口的分镜（映画）：排在前面的优先
    const AFFINITY = Object.freeze({
        snow: ['snowflake', 'snowtouch'],
        star: ['starroad', 'crystal', 'blackhole'],
        sea: ['lake', 'cloudsea'],
        sky: ['cloudsea', 'lake', 'starroad'],
        city: ['city', 'tunnel', 'runway'],
        rain: ['fogwindow', 'city', 'tunnel'],
        light: ['crystal', 'starroad'],
        flower: ['paper', 'portrait'],
        letter: ['notebook', 'paper'],
        time: ['cards', 'atlas', 'mobius'],
        heart: ['portrait', 'mobius', 'blackhole'],
        road: ['runway', 'tunnel'],
        night: ['city', 'blackhole'],
        wind: ['cloudsea', 'lake'],
        music: ['record']
    });
    const MOTIFS = Object.freeze(Object.keys(LEXICON));
    // 合成词先认（雪花是雪不是花、浪花是海、烟花和火花是光），认过的字不再单算
    const COMPOUNDS = Object.freeze([['雪花', 'snow'], ['浪花', 'sea'], ['烟花', 'light'], ['煙火', 'light'], ['花火', 'light'], ['火花', 'light'], ['星空', 'star'], ['夜空', 'star']]);
    // 太常见的意象（灯、心、夜、路、时间）权重低一点，具体的雪、雨、海、花优先
    const WEIGHT = Object.freeze({ light: 0.75, heart: 0.6, night: 0.75, road: 0.75, time: 0.85 });
    // 片头、片尾、信纸这些有固定位置的分镜不换
    const FIXED = new Set(['title', 'finale', 'letter', 'credits', 'poster-title', 'poster-finale', 'poster-wall']);

    const isAscii = w => /^[a-z]+$/.test(w);
    const RX = (() => {
        const out = {};
        MOTIFS.forEach((m) => {
            const words = LEXICON[m].filter(isAscii);
            // 整词，允许常见词尾（snow → snows / snowy / snowing）
            out[m] = words.length ? new RegExp(`\\b(${words.join('|')})(s|es|y|ing|ed)?\\b`, 'gi') : null;
        });
        return out;
    })();

    const motifsOf = (text) => {
        let s = String(text ?? '');
        if (!s) return [];
        const pre = new Map();
        COMPOUNDS.forEach(([c, m]) => {
            if (!s.includes(c)) return;
            const n = s.split(c).length - 1;
            const p = pre.get(m) || { n: 0, w: c };
            p.n += n; pre.set(m, p);
            s = s.split(c).join('\u3000'.repeat(c.length));
        });
        const low = s.toLowerCase();
        const out = [];
        MOTIFS.forEach((m) => {
            let n = pre.get(m)?.n || 0, w = pre.get(m)?.w || '';
            LEXICON[m].forEach((k) => {
                if (isAscii(k)) return;
                let at = low.indexOf(k);
                while (at >= 0) { n += 1; if (!w) w = s.substr(at, k.length); at = low.indexOf(k, at + k.length); }
            });
            const rx = RX[m];
            if (rx) {
                rx.lastIndex = 0;
                let hit;
                while ((hit = rx.exec(s))) { n += 1; if (!w) w = hit[0]; }
            }
            if (n) out.push({ m, w, n });
        });
        return out.sort((a, b) => b.n - a.n || MOTIFS.indexOf(a.m) - MOTIFS.indexOf(b.m));
    };

    // 镜头里几句歌词的意象合起来（译文也算，原文权重高一点）
    const shotMotifs = (lines, idx) => {
        const score = new Map(), word = new Map();
        idx.forEach((i) => {
            const l = lines[i];
            if (!l) return;
            [[l.fullText, 2], [l.translation, 1]].forEach(([t, k]) => {
                motifsOf(t).forEach(({ m, w, n }) => {
                    score.set(m, (score.get(m) || 0) + n * k * (WEIGHT[m] || 1));
                    if (!word.has(m) || (k === 2 && word.get(m).k < 2)) word.set(m, { w, k });
                });
            });
        });
        return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([m, s]) => ({ m, s, w: word.get(m)?.w || '' }));
    };

    const steer = (entries, lines, styleId = 'mv', available = null) => {
        const can = available ? new Set(available) : null;
        entries.forEach((e) => { e.motifs = shotMotifs(lines, e.lines || []); });
        if (styleId !== 'mv') return entries;
        entries.forEach((e, i) => {
            if (e.scripted || e.reveal || FIXED.has(e.plate) || e.kind === 'intro' || e.kind === 'outro' || e.kind === 'interlude') return;
            // 副歌开头那一镜（闪白进来的大字）不换：副歌认得出来靠它
            if (e.flash) return;
            const top = e.motifs[0];
            if (!top || top.s < 1.5) return;
            const near = new Set();
            for (let k = Math.max(0, i - 3); k <= Math.min(entries.length - 1, i + 1); k += 1) if (k !== i) near.add(entries[k].plate);
            const want = (AFFINITY[top.m] || []).filter(p => !can || can.has(p));
            if (!want.length || want.includes(e.plate)) { e.motif = top.m; return; }
            const pick = want.find(p => !near.has(p));
            if (!pick) return;
            e.plate = pick;
            e.motif = top.m;
            e.steered = true;
        });
        return entries;
    };

    global.MusicStageMvMotifs = Object.freeze({ LEXICON, AFFINITY, MOTIFS, motifsOf, shotMotifs, steer });
})(window);
