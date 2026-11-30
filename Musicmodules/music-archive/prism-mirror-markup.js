// Musicmodules/music-archive/prism-mirror-markup.js
// 「晶簇水镜」页面骨架与通用小工具：
// - 一面水镜，一个空间：地平线（兼进度）横贯全宽，晶簇悬于水面，标题与歌词刻在水线上下。
// - 只负责生成 DOM 与收集节点引用，不碰 app、不挂事件。
(function (global) {
    'use strict';

    const escapeHtml = (str) => String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const formatDuration = (sec) => {
        const n = Number(sec);
        if (!Number.isFinite(n) || n <= 0) return '—';
        const s = Math.floor(n);
        const m = Math.floor(s / 60);
        const r = s % 60;
        return `${m}:${r < 10 ? '0' : ''}${r}`;
    };

    const fileUrl = (p) => {
        if (!p) return '';
        const s = String(p);
        if (/^(?:data:|blob:|https?:|file:)/i.test(s)) return s;
        const norm = s.replace(/\\/g, '/');
        return 'file://' + encodeURI(norm.startsWith('/') ? norm : '/' + norm)
            .replace(/[?#']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    };

    const coverOf = (track) => {
        if (!track) return '';
        const raw = track.albumArt || track.cover || track.coverUrl || track.artwork || '';
        return raw ? fileUrl(raw) : '';
    };

    const template = (backdropSvg) => `
<canvas class="pm-gl-canvas" data-pm="gl" aria-hidden="true"></canvas>
${backdropSvg}
<canvas class="pm-fx-canvas" data-pm="fx" aria-hidden="true"></canvas>

<header class="pm-topbar" role="banner">
  <button type="button" class="pm-brand" data-pm-tab="mirror" title="回到水镜（Esc）">
    <span class="pm-brand-zh">晶簇水镜</span>
    <span class="pm-brand-en">PRISM MIRROR</span>
  </button>
  <nav class="pm-tabs" role="tablist" aria-label="晶簇水镜工作区">
    <button type="button" class="pm-tab is-active" role="tab" aria-selected="true" data-pm-tab="mirror"><i>1</i>水镜</button>
    <button type="button" class="pm-tab" role="tab" aria-selected="false" data-pm-tab="library"><i>2</i>曲库<b data-pm="nav-lib-sub"></b></button>
    <button type="button" class="pm-tab" role="tab" aria-selected="false" data-pm-tab="playlists"><i>3</i>星环<b data-pm="nav-pl-sub"></b></button>
    <button type="button" class="pm-tab" role="tab" aria-selected="false" data-pm-tab="lyrics"><i>4</i>词卷<b data-pm="nav-lyr-sub"></b></button>
    <button type="button" class="pm-tab pm-tab-stage" data-pm-nav="stage">舞台 ↗</button>
  </nav>
</header>

<div class="pm-stage">
  <div class="pm-water-shade" aria-hidden="true"></div>

  <div class="pm-anchor-shell">
    <button type="button" class="pm-anchor-wrap" data-pm="anchor" title="轻点红宝石：播放 / 暂停" aria-label="红宝石：播放或暂停">
      <canvas class="pm-crystal-canvas" data-pm="crystal-canvas" width="1360" height="1360" aria-hidden="true"></canvas>
    </button>
  </div>

  <div class="pm-horizon" data-pm="horizon" role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
    <span class="pm-horizon-line" aria-hidden="true"></span>
    <span class="pm-horizon-fill" data-pm="horizon-fill" aria-hidden="true"></span>
    <span class="pm-horizon-head" data-pm="horizon-head" aria-hidden="true"></span>
    <span class="pm-horizon-ghost" data-pm="horizon-ghost" aria-hidden="true"></span>
    <canvas class="pm-wave-canvas" data-pm="wave-canvas" width="1040" height="44" aria-hidden="true"></canvas>
  </div>

  <div class="pm-home-panel" data-pm="home">
    <div class="pm-inscription" data-pm="inscription">
      <div class="pm-now-eyebrow">
        <span class="pm-now-kicker" data-pm="now-kicker">00 / 00</span>
        <span class="pm-now-spec" data-pm="now-spec"></span>
        <button type="button" class="pm-now-like" data-pm="now-like" data-pm-act="like-current" aria-pressed="false" title="珍藏这一首（L）" hidden><i aria-hidden="true"></i><span>珍藏</span></button>
      </div>
      <h1 class="pm-now-title" data-pm="now-title">静水待音</h1>
      <div class="pm-now-title pm-now-ghost" data-pm="now-ghost" aria-hidden="true"></div>
      <div class="pm-now-sub" data-pm="now-sub">选择曲目或导入本地音乐文件夹</div>
    </div>

    <div class="pm-dial" data-pm="dial" role="slider" tabindex="-1" aria-label="潮汐钟：沿环拖动跳转" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
      <svg class="pm-dial-svg" viewBox="0 0 200 200" aria-hidden="true">
        <circle class="pm-dial-ticks" cx="100" cy="100" r="93" pathLength="240"/>
        <circle class="pm-dial-majors" cx="100" cy="100" r="93" pathLength="240"/>
        <circle class="pm-dial-track" cx="100" cy="100" r="82"/>
        <circle class="pm-dial-arc" cx="100" cy="100" r="82" pathLength="100"/>
        <circle class="pm-dial-ghost" cx="100" cy="100" r="82" pathLength="100"/>
      </svg>
      <span class="pm-dial-head" aria-hidden="true"></span>
      <span class="pm-dial-read" aria-hidden="true"><b data-pm="dial-left">0:00</b><i>余音 · REMAIN</i></span>
      <span class="pm-dial-aim" data-pm="dial-aim" aria-hidden="true"></span>
    </div>

    <button type="button" class="pm-now-lyrics" data-pm="now-lyrics" title="展开词卷（4）">
      <span class="pm-now-lyr-next" data-pm="lyr-next"></span>
      <span class="pm-now-lyr-cur" data-pm="lyr-cur"></span>
      <span class="pm-now-lyr-prev" data-pm="lyr-prev"></span>
    </button>

    <div class="pm-waterline">
      <span class="pm-meta-elapsed" data-pm="time-cur">0:00</span>
      <span class="pm-home-archive" data-pm="archive-line"></span>
      <span class="pm-meta-time" data-pm="time">0:00</span>
    </div>

    <div class="pm-undertow" data-pm="undertow" role="group" aria-label="水下 · 接下来播放"></div>
    <div class="pm-tide" data-pm="tide" aria-label="水下 · 回声"></div>
    <div class="pm-tally" data-pm="tally" aria-label="近 21 日 · 水位"></div>

    <button type="button" class="pm-cover-chip" data-pm="medallion" title="进入沉浸舞台" hidden>
      <span class="pm-medallion-img" data-pm="medallion-img"></span>
    </button>
  </div>

  <div class="pm-subview" data-pm="subview" aria-hidden="true">
    <div class="pm-sub-head">
      <div class="pm-sub-head-l">
        <button type="button" class="pm-sub-back" data-pm="back" aria-label="返回水镜">←</button>
        <span class="pm-sub-title-zh" data-pm="sub-zh">曲库</span>
        <span class="pm-sub-title-en" data-pm="sub-en">LIBRARY</span>
      </div>
      <span class="pm-sub-count" data-pm="sub-count"></span>
    </div>
    <div class="pm-sub-tools" data-pm="sub-tools"></div>
    <div class="pm-sub-body" data-pm="sub-body"></div>
    <div class="pm-lyr-totem" data-pm="lyr-totem">
      <div class="pm-lyr-totem-text" data-pm="lyr-totem-text" aria-hidden="true"></div>
      <div class="pm-lyr-rail" data-pm="lyr-rail" role="group" aria-label="词卷进度"></div>
    </div>
  </div>

  <div class="pm-strata" data-pm="strata" role="group" aria-label="曲库 · 晶层"></div>
  <div class="pm-echo" data-pm="echo" aria-label="本曲 · 回声"></div>
  <div class="pm-corner-left" data-pm="hint"></div>
</div>`;

    const build = (root, Crystal) => {
        const backdrop = Crystal && typeof Crystal.buildCelestialBackdropSvg === 'function'
            ? Crystal.buildCelestialBackdropSvg()
            : '';
        root.innerHTML = template(backdrop);
        const q = (name) => root.querySelector(`[data-pm="${name}"]`);
        return {
            glCanvas: q('gl'),
            fxCanvas: q('fx'),
            crystalCanvas: q('crystal-canvas'),
            waveCanvas: q('wave-canvas'),
            anchor: q('anchor'),
            horizon: q('horizon'),
            horizonFill: q('horizon-fill'),
            horizonHead: q('horizon-head'),
            horizonGhost: q('horizon-ghost'),
            medallion: q('medallion'),
            medallionImg: q('medallion-img'),
            tabs: Array.from(root.querySelectorAll('.pm-tab')),
            inscription: q('inscription'),
            nowKicker: q('now-kicker'),
            nowSpec: q('now-spec'),
            nowLike: q('now-like'),
            nowTitle: q('now-title'),
            nowGhost: q('now-ghost'),
            nowSub: q('now-sub'),
            nowLyrics: q('now-lyrics'),
            lyrCur: q('lyr-cur'),
            lyrNext: q('lyr-next'),
            lyrPrev: q('lyr-prev'),
            navLibSub: q('nav-lib-sub'),
            navPlSub: q('nav-pl-sub'),
            navLyrSub: q('nav-lyr-sub'),
            archiveLine: q('archive-line'),
            undertow: q('undertow'),
            tide: q('tide'),
            tally: q('tally'),
            strata: q('strata'),
            echo: q('echo'),
            time: q('time'),
            timeCur: q('time-cur'),
            dial: q('dial'),
            dialLeft: q('dial-left'),
            dialAim: q('dial-aim'),
            subview: q('subview'),
            subEn: q('sub-en'),
            subZh: q('sub-zh'),
            subCount: q('sub-count'),
            subTools: q('sub-tools'),
            subBody: q('sub-body'),
            lyrTotem: q('lyr-totem'),
            lyrTotemText: q('lyr-totem-text'),
            lyrRail: q('lyr-rail'),
            hint: q('hint')
        };
    };

    let opticTexture;
    const opticMarkup = () => {
        if (!opticTexture) {
            const canvas = document.createElement('canvas'); canvas.width = 384; canvas.height = 128;
            const ctx = canvas.getContext('2d'), pixels = ctx.createImageData(canvas.width, canvas.height);
            for (let x = 0; x < canvas.width; x++) {
                const u = x/(canvas.width-1), width = .18 + .82*u;
                const mid = Math.sin(Math.PI*u)**2;
                for (let y = 0; y < canvas.height; y++) {
                    const v = ((y+.5)/canvas.height*2-1)/width, k = .46*mid*Math.exp(-2*v**4);
                    const lobe = c => Math.exp(-5*(v-c)**2);
                    const mix = (base, tint) => base + k*(tint-base);
                    const i = 4*(y*canvas.width+x), alpha = (.31+.08*u)*Math.exp(-1.8*v*v-2.8*v**6);
                    pixels.data.set([mix(232,255*lobe(-.48)+65*lobe(.72)),mix(228,250*lobe(-.02)),mix(240,255*lobe(.48)),255*alpha],i);
                }
            }
            ctx.putImageData(pixels,0,0); opticTexture = canvas.toDataURL();
        }
        return `<svg data-axis overflow="hidden" style="overflow:hidden"><g data-fan><image x="0" y="-1" width="1" height="2" preserveAspectRatio="none" href="${opticTexture}"/></g></svg>`;
    };
    global.MusicPrismMarkup = Object.freeze({ build, opticMarkup, escapeHtml, formatDuration, fileUrl, coverOf });
})(window);
