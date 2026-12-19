import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('weather detail shares preview data and closes independently', async () => {
    const dom = new JSDOM(read('main.html'), { runScripts: 'outside-only' });
    const w = dom.window;
    const host = w.document.querySelector('#nextUiWeather');
    const chip = host.querySelector('.next-ui-weather-chip');
    const now = Date.parse('2026-01-01T22:30:00+08:00');
    w.Date.now = () => now;
    w.TextEncoder = TextEncoder;
    w.vcpServerRoutes = { vcpServerEndpoint: () => '/weather' };
    let requests = 0;
    w.fetch = async () => {
        requests++;
        return { ok: true, json: async () => ({
            now: { temp: 0, icon: 100, text: '晴', obsTime: new Date(now).toISOString() },
            hourly: Array.from({ length: 24 }, (_, i) => ({
                fxTime: new Date(now + (i + 0.5) * 3600000).toISOString(), temp: i === 1 ? null : i, pop: 0, icon: i === 8 ? 305 : 100
            })),
            daily: [{ fxDate: '2026-01-01', sunrise: '06:30', sunset: '17:00', textDay: '晴', textNight: '小雨', uvIndex: 0 },
                { fxDate: '2026-01-02', sunrise: '06:30', sunset: '17:00' }]
        }) };
    };
    w.eval(read('modules/ui-system/next-shell/topbar-weather.js'));
    const stop = w.VCPNextShell.mountTopbarWeather(host, {
        loadSettings: async () => ({ vcpServerUrl: 'http://localhost' }),
        loadForumConfig: async () => ({ username: 'mock', password: 'mock' })
    });
    try {
        await new Promise(resolve => setImmediate(resolve));
        const preview = host.querySelector('[role=tooltip]');
        assert.equal(preview.hidden, false);
        const original = preview.innerHTML;
        chip.click();
        assert.equal(chip.getAttribute('aria-expanded'), 'true');
        const detail = host.querySelector('.next-weather-detail');
        const hours = detail.querySelectorAll('.weather-hour');
        assert.equal(hours.length, 24);
        assert.equal(chip.querySelector('[data-sky]')?.dataset.sky, 'dark_mode');
        assert.equal(detail.querySelector('.weather-current [data-sky]').dataset.sky, 'dark_mode');
        assert.equal(hours[9].querySelector('[data-sky]').dataset.sky, 'rainy');
        assert.equal(hours[19].querySelector('[data-sky]').dataset.sky, 'sunset');
        assert.equal(hours[20].querySelector('[data-sky]').dataset.sky, 'dark_mode');
        assert.match(detail.textContent, /实况.*0%/);
        assert.match(detail.textContent, /今日紫外线\s*0/);
        assert.match(detail.textContent, /晴小雨/);
        assert.equal(detail.querySelector('.weather-hours > svg path').getAttribute('d').match(/M/g).length, 2);
        w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
        assert.equal(detail.hidden, true);
        assert.equal(preview.innerHTML, original);
        chip.click();
        w.document.body.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
        assert.equal(detail.hidden, true);
        chip.click();
        assert.equal(requests, 1);
        w.dispatchEvent(new w.CustomEvent('global-settings-updated', { detail: { settings: { showTopbarWeather: false } } }));
        assert.ok(host.hidden && detail.hidden);
    } finally {
        stop();
        w.close();
    }
});