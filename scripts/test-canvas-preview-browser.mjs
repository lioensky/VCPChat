import assert from 'node:assert/strict';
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
        window.utilityAPI = {
            onThemeUpdated() {},
            consumeTextViewerPayload: async () => ({ text: source, mode: 'canvas-html' }),
        };
    }, html);

    await page.goto(viewerUrl.href);
    const iframe = await page.waitForSelector('#textContent iframe');
    assert.equal(await iframe.evaluate(el => el.getAttribute('sandbox')), 'allow-scripts');
    const frame = await iframe.contentFrame();
    assert.ok(frame);
    await frame.waitForFunction(() => document.querySelector('#probe')?.textContent === 'animation ran');
    assert.equal(await frame.$eval('#probe', el => el.dataset.parent), 'isolated');
    assert.equal(await page.$eval('.global-actions-container', el => getComputedStyle(el).display), 'none');

    await page.goto(canvasUrl.href);
    const actions = await page.$$eval('.canvas-directory-actions button', buttons =>
        buttons.map(button => ({ id: button.id, top: button.getBoundingClientRect().top })));
    assert.deepEqual(actions.map(action => action.id), ['default-canvas-dir-btn', 'open-canvas-dir-btn', 'newCanvasBtn']);
    assert.ok(actions.every(action => action.top === actions[0].top));
    assert.equal(await page.$eval('#canvas-autofill-btn', el => el.nextElementSibling.id), 'minimize-btn');
    console.log('Canvas preview animation, iframe isolation, and compact toolbar checks passed.');
} finally {
    await browser.close();
}