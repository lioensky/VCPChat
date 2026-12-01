// Musicmodules/music-archive/prism-mirror-actions.js
// 「晶簇水镜」交互委托：点击 / 右键 / 检索输入 / 快捷键 / 地平线拖动跳转。
(function (global) {
    'use strict';

    const bind = (ctx) => {
        const {
            app, root, els, state, water, crystalStage, subviews, PAGE_STEP,
            switchTab, syncPlaybackUi, renderActiveWorkspace, triggerCrystalChime,
            togglePlay, stripExt, currentTrack, currentDuration, setScrub
        } = ctx;

        // 点播走播放器的统一入口：把「此刻看到的这一组、按看到的顺序」设成上下文，
        // 下一首 / 上一首 / 随机就在这一组里走，队列标题也跟着叫这张歌单的名字
        const playIn = (indices, idx, source) => {
            const list = Array.isArray(indices) && indices.includes(idx) ? indices.map((i) => app.playlist?.[i]).filter(Boolean) : null;
            if (list && typeof app.playFromContext === 'function') return app.playFromContext(list, idx, { source, origin: 'prism' });
            return app.loadTrack?.(idx, true);
        };
        const sourceOfItem = (item) => {
            if (!item || item.id === '__all__') return null;
            const pl = app.customPlaylists?.find((p) => String(p.id) === String(item.id));
            return pl ? { type: 'playlist', id: pl.id, name: pl.name } : { type: 'prism-group', name: item.name };
        };
        const playInView = (idx) => {
            if (state.tab === 'playlists') {
                const { active } = subviews.getOrbitPageState();
                return playIn(active?.indices, idx, sourceOfItem(active));
            }
            if (state.tab === 'library') {
                const { indices } = subviews.getLibraryEntries();
                const q = String(state.query || '').trim();
                const name = q ? `检索「${q}」` : state.filter === 'group' && state.groupValue ? state.groupValue
                    : state.filter === 'likes' ? '珍藏' : state.filter === 'hires' ? '无损' : '';
                return playIn(indices, idx, name ? { type: state.filter === 'group' && state.groupKind === 'album' && !q ? 'album' : 'prism-group', name } : null);
            }
            return app.loadTrack?.(idx, true);
        };

        const localXY = (event) => {
            const rect = root.getBoundingClientRect();
            // 键盘触发的点击没有指针坐标：水滴落在被点元素的左侧起点上
            if (event.detail === 0 && !event.clientX && !event.clientY && event.target?.getBoundingClientRect) {
                const r = event.target.getBoundingClientRect();
                return [r.left - rect.left + 24, r.top - rect.top + r.height / 2];
            }
            return [event.clientX - rect.left, event.clientY - rect.top];
        };

        // ───────── 地平线即进度：按下、拖动、松手跳转 ─────────
        let scrubbing = false;
        const horizonRatio = (event) => {
            const r = els.horizon.getBoundingClientRect();
            if (!r.width) return 0;
            return Math.max(0, Math.min(1, (event.clientX - r.left) / r.width));
        };
        const onHorizonDown = (event) => {
            if (event.button !== 0 || !currentDuration()) return;
            scrubbing = true;
            els.horizon.setPointerCapture?.(event.pointerId);
            setScrub(horizonRatio(event));
            event.preventDefault();
        };
        // 悬停水线：游标上方浮出「那一刻的时间 + 那一刻唱的那句」，松手前就知道会落在哪
        const lyricAt = (sec) => {
            const list = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            let hit = '';
            for (let i = 0; i < list.length; i += 1) {
                const t = Number(list[i]?.time ?? list[i]?.startTime);
                if (!Number.isFinite(t) || t > sec) break;
                hit = String(list[i]?.text || list[i]?.lrc || list[i]?.original || '').trim();
            }
            return hit.length > 18 ? `${hit.slice(0, 17)}…` : hit;
        };
        const onHorizonMove = (event) => {
            const ratio = horizonRatio(event);
            els.horizon.style.setProperty('--pm-ghost', ratio.toFixed(4));
            const dur = currentDuration();
            if (els.horizonGhost && dur > 0) {
                const sec = ratio * dur;
                const s = Math.max(0, Math.floor(sec));
                els.horizonGhost.dataset.t = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
                els.horizonGhost.dataset.l = lyricAt(sec);
                els.horizonGhost.classList.toggle('is-edge-r', ratio > 0.82);
                els.horizonGhost.classList.toggle('is-edge-l', ratio < 0.12);
            }
            if (scrubbing) setScrub(ratio);
        };
        const onHorizonUp = (event) => {
            if (!scrubbing) return;
            scrubbing = false;
            const ratio = horizonRatio(event);
            const dur = currentDuration();
            setScrub(null);
            if (dur > 0) {
                app.seekTo?.(ratio * dur);
                const [x, y] = localXY(event);
                water.spawnDrop(x, y, 1.1);
            }
        };
        const onHorizonKey = (event) => {
            const dur = currentDuration();
            if (!dur) return;
            const step = event.shiftKey ? 15 : 5;
            const cur = (Number(app.lastKnownCurrentTime) || 0);
            if (event.key === 'ArrowRight') app.seekTo?.(Math.min(dur, cur + step));
            else if (event.key === 'ArrowLeft') app.seekTo?.(Math.max(0, cur - step));
            else return;
            event.preventDefault();
            event.stopPropagation();
        };
        let dialDrag = null;
        const fmtAim = (sec) => {
            const s = Math.max(0, Math.floor(sec));
            return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        };
        // 冰楔落点（曲库/星环每行的冰楔，整条引线 = 整首歌）
        let aimIce = null;
        const iceAim = document.createElement('i');
        iceAim.className = 'pm-ice-aim';
        iceAim.setAttribute('aria-hidden', 'true');
        const iceRatio = (ice, event) => {
            const r = ice.getBoundingClientRect();
            return r.width > 0 ? Math.max(0, Math.min(1, (event.clientX - r.left) / r.width)) : 0;
        };
        const clearIceAim = () => {
            if (!aimIce) return;
            aimIce.classList.remove('is-aiming');
            iceAim.remove();
            aimIce = null;
        };
        const onIceMove = (event) => {
            const ice = event.target.closest?.('.pm-track-ice');
            const row = ice?.closest?.('[data-pm-track]');
            const dur = row ? Number(app.playlist?.[Number(row.dataset.pmTrack)]?.duration) || 0 : 0;
            if (!(dur > 0)) { clearIceAim(); return; }
            if (aimIce !== ice) {
                clearIceAim();
                aimIce = ice;
                ice.classList.add('is-aiming');
                ice.appendChild(iceAim);
            }
            const k = iceRatio(ice, event);
            iceAim.style.setProperty('--aim', k.toFixed(4));
            iceAim.dataset.t = `${Number(app.currentTrackIndex) === Number(row.dataset.pmTrack) ? '跳到' : '从'} ${fmtAim(k * dur)}${Number(app.currentTrackIndex) === Number(row.dataset.pmTrack) ? '' : ' 唱起'}`;
        };
        const dialRatio = (event) => {
            const r = els.dial.getBoundingClientRect();
            const dx = event.clientX - (r.left + r.width / 2);
            const dy = event.clientY - (r.top + r.height / 2);
            const a = Math.atan2(dx, -dy);
            return (a < 0 ? a + Math.PI * 2 : a) / (Math.PI * 2);
        };
        const onDialDown = (event) => {
            if (event.button !== 0 || !currentDuration()) return;
            const ratio = dialRatio(event);
            dialDrag = { last: ratio };
            els.dial.setPointerCapture?.(event.pointerId);
            setScrub(ratio);
            event.preventDefault();
        };
        const onDialMove = (event) => {
            let ratio = dialRatio(event);
            els.dial.style.setProperty('--pm-ghost', ratio.toFixed(4));
            const aimDur = currentDuration();
            if (els.dialAim && aimDur > 0) els.dialAim.textContent = `→ ${fmtAim(ratio * aimDur)}`;
            if (!dialDrag) return;
            if (dialDrag.last > 0.8 && ratio < 0.2) ratio = 1;
            else if (dialDrag.last < 0.2 && ratio > 0.8) ratio = 0;
            dialDrag.last = ratio;
            setScrub(ratio);
        };
        const onDialUp = (event) => {
            if (!dialDrag) return;
            const ratio = dialDrag.last;
            dialDrag = null;
            const dur = currentDuration();
            setScrub(null);
            if (dur > 0) {
                app.seekTo?.(Math.min(dur - 0.25, ratio * dur));
                const [x, y] = localXY(event);
                water.spawnDrop(x, y, 0.8);
            }
        };
        const onDialWheel = (event) => {
            const dur = currentDuration();
            if (!dur) return;
            event.preventDefault();
            const cur = Number(app.lastKnownCurrentTime) || 0;
            const step = (event.deltaY > 0 ? 5 : -5) * (event.shiftKey ? 3 : 1);
            app.seekTo?.(Math.max(0, Math.min(dur - 0.25, cur + step)));
        };

        const Crystal = global.MusicPrismCrystal || {};
        let ringDrag = null;
        let swallowClick = false;
        const anchorNorm = (event) => {
            const r = els.anchor.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? [(event.clientX - r.left) / r.width, (event.clientY - r.top) / r.height] : null;
        };
        const selectFrontSlot = (event) => {
            const { visible } = subviews.getOrbitPageState();
            if (!visible.length || !Crystal.spinDeltaToFront) return;
            let best = 0;
            let bestAbs = Infinity;
            for (let k = 0; k < visible.length; k += 1) {
                const d = Math.abs(Crystal.spinDeltaToFront(k, state.orbitSpinTarget));
                if (d < bestAbs) { bestAbs = d; best = k; }
            }
            state.orbitSpinTarget += Crystal.spinDeltaToFront(best, state.orbitSpinTarget);
            if (state.selectedPlaylist !== visible[best].id) {
                state.selectedPlaylist = visible[best].id;
                state.limit = PAGE_STEP;
                subviews.renderPlaylistsSub();
                const [x, y] = localXY(event);
                water.spawnWash(x, y);
            }
        };
        const onRingDown = (event) => {
            swallowClick = false;
            if (state.tab !== 'playlists' || event.button !== 0 || !Crystal.orbitAngleAt) return;
            const n = anchorNorm(event);
            if (!n) return;
            const hit = crystalStage.hitTestOrbit?.(n[0], n[1]);
            if (hit?.type === 'core') return;
            ringDrag = { last: Crystal.orbitAngleAt(n[0], n[1]), x: event.clientX, y: event.clientY, t: performance.now(), vel: 0, moved: false };
            els.anchor.setPointerCapture?.(event.pointerId);
        };
        const onRingMove = (event) => {
            if (!ringDrag) return;
            const n = anchorNorm(event);
            if (!n) return;
            const a = Crystal.orbitAngleAt(n[0], n[1]);
            const d = Crystal.wrapPi(a - ringDrag.last);
            ringDrag.last = a;
            if (!ringDrag.moved && Math.hypot(event.clientX - ringDrag.x, event.clientY - ringDrag.y) > 6) {
                ringDrag.moved = true;
                els.anchor.style.cursor = 'grabbing';
            }
            if (!ringDrag.moved) return;
            const now = performance.now();
            const dt = Math.max(1, now - ringDrag.t) / 1000;
            ringDrag.t = now;
            ringDrag.vel = ringDrag.vel * 0.6 + (d / dt) * 0.4;
            state.orbitSpinTarget += d;
            state.orbitSpin += d;
        };
        const onRingUp = (event) => {
            if (!ringDrag) return;
            const g = ringDrag;
            ringDrag = null;
            if (!g.moved) return;
            swallowClick = true;
            els.anchor.style.cursor = 'grab';
            // 甩动：按松手瞬间角速度多转一段，再吸附到最近的冰晶
            const idle = performance.now() - g.t > 90;
            state.orbitSpinTarget += idle ? 0 : Math.max(-2.6, Math.min(2.6, g.vel * 0.22));
            selectFrontSlot(event);
        };
        els.anchor.addEventListener('pointerdown', onRingDown);
        els.anchor.addEventListener('pointermove', onRingMove);
        els.anchor.addEventListener('pointerup', onRingUp);
        els.anchor.addEventListener('pointercancel', onRingUp);

        els.horizon.addEventListener('pointerdown', onHorizonDown);
        els.horizon.addEventListener('pointermove', onHorizonMove);
        els.horizon.addEventListener('pointerup', onHorizonUp);
        els.horizon.addEventListener('pointercancel', onHorizonUp);
        els.horizon.addEventListener('keydown', onHorizonKey);
        if (els.dial) {
            els.dial.addEventListener('pointerdown', onDialDown);
            els.dial.addEventListener('pointermove', onDialMove);
            els.dial.addEventListener('pointerup', onDialUp);
            els.dial.addEventListener('pointercancel', onDialUp);
            els.dial.addEventListener('wheel', onDialWheel, { passive: false });
        }

        const onAnchorClick = (event) => {
            if (swallowClick) {
                swallowClick = false;
                return;
            }
            const [x, y] = localXY(event);
            if (state.tab === 'playlists') {
                const aRect = els.anchor.getBoundingClientRect();
                const hit = aRect.width > 0 && aRect.height > 0
                    ? crystalStage.hitTestOrbit?.((event.clientX - aRect.left) / aRect.width, (event.clientY - aRect.top) / aRect.height)
                    : null;
                if (hit?.type === 'slot' && hit.id) {
                    state.selectedPlaylist = hit.id;
                    state.orbitSpinTarget += Crystal.spinDeltaToFront?.(hit.slotIndex, state.orbitSpinTarget) || 0;
                    state.limit = PAGE_STEP;
                    water.spawnWash(x, y);
                    subviews.renderPlaylistsSub();
                } else if (hit?.type === 'empty') {
                    water.spawnWash(x, y);
                    app.createPlaylistBtn?.click?.();
                } else if (hit?.type === 'core') {
                    triggerCrystalChime(x, y);
                    const { active } = subviews.getOrbitPageState();
                    if (app.isPlaying) app.pauseTrack?.();
                    else if (active?.indices?.length) playIn(active.indices, active.indices[0], sourceOfItem(active));
                    else app.playTrack?.();
                }
                return;
            }
            if (state.tab !== 'mirror') {
                switchTab('mirror', event);
                return;
            }
            // 红宝石即播放键
            triggerCrystalChime(x, y);
            togglePlay();
        };

        // 分组里往回退一层：从专辑 / 歌手碎晶进来的回到碎晶目录，从水镜题字进来的回水镜
        const stepBackFromGroup = () => {
            if (state.tab !== 'library' || state.filter !== 'group' || state.groupFrom === 'mirror') return false;
            state.filter = state.groupFrom || 'all';
            state.groupKind = null;
            state.groupValue = '';
            state.limit = PAGE_STEP;
            renderActiveWorkspace();
            return true;
        };

        const onClick = (event) => {
            if (rowSwallow) { rowSwallow = false; return; }
            const t = event.target;
            const tabBtn = t.closest?.('[data-pm-tab]');
            if (tabBtn) {
                switchTab(tabBtn.dataset.pmTab, event);
                return;
            }

            const navBtn = t.closest?.('[data-pm-nav]');
            if (navBtn) {
                const dest = navBtn.dataset.pmNav;
                if (dest === 'stage') {
                    const [x, y] = localXY(event);
                    water.spawnWash(x, y);
                    app.stageHost?.enter?.();
                } else {
                    if (dest === 'library') { state.filter = 'all'; state.groupKind = null; state.groupValue = ''; }
                    switchTab(dest, event);
                }
                return;
            }

            const nowLyr = t.closest?.('[data-pm="now-lyrics"]');
            if (nowLyr) {
                if (nowLyr.classList.contains('is-ghost')) app.addFolderBtn?.click?.();
                else switchTab('lyrics', event);
                return;
            }

            if (t.closest?.('[data-pm="anchor"]')) {
                onAnchorClick(event);
                return;
            }

            if (t.closest?.('[data-pm="back"]')) {
                if (stepBackFromGroup()) return;
                switchTab('mirror', event);
                return;
            }

            if (t.closest?.('[data-pm="medallion"]')) {
                const [x, y] = localXY(event);
                water.spawnWash(x, y);
                app.stageHost?.enter?.();
                return;
            }

            const opBtn = t.closest?.('[data-pm-op]');
            if (opBtn) {
                event.stopPropagation();
                const idx = Number(opBtn.dataset.idx);
                const track = app.playlist?.[idx];
                if (!track) return;
                const op = opBtn.dataset.pmOp;
                if (op === 'next') {
                    app.queuePlayNext?.(track);
                    global.MusicToast?.show?.({ id: 'queue', kind: 'success', message: `下一首播放：${stripExt(track.title)}` });
                } else if (op === 'like') {
                    app.toggleLike?.(track);
                    renderActiveWorkspace();
                    syncPlaybackUi();
                    // 刚珍藏的那一行：印记迸一下（等喜欢事件那次合并重画落定后，找新节点）
                    if (app.isLiked?.(track)) {
                        requestAnimationFrame(() => {
                            els.subBody?.querySelector(`.pm-track-row[data-pm-track="${idx}"] .pm-row-seal`)?.classList.add('is-burst');
                        });
                    }
                } else if (op === 'menu') {
                    openTrackMenu(event, idx, opBtn);
                }
                return;
            }

            // 冰楔即进度：点在哪一刻，就从哪一刻开始唱（正在播的这首直接跳）
            const iceHit = t.closest?.('.pm-track-ice');
            const iceRow = iceHit?.closest?.('[data-pm-track]');
            if (iceRow) {
                const idx = Number(iceRow.dataset.pmTrack);
                const dur = Number(app.playlist?.[idx]?.duration) || 0;
                if (Number.isInteger(idx) && idx >= 0 && dur > 0) {
                    const sec = Math.min(dur - 0.5, iceRatio(iceHit, event) * dur);
                    const [x, y] = localXY(event);
                    water.spawnWash(x, y);
                    if (Number(app.currentTrackIndex) === idx) {
                        app.seekTo?.(sec);
                    } else {
                        Promise.resolve(playInView(idx)).then(() => {
                            if (Number(app.currentTrackIndex) === idx && sec > 1) app.seekTo?.(sec);
                        }).catch(() => {});
                    }
                    clearIceAim();
                    return;
                }
            }

            // 曲目行前的专辑冰片也是入口：点它直接潜进这张专辑，不播放
            const groupCard = t.closest?.('[data-pm-group-kind]');
            const trackRow = groupCard ? null : t.closest?.('[data-pm-track]');
            if (trackRow) {
                const idx = Number(trackRow.dataset.pmTrack);
                if (Number.isInteger(idx) && idx >= 0 && app.playlist?.[idx]) {
                    const [x, y] = localXY(event);
                    water.spawnDrop(x, y, 1.3);
                    playInView(idx);
                }
                return;
            }

            if (t.closest?.('[data-pm-more]')) {
                state.limit += PAGE_STEP;
                renderActiveWorkspace();
                return;
            }

            // 碎晶下面的曲名回声可以直接点播，不必先潜进分组
            const echoHit = t.closest?.('[data-pm-echo-idx]');
            if (echoHit) {
                const idx = Number(echoHit.dataset.pmEchoIdx);
                const card = echoHit.closest('[data-pm-group-kind]');
                if (!Number.isInteger(idx) || idx < 0) return;
                if (!card) { app.loadTrack?.(idx, true); return; }
                // 回声点播也带上这一组做上下文：下一首仍在同一位歌手 / 专辑里流转
                const kind = card.dataset.pmGroupKind, name = card.dataset.pmGroupVal || '';
                const key = (t) => (kind === 'album' ? (t?.album || '未分类专辑') : (t?.artist || '未知艺术家'));
                const ids = (app.playlist || []).map((t, i) => (key(t) === name ? i : -1)).filter((i) => i >= 0);
                playIn(ids, idx, { type: kind === 'album' ? 'album' : 'prism-group', name });
                return;
            }

            if (groupCard) {
                state.groupFrom = state.tab !== 'library' ? 'mirror'
                    : (state.filter === 'group' ? state.groupFrom : state.filter);
                state.filter = 'group';
                state.groupKind = groupCard.dataset.pmGroupKind;
                state.groupValue = groupCard.dataset.pmGroupVal || '';
                state.limit = PAGE_STEP;
                if (state.tab !== 'library') {
                    // 从水镜题字下的艺术家 / 专辑跳过来：清掉检索，直接落在这一组
                    state.semanticSearch.reset();
                    state.query = '';
                    switchTab('library', event);
                } else {
                    renderActiveWorkspace();
                }
                return;
            }

            const filterBtn = t.closest?.('[data-pm-filter]');
            if (filterBtn) {
                state.filter = filterBtn.dataset.pmFilter;
                if (state.filter !== 'group') { state.groupKind = null; state.groupValue = ''; }
                state.limit = PAGE_STEP;
                renderActiveWorkspace();
                return;
            }

            const suggestBtn = t.closest?.('[data-pm-suggest]');
            if (suggestBtn) {
                state.query = suggestBtn.dataset.pmSuggest || '';
                state.limit = PAGE_STEP;
                renderActiveWorkspace();
                const box = els.subTools.querySelector('[data-pm-search]');
                if (box) { box.focus({ preventScroll: true }); box.setSelectionRange(box.value.length, box.value.length); }
                return;
            }

            if (t.closest?.('[data-pm-semantic]')) {
                state.semanticSearch.toggle();
                state.limit = PAGE_STEP;
                renderActiveWorkspace();
                els.subTools.querySelector('[data-pm-search]')?.focus({ preventScroll: true });
                return;
            }

            if (t.closest?.('[data-pm-clear]')) {
                state.semanticSearch.reset();
                state.query = '';
                state.limit = PAGE_STEP;
                renderActiveWorkspace();
                els.subTools.querySelector('[data-pm-search]')?.focus({ preventScroll: true });
                return;
            }

            const orbitPageBtn = t.closest?.('[data-pm-orbit-page]');
            if (orbitPageBtn) {
                state.orbitPage = Number(orbitPageBtn.dataset.pmOrbitPage) || 0;
                state.orbitSpinTarget += 0.35;
                subviews.renderPlaylistsSub();
                return;
            }

            const plPick = t.closest?.('[data-pm-pl-pick]');
            if (plPick) {
                state.selectedPlaylist = plPick.dataset.pmPlPick;
                state.limit = PAGE_STEP;
                const [x, y] = localXY(event);
                water.spawnDrop(x, y, 1.15);
                subviews.renderPlaylistsSub();
                return;
            }

            const grpPlay = t.closest?.('[data-pm-grp-play]');
            if (grpPlay) {
                const { indices } = subviews.getLibraryEntries();
                if (indices.length) {
                    const isShuffle = grpPlay.dataset.pmGrpPlay === 'shuffle';
                    if (isShuffle) app.setPlayMode?.('shuffle');
                    playInView(isShuffle ? indices[Math.floor(Math.random() * indices.length)] : indices[0]);
                }
                return;
            }

            const plPlay = t.closest?.('[data-pm-pl-play], [data-pm-pl-shuffle]');
            if (plPlay) {
                const isShuffle = plPlay.hasAttribute('data-pm-pl-shuffle');
                const id = isShuffle ? plPlay.dataset.pmPlShuffle : plPlay.dataset.pmPlPlay;
                const { items } = subviews.getPlaylistCollection();
                const found = items.find((it) => it.id === id);
                if (found && found.indices.length) {
                    if (isShuffle) app.setPlayMode?.('shuffle');
                    const pick = isShuffle
                        ? found.indices[Math.floor(Math.random() * found.indices.length)]
                        : found.indices[0];
                    playIn(found.indices, pick, sourceOfItem(found));
                }
                return;
            }

            const upItem = t.closest?.('[data-pm-up]');
            if (upItem) {
                if (riseSwallow) { riseSwallow = false; return; }
                const idx = Number(upItem.dataset.pmUp);
                if (!Number.isInteger(idx) || idx < 0) return;
                // 待播暗流里的歌本就在当前上下文里，直接放；其余入口（冷落那首、回声最响、久别重逢）
                // 都属于眼前这一页，放完继续在这页的歌里走，而不是落回之前的上下文
                if (upItem.matches('.pm-undertow-item')) app.loadTrack?.(idx, true);
                else playInView(idx);
                return;
            }

            const lyrLine = t.closest?.('[data-pm-lyr-time]');
            if (lyrLine) {
                const sec = Number(lyrLine.dataset.pmLyrTime);
                if (Number.isFinite(sec) && sec >= 0) {
                    app.seekTo?.(sec);
                    if (!app.isPlaying) app.playTrack?.();
                }
                return;
            }

            const actBtn = t.closest?.('[data-pm-act]');
            if (actBtn) {
                const act = actBtn.dataset.pmAct;
                if (act === 'add-local') app.addFolderBtn?.click?.();
                else if (act === 'add-cloud') app.addWebDavBtn?.click?.();
                else if (act === 'new-playlist') app.createPlaylistBtn?.click?.();
                else if (act === 'enter-stage') app.stageHost?.enter?.();
                else if (act === 'fetch-lyrics') {
                    const idx = Math.max(0, Number(app.currentTrackIndex) || 0);
                    if (typeof app.openLyricsFetchModal === 'function') app.openLyricsFetchModal(idx);
                    else app.openMusicControls?.('lyrics');
                } else if (act === 'echo-rank') {
                    // 从词卷的「曲库第 N 响」跳去曲库：按回声排好，把正在放的那首滚到眼前
                    state.sort = 'echo'; state.filter = 'all'; state.groupKind = null; state.groupValue = '';
                    const host = actBtn.closest('#music-prism-mirror');
                    switchTab('library', event);
                    requestAnimationFrame(() => requestAnimationFrame(() => {
                        host?.querySelector('.pm-track-row.is-playing')?.scrollIntoView({ block: 'center' });
                    }));
                } else if (act === 'cycle-sort') {
                    const order = ['default', 'title', 'artist', 'duration', 'echo'];
                    state.sort = order[(order.indexOf(state.sort) + 1) % order.length];
                    renderActiveWorkspace();
                } else if (act === 'like-current') {
                    const tr = currentTrack();
                    if (tr) app.toggleLike?.(tr);
                    syncPlaybackUi();
                    // 珍藏时印记迸一圈红光；取消时只安静地熄掉
                    const seal = els.nowLike;
                    if (seal && tr && app.isLiked?.(tr)) {
                        seal.classList.remove('is-burst');
                        void seal.offsetWidth;
                        seal.classList.add('is-burst');
                        const r = seal.getBoundingClientRect();
                        const rr = root.getBoundingClientRect();
                        triggerCrystalChime(r.left - rr.left + 8, r.top - rr.top + r.height / 2);
                    }
                }
            }
        };

        // 曲目菜单：共用全局右键菜单，签名是 (x, y)，曲目靠 contextMenuTrackIndex 指定。
        const openTrackMenu = (event, idx, anchorEl) => {
            if (typeof app.showContextMenu !== 'function') return;
            app.contextMenuTrackIndex = idx;
            // 一定要明确给出，不然播放器会去猜经典档案页当前那一列，可能删到别的歌单里
            const pl = state.tab === 'playlists'
                ? app.customPlaylists?.find((p) => String(p.id) === String(state.selectedPlaylist)) : null;
            app.contextMenuScopeHint = pl ? { type: 'playlist', id: pl.id, name: pl.name } : null;
            if (event.type !== 'contextmenu') root.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            const byPointer = event.type === 'contextmenu' && (event.clientX || event.clientY);
            const r = anchorEl?.getBoundingClientRect?.();
            const x = byPointer || !r ? event.clientX : r.left;
            const y = byPointer || !r ? event.clientY : r.bottom + 6;
            app.showContextMenu(x, y);
            if (!byPointer) global.MusicArchiveList?.menuKeyboard?.(app, { restore: anchorEl || null, focus: event.detail === 0 });
        };

        const onContextMenu = (event) => {
            const trackRow = event.target.closest?.('[data-pm-track]');
            if (!trackRow) return;
            const idx = Number(trackRow.dataset.pmTrack);
            if (Number.isInteger(idx) && idx >= 0 && app.playlist?.[idx]) {
                event.preventDefault();
                openTrackMenu(event, idx, trackRow);
            }
        };

        const onInput = (event) => {
            const input = event.target.closest?.('[data-pm-search]');
            if (!input) return;
            state.query = input.value;
            state.semanticSearch.update(state.query);
            els.subTools.querySelector('[data-pm-semantic]')?.setAttribute('aria-busy', String(state.semanticSearch.busy));
            state.limit = PAGE_STEP;
            subviews.renderLibraryBody();
            const hasClear = Boolean(els.subTools.querySelector('[data-pm-clear]'));
            if (Boolean(state.query) !== hasClear) {
                const selStart = input.selectionStart;
                const selEnd = input.selectionEnd;
                subviews.renderLibraryTools();
                const nextIn = els.subTools.querySelector('[data-pm-search]');
                if (nextIn) {
                    nextIn.focus({ preventScroll: true });
                    try { nextIn.setSelectionRange(selStart, selEnd); } catch (_) { /* ignore */ }
                }
            }
        };

        // 快捷键：1-4 切工作区，/ 聚焦检索，Esc 返回水镜，Enter 在水镜上播放 / 暂停
        const KEY_TABS = { 1: 'mirror', 2: 'library', 3: 'playlists', 4: 'lyrics' };
        const onKeyDown = (event) => {
            if (!state.visible || event.defaultPrevented || event.isComposing) return;
            if (app.musicDock?.panelOpen || document.querySelector('.md-cmd:not([hidden]), .music-modal-overlay.visible, .dialog-overlay.visible')) return;
            const inInput = event.target && (event.target.tagName === 'INPUT' || event.target.tagName === 'TEXTAREA');

            if (!inInput && state.tab === 'mirror' && (event.key === 'l' || event.key === 'L')
                && !event.ctrlKey && !event.metaKey && !event.altKey && els.nowLike && !els.nowLike.hidden) {
                event.preventDefault();
                els.nowLike.click();
                return;
            }
            if (event.key === 'Escape') {
                if (inInput && state.query) {
                    state.semanticSearch.reset();
                    state.query = '';
                    renderActiveWorkspace();
                    els.subTools.querySelector('[data-pm-search]')?.focus({ preventScroll: true });
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                }
                if (!inInput && stepBackFromGroup()) {
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                }
                if (state.tab !== 'mirror') {
                    switchTab('mirror');
                    event.preventDefault();
                    event.stopPropagation();
                }
                return;
            }
            if (state.tab === 'library' && state.semanticSearch.enabled && event.key === 'Enter' && event.target.matches?.('[data-pm-search]')) {
                event.preventDefault(); event.stopPropagation();
                state.limit = PAGE_STEP;
                void state.semanticSearch.submit(state.query, () => {
                    els.subTools.querySelector('[data-pm-semantic]')?.setAttribute('aria-busy', String(state.semanticSearch.busy));
                    subviews.renderLibraryBody();
                });
                return;
            }
            if ((state.tab === 'library' || state.tab === 'playlists') && !event.ctrlKey && !event.metaKey && !event.altKey) {
                const row = event.target.closest?.('.pm-track-row');
                const down = event.key === 'ArrowDown' || (!inInput && (event.key === 'j' || event.key === 'J'));
                const up = event.key === 'ArrowUp' || (!inInput && (event.key === 'k' || event.key === 'K'));
                if (row && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault();
                    row.click();
                    return;
                }
                const nearBtns = els.subBody.querySelectorAll('.pm-near-chip, .pm-noresult-widen, .pm-echo-card');
                if (nearBtns.length) {
                    const inSearch = event.target.matches?.('[data-pm-search]');
                    const onNear = event.target.closest?.('.pm-near-chip, .pm-noresult-widen, .pm-echo-card');
                    const list = Array.from(nearBtns);
                    if (inSearch && event.key === 'Enter' && !list[0].matches('.pm-echo-card')) { event.preventDefault(); list[0].click(); return; }
                    if (inSearch && down) { event.preventDefault(); list[0].focus({ preventScroll: true }); return; }
                    if (onNear && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
                        const i = list.indexOf(onNear) + (event.key === 'ArrowRight' ? 1 : -1);
                        event.preventDefault();
                        list[(i + list.length) % list.length].focus({ preventScroll: true });
                        return;
                    }
                    if (onNear && up) { event.preventDefault(); els.subTools.querySelector('[data-pm-search]')?.focus({ preventScroll: true }); return; }
                }
                // 冰片网格（专辑 / 歌手）：方向键按版面就近跳到那个方向的下一枚冰片
                const shards = state.tab === 'library' ? els.subBody.querySelectorAll('.pm-shard') : [];
                const horiz = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
                if (shards.length && (down || up || (horiz && !inInput)) && (!inInput || event.target.matches?.('[data-pm-search]'))) {
                    const from = event.target.closest?.('.pm-shard');
                    let pick = null;
                    if (!from) pick = shards[0];
                    else {
                        const a = from.getBoundingClientRect();
                        const ax = a.left + a.width / 2, ay = a.top + a.height / 2;
                        const dx = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                        const dy = down ? 1 : up ? -1 : 0;
                        let best = Infinity;
                        for (const el of shards) {
                            if (el === from) continue;
                            const b = el.getBoundingClientRect();
                            const vx = b.left + b.width / 2 - ax, vy = b.top + b.height / 2 - ay;
                            const along = vx * dx + vy * dy;
                            const across = Math.abs(dx ? vy : vx);
                            // 只认这个方向 60° 锥内的：错落排布的冰片不会被当成「下面那一枚」
                            if (along <= 4 || along < across * 0.6) continue;
                            const score = along + across * 2.5;
                            if (score < best) { best = score; pick = el; }
                        }
                    }
                    if (pick) {
                        event.preventDefault();
                        pick.focus({ preventScroll: true });
                        pick.scrollIntoView({ block: 'nearest', behavior: document.body.classList.contains('music-reduce-motion') ? 'auto' : 'smooth' });
                        return;
                    }
                }
                if ((down || up) && (row || !inInput || event.target.matches?.('[data-pm-search]'))) {
                    const rows = Array.from(els.subBody.querySelectorAll('.pm-track-row'));
                    if (rows.length) {
                        let i = row ? rows.indexOf(row) : -1;
                        if (i < 0) i = down ? -1 : rows.length;
                        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (down ? 1 : -1)))];
                        event.preventDefault();
                        next.focus({ preventScroll: true });
                        next.scrollIntoView({ block: 'nearest', behavior: document.body.classList.contains('music-reduce-motion') ? 'auto' : 'smooth' });
                        return;
                    }
                }
            }
            if (state.tab === 'lyrics' && !inInput && !event.ctrlKey && !event.metaKey && !event.altKey) {
                const down = event.key === 'ArrowDown' || event.key === 'j' || event.key === 'J';
                const up = event.key === 'ArrowUp' || event.key === 'k' || event.key === 'K';
                if (down || up) {
                    const lines = Array.from(els.subBody.querySelectorAll('.pm-lyr-line'));
                    if (lines.length) {
                        const cur = event.target.closest?.('.pm-lyr-line');
                        let i = cur ? lines.indexOf(cur) : lines.findIndex((el) => el.classList.contains('is-active'));
                        if (i < 0) i = down ? -1 : lines.length;
                        const next = lines[Math.max(0, Math.min(lines.length - 1, i + (down ? 1 : -1)))];
                        event.preventDefault();
                        next.focus({ preventScroll: true });
                        next.scrollIntoView({ block: 'center', behavior: document.body.classList.contains('music-reduce-motion') ? 'auto' : 'smooth' });
                        return;
                    }
                }
            }
            if (inInput || event.ctrlKey || event.metaKey || event.altKey) return;

            // 星环键盘旋转：← → 把相邻那枚冰晶转到正前方并选中，和滚轮同一套落点
            if (state.tab === 'playlists' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
                && !event.target.closest?.('.pm-horizon')) {
                const { visible, selSlot } = subviews.getOrbitPageState();
                if (visible.length > 1) {
                    event.preventDefault();
                    const dir = event.key === 'ArrowRight' ? 1 : -1;
                    const nextSlot = (selSlot + dir + visible.length) % visible.length;
                    state.selectedPlaylist = visible[nextSlot].id;
                    state.orbitSpinTarget += Crystal.spinDeltaToFront?.(nextSlot, state.orbitSpinTarget) || dir * 0.14;
                    state.limit = PAGE_STEP;
                    subviews.renderPlaylistsSub();
                    const a = els.anchor.getBoundingClientRect();
                    const rr = root.getBoundingClientRect();
                    water.spawnWash(a.left - rr.left + a.width / 2, a.top - rr.top + a.height / 2);
                }
                return;
            }

            if (state.tab === 'mirror' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
                const focused = document.activeElement;
                const dur = currentDuration();
                if (dur > 0 && (!focused || focused === document.body || focused === root || !root.contains(focused))) {
                    event.preventDefault();
                    const cur = Number(app.lastKnownCurrentTime) || 0;
                    const step = (event.key === 'ArrowRight' ? 5 : -5) * (event.shiftKey ? 3 : 1);
                    const to = Math.max(0, Math.min(dur - 0.25, cur + step));
                    app.seekTo?.(to);
                    const h = els.horizon?.getBoundingClientRect();
                    const rr = root.getBoundingClientRect();
                    if (h && h.width) water.spawnDrop(h.left - rr.left + h.width * (to / dur), h.top - rr.top + h.height / 2, 0.7);
                    return;
                }
            }
            if (event.key === '/') {
                event.preventDefault();
                event.stopPropagation();
                switchTab('library', { focusSearch: true });
            } else if (KEY_TABS[event.key]) {
                event.preventDefault();
                switchTab(KEY_TABS[event.key]);
            } else if (event.key === 'Enter' && state.tab === 'mirror') {
                const focused = document.activeElement;
                if (!focused || focused === document.body || !root.contains(focused)) {
                    event.preventDefault();
                    togglePlay();
                }
            }
        };

        // ───────── 棱镜分光：悬停 / 聚焦曲目时，冰晶向那一行射出一束分光 ─────────
        const SVG_NS = 'http://www.w3.org/2000/svg';
        const beam = document.createElementNS(SVG_NS, 'svg');
        beam.setAttribute('class', 'pm-beam');
        beam.setAttribute('aria-hidden', 'true');
        beam.innerHTML = global.MusicPrismMarkup.opticMarkup();
        root.appendChild(beam);
        const axis = beam.querySelector('[data-axis]'), fan = beam.querySelector('[data-fan]');
        let opticFrame = 0, heading = NaN, lastTime = 0;
        let litRow = null;
        // 同专辑的曲目跟着一起亮：指着一首，整张专辑在列表里散落的几行同时浮出冰片
        let kinRows = [];
        const setKin = (row) => {
            for (const r of kinRows) r.classList.remove('is-kin');
            kinRows = [];
            const album = row?.dataset?.pmAlbum;
            if (!album) return;
            for (const r of els.subBody.querySelectorAll('.pm-track-row[data-pm-album]')) {
                if (r !== row && r.dataset.pmAlbum === album) { r.classList.add('is-kin'); kinRows.push(r); }
            }
            if (kinRows.length) row.classList.add('is-kin');
            if (kinRows.length) kinRows.push(row);
        };
        const setLit = (row) => {
            if (row === litRow) return;
            setKin(row && (state.tab === 'library' || state.tab === 'playlists') ? row : null);
            litRow?.classList.remove('is-lit');
            litRow = row;
            if (!row || (state.tab !== 'library' && state.tab !== 'playlists')) {
                litRow = null;
                cancelAnimationFrame(opticFrame); opticFrame = 0; heading = NaN;
                beam.classList.remove('is-on');
                return;
            }
            row.classList.add('is-lit');
            if (!opticFrame) opticFrame = requestAnimationFrame(drawOptics);
        };
        const drawOptics = (now) => {
            opticFrame = 0;
            if (!litRow?.isConnected || !['library', 'playlists'].includes(state.tab)) { setLit(null); return; }
            const rr = root.getBoundingClientRect(), a = els.anchor.getBoundingClientRect(), r = litRow.getBoundingClientRect();
            const ty = r.top + r.height * .5 - rr.top, tx = r.left - rr.left;
            const still = document.body.classList.contains('music-reduce-motion') || global.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
            const sx = a.left + a.width * .5 - rr.left, sy = a.top + a.height * (state.tab === 'playlists' ? .5 : .46) - rr.top;
            const dx = tx - sx, goal = Math.atan2(ty - sy, Math.max(1, dx));
            const dt = Math.min(32, Math.max(1, now-lastTime)); lastTime = now;
            if (still || !Number.isFinite(heading)) heading = goal;
            else heading += Math.sign(goal-heading)*Math.min(Math.abs(goal-heading), dt*.005);
            const dy = dx*Math.tan(heading), spread = r.height*.68;
            axis.setAttribute('width', Math.max(0, tx));
            axis.setAttribute('height', rr.height);
            fan.setAttribute('transform', `matrix(${dx} ${dy} 0 ${spread} ${sx} ${sy})`);
            
            beam.classList.toggle('is-on', a.width > 0 && a.height > 0 && r.height > 0 && dx > 0);
            if (Math.abs(heading-goal) > .00001 || els.anchor.parentElement?.getAnimations?.().some(anim => anim.playState === 'running' && anim.effect?.getTiming().iterations !== Infinity)) opticFrame = requestAnimationFrame(drawOptics);
        };
        const onOpticResize = () => { if (litRow && !opticFrame) opticFrame = requestAnimationFrame(drawOptics); };
        global.addEventListener('resize', onOpticResize);
        const onRowOver = (event) => {
            if (ringDrag) return;
            setLit(event.target.closest?.('.pm-track-row') || null);
        };
        const onRowFocus = (event) => {
            const row = event.target.closest?.('.pm-track-row');
            if (row) setLit(row);
            const line = event.target.closest?.('.pm-lyr-line');
            if (line && typeof subviews.previewLyrTotem === 'function') subviews.previewLyrTotem(Number(line.dataset.pmLyrIdx));
        };
        const clearLit = () => setLit(null);
        root.addEventListener('pointerover', onRowOver);
        root.addEventListener('focusin', onRowFocus);
        root.addEventListener('pointerleave', clearLit);
        els.subBody.addEventListener('scroll', clearLit, { passive: true });

        // 冰片曲库：指针在冰片上移动时，冰片朝指针方向倾转
        let tiltShard = null;
        const resetTilt = () => {
            if (!tiltShard) return;
            tiltShard.classList.remove('is-tilting');
            tiltShard.style.removeProperty('--rx');
            tiltShard.style.removeProperty('--ry');
            tiltShard = null;
        };
        const onShardMove = (event) => {
            const shard = event.target.closest?.('.pm-shard');
            if (shard !== tiltShard) resetTilt();
            if (!shard || event.pointerType === 'touch') return;
            const r = shard.getBoundingClientRect();
            const px = (event.clientX - r.left) / Math.max(1, r.width) - 0.5;
            const py = (event.clientY - r.top) / Math.max(1, r.height) - 0.5;
            tiltShard = shard;
            shard.classList.add('is-tilting');
            shard.style.setProperty('--ry', `${(px * 16).toFixed(2)}deg`);
            shard.style.setProperty('--rx', `${(-py * 12).toFixed(2)}deg`);
        };
        root.addEventListener('pointermove', onShardMove);
        root.addEventListener('pointerleave', resetTilt);

        // 词卷：指向某句或卷轴刻度时，右侧竖签预演那一句
        const onLyrAim = (event) => {
            if (typeof subviews.previewLyrTotem !== 'function') return;
            const hit = event.target.closest?.('.pm-lyr-line, .pm-lyr-tick');
            const raw = hit ? (hit.dataset.pmLyrIdx ?? hit.dataset.pmTick) : '';
            subviews.previewLyrTotem(raw === '' || raw == null ? -1 : Number(raw));
        };
        const clearLyrAim = () => { if (typeof subviews.previewLyrTotem === 'function') subviews.previewLyrTotem(-1); };
        root.addEventListener('pointerover', onLyrAim);
        const onLyrBlur = (event) => {
            if (event.target.closest?.('.pm-lyr-line') && !event.relatedTarget?.closest?.('.pm-lyr-line')) clearLyrAim();
        };
        root.addEventListener('focusout', onLyrBlur);

        // 水下的下一首：指向它，它的名字先浮上水面，压在当前题字上（冰色），移开即沉回去
        let ghostIdx = -1;
        const onUndertowAim = (event) => {
            const ins = els.inscription;
            const ghost = els.nowGhost;
            if (!ins || !ghost) return;
            const item = event.target.closest?.('.pm-undertow-item');
            const idx = item ? Number(item.dataset.pmUp) : -1;
            if (idx === ghostIdx) return;
            ghostIdx = idx;
            const t = idx >= 0 && Array.isArray(app.playlist) ? app.playlist[idx] : null;
            if (!t) { ins.classList.remove('is-ghosting'); return; }
            const name = stripExt(t.title) || '未命名曲目';
            ghost.textContent = name;
            ghost.classList.toggle('is-long', name.length > 12);
            ghost.style.setProperty('--gy', `${els.nowTitle ? els.nowTitle.offsetTop : 0}px`);
            ins.classList.add('is-ghosting');
        };
        const clearUndertowAim = () => { ghostIdx = -1; els.inscription?.classList.remove('is-ghosting'); };
        root.addEventListener('pointerover', onUndertowAim);
        root.addEventListener('pointerleave', clearUndertowAim);

        // 水下的下一首可以「捞起来」：按住往上拖，越过水线就松手即播；没拖够就沉回去
        const RISE_PX = 56;
        let rise = null;
        let riseSwallow = false;
        const onRiseDown = (event) => {
            const item = event.target.closest?.('.pm-undertow-item');
            if (!item || event.button !== 0 || state.tab !== 'mirror') return;
            rise = { item, id: event.pointerId, x: event.clientX, y: event.clientY, dy: 0, on: false };
        };
        const onRiseMove = (event) => {
            if (!rise || event.pointerId !== rise.id) return;
            const dy = event.clientY - rise.y;
            if (!rise.on) {
                if (Math.abs(dy) < 6 && Math.abs(event.clientX - rise.x) < 6) return;
                rise.on = true;
                try { rise.item.setPointerCapture?.(event.pointerId); } catch (_) { /* ignore */ }
                rise.item.classList.add('is-rising');
            }
            rise.dy = Math.max(-RISE_PX * 1.6, Math.min(0, dy));
            const k = Math.min(1, -rise.dy / RISE_PX);
            rise.item.style.setProperty('--rise', `${rise.dy.toFixed(1)}px`);
            rise.item.style.setProperty('--rise-k', k.toFixed(3));
            rise.item.classList.toggle('is-armed', k >= 1);
        };
        const onRiseUp = (event) => {
            if (!rise || event.pointerId !== rise.id) return;
            const r = rise;
            rise = null;
            if (!r.on) return;
            riseSwallow = true;
            setTimeout(() => { riseSwallow = false; }, 0);
            r.item.classList.remove('is-rising', 'is-armed');
            r.item.style.removeProperty('--rise');
            r.item.style.removeProperty('--rise-k');
            const idx = Number(r.item.dataset.pmUp);
            if (event.type === 'pointerup' && -r.dy >= RISE_PX && Number.isInteger(idx) && idx >= 0) {
                const [x, y] = localXY(event);
                water.spawnWash(x, y);
                app.loadTrack?.(idx, true);
            }
        };
        root.addEventListener('pointerdown', onRiseDown);
        root.addEventListener('pointermove', onRiseMove);
        root.addEventListener('pointerup', onRiseUp);
        root.addEventListener('pointercancel', onRiseUp);
        root.addEventListener('pointerleave', clearLyrAim);

        // 曲库/星环页：把右侧曲目行拖到左侧——星环冰晶 = 放进那张歌单；晶核或曲库页的晶簇 = 下一首播放
        const DRAG_PX = 8;
        let rowDrag = null;
        let rowSwallow = false;
        const ghost = document.createElement('div');
        ghost.className = 'pm-drag-ghost';
        ghost.setAttribute('aria-hidden', 'true');
        const ghostTitle = document.createElement('b');
        const ghostHint = document.createElement('i');
        ghost.append(ghostTitle, ghostHint);
        const dropTarget = (event) => {
            const aRect = els.anchor.getBoundingClientRect();
            if (!(aRect.width > 0 && aRect.height > 0)
                || event.clientX < aRect.left || event.clientX > aRect.right
                || event.clientY < aRect.top || event.clientY > aRect.bottom) return null;
            if (state.tab === 'library') return { next: true };
            const hit = crystalStage.hitTestOrbit?.((event.clientX - aRect.left) / aRect.width, (event.clientY - aRect.top) / aRect.height);
            if (hit?.type === 'core') return { next: true };
            if (hit?.type === 'empty') return { empty: true };
            if (hit?.type !== 'slot' || !hit.id) return null;
            const pl = (Array.isArray(app.customPlaylists) ? app.customPlaylists : []).find((p) => p && String(p.id) === String(hit.id)) || null;
            const it = subviews.getOrbitPageState().visible[hit.slotIndex];
            return { pl, name: it?.name || pl?.name || '' };
        };
        const endRowDrag = (d) => {
            d.row.classList.remove('is-dragged');
            root.classList.remove('is-row-dragging', 'is-drop-next');
            ghost.remove();
            ghost.className = 'pm-drag-ghost';
        };
        const onRowDragDown = (event) => {
            if ((state.tab !== 'playlists' && state.tab !== 'library') || event.button !== 0) return;
            const row = event.target.closest?.('.pm-track-row[data-pm-track]');
            if (!row || event.target.closest?.('.pm-track-ops, .pm-track-ice, button')) return;
            rowDrag = { row, id: event.pointerId, x0: event.clientX, y0: event.clientY, on: false, idx: Number(row.dataset.pmTrack), tgt: null };
        };
        const onRowDragMove = (event) => {
            const d = rowDrag;
            if (!d || event.pointerId !== d.id) return;
            if (!d.on) {
                if (Math.hypot(event.clientX - d.x0, event.clientY - d.y0) < DRAG_PX) return;
                const track = app.playlist?.[d.idx];
                if (!track) { rowDrag = null; return; }
                d.on = true;
                try { d.row.setPointerCapture(event.pointerId); } catch (err) { /* 指针已离开 */ }
                d.row.classList.add('is-dragged');
                root.classList.add('is-row-dragging');
                ghostTitle.textContent = stripExt(track.title) || '未命名曲目';
                root.appendChild(ghost);
            }
            const [x, y] = localXY(event);
            ghost.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translateZ(0)`;
            const tgt = dropTarget(event);
            d.tgt = tgt;
            const ok = Boolean(tgt?.pl || tgt?.next);
            ghost.classList.toggle('is-ok', ok);
            ghost.classList.toggle('is-no', Boolean(tgt) && !ok);
            root.classList.toggle('is-drop-next', Boolean(tgt?.next));
            ghostHint.textContent = tgt?.next ? '投进晶核 · 下一首播放'
                : ok ? `放入「${tgt.name}」`
                : tgt?.empty ? '空槽 · 先新建一张歌单'
                    : tgt ? `「${tgt.name}」由曲库自动生成`
                        : state.tab === 'library' ? '拖到左侧晶簇 · 下一首播放'
                            : '拖到冰晶放入歌单 · 拖到晶核下一首播放';
        };
        const onRowDragUp = (event) => {
            const d = rowDrag;
            if (!d || event.pointerId !== d.id) return;
            rowDrag = null;
            if (!d.on) return;
            try { d.row.releasePointerCapture(event.pointerId); } catch (err) { /* 已释放 */ }
            const fly = ghost.cloneNode(true);
            endRowDrag(d);
            rowSwallow = true;
            setTimeout(() => { rowSwallow = false; }, 0);
            const tgt = event.type === 'pointerup' ? d.tgt : null;
            const pl = tgt?.pl || null;
            const track = app.playlist?.[d.idx];
            if (!track?.path) return;
            const absorb = () => {
                fly.className = 'pm-drag-ghost is-ok is-absorb';
                root.appendChild(fly);
                setTimeout(() => fly.remove(), 620);
                const [x, y] = localXY(event);
                water.spawnWash(x, y);
            };
            if (tgt?.next) {
                app.queuePlayNext?.(track);
                absorb();
                global.MusicToast?.show?.({ id: 'queue', kind: 'success', message: `下一首播放：${stripExt(track.title) || '未命名曲目'}` });
                return;
            }
            if (!pl) return;
            if (!Array.isArray(pl.tracks)) pl.tracks = [];
            const name = stripExt(track.title) || '未命名曲目';
            if (pl.tracks.includes(track.path)) {
                global.MusicToast?.show?.({ message: `「${name}」已经在歌单「${pl.name}」里了` });
                return;
            }
            const commit = () => {
                app.saveCustomPlaylists?.();
                app.refreshPreload?.();
                if (app.currentSidebarView === 'playlists') app.renderSidebarContent?.('playlists');
                renderActiveWorkspace();
            };
            pl.tracks.push(track.path);
            commit();
            // 放手瞬间：冰签被晶簇吸入（缩小、旋入、化为红光）
            absorb();
            global.MusicToast?.show?.({
                kind: 'success',
                message: `已放入歌单「${pl.name}」：${name}`,
                action: { label: '撤销', run: () => { pl.tracks = pl.tracks.filter((p) => p !== track.path); commit(); } }
            });
        };
        root.addEventListener('pointerdown', onRowDragDown);
        root.addEventListener('pointermove', onRowDragMove);
        root.addEventListener('pointerup', onRowDragUp);
        root.addEventListener('pointercancel', onRowDragUp);

        root.addEventListener('pointermove', onIceMove);
        root.addEventListener('pointerleave', clearIceAim);
        els.subBody.addEventListener('scroll', clearIceAim, { passive: true });
        root.addEventListener('click', onClick);
        root.addEventListener('contextmenu', onContextMenu);
        root.addEventListener('input', onInput);
        document.addEventListener('keydown', onKeyDown, true);

        return () => {
            root.removeEventListener('click', onClick);
            root.removeEventListener('pointermove', onIceMove);
            root.removeEventListener('pointerdown', onRowDragDown);
            root.removeEventListener('pointermove', onRowDragMove);
            root.removeEventListener('pointerup', onRowDragUp);
            root.removeEventListener('pointercancel', onRowDragUp);
            ghost.remove();
            root.querySelectorAll('.pm-drag-ghost.is-absorb').forEach((n) => n.remove());
            root.removeEventListener('pointerleave', clearIceAim);
            els.subBody.removeEventListener('scroll', clearIceAim);
            clearIceAim();
            root.removeEventListener('pointerover', onRowOver);
            root.removeEventListener('focusin', onRowFocus);
            root.removeEventListener('focusout', onLyrBlur);
            root.removeEventListener('pointerleave', clearLit);
            els.subBody.removeEventListener('scroll', clearLit);
            global.removeEventListener('resize', onOpticResize);
            cancelAnimationFrame(opticFrame);
            beam.remove();
            root.removeEventListener('pointermove', onShardMove);
            root.removeEventListener('pointerleave', resetTilt);
            root.removeEventListener('pointerover', onLyrAim);
            root.removeEventListener('pointerover', onUndertowAim);
            root.removeEventListener('pointerdown', onRiseDown);
            root.removeEventListener('pointermove', onRiseMove);
            root.removeEventListener('pointerup', onRiseUp);
            root.removeEventListener('pointercancel', onRiseUp);
            root.removeEventListener('pointerleave', clearUndertowAim);
            root.removeEventListener('pointerleave', clearLyrAim);
            root.removeEventListener('contextmenu', onContextMenu);
            root.removeEventListener('input', onInput);
            document.removeEventListener('keydown', onKeyDown, true);
            els.anchor.removeEventListener('pointerdown', onRingDown);
            els.anchor.removeEventListener('pointermove', onRingMove);
            els.anchor.removeEventListener('pointerup', onRingUp);
            els.anchor.removeEventListener('pointercancel', onRingUp);
            els.horizon.removeEventListener('pointerdown', onHorizonDown);
            els.horizon.removeEventListener('pointermove', onHorizonMove);
            els.horizon.removeEventListener('pointerup', onHorizonUp);
            els.horizon.removeEventListener('pointercancel', onHorizonUp);
            els.horizon.removeEventListener('keydown', onHorizonKey);
            if (els.dial) {
                els.dial.removeEventListener('pointerdown', onDialDown);
                els.dial.removeEventListener('pointermove', onDialMove);
                els.dial.removeEventListener('pointerup', onDialUp);
                els.dial.removeEventListener('pointercancel', onDialUp);
                els.dial.removeEventListener('wheel', onDialWheel);
            }
        };
    };

    global.MusicPrismActions = Object.freeze({ bind });
})(window);
