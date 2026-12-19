const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
app.setAppPath(root);
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
    ipcMain.on('app-features:inactive-folders', event => { event.returnValue = []; });
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://app.diagrams.net/*'] }, (_request, done) => done({ cancel: true }));
    const opener = new BrowserWindow({ show: false, webPreferences: {
        preload: path.join(root, 'preloads/utility.js'), contextIsolation: true, sandbox: false,
    } });
    const context = { openChildWindows: [] };
    require('../../modules/ipc/fileDialogHandlers.js').initialize(opener, context);
    await opener.loadURL('data:text/html,opener');
    await opener.webContents.executeJavaScript(`window.utilityAPI.openTextInNewWindow('', 'FC 100%', 'dark', [{tool_calls:[{id:'call-real',function:{name:'Example',arguments:'{}'}}]}])`);
    const viewer = context.openChildWindows.at(-1);
    viewer.webContents.on('console-message', ({ level, message }) => { if (level === 'error') console.error(message); });
    const deadline = Date.now() + 7000;
    let result;
    while (Date.now() < deadline) {
        result = await viewer.webContents.executeJavaScript(`({ label: document.querySelector('.vcp-hosted-tool-call .vcp-tool-name-highlight')?.textContent, title: document.title, search: location.search, body: document.querySelector('#textContent')?.textContent, state: document.readyState, api: typeof window.utilityAPI?.consumeTextViewerPayload })`);
        if (result.label) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(result.label, 'Example', JSON.stringify(result));
    assert.equal(result.title, 'FC 100%');
    assert.doesNotMatch(result.search, /call-real|[?&]text=/);
    assert.equal(await viewer.webContents.executeJavaScript('window.utilityAPI.consumeTextViewerPayload()'), null);
    const wallpaper = await viewer.webContents.executeJavaScript(`(() => {
        const root = document.documentElement;
        const body = document.body;
        const background = () => getComputedStyle(body).backgroundImage;
        const dark = 'linear-gradient(rgb(0, 0, 0), rgb(0, 0, 0))';
        const light = 'linear-gradient(rgb(255, 255, 255), rgb(255, 255, 255))';
        body.style.setProperty('--chat-wallpaper-dark', dark);
        body.style.setProperty('--chat-wallpaper-light', light);
        root.style.setProperty('--vcp-theme-wallpaper-scope', 'panel');
        window.VCPAppearance.apply({ wallpaperScope: 'theme' });
        const scope = root.dataset.vcpWallpaperScope;
        const standaloneDark = background();
        body.classList.add('light-theme');
        body.dataset.vcpTheme = 'light';
        const standaloneLight = background();
        root.classList.add('embedded-mode');
        const embedded = background();
        root.classList.remove('embedded-mode');
        root.removeAttribute('data-vcp-text-viewer');
        const unmarked = background();
        root.setAttribute('data-vcp-text-viewer', '');
        window.VCPAppearance.apply({ wallpaperScope: 'global' });
        const globalLight = background();
        window.VCPAppearance.apply({ wallpaperScope: 'panel' });
        body.style.setProperty('--chat-wallpaper-light', 'none');
        const wallpaperDisabled = background();
        return { scope, dark, light, standaloneDark, standaloneLight, embedded, unmarked, globalLight, wallpaperDisabled };
    })()`);
    assert.equal(wallpaper.scope, 'panel');
    assert.equal(wallpaper.standaloneDark, wallpaper.dark, 'Standalone reader keeps its dark theme wallpaper in panel mode');
    assert.equal(wallpaper.standaloneLight, wallpaper.light, 'Standalone reader keeps its light theme wallpaper in panel mode');
    assert.equal(wallpaper.embedded, 'none', 'Embedded reader keeps the existing panel-mode behavior');
    assert.equal(wallpaper.unmarked, 'none', 'Other pages still clear the body wallpaper in panel mode');
    assert.equal(wallpaper.globalLight, wallpaper.light);
    assert.equal(wallpaper.wallpaperDisabled, 'none', 'A theme can still opt out of wallpaper');
    console.log('Electron: text viewer theme wallpaper scope passed');
    const source = '<div class="repro"><style>canvas{display:block}</style><canvas></canvas><script>(()=>{const root=container.querySelector(".repro"); const ctx=root.querySelector("canvas").getContext("2d"); ctx.fillRect(0,0,10,10); let isolated=false; try{void parent.document}catch{isolated=true} if(isolated && !window.utilityAPI) requestAnimationFrame(()=>root.style.height="247px");})()</script></div>';
    await opener.webContents.executeJavaScript(`window.utilityAPI.openTextInNewWindow(${JSON.stringify(source)}, 'Animation test', 'dark')`);
    const animation = context.openChildWindows.at(-1);
    let height;
    const animationDeadline = Date.now() + 6000;
    while (Date.now() < animationDeadline) {
        height = await animation.webContents.executeJavaScript('document.querySelector(".vcp-document-animation-frame")?.style.height');
        if (height === '247px') break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(height, '247px', 'Canvas and rAF ran inside a frame without parent DOM or preload');

    const pixiSource = `<div class="pixi-repro">
<button type="button">Start<br><small>Skill cost</small></button>

<script src="https://cdn.jsdelivr.net/npm/pixi.js@8/dist/pixi.min.js"></script>
<script>
(async () => {
    const root = container.querySelector('.pixi-repro');
    try {
        const app = new PIXI.Application();
        await app.init({ width: 64, height: 48, autoStart: false });
        root.append(app.canvas);
        let ticks = 0;
        app.ticker.add(() => { root.dataset.ticks = ++ticks; });
        root.querySelector('button').addEventListener('click', () => app.start());
        root.dataset.ready = 'true';
    } catch (error) { root.dataset.error = error.message; }
})();
</script>
</div>`;
    await opener.webContents.executeJavaScript(`window.utilityAPI.openTextInNewWindow(${JSON.stringify(pixiSource)}, 'Pixi regression', 'dark')`);
    const pixiViewer = context.openChildWindows.at(-1);

    ipcMain.handle('get-current-theme', () => 'dark');
    ipcMain.handle('get-notes-root-dir', () => '');
    ipcMain.handle('read-notes-tree', () => ({}));
    ipcMain.handle('get-cached-network-notes', () => ({}));
    const notes = new BrowserWindow({ show: false, webPreferences: {
        preload: path.join(root, 'preloads/utility.js'), contextIsolation: true, sandbox: false,
    } });
    await notes.loadFile(path.join(root, 'Notemodules/notes.html'));
    await notes.webContents.executeJavaScript(`(() => {
        const editor = document.querySelector('#noteContent');
        editor.value = ${JSON.stringify(pixiSource)};
        editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    await Promise.all([['reading mode', pixiViewer], ['notes preview', notes]].map(async ([name, win]) => {
        win.webContents.setBackgroundThrottling(false);
        const until = Date.now() + 6000;
        let state;
        let clicked = false;
        do {
            const frame = win.webContents.mainFrame.frames.find(frame => frame.url === 'about:srcdoc');
            if (frame) {
                state = await frame.executeJavaScript(`(() => {
                    const root = document.querySelector('.pixi-repro');
                    return { ready: root?.dataset.ready, error: root?.dataset.error,
                        ticks: Number(root?.dataset.ticks || 0), canvas: Boolean(root?.querySelector('canvas')) };
                })()`);
                if (state.error || state.ticks >= 2) break;
                if (state.ready && !clicked) {
                    await frame.executeJavaScript('document.querySelector(".pixi-repro button small").click()');
                    clicked = true;
                }
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        } while (Date.now() < until);
        assert.ok(clicked && state?.canvas && state.ticks >= 2, `${name}: ${JSON.stringify(state) || 'no animation iframe'}`);
    }));
    console.log('Electron: Pixi canvas and button-driven ticker passed in reading mode and notes preview');
    if (process.env.VCP_ANIMATION_HISTORY) {
        const history = JSON.parse(require('node:fs').readFileSync(process.env.VCP_ANIMATION_HISTORY, 'utf8'));
        const original = history.map(item => typeof item.content === 'string' ? item.content : item.content?.text)
            .find(text => text?.includes('class="nova-repro-c"') && text.includes('class="nova-repro-b"'));
        assert.ok(original, 'locate exact A/B/C fixture');
        await opener.webContents.executeJavaScript(`window.utilityAPI.openTextInNewWindow(${JSON.stringify(original)}, 'Original A/B/C', 'dark')`);
        const originalWindow = context.openChildWindows.at(-1);
        originalWindow.webContents.setBackgroundThrottling(false);
        let states;
        const deadline = Date.now() + 8000;
        do {
            states = [];
            for (const frame of originalWindow.webContents.mainFrame.frames) {
                if (frame.url !== 'about:srcdoc') continue;
                states.push(await frame.executeJavaScript(`({ a: document.querySelector('.ra-tele')?.textContent, b: document.querySelector('.rb-status')?.textContent, c: document.querySelector('.rc-info')?.textContent, angle: document.querySelector('.rc-angle')?.textContent })`));
            }
            if (states.some(x => /TICK: [1-9]/.test(x.a)) && states.some(x => /Anime\.js #/.test(x.b)) && states.some(x => /运行中/.test(x.c) && /^(?!0°)\d+°$/.test(x.angle))) break;
            await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        assert.ok(states.some(x => /TICK: [1-9]/.test(x.a)), JSON.stringify(states));
        assert.ok(states.some(x => /Anime\.js #/.test(x.b)), JSON.stringify(states));
        assert.ok(states.some(x => /运行中/.test(x.c) && /^(?!0°)\d+°$/.test(x.angle)), JSON.stringify(states));
        console.log('Original A/B/C:', JSON.stringify(states));
    }
    console.log('Electron: FC-only reading window and isolated Canvas animation passed');
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
