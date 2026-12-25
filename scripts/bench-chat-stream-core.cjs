// 用法：node scripts/bench-chat-stream-core.cjs [轮数=5] [组合=steady:1,steady:10,steady:50,burst:10]
// JS 与 Rust 流式数据面对比：真实 Electron 主进程、chatHandlers 和窗口投递；假模型是另一个进程，不计入主进程。
// 每次测量用新的 Electron 进程，各方式交错进行。steady：每条回复每 20 ms 一片，10 秒，含 4 份 2 万字工具返回；burst：20 万字尽快发完。
const electron = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const repo = path.resolve(__dirname, '..');
const MODES = {
    'js-scan': { chatStreamCore: 'js', mainChatStreamFacts: false },
    'js-facts': { chatStreamCore: 'js', mainChatStreamFacts: true },
    rust: { chatStreamCore: 'rust', mainChatStreamFacts: true },
};
const event = content => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
const RECEIPT = `<<<[END_TOOL_REQUEST]>>>\n<<<[ROLE_DIVIDE_USER]>>>\n[[VCP调用结果信息汇总:\n- 工具名称: 示例\n- 返回内容: ${'结果 data '.repeat(2500)}\nVCP调用结果结束]]\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const TEXT = '这是一段普通回复 text，';

if (process.argv[2] === 'server') serve();
else if (process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE) measure();
else drive();

function serve() {
    // 主进程会改写请求路径，因此按请求体里的消息编号区分。
    require('node:http').createServer(async (request, reply) => {
        const kind = /"(warm|burst|steady)-\d+"/.exec(Buffer.concat(await request.toArray()))?.[1];
        if (!kind) { reply.writeHead(400).end(); return; }
        reply.writeHead(200, { 'content-type': 'text/event-stream' });
        reply.socket.setNoDelay(true);
        if (kind === 'warm') { reply.end(`${event('暖机')}data: [DONE]\n\n`); return; }
        if (kind === 'burst') {
            reply.end(`${event(TEXT).repeat(Math.ceil(200_000 / TEXT.length))}data: [DONE]\n\n`);
            return;
        }
        let tick = 0;
        const began = performance.now();
        const timer = setInterval(() => {
            // 按时间表补发，计时器粗也不改变总量
            for (const due = Math.min(500, (performance.now() - began) / 20); tick < due; tick++) reply.write(event(tick % 100 === 99 && tick < 400 ? RECEIPT : TEXT));
            if (tick >= 500) { clearInterval(timer); reply.end('data: [DONE]\n\n'); }
        }, 5);
    }).listen(0, '127.0.0.1', function () { process.send(this.address().port); });
}

function measure() {
    const { app, BrowserWindow, ipcMain } = electron;
    const [root, mode, kind, count] = [process.argv[2], process.argv[3], process.argv[4], Number(process.argv[5])];
    app.setPath('userData', path.join(root, 'profile'));
    app.commandLine.appendSwitch('mute-audio');
    const watchdog = setTimeout(() => { console.error('bench timeout'); app.exit(2); }, 120_000);
    console.log = () => {};
    const fallbacks = [], warn = console.warn;
    console.warn = (...args) => { if (String(args[0]).startsWith('[StreamCore]')) fallbacks.push(args.join(' ')); warn(...args); };
    app.whenReady().then(async () => {
        fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ ...MODES[mode], enableContextCompaction: true }));
        fs.writeFileSync(path.join(root, 'page.html'), `<!doctype html><meta charset="utf-8"><body><pre id="p"></pre><script>
            const ends = new Set(); let shown = '', frame = 0;
            // 与真实客户端一样按帧写 DOM；逐片写会把页面自己的耗时算进来
            const paint = () => { frame = 0; shown = shown.slice(-2000); document.getElementById('p').textContent = shown; };
            chatAPI.onVCPStreamEvent(event => {
                if (event.type === 'end' || event.type === 'error') ends.add(event.messageId + ':' + event.type + ':' + (event.terminalMessage?.content.length ?? 0));
                else if (event.messageId.endsWith('-0')) { shown += event.chunk?.choices?.[0]?.delta?.content ?? ''; frame ||= requestAnimationFrame(paint); }
            });
            window.ask = (kind, i) => { chatAPI.sendToVCP('${process.env.BENCH_ORIGIN}/v1/chat/completions', '', [], { stream: true }, kind + '-' + i, false, { agentId: 'a', topicId: 'topic' + i, agentName: '甲' }); };
            window.typed = [];
            addEventListener('keydown', () => { const n = typed.push(0) - 1; requestAnimationFrame(() => { typed[n] = performance.timeOrigin + performance.now(); }); });
            window.ready = true;
        </script>`);
        ipcMain.on('app-features:inactive-folders', e => { e.returnValue = []; });
        const window = new BrowserWindow({ show: false, width: 500, height: 400, webPreferences: {
            preload: path.join(repo, 'preloads/chat.js'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
        window.webContents.setAudioMuted(true);
        const run = code => window.webContents.executeJavaScript(code);
        require('../modules/ipc/chatHandlers').initialize(window, { USER_DATA_DIR: root, APP_DATA_ROOT_IN_PROJECT: root,
            historyMutationQueue: { readCached: async () => [{ id: 'u', role: 'user', content: '问题'.repeat(2000) }] }, topicAdmission: { queuePreview: () => [] },
            agentConfigManager: { readAgentConfig: async () => ({ contextTokenLimit: 1_000_000 }) }, getMainWindow: () => window });
        window.showInactive();
        await window.loadFile(path.join(root, 'page.html'));
        const core = mode === 'rust' ? require('../modules/services/chatStreamCore').streamCore() : null;
        core?.ensure();
        while (core && !core.ready) await new Promise(resolve => setTimeout(resolve, 10));
        await run("ask('warm', 1)");
        await until(async () => await run('ends.size') === 1);
        await run('ends.clear()');
        await new Promise(resolve => setTimeout(resolve, 500));

        const interval = 25, typedAt = [], delays = [];
        const settle = require('node:perf_hooks').monitorEventLoopDelay({ resolution: 1 });
        settle.enable();
        const opened = core?.opened;
        const idle = core && usage(core.pid), before = usage(process.pid); // 同步调用，必须在计时之前
        await new Promise(resolve => setTimeout(resolve, 300));
        const base = process.memoryUsage().rss, began = performance.now();
        for (let i = 0; i < count; i++) void run(`ask('${kind}', ${i})`);
        // 按固定时间表敲键，延迟从计划时刻算起；主进程卡住时迟到的部分也计入。
        let due = began;
        const timer = setInterval(() => {
            const now = performance.now();
            while (due <= now) {
                typedAt.push(performance.timeOrigin + due);
                delays.push(now - due);
                window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'a' });
                due += interval;
            }
        }, 5);
        await until(async () => await run('ends.size') === count, 20);
        const elapsed = performance.now() - began;
        clearInterval(timer);
        settle.disable();
        await new Promise(resolve => setTimeout(resolve, 200));
        const after = usage(process.pid), busy = core && usage(core.pid), { peak } = after; // 峰值由系统记录，主线程卡住时也不会漏
        const painted = await run('typed'), latency = painted.map((at, i) => at - typedAt[i]).filter(value => value > 0);
        const ends = await run('[...ends]');
        if (ends.some(end => !end.includes(':end:')) || new Set(ends.map(end => end.split(':')[2])).size !== 1) throw new Error(`终稿不对：${ends}`);
        if (core && (core.opened - opened !== count || fallbacks.length)) throw new Error(`只有 ${core.opened - opened} 条由 Rust 处理：${fallbacks}`);
        process.stdout.write(`${JSON.stringify({ mode, kind, count, seconds: elapsed / 1000,
            mainCpu: after.cpu - before.cpu, coreCpu: core ? busy.cpu - idle.cpu : 0,
            keyP50: percentile(latency, 0.5), keyP99: percentile(latency, 0.99), keyMax: Math.max(...latency),
            loopP99: settle.percentile(99) / 1e6, loopMax: settle.max / 1e6,
            mainPeakMB: peak / 2 ** 20, mainGrowMB: (peak - base) / 2 ** 20, corePeakMB: core ? busy.peak / 2 ** 20 : 0 })}\n`);
        clearTimeout(watchdog);
        core?.forceStop();
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
async function until(predicate, ms = 50) { while (!await predicate()) await new Promise(resolve => setTimeout(resolve, ms)); }
function percentile(values, q) { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]; }
/** 某个进程的累计 CPU（毫秒）和内存峰值；同步调用，只在计时区间两端执行。
 *  Windows 用周期计数换算：常规 CPU 时间按 15.6 ms 节拍采样，对一阵一阵的短任务误差太大。 */
function usage(pid) {
    const script = `Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool QueryProcessCycleTime(IntPtr h, out ulong c);';`
        + `$p=Get-Process -Id ${pid};[uint64]$c=0;[void][W.K]::QueryProcessCycleTime($p.Handle,[ref]$c);`
        + `"$($c / (Get-ItemPropertyValue 'HKLM:/HARDWARE/DESCRIPTION/System/CentralProcessor/0' '~MHz') / 1000) $($p.PeakWorkingSet64)"`;
    const out = process.platform === 'win32'
        ? spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true }).stdout
        : (() => { const [cpu, rss] = spawnSync('ps', ['-o', 'cputimes=,rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().split(/\s+/).map(Number); return `${cpu * 1000} ${rss * 1024}`; })();
    const [cpu, peak] = out.trim().split(' ').map(Number);
    if (!(cpu >= 0 && peak > 0)) throw new Error(`读不到进程用量：${out}`);
    return { cpu, peak };
}

async function drive() {
    const rounds = Number(process.argv[2] || 5);
    const plans = (process.argv[3] || 'steady:1,steady:10,steady:50,burst:10').split(',').map(item => item.split(':'));
    const server = spawn(process.execPath, [__filename, 'server'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const port = await new Promise(resolve => server.once('message', resolve));
    const rows = [];
    try {
        for (let round = 0; round < rounds; round++) for (const [kind, count] of plans) {
            const names = Object.keys(MODES);
            const order = names.map((_, i) => names[(i + round) % names.length]);
            for (const mode of round % 2 ? order.reverse() : order) {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-core-bench-'));
                try {
                    const child = spawn(electron, [__filename, dir, mode, kind, count], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, BENCH_ORIGIN: `http://127.0.0.1:${port}` } });
                    let out = '';
                    child.stdout.on('data', data => { out += data; });
                    const status = await new Promise(resolve => child.once('close', resolve));
                    const line = out.split('\n').find(text => text.startsWith('{"mode"'));
                    if (status !== 0 || !line) throw new Error(`测量失败：${mode} ${kind} ${count}（${status}）${out.slice(0, 500)}`);
                    rows.push(JSON.parse(line));
                    console.log(line);
                } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
            }
        }
    } finally { server.kill(); }
    const fields = ['seconds', 'mainCpu', 'coreCpu', 'keyP50', 'keyP99', 'keyMax', 'loopP99', 'loopMax', 'mainPeakMB', 'mainGrowMB', 'corePeakMB'];
    const summary = [];
    for (const [kind, count] of plans) for (const mode of Object.keys(MODES)) {
        const mine = rows.filter(row => row.mode === mode && row.kind === kind && row.count === Number(count));
        summary.push({ load: `${kind} N=${count}`, mode, ...Object.fromEntries(fields.map(field => [field, +percentile(mine.map(row => row[field]), 0.5).toFixed(1)])) });
    }
    console.log('中位数：');
    console.table(summary);
}
