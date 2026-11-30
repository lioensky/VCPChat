// 映画（mv）舞台：自动导演的分段与镜头、专属分镜脚本、按词拆句；以及没有 WebGL 时能建能拆。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'Musicmodules/music-stage/modes', f), 'utf8');

const loadDirector = () => {
    const window = {};
    vm.runInNewContext(read('mv-director.js'), { window, Math, Map, Set, Object, Array, String, Number });
    return window.MusicStageMvDirector;
};
const loadEngine = () => {
    const window = {};
    vm.runInNewContext(read('mv-engine.js'), { window, Math, Intl, Object, Array, String, Number, WeakMap, Map, Set });
    return window.MusicStageMvEngine;
};

// 和 harness 的 song 一样的结构：主歌 8、副歌 4、主歌 8、副歌 4、20 秒间奏、桥段 4、副歌 4
const song = () => {
    const verseA = ['清晨的站台还没有人', '列车带走昨夜的梦', '我把车票折成纸船', '放进口袋慢慢地等', '窗外的风景向后退', '像谁没说完的那句话', '铁轨尽头有一片海', '海上漂着旧日的霞'];
    const verseB = ['路过的小镇灯还亮', '有人在月台挥着手', '我假装自己没看见', '把名字写在玻璃上', '雾气散了字也散了', '只剩远山一点点蓝', '原来告别不必开口', '只要列车一直向前'];
    const chorus = ['带我去水天相接的地方', '让星光替我照亮远方', '就算终点没有人等待', '我也要把这首歌唱完'];
    const bridge = ['如果有一天你也路过', '请替我看看那片海', '看浪花怎样开了又落', '像我们来不及的未来'];
    const out = [];
    let t = 14;
    const add = (rows, gap) => rows.forEach((text) => { out.push({ startTime: t, endTime: t + gap - 0.4, fullText: text, index: out.length }); t += gap; });
    add(verseA, 4.2); add(chorus, 4.6); t += 4; add(verseB, 4.2); add(chorus, 4.6); t += 20; add(bridge, 4.4); add(chorus, 4.6);
    return out;
};

test('an LRC break is still an interlude when each line ends where the next one starts', () => {
    const D = loadDirector();
    const lines = song();
    lines.forEach((l, i) => { if (lines[i + 1]) l.endTime = lines[i + 1].startTime; });
    const e = D.build(lines, 215, '测试曲目').entries;
    assert.ok(e.some(x => x.kind === 'interlude'), 'the 20 s break gets its own shot');
});

test('the director covers the whole song with touching shots and finds the choruses', () => {
    const D = loadDirector();
    const lines = song();
    const tl = D.build(lines, 215, '测试曲目');
    const e = tl.entries;
    assert.equal(e[0].start, 0);
    assert.equal(e[e.length - 1].end, 215);
    for (let i = 1; i < e.length; i += 1) assert.equal(e[i].start, e[i - 1].end, `gap before shot ${i}`);
    assert.equal(e[0].plate, 'title');
    assert.equal(e[e.length - 1].plate, 'finale');
    assert.ok(e.every(x => D.PLATES.includes(x.plate)), 'only known plates');
    const chorusStarts = e.filter(x => x.kind === 'chorus' && x.flash).map(x => Math.round(x.start));
    assert.equal(JSON.stringify(chorusStarts), '[47,103,159]', 'three choruses, each opening with a flash');
    assert.ok(e.some(x => x.kind === 'interlude'), 'the 20 s break gets its own shot');
    // 每句都落在某个镜头里，且镜头在这句开始前就已切进来
    lines.forEach((l) => {
        const hit = e.find(x => x.lines.includes(l.index));
        assert.ok(hit, `line ${l.index} has a shot`);
        assert.ok(hit.start <= l.startTime, `line ${l.index} starts inside its shot`);
    });
    assert.equal(tl.at(52).plate, e.find(x => x.start <= 52 && x.end > 52).plate);
});

test('the same song always gets the same cut, and a repeated chorus opens the same way but is not a copy', () => {
    const D = loadDirector();
    const a = D.build(song(), 215, 'x').entries.map(x => `${x.plate}@${x.start.toFixed(2)}`);
    const b = D.build(song(), 215, 'x').entries.map(x => `${x.plate}@${x.start.toFixed(2)}`);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    const e = D.build(song(), 215, 'x').entries;
    const choruses = [47, 103].map(s => e.filter(x => x.kind === 'chorus' && x.start >= s - 1 && x.start < s + 9).map(x => x.plate));
    assert.equal(choruses[0][0], choruses[1][0]);
    assert.notEqual(JSON.stringify(choruses[0]), JSON.stringify(choruses[1]));
});

test('every cut has a transition, and only the last chorus gets the big drop', () => {
    const D = loadDirector();
    const e = D.build(song(), 215, 'x').entries;
    assert.ok(e.every(x => D.CUT_TYPES.includes(x.cut)), 'known cut types');
    assert.equal(e[0].cut, 'none');
    const drops = e.filter(x => x.cut === 'drop');
    assert.equal(drops.length, 1);
    assert.equal(Math.round(drops[0].start), 159);
    assert.equal(JSON.stringify(e.filter(x => x.cut === 'flash').map(x => Math.round(x.start))), '[47,103]');
    const kinds = new Set(e.map(x => x.cut));
    assert.ok(kinds.size >= 5, `several transition families (${[...kinds]})`);
});

test('a script can pin a plate from a given line onwards', () => {
    const D = loadDirector();
    const lines = song();
    const tl = D.build(lines, 215, 'x', { shots: [{ from: '我把车票', plate: 'paper', variant: 2 }, { from: 160, plate: 'crystal' }, { from: '没有这句', plate: 'paper' }, { from: '列车带走', plate: 'nope' }] });
    const at = tl.at(lines[2].startTime + 0.1);
    assert.equal(at.plate, 'paper');
    assert.equal(at.variant, 2);
    assert.ok(at.scripted);
    assert.equal(tl.at(161).plate, 'crystal');
    for (let i = 1; i < tl.entries.length; i += 1) assert.equal(tl.entries[i].start, tl.entries[i - 1].end);
});

test('no lyrics: title, then the finale to the end', () => {
    const D = loadDirector();
    const e = D.build([], 180, 'x').entries;
    assert.ok(e.length >= 1);
    assert.equal(e[0].start, 0);
    assert.equal(e[e.length - 1].end, 180);
});

test('lines split into words that join back to the line, with times inside the line', () => {
    const E = loadEngine();
    const zh = { fullText: '带我去水天相接的地方', startTime: 10, endTime: 14, resolvedWords: [] };
    const w = E.wordsOf(zh);
    assert.equal(w.map(x => x.text).join(''), zh.fullText);
    assert.ok(w.length >= 3 && w.length < 10, `grouped into words (${w.length})`);
    w.forEach((x) => { assert.ok(x.start >= 10 && x.end <= 14 + 1e-9 && x.end > x.start); });
    const en = { fullText: 'I will follow the light', startTime: 0, endTime: 5, resolvedWords: [] };
    const we = E.wordsOf(en);
    assert.equal(JSON.stringify(we.map(x => x.core)), JSON.stringify(['I', 'will', 'follow', 'the', 'light']));
    const timed = { fullText: 'ab cd', startTime: 0, endTime: 2, resolvedWords: [{ text: 'ab ', startTime: 0, endTime: 0.8 }, { text: 'cd', startTime: 1, endTime: 2 }] };
    assert.equal(JSON.stringify(E.wordsOf(timed).map(x => [x.core, x.start])), JSON.stringify([['ab', 0], ['cd', 1]]));
});

test('without WebGL the stage says so, and builds and tears down cleanly', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<!doctype html><div id="c"></div>', { pretendToBeVisual: true, runScripts: 'outside-only' });
    const w = dom.window;
    w.MusicStageModeUtils = {
        makeModeBase: (id, label, container) => {
            const root = w.document.createElement('section');
            container.appendChild(root);
            const disposers = [];
            return {
                id, label, root, config: { modes: {} }, destroyed: false,
                scope: { add: f => disposers.push(f), listen: () => {} },
                updateConfig() {},
                destroy() { this.destroyed = true; disposers.forEach(f => f()); root.remove(); }
            };
        },
        createStillGate: () => ({ same: () => false, invalidate() {} }),
        withPlainLyrics: f => f,
        loadLyricFont: () => true
    };
    w.MusicStageRuntime = { createAudioOnset: () => ({ update: () => ({ impact: 0 }), reset() {} }), isReducedMotion: () => false, readableText: s => /\p{L}/u.test(s) };
    for (const f of ['mv-engine.js', 'mv-motifs.js', 'mv-director.js', 'mv-plates.js', 'mv-plates-3d.js', 'mv-plates-extra.js', 'mv-plates-more.js', 'mv-plates-form.js', 'mv-plates-film.js', 'mv-plates-corridor.js', 'mv-plates-credits.js', 'mv-plates-window.js', 'poster-plates.js', 'poster-plates-more.js', 'mv-atmos.js', 'mv-board.js', 'mv-manager.js']) w.eval(read(f));
    const container = w.document.getElementById('c');
    const mode = w.MusicStageMvManager.create(container, { config: {} });
    assert.equal(mode.root.querySelector('.mv-notice').hidden, false);
    mode.updateFrame({ playbackTime: 3, isPlaying: true, lines: [], duration: 100, track: {}, audio: {} });
    mode.destroy();
    assert.equal(container.children.length, 0);
    // 海报舞台同一套核心
    const poster = w.MusicStagePosterManager.create(container, { config: {} });
    assert.equal(poster.id, 'poster');
    assert.ok(poster.root.querySelector('.mv-notice').textContent.includes('海报'));
    poster.destroy();
    // 两个舞台的分镜都登记了
    const ids = [...w.MusicStageMvPlates.registry.keys()];
    for (const style of Object.values(w.MusicStageMvDirector.STYLES)) {
        for (const id of w.MusicStageMvDirector.platesOf(style)) assert.ok(ids.includes(id), `plate ${id} registered`);
    }
});

test('the poster stage cuts the same song with its own plates only', () => {
    const D = loadDirector();
    const e = D.build(song(), 215, 'x', null, 'poster').entries;
    const own = D.platesOf(D.STYLES.poster);
    assert.ok(e.every(x => own.includes(x.plate)), 'only poster plates');
    assert.equal(e[0].plate, 'poster-title');
    assert.equal(e[e.length - 1].plate, 'poster-finale');
    const mv = D.build(song(), 215, 'x').entries;
    assert.ok(mv.every(x => !x.plate.startsWith('poster')), 'mv keeps its own plates');
    assert.ok(mv.some(x => x.plate === 'paper'), 'paper belongs to mv');
});

test('onsets found in a click track land on the clicks, and cuts snap to the nearest strong one', () => {
    const D = loadDirector();
    const sr = 22050, secs = 220, x = new Float32Array(sr * secs);
    // 120 BPM 的鼓点：每拍一个衰减的噪声脉冲，底下垫一层很轻的持续音
    let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    for (let i = 0; i < x.length; i += 1) x[i] = Math.sin(i * 0.05) * 0.02;
    const beat = 0.5, beats = [];
    for (let t = 0.25; t < secs - 1; t += beat) {
        beats.push(t);
        const s0 = Math.round(t * sr);
        for (let k = 0; k < sr * 0.08; k += 1) x[s0 + k] += rnd() * 0.8 * Math.exp(-k / (sr * 0.015));
    }
    const on = D.onsetsOf(x, sr);
    assert.ok(on.length > beats.length * 0.9, `found ${on.length} of ${beats.length}`);
    const near = on.filter(o => beats.some(b => Math.abs(o.t - b) < 0.03)).length;
    assert.ok(near / on.length > 0.95, 'onsets sit on the clicks');
    const plain = D.build(song(), 215, 'x').entries;
    const snapped = D.build(song(), 215, 'x', null, 'mv', on).entries;
    assert.equal(snapped.length, plain.length);
    snapped.forEach((e, i) => {
        if (!i) return;
        assert.ok(Math.abs(e.start - plain[i].start) <= 0.3 + 1e-6, 'moves at most 0.3 s');
        assert.equal(snapped[i - 1].end, e.start, 'shots still butt together');
        if (e.snapped) assert.ok(beats.some(b => Math.abs(e.start - b) < 0.03), `cut ${e.start.toFixed(3)} on a beat`);
    });
    const n = snapped.filter(e => e.snapped).length;
    assert.ok(n > plain.length * 0.6, `most cuts snap (${n} of ${plain.length})`);
    assert.deepEqual(snapped.map(e => e.plate), plain.map(e => e.plate), 'same shots, only the cut moves');
});

const loadWithMotifs = () => {
    const window = {};
    const sandbox = { window, Math, Map, Set, Object, Array, String, Number, RegExp };
    vm.runInNewContext(read('mv-motifs.js'), sandbox);
    vm.runInNewContext(read('mv-director.js'), sandbox);
    return { D: window.MusicStageMvDirector, M: window.MusicStageMvMotifs };
};

test('lyric motifs: Chinese by substring, English by whole word, no false friends', () => {
    const { M } = loadWithMotifs();
    const ms = t => [...M.motifsOf(t).map(x => x.m)];
    assert.ok(ms('窗外的雪下了一整夜').includes('snow'));
    assert.ok(ms('窗外的雪下了一整夜').includes('night'));
    assert.deepEqual(ms('Snowy streets'), ['snow', 'city']);
    assert.ok(!ms('我相信你').includes('letter'), '相信 is not a letter');
    assert.ok(!ms('我知道').includes('road'), '知道 is not a road');
    assert.ok(!ms('anyway, nice').length, 'no partial English words');
    assert.equal(M.motifsOf('rain rain rain')[0].n, 3);
});

test('motif steering puts snow lines on a snow shot and keeps the chorus opener', () => {
    const { D, M } = loadWithMotifs();
    const lines = song();
    ['雪落在空无一人的站台', '雪花停在你的肩上'].forEach((txt, k) => { lines[2 + k].fullText = txt; });
    const tl = D.build(lines, 215, '测试曲目');
    const shot = tl.entries.find(e => e.lines.includes(2));
    assert.ok(M.AFFINITY.snow.includes(shot.plate), `snow lines got ${shot.plate}`);
    assert.equal(shot.motif, 'snow');
    const plain = loadDirector().build(song(), 215, '测试曲目').entries;
    tl.entries.filter(e => e.flash).forEach((e) => {
        const twin = plain.find(p => Math.abs(p.start - e.start) < 1e-6);
        assert.equal(e.plate, twin.plate, 'chorus openers stay as they were');
    });
    // 每镜都带上意象表，结果固定
    assert.ok(tl.entries.every(e => Array.isArray(e.motifs)));
    assert.deepEqual(D.build(lines, 215, '测试曲目').entries.map(e => e.plate), tl.entries.map(e => e.plate));
    for (let i = 1; i < tl.entries.length; i += 1) assert.ok(!(tl.entries[i].steered && tl.entries[i].plate === tl.entries[i - 1].plate), 'a steered shot never repeats its neighbour');
});
