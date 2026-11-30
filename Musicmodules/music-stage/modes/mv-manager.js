/*
 * 映画（mv）、海报（poster）：代码逐帧渲染的歌词 MV，两种画风共用这一个管理器。
 *
 * 舞台自己当导演（mv-director.js）：读歌词把整首歌剪成一串镜头，每个镜头从分镜库
 * （mv-plates.js / mv-plates-3d.js）里挑一个画；画面只由歌曲时间决定（mv-engine.js）。
 * 主角是 Nova（assets/deskpet/nova 里的立绘），图没加载到时分镜照样能画。
 *
 * 专属分镜脚本：MusicStageMvScripts.register(匹配函数或曲名, { shots: [...] })，
 * 或曲目对象上带 mvScript，格式见 mv-director.js。
 */
(function (global) {
    'use strict';

    const Utils = global.MusicStageModeUtils;
    const Runtime = global.MusicStageRuntime;
    const E = global.MusicStageMvEngine;
    const D = global.MusicStageMvDirector;
    const P = global.MusicStageMvPlates;
    const { clamp, prog, ease } = E;

    // 本机封面路径 → file:// 地址（网址、data、blob 原样）
    const coverUrl = (p) => {
        if (!p) return '';
        if (/^(https?|file|data|blob):/i.test(String(p))) return String(p);
        const q = String(p).replace(/\\/g, '/');
        return 'file://' + encodeURI(q.startsWith('/') ? q : '/' + q).replace(/[?#']/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    };
    const FPS = Object.freeze({ 'energy-saving': 24, standard: 30, ultimate: 60 });
    const PIXELS = Object.freeze({ 'energy-saving': 1.0e6, standard: 2.1e6, ultimate: 3.7e6 });
    const RATIO = Object.freeze({ 'energy-saving': 1, standard: 1.5, ultimate: 2 });
    const ART = Object.freeze({
        maid: '../assets/deskpet/nova/maid/portrait.png',
        chibi: '../assets/deskpet/nova/chibi/portrait.happy.png',
        // 映画专用插画（可选；没有就用立绘裁切）
        bustSide: '../assets/deskpet/nova/mv/bust-side.png',
        bustFront: '../assets/deskpet/nova/mv/bust-front.png',
        standFull: '../assets/deskpet/nova/mv/stand-full.png',
        flyFull: '../assets/deskpet/nova/mv/fly-full.png',
        runFull: '../assets/deskpet/nova/mv/run-full.png',
        touchSnow: '../assets/deskpet/nova/mv/touch-snow.png',
        withCat: '../assets/deskpet/nova/mv/with-cat.png',
        city: '../assets/deskpet/nova/mv/bg-city.png',
        handsReach: '../assets/deskpet/nova/mv/hands-reach.png',
        novaSketch: '../assets/deskpet/nova/mv/nova-sketch.png',
        letterPaper: '../assets/deskpet/nova/mv/letter-paper.png',
        // 胶片塔扁长画框专用的整身构图（可选；没有就退回方形半身图）
        card1: '../assets/deskpet/nova/mv/cards/card-1.png',
        card2: '../assets/deskpet/nova/mv/cards/card-2.png',
        card3: '../assets/deskpet/nova/mv/cards/card-3.png',
        card4: '../assets/deskpet/nova/mv/cards/card-4.png',
        card5: '../assets/deskpet/nova/mv/cards/card-5.png',
        card6: '../assets/deskpet/nova/mv/cards/card-6.png',
        // 对齐的线稿（可选）：逐笔描线、霓虹线稿人优先用它
        bustSideLine: '../assets/deskpet/nova/mv/line/bust-side.png',
        bustFrontLine: '../assets/deskpet/nova/mv/line/bust-front.png',
        standFullLine: '../assets/deskpet/nova/mv/line/stand-full.png',
        flyFullLine: '../assets/deskpet/nova/mv/line/fly-full.png',
        runFullLine: '../assets/deskpet/nova/mv/line/run-full.png',
        withCatLine: '../assets/deskpet/nova/mv/line/with-cat.png',
        touchSnowLine: '../assets/deskpet/nova/mv/line/touch-snow.png'
    });

    // 同一套核心的两个舞台：只差分镜库（mv-director.js 的 STYLES）
    const SPECS = Object.freeze({
        mv: Object.freeze({ id: 'mv', label: '映画', style: 'mv' }),
        poster: Object.freeze({ id: 'poster', label: '海报', style: 'poster' })
    });

    // 专属分镜脚本登记处
    const scripts = [];
    const Scripts = Object.freeze({
        register(match, script) { scripts.push({ match, script }); },
        find(track) {
            if (track?.mvScript && typeof track.mvScript === 'object') return track.mvScript;
            const title = String(track?.title || '').trim().toLowerCase();
            for (const s of scripts) {
                if (typeof s.match === 'function' ? s.match(track) : String(s.match).trim().toLowerCase() === title) return s.script;
            }
            return null;
        }
    });

    /*
     * 切镜材质（只由时间决定）：
     *   hard 硬切+色散两帧；soft 失焦拉回；whip 一帧黑+甩动+失焦；glitch 横切错位；
     *   invert 两帧反相冲击；bars 上一镜遮幅合拢、这一镜打开；flash 闪白；
     *   drop 上一镜收缩变暗+遮幅，这一镜爆亮（全片只一次）
     */
    const F = 1 / 24;
    const cutFx = (out, entry, next, k, t) => {
        const add = (key, v) => { out[key] = (out[key] ?? (key === 'bloom' ? 0.55 : 0.15)) + v; };
        const fall = (a, b) => 1 - prog(k, a, b);
        // 推镜：副歌的硬切、甩切和爆点先放大一点再回落
        const zoom = { hard: entry.kind === 'chorus' ? 0.05 : 0, whip: 0.07, drop: 0.09, invert: 0.04 }[entry.cut];
        if (zoom) out.zoom = Math.max(out.zoom || 0, zoom * (1 - ease.outCubic(prog(k, 0, 0.32))));
        switch (entry.cut) {
            case 'hard': add('ca', fall(0, 2 * F) * 2.4); out.soft = Math.max(out.soft || 0, fall(0, 2 * F) * 0.8); break;
            case 'soft':
                out.soft = Math.max(out.soft || 0, fall(0, 0.32) ** 2 * 1.6); out.exposure = (out.exposure ?? 1) * (1 + fall(0, 0.32) * 0.25);
                // 漏光从左扫到右
                if (k < 1.1) { out.leak = Math.sin(prog(k, 0, 1.1) * Math.PI) * 0.4; out.leakX = -0.25 + prog(k, 0, 1.1, ease.outCubic) * 1.5; }
                break;
            case 'whip':
                if (k < F) out.fade = 1;
                out.soft = Math.max(out.soft || 0, fall(F, 0.2) * 1.2);
                out.shake = Math.max(out.shake || 0, fall(F, 0.22) * 26);
                add('ca', fall(F, 0.2) * 1.6);
                break;
            case 'glitch': out.glitch = Math.max(out.glitch || 0, k < 3 * F ? 1 : fall(3 * F, 0.3) * 0.5); break;
            case 'invert': out.invert = k < 2 * F ? 1 : 0; add('ca', fall(0, 0.15) * 1.6); break;
            case 'bars': out.bars = Math.max(out.bars || 0, (1 - ease.outCubic(prog(k, 0, 0.4))) * 0.42); break;
            case 'flash': out.flash = Math.max(out.flash || 0, fall(0, 0.35) * 0.75); break;
            case 'drop': {
                const d = fall(0, 1.2);
                out.flash = Math.max(out.flash || 0, fall(0, 0.5) * 0.9);
                out.exposure = (out.exposure ?? 1) * (1 + d * d * 1.6);
                add('bloom', d * 1.4);
                out.shake = Math.max(out.shake || 0, fall(0, 0.5) * 14);
                break;
            }
            default: break;
        }
        // 下一镜要遮幅/收缩：这一镜的末尾先合拢
        if (next && (next.cut === 'bars' || next.cut === 'drop')) {
            const left = next.start - t;
            const span = next.cut === 'drop' ? 0.9 : 0.3;
            if (left < span && left >= 0) {
                const c = ease.inCubic(1 - left / span);
                out.bars = Math.max(out.bars || 0, c * (next.cut === 'drop' ? 0.62 : 0.42));
                if (next.cut === 'drop') { out.fade = Math.max(out.fade || 0, c * 0.55); out.soft = Math.max(out.soft || 0, c * 0.6); }
            }
        }
    };

    const createManager = (container, services, spec = SPECS.mv) => {
        const mode = Utils.makeModeBase(spec.id, spec.label, container, services);
        const canvas = document.createElement('canvas');
        canvas.className = 'mv-canvas';
        mode.root.classList.add('mv-family');
        const notice = document.createElement('div');
        notice.className = 'mv-notice';
        notice.hidden = true;
        mode.root.append(canvas, notice);

        const T = global.THREE;
        let eng = null;
        try { eng = T ? E.createEngine(canvas, T) : null; } catch (error) { console.error('[mv]', error); }
        if (!eng) {
            notice.hidden = false;
            notice.textContent = `这台电脑的显卡不支持 WebGL2，${spec.label}画不出来，请换一个舞台`;
        }

        const still = Utils.createStillGate();
        const onset = Runtime.createAudioOnset();
        const plates = new Map();
        const art = Object.fromEntries(Object.keys(ART).map(k => [k, null]));
        // Q 版表情图按需加载
        const CHIBI = expr => `../assets/deskpet/nova/chibi/portrait.${expr}.png`;
        const ctx = {
            eng, art,
            // 这首歌的封面（唱片镜头用）：读好了才返回
            cover: (url) => {
                if (!eng || !url) return null;
                const rec = eng.image(url);
                if (!rec.onReady) rec.onReady = redraw;
                return rec.ready ? rec : null;
            },
            chibi: (expr) => {
                if (!eng || !art.chibi) return null;
                const rec = eng.image(CHIBI(expr));
                if (!rec.onReady) rec.onReady = redraw;
                return rec.failed ? art.chibi : rec;
            }
        };
        // 氛围叠层（按歌词下雪下雨、换段章节卡）：盖在每个镜头上面
        let atmos = null;
        try { atmos = eng && global.MusicStageMvAtmos ? global.MusicStageMvAtmos.create(eng, spec.style) : null; } catch (error) { console.error('[mv] atmos', error); }
        // 分镜表（左下角按钮）
        let board = null;
        try {
            const app = services?.app;
            board = global.MusicStageMvBoard?.create(mode.root, { seek: t => (app?.seekTo ? app.seekTo(t) : app?.api?.seekMusic?.(t)), still: () => mode.saveStill?.() }) || null;
            if (board) mode.scope.add(() => board.destroy());
        } catch (error) { console.error('[mv] board', error); }
        // 鼠标视差：画面跟着鼠标轻轻偏一点（像隔着镜头看），偏多少就放大多少，边缘不露
        const pan = { tx: 0, ty: 0, x: 0, y: 0, last: 0 };
        mode.scope.listen(global, 'pointermove', (e) => {
            const w = global.innerWidth || 1, h = global.innerHeight || 1;
            pan.tx = (e.clientX / w - 0.5) * -0.008; pan.ty = (e.clientY / h - 0.5) * 0.006;
            if (!latestFrame?.isPlaying) redraw();
        });
        let paused = false;
        let latestFrame = null;
        let lastDraw = -Infinity;
        let lost = false;
        let timeline = null;
        let timelineKey = null;
        let timelineLines = null;
        // 整首歌的起音点：本机文件读出来离线解码一次，算好后重排时间轴，让切镜落在拍子上（读不到就照歌词时间切）
        const beats = { path: null, onsets: null };
        const loadOnsets = (track) => {
            const path = String(track?.path || '');
            if (!path || beats.path === path) return;
            beats.path = path; beats.onsets = null;
            const api = global.utilityAPI || global.electronAPI;
            const Offline = global.OfflineAudioContext || global.webkitOfflineAudioContext;
            if (!api?.readMusicAudioFile || !Offline || !D.onsetsOf) return;
            Promise.resolve(api.readMusicAudioFile({ path })).then((res) => {
                if (beats.path !== path || !res?.ok || !res.data) return null;
                const bytes = res.data instanceof ArrayBuffer ? res.data : res.data.buffer.slice(res.data.byteOffset, res.data.byteOffset + res.data.byteLength);
                return new Offline(1, 1, 22050).decodeAudioData(bytes);
            }).then((audio) => {
                if (!audio || beats.path !== path) return;
                setTimeout(() => {
                    if (beats.path !== path) return;
                    const a = audio.getChannelData(0), b = audio.numberOfChannels > 1 ? audio.getChannelData(1) : null;
                    const mono = b ? a.map((v, i) => (v + b[i]) * 0.5) : a;
                    beats.onsets = D.onsetsOf(mono, audio.sampleRate);
                    stats.onsets = beats.onsets.length;
                    timeline = null; redraw();
                }, 0);
            }).catch(() => { /* 解不开（APE、DSD 等）就照歌词时间切 */ });
        };
        let fontsReady = false;
        let fontLines = null;
        const stats = { draws: 0, plate: '', entries: 0, errors: 0 };

        const settings = () => {
            const tuning = mode.config.modes?.[spec.id] || {};
            return {
                showTranslation: tuning.showTranslation !== false,
                nova: tuning.nova !== false,
                bloom: clamp(tuning.bloom ?? 1, 0, 2),
                grain: clamp(tuning.grain ?? 1, 0, 2),
                audioReactivity: clamp(tuning.audioReactivity ?? 1, 0, 2),
                reducedMotion: Runtime.isReducedMotion(global.matchMedia?.('(prefers-reduced-motion: reduce)')),
                quality: mode.config.quality || 'standard'
            };
        };

        const loadArt = (on) => {
            if (!eng) return;
            for (const key of Object.keys(ART)) {
                if (!on) { art[key] = null; continue; }
                const rec = eng.image(ART[key]);
                rec.onReady = redraw;
                art[key] = rec;
            }
        };

        // 自适应清晰度：持续跟不上目标帧率（显卡被别的程序占着、或这台机器本来就吃力）时，
        // 下一次切镜把画布像素降一档（最低 0.6 倍边长）；之后持续跑得动再一档档升回来。只在切镜时换，镜头中间不跳清晰度
        const adapt = { k: 1, last: 0, sum: 0, n: 0, good: 0, want: 1, entry: null };
        const adaptTick = (now, playing, aim) => {
            if (!playing) { adapt.last = 0; return; }
            if (adapt.last) { const dt = now - adapt.last; if (dt > 0 && dt < 600) { adapt.sum += dt; adapt.n += 1; } }
            adapt.last = now;
            if (adapt.n < 60) return;
            const avg = adapt.sum / adapt.n;
            adapt.sum = 0; adapt.n = 0;
            if (avg > aim * 1.4) { adapt.good = 0; adapt.want = Math.max(0.6, adapt.k * 0.85); }
            else if (avg < aim * 1.08 && adapt.k < 1 && ++adapt.good >= 3) { adapt.good = 0; adapt.want = Math.min(1, adapt.k / 0.85); }
        };
        // 兜底：每约 1 秒对一次画布实际显示尺寸（窗口最大化/还原、面板开合时偶尔漏掉尺寸通知，缓冲区会停在旧比例）
        const shown = { w: 0, h: 0, n: 0 };
        const resize = () => {
            if (!eng) return;
            // 按画布自己显示出来的框量：画布被 CSS 拉满到哪，缓冲区就按那个宽高比建，人物和字才不会被横向压扁/拉长
            const w = Math.max(1, canvas.clientWidth || mode.root.clientWidth || global.innerWidth || 1);
            const h = Math.max(1, canvas.clientHeight || mode.root.clientHeight || global.innerHeight || 1);
            shown.w = w; shown.h = h; shown.n = 0;
            const q = settings().quality;
            const dpr = Math.min(RATIO[q] || 1.5, global.devicePixelRatio || 1);
            const scale = Math.min(dpr, Math.sqrt((PIXELS[q] || PIXELS.standard) / (w * h))) * adapt.k;
            const bw = Math.max(2, Math.round(w * scale)), bh = Math.max(2, Math.round(h * scale));
            if (eng.size.w !== bw || eng.size.h !== bh) { eng.resize(bw, bh, w, h); still.invalidate(); }
        };

        const getTimeline = (frame) => {
            const track = frame.track || {};
            const key = `${track.path || ''}|${track.title || ''}|${Math.round(frame.duration || 0)}`;
            if (timeline && timelineKey === key && timelineLines === frame.lines) return timeline;
            timelineKey = key;
            timelineLines = frame.lines;
            loadOnsets(track);
            timeline = D.build(frame.lines, frame.duration || track.duration, track.title || track.path || '', Scripts.find(track), spec.style, beats.path === (track.path || null) ? beats.onsets : null);
            stats.entries = timeline.entries.length;
            ctx.timeline = timeline;
            return timeline;
        };

        const plateOf = (id) => {
            if (plates.has(id)) return plates.get(id);
            const factory = P.get(id) || P.get('portrait');
            let plate = null;
            try { plate = factory(ctx); } catch (error) { console.error('[mv] plate', id, error); stats.errors += 1; }
            plates.set(id, plate);
            return plate;
        };

        const readableLine = l => l && Runtime.readableText(l.fullText);

        const buildF = (frame, entry, s, quiet = false) => {
            const t = frame.playbackTime;
            const lines = frame.lines;
            const shot = entry.lines.map(i => lines[i]).filter(readableLine);
            let line = null;
            for (const l of shot) if (t >= l.startTime - 0.35) line = l;
            if (!line && shot.length) line = shot[0];
            const display = s.showTranslation ? line : (line && { ...line, translation: '' });
            let prev = null;
            const prevLines = [];
            const first = shot[0];
            if (line) for (let i = line.index - 1; i >= 0; i -= 1) if (readableLine(lines[i])) { prev = lines[i]; break; }
            if (first) for (let i = first.index - 1; i >= 0 && prevLines.length < 4; i -= 1) if (readableLine(lines[i])) prevLines.push(lines[i]);
            let next = null;
            for (let i = Math.max(0, frame.currentLineIndex + 1); i < lines.length; i += 1) if (readableLine(lines[i]) && lines[i].startTime > t) { next = lines[i]; break; }
            const a = quiet ? { impact: 0 } : onset.update(frame);
            const k = s.reducedMotion ? 0 : s.audioReactivity;
            const track = frame.track || {};
            return {
                t,
                lt: t - entry.start,
                p: clamp((t - entry.start) / Math.max(0.01, entry.end - entry.start)),
                entry,
                shot: s.showTranslation ? shot : shot.map(l => ({ ...l, translation: '' })),
                line: display,
                prev,
                prevLines: s.showTranslation ? prevLines : prevLines.map(l => ({ ...l, translation: '' })),
                next,
                lines,
                duration: frame.duration || track.duration || 0,
                track: { title: String(track.title || '').replace(/\.(flac|mp3|wav|m4a|ogg|opus|aac|ape|wma|alac)$/i, ''), artist: track.artist || '', album: track.album || '', cover: coverUrl(track.albumArt) },
                audio: { power: (frame.audio?.power || 0) * k, bass: (frame.audio?.bass || 0) * k, impact: (a.impact || 0) * k, spectrum: frame.audio?.spectrum || [] },
                W: eng.size.W,
                H: eng.size.H
            };
        };

        // 预热：插画都到齐后，趁空闲把每种镜头先画一遍（插画预处理、图片解码、着色器编译都在这时做完），
        // 免得切到那一镜时第一帧卡住零点几秒到一秒多
        const warm = { tl: null, queue: [], handle: 0 };
        const idle = global.requestIdleCallback ? fn => global.requestIdleCallback(fn, { timeout: 500 }) : fn => setTimeout(fn, 80);
        const artSettled = () => Object.values(art).every(r => !r || r.ready || r.failed);
        const warmStep = () => {
            warm.handle = 0;
            if (!eng || lost || paused || !latestFrame || warm.tl !== timeline || !warm.queue.length) return;
            const entry = warm.queue.shift();
            if (entry !== timeline.at(latestFrame.playbackTime)) {
                const E = global.MusicStageMvEngine;
                const live = E?.live ? { t: E.live.t, power: E.live.power, reveal: E.live.reveal, sweep: E.live.sweep } : null;
                try {
                    const plate = plateOf(entry.plate);
                    if (plate) {
                        const f = buildF({ ...latestFrame, playbackTime: entry.start + Math.min(1, (entry.end - entry.start) / 2), currentLineIndex: -1 }, entry, settings(), true);
                        if (live) { E.live.t = f.t; E.live.power = 0; E.live.reveal = null; E.live.sweep = 0; }
                        eng.setQuiet(true);
                        plate.render(f, eng.hdr);
                    }
                } catch (_) { /* 预热失败不要紧，正式画到这一镜时会再报 */ }
                finally { eng.setQuiet(false); if (live) Object.assign(E.live, live); }
            }
            if (warm.queue.length) warm.handle = idle(warmStep);
        };
        const scheduleWarm = (tl) => {
            if (warm.tl === tl || !artSettled()) return;
            warm.tl = tl;
            const seen = new Set();
            warm.queue = tl.entries.filter((e) => { const k = `${e.plate}:${e.variant ?? 0}`; if (seen.has(k)) return false; seen.add(k); return true; });
            if (!warm.handle) warm.handle = idle(warmStep);
        };

        // 尺寸只在容器真的变了才重新量（每帧读 clientWidth 会逼浏览器重排）
        let sizeDirty = true;
        const draw = (frame, s) => {
            if (!sizeDirty && ++shown.n > 60) { shown.n = 0; if (Math.abs(canvas.clientWidth - shown.w) > 1 || Math.abs(canvas.clientHeight - shown.h) > 1) sizeDirty = true; }
            if (sizeDirty || !global.ResizeObserver) { sizeDirty = false; resize(); }
            const tl = getTimeline(frame);
            scheduleWarm(tl);
            const entry = tl.at(frame.playbackTime);
            if (entry !== adapt.entry) {
                adapt.entry = entry;
                if (adapt.want !== adapt.k) { adapt.k = adapt.want; sizeDirty = false; resize(); }
            }
            if (!entry) return;
            const plate = plateOf(entry.plate);
            const f = buildF(frame, entry, s);
            let post = {};
            try {
                const E = global.MusicStageMvEngine;
                if (E?.live) {
                    E.live.t = f.t; E.live.power = f.audio?.power || 0;
                    // 开场第一镜要描线（前奏太短时）：前 60% 描线，后面从上往下上色
                    const D = Math.min(9, Math.max(3, (entry.end - entry.start) * 0.85)), sm = v => { const k = Math.min(1, Math.max(0, v)); return k * k * (3 - 2 * k); };
                    E.live.reveal = entry.reveal ? { draw: sm((f.lt - 0.2) / (D * 0.6)), fill: sm((f.lt - D * 0.55) / (D * 0.45)) } : null;
                    // 切镜后一道斜光扫过人物（开场描线那一镜不扫）
                    E.live.sweep = !entry.reveal && !s.reducedMotion && f.lt < 1.4 ? sm((f.lt - 0.15) / 1.0) : 0;
                }
                if (plate) post = plate.render(f, eng.hdr) || {};
                else eng.clear(eng.hdr, [0.01, 0.01, 0.02]);
                if (atmos) { try { atmos.render(eng.hdr, f, tl, s); } catch (error) { if (stats.errors++ < 5) console.error('[mv] atmos', error); } }
            } catch (error) {
                stats.errors += 1;
                if (stats.errors < 5) console.error('[mv] render', entry.plate, error);
                eng.clear(eng.hdr, [0.01, 0.01, 0.02]);
            }
            const out = { ...post };
            if (!s.reducedMotion) {
                cutFx(out, entry, tl.entries[entry.index + 1], f.lt, frame.playbackTime);
                // 副歌里重拍轻轻一顶
                if (entry.kind === 'chorus') out.zoom = Math.max(out.zoom || 0, (f.audio?.impact || 0) * 0.014);
                const now = performance.now(), k = Math.min(1, (now - pan.last) / 1000 * 3);
                pan.last = now;
                pan.x += (pan.tx - pan.x) * k; pan.y += (pan.ty - pan.y) * k;
                out.pan = [pan.x, pan.y];
                out.zoom = Math.max(out.zoom || 0, Math.max(Math.abs(pan.x), Math.abs(pan.y)) * 2.2);
            } else out.shake = 0;
            out.bloom = (out.bloom ?? 0.55) * s.bloom;
            out.halation = (out.halation ?? 0.12) * s.bloom;
            out.grain = (out.grain ?? 0.35) * s.grain;
            eng.present(out, frame.playbackTime);
            stats.draws += 1;
            stats.plate = entry.plate;
        };

        mode.updateFrame = (frame) => {
            if (mode.destroyed || paused || !eng || lost) return;
            frame = Utils.withPlainLyrics(frame);
            latestFrame = frame;
            if (board?.isOpen() && timeline) board.update(timeline, frame.playbackTime);
            const s = settings();
            if (frame.lines !== fontLines) {
                fontLines = frame.lines;
                fontsReady = Utils.loadLyricFont(frame.lines, [500, 800, 900], () => { fontsReady = true; redraw(); }, frame.track?.title || '');
            }
            void fontsReady;
            const aim = 1000 / (FPS[s.quality] || 30);
            const now = frame.now ?? performance.now();
            if (now < lastDraw) lastDraw = -Infinity;
            if (frame.isPlaying && now - lastDraw < aim - 3) return;
            if (!frame.isPlaying && still.same(frame, `${eng.size.w}x${eng.size.h}|${stats.draws ? 1 : 0}`)) return;
            if (frame.isPlaying) still.invalidate();
            lastDraw = now - lastDraw < aim * 2 ? lastDraw + aim : now;
            adaptTick(now, frame.isPlaying, aim);
            draw(frame, s);
        };

        // 存一张剧照：立刻画一帧，趁画布还没清掉读出来，存成 PNG
        mode.saveStill = () => {
            if (!eng || !latestFrame) return false;
            draw(latestFrame, settings());
            let url = '';
            try { url = canvas.toDataURL('image/png'); } catch (error) { console.error('[mv] still', error); return false; }
            const t = latestFrame.playbackTime || 0;
            const name = `${String(latestFrame.track?.title || 'VCP').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40)}-${Math.floor(t / 60)}m${String(Math.floor(t % 60)).padStart(2, '0')}s.png`;
            // data: 地址转成 blob 再下载（文件名才会生效）
            const bin = atob(url.slice(url.indexOf(',') + 1)), bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const href = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
            const link = document.createElement('a');
            link.href = href; link.download = name;
            document.body.append(link); link.click(); link.remove();
            setTimeout(() => URL.revokeObjectURL(href), 4000);
            return true;
        };
        const redraw = () => { still.invalidate(); lastDraw = -Infinity; if (latestFrame) mode.updateFrame(latestFrame); };
        const baseUpdateConfig = mode.updateConfig;
        mode.updateConfig = (config) => {
            const before = settings().nova;
            baseUpdateConfig(config);
            const after = settings().nova;
            if (before !== after) loadArt(after);
            resize();
            redraw();
        };
        mode.resize = () => { resize(); redraw(); };
        mode.updateTheme = () => redraw();
        mode.updateLyrics = () => { timeline = null; redraw(); };
        mode.updateTrack = () => { timeline = null; onset.reset(); redraw(); };
        mode.suspend = () => { paused = true; mode.root.classList.add('is-suspended'); };
        mode.resume = () => { paused = false; mode.root.classList.remove('is-suspended'); redraw(); };
        mode.getDebugSnapshot = () => ({
            initialized: Boolean(eng), ready: !eng || stats.draws > 0, draws: stats.draws, plate: stats.plate,
            entries: stats.entries, errors: stats.errors, buffer: eng ? `${eng.size.w}x${eng.size.h}` : '',
            pan: [+pan.x.toFixed(4), +pan.y.toFixed(4), +pan.tx.toFixed(4)],
            timeline: timeline ? timeline.entries.map(e => [e.plate, +e.start.toFixed(2), +e.end.toFixed(2), e.kind, e.cut]) : []
        });

        if (eng) {
            const onLost = (event) => { event.preventDefault(); lost = true; };
            const onRestored = () => { lost = false; redraw(); };
            mode.scope.listen(canvas, 'webglcontextlost', onLost);
            mode.scope.listen(canvas, 'webglcontextrestored', onRestored);
            mode.scope.add(() => {
                plates.forEach(p => { try { p?.dispose?.(); } catch (_) { /* 已释放 */ } });
                plates.clear();
                try { atmos?.dispose(); } catch (_) { /* 已释放 */ }
                const gl = eng.renderer.getContext();
                eng.dispose();
                if (Runtime.releaseWebGLContext) Runtime.releaseWebGLContext(gl);
                eng = null;
            });
            loadArt(settings().nova);
            resize();
            if (global.ResizeObserver) {
                const ro = new global.ResizeObserver(() => { sizeDirty = true; });
                ro.observe(mode.root); ro.observe(canvas);
                mode.scope.add(() => ro.disconnect());
            }
            mode.scope.add(() => { if (warm.handle) (global.cancelIdleCallback || clearTimeout)(warm.handle); warm.queue = []; });
        }
        return mode;
    };

    global.MusicStageMvScripts = Scripts;
    const family = spec => Object.freeze({ create: (container, services) => createManager(container, services, spec) });
    global.MusicStageMvManager = family(SPECS.mv);
    global.MusicStagePosterManager = family(SPECS.poster);
})(window);
