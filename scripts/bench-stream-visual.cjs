// Run: node scripts/bench-stream-visual.cjs [--root=<另一份源码目录>] [--only=<场景名片段>]
// 真实 messageRenderer + 真实样式 + 真实滚动跟随；量每帧脚本、排版、绘制和输入延迟。
// --root 让前后两份源码用同一个脚本、交替运行对比。
const electron = require('electron');
const path = process.type === 'renderer' ? null : require('node:path');
const arg = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
if (!process.versions.electron) {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vchat-visual-'));
    try {
        const child = require('node:child_process').spawnSync(electron, [__filename, `--profile=${dir}`, ...process.argv.slice(2)], { stdio: 'inherit' });
        process.exitCode = child.status ?? 1;
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
} else if (process.type === 'renderer') {
    const { contextBridge, ipcRenderer } = electron;
    contextBridge.exposeInMainWorld('listenStream', fn => { ipcRenderer.on('bench:chunk', (_, packet) => fn(packet)); });
} else {
    const { app, BrowserWindow } = electron;
    const { pathToFileURL } = require('node:url');
    app.setPath('userData', arg('profile'));
    app.commandLine.appendSwitch('mute-audio');
    app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
    const watchdog = setTimeout(() => { console.error('bench timeout'); app.exit(2); }, 90000);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    // 固定内容：段落、列表、代码、HTML 卡片都有；不同消息只差编号。
    const article = i => [
        `## 第 ${i} 位发言\n\n`,
        '这一段用来模拟群聊里的普通正文，长度接近真实回复，包含 **加粗**、`行内代码` 和一般的中文标点。'.repeat(3) + '\n\n',
        Array.from({ length: 8 }, (_, k) => `- 第 ${k + 1} 条：说明文字，约三十个字，用来产生列表节点和换行\n`).join('') + '\n',
        '```js\n' + Array.from({ length: 24 }, (_, k) => `const value${k} = compute(${k}, "stream"); // 第 ${k} 行\n`).join('') + '```\n\n',
        `<div style="padding:12px;border-radius:8px;background:#234"><h3>卡片</h3>${Array.from({ length: 10 }, (_, k) => `<div style="display:flex;gap:8px"><span>${k}</span><p>卡片内的一行文字 ${k}</p></div>`).join('')}</div>\n\n`,
        '| 列一 | 列二 | 列三 |\n|---|---|---|\n' + Array.from({ length: 12 }, (_, k) => `| ${k} | 表格内容 ${k} | ${k * 7} |\n`).join('') + '\n',
        '结尾再来两段普通正文，保证最后一个活动尾巴不是特殊块。'.repeat(6) + '\n\n',
    ].join('');
    const receipt = '[[VCP调用结果信息汇总:\n- 工具名称: BenchReader\n- 执行状态: ✅ SUCCESS\n- 返回内容: '
        + Array.from({ length: 1500 }, (_, k) => `第 ${k} 行：path/to/file-${k}.js 一段回执正文，内容固定，用来模拟超长结果。`).join('\n')
        + '\nVCP调用结果结束]]\n\n';
    const scenarios = [
        { name: 'text-1', n: 1 }, { name: 'text-3', n: 3 }, { name: 'text-8', n: 8 },
        { name: 'receipt-1', n: 1, receipt: true }, { name: 'receipt-8', n: 8, receipt: true },
        { name: 'away-3', n: 3, away: true },
        // 缩小版面、截短正文，让 8 路全部留在视口内：只剩共享预算起作用。
        { name: 'dense-8', n: 8, dense: 900 },
    ].filter(({ name }) => name.includes(arg('only') || ''));
    const STEP_MS = 24, CHUNK = 14;

    app.whenReady().then(async () => {
        const w = new BrowserWindow({ width: 1100, height: 820, show: false, focusable: false, webPreferences: { preload: __filename, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
        const wc = w.webContents;
        wc.setAudioMuted(true);
        wc.on('console-message', event => { if (event.level === 'error') console.error(event.message); });
        // 源码目录没有自己的 node_modules（worktree、导出的旧版本）时，改用脚本能找到的那一份。
        const modules = path.dirname(path.dirname(require.resolve('css-tree/package.json')));
        wc.session.webRequest.onBeforeRequest({ urls: ['file:///*/node_modules/*'] }, ({ url }, reply) => {
            const target = pathToFileURL(modules).href + url.slice(url.indexOf('/node_modules/') + 13);
            reply(url === target ? {} : { redirectURL: target });
        });
        w.showInactive();
        const root = pathToFileURL(path.resolve(arg('root') || path.join(__dirname, '..')) + path.sep).href;
        await w.loadFile(path.join(__dirname, 'bench-stream-visual.html'), { query: { root } });
        await wc.executeJavaScript('ready');
        wc.debugger.attach('1.3');
        const cdp = (method, params) => wc.debugger.sendCommand(method, params);
        await cdp('Performance.enable');
        const metrics = async () => Object.fromEntries((await cdp('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
        // 绘制不在 Performance.getMetrics 里，从时间线取主线程的 Paint / PrePaint / Layerize / Commit。
        let paintUs = 0, traceDone = null;
        const PAINT = new Set(['Paint', 'PrePaint', 'Layerize', 'Commit']);
        wc.debugger.on('message', (_, method, params) => {
            if (method === 'Tracing.dataCollected') for (const e of params.value) if (e.ph === 'X' && PAINT.has(e.name)) paintUs += e.dur || 0;
            if (method === 'Tracing.tracingComplete') traceDone?.();
        });
        for (const { name, n, receipt: withReceipt, away, dense } of scenarios) {
            await wc.executeJavaScript(`reset(${n},${Boolean(away)},${Boolean(dense)})`);
            const texts = Array.from({ length: n }, (_, i) => article(i).slice(0, dense) + (dense ? '\n```\n' : ''));
            // 回执是后端拼进来的一个整块，落在列表和代码块之间；各路错开三拍。
            const streams = texts.map((text, i) => {
                const cut = value => value.match(new RegExp(`[^]{1,${CHUNK}}`, 'g'));
                if (!withReceipt) return cut(text);
                const at = text.indexOf('```js');
                return [...cut(text.slice(0, at)), ...Array(i * 3).fill(''), receipt, ...cut(text.slice(at))];
            });
            const steps = Math.max(...streams.map(chunks => chunks.length));
            paintUs = 0;
            await cdp('Tracing.start', { categories: 'devtools.timeline', transferMode: 'ReportEvents' });
            const before = await metrics();
            await wc.executeJavaScript('begin()');
            const input = setInterval(() => {
                for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 5, y: 5, button: 'left', clickCount: 1 });
            }, 37);
            const started = performance.now();
            for (let k = 0; k < steps; k++) {
                for (let i = 0; i < n; i++) {
                    if (streams[i][k]) wc.send('bench:chunk', { id: 'm' + i, text: streams[i][k] });
                }
                await sleep(Math.max(0, started + (k + 1) * STEP_MS - performance.now()));
            }
            clearInterval(input);
            const page = await wc.executeJavaScript('end()');
            const after = await metrics();
            const done = new Promise(resolve => { traceDone = resolve; });
            await cdp('Tracing.end'); await done;
            const ms = key => +((after[key] - before[key]) * 1000).toFixed(0);
            const rest = await wc.executeJavaScript(`finish(${JSON.stringify(texts.map(text => text.length))})`);
            console.log(JSON.stringify({ name, scriptMs: ms('ScriptDuration'), layoutMs: ms('LayoutDuration'), styleMs: ms('RecalcStyleDuration'),
                paintMs: +(paintUs / 1000).toFixed(0), layouts: after.LayoutCount - before.LayoutCount, ...page, ...rest }));
            if (!rest.complete) throw Error(`${name}: 终稿不完整`);
        }
        clearTimeout(watchdog); app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
