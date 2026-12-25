// Run: node scripts/probe-stream-runtime-electron.mjs
// 用真实 main.js 隔离验证驻留、外部连接和强制结束后的恢复。独立数据目录、本地假模型、空闲端口；窗口静音、放在屏幕外、不抢焦点。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { run as cli } from './vchat-runtime.mjs';

const electron = createRequire(import.meta.url)('electron');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(process.env.VCPCHAT_PROBE_DIR || os.tmpdir(), 'vchat-runtime-probe-'));
const appData = path.join(work, 'AppData'), hook = path.join(work, 'hook.cjs');
const history = () => JSON.parse(fs.readFileSync(path.join(appData, 'UserData', 'probe', 'topics', 't1', 'history.json'), 'utf8'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label, ms = 40000) {
    const deadline = Date.now() + ms;
    for (;;) {
        let value;
        try { value = await predicate(); } catch { value = null; }
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
        await sleep(50);
    }
}
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };

// 只改窗口的摆放、授权窗口的回答；其余都是应用自己的代码
write(hook, `const { app, BrowserWindow, dialog } = require('electron');
app.commandLine.appendSwitch('mute-audio');
const inactive = BrowserWindow.prototype.showInactive;
BrowserWindow.prototype.show = function () { this.setSkipTaskbar(true); this.setPosition(-20000, -20000); inactive.call(this); };
BrowserWindow.prototype.focus = function () {};
dialog.showMessageBox = async options => { process.send({ dialog: options.message + options.detail }); return { response: 1 }; };
process.on('message', message => {
    if (message === 'close') BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('main.html')).close(); // 等同 Alt+F4
    if (message === 'quit') { app.isQuitting = true; app.quit(); } // 与托盘“退出”相同
    if (message === 'shutdown') BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('main.html')).emit('session-end'); // 系统关机时窗口收到的事件
    if (message === 'windows') process.send({ windows: BrowserWindow.getAllWindows().map(window => window.isVisible()) });
});
`);

const model = { requests: 0, stops: 0, stream: null };
const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', part => { body += part; });
    request.on('end', () => {
        if (request.url.includes('interrupt')) { model.stops++; response.end('{}'); return; }
        if (!request.url.includes('completions') || JSON.parse(body).stream !== true) { response.end('{"data":[],"choices":[]}'); return; }
        model.requests++;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        model.stream = { say: text => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`), done: () => response.end('data: [DONE]\n\n') };
    });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

write(path.join(appData, 'settings.json'), { uiMode: 'next', enableDistributedServer: false, vcpServerUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, vcpApiKey: 'probe',
    assistantEnabled: false, mainChatStreamHost: true, streamRuntime: { remote: true } });
write(path.join(appData, 'Agents', 'probe', 'config.json'), { name: '探针', model: 'probe', streamOutput: true, promptMode: 'original', originalSystemPrompt: 'x', systemPrompt: 'x', topics: [{ id: 't1', name: '话题', createdAt: 1 }] });
write(path.join(appData, 'UserData', 'probe', 'topics', 't1', 'history.json'), []);

const children = new Set();
const { resolveBinary } = createRequire(import.meta.url)('../modules/services/chatStreamCore/client.js');
/** 应用自己启动的 Rust 流式数据面；没有对应二进制的平台为 null。 */
const checkCore = process.platform === 'win32' && fs.existsSync(resolveBinary());
const corePid = parent => Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-CimInstance Win32_Process -Filter "Name='chat_stream_core.exe' AND ParentProcessId=${parent}").ProcessId`], { encoding: 'utf8', windowsHide: true }));
const running = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const cores = { seen: 0, left: [] };
/** 应用已结束：它的数据面进程也必须随之结束。 */
async function coreGone(pid) {
    if (!pid) return;
    for (let i = 0; i < 40 && running(pid); i++) await sleep(50);
    if (running(pid)) { cores.left.push(pid); process.kill(pid); }
}
async function launch() {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    const child = spawn(electron, ['-r', hook, '.', `--remote-debugging-port=${port}`], { cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
        env: { ...process.env, VCPCHAT_APP_DATA_DIR: appData, VCPCHAT_E2E_TEST: '1' } });
    children.add(child);
    const started = { child, port, errors: '', dialogs: [], windows: null, exited: new Promise(resolve => child.once('exit', async code => { children.delete(child); await coreGone(started.core); resolve(code); })) };
    child.stderr.on('data', part => { started.errors = (started.errors + part).slice(-6000); });
    child.on('message', message => { if (message.dialog) started.dialogs.push(message.dialog); if (message.windows) started.windows = message.windows; });
    started.browser = await until(() => puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }), 'Electron 启动');
    started.page = async () => {
        const page = await until(async () => (await started.browser.pages()).find(candidate => candidate.url().includes('main.html')), '主窗口');
        await page.waitForFunction(() => document.documentElement.dataset.vcpRendererReady === 'true', { timeout: 60000, polling: 100 });
        return page;
    };
    started.visible = async () => { started.windows = null; child.send('windows'); return until(() => started.windows, '窗口状态'); };
    return started;
}
async function open(page) {
    await page.waitForSelector('[data-item-id="probe"]', { timeout: 30000, polling: 100 });
    await page.evaluate(() => { if (!document.querySelector('[data-item-id="probe"]').classList.contains('active')) document.querySelector('[data-item-id="probe"]').click(); });
    await page.waitForFunction(() => window.currentTopicId === 't1' || document.getElementById('messageInput')?.disabled === false, { timeout: 30000, polling: 100 });
}
async function ask(page, text) {
    const before = model.requests;
    await page.evaluate(value => { const input = document.getElementById('messageInput'); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('sendMessageBtn').click(); }, text);
    await until(() => model.requests === before + 1, `模型请求：${text}`);
    if (checkCore && !app.core) { app.core = await until(() => corePid(app.child.pid), '流式数据面启动'); cores.seen++; }
    return model.stream;
}
const shows = (page, text) => page.waitForFunction(value => document.getElementById('chatMessages').textContent.includes(value), { timeout: 20000, polling: 100 }, text);
let token = '';
const command = async (...args) => { let out = ''; await cli([...args, '--app-data', appData], { env: { VCHAT_RUNTIME_TOKEN: token }, stdout: { write: value => { out += value; } }, stderr: { write() {} } }); return out; };
const step = text => console.log(`通过：${text}`);

let app;
try {
    app = await launch();
    let page = await app.page();
    await open(page);
    let stream = await ask(page, '第一问');
    stream.say('关窗前');
    await shows(page, '关窗前');
    token = (await command('authorize', '--stop', '--tail')).trim();
    assert.match(app.dialogs[0], /VChat CLI/);
    assert.match(await command('status'), /正在生成 {2}探针/);
    step('外部程序经用户允许后看到运行状态');

    await page.evaluate(() => { void window.chatAPI.desktopLaunchVchatApp('open-project-forge-window'); });
    const forge = await until(async () => (await app.browser.pages()).find(candidate => candidate.url().includes('projectforge.html')), 'V工程窗口');
    await forge.waitForFunction(() => document.getElementById('reply-status').textContent === '正在生成 1 条回复', { timeout: 20000, polling: 100 });
    step('V工程标题栏显示正在生成的回复');

    await until(async () => (await app.visible()).filter(Boolean).length === 2, 'V工程窗口显示出来');
    await forge.close();
    // 右上角关闭仍按原来的意思：有回复在生成时先询问
    await page.evaluate(() => { document.querySelector('#nextUiCloseBtn').click(); });
    await until(() => page.evaluate(() => Boolean(document.querySelector('.vcp-close-guard-dialog'))), '关闭确认');
    await page.keyboard.press('Escape');
    await sleep(300);
    assert.equal(app.child.exitCode, null);
    app.child.send('close');
    await until(async () => (await app.visible()).every(visible => !visible), '所有窗口隐藏', 10000);
    stream.say('关窗后');
    await sleep(1500);
    assert.equal(app.child.exitCode, null);
    await page.evaluate(() => { window.flowlockManager.sessions.set('probe', { status: 'active' }); }); // 自动续聊在两轮之间
    stream.done();
    await until(() => history().at(-1)?.content === '关窗前关窗后', '关窗后保存');
    await sleep(16000);
    assert.equal(app.child.exitCode, null);
    await page.evaluate(() => { window.flowlockManager.sessions.delete('probe'); });
    step('自动续聊排好了下一轮时不退出');
    const done = Date.now();
    assert.equal(await Promise.race([app.exited, sleep(30000).then(() => '未退出')]), 0);
    assert.equal(history().filter(message => message.role === 'assistant').length, 1);
    assert.equal(fs.existsSync(path.join(appData, 'stream-runtime', 'endpoint.json')), false);
    step(`关窗后回复做完并保存一次，${Math.round((Date.now() - done) / 1000)} 秒后自行退出`);

    app = await launch();
    page = await app.page();
    await open(page);
    stream = await ask(page, '第二问');
    stream.say('隐藏前');
    await shows(page, '隐藏前');
    await page.evaluate(() => { window.probeMark = true; void window.chatAPI.desktopLaunchVchatApp('open-project-forge-window'); });
    await until(async () => (await app.visible()).filter(Boolean).length === 2, 'V工程窗口显示出来');
    app.child.send('close');
    await until(async () => (await app.visible()).filter(Boolean).length === 1, '主窗口隐藏', 10000);
    stream.say('，隐藏后');
    assert.match(await command('status'), /正在生成/);
    const again = spawn(electron, ['.'], { cwd: root, stdio: 'ignore', windowsHide: true, env: { ...process.env, VCPCHAT_APP_DATA_DIR: appData, VCPCHAT_E2E_TEST: '1' } });
    children.add(again);
    await new Promise(resolve => again.once('exit', resolve));
    children.delete(again);
    await until(async () => (await app.visible()).filter(Boolean).length === 2, '主窗口重新显示');
    assert.equal(await page.evaluate(() => window.probeMark), true, '还是原来的窗口');
    await shows(page, '隐藏前，隐藏后');
    await (await app.browser.pages()).find(candidate => candidate.url().includes('projectforge.html')).close();
    step('还开着别的窗口时关主窗口只隐藏，再次启动显示原来的窗口');

    const operationId = /操作号 (\S+)/.exec(await command('status'))[1];
    await assert.rejects(command('stop', 'stale'), /没有停止任何内容/);
    assert.match(await command('stop', operationId), /已停止/);
    await until(() => history().at(-1)?.finishReason === 'cancelled', '停止后保存');
    assert.equal(history().at(-1).content, '隐藏前，隐藏后');
    await until(() => model.stops === 1, '通知上游');
    await page.waitForFunction(() => document.getElementById('sendMessageBtn').dataset.mode !== 'interrupt', { timeout: 20000, polling: 100 });
    step('外部停止只停指定的回复，窗口随之收尾');

    stream = await ask(page, '第三问');
    stream.say('先收到的部分');
    await shows(page, '先收到的部分');
    await until(() => fs.readdirSync(path.join(appData, 'UserData.pending')).some(name => name.endsWith('.json') && fs.readFileSync(path.join(appData, 'UserData.pending', name), 'utf8').includes('先收到的部分')), '另存');
    const requests = model.requests, before = history();
    assert.equal(before.at(-1).role, 'user');
    app.child.kill('SIGKILL');
    await app.exited;

    for (const round of [1, 2]) {
        app = await launch();
        page = await app.page();
        await open(page);
        await shows(page, '应用意外退出');
        const now = history();
        assert.deepEqual(now.slice(0, before.length), before);
        assert.equal(now.length, before.length + 1);
        assert.match(now.at(-1).content, /^先收到的部分[\s\S]*应用意外退出/);
        assert.match(await command('status'), /已中断 {2}probe/);
        await sleep(3000);
        assert.equal(model.requests, requests, '不得重新请求模型');
        assert.deepEqual(history(), now);
        if (round === 1) { app.child.kill('SIGKILL'); await app.exited; }
    }
    step('强制结束后重启两次：已收到的部分只补一次并标明中断，没有重新请求');

    await command('revoke');
    await assert.rejects(command('status'), /令牌无效/);
    await page.evaluate(() => { document.querySelector('#nextUiCloseBtn')?.click(); });
    assert.equal(await Promise.race([app.exited, sleep(20000).then(() => '未退出')]), 0);
    step('没有任务时关窗照常立即退出');

    app = await launch();
    page = await app.page();
    await page.evaluate(() => { window.flowlockManager.sessions.set('probe', { status: 'active' }); });
    app.child.send('close');
    await until(async () => (await app.visible()).every(visible => !visible), '两轮之间关窗后隐藏', 10000);
    await sleep(3000);
    assert.equal(app.child.exitCode, null);
    await page.evaluate(() => { window.flowlockManager.sessions.delete('probe'); });
    assert.equal(await Promise.race([app.exited, sleep(40000).then(() => '未退出')]), 0);
    app = await launch();
    await app.page();
    app.child.send('close');
    assert.equal(await Promise.race([app.exited, sleep(20000).then(() => '未退出')]), 0);
    step('自动续聊两轮之间按 Alt+F4 留下等下一轮，没有续聊时直接退出');

    app = await launch();
    page = await app.page();
    await open(page);
    stream = await ask(page, '第四问');
    stream.say('退出前');
    await shows(page, '退出前');
    app.child.send('quit');
    assert.equal(await Promise.race([app.exited, sleep(20000).then(() => '未退出')]), 0);
    assert.equal(history().at(-1).content, '退出前');
    step('托盘退出不驻留，保存已生成的部分后退出');

    const settings = path.join(appData, 'settings.json');
    write(settings, { ...JSON.parse(fs.readFileSync(settings, 'utf8')), streamRuntime: { resident: false } });
    app = await launch();
    page = await app.page();
    await open(page);
    stream = await ask(page, '第五问');
    stream.say('关窗前');
    await shows(page, '关窗前');
    assert.equal(fs.existsSync(path.join(appData, 'stream-runtime', 'endpoint.json')), false);
    app.child.send('close');
    assert.equal(await Promise.race([app.exited, sleep(20000).then(() => '未退出')]), 0);
    assert.equal(history().at(-1).content, '关窗前');
    step('驻留关闭时，关窗保存已生成的部分后退出');

    app = await launch();
    page = await app.page();
    await open(page);
    stream = await ask(page, '第六问');
    stream.say('关机前');
    await shows(page, '关机前');
    app.child.send('shutdown');
    assert.equal(await Promise.race([app.exited, sleep(20000).then(() => '未退出')]), 0);
    assert.equal(history().at(-1).content, '关机前');
    step('收到系统关机事件时保存已生成的部分后退出');

    assert.deepEqual(cores.left, []);
    if (checkCore) { assert.equal(cores.seen, 5); step('驻留自动退出、强制结束、托盘退出、关窗退出、系统关机后，流式数据面进程都已结束'); }
} catch (error) {
    console.error(error, app?.errors);
    process.exitCode = 1;
} finally {
    for (const child of children) child.kill('SIGKILL');
    await sleep(500);
    server.closeAllConnections();
    server.close();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exit();
