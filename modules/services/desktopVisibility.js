'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function attach(win, app) {
    if (process.platform !== 'win32' || process.env.VCP_NO_VISIBILITY === '1') return;
    const root = app.getAppPath();
    const exe = path.join(app.isPackaged && root.endsWith('.asar') ? `${root}.unpacked` : root,
        'Desktopmodules', 'bin', 'win32-x64', 'vcp_visibility.exe');
    if (!fs.existsSync(exe)) return;
    const wc = win.webContents;
    let child, lease, previous = 'null', failed = false;
    function publish(line) {
        if (line === previous || wc.isDestroyed()) return;
        previous = line;
        wc.send('window-occluded', JSON.parse(line));
    }
    function stop() {
        clearTimeout(lease);
        const proc = child; child = null;
        proc?.kill();
        publish('null');
    }
    function start() {
        if (child || failed || win.isDestroyed()) return;
        const bytes = win.getNativeWindowHandle();
        const handle = bytes.length === 8 ? bytes.readBigUInt64LE() : bytes.readUInt32LE();
        const proc = child = spawn(exe,[String(handle)],{windowsHide:true,stdio:['pipe','pipe','ignore']});
        const fail = () => { if (child === proc) { failed = true; stop(); } };
        proc.once('error',fail); proc.once('exit',fail);
        proc.stdin.on('error',fail); proc.stdout.on('error',fail);
        createInterface({input:proc.stdout}).on('line',line=>{
            if (child !== proc) return;
            clearTimeout(lease);
            try {
                publish(line);
                if (line !== 'null') lease = setTimeout(fail,12000);
            } catch { fail(); }
        });
    }
    wc.ipc.on('desktop:observe-regions',(event,active)=>{
        if (event.senderFrame !== wc.mainFrame) return;
        if (active === true) start(); else stop();
    });
    wc.on('did-start-navigation',(_e,details)=>{ if (details.isMainFrame && !details.isSameDocument) stop(); });
    wc.on('render-process-gone',stop);
    wc.once('destroyed',stop);
}
module.exports = {attach};
