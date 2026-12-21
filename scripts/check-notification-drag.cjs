// Windows: electron scripts/check-notification-drag.cjs
const { app, BrowserWindow } = require('electron');
const { execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
app.whenReady().then(async () => {
    const w = new BrowserWindow({frame:false, width:900, height:650, show:false, webPreferences:{backgroundThrottling:false}});
    const js = s => w.webContents.executeJavaScript(s);
    await w.loadURL('data:text/html,<header class="next-ui-topbar vcp-ui-scope">Title</header>');
    await w.webContents.insertCSS(['styles/ui-next.css','styles/notifications.css','styles/ui-system/business-modals.css'].map(read).join('\n')+'\n.next-ui-topbar{height:40px}');
    await js(read('modules/ui-helpers.js'));
    await js(read('modules/notificationRenderer.js')+'\n;true');
    w.showInactive();
    const hwnd = w.getNativeWindowHandle().readBigUInt64LE();
    async function hit() {
        await new Promise(r => setTimeout(r,300));
        const {stdout} = await run('python',['-c',`import ctypes as c
u=c.windll.user32
u.SetProcessDPIAware()
h=c.c_void_p(${hwnd})
p=(c.c_long*2)(450,20)
assert u.ClientToScreen(h,c.byref(p))
print(u.SendMessageW(h,132,0,(p[1]<<16)|(p[0]&65535)))`],{timeout:5000});
        return Number(stdout.trim());
    }
    const hits = [await hit()];
    await js(`window.openNotificationZoomModal({content:'probe'}); true`);
    hits.push(await hit());
    await js(`document.querySelector('.notification-zoom-close').click()`);
    hits.push(await hit());
    console.log('WM_NCHITTEST before/open/closed',hits);
    assert.deepEqual(hits,[2,1,2]);
}).then(()=>app.exit(0),e=>{ console.error(e); app.exit(1); });
