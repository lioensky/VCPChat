/*
 * 映画（mv）、海报（poster）舞台的「分镜表」：左下角一个小按钮，点开是一条按时长排开的镜头时间轴，
 * 每一镜标出名字、时间、属于哪一段（主歌 / 副歌 / 桥段 / 间奏）、歌词意象和章节，当前镜高亮带进度。
 * 点任意一镜跳到那里。
 *
 *   create(root, { seek }) → { update(tl, t, style), destroy() }
 */
(function (global) {
    'use strict';

    const NAMES = Object.freeze({
        title: '片头', snowtouch: '初雪', portrait: '肖像', paper: '表单', lake: '湖面', cloudsea: '云海', tunnel: '长廊',
        snowflake: '雪花', notebook: '笔记本', cards: '胶片塔', kinetic: '动态字', crystal: '水晶', runway: '光带',
        starroad: '星路', blackhole: '黑洞', city: '夜城', mobius: '莫比乌斯', atlas: '星图', scope: '示波器',
        finale: '尾声', letter: '信纸', record: '唱片', credits: '片尾字幕', fogwindow: '雾窗',
        'poster-title': '片头', poster: '海报', 'poster-grid': '分格', 'poster-kinetic': '砸字', 'poster-sphere': '球阵',
        'poster-gauge': '表盘', 'poster-finale': '片尾', 'poster-cover': '网点封面', 'poster-vertical': '竖排',
        'poster-ticket': '票根', 'poster-wall': '海报墙'
    });
    const KIND = Object.freeze({ intro: '前奏', verse: '主歌', chorus: '副歌', bridge: '桥段', interlude: '间奏', outro: '尾声' });
    const MOTIF = Object.freeze({ snow: '雪', star: '星', sea: '海', sky: '天空', city: '城', rain: '雨', light: '光', flower: '花', letter: '信', time: '时间', heart: '心', road: '路', night: '夜', wind: '风', music: '歌' });
    const mmss = (s) => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };

    const create = (root, { seek, still } = {}) => {
        const doc = root.ownerDocument || document;
        const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
        const toggle = el('button', 'mv-board-toggle', '分镜表');
        toggle.type = 'button';
        toggle.title = '看整首歌的镜头表，点一镜跳过去';
        const panel = el('div', 'mv-board');
        panel.hidden = true;
        const head = el('div', 'mv-board-head');
        const title = el('span', 'mv-board-title', '分镜表');
        const meta = el('span', 'mv-board-meta', '');
        const shot = el('button', 'mv-board-still', '存剧照');
        shot.type = 'button';
        shot.title = '把现在这一帧存成一张图片';
        const close = el('button', 'mv-board-close', '收起');
        close.type = 'button';
        head.append(title, meta, shot, close);
        const strip = el('div', 'mv-board-strip');
        panel.append(head, strip);
        root.append(toggle, panel);

        let tl = null, cells = [], current = -1, open = false;
        const setOpen = (v) => { open = v; panel.hidden = !v; toggle.classList.toggle('is-on', v); if (v && cells[current]) cells[current].el.scrollIntoView({ block: 'nearest', inline: 'center' }); };
        const onToggle = (e) => { e.stopPropagation(); setOpen(!open); };
        const onClose = (e) => { e.stopPropagation(); setOpen(false); };
        toggle.addEventListener('click', onToggle);
        close.addEventListener('click', onClose);
        shot.addEventListener('click', (e) => { e.stopPropagation(); if (still?.()) { shot.textContent = '已存'; setTimeout(() => { shot.textContent = '存剧照'; }, 1400); } });
        // 面板里的点击不往下传（舞台点空白会有别的行为）
        const stop = e => e.stopPropagation();
        panel.addEventListener('pointerdown', stop);
        panel.addEventListener('click', stop);
        toggle.addEventListener('pointerdown', stop);

        const build = (next) => {
            tl = next;
            strip.textContent = '';
            cells = [];
            current = -1;
            const chapters = global.MusicStageMvAtmos?.chaptersOf ? global.MusicStageMvAtmos.chaptersOf(next) : new Map();
            const total = next.entries.length ? next.entries[next.entries.length - 1].end : 0;
            meta.textContent = `${next.entries.length} 镜 · ${chapters.size} 章 · ${mmss(total)}`;
            next.entries.forEach((e, i) => {
                const c = el('button', `mv-shot is-${e.kind}`);
                c.type = 'button';
                c.style.width = `${Math.max(76, Math.round((e.end - e.start) * 9))}px`;
                const ch = chapters.get(e);
                if (ch) c.append(el('span', 'mv-shot-chapter', `CH.${String(ch.n).padStart(2, '0')} ${ch.word || ''}`));
                c.append(el('span', 'mv-shot-name', NAMES[e.plate] || e.plate));
                c.append(el('span', 'mv-shot-time', `${String(i + 1).padStart(2, '0')} · ${mmss(e.start)}`));
                const tags = [KIND[e.kind] || e.kind];
                const m = e.motif || e.motifs?.[0]?.m;
                if (m && MOTIF[m]) tags.push(MOTIF[m]);
                c.append(el('span', 'mv-shot-tags', tags.join(' · ')));
                const bar = el('span', 'mv-shot-bar');
                c.append(bar);
                c.addEventListener('click', (ev) => { ev.stopPropagation(); seek?.(e.start + 0.05); });
                strip.append(c);
                cells.push({ el: c, bar, e });
            });
        };

        let lastBar = -1;
        const update = (next, t) => {
            if (!open) { if (next !== tl) tl = null; return; }
            if (!next) return;
            if (next !== tl) build(next);
            const e = next.at(t);
            const i = e ? e.index : -1;
            if (i !== current) {
                if (cells[current]) { cells[current].el.classList.remove('is-current'); cells[current].bar.style.transform = 'scaleX(0)'; }
                current = i;
                if (cells[i]) { cells[i].el.classList.add('is-current'); cells[i].el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }); }
            }
            const cell = cells[i];
            if (cell) {
                const p = Math.round(Math.max(0, Math.min(1, (t - cell.e.start) / Math.max(0.01, cell.e.end - cell.e.start))) * 100);
                if (p !== lastBar) { lastBar = p; cell.bar.style.transform = `scaleX(${p / 100})`; }
            }
        };
        const destroy = () => {
            toggle.removeEventListener('click', onToggle);
            close.removeEventListener('click', onClose);
            toggle.remove(); panel.remove();
        };
        // 一打开就把当前时间轴排出来（下一帧 update 时）
        const show = () => { tl = null; };
        toggle.addEventListener('click', show);
        return { update, destroy, isOpen: () => open };
    };

    global.MusicStageMvBoard = Object.freeze({ create, NAMES });
})(window);
