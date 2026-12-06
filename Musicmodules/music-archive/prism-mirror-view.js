// Musicmodules/music-archive/prism-mirror-view.js
// 「晶簇水镜」（Prism Mirror）主控制器：
// - 作为右上角视图下拉菜单（.archive-layout-select）中的「晶簇水镜」选项进入与退出。
// - 一面水镜，一个空间：地平线兼进度，晶簇悬于水面、红宝石即播放键，四个工作区是同一空间里的机位。
// - 骨架见 prism-mirror-markup.js，交互委托见 prism-mirror-actions.js。
// - 不新增 app 写入属性。
(function (global) {
    'use strict';

    const PAGE_STEP = 140;
    const DEG2RAD = Math.PI / 180;
    const TABS = ['mirror', 'library', 'playlists', 'lyrics'];

    const createNoopWater = () => ({
        isWebGL: false,
        setActive() {},
        spawnDrop() {},
        spawnPointer() {},
        spawnWash() {},
        spawnChime() {},
        spawnBurst() {},
        resize() {},
        destroy() {}
    });

    // 词组内用不换行空格，窄屏折行只落在「·」之间
    const HINTS = {
        mirror: '轻点红宝石\u00a0播放\u00a0· 拖动水线\u00a0跳转\u00a0· 滚轮\u00a0音量\u00a0· ←→\u00a0涉水\u00a0· 1–4\u00a0切换\u00a0· L\u00a0珍藏\u00a0· /\u00a0检索',
        library: '点击即播\u00a0· ↑↓\u00a0选曲\u00a0· 拖进晶簇\u00a0下一首\u00a0· 右键更多\u00a0· /\u00a0检索\u00a0· Esc\u00a0回到水镜',
        playlists: '拖动星环\u00a0· 点冰晶选册\u00a0· 曲目拖上冰晶入册\u00a0· 滚轮旋转\u00a0· ←→\u00a0转环\u00a0· Esc\u00a0回到水镜',
        lyrics: '点任意一句跳转\u00a0· ↑↓\u00a0逐句预演 · Esc\u00a0回到水镜',
        empty: '轻点红宝石\u00a0导入本地音乐文件夹\u00a0· 1–4\u00a0切换',
        // 曲库还空着时，曲库 / 星环 / 词卷三页的角注只讲「先把歌放进来」，不再教用不上的操作
        void: '导入本地文件夹\u00a0或接入云端\u00a0· 1–4\u00a0切换\u00a0· Esc\u00a0回到水镜'
    };
    const hintFor = (tab, empty) => (empty ? (tab === 'mirror' ? HINTS.empty : HINTS.void) : (HINTS[tab] || HINTS.mirror));

    // 角注拆成一节节：按键做成小刻印，「·」由样式画在每节左侧，折到行首的那颗会被裁掉，不再悬在行尾
    const KEY_RE = /^(?:[↑↓←→]+|\/|Esc|1–4|L)$/;
    // 窄窗时先收起的次要操作，角注保持一行
    const MINOR_RE = /^(?:滚轮|←→|右键更多)/;
    const hintNodes = (text) => {
        const doc = typeof document !== 'undefined' ? document : null;
        if (!doc) return null;
        const row = doc.createElement('span');
        row.className = 'pm-hint-row';
        String(text || '').split(/\s*·\s*/).filter(Boolean).forEach((seg) => {
            const part = doc.createElement('span');
            part.className = MINOR_RE.test(seg) ? 'pm-hint-seg is-minor' : 'pm-hint-seg';
            const words = seg.split('\u00a0');
            if (words.length > 1 && KEY_RE.test(words[0])) {
                const kbd = doc.createElement('kbd');
                kbd.className = 'pm-kbd';
                kbd.textContent = words.shift();
                part.appendChild(kbd);
                part.appendChild(doc.createTextNode(words.join('\u00a0')));
            } else {
                part.textContent = seg;
            }
            row.appendChild(part);
        });
        return row;
    };

    const init = (app) => {
        if (!app || typeof document === 'undefined') return null;
        const archiveRoot = document.getElementById('music-archive-view');
        const Crystal = global.MusicPrismCrystal;
        const Markup = global.MusicPrismMarkup;
        if (!archiveRoot || !Crystal || !Markup) return null;
        const { escapeHtml, formatDuration, coverOf } = Markup;

        let root = document.getElementById('music-prism-mirror');
        if (root) return global.MusicPrismMirror?.instance || null;

        // 将「晶簇水镜」原生注册进右上角视图布局菜单（.archive-layout-select）
        const layoutSelect = document.querySelector('.archive-layout-select');
        let prismOption = null;
        if (layoutSelect && !layoutSelect.querySelector('option[value="prism"]')) {
            prismOption = document.createElement('option');
            prismOption.value = 'prism';
            prismOption.textContent = '晶簇水镜';
            layoutSelect.appendChild(prismOption);
        }

        root = document.createElement('section');
        root.id = 'music-prism-mirror';
        root.className = 'pm-root';
        root.setAttribute('aria-label', '晶簇水镜播放器');
        root.hidden = true;
        const els = Markup.build(root, Crystal);
        archiveRoot.appendChild(root);
        const actions = document.querySelector('#custom-title-bar .titlebar-actions');
        const reserveControls = () => {
            if (root.hidden || !actions) return;
            const gap = root.getBoundingClientRect().right - actions.getBoundingClientRect().left;
            root.style.setProperty('--pm-controls-width', `${Math.max(0, Math.ceil(gap))}px`);
        };
        const controlsObserver = actions && new ResizeObserver(reserveControls);
        if (controlsObserver) { controlsObserver.observe(actions); controlsObserver.observe(root); }

        const state = {
            visible: false,
            tab: 'mirror',
            filter: 'all',
            sort: 'default',
            groupKind: null,
            groupValue: '',
            groupFrom: 'mirror',
            selectedPlaylist: '__all__',
            orbitPage: 0,
            orbitBlend: 0,
            orbitSpin: 0,
            orbitSpinTarget: 0,
            orbitHover: -1,
            hoverCrystal: 0,
            query: '',
            semanticSearch: app.createSemanticSearchSession(),
            limit: PAGE_STEP,
            elapsed: 0,
            ringOuterDeg: 0,
            ringInnerDeg: 0,
            ringVernierDeg: 0,
            ringBoostO: 0,
            ringBoostI: 0,
            ringBoostV: 0,
            chime: 0,
            burst: 0,
            progress: 0,
            scrub: null,
            targetPx: 0,
            targetPy: 0,
            curPx: 0,
            curPy: 0,
            orbitRaf: 0,
            orbitLast: 0,
            lastLyricSig: '',
            lastActiveLyricIdx: -2,
            destroyed: false
        };

        const reducedMotion = () => Boolean(
            global.MusicMotion?.reduced?.()
            ?? global.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
        );

        const stripExt = (title) => (typeof app.stripAudioExtension === 'function' ? app.stripAudioExtension(title) : String(title || ''));

        const readAudioEnergy = () => {
            const data = app.currentVisualizerData;
            if (!app.isPlaying || !data || !data.length) return 0;
            let sum = 0;
            const bins = Math.min(14, data.length);
            for (let i = 0; i < bins; i += 1) sum += Number(data[i]) || 0;
            const avg = sum / bins;
            return Math.max(0, Math.min(1, avg > 1.5 ? avg / 255 : avg));
        };

        // ───────── 渲染引擎：WebGL2 水镜、手绘晶簇、水线声纹 ─────────
        const water = global.MusicPrismWebGL?.createWebGLWaterMirror
            ? global.MusicPrismWebGL.createWebGLWaterMirror(els.glCanvas, els.fxCanvas, {
                reduced: reducedMotion,
                audioEnergy: readAudioEnergy,
                isPlaying: () => app.isPlaying === true,
                isSubview: () => state.tab !== 'mirror',
                scene: () => state.tab
            })
            : createNoopWater();

        const crystalStage = Crystal.createCrystalStageCanvas
            ? Crystal.createCrystalStageCanvas(els.crystalCanvas)
            : { render() {}, destroy() {} };

        const silkWave = Crystal.createSilkWaveRenderer
            ? Crystal.createSilkWaveRenderer(els.waveCanvas, { bare: true })
            : { render() {} };

        const currentTrack = () => {
            const list = app.playlist;
            if (!Array.isArray(list) || !list.length) return null;
            const idx = Number(app.currentTrackIndex);
            if (idx >= 0 && idx < list.length && list[idx]) return list[idx];
            return list[0] || null;
        };

        const currentDuration = () => Number(app.lastKnownDuration) || Number(currentTrack()?.duration) || 0;

        const isPrismSkin = () => Boolean(global.MusicPrismSkin?.isPrism || document.body.classList.contains('music-skin-prism'));

        const shouldShow = () => {
            if (state.destroyed || !isPrismSkin()) return false;
            if (document.body.classList.contains('music-stage-active')) return false;
            return document.body.classList.contains('music-archive-on');
        };

        const syncLayoutSelectValue = () => {
            if (!layoutSelect) return;
            if (isPrismSkin()) {
                if (layoutSelect.value !== 'prism') layoutSelect.value = 'prism';
            } else if (layoutSelect.value === 'prism') {
                const want = app.archiveView?.mode === 'classic' ? 'classic' : (app.archiveView?.layout || 'array');
                layoutSelect.value = want;
            }
        };

        const getLikedSet = () => {
            try {
                if (typeof app.likes?.has === 'function') return app.likes;
                const likedPl = (app.customPlaylists || []).find((p) => p?.id === 'likes' || p?.isLikes || p?.name === '我喜欢的歌');
                if (likedPl && Array.isArray(likedPl.tracks)) return new Set(likedPl.tracks);
            } catch (_) { /* ignore */ }
            return null;
        };

        const isTrackLiked = (track) => {
            if (!track) return false;
            if (typeof app.isLiked === 'function') return Boolean(app.isLiked(track));
            if (typeof app.isTrackLiked === 'function') return Boolean(app.isTrackLiked(track));
            const liked = getLikedSet();
            return Boolean(liked && liked.has(track.path));
        };

        const trackBadgeText = (track) => {
            const fmt = global.MusicTrackSpecs?.format?.(track) || '';
            const sr = Number(track?.sampleRate) || 0;
            const bits = Number(track?.bitsPerSample) || 0;
            if (sr >= 88200 || bits >= 24) return 'HI-RES';
            return fmt ? fmt.slice(0, 6) : '';
        };

        const lyricTextOf = (item) => String(item?.text || item?.lrc || item?.original || '').trim();
        const lyricTransOf = (item) => String(item?.translation || item?.trans || item?.tlyric || '').trim();

        const playbackTime = () => {
            const base = Number(app.lastKnownCurrentTime) || 0;
            return app.isPlaying && app.lastStateUpdateTime > 0
                ? base + Math.max(0, (Date.now() - app.lastStateUpdateTime) / 1000) : base;
        };
        const subviews = global.MusicPrismSubviews?.create
            ? global.MusicPrismSubviews.create(app, state, els, {
                escapeHtml, formatDuration, coverOf, stripExt, currentTrack,
                isTrackLiked, trackBadgeText, lyricTextOf, lyricTransOf, playbackTime
            })
            : {
                renderLibraryTools() {},
                renderLibraryBody() {},
                renderPlaylistsSub() {},
                renderLyricsSub() {},
                renderEcho() {},
                activeLyricIdx: () => Number(app.currentLyricIndex),
                getPlaylistCollection: () => ({ tracks: [], items: [] }),
                getOrbitPageState: () => ({ tracks: [], items: [], active: null, visible: [], selSlot: 0, page: 0, totalPages: 1 })
            };

        const triggerCrystalChime = (xPx, yPx) => {
            state.chime = 1;
            water.spawnChime?.(xPx, yPx);
        };

        const togglePlay = () => {
            if (!Array.isArray(app.playlist) || !app.playlist.length) {
                app.addFolderBtn?.click?.();
                return;
            }
            if (app.isPlaying) app.pauseTrack?.();
            else if (app.engineTrackPath) app.playTrack?.();
            else app.loadTrack?.(Math.max(0, Number(app.currentTrackIndex) || 0), true);
        };

        // ───────── 进度（地平线）、三行歌词（未唱 / 正唱 / 沉入水下）、词卷跟随 ─────────
        let lastTimeStr = '';
        let lastLyrSig = '';
        let lastSoak = '';
        let lastProgressStr = '';
        let lastParallax = '';
        const fmtClock = (sec) => {
            const s = formatDuration(sec);
            return s === '—' ? '0:00' : s;
        };

        const paintProgress = () => {
            const p = state.scrub != null ? state.scrub : state.progress;
            const str = p.toFixed(4);
            if (str === lastProgressStr) return;
            lastProgressStr = str;
            root.style.setProperty('--pm-progress', str);
            els.horizon.setAttribute('aria-valuenow', String(Math.round(p * 100)));
            els.dial?.setAttribute('aria-valuenow', String(Math.round(p * 100)));
        };
        // 潮汐钟中心只读「还剩多久」
        const paintDialLeft = (ratio, dur) => {
            if (els.dialLeft) els.dialLeft.textContent = dur > 0 ? `−${fmtClock(Math.max(0, (1 - ratio) * dur))}` : '0:00';
        };

        const setScrub = (ratio) => {
            state.scrub = ratio == null ? null : Math.max(0, Math.min(1, ratio));
            root.classList.toggle('is-scrubbing', state.scrub != null);
            if (state.scrub != null) {
                els.timeCur.textContent = fmtClock(state.scrub * currentDuration());
                paintDialLeft(state.scrub, currentDuration());
                lastTimeStr = '';
            }
            paintProgress();
        };

        const syncLyricsActive = (recenter = false) => {
            const lyrics = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            const cur = playbackTime();
            const idx = subviews.activeLyricIdx(cur);
            const has = idx >= 0 && idx < lyrics.length;
            const curText = has ? lyricTextOf(lyrics[idx]) : (lyrics[0] ? lyricTextOf(lyrics[0]) : '');
            const nextText = has ? lyricTextOf(lyrics[idx + 1]) : (lyrics[1] ? lyricTextOf(lyrics[1]) : '');
            const prevText = has && idx > 0 ? lyricTextOf(lyrics[idx - 1]) : '';
            // 曲库还空着：右侧不留白，浮一组「幽灵词句」，点它直接导入
            const ghost = !curText && !(Array.isArray(app.playlist) && app.playlist.length);
            const sig = `${prevText}\u0001${curText}\u0001${nextText}\u0001${ghost}`;
            if (sig !== lastLyrSig) {
                lastLyrSig = sig;
                els.lyrCur.textContent = ghost ? '等第一滴音落下' : curText;
                els.lyrNext.textContent = ghost ? '水面尚静' : nextText;
                els.lyrPrev.textContent = prevText;
                els.nowLyrics.classList.toggle('has-lyrics', Boolean(curText) || ghost);
                els.nowLyrics.classList.toggle('is-ghost', ghost);
                els.nowLyrics.title = ghost ? '导入本地音乐文件夹' : '展开词卷（4）';
                els.navLyrSub.textContent = lyrics.length ? String(lyrics.length) : '';
                // 换句时让上一句「沉入水下」重播一次
                els.nowLyrics.classList.remove('is-turn');
                void els.nowLyrics.offsetWidth;
                els.nowLyrics.classList.add('is-turn');
            }
            // 水镜页右侧那句也随演唱进度从左往右浸红（和词卷同一条时间线）
            const t0 = has ? Number(lyrics[idx]?.time ?? lyrics[idx]?.startTime) : NaN;
            if (Number.isFinite(t0) && t0 >= 0) {
                let t1 = Number(lyrics[idx + 1]?.time ?? lyrics[idx + 1]?.startTime);
                if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + 5;
                const k = Math.max(0, Math.min(1, (cur - t0) / Math.max(0.6, (t1 - t0) * 0.9)));
                const ks = k.toFixed(3);
                if (ks !== lastSoak) { lastSoak = ks; els.lyrCur.style.setProperty('--lk', ks); }
                if (!els.nowLyrics.classList.contains('has-soak')) els.nowLyrics.classList.add('has-soak');
            } else if (els.nowLyrics.classList.contains('has-soak')) {
                els.nowLyrics.classList.remove('has-soak');
            }

            if (state.tab === 'lyrics') {
                const lsig = `${lyrics.length}|${lyrics[0] ? lyricTextOf(lyrics[0]) : ''}`;
                if (lsig !== state.lastLyricSig) {
                    subviews.renderLyricsSub();
                } else if (idx !== state.lastActiveLyricIdx || recenter) {
                    state.lastActiveLyricIdx = idx;
                    els.subCount.textContent = idx >= 0 && lyrics.length
                        ? `${String(idx + 1).padStart(2, '0')} / ${String(lyrics.length).padStart(2, '0')}`
                        : `${lyrics.length} 句`;
                    const lines = els.subBody.querySelectorAll('.pm-lyr-line');
                    let activeEl = null;
                    els.subBody.querySelector('.pm-lyr-scroll')?.classList.toggle('has-active', idx >= 0);
                    for (let i = 0; i < lines.length; i += 1) {
                        const li = Number(lines[i].dataset.pmLyrIdx);
                        const on = li === idx;
                        lines[i].classList.toggle('is-active', on);
                        lines[i].classList.toggle('is-past', idx >= 0 && li < idx);
                        lines[i].classList.toggle('is-future', idx < 0 || li > idx);
                        lines[i].style.setProperty('--d', idx >= 0 ? String(Math.max(-6, Math.min(6, li - idx))) : '0');
                        if (on) activeEl = lines[i];
                    }
                    subviews.syncLyrTotem();
                    // 只有主动逐句预演才拦截跟随；点击跳句也会给按钮焦点。
                    const browsing = (state.lyrBrowseLine && document.activeElement === state.lyrBrowseLine)
                        || Boolean(lyrAdriftTimer);
                    if (!browsing && activeEl && typeof activeEl.scrollIntoView === 'function') {
                        activeEl.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
                    }
                }
                // 正在唱的那句按时间从左往右「被红光浸透」
                const act = els.subBody.querySelector('.pm-lyr-line.is-active');
                const orig = act?.querySelector('.pm-lyr-orig');
                if (orig) {
                    const t0 = Number(act.dataset.pmLyrTime);
                    const nextEl = act.nextElementSibling?.classList?.contains('pm-lyr-line') ? act.nextElementSibling : null;
                    let t1 = nextEl ? Number(nextEl.dataset.pmLyrTime) : NaN;
                    if (!Number.isFinite(t1) || t1 <= t0) t1 = t0 + 5;
                    const span = Math.max(0.6, (t1 - t0) * 0.9);
                    const k = t0 >= 0 ? Math.max(0, Math.min(1, (cur - t0) / span)) : 1;
                    orig.style.setProperty('--lk', k.toFixed(3));
                    els.lyrTotemText.style.setProperty('--lk', k.toFixed(3));
                    act.classList.toggle('is-soaked', k >= 1);
                }
            }
        };

        let lastRowPP = -1;
        let lastRowIce = null;
        // 词终水线读秒：离下一首还有多久，最后 15 秒水线亮起来
        const syncCodaClock = (cur, dur) => {
            const coda = state.tab === 'lyrics' && dur > 0 ? els.subBody.querySelector('.pm-lyr-coda-next small') : null;
            if (!coda) return;
            const left = Math.max(0, dur - cur);
            const s = `水流向下一首 · ${fmtClock(left)} 后 ↓`;
            if (coda.textContent !== s) coda.textContent = s;
            coda.closest('.pm-lyr-coda')?.classList.toggle('is-near', left <= 15);
        };
        const syncTimeDisplay = () => {
            const dur = currentDuration();
            let cur = playbackTime();
            if (dur > 0) {
                cur = Math.min(dur, Math.max(0, cur));
                state.progress = cur / dur;
            } else {
                state.progress = 0;
            }
            if (state.scrub == null) {
                syncCodaClock(cur, dur);
                const a = dur > 0 ? fmtClock(cur) : '0:00';
                const b = dur > 0 ? fmtClock(dur) : '0:00';
                const tStr = `${a}|${b}`;
                if (tStr !== lastTimeStr) {
                    lastTimeStr = tStr;
                    els.timeCur.textContent = a;
                    els.time.textContent = b;
                    paintDialLeft(state.progress, dur);
                }
            }
            paintProgress();
            // 正在播的那一行：冰楔引线跟着走，一颗亮点沿引线推进
            if (state.tab === 'library' || state.tab === 'playlists') {
                const ice = els.subBody.querySelector('.pm-track-row.is-playing .pm-track-ice');
                if (ice && (ice !== lastRowIce || Math.abs(state.progress - lastRowPP) > 0.0008)) { lastRowIce = ice; lastRowPP = state.progress; (ice.parentElement || ice).style.setProperty('--pp', state.progress.toFixed(4)); }
            }
        };

        const readOrbitFrame = () => {
            if (state.tab !== 'playlists' && state.orbitBlend < 0.02) {
                return { orbitItems: [], orbitSelected: 0 };
            }
            const info = subviews.getOrbitPageState();
            return { orbitItems: info.visible, orbitSelected: info.selSlot };
        };

        const renderCrystal = (beat, playing) => {
            const { orbitItems, orbitSelected } = readOrbitFrame();
            crystalStage.render({
                time: state.elapsed,
                outerRad: (state.ringOuterDeg + state.ringBoostO) * DEG2RAD,
                innerRad: (state.ringInnerDeg + state.ringBoostI) * DEG2RAD,
                vernierRad: (state.ringVernierDeg + state.ringBoostV) * DEG2RAD,
                px: state.curPx,
                py: state.curPy,
                beat,
                playing,
                progress: state.progress,
                chime: state.chime,
                burst: reducedMotion() ? 0 : state.burst,
                hoverCrystal: state.hoverCrystal,
                orbitBlend: state.orbitBlend,
                orbitSpin: state.orbitSpin,
                orbitItems,
                orbitSelected,
                orbitHover: state.orbitHover,
                spectrum: app.currentVisualizerData
            });
        };

        const renderStaticCanvases = () => {
            state.orbitBlend = state.tab === 'playlists' ? 1 : 0;
            renderCrystal(0, app.isPlaying === true);
            silkWave.render(state.elapsed, 0, app.isPlaying === true, state.chime, app.currentVisualizerData);
            syncTimeDisplay();
        };

        let inputAt = 0;
        const markInput = () => { inputAt = global.performance?.now?.() || 0; };

        const stepOrbit = (now) => {
            state.orbitRaf = 0;
            if (state.destroyed || !state.visible || document.hidden) return;
            // 高刷屏（120/144Hz）上装饰层封顶约 60 帧：间隔不足 12ms 就跳过这一帧，60Hz 屏不受影响；
            // 暂停且 1.5 秒没有任何操作时整体降到约 30 帧，一动鼠标、按键或开始播放立刻回满帧
            const idle = app.isPlaying !== true && now - inputAt > 1500 && state.chime < 0.01 && !state.burst;
            water.setLowRate?.(idle);
            if (state.orbitLast && now - state.orbitLast < (idle ? 30 : 12)) {
                state.orbitRaf = global.requestAnimationFrame(stepOrbit);
                return;
            }
            if (!state.orbitLast) state.orbitLast = now;
            const dt = Math.min(0.05, Math.max(0.001, (now - state.orbitLast) / 1000));
            state.orbitLast = now;

            const reduced = reducedMotion();
            const playing = app.isPlaying === true;
            const energy = readAudioEnergy();
            const beatVal = playing ? Math.min(1, 0.20 + energy * 0.80) : 0;

            if (!reduced) {
                // 暂停即「水面结冰」：转速降到近乎静止
                state.elapsed += dt * (playing ? 1 : 0.35);
                const speedScale = playing ? (1.35 + energy * 1.15) : 0.18;
                state.ringOuterDeg = (state.ringOuterDeg + dt * 2.1 * speedScale) % 360;
                state.ringInnerDeg = (state.ringInnerDeg - dt * 1.45 * speedScale + 360) % 360;
                state.ringVernierDeg = (state.ringVernierDeg + dt * 0.72 * speedScale) % 360;

                const isSub = state.tab !== 'mirror';
                const boostLerp = Math.min(1, dt * 7.2);
                state.ringBoostO += ((isSub ? 52 : 0) - state.ringBoostO) * boostLerp;
                state.ringBoostI += ((isSub ? -60 : 0) - state.ringBoostI) * boostLerp;
                state.ringBoostV += ((isSub ? -26 : 0) - state.ringBoostV) * boostLerp;

                const orbitTarget = state.tab === 'playlists' ? 1 : 0;
                state.orbitBlend += (orbitTarget - state.orbitBlend) * Math.min(1, dt * 6.8);
                if (Math.abs(orbitTarget - state.orbitBlend) < 0.002) state.orbitBlend = orbitTarget;
                state.orbitSpin += (state.orbitSpinTarget - state.orbitSpin) * Math.min(1, dt * 6.5);

                if (state.chime > 0.001) state.chime = Math.max(0, state.chime - dt * 0.92);
                const burst0 = state.burst;
                if (state.burst) state.burst = Math.max(0, state.burst - dt * 1.1);
                if (burst0 >= 0.86 && state.burst < 0.86 && !isSub) {
                    // 晶簇先往里一收，再弹出去的那一下：整面镜子跟着炸开，圆心对准晶簇焦点
                    const c = els.crystalCanvas.getBoundingClientRect();
                    const r = root.getBoundingClientRect();
                    if (c.width > 0) water.spawnBurst(c.left - r.left + c.width * 0.506, c.top - r.top + c.height * 0.688, c.width / 500);
                }

                const pLerp = Math.min(1, dt * 6.5);
                state.curPx += (state.targetPx - state.curPx) * pLerp;
                state.curPy += (state.targetPy - state.curPy) * pLerp;
                // 根节点上的变量会让整棵子树重算样式：只在视差真的变了时才写
                const pxs = state.curPx.toFixed(1);
                const pys = state.curPy.toFixed(1);
                if (pxs + pys !== lastParallax) {
                    lastParallax = pxs + pys;
                    root.style.setProperty('--pm-px', `${pxs}px`);
                    root.style.setProperty('--pm-py', `${pys}px`);
                }
            } else {
                state.orbitBlend = state.tab === 'playlists' ? 1 : 0;
            }

            renderCrystal(beatVal, playing);
            if (state.tab === 'mirror') {
                silkWave.render(state.elapsed, energy, playing, state.chime, app.currentVisualizerData);
            }

            if (!reduced) {
                state.orbitRaf = global.requestAnimationFrame(stepOrbit);
            }
        };

        let playbackTimer = 0;
        const syncLoops = () => {
            const run = state.visible && !document.hidden && !state.destroyed;
            if (run && !playbackTimer) {
                // 播放状态不属于装饰动画：减少动效也要继续走进度和换句。
                playbackTimer = global.setInterval(() => {
                    syncTimeDisplay();
                    syncLyricsActive();
                }, 120);
            } else if (!run && playbackTimer) {
                global.clearInterval(playbackTimer);
                playbackTimer = 0;
            }
            water.setActive(run);
            const animate = run && !reducedMotion();
            if (animate && !state.orbitRaf) {
                state.orbitLast = 0;
                state.orbitRaf = global.requestAnimationFrame(stepOrbit);
            } else if (!animate && state.orbitRaf) {
                global.cancelAnimationFrame(state.orbitRaf);
                state.orbitRaf = 0;
            }
            if (run && !animate) renderStaticCanvases();
        };

        let hintText = null;
        const paintHint = (text) => {
            if (text === hintText) return;
            hintText = text;
            const row = hintNodes(text);
            els.hint.setAttribute('aria-label', String(text || '').replace(/\u00a0/g, ' '));
            if (row) els.hint.replaceChildren(row); else els.hint.textContent = text;
        };

        // 词卷里手动滚动：暂停自动跟随，底部浮出「回到正在唱」；停手 4.5 秒后自己漂回去
        const LYR_ADRIFT_MS = 4500;
        let lyrPill = null;
        let lyrAdriftTimer = 0;
        const clearLyrAdrift = () => {
            clearTimeout(lyrAdriftTimer);
            lyrAdriftTimer = 0;
            lyrPill?.classList.remove('is-on');
        };
        const seekLyric = (sec) => {
            state.lyrBrowseLine = null;
            clearLyrAdrift();
            app.seekTo?.(sec);
            if (!app.isPlaying) app.playTrack?.();
            syncLyricsActive(true);
        };
        const lyrReturn = () => {
            clearLyrAdrift();
            const act = els.subBody.querySelector('.pm-lyr-line.is-active');
            if (state.tab === 'lyrics' && act && typeof act.scrollIntoView === 'function') {
                act.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
            }
        };
        const onLyrPillClick = (event) => { event.stopPropagation(); lyrReturn(); };
        const onLyrAdrift = () => {
            if (state.tab !== 'lyrics') return;
            const act = els.subBody.querySelector('.pm-lyr-line.is-active');
            if (!act) return;
            if (!lyrPill) {
                lyrPill = document.createElement('button');
                lyrPill.type = 'button';
                lyrPill.className = 'pm-lyr-return';
                lyrPill.addEventListener('click', onLyrPillClick);
                els.subBody.parentElement?.appendChild(lyrPill);
            }
            const stamp = act.querySelector('.pm-lyr-stamp')?.textContent?.trim() || '';
            lyrPill.textContent = stamp ? `◆ 回到正在唱 · ${stamp}` : '◆ 回到正在唱';
            lyrPill.classList.add('is-on');
            clearTimeout(lyrAdriftTimer);
            lyrAdriftTimer = setTimeout(lyrReturn, LYR_ADRIFT_MS);
        };
        els.subBody.addEventListener('wheel', onLyrAdrift, { passive: true });

        // 曲库 / 歌单里滚远了：正在放的那首一出视野，就在它所在的方向浮出一枚信标，点一下滚回去
        let beacon = null;
        let beaconRaf = 0;
        const beaconRow = () => ((state.tab === 'library' || state.tab === 'playlists') ? els.subBody.querySelector('.pm-track-row.is-playing') : null);
        const onBeaconClick = (event) => {
            event.stopPropagation();
            beaconRow()?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
        };
        const checkBeacon = () => {
            beaconRaf = 0;
            const row = beaconRow();
            let dir = '';
            if (row) {
                const b = els.subBody.getBoundingClientRect();
                const r = row.getBoundingClientRect();
                if (r.bottom < b.top + 6) dir = 'up';
                else if (r.top > b.bottom - 6) dir = 'down';
            }
            if (!dir) { beacon?.classList.remove('is-on'); return; }
            if (!beacon) {
                beacon = document.createElement('button');
                beacon.type = 'button';
                beacon.className = 'pm-now-beacon';
                beacon.addEventListener('click', onBeaconClick);
                els.subBody.parentElement?.appendChild(beacon);
            }
            const tr = currentTrack();
            beacon.dataset.dir = dir;
            beacon.textContent = `${dir === 'up' ? '↑' : '↓'} 正在放 · ${stripExt(tr?.title) || '未命名曲目'}`;
            beacon.title = '滚回正在播放的那首';
            beacon.classList.add('is-on');
        };
        const onBeaconScroll = () => { if (!beaconRaf) beaconRaf = requestAnimationFrame(checkBeacon); };
        els.subBody.addEventListener('scroll', onBeaconScroll, { passive: true });
        els.subBody.addEventListener('touchmove', onLyrAdrift, { passive: true });

        // ───────── 水下 · 接下来：下几首沉在水面之下，越往后沉得越深 ─────────
        let undertowSig = null;
        const syncUndertow = () => {
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            let next = [];
            if (tracks.length && typeof app.getUpNext === 'function') {
                try {
                    const up = app.getUpNext(3) || {};
                    next = [].concat(up.manual || [], up.context || []).slice(0, 3);
                } catch (e) { next = []; }
            }
            const items = [];
            for (let i = 0; i < next.length; i += 1) {
                const idx = tracks.indexOf(next[i]);
                if (idx >= 0) items.push({ idx, t: next[i] });
            }
            const sig = items.map((it) => `${it.idx}:${it.t.path || it.t.title}`).join('|');
            if (sig === undertowSig) return;
            undertowSig = sig;
            if (!items.length) {
                els.undertow.innerHTML = '';
                return;
            }
            els.undertow.innerHTML = '<span class="pm-undertow-kicker">水下 · 接下来</span>'
                + items.map((it, k) => `<button type="button" class="pm-undertow-item" style="--k:${k}" data-pm-up="${it.idx}" title="播放「${escapeHtml(stripExt(it.t.title) || '未命名曲目')}」 · 也可按住向上拖出水面">`
                    + `<span class="pm-undertow-no">${String(it.idx + 1).padStart(2, '0')}</span>`
                    + `<span class="pm-undertow-title">${escapeHtml(stripExt(it.t.title) || '未命名曲目')}</span>`
                    + `<span class="pm-undertow-artist">${escapeHtml(it.t.artist || '')}</span></button>`).join('');
        };
        const onQueueChange = () => { if (state.visible) syncUndertow(); };
        document.addEventListener('music-queue-change', onQueueChange);

        // ───────── 水下 · 回声：这一首相遇过几次、初见与上次；近 30 天每个钟点的水声倒挂成细柱 ─────────
        let tideSig = null;
        let tideHours = null;
        const fmtDay = (t) => { const d = new Date(t); return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`; };
        const agoText = (t) => { const n = Math.floor((Date.now() - t) / 86400000); return n <= 0 ? '今天' : n === 1 ? '昨天' : n < 30 ? `${n} 天前` : fmtDay(t); };
        // 近 21 日水位：左上一排细刻度，每天听了多久就涨多高；今天是红宝石，没来过的日子只留一粒水珠
        let tallySig = null;
        let tideKey = ''; let tidePlays = -1;
        let tallyDryAt = 0;
        const syncTally = () => {
            const stats = app.musicStats;
            const now = new Date();
            const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
            if (tallySig === today || !els.tally) return;
            if (tallySig === `dry:${today}` && Date.now() - tallyDryAt < 5000) return;
            tallySig = today;
            let daily = null;
            try { daily = stats?.summary?.({ days: 21 })?.daily || null; } catch (e) { daily = null; }
            const days = [];
            for (let k = 20; k >= 0; k--) {
                const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - k);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                days.push({ d, sec: Number(daily?.[key]) || 0 });
            }
            const max = Math.max(0, ...days.map((x) => x.sec));
            if (typeof stats?.summary !== 'function') { els.tally.innerHTML = ''; tallySig = null; return; }
            const dry = !daily || max <= 0;
            if (dry) { tallySig = `dry:${today}`; tallyDryAt = Date.now(); }
            let streak = 0;
            for (let k = days.length - 1 - (days[days.length - 1].sec < 60 ? 1 : 0); k >= 0 && days[k].sec >= 60; k--) streak++;
            const total = days.reduce((s, x) => s + x.sec, 0);
            const wk = '日一二三四五六';
            const bars = days.map((x, k) => {
                const last = k === days.length - 1;
                const cls = last ? 'is-today' : x.sec < 60 ? 'is-dry' : x.sec === max ? 'is-peak' : '';
                const label = `${x.d.getMonth() + 1}.${x.d.getDate()} 周${wk[x.d.getDay()]} · ${x.sec < 60 ? '没有来过' : `听了 ${Math.round(x.sec / 60)} 分钟`}`;
                return `<i class="${cls}${x.d.getDay() === 1 ? ' is-mon' : ''}" style="--v:${(x.sec / (max || 1)).toFixed(3)};--k:${k}" title="${label}"></i>`;
            }).join('');
            const hours = total / 3600;
            els.tally.classList.toggle('is-dry', dry);
            els.tally.innerHTML = '<span class="pm-tally-kicker">近 21 日 · 水位</span>'
                + `<span class="pm-tally-bars">${bars}</span>`
                + `<span class="pm-tally-foot">${dry ? '水面还静着 · 听满一分钟就涨潮' : `${streak > 1 ? `连续 <b>${streak}</b> 日` : streak === 1 ? '今日涨潮' : '水面在等你'} · 共 ${hours >= 10 ? Math.round(hours) : hours.toFixed(1)} 小时`}</span>`;
        };
        const syncTide = (track) => {
            syncTally();
            const stats = app.musicStats;
            if (!track || typeof stats?.get !== 'function') {
                if (tideSig !== '') { tideSig = ''; els.tide.innerHTML = ''; }
                return;
            }
            let s = null;
            try { s = stats.get(track); } catch (e) { s = null; }
            const plays = Number(s?.plays) || 0;
            const hour = new Date().getHours();
            const sig = `${track.path || track.title}|${plays}|${s?.last || 0}|${hour}`;
            if (sig === tideSig) return;
            tideSig = sig;
            if (!tideHours) { try { tideHours = stats.summary?.({ days: 30 })?.hours || []; } catch (e) { tideHours = []; } }
            const max = tideHours.length === 24 ? Math.max(...tideHours) : 0;
            const peak = max > 0 ? tideHours.indexOf(max) : -1;
            const head = plays > 0
                ? `<span class="pm-tide-num">已相遇 <b>${plays}</b> 次</span><span class="pm-tide-meta">初见 ${fmtDay(s.first || s.last)} · 上次 ${agoText(s.last)}</span>`
                : '<span class="pm-tide-num">初次相遇</span><span class="pm-tide-meta">这一首还没在水下留下回声</span>';
            const bars = max > 0
                ? '<span class="pm-tide-bars">' + tideHours.map((v, h) => `<i class="${h === hour ? 'is-now' : h === peak ? 'is-peak' : v > 0 ? '' : 'is-zero'}" style="--v:${(v / max).toFixed(3)}" title="${h} 时 · 近 30 天听了 ${Math.round(v / 60)} 分钟"></i>`).join('')
                    + '</span><span class="pm-tide-axis" aria-hidden="true"><b>0</b><b>6</b><b>12</b><b>18</b></span>'
                    + `<span class="pm-tide-foot">近 30 天 · ${peak} 时水声最响</span>`
                : '';
            els.tide.innerHTML = '<span class="pm-tide-kicker">水下 · 回声</span>' + head + bars;
            // 同一首又听完一遍：相遇次数跃起，水下回声荡开一圈
            const key = String(track.path || track.title);
            const bump = key === tideKey && tidePlays >= 0 && plays > tidePlays;
            tideKey = key; tidePlays = plays;
            if (bump) { els.tide.classList.remove('is-bump'); void els.tide.offsetWidth; els.tide.classList.add('is-bump'); }
        };
        const onStatsChange = () => { tideHours = null; tideSig = null; tallySig = null; if (state.visible) { syncTide(currentTrack()); if (state.tab === 'lyrics') subviews.renderEcho(); } };
        document.addEventListener('music-stats-change', onStatsChange);

        // ───────── 水面铭文：标题、歌手、规格、封面签 ─────────
        let lastCoverUrl = null;
        const syncPlaybackUi = () => {
            const track = currentTrack();
            const playing = app.isPlaying === true;
            const total = Array.isArray(app.playlist) ? app.playlist.length : 0;
            const plCount = Array.isArray(app.customPlaylists) ? app.customPlaylists.length : 0;
            root.classList.toggle('is-playing', playing);
            root.classList.toggle('is-empty', !total);
            paintHint(hintFor(state.tab, !total));

            els.navLibSub.textContent = total ? String(total) : '';
            els.navPlSub.textContent = plCount ? String(plCount) : '';
            els.navPlSub.title = plCount ? `${plCount} 张自建歌单` : '';

            if (!total || !track) {
                els.nowKicker.textContent = '空 · EMPTY';
                els.inscription.parentElement?.setAttribute('data-pm-no', '00');
                els.nowSpec.textContent = '';
                els.nowTitle.textContent = '静水待音';
                els.nowSub.textContent = '轻点红宝石，导入本地音乐文件夹';
                els.nowSub.dataset.k = '';
                if (els.nowLike) els.nowLike.hidden = true;
                if (state.tab === 'mirror') els.anchor.title = '轻点红宝石：导入本地曲库';
                els.archiveLine.textContent = '';
                syncUndertow();
                syncTide(null);
                if (lastCoverUrl !== '') {
                    lastCoverUrl = '';
                    els.medallionImg.style.backgroundImage = '';
                    els.medallion.hidden = true;
                }
                syncTimeDisplay();
                syncLyricsActive();
                return;
            }

            const nth = Math.max(1, (Number(app.currentTrackIndex) || 0) + 1);
            const title = stripExt(track.title) || '未命名曲目';
            const subParts = [track.artist || '未知艺术家', track.album || ''].filter(Boolean);
            const specs = global.MusicTrackSpecs?.summary?.(track) || '';
            const badge = trackBadgeText(track);

            els.nowKicker.textContent = `${String(nth).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
            els.inscription.parentElement?.setAttribute('data-pm-no', String(nth).padStart(2, '0'));
            // 规格按段包成不折行的小块：窄窗只会在「·」处换行，码率段在窄窗收起，不再出现孤零零的 kbps
            const specParts = [badge === 'HI-RES' ? 'HI-RES' : '', ...String(specs).split(/\s*·\s*/)].filter(Boolean);
            els.nowSpec.innerHTML = specParts.map((part, i) => `<span class="pm-spec-seg${/kbps/i.test(part) ? ' is-rate' : ''}">${i ? '· ' : ''}${escapeHtml(part)}</span>`).join(' ');
            if (els.nowTitle.textContent !== title) {
                els.nowTitle.textContent = title;
                state.burst = 1;
                els.inscription.classList.remove('is-new');
                void els.inscription.offsetWidth;
                els.inscription.classList.add('is-new');
            }
            els.nowTitle.classList.toggle('is-long', title.length > 12);
            // 艺术家 / 专辑做成可点的刻字：一点就潜进曲库里这一组
            const subKey = subParts.join('|');
            if (els.nowSub.dataset.k !== subKey) {
                els.nowSub.dataset.k = subKey;
                const link = (kind, val, label) => `<button type="button" class="pm-now-link" data-pm-group-kind="${kind}" data-pm-group-val="${escapeHtml(val)}" title="在曲库里看${label}「${escapeHtml(val)}」">${escapeHtml(val)}</button>`;
                els.nowSub.innerHTML = link('artist', track.artist || '未知艺术家', '艺术家')
                    + (track.album ? `<span class="pm-now-dot" aria-hidden="true"> · </span>${link('album', track.album, '专辑')}` : '');
            }
            if (els.nowLike) {
                const liked = !!app.isLiked?.(track);
                els.nowLike.hidden = typeof app.toggleLike !== 'function';
                els.nowLike.classList.toggle('is-on', liked);
                els.nowLike.setAttribute('aria-pressed', String(liked));
                els.nowLike.lastElementChild.textContent = liked ? '已珍藏' : '珍藏';
                els.nowLike.title = liked ? '取消珍藏（L）' : '珍藏这一首（L）';
            }
            if (state.tab === 'mirror') els.anchor.title = playing ? '轻点红宝石：暂停' : '轻点红宝石：播放';
            els.archiveLine.textContent = playing ? '' : '已暂停 · 水面静止';
            syncUndertow();
            syncTide(track);

            const cov = coverOf(track);
            if (cov !== lastCoverUrl) {
                lastCoverUrl = cov;
                els.medallionImg.style.backgroundImage = cov ? `url("${cov.replace(/"/g, '\\"')}")` : '';
                els.medallion.hidden = !cov;
            }
            syncTimeDisplay();
            syncLyricsActive();
        };

        // ───────── 同空间工作区切换（1 水镜 / 2 曲库 / 3 星环 / 4 词卷） ─────────
        const renderActiveWorkspace = () => {
            // 返回键跟着层级说话：分组里退回专辑 / 歌手目录，其余回水镜
            const backBtn = els.subview.querySelector('[data-pm="back"]');
            if (backBtn) {
                const from = state.tab === 'library' && state.filter === 'group' ? state.groupFrom : 'mirror';
                const label = from === 'albums' ? '返回专辑' : from === 'artists' ? '返回歌手' : from && from !== 'mirror' ? '返回曲库' : '返回水镜';
                backBtn.setAttribute('aria-label', label);
                backBtn.title = `${label}（Esc）`;
            }
            if (state.tab === 'library') {
                els.subEn.textContent = 'LIBRARY';
                els.subZh.textContent = state.filter === 'group' && state.groupValue ? state.groupValue : '曲库';
                subviews.renderLibraryTools();
                subviews.renderLibraryBody();
            } else if (state.tab === 'playlists') {
                els.subEn.textContent = 'PLAYLISTS';
                els.subZh.textContent = '星环歌单';
                subviews.renderPlaylistsSub();
            } else if (state.tab === 'lyrics') {
                els.subEn.textContent = 'LYRICS';
                els.subZh.textContent = '词卷';
                subviews.renderLyricsSub();
            }
            paintHint(hintFor(state.tab, root.classList.contains('is-empty')));
        };

        const syncTabBar = () => {
            for (let i = 0; i < els.tabs.length; i += 1) {
                const btn = els.tabs[i];
                const on = btn.dataset.pmTab === state.tab;
                btn.classList.toggle('is-active', on);
                if (btn.dataset.pmTab) btn.setAttribute('aria-selected', String(on));
            }
            root.style.setProperty('--pm-tab-idx', String(Math.max(0, TABS.indexOf(state.tab))));
        };

        const switchTab = (nextTab, event) => {
            const target = TABS.includes(nextTab) ? nextTab : 'mirror';
            const rect = root.getBoundingClientRect();
            const px = event && Number.isFinite(event.clientX) ? (event.clientX - rect.left) : rect.width * 0.5;
            const py = event && Number.isFinite(event.clientY) ? (event.clientY - rect.top) : rect.height * 0.62;
            if (target !== state.tab) water.spawnWash(px, py);

            if (target !== 'library' && state.semanticSearch.busy) state.semanticSearch.reset();
            state.tab = target;
            state.limit = PAGE_STEP;
            const isSub = target !== 'mirror';
            root.classList.toggle('is-subview', isSub);
            if (isSub) root.dataset.subview = target;
            else delete root.dataset.subview;
            els.subview.setAttribute('aria-hidden', String(!isSub));
            if (isSub) els.anchor.title = '回到水镜（Esc）';
            else syncPlaybackUi();
            syncTabBar();
            renderActiveWorkspace();

            if (target === 'library' && event?.focusSearch) {
                els.subTools.querySelector('[data-pm-search]')?.focus({ preventScroll: true });
            }
        };

        const syncVisibility = () => {
            syncLayoutSelectValue();
            const show = shouldShow();
            if (show !== state.visible) {
                state.visible = show;
                if (!show && state.semanticSearch.busy) state.semanticSearch.reset();
                root.hidden = !show;
                document.body.classList.toggle('music-prism-home-on', show);
                if (show) {
                    reserveControls();
                    state.burst = 1;
                    syncTabBar();
                    syncPlaybackUi();
                    renderActiveWorkspace();
                }
                syncLoops();
            } else if (show) {
                syncPlaybackUi();
            }
        };

        // ───────── 视差、晶簇悬停、星环命中、触水涟漪 ─────────
        const onPointerMove = (event) => {
            if (!state.visible || reducedMotion()) return;
            const rect = root.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
            const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
            state.targetPx = nx * 10;
            state.targetPy = ny * 7;

            const aRect = els.anchor.getBoundingClientRect();
            const overAnchor = aRect.width > 0 && aRect.height > 0
                && event.clientX >= aRect.left && event.clientX <= aRect.right
                && event.clientY >= aRect.top && event.clientY <= aRect.bottom;
            state.hoverCrystal = overAnchor && state.tab === 'mirror' ? 1 : 0;

            if (overAnchor && state.tab === 'playlists') {
                const hit = crystalStage.hitTestOrbit?.(
                    (event.clientX - aRect.left) / aRect.width,
                    (event.clientY - aRect.top) / aRect.height
                );
                if (hit?.type === 'slot') {
                    state.orbitHover = hit.slotIndex;
                    const { visible } = subviews.getOrbitPageState();
                    const it = visible[hit.slotIndex];
                    els.anchor.title = it ? `${it.tag} · ${it.name}（${it.indices.length} 首）` : '星环典藏';
                    els.anchor.style.cursor = 'pointer';
                } else if (hit?.type === 'empty') {
                    state.orbitHover = hit.slotIndex;
                    els.anchor.title = '空槽 · 点击新建歌单';
                    els.anchor.style.cursor = 'copy';
                } else if (hit?.type === 'core') {
                    state.orbitHover = -1;
                    els.anchor.title = '红宝石晶核 · 播放 / 暂停';
                    els.anchor.style.cursor = 'pointer';
                } else {
                    state.orbitHover = -1;
                    els.anchor.title = '拖动星环旋转 · 点冰晶或滚轮切换歌单';
                    if (els.anchor.style.cursor !== 'grabbing') els.anchor.style.cursor = 'grab';
                }
            } else {
                state.orbitHover = -1;
                els.anchor.style.cursor = 'pointer';
            }

            if (!event.target.closest?.('.pm-sub-body, .pm-sub-tools, .pm-topbar, .pm-horizon')) {
                water.spawnPointer?.(event.clientX - rect.left, event.clientY - rect.top);
            }
        };
        const onPointerLeave = () => {
            state.targetPx = 0;
            state.targetPy = 0;
            state.hoverCrystal = 0;
            state.orbitHover = -1;
        };
        // 星环以外：在晶簇上滚轮 = 调音量，晶簇外圈亮起一道「声潮」弧，停手 0.9 秒后退潮
        let volRing = null;
        let volTimer = 0;
        const paintVolRing = (v) => {
            if (!volRing) {
                volRing = document.createElement('div');
                volRing.className = 'pm-vol-ring';
                volRing.setAttribute('aria-hidden', 'true');
                volRing.innerHTML = '<svg viewBox="0 0 200 200"><circle class="pm-vol-track" cx="100" cy="100" r="92" pathLength="100"/>'
                    + '<circle class="pm-vol-arc" cx="100" cy="100" r="92" pathLength="100"/></svg>'
                    + '<span class="pm-vol-num"></span>';
                els.anchor.parentElement?.appendChild(volRing);
            }
            volRing.style.setProperty('--pm-vol', v.toFixed(3));
            volRing.querySelector('.pm-vol-num').textContent = v <= 0.001 ? '静 · MUTE' : `声潮 ${Math.round(v * 100)}%`;
            volRing.classList.add('is-on');
            clearTimeout(volTimer);
            volTimer = setTimeout(() => volRing?.classList.remove('is-on'), 900);
        };
        const onVolumeWheel = (event) => {
            const slider = app.volumeSlider;
            if (!slider) return;
            event.preventDefault();
            const cur = parseFloat(slider.value);
            const base = Number.isFinite(cur) ? cur : 1;
            const step = event.shiftKey ? 0.01 : 0.05;
            const v = Math.min(1, Math.max(0, Math.round((base + (event.deltaY > 0 ? -step : step)) * 100) / 100));
            if (v !== base) {
                slider.value = String(v);
                // 走原滑块的 input：发给引擎、同步底栏、存设置都在那里
                slider.dispatchEvent(new Event('input', { bubbles: true }));
            }
            paintVolRing(v);
        };
        const onAnchorWheel = (event) => {
            if (state.tab !== 'playlists') { onVolumeWheel(event); return; }
            event.preventDefault();
            const dir = event.deltaY > 0 ? 1 : -1;
            const { visible, selSlot } = subviews.getOrbitPageState();
            if (visible.length > 1) {
                const nextSlot = (selSlot + dir + visible.length) % visible.length;
                state.selectedPlaylist = visible[nextSlot].id;
                state.orbitSpinTarget += global.MusicPrismCrystal?.spinDeltaToFront?.(nextSlot, state.orbitSpinTarget) || dir * 0.14;
                state.limit = PAGE_STEP;
                subviews.renderPlaylistsSub();
            }
        };
        root.addEventListener('pointermove', onPointerMove, { passive: true });
        root.addEventListener('pointerleave', onPointerLeave);
        const IDLE_EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel'];
        IDLE_EVENTS.forEach((t) => global.addEventListener(t, markInput, { capture: true, passive: true }));
        els.anchor.addEventListener('wheel', onAnchorWheel, { passive: false });

        const unbindActions = global.MusicPrismActions?.bind
            ? global.MusicPrismActions.bind({
                app, root, els, state, water, crystalStage, subviews, PAGE_STEP,
                switchTab, syncPlaybackUi, renderActiveWorkspace, triggerCrystalChime,
                togglePlay, stripExt, currentTrack, currentDuration, setScrub, seekLyric
            })
            : () => {};

        const onLayoutChange = () => {
            if (!layoutSelect) return;
            if (layoutSelect.value === 'prism') {
                if (app.archiveView?.mode === 'classic') app.archiveView.show();
                global.MusicPrismSkin?.setSkin?.('prism');
                syncVisibility();
            } else if (isPrismSkin()) {
                global.MusicPrismSkin?.setSkin?.('default');
                syncVisibility();
            }
        };
        layoutSelect?.addEventListener('change', onLayoutChange);

        const onSkinChange = (event) => {
            if (event?.detail?.isPrism) {
                if (app.archiveView?.mode === 'classic') app.archiveView.show();
                state.tab = 'mirror';
                root.classList.remove('is-subview');
                delete root.dataset.subview;
                els.subview.setAttribute('aria-hidden', 'true');
            }
            syncVisibility();
        };
        global.addEventListener('music-skin-change', onSkinChange);

        const bodyObserver = new MutationObserver(() => {
            syncVisibility();
            if (state.visible && reducedMotion()) renderStaticCanvases();
        });
        bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });

        const titleObservers = [];
        const watchText = (node) => {
            if (!node) return;
            const obs = new MutationObserver(() => {
                if (!state.visible) return;
                syncPlaybackUi();
                if (state.tab === 'library' || state.tab === 'playlists') renderActiveWorkspace();
            });
            obs.observe(node, { childList: true, characterData: true, subtree: true });
            titleObservers.push(obs);
        };
        watchText(app.trackTitle);
        watchText(app.trackArtist);
        watchText(app.durationEl);
        watchText(document.getElementById('all-count'));

        const onVisChange = () => syncLoops();
        const onResize = () => { if (state.visible) water.resize(); };
        document.addEventListener('visibilitychange', onVisChange);
        global.addEventListener('music-motion-change', onVisChange);
        global.addEventListener('resize', onResize);
        // 别处（右键菜单、曲库行的 ♡、底栏）改了喜欢，珍藏印跟着变
        // 曲库 / 星环里的行也带着珍藏印：一帧内合并多次变化，只重画一次
        let likeRaf = 0;
        const onLikeChange = () => {
            if (state.destroyed) return;
            syncPlaybackUi();
            if ((state.tab === 'library' || state.tab === 'playlists') && !likeRaf) {
                likeRaf = requestAnimationFrame(() => { likeRaf = 0; if (!state.destroyed) renderActiveWorkspace(); });
            }
        };
        document.addEventListener('music-like-change', onLikeChange);

        const destroy = () => {
            if (state.destroyed) return;
            state.destroyed = true;
            state.semanticSearch.reset();
            controlsObserver?.disconnect();
            document.body.classList.remove('music-prism-home-on');
            syncLoops();
            water.destroy();
            crystalStage.destroy?.();
            unbindActions();
            root.removeEventListener('pointermove', onPointerMove);
            root.removeEventListener('pointerleave', onPointerLeave);
            IDLE_EVENTS.forEach((t) => global.removeEventListener(t, markInput, { capture: true }));
            els.anchor.removeEventListener('wheel', onAnchorWheel);
            clearTimeout(volTimer);
            volRing?.remove();
            volRing = null;
            els.subBody.removeEventListener('wheel', onLyrAdrift);
            els.subBody.removeEventListener('scroll', onBeaconScroll);
            cancelAnimationFrame(beaconRaf);
            beacon?.removeEventListener('click', onBeaconClick);
            beacon?.remove();
            beacon = null;
            els.subBody.removeEventListener('touchmove', onLyrAdrift);
            clearTimeout(lyrAdriftTimer);
            lyrPill?.removeEventListener('click', onLyrPillClick);
            lyrPill?.remove();
            lyrPill = null;
            global.removeEventListener('music-skin-change', onSkinChange);
            document.removeEventListener('music-queue-change', onQueueChange);
            document.removeEventListener('music-stats-change', onStatsChange);
            layoutSelect?.removeEventListener('change', onLayoutChange);
            document.removeEventListener('visibilitychange', onVisChange);
            global.removeEventListener('music-motion-change', onVisChange);
            document.removeEventListener('music-like-change', onLikeChange);
            cancelAnimationFrame(likeRaf);
            global.removeEventListener('resize', onResize);
            bodyObserver.disconnect();
            for (const obs of titleObservers) obs.disconnect();
            titleObservers.length = 0;
            prismOption?.remove();
            root.remove();
        };
        global.addEventListener('beforeunload', destroy, { once: true });

        syncVisibility();

        const api = Object.freeze({
            switchTab,
            triggerCrystalChime,
            togglePlay,
            openSubView: (name, ev) => switchTab(name, ev),
            closeSubView: (ev) => switchTab('mirror', ev),
            sync: syncVisibility,
            get isWebGL() { return Boolean(water.isWebGL); },
            get visible() { return state.visible; },
            get tab() { return state.tab; },
            get subview() { return state.tab === 'mirror' ? null : state.tab; },
            destroy
        });

        global.MusicPrismMirror.instance = api;
        return api;
    };

    global.MusicPrismMirror = { init, instance: null };
})(window);
