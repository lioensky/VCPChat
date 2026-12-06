'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');

const music = path.resolve(__dirname, '../Musicmodules');
const archive = path.join(music, 'music-archive');

(async () => {
    const executablePath = [process.env.PUPPETEER_EXECUTABLE_PATH,
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
    ].find(candidate => candidate && fs.existsSync(candidate));
    const browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.setContent('<body class="music-skin-prism music-archive-on music-reduce-motion"><main id="music-archive-view" style="position:fixed;inset:0"></main></body>');
        await page.addStyleTag({ path: path.join(music, 'music-theme/music-prism-tokens.css') });
        for (const css of ['prism-mirror.css', 'prism-mirror-home.css', 'prism-mirror-detail.css']) {
            await page.addStyleTag({ path: path.join(archive, css) });
        }
        // Keep layout and native scrolling, but don't measure while line padding/transform is transitioning.
        await page.addStyleTag({ content: '#music-prism-mirror .pm-lyr-scroll .pm-lyr-line { transition: none !important; animation: none !important; }' });
        for (const module of ['sprites', 'crystal', 'markup', 'subviews', 'actions', 'view']) {
            await page.addScriptTag({ path: path.join(archive, `prism-mirror-${module}.js`) });
        }
        await page.evaluate(() => {
            window.MusicMotion = { reduced: () => true };
            const app = {
                playlist: [{ title: 'Smoke', path: 'smoke.flac' }], currentTrackIndex: 0,
                currentLyrics: Array.from({ length: 32 }, (_, i) => ({ time: i * 5, text: `Lyric ${i}` })),
                isPlaying: true, lastKnownDuration: 160, lastKnownCurrentTime: 30, currentLyricIndex: 6,
                createSemanticSearchSession: () => ({}),
                lyricIndexAt(t, lines) { return lines.findLastIndex(line => line.time <= t); },
                seekTo(sec) {
                    this.lastKnownCurrentTime = sec;
                    this.currentLyricIndex = this.lyricIndexAt(sec, this.currentLyrics);
                }
            };
            const view = window.MusicPrismMirror.init(app);
            view.switchTab('lyrics');
            window.frameAt = (idx) => { app.lastKnownCurrentTime = idx * 5; };
        });
        const line = i => `.pm-lyr-line[data-pm-lyr-idx="${i}"]`;
        const snapshot = () => page.evaluate(() => {
            const active = document.querySelector('.pm-lyr-line.is-active');
            const body = document.querySelector('.pm-sub-body');
            const bounds = body.getBoundingClientRect();
            const rect = active.getBoundingClientRect();
            return { idx: +active.dataset.pmLyrIdx, focus: document.activeElement.dataset.pmLyrIdx,
                scroll: body.scrollTop, error: (rect.top + rect.bottom - bounds.top - bounds.bottom) / 2,
                adrift: !!document.querySelector('.pm-lyr-return.is-on') };
        });
        const frame = async idx => {
            await page.evaluate(i => window.frameAt(i), idx);
            await page.waitForFunction(i => document.querySelector('.pm-lyr-line.is-active')?.dataset.pmLyrIdx === String(i), { timeout: 2000 }, idx);
            assert.equal(await page.$eval('[data-pm="lyr-cur"]', el => el.textContent), `Lyric ${idx}`, 'mirror caption follows the same playback clock');
        };
        const expectCentered = async (idx, label) => {
            await page.waitForFunction(i => {
                const active = document.querySelector('.pm-lyr-line.is-active');
                if (active?.dataset.pmLyrIdx !== String(i)) return false;
                const rect = active.getBoundingClientRect();
                const bounds = active.closest('.pm-sub-body').getBoundingClientRect();
                return Math.abs(rect.top + rect.bottom - bounds.top - bounds.bottom) < 40;
            }, { timeout: 2000 }, idx);
            const state = await snapshot();
            assert.equal(state.idx, idx, label);
            assert.ok(Math.abs(state.error) < 20, `${label}: active line offset ${state.error}px`);
            return state;
        };
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.click(line(7));
        await frame(8);
        assert.equal((await expectCentered(8, 'playback follows pointer seek')).focus, '7');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        const preview = await snapshot();
        assert.equal(preview.focus, '9');
        await frame(12);
        assert.equal((await snapshot()).scroll, preview.scroll, 'keyboard preview holds the scroll position');
        await page.keyboard.press('Enter');
        await expectCentered(9, 'keyboard seek returns to follow');
        await frame(10);
        await expectCentered(10, 'playback follows keyboard seek');
        await page.evaluate(() => document.querySelector('.pm-sub-body').dispatchEvent(new WheelEvent('wheel', { deltaY: 50 })));
        const browsing = await snapshot();
        assert.equal(browsing.adrift, true);
        await frame(11);
        assert.equal((await snapshot()).scroll, browsing.scroll, 'wheel browsing holds the scroll position');
        await page.click(line(11));
        assert.equal((await expectCentered(11, 'same-line seek recenters')).adrift, false);
        await frame(12);
        await expectCentered(12, 'playback follows after leaving wheel browsing');
        await page.evaluate(() => window.MusicPrismMirror.instance.switchTab('mirror'));
        await page.evaluate(() => window.frameAt(13));
        await page.waitForFunction(() => document.querySelector('[data-pm="lyr-cur"]').textContent === 'Lyric 13', { timeout: 2000 });
        console.log('Prism lyric follow smoke passed');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
