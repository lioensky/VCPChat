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
    } finally {
        handle.dispose();
        win.destroy();
    }
    await testCaptureResources();
}

test().then(() => app.exit(0), (err) => { console.error(err); app.exit(1); });
