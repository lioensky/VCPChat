// Run: node scripts/probe-chat-stream-entries-electron.cjs
// 隔离验证侧聊、划词助手、语音三个入口接入应用级宿主：真实 Electron、preload、chatHandlers；本地假 SSE，临时目录自带自清。
const electron = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..');

if (!process.versions.electron) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vchat-entries-probe-'));
    try {
        const child = require('node:child_process').spawnSync(electron, [__filename, dir], { stdio: 'inherit' });
        process.exitCode = child.status ?? 1;
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
} else {
    const assert = require('node:assert/strict');
    const { app, BrowserWindow, ipcMain } = electron;
    const root = process.argv[2], SIDE = 'sidechat_1_ab';
    app.setPath('userData', path.join(root, 'profile'));
    app.commandLine.appendSwitch('mute-audio');
    app.on('window-all-closed', () => {});
    const watchdog = setTimeout(() => { console.error('probe timeout'); app.exit(2); }, 90000);
    const waitFor = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        while (!await predicate()) {
            if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    const url = file => pathToFileURL(path.join(repo, file)).href;
    // 真实 feed、桥、消费端和窗口运行时；气泡、内存历史和朗读用数组代替。
    const page = `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module">
        import { createHostedStreamFeed } from '${url('modules/renderer/hostedStreamFeed.js')}';
        import { createWindowStreamRuntime } from '${url('modules/renderer/windowStreamRuntime.js')}';
        import { createChatHistoryPersistence } from '${url('modules/chat/chatHistoryPersistence.js')}';
        import { observeChatRun } from '${url('modules/renderer/chatRunObserver.js')}';
        const api = window.chatAPI, side = topic => topic === '${SIDE}';
        const view = window.view = { text: '', speech: '', settled: [], commits: 0, saves: 0, errors: [], observed: null };
        const durable = createChatHistoryPersistence({
            getHistory: () => { throw new Error('侧聊不该由窗口读回合并'); }, saveHistory: () => { view.saves++; },
            persistAssistant: (scope, message) => api.topicAdmissionPersistAssistant(scope, message) });
        const runtime = createWindowStreamRuntime({
            root: document.querySelector('#root'), contextFilter: () => true, reportError: (...a) => view.errors.push(a.map(String).join(' ')),
            streamProjection: { startStreamingMessage() {},
                appendStreamChunk(_id, value) { const text = typeof value === 'string' ? value : value?.choices?.[0]?.delta?.content ?? ''; view.text += text; },
                projectStreamTerminal: async (messageId, finishReason, context, payload) => ({ messageId, finishReason, context, content: view.text,
                    history: [payload?.terminalMessage ?? { id: messageId, role: 'assistant', content: view.text, finishReason }] }) },
            historyPersistence: { async commit(value) { const saved = side(value.context.topicId) ? await durable.commit(value) : value; view.commits++; return saved; } },
            speech: { begin() {}, append(_id, value) { view.speech += typeof value === 'string' ? value : value?.choices?.[0]?.delta?.content ?? ''; }, finish() {}, cancel() {}, dispose() {} },
            onSettled: ({ event }) => { view.settled.push(event.type); } });
        const feed = createHostedStreamFeed({ chatAPI: api });
        feed.onVCPStreamEvent(event => runtime.accept(event), () => true);
        window.ask = (url, topicId, id) => { view.text = view.speech = ''; view.settled = [];
            return api.sendToVCP(url, '', [], { stream: true }, id, false, { agentId: 'agent-a', topicId, agentName: '甲' }).then(() => true); };
        window.stop = async id => { await api.interruptVcpRequest({ messageId: id }); await runtime.cancel(id, 'user-interrupt'); return true; };
        window.saveAgain = message => api.topicAdmissionPersistAssistant({ itemType: 'agent', itemId: 'agent-a', topicId: '${SIDE}' }, message);
        api.onTopicAdmissionAdvance(() => {});
        // 与侧聊界面相同：重开后按话题看状态。
        const run = await observeChatRun({ chatAPI: api, target: { itemType: 'agent', itemId: 'agent-a', topicId: '${SIDE}' } });
        if (run) { view.observed = 'running'; run.done.then(event => { view.observed = event?.type ?? 'none'; }); }
        window.ready = true;
    </script>`;

    app.whenReady().then(async () => {
        fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ sideChatStreamHost: true, assistantStreamHost: true, voiceStreamHost: true }));
        fs.writeFileSync(path.join(root, 'page.html'), page);
        const topics = path.join(root, 'UserData', 'agent-a', 'topics');
        const sideFile = path.join(topics, SIDE, 'history.json');
        fs.mkdirSync(path.dirname(sideFile), { recursive: true });
        fs.writeFileSync(sideFile, '[]');
        const saved = () => JSON.parse(fs.readFileSync(sideFile, 'utf8'));
        let response = null, closed = false, reject = false;
        const server = require('node:http').createServer((request, reply) => {
            if (request.url.endsWith('/interrupt')) {
                reply.end('{"success":true}');
                response?.end('data: [DONE]\n\n');
                return;
            }
            if (reject) { reply.writeHead(429, { 'content-type': 'application/json' }); reply.end('{"error":{"message":"模拟限流"}}'); return; }
            reply.writeHead(200, { 'content-type': 'text/event-stream' });
            closed = false;
            reply.on('close', () => { closed = true; });
            response = reply;
            reply.write(': open\n\n');
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const origin = `http://127.0.0.1:${server.address().port}`;
        const emit = content => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        const done = () => response.end('data: [DONE]\n\n');

        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
        const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');
        let writes = 0, failWrites = 0;
        const historyQueue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData'), onHistoryWritten: () => { writes++; } });
        const write = historyQueue.write.bind(historyQueue);
        historyQueue.write = async (...args) => { if (failWrites > 0) { failWrites--; throw new Error('磁盘已满'); } return write(...args); };
        const openWindow = async () => {
            const window = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: {
                preload: path.join(repo, 'preloads/chat.js'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
            window.webContents.setAudioMuted(true);
            window.webContents.on('console-message', event => { if (event.level === 'error') console.error('[page]', event.message); });
            return window;
        };
        const load = async window => {
            window.showInactive();
            await window.loadFile(path.join(root, 'page.html'));
            await waitFor(() => window.webContents.executeJavaScript('window.ready === true'), 'page');
        };
        const main = await openWindow();
        const admission = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue, validate: async () => {}, getMainWindow: () => main, ipcMain });
        ipcMain.on('app-features:inactive-folders', event => { event.returnValue = []; });
        const hostModule = require('../modules/services/chatStreamHost');
        const createHost = hostModule.createChatStreamHost;
        hostModule.createChatStreamHost = options => createHost({ ...options, settleTimeoutMs: 500 }); // 自动重试原为 60 秒
        const chatHandlers = require('../modules/ipc/chatHandlers');
        chatHandlers.initialize(main, { USER_DATA_DIR: path.join(root, 'UserData'), APP_DATA_ROOT_IN_PROJECT: root,
            historyMutationQueue: historyQueue, topicAdmission: admission.service, agentConfigManager: { readAgentConfig: async () => ({}) }, getMainWindow: () => main });
        await load(main);

        const driver = window => {
            const run = code => window.webContents.executeJavaScript(code);
            return { run, view: () => run('view'),
                async ask(topic, id) { response = null; const sent = run(`ask('${origin}', '${topic}', '${id}')`); if (!reject) await waitFor(() => response, 'request'); return sent; },
                async settled(kind) { await waitFor(async () => (await run('view.settled'))[0] === kind, `settled ${kind}`); },
                async text(value) { await waitFor(async () => await run('view.text') === value, `text ${value}`); } };
        };
        const reload = async window => { const loaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
            window.webContents.reload(); await loaded; await waitFor(() => window.webContents.executeJavaScript('window.ready === true'), 'reloaded'); };

        // 1. 侧聊：成功写一次；重复保存不再写；停止保存已收部分。
        const side = driver(main);
        await side.ask(SIDE, 's1');
        emit('侧聊'); await side.text('侧聊'); emit('回复'); done();
        await side.settled('completed');
        assert.deepEqual([saved().map(m => m.content), writes, (await side.view()).saves], [['侧聊回复'], 1, 0]);
        assert.equal((await side.run('saveAgain({ id: "s1", role: "assistant", content: "迟到" })')).success, true);
        assert.deepEqual([saved()[0].content, writes], ['侧聊回复', 1]);
        await side.ask(SIDE, 's2');
        emit('停止前'); await side.text('停止前');
        await side.run('stop("s2")');
        await waitFor(() => saved().length === 2, 'stopped reply saved');
        await waitFor(() => closed, 'upstream closed');
        assert.deepEqual([saved()[1].content, saved()[1].finishReason, writes], ['停止前', 'cancelled', 2]);
        console.log('side success/duplicate/stop: ok');

        // 2. 侧聊：生成中刷新，不断流；新界面只看状态，等到存上。保存先失败时由宿主补存，补上才算结束。
        for (const failing of [false, true]) {
            const id = failing ? 's4' : 's3', before = writes;
            await side.ask(SIDE, id);
            emit('刷新前'); await side.text('刷新前');
            await reload(main);
            assert.equal((await side.view()).observed, 'running');
            assert.equal(closed, false);
            if (failing) failWrites = 1;
            emit('刷新后'); done();
            await waitFor(async () => (await side.view()).observed === 'committed', 'observed');
            await waitFor(() => saved().some(m => m.id === id), 'saved after reload');
            assert.deepEqual([saved().at(-1).content, writes - before, (await side.view()).text], ['刷新前刷新后', 1, '']);
        }
        console.log('side reload/save failure: ok');

        // 3. 划词助手与语音：成功、限流、停止、关窗都不落盘；朗读拿到全文；关窗断开上游。
        for (const topic of ['assistant_chat', 'voicechat_agent-a']) {
            const before = writes, window = await openWindow();
            await load(window);
            const aux = driver(window);
            await aux.ask(topic, `${topic}-1`);
            window.hide(); // 界面不可见时朗读仍要取到字
            for (const part of ['一', '二', '三']) emit(part);
            await waitFor(async () => (await aux.view()).speech === '一二三', 'speech while hidden');
            emit('四'); done();
            await aux.settled('completed');
            assert.deepEqual([(await aux.view()).speech, (await aux.view()).text], ['一二三四', '一二三四']);
            reject = true;
            await aux.ask(topic, `${topic}-2`);
            await aux.settled('failed');
            reject = false;
            await aux.ask(topic, `${topic}-3`);
            emit('半句'); await aux.text('半句');
            await aux.run(`stop('${topic}-3')`);
            await waitFor(async () => (await aux.view()).settled.length === 1, 'stopped');
            await aux.ask(topic, `${topic}-4`);
            emit('关窗前'); await aux.text('关窗前');
            window.destroy();
            await waitFor(() => closed, 'upstream closed with window');
            await waitFor(() => chatHandlers.getVcpStreamTaskSnapshot().length === 0, 'task gone');
            assert.deepEqual([writes - before, fs.existsSync(path.join(topics, topic))], [0, false]);
            console.log(`${topic}: ok`);
        }
        assert.deepEqual((await side.view()).errors, []);

        clearTimeout(watchdog);
        server.closeAllConnections();
        await admission.dispose();
        await historyQueue.dispose();
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
