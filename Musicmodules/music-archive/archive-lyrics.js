/*
 * 档案页右侧的滚动歌词：和左侧档案目录同一套排版（字浮在场景上、不做面板、从右边缘向左渐隐的纸色柔光），
 * 正在唱的一行用目录选中行的记号（小方块 + 一条细线）标出，跟着播放进度往上滚。
 * 歌词来自播放器已经取好的 app.currentLyrics（{ time, text | original, translation }），
 * 进度用 app.lastKnownCurrentTime + 距 lastStateUpdateTime 的时间估算，不另取歌词、不碰播放器。
 * 点一行跳到那一句（app.seekTo），暂停着就接着播。
 * 有逐字时间（line.words）的歌，正在唱的那一行逐字填色（像 Apple Music）；滚轮可以自己往前往后翻，
 * 翻的时候先不跟着跑，停手 3 秒后再滑回正在唱的那一行。
 * 正在放的歌没有歌词时（等上一会儿，免得歌词还在取的时候闪一下）只留栏头和一行说明，带「获取歌词」入口；
 * 这时不占右侧的版面，封面照旧用大图。
 */
(function (global) {
    'use strict';

    const LINE_H = 52;           // 只有原文的一行
    const LINE_H_TR = 74;        // 带译文的一行
    const ANCHOR = 0.34;         // 当前行停在可视高度的这个位置
    const TICK_MS = 200;
    const FOLLOW_AFTER = 3000;   // 手动滚过歌词后，停手这么久再回到跟随
    const NONE_AFTER = 2500;     // 换歌后这么久还没有歌词，才说「没有歌词」
    const AUDIO_EXT_RE = /\.(mp3|flac|wav|ogg|m4a|aac|opus|ape|wma|alac|aiff?|dsf|dff)$/i;

    const ESC_RE = /[&<>"']/g;
    const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const WS_RE = /\s+/g;
    const esc = (s) => String(s ?? '').replace(ESC_RE, (c) => ESC_MAP[c]);
    const textOf = (line) => {
        const raw = line && (line.text || line.original || line.fullText);
        if (!raw) return '';
        return typeof raw === 'string' ? raw.trim() : String(raw).trim();
    };
    /* 这一行有能用的逐字时间才返回（每个字都有起止时间、拼起来和整行一样），否则按整行显示 */
    const wordsOf = (line) => {
        const words = line && Array.isArray(line.words) ? line.words : null;
        if (!words || words.length < 2) return null;
        let joined = '';
        for (let i = 0; i < words.length; i += 1) {
            const w = words[i];
            if (!w || typeof w.text !== 'string' || !Number.isFinite(w.startTime) || !Number.isFinite(w.endTime) || w.endTime < w.startTime) return null;
            joined += w.text;
        }
        const lineText = textOf(line);
        if (joined.trim() === lineText) return words;
        const sourceChars = lineText.replace(WS_RE, '');
        if (!sourceChars || joined.replace(WS_RE, '') !== sourceChars) return null;
        // 词元可能缺少词间空格。只在非空白字符完全对应时借用整行的词界，
        // 把空白附到前一字符上，不动原始歌词，也不改变词元的数量和时间。
        const chars = lineText.match(/\S\s*/gu);
        let cursor = 0;
        return words.map((word) => {
            const text = word.text.replace(WS_RE, '').replace(/\S/gu, () => chars[cursor++]);
            return text === word.text ? word : { ...word, text };
        });
    };

    /* 第几行在唱：最后一个 time <= t 的行；都还没到就是 -1 */
    const lineAt = (lines, t) => {
        let lo = 0, hi = lines.length - 1, at = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if ((Number(lines[mid].time) || 0) <= t) { at = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return at;
    };

    const TEMPLATE = `
        <div class="archive-lyrics-head"><span>歌词</span><i>／</i><b data-y="title"></b><button type="button" class="archive-lyrics-chip" data-y="chip" hidden></button><button type="button" class="archive-lyrics-desk" data-y="desk" hidden aria-pressed="false" title="在桌面上显示歌词（切到别的程序也能看到）">桌面歌词</button></div>
        <div class="archive-lyrics-viewport" data-y="viewport"><div class="archive-lyrics-track" data-y="track"></div></div>
        <button type="button" class="archive-lyrics-back" data-y="back" data-dir="up" tabindex="-1" title="不等它自己滑回，马上回到正在唱的那一句">回到当前句 <i aria-hidden="true"></i></button>
        <div class="archive-lyrics-index" data-y="index" aria-label="歌词进度：指针移上去看那一句，点一下跳过去"></div>
        <div class="archive-lyrics-none" data-y="none"><span data-y="noneText">这首歌还没有歌词</span><button type="button" data-y="fetch">获取歌词 <i aria-hidden="true">→</i></button></div>`;

    /*
     * opts: { host, app, reducedMotion(), onChange() }
     * 返回 { el, sync(), tick(), setAllowed(on), destroy(), debug() }
     */
    const create = ({ host, app, reducedMotion = () => false, onChange = null }) => {
        const el = document.createElement('section');
        el.className = 'archive-lyrics';
        el.setAttribute('aria-label', '歌词');
        el.hidden = true;
        el.innerHTML = TEMPLATE;
        host.appendChild(el);
        const r = {};
        el.querySelectorAll('[data-y]').forEach((n) => { r[n.dataset.y] = n; });

        /*
         * 手动调宽度（和左侧目录、右侧设置抽屉一样）：左边缘拖柄，往左拖变宽，松手记住，双击恢复默认。
         * 范围 300..720 且不超过首页宽度 45%；改宽时发 resize，阵列 / 封面墙 / 底栏跟着让位（它们都量歌词栏的位置）。
         * 上下叠放（tiny）时不生效、拖柄也藏起来（CSS）。
         */
        const WIDTH_KEY = 'musicArchiveLyricsWidth';
        const W_MIN = 300, W_MAX = 720;
        const grip = document.createElement('div');
        grip.className = 'archive-lyrics-grip';
        grip.tabIndex = 0;
        grip.setAttribute('role', 'separator');
        grip.setAttribute('aria-orientation', 'vertical');
        grip.setAttribute('aria-label', '调整歌词栏宽度');
        grip.title = '拖动调整歌词栏宽度，双击恢复默认';
        el.appendChild(grip);
        // 上限按歌词栏的定位容器量（CSS 里 max-width: 45% 也是相对它），存下的就是实际宽度
        const hostWidth = () => el.offsetParent?.clientWidth || host.clientWidth || global.innerWidth || 1280;
        const clampW = (w) => Math.round(Math.max(W_MIN, Math.min(W_MAX, hostWidth() * 0.45, w)));
        let relayoutRaf = 0;
        const relayout = () => {
            if (relayoutRaf) return;
            relayoutRaf = requestAnimationFrame(() => { relayoutRaf = 0; global.dispatchEvent(new Event('resize')); });
        };
        const applyWidth = (w, { save = false } = {}) => {
            if (w == null) {
                el.classList.remove('user-w');
                el.style.removeProperty('--lyrics-w-user');
                if (save) { try { localStorage.removeItem(WIDTH_KEY); } catch (_) { /* 存不了就只管这次 */ } }
            } else {
                const v = clampW(w);
                el.classList.add('user-w');
                el.style.setProperty('--lyrics-w-user', v + 'px');
                grip.setAttribute('aria-valuenow', String(v));
                if (save) { try { localStorage.setItem(WIDTH_KEY, String(v)); } catch (_) { /* 同上 */ } }
            }
            relayout();
        };
        try {
            const saved = Number(localStorage.getItem(WIDTH_KEY));
            if (saved > 0) applyWidth(saved);
        } catch (_) { /* 读不到就用默认宽度 */ }
        grip.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            const rect = el.getBoundingClientRect();
            const scale = el.offsetWidth ? rect.width / el.offsetWidth : 1; // 首页整体可能被缩放
            const startX = e.clientX, startW = el.offsetWidth;
            grip.setPointerCapture?.(e.pointerId);
            el.classList.add('resizing');
            // 歌词栏贴右边：往左拖变宽
            const move = (ev) => applyWidth(startW + (startX - ev.clientX) / (scale || 1));
            const up = () => {
                grip.removeEventListener('pointermove', move);
                grip.removeEventListener('pointerup', up);
                grip.removeEventListener('pointercancel', up);
                el.classList.remove('resizing');
                applyWidth(el.offsetWidth, { save: true });
            };
            grip.addEventListener('pointermove', move);
            grip.addEventListener('pointerup', up);
            grip.addEventListener('pointercancel', up);
        });
        grip.addEventListener('dblclick', (e) => { e.stopPropagation(); applyWidth(null, { save: true }); });
        grip.addEventListener('keydown', (e) => {
            const step = e.shiftKey ? 48 : 16;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                e.stopPropagation(); // 别再被底栏当成切歌/快进
                applyWidth(el.offsetWidth + (e.key === 'ArrowLeft' ? step : -step), { save: true });
            } else if (e.key === 'Home' || e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                applyWidth(null, { save: true });
            }
        });
        for (const t of ['click', 'contextmenu', 'wheel']) grip.addEventListener(t, (e) => e.stopPropagation());

        const state = { source: null, lines: [], offsets: [], index: -2, shown: false, allowed: true, timer: 0, path: null, none: false, nonePath: null, nonePending: null, noneTimer: 0, shift: 0, manual: 0, manualTimer: 0, words: null };

        const tracks = () => (Array.isArray(app.playlist) ? app.playlist : []);
        const current = () => tracks()[app.currentTrackIndex] || null;
        const now = () => {
            const base = Number(app.lastKnownCurrentTime) || 0;
            if (!app.isPlaying || !app.lastStateUpdateTime) return base;
            return base + Math.max(0, Date.now() - app.lastStateUpdateTime) / 1000;
        };

        const build = () => {
            const src = Array.isArray(app.currentLyrics) ? app.currentLyrics : [];
            state.source = app.currentLyrics;
            const lines = [];
            const lineWords = [];
            for (let i = 0; i < src.length; i += 1) {
                const l = src[i];
                if (l && textOf(l)) {
                    lines.push(l);
                    lineWords.push(wordsOf(l));
                }
            }
            state.lines = lines;
            state.lineWords = lineWords;
            state.offsets = [];
            // 纯文本歌词（没有时间轴）：先判再写，避免先清空再二次覆盖 r.track.innerHTML
            const plain = !state.lines.length && Array.isArray(app.currentLyricsPlainLines) && app.currentLyricsPlainLines.length
                ? app.currentLyricsPlainLines : null;
            state.plain = plain;
            el.classList.toggle('plain', Boolean(plain));
            if (plain) {
                const canFetch = typeof app.openLyricsFetchModal === 'function';
                const parts = new Array(plain.length + 1);
                parts[0] = '<p class="plain-note"><em>没有时间轴 · 滚轮翻看</em>'
                    + (canFetch ? '<button type="button" class="plain-fetch">换一份带时间轴的 <i aria-hidden="true">→</i></button>' : '') + '</p>';
                for (let i = 0; i < plain.length; i += 1) parts[i + 1] = `<p class="plain"><b>${esc(plain[i])}</b></p>`;
                r.track.innerHTML = parts.join('');
                clearTimeout(state.manualTimer);
                state.manualTimer = 0;
                state.manual = 0;
                state.shift = 0;
            } else {
                let y = 0;
                const showTr = app.lyricsTranslation !== false;
                const n = lines.length;
                const offsets = new Array(n);
                const htmlParts = new Array(n);
                for (let k = 0; k < n; k += 1) {
                    const l = lines[k];
                    offsets[k] = y;
                    const tr = showTr ? String(l.translation || '').trim() : '';
                    y += tr ? LINE_H_TR : LINE_H;
                    const words = lineWords[k];
                    let body;
                    if (words) {
                        const wParts = new Array(words.length);
                        for (let j = 0; j < words.length; j += 1) wParts[j] = `<span class="w">${esc(words[j].text)}</span>`;
                        body = wParts.join('');
                    } else {
                        body = esc(textOf(l));
                    }
                    htmlParts[k] = `<p data-k="${k}"${tr ? ' class="tr"' : ''}><b${words ? ' class="ww"' : ''}>${body}</b>${tr ? `<em>${esc(tr)}</em>` : ''}</p>`;
                }
                state.offsets = offsets;
                r.track.innerHTML = htmlParts.join('');
            }
            buildIndex();
            if (state.lines.length || plain) fitSoon();
            else { fitDirty = false; if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = 0; } }
            trackH = 0;
            activeLineEl = null;
            activeWordsEl = null;
            activeWordsIndex = -2;
            stopLineClock();
            lpNode = null;
            lastLpQ = -1;
            state.index = -2;
            state.words = null;
            const t = current();
            state.path = t ? t.path : null;
            r.title.textContent = t ? String(t.title || '').replace(AUDIO_EXT_RE, '') : '';
            paintChip();
        };
        /* 标题旁的小标签：这份歌词是逐字、逐句还是纯文本，带不带译文；点它换一份 */
        const paintChip = () => {
            if (!r.chip) return;
            const n = state.lines.length;
            let text = '';
            if (n) {
                let ww = false;
                let tr = false;
                const lw = Array.isArray(state.lineWords) ? state.lineWords : null;
                for (let i = 0; i < n && (!ww || !tr); i += 1) {
                    if (!ww && (lw ? Boolean(lw[i]) : Boolean(wordsOf(state.lines[i])))) ww = true;
                    if (!tr && String(state.lines[i].translation || '').trim()) tr = true;
                }
                text = (ww ? '逐字' : '逐句') + (tr ? ' · 译' : '');
            } else if (state.plain) text = '纯文本';
            const hide = !text;
            if (r.chip.hidden !== hide) r.chip.hidden = hide;
            if (r.chip.textContent !== text) r.chip.textContent = text;
            const canFetch = typeof app.openLyricsFetchModal === 'function';
            if (r.chip.disabled !== !canFetch) r.chip.disabled = !canFetch;
            const nextTitle = (text === '纯文本' ? '这份歌词没有时间轴' : text.startsWith('逐字') ? '这份歌词带逐字时间' : '这份歌词按句对时间')
                + (text.includes('译') ? '，带译文' : '') + (canFetch ? '。点一下换一份' : '');
            if (r.chip.title !== nextTitle) r.chip.title = nextTitle;
        };

        /*
         * 歌词行索引：一行歌词一格（太长的歌按相等的几行一格，最多 48 格），
         * 唱过的偏实、正在唱的一格用强调色，没唱到的很淡；点一格跳到那一段的第一行。
         */
        /*
         * 长句缩字（长句缩小到放得下，不截断）：放不下的一行先把字号缩到放得下，
         * 最多缩到 72%，再长才用省略号。按正在唱时的粗字重留 5% 余量，换歌、改窗口宽度时重算；
         * 先统一读宽度、再统一写，不来回触发排版。
         */
        const FIT_MIN = 0.72;
        let fitRaf = 0;
        let fitDirty = false;
        const fitLines = () => {
            fitRaf = 0;
            if (!state.shown || el.hidden) { fitDirty = true; return; }
            fitDirty = false;
            // 原文和译文各算各的（译文行 <em> 同样先缩字再省略）；拆成清属性 → 批量量 → 批量写，避免逐行读写交替触发 N 次重排
            const nodes = r.track.querySelectorAll('p:not(.plain-note) > b, p:not(.plain-note) > em');
            if (!nodes.length) return;
            for (let i = 0; i < nodes.length; i++) {
                if (nodes[i].style.getPropertyValue('--fit')) nodes[i].style.removeProperty('--fit');
            }
            const need = new Float32Array(nodes.length);
            for (let i = 0; i < nodes.length; i++) {
                const b = nodes[i];
                const avail = b.clientWidth, full = b.scrollWidth;
                need[i] = avail > 0 && full > avail ? Math.max(FIT_MIN, Math.floor(avail / (full * 1.05) * 100) / 100) : 1;
            }
            for (let i = 0; i < nodes.length; i++) {
                if (need[i] < 1) nodes[i].style.setProperty('--fit', String(need[i]));
            }
            trackH = 0;
        };
        const fitSoon = () => { if (!fitRaf) fitRaf = requestAnimationFrame(fitLines); };

        /*
         * 歌词进度条（原来一行一格的密刻度太小、点不准）：一根细竖线，唱过的一段实一点，正在唱的位置一道强调色短横；
         * 指针移上去出现一道细线和那一句的预览（时间 + 原文），点一下跳过去。平时淡，指针进歌词栏才清楚。
         */
        let indexTip = null;
        let indexBox = null;
        let lastHoverK = -1;
        const buildIndex = () => {
            const n = state.lines.length;
            state.indexN = n;
            state.indexAt = -2;
            indexBox = null;
            lastHoverK = -1;
            r.index.hidden = n < 4;
            r.index.innerHTML = n < 4 ? '' : '<span class="rail"></span><span class="fill"></span><span class="cur"></span><span class="hov"></span><span class="tip"><b></b><span></span></span>';
            indexTip = n < 4 ? null : r.index.querySelector('.tip');
            r.index.classList.remove('hovering');
        };
        const paintIndex = (k) => {
            const n = state.indexN || 0;
            if (n < 4) return;
            if (k === state.indexAt) return;
            state.indexAt = k;
            r.index.style.setProperty('--at', String(k < 0 ? 0 : k / (n - 1)));
            r.index.classList.toggle('started', k >= 0);
        };
        const clock = (t) => {
            t = Math.max(0, Math.floor(Number(t) || 0));
            const m = (t / 60) | 0;
            const s = t - m * 60;
            return `${m}:${s < 10 ? '0' : ''}${s}`;
        };
        const indexAtY = (y) => {
            const n = state.indexN || 0;
            const box = indexBox || r.index.getBoundingClientRect();
            if (n < 4 || !(box.height > 0)) return -1;
            return Math.round(Math.min(1, Math.max(0, (y - box.top) / box.height)) * (n - 1));
        };
        r.index.addEventListener('pointerenter', () => { indexBox = r.index.getBoundingClientRect(); });
        r.index.addEventListener('pointermove', (e) => {
            if (!indexBox) indexBox = r.index.getBoundingClientRect();
            const k = indexAtY(e.clientY);
            if (k < 0 || k === lastHoverK) return;
            lastHoverK = k;
            const line = state.lines[k];
            r.index.classList.add('hovering');
            r.index.style.setProperty('--hv', String(k / ((state.indexN || 1) - 1)));
            const tip = indexTip;
            if (tip && tip.dataset.k !== String(k)) {
                tip.dataset.k = String(k);
                tip.firstChild.textContent = clock(line && line.time);
                tip.lastChild.textContent = textOf(line);
            }
        });
        r.index.addEventListener('pointerleave', () => { indexBox = null; lastHoverK = -1; r.index.classList.remove('hovering'); });
        r.index.addEventListener('click', (e) => {
            const k = indexAtY(e.clientY);
            if (k >= 0) r.track.children[k]?.click();
        });

        const show = (on) => {
            if (on === state.shown) return;
            state.shown = on;
            el.hidden = !(on || state.none);
            if (on) {
                state.index = -2;
                if (fitDirty) fitSoon();
                tick();
            }
            schedule();
            onChange?.();
        };

        /* 播放器换了歌词（或换了歌）就重建；有歌词才显示 */
        const sync = () => {
            const t = current();
            if (app.currentLyrics !== state.source || (t ? t.path : null) !== state.path) build();
            const has = state.lines.length > 0 || Boolean(state.plain);
            if (has) setNone(false);
            show(state.allowed && has);
            syncNone();
        };

        /* 没有歌词的说明：在播放（或者已经显示着、只是暂停了）而且等够了才出现 */
        const setNone = (on) => {
            if (on === state.none) return;
            state.none = on;
            if (!on) { clearTimeout(state.noneRefresh); state.noneRefresh = 0; el.classList.remove('searching'); }
            el.classList.toggle('none', on);
            el.hidden = !(state.shown || on);
            onChange?.();
        };
        /*
         * 说明写什么（「还在找」「没找到」「找到了但用不了」分开说，还在找时用中性色）：
         * 网上还在找就写「正在找歌词…」、不给按钮，找完再自己换成结果；纯文本歌词写没有时间轴。
         */
        const searching = () => app.lyricsLoadingToken != null && app.lyricsLoadingToken === app.lyricsRequestToken;
        const paintNone = () => {
            clearTimeout(state.noneRefresh);
            state.noneRefresh = 0;
            const busy = searching();
            el.classList.toggle('searching', busy);
            r.fetch.hidden = busy || typeof app.openLyricsFetchModal !== 'function';
            r.noneText.textContent = busy ? '正在找歌词…'
                : app.currentLyricsPlain > 0 ? `这份歌词没有时间轴（${app.currentLyricsPlain} 行），跟不上歌` : '这首歌还没有歌词';
            r.fetch.firstChild.textContent = app.currentLyricsPlain > 0 ? '换一份 ' : '获取歌词 ';
            if (busy) state.noneRefresh = setTimeout(() => { if (state.none) paintNone(); }, 800);
        };
        const wantNone = () => {
            const t = current();
            if (!state.allowed || !t || !t.path || state.lines.length || state.plain) return null;
            return app.isPlaying || state.nonePath === t.path ? t.path : null;
        };
        const syncNone = () => {
            const path = wantNone();
            if (path && state.none && state.nonePath === path) return;
            if (path && state.nonePending === path) return;
            clearTimeout(state.noneTimer);
            state.noneTimer = 0;
            state.nonePending = path;
            setNone(false);
            if (!path) return;
            state.noneTimer = setTimeout(() => {
                state.noneTimer = 0;
                state.nonePending = null;
                if (wantNone() !== path) return;
                state.nonePath = path;
                paintNone();
                setNone(true);
            }, NONE_AFTER);
        };
        // 桌面歌词开关（music-desktop-lyrics.js 提供；没有就不显示）
        let lastDeskHidden = true;
        let lastDeskPressed = 'false';
        const syncDesk = () => {
            const d = app.desktopLyrics;
            const hide = !(d && d.available);
            const pressed = String(Boolean(d && d.on));
            if (hide !== lastDeskHidden) {
                lastDeskHidden = hide;
                r.desk.hidden = hide;
            }
            if (pressed !== lastDeskPressed) {
                lastDeskPressed = pressed;
                r.desk.setAttribute('aria-pressed', pressed);
            }
        };
        r.desk.addEventListener('click', () => { app.desktopLyrics?.toggle?.(); });
        document.addEventListener('music-desktop-lyrics-change', syncDesk);
        const deskInitTimer = setTimeout(syncDesk, 0);
        r.chip?.addEventListener('click', () => {
            if (typeof app.openLyricsFetchModal === 'function') app.openLyricsFetchModal(app.currentTrackIndex);
        });
        r.fetch.addEventListener('click', () => {
            if (typeof app.openLyricsFetchModal === 'function') app.openLyricsFetchModal(app.currentTrackIndex);
        });

        /* 正在唱的那一行逐字填色：唱过的填满，正在唱的那个字用 CSS 过渡按剩余时长填，暂停时停在当前比例 */
        /*
         * 没有逐字时间的歌：正在唱那一行上方的细线跟着这一句的进度从左往右填成强调色，到下一句开始时填满
         * 浏览器按整句时长线性推进；播放器 tick 只校时，不逐步喂动画目标。
         */
        let lpNode = null;
        let lastLpQ = -1;
        let lpAnimation = null;
        const stopLineClock = () => { lpAnimation?.cancel(); lpAnimation = null; };
        const reduceLineMotion = global.matchMedia?.('(prefers-reduced-motion: reduce)');
        let activeLineEl = null;
        let activeWordsEl = null;
        let activeWordsIndex = -2;
        const paintLineProgress = (t, hasWords) => {
            const k = state.index;
            const node = !hasWords && k >= 0 ? r.track.children[k] : null;
            if (lpNode && lpNode !== node) { stopLineClock(); lpNode.style.removeProperty('--lp'); lpNode.classList.remove('lp'); lastLpQ = -1; }
            lpNode = node;
            if (!node) return;
            const start = Number(state.lines[k].time) || 0;
            const next = state.lines[k + 1];
            const end = next ? Number(next.time) || 0 : start + 6;
            const f = end > start ? Math.min(1, Math.max(0, (t - start) / (end - start))) : 1;
            const q = Math.round(f * 1000);
            if (!node.classList.contains('lp')) node.classList.add('lp');
            if (node.animate && app.isPlaying && !document.hidden && end > start && !reduceLineMotion?.matches && !document.body.classList.contains('music-reduce-motion')) {
                const duration = (end - start) * 1000;
                const position = f * duration;
                if (!lpAnimation) {
                    lpAnimation = node.animate([{ '--lp': '0%' }, { '--lp': '100%' }], { pseudoElement: '::after', duration, easing: 'linear', fill: 'both' });
                    lpAnimation.currentTime = position;
                } else if (Math.abs(Math.min(duration, lpAnimation.currentTime ?? 0) - position) > 75) {
                    lpAnimation.currentTime = position;
                }
                lastLpQ = -1;
                return;
            }
            stopLineClock();
            if (q !== lastLpQ) {
                lastLpQ = q;
                node.style.setProperty('--lp', q === 1000 ? '100.0%' : q === 0 ? '0.0%' : (q / 10).toFixed(1) + '%');
            }
        };
        const paintWords = (t) => {
            const k = state.index;
            const words = k >= 0 && state.lineWords ? state.lineWords[k] : (k >= 0 && state.lines[k] ? wordsOf(state.lines[k]) : null);
            let node = null;
            if (words) {
                if (activeWordsIndex !== k) {
                    activeWordsIndex = k;
                    activeWordsEl = r.track.children[k]?.querySelector('b.ww') || null;
                }
                node = activeWordsEl;
            } else {
                activeWordsIndex = k;
                activeWordsEl = null;
            }
            paintLineProgress(t, Boolean(node));
            if (!node) { state.words = null; return; }
            const spans = node.children;
            const playing = Boolean(app.isPlaying);
            for (let j = 0; j < words.length && j < spans.length; j++) {
                const w = words[j], span = spans[j];
                const want = t >= w.endTime ? 'sung' : t >= w.startTime ? (playing ? 'singing' : 'held') : '';
                if (span.dataset.st === want) continue;
                span.dataset.st = want;
                span.className = want ? 'w ' + want : 'w';
                if (want === 'singing') span.style.setProperty('--d', Math.max(0, w.endTime - t).toFixed(2) + 's');
                if (want === 'held') span.style.setProperty('--p', Math.round(100 * (t - w.startTime) / Math.max(0.01, w.endTime - w.startTime)) + '%');
            }
            state.words = node;
        };
        let vpH = 0;
        let trackH = 0;
        const viewportH = () => {
            if (vpH > 0) return vpH;
            const h = r.viewport.clientHeight;
            if (h > 0) vpH = h;
            return h;
        };
        const trackHeight = () => {
            if (trackH > 0) return trackH;
            const h = r.track.offsetHeight;
            if (h > 0) trackH = h;
            return h;
        };
        let lastTrackTransition = null;
        let lastTrackTransform = '';
        const place = (animate = true) => {
            // 歌曲末尾保留一点渐隐空间，让前面的歌词填满余下的可视区域。
            const max = Math.max(0, trackHeight() - viewportH() + 16);
            const y = Math.max(0, Math.min(max, state.shift + state.manual));
            const tr = !animate || reducedMotion() ? 'none' : '';
            const tf = `translateY(${-y}px)`;
            if (tr !== lastTrackTransition) {
                lastTrackTransition = tr;
                r.track.style.transition = tr;
            }
            if (tf !== lastTrackTransform) {
                lastTrackTransform = tf;
                r.track.style.transform = tf;
            }
        };
        const updateShift = (idx = state.index, row = r.track.children[idx]) => {
            const y = state.offsets[idx] || 0;
            const height = viewportH();
            const rowBottom = row ? row.offsetTop + row.offsetHeight : 0;
            state.shift = Math.max(0, y - height * ANCHOR, rowBottom - height + 16);
        };
        const tick = () => {
            if (!state.shown) return;
            const t = now();
            const k = lineAt(state.lines, t);
            if (k !== state.index) {
                const node = k >= 0 ? r.track.children[k] : null;
                // 先在修改类名和索引变量前读完目标行几何位置（.on 不改变行高），避免读写交替触发同步重排
                updateShift(k, node);
                const prev = activeLineEl || (state.index >= 0 ? r.track.querySelector('p.on') : null);
                prev?.classList.remove('on');
                if (state.words) {
                    const spans = state.words.children;
                    for (let j = 0; j < spans.length; j += 1) {
                        const sp = spans[j];
                        if ('st' in sp.dataset) { sp.className = 'w'; delete sp.dataset.st; }
                    }
                    state.words = null;
                }
                state.index = k;
                activeWordsIndex = -2;
                activeWordsEl = null;
                activeLineEl = node;
                node?.classList.add('on');
                paintIndex(k);
                if (!state.manualTimer) place();
            }
            paintWords(t);
        };

        let fitWidth = 0;
        const resizeObserver = new ResizeObserver((entries) => {
            indexBox = null;
            trackH = 0;
            const rect = entries && entries[0] && entries[0].contentRect;
            const w = rect && rect.width > 0 ? rect.width : r.viewport.clientWidth;
            vpH = rect && rect.height > 0 ? rect.height : r.viewport.clientHeight;
            if (w && w !== fitWidth) { fitWidth = w; fitSoon(); }
            if (!state.shown) return;
            const previousShift = state.shift;
            updateShift();
            if (state.manualTimer) state.manual += previousShift - state.shift;
            place(false);
        });
        resizeObserver.observe(r.viewport);

        // 滚轮自己翻歌词：先不跟随，停手 3 秒后滑回正在唱的那一行（不让档案页把滚轮当成切歌）
        r.viewport.addEventListener('wheel', (e) => {
            if (!state.shown || (!state.lines.length && !state.plain)) return;
            e.preventDefault();
            e.stopPropagation();
            const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
            if (state.plain) {
                // 纯文本：翻到哪停在哪，不自己滑回
                const max = Math.max(0, trackHeight() - viewportH() + 16);
                state.manual = Math.max(0, Math.min(max, state.manual + e.deltaY * unit));
                place(false);
                return;
            }
            state.manual += e.deltaY * unit;
            state.manual = Math.max(-state.shift, state.manual);
            if (r.back) {
                const dir = state.manual > 0 ? 'up' : 'down';
                if (r.back.dataset.dir !== dir) r.back.dataset.dir = dir;
            }
            if (!el.classList.contains('browsing')) el.classList.add('browsing');
            place(false);
            clearTimeout(state.manualTimer);
            state.manualTimer = setTimeout(() => {
                state.manualTimer = 0;
                state.manual = 0;
                el.classList.remove('browsing');
                place();
            }, FOLLOW_AFTER);
        }, { passive: false });

        // 只在显示着、有时间轴歌词、窗口可见且在播放时走表（纯文本/暂停/最小化时停表省电）
        const schedule = () => {
            const want = state.shown && state.lines.length > 0 && Boolean(app.isPlaying) && !document.hidden;
            el.classList.toggle('lyric-flowing', want);
            if (!want) stopLineClock();
            if (want && !state.timer) state.timer = setInterval(tick, TICK_MS);
            else if (!want && state.timer) { clearInterval(state.timer); state.timer = 0; }
        };
        const onVis = () => { schedule(); if (!document.hidden && state.shown) tick(); };
        const onLyricsMutated = () => {
            // AI 翻译完成、调整偏移或切换译文显示时立刻重建/刷新右侧歌词
            state.source = null;
            sync();
            schedule();
            if (state.shown) tick();
        };
        document.addEventListener('visibilitychange', onVis);
        document.addEventListener('music-lyrics-translated', onLyricsMutated);
        document.addEventListener('music-lyrics-offset', onLyricsMutated);
        document.addEventListener('music-lyrics-translation', onLyricsMutated);

        /* 滚轮翻看时（5 秒后自己滑回）下方出现「回到当前句」：点一下马上回去 */
        r.back?.addEventListener('click', () => {
            clearTimeout(state.manualTimer);
            state.manualTimer = 0;
            state.manual = 0;
            el.classList.remove('browsing');
            place();
        });
        r.track.addEventListener('click', (e) => {
            // 纯文本歌词顶上的「换一份带时间轴的」：打开获取歌词
            if (e.target.closest('.plain-fetch')) {
                if (typeof app.openLyricsFetchModal === 'function') app.openLyricsFetchModal(app.currentTrackIndex);
                return;
            }
            const p = e.target.closest('p[data-k]');
            if (!p) return;
            // 正在拖选歌词文字（想复制）时不触发跳播，与经典歌词区行为一致
            const picked = typeof global.getSelection === 'function' ? global.getSelection() : null;
            if (picked && !picked.isCollapsed && p.contains(picked.anchorNode)) return;
            const line = state.lines[Number(p.dataset.k)];
            if (!line || typeof app.seekTo !== 'function') return;
            const t = Number(line.time) || 0;
            app.seekTo(t);
            app.lastKnownCurrentTime = t;
            app.lastStateUpdateTime = Date.now();
            // 暂停着点一句：从这句接着播（和主流播放器一样），加载中不发
            if (!app.isPlaying && !app.isTrackLoading && typeof app.playTrack === 'function') app.playTrack();
            clearTimeout(state.manualTimer);
            state.manualTimer = 0;
            state.manual = 0;
            el.classList.remove('browsing');
            state.index = -2;
            tick();
        });

        return {
            el,
            sync: () => { sync(); schedule(); tick(); },
            tick,
            setAllowed: (on) => { state.allowed = Boolean(on); sync(); },
            get shown() { return state.shown; },
            destroy: () => {
                document.removeEventListener('visibilitychange', onVis);
                document.removeEventListener('music-desktop-lyrics-change', syncDesk);
                document.removeEventListener('music-lyrics-translated', onLyricsMutated);
                document.removeEventListener('music-lyrics-offset', onLyricsMutated);
                document.removeEventListener('music-lyrics-translation', onLyricsMutated);
                clearTimeout(deskInitTimer);
                cancelAnimationFrame(relayoutRaf);
                resizeObserver.disconnect();
                cancelAnimationFrame(fitRaf);
                if (state.timer) clearInterval(state.timer);
                state.timer = 0;
                clearTimeout(state.noneTimer);
                clearTimeout(state.noneRefresh);
                clearTimeout(state.manualTimer);
                stopLineClock();
                lpNode = null;
                activeLineEl = null;
                activeWordsEl = null;
                indexTip = null;
                indexBox = null;
                el.remove();
            },
            debug: () => ({ shown: state.shown, none: state.none, lines: state.lines.length, index: state.index, ticking: Boolean(state.timer) })
        };
    };

    global.MusicArchiveLyrics = Object.freeze({ create, lineAt, wordsOf });
})(window);
