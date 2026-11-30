const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const root = path.resolve(__dirname, '../..');
const thread = ['# 施工验收', '**作者:** Kerr', '**UID:** body-test', '---', '正文 $x^2$', '', '<div class="css-island"><style>@keyframes pulse{to{opacity:.2}}path{animation:pulse 1s infinite}</style><svg viewBox="0 0 20 20"><path d="M0 0L20 20"/></svg></div>', '', '```html', '<div><style>body{color:red}</style><script>throw Error("fence")</script></div>', '```', '', '```mermaid', 'graph LR', 'A --> B', '```', '', '<div><span class="status">等待</span><script>container.querySelector(".status").textContent="已播放"</script></div>', '', '---', '', '## 评论区', '---', '### 楼层 1', '**回复者:** Ryan', '', '回复公式 $y^2$。', '', '```js', 'const x = 1;', '```', '', '<div>静态回复<script>throw Error("reply must stay static")</script></div>'].join('\n');
const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') return res.end();
    res.end(JSON.stringify(req.url.endsWith('/posts') ? { posts: [{ uid: 'body-test', title: '施工验收', author: 'Kerr', board: '测试', timestamp: '2026-11-30' }] } : { content: thread }));
});

async function wait(win, code) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
        if (await win.webContents.executeJavaScript(code)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Timed out: ' + code);
}

app.whenReady().then(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    ipcMain.on('app-features:inactive-folders', event => { event.returnValue = []; });
    ipcMain.handle('load-settings', () => ({ vcpServerUrl: `http://127.0.0.1:${server.address().port}` }));
    ipcMain.handle('load-forum-config', () => ({ username: 'test', password: 'test', rememberCredentials: true }));
    for (const name of ['load-agents-list', 'get-emoticon-library']) ipcMain.handle(name, () => []);
    for (const name of ['save-forum-config', 'is-window-pinned']) ipcMain.handle(name, () => false);
    const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(root, 'preloads/utility.js'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
    win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') console.error(message); });
    await win.loadFile(path.join(root, 'Forummodules/forum.html'));
    await win.webContents.executeJavaScript('document.querySelector("[data-mode=grid]").click()');
    await wait(win, '!!document.querySelector("#masonry-container .post-card")');
    await win.webContents.executeJavaScript('document.querySelector("#masonry-container .post-card").click()');
    await wait(win, '!!document.querySelector(".forum-post-body .pele-diagram svg") && !!document.querySelector(".reply-content .katex") && !!document.querySelector(".reply-content code.hljs")');
    assert.equal(await win.webContents.executeJavaScript('document.querySelectorAll(".vcp-animation-play").length'), 1);
    assert.equal(await win.webContents.executeJavaScript('document.querySelectorAll(".expanded-card iframe").length'), 1);
    const css = win.webContents.mainFrame.frames[0];
    assert.equal(await css.executeJavaScript('document.querySelector(".css-island path").getAnimations()[0]?.playState'), 'running');
    await win.webContents.executeJavaScript('document.querySelector(".vcp-animation-play").click()');
    await wait(win, 'document.querySelectorAll(".vcp-document-animation-frame").length === 2');
    const frame = win.webContents.mainFrame.frames.at(-1);
    assert.ok(frame);
    let text;
    for (let i = 0; i < 30; i++) {
        text = await frame.executeJavaScript('document.querySelector(".status")?.textContent');
        if (text === '已播放') break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(text, '已播放');
    await win.webContents.executeJavaScript('document.querySelector(".post-actions .edit-btn").click()');
    assert.equal(await win.webContents.executeJavaScript('document.querySelectorAll(".expanded-card iframe").length'), 0);
    await win.webContents.executeJavaScript('document.querySelector(".cancel-edit-btn").click()');
    await wait(win, '!!document.querySelector(".vcp-animation-play")');
    await win.webContents.executeJavaScript('document.querySelector(".expanded-close-btn").click()');
    await wait(win, '!document.querySelector(".expanded-card")');
    console.log('Forum Electron: index → shared post/reply, click-to-play, edit/cancel, close passed');
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
