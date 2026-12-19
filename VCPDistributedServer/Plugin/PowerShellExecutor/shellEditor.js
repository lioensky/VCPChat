// PTY 没有“行已提交”事件。由该进程的 PSReadLine 检查编辑器。
// 主进程只发一个功能键。即使程序抢走这个键，也收不到脚本路径、命令正文或回车。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function createShellEditor(pty, onEmpty, onWarning, temp = os.tmpdir()) {
    const dir = fs.mkdtempSync(path.join(temp, 'vcp-editor-'));
    const file = name => path.join(dir, name);
    const root = dir.replace(/'/g, "''");
    // 探针只含随机编号。OnIdle 可能迟到，读编号后再查一次缓冲区，JS 端还要核对代次。
    const script = [
        'Import-Module PSReadLine -ErrorAction Stop',
        `$global:__vcpEditor = '${root}'`,
        'function global:__vcpCheckLine {',
        '  $p = $global:__vcpEditor + "/probe"',
        '  if (![IO.File]::Exists($p)) { return }',
        '  $n = [IO.File]::ReadAllText($p)',
        '  $line = $null',
        '  $pos = 0',
        '  [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$pos)',
        '  if (!$line.Length -and ![Console]::KeyAvailable) {',
        '    [IO.File]::WriteAllText($global:__vcpEditor + "/empty", $n)',
        '  }',
        '}',
        '$null = Register-EngineEvent PowerShell.OnIdle -Action { try { __vcpCheckLine } catch {} }',
        // 不改原生 Enter。仅队列中间的回车由编辑器代按，观察是否插入了换行。
        '$global:__vcpReceive = {',
        '  $e = $global:__vcpEditor + "/enter"',
        '  if ([IO.File]::Exists($e)) {',
        '    $n = [IO.File]::ReadAllText($e)',
        '    [IO.File]::Delete($e)',
        '    $before = $after = $null',
        '    $pos = 0',
        '    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$before, [ref]$pos)',
        '    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()',
        '    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$after, [ref]$pos)',
        '    $more = $after.Length -gt $before.Length -and $after.Split([char]10).Length -gt $before.Split([char]10).Length',
        '    [IO.File]::WriteAllText($global:__vcpEditor + "/entered", "$n/$more")',
        '    return',
        '  }',
        '  $p = $global:__vcpEditor + "/request"',
        '  if (![IO.File]::Exists($p)) { return }',
        '  $line = $null',
        '  $pos = 0',
        '  [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$pos)',
        '  if ($line.Length) { [IO.File]::Move($p, $global:__vcpEditor + "/busy"); return }',
        '  [IO.File]::Move($p, $global:__vcpEditor + "/reading")',
        '  $cmd = [IO.File]::ReadAllText($global:__vcpEditor + "/reading")',
        '  $tokens = $errors = $null',
        '  $null = [Management.Automation.Language.Parser]::ParseInput($cmd, [ref]$tokens, [ref]$errors)',
        '  if ($errors.IncompleteInput -contains $true) {',
        '    [IO.File]::Move($global:__vcpEditor + "/reading", $global:__vcpEditor + "/incomplete")',
        '    return',
        '  }',
        '  [Microsoft.PowerShell.PSConsoleReadLine]::Insert($cmd)',
        '  [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()',
        '  [IO.File]::Move($global:__vcpEditor + "/reading", $global:__vcpEditor + "/accepted")',
        '}',
        '& {',
        '  $keys = (Get-PSReadLineKeyHandler).Key',
        '  $vi = (Get-PSReadLineOption).EditMode -eq "Vi"',
        '  foreach ($key in "F12","F11","F10","F9") {',
        '    if ($keys -match ("^<?" + $key + "(?:,|>|$)")) { continue }',
        '    $opts = @{ Chord=$key; ScriptBlock=$global:__vcpReceive; ErrorAction="Stop" }',
        '    if ($vi) { Set-PSReadLineKeyHandler @opts -ViMode Command; Set-PSReadLineKeyHandler @opts -ViMode Insert }',
        '    if (!$vi) { Set-PSReadLineKeyHandler @opts }',
        '    $bound = (Get-PSReadLineKeyHandler).Key',
        '    if ($bound -contains $key -and (!$vi -or $bound -contains "<$key>")) {',
        '      [IO.File]::WriteAllText($global:__vcpEditor + "/binding", $key)',
        '    }',
        '    break',
        '  }',
        '}',
    ].join('; ').replace(/\{; +/g, '{ ');
    // 整段脚本写进文件再点源。直接敲进 PTY 会把几十行脚本回显在终端里，
    // ConPTY 重绘时也会把它画出来；点源只回显一行短命令。带 BOM，Windows PowerShell 5.1 才按 UTF-8 读。
    fs.writeFileSync(file('init.ps1'), '\ufeff' + script, 'utf8');
    const init = `. '${path.join(dir, 'init.ps1').replace(/'/g, "''")}'`;

    let timer;
    let closed = false;
    let cancel;
    function wakeKey() {
        const keys = { F12: '\x1b[24~', F11: '\x1b[23~', F10: '\x1b[21~', F9: '\x1b[20~' };
        let key;
        try { key = fs.readFileSync(file('binding'), 'utf8'); } catch { /* 未注册 */ }
        if (!Object.hasOwn(keys, key)) throw new Error('PSReadLine 未确认可用的按键绑定，未发送命令。');
        return keys[key];
    }
    function remove(name) {
        try { fs.unlinkSync(file(name)); } catch (error) {
            if (error.code !== 'ENOENT') onWarning('无法清理终端通信文件');
        }
    }

    function probe() {
        clearTimeout(timer);
        if (closed) return;
        remove('enter');
        // 只合并连续按键。时间不作为空行判据。
        timer = setTimeout(() => {
            const nonce = crypto.randomUUID();
            const start = Date.now();
            try {
                fs.writeFileSync(file('probe'), nonce);
            } catch {
                onWarning('无法请求行编辑器确认，自动输入已暂停');
                return;
            }
            let warned = false;
            function check() {
                if (closed) return;
                let ready = false;
                try { ready = fs.readFileSync(file('empty'), 'utf8') === nonce; } catch { /* 尚未写完 */ }
                if (ready) {
                    remove('probe');
                    onEmpty();
                    return;
                }
                if (!warned && Date.now() - start > 15000) {
                    warned = true;
                    onWarning('等待 PowerShell 返回空行，自动输入暂缓');
                }
                timer = setTimeout(check, warned ? 500 : 100);
            }
            check();
        }, 80);
    }

    function sendQueued(data, more) {
        const key = wakeKey();
        const nonce = crypto.randomUUID();
        clearTimeout(timer);
        fs.writeFileSync(file('enter'), nonce, { flag: 'wx' });
        try {
            pty.write(data.slice(0, -1) + key);
        } catch (error) {
            remove('enter');
            throw error;
        }
        const start = Date.now();
        function check() {
            if (closed) return;
            let reply;
            try { reply = fs.readFileSync(file('entered'), 'utf8'); } catch { /* 尚未确认 */ }
            if (reply === nonce + '/True') return more();
            if (reply === nonce + '/False') return probe();
            if (Date.now() - start > 5000) {
                onWarning('未能确认回车，请核对终端\n' + data);
                return probe();
            }
            timer = setTimeout(check, 40);
        }
        check();
    }

    function submit(command) {
        if (closed || cancel) throw new Error('终端已切换或正在接收命令。');
        const key = wakeKey();
        fs.writeFileSync(file('request'), command, { flag: 'wx' });
        return new Promise((resolve, reject) => {
            const start = Date.now();
            let poll;
            function finish(error) {
                clearInterval(poll);
                cancel = null;
                if (error) reject(error);
                else resolve();
            }
            cancel = () => {
                if (!fs.existsSync(file('request'))) return false;
                try { fs.unlinkSync(file('request')); } catch { return false; }
                finish(new Error('行编辑器尚未接收命令，已取消投递。'));
                return true;
            };
            poll = setInterval(() => {
                if (fs.existsSync(file('accepted'))) {
                    remove('accepted');
                    finish();
                } else if (fs.existsSync(file('busy'))) {
                    remove('busy');
                    finish(new Error('行编辑器仍有手动输入，未发送命令。'));
                } else if (fs.existsSync(file('incomplete'))) {
                    remove('incomplete');
                    finish(new Error('命令存在未结束的续行，未发送。'));
                } else if (closed) {
                    finish(new Error('终端已关闭。'));
                } else if (Date.now() - start > 5000 && !cancel()) {
                    const error = new Error('行编辑器已取走命令，但未确认提交。终端暂缓自动输入。');
                    error.code = 'CAPTURE_BROKEN';
                    finish(error);
                }
            }, 40);
            try { pty.write(key); } catch { cancel(); }
        });
    }

    function dispose() {
        closed = true;
        clearTimeout(timer);
        cancel?.();
        for (const name of ['init.ps1', 'binding', 'enter', 'entered', 'probe', 'empty', 'request', 'reading',
            'accepted', 'busy', 'incomplete']) remove(name);
        try { fs.rmdirSync(dir); } catch { /* 进程可能尚未释放文件 */ }
    }
    function verifyBinding() {
        try { wakeKey(); } catch (error) { onWarning(error.message); }
    }
    return { init, script, verifyBinding, probe, sendQueued, submit, cancel: () => cancel?.(), dispose };
}

module.exports = { createShellEditor };
