'use strict';

// 只加载通道本身，不读插件配置。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createShellEditor } = require('../VCPDistributedServer/Plugin/PowerShellExecutor/shellEditor');
const { createPosixEditor } = require('../VCPDistributedServer/Plugin/PTYShellExecutor/shellEditor');

for (const shell of ['bash', 'zsh']) {
    test(shell + ' checks the real buffer and executes at top level in all three editing maps', t => {
        const writes = [];
        const base = require('node:os').tmpdir();
        const home = fs.mkdtempSync(path.join(base, 'maps-'));
        const editor = createPosixEditor({ write: data => writes.push(data) }, shell, home);
        const dir = path.join(home, fs.readdirSync(home)[0]);
        t.after(() => {
            editor.dispose();
            fs.rmdirSync(home);
        });
        const init = writes[0] + fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
        if (shell === 'bash') {
            assert.match(init, /READLINE_LINE/);
            assert.match(init, /\bemacs\s+vi-insert\s+vi-command\b/);
            assert.doesNotMatch(init, /vi-insertion/);
            assert.doesNotMatch(init, /__vcp_run\(\)/);
        } else {
            assert.match(init, /PREBUFFER/);
            assert.match(init, /BUFFER=.*accept-line/s);
            assert.match(init, /emacs.*viins.*vicmd/);
        }
        editor.typed('vim\r');
        assert.throws(() => editor.submit('wrapper.sh'), /手动输入|提示符/);
        assert.equal(writes.length, 1, 'no chord into a recently launched TUI');
    });

    test(shell + ' dispatches only a control chord, cancelled requests cannot run later', async t => {
        const writes = [];
        const base = require('node:os').tmpdir();
        const home = fs.mkdtempSync(path.join(base, 'posix-'));
        const editor = createPosixEditor({ process: shell, write: data => writes.push(data) }, shell, home);
        const dir = path.join(home, fs.readdirSync(home)[0]);
        const file = name => path.join(dir, name);
        t.after(() => {
            editor.dispose();
            fs.rmdirSync(home);
        });
        assert.match(writes.shift(), /init/);
        const startup = editor.submit('before binding');
        assert.deepEqual(writes, []);
        assert.equal(editor.cancel(), true);
        await assert.rejects(startup, /取消/);
        fs.writeFileSync(file('binding'), ']');
        editor.typed();
        assert.equal(editor.pending(), true);
        fs.writeFileSync(file('prompt'), '');
        const sent = editor.submit("/tmp/foo'bar.sh");
        assert.deepEqual(writes, ['\x18\x1d']);
        assert.equal(editor.cancel(), true);
        await assert.rejects(sent, /取消/);
        assert.equal(editor.cancel(), false);
        assert.equal(fs.existsSync(file('request')), false);
        const busy = editor.command('echo launch');
        fs.renameSync(file('request'), file('busy'));
        await assert.rejects(busy, /手动输入/);
        fs.writeFileSync(file('binding'), '^');
        const ok = editor.command('echo launch');
        fs.renameSync(file('request'), file('active'));
        let acknowledged = false;
        ok.then(() => { acknowledged = true; });
        await delay(80);
        assert.equal(acknowledged, false, 'ZLE pickup is not top level execution yet');
        fs.renameSync(file('active'), file('started'));
        await ok;
        assert.equal(writes.at(-1), '\x18\x1e');
        const late = editor.command('late');
        editor.typed('vim\r');
        assert.equal(fs.existsSync(file('request')), false);
        await assert.rejects(late, /取消/);
    });
}

// POSIX 上用实际 bind 验证键表和冲突，隔离用户启动文件与历史。
test('Bash installs one shared dispatch key without replacing a Vi binding', {
    skip: process.platform === 'win32' && 'requires POSIX Bash',
}, t => {
    const base = require('node:os').tmpdir();
    const home = fs.mkdtempSync(path.join(base, 'readline-'));
    const editor = createPosixEditor({ write() {} }, 'bash', home);
    const dir = path.join(home, fs.readdirSync(home)[0]);
    t.after(() => {
        editor.dispose();
        fs.rmdirSync(home);
    });
    const options = {
        cwd: dir, timeout: 10000, encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: home, HISTFILE: '/dev/null', INPUTRC: '/dev/null', TERM: 'xterm' },
    };
    const args = ['--noprofile', '--norc'];
    const version = execFileSync('bash', [...args, '-c', 'echo "$BASH_VERSION"'], options);
    if (/^(?:[123]\.|4\.[012]\.)/.test(version)) return t.skip('requires Bash 4.3 or later');
    execFileSync('bash', [...args, '-i', '-c', [
        String.raw`bind -m vi-command -x '"\C-x\C-]":echo reserved' || exit 10`,
        '. ./init || exit 11',
        '[[ -s binding && $(<binding) != "]" ]] || exit 12',
        '[[ $(bind -m vi-command -X) == *reserved* ]] || exit 13',
        String.raw`key='"\C-x\C-'"$(<binding)"'"'`,
        'for map in emacs vi-insert vi-command; do',
        '    bind -m "$map" -X | grep -F "$key" | grep -F "/dispatch" >/dev/null || exit 14',
        'done',
        ': > binding',
        String.raw`bind -m vi-command -x '"\C-x\C-^":echo occupied' || exit 15`,
        String.raw`bind -m vi-command -x '"\C-x\C-_":echo occupied' || exit 16`,
        '. ./init || exit 17',
        '[[ -e unbound && ! -s binding ]] || exit 18',
    ].join('\n')], options);
});

test('Bash installation failure is reported before the delivery timeout without sending text', async t => {
    const base = require('node:os').tmpdir();
    const home = fs.mkdtempSync(path.join(base, 'no-binding-'));
    const writes = [];
    const editor = createPosixEditor({ process: 'bash', write: data => writes.push(data) }, 'bash', home);
    const dir = path.join(home, fs.readdirSync(home)[0]);
    t.after(() => {
        editor.dispose();
        fs.rmdirSync(home);
    });
    fs.writeFileSync(path.join(dir, 'unbound'), '');
    fs.writeFileSync(path.join(dir, 'prompt'), '');
    const result = Promise.race([editor.command('run'), new Promise(resolve => setImmediate(resolve))]);
    await assert.rejects(result, /Bash.*绑定失败/);
    assert.equal(writes.length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'request')), false);
});

test('POSIX stolen wake key expires in five seconds without sending text or leaving a request', async () => {
    const files = new Map();
    let clock = 0;
    let poll;
    const writes = [];
    const modules = {
        path: path.posix, os: { tmpdir: () => '/tmp' },
        fs: {
            mkdtempSync: () => '/editor',
            writeFileSync: (file, data) => files.set(file, data),
            readFileSync: file => files.get(file),
            existsSync: file => files.has(file),
            unlinkSync: file => files.delete(file),
            rmdirSync() {},
        },
    };
    const sandbox = {
        module: {}, require: name => modules[name], Date: { now: () => clock },
        setTimeout: fn => { poll = fn; }, clearTimeout() {},
    };
    const source = require.resolve('../VCPDistributedServer/Plugin/PTYShellExecutor/shellEditor');
    vm.runInNewContext(fs.readFileSync(source, 'utf8'), sandbox);
    const editor = sandbox.module.exports.createPosixEditor({ process: 'zsh', write: s => writes.push(s) }, 'zsh');
    files.set('/editor/prompt', '');
    files.set('/editor/binding', ']');
    const delivery = editor.submit('wrapper.sh');
    assert.deepEqual(writes.slice(1), ['\x18\x1d']);
    clock = 5000;
    poll();
    await assert.rejects(delivery, /取消投递/);
    assert.equal(files.has('/editor/request'), false);
    editor.dispose();
    assert.equal(files.size, 0);
});

function fixture(t) {
    const base = require('node:os').tmpdir();
    const home = fs.mkdtempSync(path.join(base, 'duplex-'));
    let count = 0;
    const writes = [];
    const editor = createShellEditor({ write: data => writes.push(data) }, () => count++, assert.fail, home);
    const dir = path.join(home, fs.readdirSync(home)[0]);
    t.after(() => {
        editor.dispose();
        fs.rmdirSync(home);
    });
    return { editor, writes, count: () => count, file: name => path.join(dir, name) };
}

test('only the newest editor confirmation releases input, disposal ignores late replies', async t => {
    const { editor, count, file } = fixture(t);
    editor.probe();
    await delay(140);
    const old = fs.readFileSync(file('probe'), 'utf8');
    editor.probe();
    fs.writeFileSync(file('empty'), old);
    await delay(240);
    assert.equal(count(), 0);
    const current = fs.readFileSync(file('probe'), 'utf8');
    assert.notEqual(current, old);
    fs.writeFileSync(file('empty'), current);
    await delay(200);
    assert.equal(count(), 1);
    editor.probe();
    editor.dispose();
    await delay(100);
    assert.equal(count(), 1);
});

test('a stolen wake key never exposes command text and the request can be cancelled', async t => {
    const { editor, file, writes } = fixture(t);
    fs.writeFileSync(file('binding'), 'F12');
    const sent = editor.submit("echo '中文'");
    assert.equal(fs.readFileSync(file('request'), 'utf8'), "echo '中文'");
    assert.deepEqual(writes, ['\x1b[24~']);
    assert.equal(editor.cancel(), true);
    await assert.rejects(sent, /取消/);
    assert.equal(fs.existsSync(file('request')), false);
});

function run(script) {
    const source = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; " + script;
    execFileSync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64'),
    ], { stdio: 'inherit', windowsHide: true, timeout: 10000 });
}

test('PowerShell keeps existing F12 and binds a free key in both Vi maps',
    { skip: process.platform !== 'win32' }, t => {
        const { editor, file } = fixture(t);
        run('Import-Module PSReadLine; Set-PSReadLineOption -EditMode Vi; '
            + 'Set-PSReadLineKeyHandler -ViMode Command -Chord F12 -ScriptBlock {} -BriefDescription Existing; '
            + editor.init + '; $keys = Get-PSReadLineKeyHandler; '
            + 'if (!($keys | Where-Object Function -eq Existing)) { throw "overwrote F12" }; '
            + 'if ("F11" -notin $keys.Key -or "<F11>" -notin $keys.Key) { throw "missing Vi binding" }');
        assert.equal(fs.readFileSync(file('binding'), 'utf8'), 'F11');
    });

test('PowerShell setup is dot-sourced from a file, so the terminal echoes one short line', t => {
    const { editor, file } = fixture(t);
    assert.match(editor.init, /^\. '.+init\.ps1'$/);
    assert.ok(editor.init.length < 200);
    assert.equal(fs.readFileSync(file('init.ps1'), 'utf8'), '\ufeff' + editor.script);
});

test('PowerShell must confirm the binding before any automatic key is sent', t => {
    const { editor, writes } = fixture(t);
    assert.throws(() => editor.submit('echo test')?.catch(() => {}), /绑定/);
    assert.deepEqual(writes, []);
});

test('PowerShell installs the real key binding and idle subscriber', { skip: process.platform !== 'win32' }, t => {
    const { editor } = fixture(t);
    run(editor.init + '; if (!(Get-PSReadLineKeyHandler | Where-Object Key -eq F12)) { throw "no F12" }; '
        + 'if (!(Get-EventSubscriber -SourceIdentifier PowerShell.OnIdle)) { throw "no subscriber" }');
});

test('PowerShell handler rechecks the line at delivery, including continuation',
    { skip: process.platform !== 'win32' }, async t => {
        const { editor, writes, file } = fixture(t);
        fs.writeFileSync(file('binding'), 'F12');
        // 没有 ConPTY 时只替换编辑器和按键注册，运行实际收件、判空、提交逻辑。
        const handler = editor.script.slice(editor.script.indexOf('$global:__vcpReceive'), editor.script.indexOf('; & {'))
            .concat('; & $global:__vcpReceive')
            .replaceAll('[Microsoft.PowerShell.PSConsoleReadLine]', '[Editor]');
        const prefix = editor.script.slice(editor.script.indexOf('$global:__vcpEditor'), editor.script.indexOf('function global:'));
        const shim = [
            'class Editor {',
            '  static [void] GetBufferState([ref]$line, [ref]$pos) { $line.Value=$global:line }',
            '  static [void] Insert([string]$command) { $global:line += $command }',
            '  static [void] AcceptLine() {',
            '    $tokens = $errors = $null',
            '    $null = [Management.Automation.Language.Parser]::ParseInput($global:line,[ref]$tokens,[ref]$errors)',
            '    if ($errors.IncompleteInput -contains $true) { $global:line += [char]10; return }',
            '    $global:submitted=$global:line',
            '  }',
            '}',
        ].join('\n');
        for (const state of ['pending', 'incomplete', 'clean']) {
            const sent = editor.submit(state === 'incomplete' ? 'echo "partial' : "echo 'approved'");
            sent.catch(() => {});
            const line = state === 'pending' ? '$global:line="half" + [char]10; ' : "$global:line=''; ";
            const expected = state !== 'clean' ? '$null' : '"echo \'approved\'"';
            run(shim + '\n' + prefix + line + handler
                + '; if ($global:submitted -ne ' + expected + ') { throw "unexpected submission" }');
            if (state !== 'clean') {
                await assert.rejects(sent, state === 'pending' ? /手动输入/ : /续行/);
            } else {
                await sent;
            }
        }
        assert.deepEqual(writes, Array(3).fill('\x1b[24~'));
        let more = 0;
        for (const draft of ['echo "unclosed', 'echo "closed"']) {
            editor.sendQueued(draft + '\r', () => more++);
            run(shim + '\n' + prefix + "$global:line='" + draft + "'; " + handler);
            await delay(100);
            assert.equal(more, 1);
        }
    });
