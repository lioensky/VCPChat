'use strict';

// 终端池的工作目录（真的 pwsh，只在 Windows 上跑）：workingDirectory 让这次调用在指定目录跑，之后终端留在那里。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const skip = process.platform !== 'win32' ? 'PowerShellExecutor 只在 Windows 上用' : false;
const originalLoad = Module._load;
Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === 'electron') {
        return {
            ipcMain: { handle() {}, removeHandler() {}, on() {} },
            BrowserWindow: class {},
            clipboard: { writeText() {}, readText: () => '' },
            shell: {},
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};
const executor = skip ? null : require('../VCPDistributedServer/Plugin/PowerShellExecutor/PowerShellExecutor.js');

const tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-pool-workdir-')));
const otherDir = path.join(tempDir, "other'dir");
fs.mkdirSync(otherDir);

if (executor) {
    executor._configureForTest({ syncWaitMs: 15000, poolMax: 3, backgroundFile: path.join(tempDir, 'background-tasks.json') });
}

const text = result => result.content.map(item => item.text).join('\n');
const terminalOf = result => (text(result).match(/^终端 (t\d+)/) || [])[1];
const pwdOf = result => (text(result).match(/PWD=(.+)/) || [])[1]?.trim();
const call = extra => executor.processToolCall({ command: 'ExecutePowerShell', powershell: "'PWD=' + (Get-Location).Path", ...extra });

test.after(async () => {
    executor?.cleanup();
    Module._load = originalLoad;
    // 结束的 pwsh 还占着它的当前目录一小会儿
    for (let attempt = 0; attempt < 25; attempt++) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); return; }
        catch (_error) { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
});

test('workingDirectory runs the call there and the terminal stays there', { skip, timeout: 60000 }, async () => {
    const moved = await call({ workingDirectory: otherDir });
    const terminalId = terminalOf(moved);
    assert.equal(pwdOf(moved), otherDir);
    const after = await call({ terminalId });
    assert.equal(pwdOf(after), otherDir, 'a later bound call keeps the directory');
    await assert.rejects(call({ workingDirectory: path.join(tempDir, 'missing') }), /workingDirectory/);
    await assert.rejects(call({ workingDirectory: 'relative\\dir' }), /workingDirectory/);
});
