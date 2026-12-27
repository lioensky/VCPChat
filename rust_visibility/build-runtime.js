'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

if (process.platform === 'win32' && process.arch === 'x64') {
    const target = 'x86_64-pc-windows-msvc';
    const dir = path.resolve(__dirname, '../Desktopmodules/bin/win32-x64');
    const exe = path.join(dir, 'vcp_visibility.exe');
    const tmp = `${exe}.${process.pid}.tmp`;
    execFileSync('cargo', ['build', '--locked', '--release', '--target', target, '--target-dir', 'target'],
        { cwd: __dirname, stdio: 'inherit' });
    fs.mkdirSync(dir, { recursive: true });
    try {
        fs.copyFileSync(path.join(__dirname, 'target', target, 'release', path.basename(exe)), tmp);
        fs.renameSync(tmp, exe);
        console.log(exe);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}
