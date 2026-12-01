// Musicmodules/music-archive/prism-mirror-subviews.js
(function (global) {
    'use strict';

    const SORT_LABELS = { default: '默认序', title: '按曲名', artist: '按歌手', duration: '按时长', echo: '按回声' };

    const isLosslessOrHiRes = (track) => {
        if (!track) return false;
        if (track.lossless === true) return true;
        const sr = Number(track.sampleRate) || 0;
        const bits = Number(track.bitsPerSample) || 0;
        if (sr >= 88200 || bits >= 24) return true;
        const fmt = String(track.codec || global.MusicTrackSpecs?.format?.(track) || '').toUpperCase();
        return /^(FLAC|ALAC|WAV|AIFF|APE|DSD|DSF|DFF|WV)$/.test(fmt);
    };

    const formatMinutesTotal = (tracks, indices) => {
        let totalSec = 0;
        for (let i = 0; i < indices.length; i += 1) {
            totalSec += Number(tracks[indices[i]]?.duration) || 0;
        }
        if (totalSec <= 0) return '';
        const mins = Math.max(1, Math.round(totalSec / 60));
        if (mins >= 60) {
            const h = Math.floor(mins / 60);
            const m = mins % 60;
            return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
        }
        return `${mins} 分钟`;
    };

    const formatTimestamp = (sec) => {
        const n = Number(sec);
        if (!Number.isFinite(n) || n < 0) return '';
        const s = Math.floor(n);
        const m = Math.floor(s / 60);
        const r = s % 60;
        return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    };

    const create = (app, state, els, helpers) => {
        const {
            escapeHtml,
            formatDuration,
            coverOf,
            stripExt,
            currentTrack,
            isTrackLiked,
            trackBadgeText,
            lyricTextOf,
            lyricTransOf
        } = helpers;

        const resolveTrackByPath = () => {
            const map = new Map();
            const list = app.playlist || [];
            for (let i = 0; i < list.length; i += 1) {
                const t = list[i];
                if (t?.path) map.set(t.path, i);
            }
            return map;
        };

        // ───────── 02 LIBRARY 曲库目录 ─────────
        const getLibraryEntries = () => {
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            if (state.semanticSearch.enabled && state.query.trim()) {
                return { tracks, indices: state.semanticSearch.indices(tracks) };
            }
            let indices = [];
            if (state.filter === 'likes') {
                for (let i = 0; i < tracks.length; i += 1) if (isTrackLiked(tracks[i])) indices.push(i);
            } else if (state.filter === 'hires') {
                for (let i = 0; i < tracks.length; i += 1) if (isLosslessOrHiRes(tracks[i])) indices.push(i);
            } else if (state.filter === 'group' && state.groupKind) {
                for (let i = 0; i < tracks.length; i += 1) {
                    const val = state.groupKind === 'album' ? (tracks[i]?.album || '未分类专辑') : (tracks[i]?.artist || '未知艺术家');
                    if (val === state.groupValue) indices.push(i);
                }
            } else {
                for (let i = 0; i < tracks.length; i += 1) indices.push(i);
            }

            const qText = state.query.trim().toLowerCase();
            if (qText) {
                const sharedIdx = app.archiveView?.getSearchIndex?.();
                if (sharedIdx && typeof sharedIdx.query === 'function' && state.filter === 'all') {
                    indices = sharedIdx.query(qText, { limit: 600 });
                } else {
                    const words = qText.split(/\s+/).filter(Boolean);
                    indices = indices.filter((idx) => {
                        const t = tracks[idx];
                        if (!t) return false;
                        const hay = `${stripExt(t.title)} ${t.artist || ''} ${t.album || ''}`.toLowerCase();
                        for (let w = 0; w < words.length; w += 1) if (!hay.includes(words[w])) return false;
                        return true;
                    });
                }
            }

            if (state.sort !== 'default' && indices.length > 1) {
                // 按回声：听得最多的浮在最上面，同次数时最近听过的在前；从没听过的保持原序沉底
                const echo = new Map();
                if (state.sort === 'echo' && typeof app.musicStats?.get === 'function') {
                    for (let i = 0; i < indices.length; i += 1) {
                        let s = null;
                        try { s = app.musicStats.get(tracks[indices[i]]); } catch (e) { s = null; }
                        echo.set(indices[i], [Number(s?.plays) || 0, Number(s?.last) || 0]);
                    }
                }
                indices = indices.slice().sort((a, b) => {
                    const ta = tracks[a];
                    const tb = tracks[b];
                    if (state.sort === 'echo') {
                        const ea = echo.get(a) || [0, 0];
                        const eb = echo.get(b) || [0, 0];
                        return (eb[0] - ea[0]) || (eb[1] - ea[1]) || (a - b);
                    }
                    if (state.sort === 'duration') return (Number(tb?.duration) || 0) - (Number(ta?.duration) || 0);
                    const fa = state.sort === 'artist' ? (ta?.artist || '') : stripExt(ta?.title);
                    const fb = state.sort === 'artist' ? (tb?.artist || '') : stripExt(tb?.title);
                    return fa.localeCompare(fb, 'zh-CN');
                });
            }
            return { tracks, indices };
        };

        // 无结果：按字符二元组找近似曲目
        const bigrams = (str) => {
            const s = String(str || '').toLowerCase().replace(/\s+/g, '');
            const out = new Set();
            if (s.length === 1) out.add(s);
            for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
            return out;
        };
        // 回响卡：曲库里回响最多的三首；keep=true 时点一下收进珍藏，否则直接听
        const echoCardsHtml = (keep) => {
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            const sg = typeof app.musicStats?.get === 'function' ? app.musicStats.get.bind(app.musicStats) : null;
            const echo = tracks.slice(0, 2000).map((t, i) => { let p = 0; try { p = Number(sg?.(t)?.plays) || 0; } catch (e) { p = 0; } return { t, i, p }; })
                .sort((a, b) => b.p - a.p).slice(0, 3);
            if (!echo.length) return '';
            const name = (e) => escapeHtml(stripExt(e.t?.title) || '未命名曲目');
            return `<span class="pm-noresult-echo"><small>${keep ? '先收下这几首 · 水镜里回响最多的' : `不如听听 · ${echo[0].p ? '水镜里回响最多的' : '水镜里浮起的'} · ↓ ←→ 挑一首`}</small>`
                + echo.map((e, k) => `<button type="button" class="pm-echo-card${keep ? ' is-keep' : ''}" style="--k:${k}" ${keep ? `data-pm-op="like" data-idx="${e.i}" title="珍藏「${name(e)}」"` : `data-pm-up="${e.i}" title="播放「${name(e)}」"`}><b>${name(e)}</b><em>${escapeHtml(e.t?.artist || '未知歌手')}</em>${keep ? '<i>◇ 收进珍藏</i>' : e.p ? `<i>回响 ${e.p}</i>` : ''}</button>`).join('')
                + '</span>';
        };
        const noResultHintsHtml = () => {
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            const q = state.query.trim().toLowerCase();
            if (!q || !tracks.length) return `<span class="pm-noresult-tip">试试歌手名、专辑名或拼音首字母</span>`;
            if (state.tab === 'library' && state.filter !== 'all') {
                const words = q.split(/\s+/).filter(Boolean);
                let wider = 0;
                for (let i = 0; i < tracks.length; i += 1) {
                    const t = tracks[i];
                    const hay = `${stripExt(t?.title)} ${t?.artist || ''} ${t?.album || ''}`.toLowerCase();
                    if (words.every((w) => hay.includes(w))) wider += 1;
                }
                if (wider) return `<button type="button" class="pm-noresult-widen" data-pm-filter="all">在全部曲目里映出 <b>${wider}</b> 首 →</button>`;
            }
            const qWords = q.split(/\s+/).filter(Boolean);
            // 几个词合起来没有交集时，拆开告诉每个词各自能映出几首，点一下就只留那个词
            if (qWords.length > 1) {
                const sharedIdx = state.tab === 'library' ? app.archiveView?.getSearchIndex?.() : null;
                const counts = qWords.map((w) => {
                    if (sharedIdx && typeof sharedIdx.query === 'function') {
                        try { return { w, n: sharedIdx.query(w, { limit: 600 }).length }; } catch (e) { /* 退回字面匹配 */ }
                    }
                    let n = 0;
                    for (let i = 0; i < tracks.length; i += 1) {
                        const t = tracks[i];
                        if (`${stripExt(t?.title)} ${t?.artist || ''} ${t?.album || ''}`.toLowerCase().includes(w)) n += 1;
                    }
                    return { w, n };
                }).filter((c) => c.n > 0).sort((a, b) => b.n - a.n);
                if (counts.length) {
                    return '<span class="pm-noresult-tip">这几个词没有交集 · 拆开各自映出</span>'
                        + `<span class="pm-noresult-near">${counts.slice(0, 4).map((c) => `<button type="button" class="pm-near-chip" data-pm-suggest="${escapeHtml(c.w)}"><i>${c.n} 首</i>${escapeHtml(c.w)}</button>`).join('')}</span>`;
                }
            }
            const qSets = [bigrams(q)].concat(qWords.length > 1 ? qWords.map(bigrams) : []);
            const seen = new Set();
            const scored = [];
            const consider = (text, kind) => {
                const key = String(text || '').trim();
                if (!key || seen.has(key)) return;
                seen.add(key);
                const cb = bigrams(key);
                let score = 0;
                qSets.forEach((qb) => {
                    let hit = 0;
                    qb.forEach((g) => { if (cb.has(g)) hit += 1; });
                    score = Math.max(score, (2 * hit) / (qb.size + cb.size || 1));
                });
                if (score >= 0.28) scored.push({ key, kind, score });
            };
            for (let i = 0; i < tracks.length && seen.size < 4000; i += 1) {
                consider(stripExt(tracks[i]?.title), '曲');
                consider(tracks[i]?.artist, '歌手');
            }
            scored.sort((a, b) => b.score - a.score);
            const top = scored.slice(0, 3);
            if (!top.length) {
                // 连近似都没有：不留一片空白，浮起最常回响的三首，点一下直接听
                return '<span class="pm-noresult-tip">试试歌手名、专辑名或拼音首字母</span>' + echoCardsHtml(false);
            }
            return `<span class="pm-noresult-tip">或许是 · 按 ↓ 选择，Enter 采纳第一枚</span><span class="pm-noresult-near">${top.map((s) => `<button type="button" class="pm-near-chip" data-pm-suggest="${escapeHtml(s.key)}"><i>${s.kind}</i>${escapeHtml(s.key)}</button>`).join('')}</span>`;
        };

        // 清爽两行版式曲目行（对标「阵列」左栏质感：零空方框、零边框贴纸、克制层次）
        // 检索命中描红：原文直接命中、拼音首字母、全拼连写三种都在曲名 / 歌手 / 专辑里把对应的字圈出来
        const hitPyCache = new Map();
        const hitPinyin = (c) => {
            let p = hitPyCache.get(c);
            if (p !== undefined) return p;
            p = '';
            const lib = global.pinyinPro;
            try {
                if (typeof lib?.polyphonic === 'function') p = lib.polyphonic(c, { toneType: 'none', type: 'array' })?.[0]?.[0] || '';
                else if (typeof lib?.pinyin === 'function') p = lib.pinyin(c, { toneType: 'none' }) || '';
            } catch (e) { p = ''; }
            p = String(p).toLowerCase().replace(/[^a-z]/g, '');
            if (hitPyCache.size > 4000) hitPyCache.clear();
            hitPyCache.set(c, p);
            return p;
        };
        const HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
        const highlightHtml = (text, words) => {
            const raw = String(text || '');
            if (!raw || !words.length) return escapeHtml(raw);
            const chars = Array.from(raw);
            const lower = chars.map((c) => c.toLowerCase());
            const hasHan = HAN_RE.test(raw);
            const py = hasHan ? chars.map((c) => (HAN_RE.test(c) ? hitPinyin(c) : c.toLowerCase())) : null;
            const marked = new Array(chars.length).fill(false);
            const mark = (a, b) => { for (let k = a; k < b; k += 1) marked[k] = true; };
            for (const w of words) {
                const wl = Array.from(w);
                let found = false;
                for (let i = 0; i + wl.length <= lower.length; i += 1) {
                    let ok = true;
                    for (let k = 0; k < wl.length; k += 1) if (lower[i + k] !== wl[k]) { ok = false; break; }
                    if (ok) { mark(i, i + wl.length); found = true; }
                }
                if (found || !py || !/^[a-z]+$/.test(w)) continue;
                for (let i = 0; i < chars.length; i += 1) {
                    if (!py[i] || !HAN_RE.test(chars[i])) continue;
                    // 首字母：一个字母对一个字
                    let j = i;
                    let k = 0;
                    while (k < w.length && j < chars.length && py[j] && py[j][0] === w[k]) { j += 1; k += 1; }
                    if (k === w.length) { mark(i, j); found = true; break; }
                    // 全拼连写，最后一个字可以只打一半
                    let rem = w;
                    j = i;
                    while (rem && j < chars.length && py[j]) {
                        if (rem.startsWith(py[j])) { rem = rem.slice(py[j].length); j += 1; }
                        else if (py[j].startsWith(rem)) { rem = ''; j += 1; }
                        else break;
                    }
                    if (!rem && j > i) { mark(i, j); found = true; break; }
                }
            }
            let html = '';
            let open = false;
            for (let i = 0; i < chars.length; i += 1) {
                if (marked[i] && !open) { html += '<mark class="pm-hit">'; open = true; }
                if (!marked[i] && open) { html += '</mark>'; open = false; }
                html += escapeHtml(chars[i]);
            }
            return open ? html + '</mark>' : html;
        };

        // 专辑 / 歌手的冰色：同一个名字在目录碎晶和曲目行的小冰片上永远是同一种颜色
        const HUES = [208, 222, 192, 346, 262, 200];
        const hueOf = (name) => {
            let h = 0;
            for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) >>> 0;
            return HUES[h % HUES.length];
        };

        const renderTrackRowsHtml = (tracks, indices, limit, { semantic = false } = {}) => {
            if (!indices.length) {
                if (state.query) {
                    return `<div class="pm-empty-note pm-noresult"><span class="pm-noresult-mark" aria-hidden="true">無</span>`
                        + `<span class="pm-noresult-text">水镜中未映出「<b>${escapeHtml(state.query)}</b>」</span>`
                        + noResultHintsHtml()
                        + `<button type="button" class="pm-link-btn" data-pm-clear>清空检索</button></div>`;
                }
                if (state.tab === 'playlists' && !(Array.isArray(app.playlist) && app.playlist.length)) return libraryVoidHtml('');
                if (state.tab === 'playlists') {
                    return `
<div class="pm-pl-void">
  <svg class="pm-pl-void-shard" viewBox="0 0 80 120" aria-hidden="true"><path d="M40 4 L66 38 L56 112 L24 112 L14 38 Z"/><path d="M40 4 L40 112 M14 38 L66 38" class="is-inner"/></svg>
  <p class="pm-pl-void-title">这枚冰晶还空着</p>
  <p class="pm-pl-void-hint">${state.selectedPlaylist === '__likes__' ? '点曲目行尾的 ◇，或在水镜页按 L' : '在曲库里右键曲目，选「添加到歌单」'}，它就会慢慢亮起来</p>
  <button type="button" class="pm-act-primary" data-pm-tab="library">◆ 去曲库挑歌</button>${state.selectedPlaylist === '__likes__' ? echoCardsHtml(true) : ''}
</div>`;
                }
                return state.tab === 'library' ? libraryVoidHtml('') : '<div class="pm-empty-note">当前列表中还没有歌曲</div>';
            }
            const shown = Math.min(indices.length, limit);
            const hitWords = !semantic && state.tab === 'library' ? state.query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
            const curIdx = Number(app.currentTrackIndex);
            let maxDur = 0;
            for (let i = 0; i < indices.length; i += 1) maxDur = Math.max(maxDur, Number(tracks[indices[i]]?.duration) || 0);
            let html = '';
            const sortCls = state.sort === 'echo' || state.sort === 'duration' ? ` is-by-${state.sort}` : '';
            // 回声：每首歌在水下留下的痕迹（相遇次数、上次何时），只读统计
            const statsApi = typeof app.musicStats?.get === 'function' ? app.musicStats : null;
            const nowMs = Date.now();
            const echoHtml = (t) => {
                let s = null;
                if (statsApi) { try { s = statsApi.get(t); } catch (e) { s = null; } }
                const plays = Number(s?.plays) || 0;
                if (plays <= 0) return '<span class="pm-track-echo is-none" aria-hidden="true"></span>';
                const days = Math.floor((nowMs - (Number(s.last) || nowMs)) / 86400000);
                const ago = days <= 0 ? '今天' : days === 1 ? '昨天' : days < 30 ? `${days} 天前` : `${Math.floor(days / 30)} 月前`;
                const rings = Math.min(4, 1 + Math.floor(Math.log2(plays)));
                return `<span class="pm-track-echo${days <= 1 ? ' is-fresh' : days >= 30 ? ' is-faded' : ''}" style="--r:${rings}" title="相遇 ${plays} 次 · 上次 ${ago}">`
                    + `<i aria-hidden="true"></i><b>${plays}</b><small>${ago}</small></span>`;
            };
            for (let i = 0; i < shown; i += 1) {
                const idx = indices[i];
                const t = tracks[idx];
                if (!t) continue;
                const isCur = idx === curIdx;
                const liked = isTrackLiked(t);
                const title = hitWords.length ? highlightHtml(stripExt(t.title) || '未命名曲目', hitWords) : escapeHtml(stripExt(t.title) || '未命名曲目');
                const metaParts = [t.artist || '', t.album || ''].filter(Boolean);
                const meta = !metaParts.length ? '—'
                    : hitWords.length ? metaParts.map((m) => highlightHtml(m, hitWords)).join(' · ') : escapeHtml(metaParts.join(' · '));
                const dur = formatDuration(t.duration);
                const idxHtml = isCur
                    ? '<span class="pm-row-eq" aria-hidden="true"><i></i><i></i><i></i></span>'
                    : String(i + 1).padStart(2, '0');
                const badge = trackBadgeText(t);
                const cov = coverOf(t);
                // 没封面就嵌一枚专辑色的小冰片，刻专辑首字：同专辑的曲目一眼连成一串
                const albumName = String(t.album || '').trim();
                const covHtml = cov ? `<span class="pm-row-cov" style="background-image:url(&quot;${escapeHtml(cov)}&quot;)"></span>`
                    : albumName ? `<span class="pm-row-cov pm-row-chip" style="--h:${hueOf(albumName)}" data-pm-group-kind="album" data-pm-group-val="${escapeHtml(albumName)}" title="进入专辑「${escapeHtml(albumName)}」" aria-hidden="true">${escapeHtml(Array.from(albumName)[0])}</span>` : '';
                html += `<div class="pm-track-row${sortCls}${isCur ? ' is-playing' : ''}${liked ? ' is-liked' : ''}" data-pm-track="${idx}"${albumName ? ` data-pm-album="${escapeHtml(albumName)}" style="--h:${hueOf(albumName)}"` : ''} tabindex="0" role="button">`
                    + `<span class="pm-track-idx">${idxHtml}</span>`
                    + covHtml
                    + `<span class="pm-track-body">`
                    + `<span class="pm-track-line1"><span class="pm-track-title">${title}</span>${liked ? '<i class="pm-row-seal" title="已珍藏"></i>' : ''}${badge ? `<span class="pm-fmt-tag${badge === 'HI-RES' ? ' is-gold' : ''}">${escapeHtml(badge)}</span>` : ''}</span>`
                    + `<span class="pm-track-meta">${meta}</span>`
                    + `<span class="pm-track-ops">`
                    + `<button type="button" class="pm-row-op" data-pm-op="next" data-idx="${idx}" title="下一首播放">下一首</button>`
                    + `<button type="button" class="pm-row-op${liked ? ' is-liked' : ''}" data-pm-op="like" data-idx="${idx}" title="${liked ? '取消珍藏' : '珍藏'}" aria-pressed="${liked}"><i class="pm-seal-i" aria-hidden="true"></i></button>`
                    + `<button type="button" class="pm-row-op" data-pm-op="menu" data-idx="${idx}" title="更多操作">···</button>`
                    + `</span>`
                    + `</span>`
                    + echoHtml(t)
                    + (maxDur > 0 && Number(t.duration) > 0 ? `<span class="pm-track-ice" style="--w:${(Number(t.duration) / maxDur).toFixed(3)}" aria-hidden="true">${isCur ? '<i class="pm-track-ice-head"></i>' : ''}</span>` : '')
                    + `<span class="pm-track-dur">${dur}</span>`
                    + `</div>`;
            }
            if (shown < indices.length) {
                html += `<button type="button" class="pm-more-btn" data-pm-more>继续展开其余 ${indices.length - shown} 首</button>`;
            } else if (indices.length) {
                // 列表见底：一枚小菱晶压在水线上，记下这一组的总数与总时长，让短列表也有个收尾
                const secs = indices.reduce((sum, i) => sum + (Number(tracks[i]?.duration) || 0), 0);
                const mins = Math.round(secs / 60);
                html += `<div class="pm-list-end" aria-hidden="true"><span class="pm-list-end-line"></span><i class="pm-list-end-gem"></i>`
                    + `<span class="pm-list-end-text">水底 · ${indices.length} 首${mins > 0 ? ` · ${mins} 分钟` : ''}</span><span class="pm-list-end-line"></span></div>`;
                // 水线下倒映最后三行：倒着排、越深越淡，被横向水纹切成碎光，随水轻轻错动
                const wake = indices.slice(-3).reverse();
                html += '<div class="pm-list-wake" aria-hidden="true">' + wake.map((i, k) => {
                    const w = tracks[i] || {};
                    const wm = [w.artist || '', w.album || ''].filter(Boolean).join(' · ');
                    return `<div class="pm-wake-row" style="--k:${k}"><span class="pm-wake-idx">${String(i + 1).padStart(2, '0')}</span>`
                        + `<span class="pm-wake-title">${escapeHtml(stripExt(w.title) || '未命名曲目')}</span>`
                        + `<span class="pm-wake-meta">${escapeHtml(wm)}</span><span class="pm-wake-dur">${formatDuration(w.duration)}</span></div>`;
                }).join('') + '</div>';
            }
            return html;
        };

        const renderLibraryTools = () => {
            const extraTab = state.filter === 'group' && state.groupValue
                ? `<span class="pm-slash">/</span><button type="button" class="pm-ftab is-on" data-pm-filter="group">${escapeHtml(state.groupValue)}</button>`
                : '';
            els.subTools.innerHTML = `
<div class="pm-sub-filters" role="group" aria-label="筛选范围">
  <button type="button" class="pm-ftab${state.filter === 'all' ? ' is-on' : ''}" data-pm-filter="all">全部</button>
  <span class="pm-slash">/</span>
  <button type="button" class="pm-ftab${state.filter === 'likes' ? ' is-on' : ''}" data-pm-filter="likes">珍藏</button>
  <span class="pm-slash">/</span>
  <button type="button" class="pm-ftab${state.filter === 'hires' ? ' is-on' : ''}" data-pm-filter="hires">无损</button>
  <span class="pm-slash">/</span>
  <button type="button" class="pm-ftab${state.filter === 'albums' ? ' is-on' : ''}" data-pm-filter="albums">专辑</button>
  <span class="pm-slash">/</span>
  <button type="button" class="pm-ftab${state.filter === 'artists' ? ' is-on' : ''}" data-pm-filter="artists">歌手</button>
  ${extraTab}
</div>
<div class="pm-sub-search">
  <span class="archive-glyph-search pm-search-glyph" aria-hidden="true"></span>
  <button type="button" class="music-semantic-toggle" data-pm-semantic aria-label="语义检索" title="语义检索（LightMemo）" aria-pressed="${state.semanticSearch.enabled}" aria-busy="${state.semanticSearch.busy}"></button>
  <input type="text" data-pm-search placeholder="${state.semanticSearch.enabled ? '描述想听的歌，按 Enter 检索' : '检索曲名、歌手、专辑或拼音…'}" value="${escapeHtml(state.query)}" autocomplete="off" spellcheck="false" aria-label="检索曲目">
  ${state.query ? '<button type="button" class="pm-sub-search-clear" data-pm-clear aria-label="清空检索">×</button>' : ''}
</div>
<div class="pm-sub-actions">
  <button type="button" class="pm-link-btn" data-pm-act="cycle-sort" title="切换排序方式">⇅ ${SORT_LABELS[state.sort]}</button>
  <button type="button" class="pm-link-btn" data-pm-act="add-local">+ 导入</button>
  <button type="button" class="pm-link-btn" data-pm-act="add-cloud">云端</button>
</div>`;
        };

        // 曲库空态：整座水镜还空着 → 导入入口；只是筛选格里没有 → 回到全部
        const SHARD_SVG = '<svg class="pm-pl-void-shard" viewBox="0 0 80 120" aria-hidden="true"><path d="M40 4 L66 38 L56 112 L24 112 L14 38 Z"/><path d="M40 4 L40 112 M14 38 L66 38" class="is-inner"/></svg>';
        const libraryVoidHtml = (groupKind) => {
            const total = Array.isArray(app.playlist) ? app.playlist.length : 0;
            if (!total) {
                return `<div class="pm-pl-void pm-lib-void">${SHARD_SVG}`
                    + '<p class="pm-lib-void-kick">EMPTY // 0 TRACKS</p>'
                    + '<p class="pm-pl-void-title">水镜尚空，等第一滴音落下</p>'
                    + '<p class="pm-pl-void-hint">导入一个本地音乐文件夹，或接入云端曲库，冰晶会把它们逐一映出来</p>'
                    + '<div class="pm-lib-void-acts"><button type="button" class="pm-act-primary" data-pm-act="add-local">◆ 导入本地文件夹</button>'
                    + '<button type="button" class="pm-link-btn" data-pm-act="add-cloud">接入云端</button></div></div>';
            }
            const what = groupKind === 'album' ? '专辑' : groupKind === 'artist' ? '歌手' : (state.filter === 'likes' ? '珍藏的曲目' : state.filter === 'hires' ? '无损曲目' : '曲目');
            const tip = state.filter === 'likes' ? '点曲目行尾的 ◇，或在水镜页按 L，它就会收进这一格' : '换一个筛选，或回到全部曲库看看';
            return `<div class="pm-pl-void pm-lib-void">${SHARD_SVG}`
                + `<p class="pm-pl-void-title">这一格还没有映出${what}</p>`
                + `<p class="pm-pl-void-hint">${tip}</p>`
                + `<button type="button" class="pm-act-primary" data-pm-filter="all">◆ 回到全部 · ${total} 首</button>${state.filter === 'likes' && !groupKind ? echoCardsHtml(true) : ''}</div>`;
        };

        const renderGroupDirectory = (kind) => {
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            const groups = new Map();
            const statGet = typeof app.musicStats?.get === 'function' ? app.musicStats.get.bind(app.musicStats) : null;
            const qText = state.query.trim().toLowerCase();
            for (let i = 0; i < tracks.length; i += 1) {
                const t = tracks[i];
                if (!t) continue;
                const name = kind === 'album' ? (t.album || '未分类专辑') : (t.artist || '未知艺术家');
                if (qText && !name.toLowerCase().includes(qText)) continue;
                let entry = groups.get(name);
                if (!entry) {
                    entry = { name, count: 0, plays: 0, cover: '', sub: kind === 'album' ? (t.artist || '') : '', titles: [] };
                    groups.set(name, entry);
                }
                entry.count += 1;
                if (statGet) { try { entry.plays += Number(statGet(t)?.plays) || 0; } catch (e) { /* ignore */ } }
                if (entry.titles.length < 4) entry.titles.push({ n: stripExt(t.title) || '未命名曲目', now: i === Number(app.currentTrackIndex), i });
                if (!entry.cover) entry.cover = coverOf(t);
            }
            // 排序键在碎晶目录里也生效：回声按相遇次数，曲名/歌手按名字，其余按曲目数
            const sk = state.sort;
            const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN');
            const list = Array.from(groups.values()).sort((a, b) => (sk === 'echo' ? b.plays - a.plays : 0)
                || (sk === 'title' || sk === 'artist' ? byName(a, b) : 0) || b.count - a.count || byName(a, b));
            els.subCount.textContent = `${list.length} 组${kind === 'album' ? '专辑' : '歌手'}`;
            if (!list.length) {
                els.subBody.innerHTML = qText ? '<div class="pm-empty-note">水镜中暂无对应的分类档案</div>' : libraryVoidHtml(kind);
                return;
            }
            const curT = tracks[Number(app.currentTrackIndex)];
            const curName = curT ? (kind === 'album' ? (curT.album || '未分类专辑') : (curT.artist || '未知艺术家')) : null;
            const echo = list.length <= 12;
            // 回声最响的那一组：碎晶略大一圈，角注换成「回声最响」
            const maxPlays = list.reduce((m, g) => Math.max(m, g.plays), 0);
            els.subBody.innerHTML = `<div class="pm-card-grid pm-shard-grid${echo ? ' has-echo' : ''}" data-kind="${kind}">`
                + list.slice(0, 120).map((g, idx) => {
                    const glyph = escapeHtml(Array.from(g.name)[0] || '·');
                    const ice = g.cover
                        ? `<span class="pm-shard-ice has-cover" style="background-image:url(&quot;${escapeHtml(g.cover)}&quot;)">`
                        : `<span class="pm-shard-ice"><span class="pm-shard-glyph">${glyph}</span>`;
                    const isCur = g.name === curName;
                    const core = isCur ? '<i class="pm-shard-core" aria-hidden="true"></i>' : '';
                    const loud = maxPlays > 0 && list.length > 1 && g.plays === maxPlays;
                    const kick = isCur ? '◆ 正在共鸣' : loud ? '◈ 回声最响' : `${kind === 'album' ? 'ALBUM' : 'ARTIST'} // ${String(idx + 1).padStart(2, '0')}`;
                    return `<button type="button" class="pm-card pm-shard is-v${idx % 4}${isCur ? ' is-current' : ''}${loud ? ' is-loudest' : ''}" style="--h:${isCur ? 346 : hueOf(g.name)};--i:${Math.min(idx, 16)};--ek:${maxPlays > 0 ? (g.plays / maxPlays).toFixed(2) : 0}" data-pm-group-kind="${kind}" data-pm-group-val="${escapeHtml(g.name)}"${isCur ? ' aria-current="true"' : ''}>`
                        + ice + '<i class="pm-shard-facet" aria-hidden="true"></i>' + core + '</span>'
                        + `<span class="pm-card-kicker">${kick}</span>`
                        + `<span class="pm-card-title">${escapeHtml(g.name)}</span>`
                        + `<span class="pm-card-desc">${g.sub ? `${escapeHtml(g.sub)} · ` : ''}${g.count} 首曲目${g.plays > 0 ? ` · <b class="pm-shard-plays">回响 ${g.plays}</b>` : ''}</span>`
                        + (echo ? `<span class="pm-shard-echo" aria-hidden="true">${g.titles.map((x) => `<i${x.now ? ' class="is-now"' : ''} data-pm-echo-idx="${x.i}" title="直接播放「${escapeHtml(x.n)}」">${escapeHtml(x.n)}</i>`).join('')}${g.count > g.titles.length ? `<i class="is-more">+${g.count - g.titles.length}</i>` : ''}</span>` : '')
                        + '</button>';
                }).join('')
                + '</div>';
        };

        // 曲库晶层：晶体下方一块小档案——音质分层（点无损那段直接筛无损）、歌手与专辑数、回声最响的一首（点它就放）
        const renderStrata = () => {
            const box = els.strata;
            if (!box) return;
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            if (!tracks.length) { box.innerHTML = ''; return; }
            let hi = 0; let ll = 0; let top = -1; let topPlays = 0;
            const artists = new Set(); const albums = new Set();
            const get = typeof app.musicStats?.get === 'function' ? app.musicStats.get.bind(app.musicStats) : null;
            for (let i = 0; i < tracks.length; i += 1) {
                const t = tracks[i];
                if (trackBadgeText(t) === 'HI-RES') hi += 1; else if (isLosslessOrHiRes(t)) ll += 1;
                if (t.artist) artists.add(t.artist);
                if (t.album) albums.add(t.album);
                if (get) { let p = 0; try { p = Number(get(t)?.plays) || 0; } catch (e) { p = 0; } if (p > topPlays) { topPlays = p; top = i; } }
            }
            const n = tracks.length; const lossy = n - hi - ll;
            const seg = (cls, v, label) => (v > 0 ? `<button type="button" class="pm-strata-seg ${cls}" style="flex:${v}" data-pm-filter="${cls === 'is-lossy' ? 'all' : 'hires'}" title="${label} ${v} 首${cls === 'is-lossy' ? '' : ' · 点它只看无损'}"></button>` : '');
            const t = top >= 0 ? tracks[top] : null;
            box.dataset.f = state.filter || 'all';
            // 久别：听过两次以上、却一个月没再见的那一首，给它一个回来的入口
            let lost = -1; let lostAgo = 0;
            try {
                const want = (app.musicStats?.forgotten?.({ minPlays: 2, days: 30, limit: 6 }) || []).map((p) => String(p).toLowerCase().split(String.fromCharCode(92)).join('/'));
                for (let w = 0; w < want.length && lost < 0; w += 1) {
                    for (let i = 0; i < tracks.length; i += 1) {
                        if (i !== top && String(tracks[i].path || '').toLowerCase().split(String.fromCharCode(92)).join('/') === want[w]) { lost = i; break; }
                    }
                }
                if (lost >= 0) lostAgo = Math.max(30, Math.floor((Date.now() - (Number(get?.(tracks[lost])?.last) || Date.now())) / 86400000));
            } catch (e) { lost = -1; }
            const lt = lost >= 0 ? tracks[lost] : null;
            box.innerHTML = '<span class="pm-strata-kicker">曲库 · 晶层</span>'
                + `<span class="pm-strata-bar">${seg('is-hi', hi, 'HI-RES')}${seg('is-ll', ll, '无损')}${seg('is-lossy', lossy, '有损')}</span>`
                + `<span class="pm-strata-legend"><i class="is-hi"></i>HI-RES ${hi}<i class="is-ll"></i>无损 ${ll}<i class="is-lossy"></i>有损 ${lossy}</span>`
                + `<span class="pm-strata-count"><button type="button" data-pm-filter="artists"><b>${artists.size}</b> 位歌手</button><button type="button" data-pm-filter="albums"><b>${albums.size}</b> 张专辑</button></span>`
                + (t ? `<button type="button" class="pm-strata-top" data-pm-up="${top}" title="播放回声最响的一首"><small>回声最响 · ${topPlays} 次</small><b>${escapeHtml(stripExt(t.title) || '未命名曲目')}</b></button>` : '')
                + (lt ? `<button type="button" class="pm-strata-top is-lost" data-pm-up="${lost}" title="很久没听了，点它重逢"><small>久别 · ${lostAgo} 天未见</small><b>${escapeHtml(stripExt(lt.title) || '未命名曲目')}</b></button>` : '');
        };

        const renderLibraryBody = () => {
            renderStrata();
            const semantic = state.semanticSearch.enabled && Boolean(state.query.trim());
            if (!semantic && (state.filter === 'albums' || state.filter === 'artists')) {
                renderGroupDirectory(state.filter === 'albums' ? 'album' : 'artist');
                return;
            }
            const { tracks, indices } = getLibraryEntries();
            const durText = formatMinutesTotal(tracks, indices);
            els.subCount.textContent = durText ? `${indices.length} 首 · ${durText}` : `${indices.length} 首`;
            if (semantic && !indices.length) {
                els.subBody.innerHTML = `<div class="pm-empty-note" role="status">${escapeHtml(state.semanticSearch.status)}</div>`;
                return;
            }
            const hero = !semantic && state.filter === 'group' && state.groupValue && indices.length ? groupHeroHtml(tracks, indices, durText) : '';
            els.subBody.innerHTML = hero + renderTrackRowsHtml(tracks, indices, state.limit, { semantic });
        };

        // 分组档案头：从专辑 / 歌手碎晶或水镜题字潜进来，先看到这一组的封面、来历和「播放这一组」
        const groupHeroHtml = (tracks, indices, durText) => {
            const isAlbum = state.groupKind === 'album';
            let cover = '';
            const others = new Set();
            for (let k = 0; k < indices.length; k += 1) {
                const t = tracks[indices[k]];
                if (!cover) cover = coverOf(t) || '';
                const o = isAlbum ? t?.artist : t?.album;
                if (o) others.add(o);
            }
            const name = state.groupValue;
            const glyph = escapeHtml(Array.from(name)[0] || '·');
            const otherList = Array.from(others);
            const origin = isAlbum
                ? (otherList.length ? otherList.slice(0, 2).join(' / ') + (otherList.length > 2 ? ' 等' : '') : '未署名')
                : (otherList.length ? `${otherList.length} 张专辑` : '散曲');
            const art = cover
                ? `<span class="pm-group-art" style="background-image:url(&quot;${escapeHtml(cover)}&quot;)"></span>`
                : `<span class="pm-group-art is-glyph">${glyph}</span>`;
            return `<div class="pm-group-hero" data-kind="${isAlbum ? 'album' : 'artist'}" style="--h:${hueOf(name)}">`
                + `<span class="pm-group-watermark" aria-hidden="true">${glyph}</span>`
                + art
                + '<div class="pm-group-info">'
                + `<span class="pm-group-kicker">${isAlbum ? 'ALBUM' : 'ARTIST'} // ${escapeHtml(origin)}</span>`
                + `<h2 class="pm-group-name">${escapeHtml(name)}</h2>`
                + `<div class="pm-group-meta">${indices.length} 首曲目${durText ? ` · ${durText}` : ''}</div>`
                + '<div class="pm-pl-actions">'
                + '<button type="button" class="pm-act-primary" data-pm-grp-play="seq">◆ <i class="pm-act-en">PLAY // </i>播放这一组</button>'
                + `<button type="button" class="pm-act-quiet" data-pm-grp-play="shuffle"${indices.length > 1 ? '' : ' disabled'}><i class="pm-act-en">SHUFFLE // </i>随机播放</button>`
                + '</div></div></div>';
        };

        // ───────── 03 PLAYLISTS 3D 星环歌单典藏 ─────────
        const shortLabel = (name) => {
            const s = String(name || '').trim();
            return s.length > 6 ? `${s.slice(0, 6)}…` : s;
        };

        const getPlaylistCollection = () => {
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            const playlists = Array.isArray(app.customPlaylists) ? app.customPlaylists : [];
            const byPath = resolveTrackByPath();
            const allIdx = tracks.map((_, i) => i);
            const likedIdx = [];
            const hiResIdx = [];
            for (let i = 0; i < tracks.length; i += 1) {
                if (isTrackLiked(tracks[i])) likedIdx.push(i);
                if (isLosslessOrHiRes(tracks[i])) hiResIdx.push(i);
            }

            const items = [
                { id: '__all__', kicker: 'ARCHIVE // MEMORY 01', name: '全部曲库', desc: '本地与云端全部典藏曲目', indices: allIdx }
            ];
            let seq = 2;
            for (let i = 0; i < playlists.length; i += 1) {
                const pl = playlists[i];
                if (!pl) continue;
                const plIdx = [];
                if (Array.isArray(pl.tracks)) {
                    for (let j = 0; j < pl.tracks.length; j += 1) {
                        const hit = byPath.get(pl.tracks[j]);
                        if (hit !== undefined) plIdx.push(hit);
                    }
                }
                items.push({
                    id: String(pl.id),
                    kicker: `ARCHIVE // MEMORY ${String(seq).padStart(2, '0')}`,
                    name: pl.name || '未命名歌单',
                    desc: '自定义典藏歌单',
                    indices: plIdx
                });
                seq += 1;
            }
            if (hiResIdx.length > 0) {
                items.push({
                    id: '__hires__',
                    kicker: `ARCHIVE // MEMORY ${String(seq).padStart(2, '0')}`,
                    name: '无损典藏',
                    desc: 'FLAC / HI-RES 无损母带收录',
                    indices: hiResIdx
                });
                seq += 1;
            }
            items.push({
                id: '__likes__',
                kicker: `ARCHIVE // MEMORY ${String(seq).padStart(2, '0')}`,
                name: '我喜欢的歌',
                desc: '星标珍藏曲目',
                indices: likedIdx
            });

            return {
                tracks,
                items: items.map((it, idx) => ({
                    ...it,
                    tag: String(idx + 1).padStart(2, '0'),
                    shortName: shortLabel(it.name)
                }))
            };
        };

        const getOrbitPageState = () => {
            const { tracks, items } = getPlaylistCollection();
            const perPage = global.MusicPrismCrystal?.ORBIT_SLOT_COUNT || 7;
            const totalPages = Math.max(1, Math.ceil(items.length / perPage));
            let activeIdx = items.findIndex((it) => it.id === state.selectedPlaylist);
            if (activeIdx < 0) {
                activeIdx = 0;
                state.selectedPlaylist = items[0]?.id || '__all__';
            }
            const page = Math.max(0, Math.min(totalPages - 1, Number(state.orbitPage) || 0));
            state.orbitPage = page;
            const start = page * perPage;
            const visible = items.slice(start, start + perPage);
            let selSlot = visible.findIndex((it) => it.id === state.selectedPlaylist);
            if (selSlot < 0 && visible.length) selSlot = 0;
            return { tracks, items, active: items[activeIdx] || items[0], visible, selSlot, page, totalPages };
        };

        const buildCoverStripHtml = (trackIndices, tracks) => {
            const covers = [];
            for (let i = 0; i < trackIndices.length && covers.length < 4; i += 1) {
                const c = coverOf(tracks[trackIndices[i]]);
                if (c && !covers.includes(c)) covers.push(c);
            }
            if (!covers.length) return '';
            if (covers.length < 4) {
                return `<div class="pm-pl-art"><span class="pm-pl-mosaic-single" style="background-image:url(&quot;${escapeHtml(covers[0])}&quot;)"></span></div>`;
            }
            return `<div class="pm-pl-art"><span class="pm-pl-mosaic">${covers.map((c) => `<i style="background-image:url(&quot;${escapeHtml(c)}&quot;)"></i>`).join('')}</span></div>`;
        };

        const renderPlaylistsSub = () => {
            const { tracks, items, active, page, totalPages } = getOrbitPageState();
            const ownCount = Array.isArray(app.customPlaylists) ? app.customPlaylists.length : 0;
            // 和导航上的数字对得上：导航数自建歌单，这里把自建和内置星环分开说
            els.subCount.textContent = ownCount ? `${ownCount} 张自建 · 共 ${items.length} 枚星环` : `${items.length} 枚星环档案`;
            const pageNav = totalPages > 1
                ? `<button type="button" class="pm-link-btn" data-pm-orbit-page="${(page - 1 + totalPages) % totalPages}">‹ 上一环</button>`
                  + `<span class="pm-sub-count">${page + 1} / ${totalPages}</span>`
                  + `<button type="button" class="pm-link-btn" data-pm-orbit-page="${(page + 1) % totalPages}">下一环 ›</button>`
                : '';
            // 操作说明底栏已有；这一行改说这张档案里常驻的声部（按曲目数排前三位歌手）
            const voiceTally = new Map();
            for (const i of active.indices) {
                const a = String(tracks[i]?.artist || '').trim();
                if (a) voiceTally.set(a, (voiceTally.get(a) || 0) + 1);
            }
            const voices = [...voiceTally].sort((x, y) => y[1] - x[1]).slice(0, 3);
            const voiceHtml = voices.length
                ? `<span class="pm-pl-voices-k">常驻声部</span>` + voices.map(([n, c]) => `<span class="pm-pl-voice">${escapeHtml(n)}<i>${c}</i></span>`).join('')
                  + (voiceTally.size > 3 ? `<span class="pm-pl-voice is-more">另 ${voiceTally.size - 3} 位</span>` : '')
                : '<span class="pm-pl-voices-k">这张档案还没有声部</span>';
            els.subTools.innerHTML = `
<div class="pm-sub-filters">
  <span class="pm-card-desc pm-pl-voices" title="拖动星环、轻点冰晶或滚轮切换档案；把右侧曲目拖到冰晶上即可放入歌单">${voiceHtml}</span>
</div>
<div class="pm-sub-actions">
  ${pageNav}
  <button type="button" class="pm-link-btn" data-pm-act="new-playlist">+ 新建歌单</button>
</div>`;

            const durText = formatMinutesTotal(tracks, active.indices);
            // 歌单回响：整张档案被听过多少次，以及最久没被听到的那首（给一个「听冷落的那首」入口）
            let echoSum = 0; let cold = -1; let coldLast = Infinity;
            const sget = typeof app.musicStats?.get === 'function' ? app.musicStats.get.bind(app.musicStats) : null;
            if (sget) {
                for (const i of active.indices) {
                    let s = null; try { s = sget(tracks[i]); } catch (e) { s = null; }
                    echoSum += Number(s?.plays) || 0;
                    const last = Number(s?.last) || 0;
                    if (i !== app.currentTrackIndex && last < coldLast) { coldLast = last; cold = i; }
                }
            }
            const coldTitle = cold >= 0 ? (stripExt(tracks[cold]?.title) || '未命名曲目') : '';
            const artHtml = buildCoverStripHtml(active.indices, tracks);
            const headHtml = `
<div class="pm-dossier-head">
  <span class="pm-dossier-no is-glyph" aria-hidden="true">${escapeHtml(Array.from(String(active.name || '').trim())[0] || '◇')}<small>${escapeHtml((String(active.kicker).match(/(\d+)\s*$/) || ['', ''])[1])}</small></span>
  <div class="pm-dossier-eyebrow">
    <span class="pm-card-kicker">◆ ${escapeHtml(active.kicker)}</span>
    <span class="pm-dossier-badge">· ACTIVE</span>
  </div>
  <div class="pm-dossier-top">
    ${artHtml}
    <div class="pm-pl-info">
      <h2 class="pm-pl-title">${escapeHtml(active.name)}</h2>
      <div class="pm-dossier-meta"><span>${escapeHtml(active.desc || '典藏歌单')}</span> · <span>${active.indices.length} 首曲目</span>${durText ? ` · <span>${durText}</span>` : ''}${echoSum > 0 ? ` · <span>回响 ${echoSum} 次</span>` : ''}</div>
      <div class="pm-pl-actions">
        <button type="button" class="pm-act-primary" data-pm-pl-play="${escapeHtml(active.id)}"${active.indices.length ? '' : ' disabled'}>◆ <i class="pm-act-en">PLAY // </i>播放全部</button>
        <button type="button" class="pm-act-quiet" data-pm-pl-shuffle="${escapeHtml(active.id)}"${active.indices.length > 1 ? '' : ' disabled'}><i class="pm-act-en">SHUFFLE // </i>随机播放</button>
        ${cold >= 0 && active.indices.length > 2 ? `<button type="button" class="pm-act-quiet is-cold" data-pm-up="${cold}" title="${coldLast > 0 ? '这张歌单里最久没被听到' : '这张歌单里还没听过'}的一首：「${escapeHtml(coldTitle)}」"><i class="pm-act-en">REVISIT // </i>听冷落的那首</button>` : ''}
      </div>
    </div>
  </div>
</div>`;

            els.subBody.innerHTML = `
<div class="pm-pl-orbit-detail">
  ${headHtml}
  <div class="pm-pl-tracks">${renderTrackRowsHtml(tracks, active.indices, state.limit)}</div>
</div>`;
        };

        // 当前句：优先用歌词模块算好的下标；暂停或刚恢复会话时它可能还是 -1，就按已知播放时间自己找一句
        const activeLyricIdx = () => {
            const lyrics = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            const idx = Number(app.currentLyricIndex);
            if (Number.isInteger(idx) && idx >= 0 && idx < lyrics.length) return idx;
            const t = Number(app.lastKnownCurrentTime);
            if (!lyrics.length || !(t > 0)) return -1;
            if (typeof app.lyricIndexAt === 'function') {
                const k = Number(app.lyricIndexAt(t, lyrics));
                return Number.isInteger(k) && k >= 0 && k < lyrics.length ? k : -1;
            }
            let found = -1;
            for (let i = 0; i < lyrics.length; i += 1) {
                const ts = Number(lyrics[i]?.time ?? lyrics[i]?.startTime ?? NaN);
                if (Number.isFinite(ts) && ts <= t) found = i;
            }
            return found;
        };

        // 竖排词签：右侧把当前句竖写成一枚大字签，旁边一根卷轴水位——每句一刻，点刻跳句
        const syncLyrTotem = () => {
            const box = els.lyrTotem;
            if (!box) return;
            const lyrics = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            const idx = activeLyricIdx();
            const n = lyrics.length;
            const sig = `${n}|${n ? lyricTextOf(lyrics[0]) : ''}`;
            box.classList.toggle('is-empty', !n);
            if (box.dataset.sig !== sig) {
                box.dataset.sig = sig;
                box.dataset.idx = '';
                let rail = '<i class="pm-lyr-rail-fill"></i>';
                for (let i = 0; i < n; i += 1) {
                    const text = lyricTextOf(lyrics[i]);
                    if (!text) continue;
                    const tSec = Number(lyrics[i]?.time ?? lyrics[i]?.startTime ?? -1);
                    const top = n > 1 ? (i / (n - 1)) * 100 : 0;
                    rail += `<button type="button" class="pm-lyr-tick" tabindex="-1" style="top:${top.toFixed(2)}%" data-pm-tick="${i}" data-pm-lyr-time="${Number.isFinite(tSec) ? tSec : -1}" title="${escapeHtml(text)}" aria-label="跳到第 ${i + 1} 句"></button>`;
                }
                els.lyrRail.innerHTML = rail;
            }
            box.style.setProperty('--p', n > 1 && idx >= 0 ? String(Math.min(1, idx / (n - 1))) : '0');
            const ticks = els.lyrRail.children;
            for (let i = 1; i < ticks.length; i += 1) {
                const ti = Number(ticks[i].dataset.pmTick);
                ticks[i].classList.toggle('is-on', ti === idx);
                ticks[i].classList.toggle('is-past', idx >= 0 && ti < idx);
            }
            if (box.classList.contains('is-preview')) return;
            if (box.dataset.idx === String(idx)) return;
            box.dataset.idx = String(idx);
            const track = currentTrack();
            paintTotem(idx >= 0 && lyrics[idx] ? lyricTextOf(lyrics[idx]) : (track ? stripExt(track.title) : ''));
        };

        // 竖签按竖排规矩摆标点：逗号句号缩进字格右上、只占半格，括号引号省略号转成竖向
        const PUNCT_DOT = /[，。、．,.]/;
        const PUNCT_TURN = /[（）「」『』《》【】〈〉…—～~：:；;()]/;
        const paintTotem = (line) => {
            const chars = Array.from(String(line || '').trim().replace(/\.{3}|……/g, '…')).slice(0, 22);
            els.lyrTotemText.style.setProperty('--len', String(Math.max(6, chars.length)));
            els.lyrTotemText.innerHTML = chars.map((ch, k) => (/\s/.test(ch)
                ? `<span class="pm-totem-gap" style="--c:${k}"></span>`
                : `<span class="pm-totem-ch${PUNCT_DOT.test(ch) ? ' is-dot' : PUNCT_TURN.test(ch) ? ' is-turn' : ''}" style="--c:${k}">${escapeHtml(ch)}</span>`)).join('');
        };

        // 指向词卷某一句或卷轴某一刻：竖签先换成那一句（冰色预演），卷轴上标出落点；移开即还原
        const previewLyrTotem = (idx) => {
            const box = els.lyrTotem;
            if (!box || !els.lyrRail) return;
            const lyrics = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            const want = Number.isInteger(idx) && idx >= 0 && idx < lyrics.length && idx !== activeLyricIdx() ? idx : -1;
            if (String(want) === (box.dataset.aim || '-1')) return;
            box.dataset.aim = String(want);
            const ticks = els.lyrRail.children;
            for (let i = 1; i < ticks.length; i += 1) ticks[i].classList.toggle('is-aim', Number(ticks[i].dataset.pmTick) === want);
            if (want < 0) {
                box.classList.remove('is-preview');
                box.removeAttribute('data-preview');
                box.dataset.idx = '';
                syncLyrTotem();
                return;
            }
            const tSec = Number(lyrics[want]?.time ?? lyrics[want]?.startTime ?? -1);
            box.classList.add('is-preview');
            box.dataset.preview = `${formatTimestamp(tSec) || String(want + 1).padStart(2, '0')}`;
            box.dataset.idx = '';
            paintTotem(lyricTextOf(lyrics[want]));
        };

        // ───────── 04 LYRICS 镜中词卷 ─────────
        // 本曲回声：词卷页晶体脚下，这首歌和你的交情——第几次相逢、在曲库里排第几响、初遇和上回
        let echoSig = '';
        let echoKey = ''; let echoPlays = -1;
        const renderEcho = (track) => {
            const box = els.echo;
            if (!box) return;
            const get = typeof app.musicStats?.get === 'function' ? app.musicStats.get.bind(app.musicStats) : null;
            if (!track || !get) { box.innerHTML = ''; echoSig = ''; return; }
            let s = null; try { s = get(track); } catch (e) { s = null; }
            const plays = Number(s?.plays) || 0; const skips = Number(s?.skips) || 0;
            const sig = `${track.path || track.title}|${plays}|${skips}|${s?.last || 0}`;
            if (sig === echoSig && box.innerHTML) return;
            echoSig = sig;
            const key = String(track.path || track.title);
            const bump = key === echoKey && echoPlays >= 0 && plays > echoPlays;
            echoKey = key; echoPlays = plays;
            const tracks = Array.isArray(app.playlist) ? app.playlist : [];
            let rank = 1; let maxP = plays;
            for (const t of tracks) {
                if (t === track) continue;
                let p = 0; try { p = Number(get(t)?.plays) || 0; } catch (e) { p = 0; }
                if (p > plays) rank += 1;
                if (p > maxP) maxP = p;
            }
            const day = (ms) => { const d = new Date(Number(ms)); return Number.isFinite(d.getTime()) ? `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}` : ''; };
            const ago = (ms) => { const n = Math.floor((Date.now() - Number(ms)) / 86400000); return n <= 0 ? '今天' : (n === 1 ? '昨天' : `${n} 天前`); };
            const pct = maxP > 0 ? Math.round((plays / maxP) * 100) : 0;
            const meta = [];
            if (plays > 0 && tracks.length > 1) meta.push(`<button type="button" data-pm-act="echo-rank" title="去曲库按回声排一排，看它排在哪">${rank === 1 ? '曲库最响的一首' : `曲库第 ${rank} 响`}</button>`);
            if (skips > 0) meta.push(`跳过 ${skips} 次`);
            const when = [];
            if (s?.first) when.push(`初遇 ${day(s.first)}`);
            if (s?.last) when.push(`上回 ${ago(s.last)}`);
            box.innerHTML = '<span class="pm-echo-kicker">本曲 · 回声</span>'
                + `<span class="pm-echo-main"><i class="pm-echo-ring" style="--p:${pct}" aria-hidden="true"></i>`
                + (plays > 0 ? `<b>${plays}</b><small>次相逢</small>` : '<b class="is-new">初</b><small>第一次相逢</small>')
                + '</span>'
                + (meta.length ? `<span class="pm-echo-meta">${meta.join(' · ')}</span>` : '')
                + (when.length ? `<span class="pm-echo-when">${when.join(' · ')}</span>` : '');
            box.title = plays > 0 ? `相比曲库最常听的一首：${pct}%` : '这首还没有完整听过';
            // 刚好又听完一遍：数字跃起一下，环外荡开一圈涟漪
            if (bump) { box.classList.remove('is-bump'); void box.offsetWidth; box.classList.add('is-bump'); }
        };

        const renderLyricsSub = () => {
            const track = currentTrack();
            renderEcho(track);
            const lyrics = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            const activeIdx = activeLyricIdx();
            state.lastLyricSig = `${lyrics.length}|${lyrics[0] ? lyricTextOf(lyrics[0]) : ''}`;
            state.lastActiveLyricIdx = activeIdx;

            els.subCount.textContent = activeIdx >= 0 && lyrics.length
                ? `${String(activeIdx + 1).padStart(2, '0')} / ${String(lyrics.length).padStart(2, '0')} 句`
                : (lyrics.length ? `${lyrics.length} 句词卷` : '无同步歌词');

            const title = track ? (stripExt(track.title) || '未命名曲目') : '未选择曲目';
            const sub = track ? [track.artist || '', track.album || ''].filter(Boolean).join(' · ') : '';

            els.subTools.innerHTML = `
<div class="pm-sub-filters">
  <span class="pm-lyr-head-song" title="${escapeHtml(sub ? `${title} — ${sub}` : title)}">${escapeHtml(title)}${sub ? ` <small>— ${escapeHtml(sub)}</small>` : ''}</span>
</div>
<div class="pm-sub-actions">
  ${track ? '<button type="button" class="pm-link-btn" data-pm-act="fetch-lyrics">检索歌词</button>' : ''}
  <button type="button" class="pm-link-btn" data-pm-act="enter-stage">进入舞台 ↗</button>
</div>`;

            if (!lyrics.length) {
                els.subBody.innerHTML = track ? `
<div class="pm-lyr-empty">
  <span class="pm-noresult-mark pm-lyr-empty-mark" aria-hidden="true">詞</span>
  <p class="pm-lyr-empty-title">「${escapeHtml(title)}」此刻无词</p>
  <p class="pm-lyr-empty-hint">唯有琴音与雨声相伴。可以从本地或网络检索一份同步歌词</p>
  <button type="button" class="pm-act-primary" data-pm-act="fetch-lyrics">◆ 检索并载入歌词</button>
</div>` : (Array.isArray(app.playlist) && app.playlist.length) ? `
<div class="pm-lyr-empty">
  <span class="pm-noresult-mark pm-lyr-empty-mark" aria-hidden="true">卷</span>
  <p class="pm-lyr-empty-title">词卷尚未展开</p>
  <p class="pm-lyr-empty-hint">先在曲库里选一首歌，它的歌词会在这里逐句落下</p>
  <button type="button" class="pm-act-primary" data-pm-tab="library">◆ 去曲库挑一首</button>
</div>` : `
<div class="pm-lyr-empty">
  <span class="pm-noresult-mark pm-lyr-empty-mark" aria-hidden="true">卷</span>
  <p class="pm-lyr-empty-title">词卷尚未展开</p>
  <p class="pm-lyr-empty-hint">曲库还空着：先导入一个本地音乐文件夹，歌词会随歌一起落进词卷</p>
  <button type="button" class="pm-act-primary" data-pm-act="add-local">◆ 导入本地文件夹</button>
</div>`;
                syncLyrTotem();
                return;
            }

            let html = `<div class="pm-lyr-scroll${activeIdx >= 0 ? ' has-active' : ''}">`;
            for (let i = 0; i < lyrics.length; i += 1) {
                const item = lyrics[i];
                const text = lyricTextOf(item);
                if (!text) continue;
                const trans = lyricTransOf(item);
                const tSec = Number(item?.time ?? item?.startTime ?? -1);
                const stamp = formatTimestamp(tSec);
                const isAct = i === activeIdx;
                const rel = activeIdx >= 0 ? (i < activeIdx ? ' is-past' : (i > activeIdx ? ' is-future' : ' is-active')) : ' is-future';
                const dist = activeIdx >= 0 ? Math.max(-6, Math.min(6, i - activeIdx)) : 0;
                html += `<button type="button" class="pm-lyr-line${rel}" style="--d:${dist}" data-pm-lyr-idx="${i}" data-pm-lyr-time="${Number.isFinite(tSec) ? tSec : -1}">`
                    + (stamp ? `<span class="pm-lyr-stamp">${stamp}</span>` : '')
                    + `<span class="pm-lyr-content"><span class="pm-lyr-orig" data-pm-text="${escapeHtml(text)}">${escapeHtml(text)}</span>`
                    + (trans ? `<span class="pm-lyr-trans">${escapeHtml(trans)}</span>` : '')
                    + `</span></button>`;
            }
            // 词终：最后一句之后不是空白，而是一道水线，水流向下一首（点它直接接上）
            let coda = null;
            if (typeof app.getUpNext === 'function') {
                try {
                    const up = app.getUpNext(1) || {};
                    const nt = [].concat(up.manual || [], up.context || [])[0];
                    const ni = nt && Array.isArray(app.playlist) ? app.playlist.indexOf(nt) : -1;
                    if (ni >= 0) coda = { idx: ni, t: nt };
                } catch (e) { coda = null; }
            }
            html += '<div class="pm-lyr-coda">'
                + '<span class="pm-lyr-coda-rule" aria-hidden="true"><i></i><b>词 终</b><i></i></span>'
                + (coda ? `<button type="button" class="pm-lyr-coda-next" data-pm-up="${coda.idx}" title="接着播放「${escapeHtml(stripExt(coda.t.title) || '未命名曲目')}」">`
                    + '<small>水流向下一首 ↓</small>'
                    + `<b>${escapeHtml(stripExt(coda.t.title) || '未命名曲目')}</b>`
                    + (coda.t.artist ? `<em>${escapeHtml(coda.t.artist)}</em>` : '')
                    + '</button>'
                    : '<span class="pm-lyr-coda-still">水面静止 · 队列到此为止</span>')
                + '</div>';
            html += '</div>';
            els.subBody.innerHTML = html;
            syncLyrTotem();
            // 打开词卷时当前句直接落在视口中线，不等下一次换句
            const body = els.subBody;
            (global.requestAnimationFrame || setTimeout)(() => {
                const act = body.querySelector('.pm-lyr-line.is-active');
                if (!act || !body.isConnected) return;
                const br = body.getBoundingClientRect();
                const ar = act.getBoundingClientRect();
                body.scrollTop += (ar.top + ar.height / 2) - (br.top + br.height / 2);
            });
        };

        return {
            renderLibraryTools,
            renderLibraryBody,
            renderPlaylistsSub,
            renderLyricsSub,
            renderEcho: () => renderEcho(currentTrack()),
            syncLyrTotem,
            previewLyrTotem,
            activeLyricIdx,
            getPlaylistCollection,
            getOrbitPageState,
            getLibraryEntries
        };
    };

    global.MusicPrismSubviews = Object.freeze({ create });
})(window);
