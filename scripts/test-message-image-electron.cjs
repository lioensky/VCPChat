// Run with Electron: electron scripts/test-message-image-electron.cjs
// Only the save dialog is substituted; the feature renders offscreen, previews and writes a real PNG.
const { app, BrowserWindow, dialog, nativeImage, session } = require('electron');
const http = require('node:http');
const { once } = require('node:events');
const { createCaptureEngine } = require('../modules/messageImage/captureEngine');
const { createCaptureSession } = require('../modules/messageImage/captureSession');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'message-image-'));
app.setPath('userData', path.join(tmp, 'profile'));
app.on('window-all-closed', () => {}); // test() owns shutdown between independent cases

async function testSlices() {
    const engine = createCaptureEngine({ BrowserWindow, nativeImage });
    try {
        const item = {
            width: 321,
            html: '<div style="width:321px;height:251px;background:#194d80"><div style="height:81px;background:#f00"></div><div style="height:86px;background:#0f0"></div></div>',
        };
        for (const scale of [1, 1.2, 1.25, 1.5, 2]) {
            const input = { items: [item], scale, pad: 16 };
            const one = nativeImage.createFromBuffer(await engine.render(input));
            const many = nativeImage.createFromBuffer(await engine.render({ ...input, sliceLimit: 100 }));
            assert.deepEqual(one.getSize(), many.getSize(), `DPR ${scale}: clip size`);
            assert.ok(one.toBitmap().equals(many.toBitmap()), `DPR ${scale}: tiles must preserve rows`);
        }
        console.log('Single/split exports match dimensions and pixels at five scales');
    } finally {
        engine.dispose();
    }
}

// Template pages break between cards, shrink a slightly tall card instead of splitting it; fit trims a reply to its body.
async function testPagesAndFit() {
    const engine = createCaptureEngine({ BrowserWindow, nativeImage });
    const phone = { background: [20, 20, 20], scale: 2.4, page: { width: 1080, height: 1920 } };
    const sizes = (pages) => pages.map((png) => nativeImage.createFromBuffer(Buffer.from(png)).getSize());
    // BGRA pixel of a PNG page as [r, g, b]
    const pixel = (png, x, y) => {
        const image = nativeImage.createFromBuffer(Buffer.from(png));
        const offset = (y * image.getSize().width + x) * 4;
        const data = image.toBitmap();
        return [data[offset + 2], data[offset + 1], data[offset]];
    };
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
    // Text stays inside the card and clear of its right 20px, where pixels are sampled.
    const card = (height, color) => `<div style="box-sizing:border-box;height:${height}px;margin:0 0 8px;padding-right:20px;background:${color};color:#fff;font:16px/20px sans-serif">${'文字一行 '.repeat(Math.floor(height / 20 - 1) * 4)}</div>`;
    const cards = (list) => ({ width: 450, html: `<div style="width:450px"><div id="vcp-root">${list.map(([h, c]) => card(h, c)).join('')}</div></div>` });
    try {
        // Four 300px cards on a phone page (800 CSS px): two pages, each starting at the top of a card.
        const four = await engine.render({ ...phone, items: [cards([[300, '#a33'], [300, '#3a3'], [300, '#33a'], [300, '#aa3']])] });
        assert.equal(four.length, 2, `page count ${four.length}`);
        assert.ok(sizes(four).every(({ width, height }) => width === 1080 && height <= 1920), JSON.stringify(sizes(four)));
        assert.ok(near(pixel(four[0], 1070, 1), [0xaa, 0x33, 0x33]), `page 1 top ${pixel(four[0], 1070, 1)}`);
        // The first line's glyph box reaches about 2 CSS px above the card, so sample a few pixels down.
        assert.ok(near(pixel(four[1], 1070, 12), [0x33, 0x33, 0xaa]), `page 2 top ${pixel(four[1], 1070, 12)}`);
        console.log(`Pages start at card boundaries: ${JSON.stringify(sizes(four).map(({ height }) => height))}`);

        // A 900px card is a little taller than a page: one page, shrunk to 800/900 and centred.
        const tallCard = await engine.render({ ...phone, items: [cards([[900, '#a33']])] });
        assert.equal(tallCard.length, 1);
        assert.deepEqual(sizes(tallCard), [{ width: 1080, height: 1920 }]);
        assert.ok(near(pixel(tallCard[0], 10, 960), [20, 20, 20]), `left margin ${pixel(tallCard[0], 10, 960)}`);
        assert.ok(near(pixel(tallCard[0], 1010, 960), [0xaa, 0x33, 0x33]), `card ${pixel(tallCard[0], 1010, 960)}`);
        console.log('A slightly tall card is shrunk onto one page and centred');

        // A short tail card joins the previous page (shrunk) instead of leaving a one-line page.
        const tail = await engine.render({ ...phone, items: [cards([[400, '#a33'], [400, '#3a3'], [60, '#33a']])] });
        assert.equal(tail.length, 1, `page count ${tail.length}`);
        console.log('No short leftover page');

        const tall = await engine.render({
            ...phone,
            items: [{ width: 450, html: '<div style="width:450px"><svg width="450" height="1600" style="display:block"><rect x="10" y="10" width="120" height="120" fill="#0f0"/><rect x="300" y="1400" width="120" height="120" fill="#00f"/></svg></div>' }],
        });
        // 1600 高的图超过一页（800），等比缩到 784 后整张留在一页
        assert.deepEqual(sizes(tall), [{ width: 1080, height: Math.ceil(784 * 2.4) }]);
        assert.ok(near(pixel(tall[0], 50, 50), [0, 255, 0]));
        assert.ok(near(pixel(tall[0], 420, 1700), [0, 0, 255]));
        console.log('Media taller than a page is scaled to fit one page');

        const pagesFor = (html) => engine.render({ ...phone, items: [{ width: 450, html: `<div style="width:450px">${html}</div>` }] });
        const wrapped = await pagesFor('<div id="vcp-root"><div class="wrapper">' +
            ['red', 'lime', 'blue'].map((color) => `<div class="card" style="background:${color};margin-bottom:12px"><p style="height:225px;margin:0"></p><p style="height:225px;margin:0"></p></div>`).join('') + '</div></div>');
        assert.equal(wrapped.length, 2);
        const greenEdges = wrapped.flatMap((png) => [10, sizes([png])[0].height - 10].map((y) => near(pixel(png, 540, y), [0, 255, 0])));
        assert.equal(greenEdges.filter(Boolean).length, 1, 'middle card must appear on only one page');
        const paragraph = (height) => `<p style="margin:0;height:${height}px"></p>`;
        const rule = await pagesFor(paragraph(650) + '<hr style="margin:0;border:none;height:10px;background:magenta">' + paragraph(650));
        assert.equal(rule.length, 2);
        assert.ok(near(pixel(rule[0], 540, sizes(rule)[0].height - 10), [255, 0, 255]) || near(pixel(rule[1], 540, 10), [255, 0, 255]));
        const bubble = await pagesFor(`<div class="md-content" style="padding-bottom:20px;border-bottom:10px solid magenta">${paragraph(1130)}</div>`);
        assert.deepEqual(sizes(bubble).map((s) => s.height), [1392, 1392]);
        assert.ok(near(pixel(bubble[1], 540, 1382), [255, 0, 255]));

        const reply = '<div class="message-item assistant" style="width:700px"><div class="details-and-bubble-wrapper"><div class="md-content" style="width:200px;height:40px">x</div></div></div>';
        const fit = nativeImage.createFromBuffer(await engine.render({ items: [{ width: 700, fit: true, html: reply }], background: [0, 0, 0], scale: 1, pad: 0 }));
        const wide = nativeImage.createFromBuffer(await engine.render({ items: [{ width: 700, html: reply }], background: [0, 0, 0], scale: 1, pad: 0 }));
        assert.deepEqual([fit.getSize().width, wide.getSize().width], [200, 700]);
        console.log('Fit trims the reply to its body width');
        for (const [mode, role] of [['panel', 'assistant'], ['immersive', 'assistant'], ['', 'user']]) {
            const html = `<div class="message-item ${role}" style="width:1137px;margin:0;padding:0">
                <div class="chat-avatar"></div><div class="details-and-bubble-wrapper">
                <div class="name-time-block"><span class="sender-name">名字</span></div><div class="md-content"><p>好</p></div></div></div>`;
            const png = await engine.render({
                headNodes: [{ type: 'link', href: pathToFileURL(path.join(root, 'style.css')).href }],
                bodyAttrs: [['class', 'chat-presentation-' + mode], ['style', '--chat-immersive-column-width:680px']],
                items: [{ width: 1137, fit: true, html }], scale: 1, pad: 0,
            });
            const width = sizes([png])[0].width;
            assert.ok(mode === 'immersive' ? Math.abs(width - 680) <= 1 : width > 40 && width < 400, `${mode} ${role}: ${width}`);
        }
    } finally {
        engine.dispose();
    }
}

async function testCaptureResources() {
    const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const projectRoot = path.join(tmp, 'project');
    const appDataRoot = path.join(projectRoot, 'AppData');
    const attachments = path.join(appDataRoot, 'UserData', 'attachments');
    const legacyAgentDir = path.join(appDataRoot, 'Agents', '____1792051189604');
    const groupDir = path.join(appDataRoot, 'AgentGroups', 'VCP_____1790765704802');
    const avatarImageDir = path.join(appDataRoot, 'avatarimage');
    for (const dir of [attachments, legacyAgentDir, groupDir, avatarImageDir]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const allowed = path.join(attachments, 'allowed.gif');
    const agentAvatar = path.join(legacyAgentDir, 'avatar.png');
    const groupAvatar = path.join(groupDir, 'avatar.webp');
    const centralizedAvatar = path.join(avatarImageDir, '助手.png');
    const userAvatar = path.join(appDataRoot, 'UserData', 'user_avatar.png');
    const outside = path.join(appDataRoot, 'outside.gif');
    for (const file of [allowed, agentAvatar, groupAvatar, centralizedAvatar, userAvatar, outside]) {
        fs.writeFileSync(file, image);
    }
    const requests = [];
    const server = http.createServer((req, res) => {
        requests.push(req.url);
        res.writeHead(200, { 'Content-Type': 'image/gif' });
        res.end(image);
    });
    server.listen(0, '127.0.0.1');
    let win;
    try {
        await once(server, 'listening');
        const vcpServerUrl = `http://127.0.0.1:${server.address().port}`;
        const hostFilePath = path.join(root, 'modules/messageImage/captureHost.html');
        const capture = createCaptureSession({ session, projectRoot, appDataRoot, hostFilePath });
        capture.setSettings({ vcpServerUrl, fileKey: 'test' });
        assert.notEqual(capture.session, session.defaultSession);
        win = new BrowserWindow({ show: false, webPreferences: { session: capture.session, sandbox: true } });
        await win.loadFile(hostFilePath);
        const sources = [
            pathToFileURL(allowed).href,
            `${pathToFileURL(agentAvatar).href}?v=1792051189`,
            pathToFileURL(groupAvatar).href,
            pathToFileURL(centralizedAvatar).href,
            `${pathToFileURL(userAvatar).href}?t=1792051199`,
            pathToFileURL(outside).href,
            `${vcpServerUrl}/pw=test/images/category/allowed.gif`,
            `${vcpServerUrl}/outside.gif`,
        ];
        const results = await win.webContents.executeJavaScript(`Promise.all(${JSON.stringify(sources)}.map(src => {
            const image = new Image();
            image.src = src;
            return image.decode().then(() => true, () => false);
        }))`);
        assert.deepEqual(results, [true, true, true, true, true, false, true, false]);
        assert.deepEqual(requests, ['/pw=test/images/category/allowed.gif']);
        console.log('Capture session allows managed attachments and configured image route only');
    } finally {
        win?.destroy();
        await new Promise((resolve) => server.close(resolve));
    }
}

async function test() {
    await app.whenReady();
    await testSlices();
    await testPagesAndFit();
    const base = pathToFileURL(root + path.sep).href;
    fs.writeFileSync(path.join(tmp, 'main.html'), `<base href="${base}"><div id="chatMessages"><div class="message-item assistant" data-message-id="1" style="width:700px"><div class="md-content">Example message</div><div class="message-timestamp">12:30</div></div></div><div class="chat-input-area"><div class="chat-input-card"></div></div>`);
    fs.writeFileSync(path.join(tmp, 'preload.cjs'), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('chatAPI',{messageImageRender:(...args)=>ipcRenderer.invoke('message-image:render',...args),messageImageAbort:(...args)=>ipcRenderer.invoke('message-image:abort',...args),messageImageOutput:(...args)=>ipcRenderer.invoke('message-image:output',...args)});`);
    const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(tmp, 'preload.cjs'), backgroundThrottling: false } });
    const handle = require('../modules/messageImage').register({ projectRoot: tmp });
    const dest = path.join(tmp, 'preview.png');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: dest });
    const js = (code) => win.webContents.executeJavaScript(code);
    try {
        await win.loadFile(path.join(tmp, 'main.html'));
        await js(fs.readFileSync(path.join(root, 'modules/ui-system/contribution-registry.js'), 'utf8'));
        const bytes = await js(`(async()=>{const {install}=await import(new URL('modules/messageImage/renderer/index.js',document.baseURI));install();const item=document.querySelector('.message-item');void window.VCPContributions.commands.execute('message-menu.message-image-copy-image',{messageItem:item});const wait=async(fn)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(document.querySelector('dialog')?.innerText||'no preview')};const genBtn=()=>document.querySelector('dialog [data-action=generate-stage]:not([hidden])')||document.querySelector('dialog [data-action=generate]:not([hidden])');await wait(genBtn);genBtn().click();const ready=()=>document.querySelector('dialog [data-action=save]:enabled');await wait(ready);document.querySelector('[data-setting=timestamps]').click();await wait(()=>genBtn()&&!genBtn().disabled);genBtn().click();await wait(ready);const image=document.querySelector('dialog img');const data=Array.from(new Uint8Array(await (await fetch(image.src)).arrayBuffer()));ready().click();await wait(()=>!document.querySelector('dialog'));return data})()`);
        assert.deepEqual(fs.readFileSync(dest), Buffer.from(bytes));
        console.log(`Preview equals saved PNG (${bytes.length} bytes)`);
        const folder = path.join(tmp, 'pages');
        fs.mkdirSync(folder);
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
        const saved = await js(`(async()=>{const tall='<div style="width:450px">'+'<p style="height:300px;margin:0">x</p>'.repeat(4)+'</div>';const pages=await chatAPI.messageImageRender({items:[{width:450,html:tall}],background:[0,0,0],scale:2.4,page:{width:1080,height:1920}});const result=await chatAPI.messageImageOutput('pages',pages);return {result,pages:pages.map(p=>Array.from(p))}})()`);
        assert.equal(saved.result.ok, true);
        assert.equal(saved.result.count, saved.pages.length);
        assert.equal(path.dirname(saved.result.filePath), folder);
        assert.match(path.basename(saved.result.filePath), /^对话 \d{8}-\d{6}$/);
        const files = fs.readdirSync(saved.result.filePath);
        assert.deepEqual(files, saved.pages.map((_, i) => `${String(i + 1).padStart(3, '0')}.png`));
        files.forEach((file, i) => assert.deepEqual(fs.readFileSync(path.join(saved.result.filePath, file)), Buffer.from(saved.pages[i])));
        console.log(`Saved ${files.length} pages into a new folder`);
    } finally {
        handle.dispose();
        win.destroy();
    }
    if (!process.argv.includes('--skip-resources')) await testCaptureResources();
}

test().then(() => app.exit(0), (err) => { console.error(err); app.exit(1); });
