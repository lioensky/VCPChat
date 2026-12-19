// 在真实的 Bash / Zsh 伪终端里验证用户与 Agent 共用终端（VCPDistributedServer/Plugin/PTYShellExecutor）。
// 只替换 electron 和侧栏请求；隔离用户的启动文件与历史。Windows 上跳过。
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setTimeout: pause } = require('node:timers/promises');

const posix = process.platform !== 'win32';
const plugin = path.join(__dirname, '../VCPDistributedServer/Plugin/PTYShellExecutor/PTYShellExecutor.impl.js');

function usable(shell) {
    const version = shell === 'bash' ? '(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 403 ))' : 'true';
    return posix && spawnSync(shell, ['-c', version]).status === 0;
}

let terminal;
let home;
const original = Module._load;

function load() {
    if (terminal) return terminal;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'posix-pty-')));
    // 空的启动文件：macOS 的 zsh 没有 .zshrc 时会先进入新用户向导
    for (const name of ['.zshrc', '.bash_profile']) fs.writeFileSync(path.join(home, name), "PS1='ready> '\n");
    Object.assign(process.env, { HOME: home, ZDOTDIR: home, HISTFILE: path.join(home, 'history') });
    Module._load = function (request, ...rest) {
        if (request === 'electron') {
            return { BrowserWindow: class {}, ipcMain: { on() {}, handle() {}, removeListener() {}, removeHandler() {} }, clipboard: {}, nativeTheme: { on() {}, off() {}, removeListener() {} } };
        }
        if (request.endsWith('modules/ipc/terminalHandlers')) return { requestTerminalView: async () => true };
        return original.call(this, request, ...rest);
    };
    terminal = require(plugin);
    return terminal;
}

after(() => {
    terminal?.cleanup();
    Module._load = original;
    if (home) fs.rmSync(home, { recursive: true, force: true });
});

for (const shell of ['bash', 'zsh']) {
    test(`${shell}: 用户与 Agent 在同一个真实终端里交替输入`, { skip: !usable(shell) && `需要可用的 ${shell}`, timeout: 60000 }, async t => {
        const pty = load();
        pty.restartSession(shell);
        let screen = '';
        const detach = pty.attachMirror({ onData: data => { screen += data; } });
        t.after(detach);
        const until = async (check, what) => {
            const end = Date.now() + 10000;
            while (!check()) {
                assert.ok(Date.now() < end, `${what} 超时：${JSON.stringify(screen.slice(-600))}`);
                await pause(30);
            }
        };
        const run = async command => (await pty.processToolCall({ command })).content[0].text.trim();
        const file = name => path.join(home, `${shell}-${name}`);

        await t.test('Agent 命令返回输出，工作目录留在会话里', async () => {
            assert.equal(await run('echo first'), 'first');
            await run(`mkdir -p ${file('dir')} && cd ${file('dir')}`);
            assert.equal(await run('pwd'), file('dir'));
        });

        await t.test('用户执行 cd 后，Agent 沿用新目录', async () => {
            pty.writeSessionInput(`cd ${home}; echo moved > ${file('moved')}\r`);
            await until(() => fs.existsSync(file('moved')), '用户命令');
            assert.equal(await run('pwd'), home);
        });

        await t.test('用户留着半行时不拼接，清空后恢复', async () => {
            pty.writeSessionInput(`echo half > ${file('half')}`);
            await until(() => screen.includes('echo half'), '半行回显');
            await assert.rejects(run(`echo agent > ${file('agent')}`), /手动输入/);
            assert.equal(fs.existsSync(file('agent')), false);
            assert.equal(fs.existsSync(file('half')), false);
            pty.writeSessionInput('\r');
            await until(() => fs.existsSync(file('half')), '提交半行');
            assert.equal(fs.readFileSync(file('half'), 'utf8'), 'half\n');
            assert.equal(await run('echo again'), 'again');
        });

        await t.test('命令运行中输入的两行排队，结束后按序执行', async () => {
            const log = file('order');
            const running = run(`sleep 1; echo agent >> ${log}`);
            await until(() => pty.getSessionState().busy, '命令开始');
            for (const key of `echo one >> ${log}\recho two >> ${log}\r`) pty.writeSessionInput(key);
            assert.match(pty.getSessionState().inputQueue, /等待发送/);
            await running;
            await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').split('\n').length > 3, '排队输入');
            assert.equal(fs.readFileSync(log, 'utf8'), 'agent\none\ntwo\n');
        });

        await t.test('Ctrl+C 立即中断，之后仍可继续', async () => {
            const started = Date.now();
            const running = run(`echo go > ${file('go')}; sleep 30`).then(text => text, error => error.message);
            await until(() => fs.existsSync(file('go')), '长命令开始');
            pty.writeSessionInput('\x03');
            await until(() => !pty.getSessionState().unresolved && !pty.getSessionState().busy, '中断收尾');
            assert.match(await running, /已中断/);
            assert.ok(Date.now() - started < 10000);
            assert.equal(await run('echo alive'), 'alive');
        });

        await t.test('InterruptShell 中断后，期间输入的行照常发出', async () => {
            const running = run(`echo go > ${file('stop')}; sleep 30`).catch(error => error.message);
            await until(() => fs.existsSync(file('stop')), '长命令开始');
            pty.writeSessionInput(`echo queued > ${file('queued')}\r`);
            await pty.processToolCall({ command: 'InterruptShell' });
            assert.match(await running, /Ctrl\+C/);
            await until(() => fs.existsSync(file('queued')), '排队输入');
            assert.equal(await run('echo resumed'), 'resumed');
        });

        await t.test('重建会话时提示未发送的输入，不转给新进程', async () => {
            const running = run('sleep 30').catch(error => error.message);
            await until(() => pty.getSessionState().busy, '命令开始');
            await pause(300);
            pty.writeSessionInput(`echo lost > ${file('lost')}\r`);
            pty.restartSession(shell);
            await running;
            assert.match(pty.getSessionState().inputQueue, /未发送/);
            assert.equal(await run('echo fresh'), 'fresh');
            assert.equal(fs.existsSync(file('lost')), false);
        });
    });
}
