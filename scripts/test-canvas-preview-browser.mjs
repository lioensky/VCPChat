import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer';

const executablePath = process.env.VCPCHAT_BROWSER_EXECUTABLE
    || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const viewerUrl = new URL('../modules/text-viewer.html?payload=ipc', import.meta.url);
const canvasUrl = new URL('../Canvasmodules/canvas.html', import.meta.url);
const html = `<!doctype html><html lang="en"><head><title>Preview probe</title></head>
<body><output id="probe">pending</output><script>
    const probe = document.getElementById('probe');
    try {
        probe.dataset.parent = parent.document.title;
    } catch {
        probe.dataset.parent = 'isolated';
    }
    requestAnimationFrame(() => { probe.textContent = 'animation ran'; });
</script></body></html>`;

const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--allow-file-access-from-files'],
});
try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => {
        void (/^https?:/i.test(request.url()) ? request.abort() : request.continue());
    });
    await page.evaluateOnNewDocument(source => {
        if (window !== window.top) return;
        let loadCanvasData;
        window.savedCanvasFiles = [];
        window.utilityAPI = {
            onThemeUpdated() {},
            getCurrentTheme: async () => 'dark',
            consumeTextViewerPayload: async () => ({ text: source, mode: 'canvas-html' }),
            onCanvasLoadData(callback) { loadCanvasData = callback; },
            onCanvasFileChanged() {},
            onLoadCanvasFileByPath() {},
            onCanvasEditProposal() {},
            canvasReady() {
                loadCanvasData({
                    current: { path: 'example.txt', content: 'initial content' },
                    history: [{ path: 'example.txt', title: 'example.txt' }],
                });
            },
            async saveCanvasFile(file) { window.savedCanvasFiles.push(file); },
        };
    }, html);

    await page.goto(viewerUrl.href);
    const iframe = await page.waitForSelector('#textContent iframe');
    assert.equal(await iframe.evaluate(el => el.getAttribute('sandbox')), 'allow-scripts');
    const frame = await iframe.contentFrame();
    assert.ok(frame);
    await frame.waitForFunction(() => document.querySelector('#probe')?.textContent === 'animation ran');
    const directives = await frame.$eval('meta[http-equiv="Content-Security-Policy"]', el =>
        Object.fromEntries(el.content.split(';').map(directive => directive.trim().split(/\s+/))
            .map(([name, ...sources]) => [name, sources])));
    assert.deepEqual(directives, {
        'default-src': ["'none'"],
        'script-src': ["'unsafe-inline'"],
        'style-src': ["'unsafe-inline'"],
        'img-src': ['data:', 'blob:', 'http:', 'https:'],
        'media-src': ['data:', 'blob:', 'http:', 'https:'],
        'font-src': ['data:', 'http:', 'https:'],
        'form-action': ["'none'"],
        'base-uri': ["'none'"],
    });
    assert.equal(await frame.$eval('#probe', el => el.dataset.parent), 'isolated');
    assert.equal(await page.$eval('.global-actions-container', el => getComputedStyle(el).display), 'none');

    await page.goto(canvasUrl.href);
    const actions = await page.$$eval('.canvas-directory-actions button', buttons =>
        buttons.map(button => ({ id: button.id, top: button.getBoundingClientRect().top })));
    assert.deepEqual(actions.map(action => action.id), [
        'default-canvas-dir-btn', 'open-canvas-dir-btn', 'newCanvasBtn', 'toggle-autosave-btn',
    ]);
    assert.ok(actions.every(action => action.top === actions[0].top));
    assert.equal(await page.$eval('#canvas-autofill-btn', el => el.nextElementSibling.id), 'minimize-btn');
    assert.equal(await page.$eval('#toggle-wrap-btn', el => el.nextElementSibling.id), 'save-canvas-btn');
    assert.equal(await page.$eval('#toggle-autosave-btn', el => el.getAttribute('aria-checked')), 'true');
    assert.equal(await page.$eval('#save-canvas-btn', el => getComputedStyle(el).display), 'none');

    const editCanvas = content => page.$eval('.CodeMirror', (el, text) => el.CodeMirror.setValue(text), content);
    await editCanvas('manual draft');
    await page.click('#toggle-autosave-btn');
    await page.waitForSelector('#save-canvas-btn', { visible: true });
    await delay(1000);
    assert.deepEqual(await page.evaluate(() => window.savedCanvasFiles), []);
    await page.click('#newCanvasBtn');
    assert.equal(await page.$eval('#saveStatus', el => el.textContent), '请先保存当前文件');

    await page.click('#save-canvas-btn');
    await page.waitForFunction(() => document.querySelector('#saveStatus').textContent === '已保存');
    assert.deepEqual(await page.evaluate(() => window.savedCanvasFiles), [
        { path: 'example.txt', content: 'manual draft' },
    ]);

    await editCanvas('shortcut draft');
    await page.keyboard.down('Control');
    await page.keyboard.press('s');
    await page.keyboard.up('Control');
    await page.waitForFunction(() => window.savedCanvasFiles.length === 2);

    await editCanvas('automatic draft');
    await page.click('#toggle-autosave-btn');
    assert.equal(await page.$eval('#save-canvas-btn', el => getComputedStyle(el).display), 'none');
    await page.waitForFunction(() => window.savedCanvasFiles.length === 3);
    assert.deepEqual(await page.evaluate(() => window.savedCanvasFiles.map(file => file.content)), [
        'manual draft', 'shortcut draft', 'automatic draft',
    ]);
    await page.click('#toggle-autosave-btn');
    await page.close();

    const reopened = await browser.newPage();
    await reopened.goto(canvasUrl.href);
    assert.equal(await reopened.$eval('#toggle-autosave-btn', el => el.getAttribute('aria-checked')), 'false');
    await reopened.waitForSelector('#save-canvas-btn', { visible: true });
    await reopened.click('#toggle-autosave-btn');
    await reopened.reload();
    assert.equal(await reopened.$eval('#toggle-autosave-btn', el => el.getAttribute('aria-checked')), 'true');
    assert.equal(await reopened.$eval('#save-canvas-btn', el => getComputedStyle(el).display), 'none');
    console.log('Canvas preview isolation, compact toolbar, save modes, and preference persistence checks passed.');
} finally {
    await browser.close();
}