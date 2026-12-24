// Run: node scripts/probe-chat-stream-host-electron.cjs
// 隔离验证应用级宿主：真实 Electron、preload、chatHandlers、准入与历史队列；本地假 SSE 服务，临时目录自带自清。
const electron = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..');

if (!process.versions.electron) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vchat-host-probe-'));
    try {
        const child = require('node:child_process').spawnSync(electron, [__filename, dir], { stdio: 'inherit' });
        process.exitCode = child.status ?? 1;
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
} else {
    const assert = require('node:assert/strict');
    const { app, BrowserWindow, ipcMain } = electron;
    const root = process.argv[2];
    const scope = { itemType: 'agent', itemId: 'agent-a', topicId: 'topic-a' };
    app.setPath('userData', path.join(root, 'profile'));
    app.commandLine.appendSwitch('mute-audio');
    app.on('window-all-closed', () => {}); // 关窗后应用仍存活，正是要验证的情形
    const watchdog = setTimeout(() => { console.error('probe timeout'); app.exit(2); }, 60000);
    const waitFor = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        while (!await predicate()) {
            if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    // 页面只保留主窗的流事件桥和消费端，DOM 投影用内存代替。
    const page = `<!doctype html><meta charset="utf-8"><script type="module">
        import { createVcpStreamBridge } from '${pathToFileURL(path.join(repo, 'modules/chat/vcpStreamBridge.js'))}';
        import { createMainChatStreamConsumer } from '${pathToFileURL(path.join(repo, 'modules/renderer/mainChatStreamConsumer.js'))}';
        const api = window.chatAPI, scope = ${JSON.stringify(scope)};
        window.view = { text: '', commits: 0, settled: [], errors: [] };
        const bridge = createVcpStreamBridge({ reportError: (...a) => view.errors.push(a.map(String).join(' ')),
            createConsumer: event => createMainChatStreamConsumer(event, {
                start() {}, append(_id, value) { if (typeof value === 'string') view.text += value; },
                projectTerminal: (_id, _reason, _context, payload) => payload.terminalMessage,
                async persistTerminal(message) {
                    const receipt = await api.topicAdmissionPersistAssistant(scope, message);
                    if (!receipt.success) throw new Error(receipt.error);
                    view.commits++;
                    return message;
                },
                async afterPersist({ context }) { view.settled.push(await api.topicAdmissionRelease(scope, context.admissionToken, { saved: true })); },
            }) });
        api.onVCPStreamEvent(event => bridge.accept(event));
        api.onTopicAdmissionAdvance(async request => {
            await api.topicAdmissionAck(request.token);
            await api.sendToVCP(window.serverUrl, '', [], { stream: true }, 'admission_' + request.token, false,
                { agentId: scope.itemId, topicId: scope.topicId, agentName: '甲', admissionToken: request.token });
        });
        window.ask = (url, id) => { window.serverUrl = url;
            return api.topicAdmissionSubmit({ scope, message: { id, role: 'user', content: '问题' }, triggerPolicy: 'reply' }); };
        window.ready = true;
    </script>`;

    app.whenReady().then(async () => {
        fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ mainChatStreamHost: true }));
        fs.writeFileSync(path.join(root, 'page.html'), page);
        const historyFile = path.join(root, 'UserData', scope.itemId, 'topics', scope.topicId, 'history.json');
        fs.mkdirSync(path.dirname(historyFile), { recursive: true });
        fs.writeFileSync(historyFile, '[]');
        const history = () => JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        let response = null, closed = false;
        const server = require('node:http').createServer((request, reply) => {
            if (request.url.endsWith('/interrupt')) { reply.end('{"success":true}'); return; }
            reply.writeHead(200, { 'content-type': 'text/event-stream' });
            closed = false;
            reply.on('close', () => { closed = true; });
            response = reply;
            reply.write(': open\n\n');
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${server.address().port}`;
        const emit = content => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);

        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
        const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');
        let assistantWrites = 0;
        const historyQueue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData'),
            onHistoryWritten: value => { if (value.history.at(-1)?.role === 'assistant') assistantWrites++; } });
        const window = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: {
            preload: path.join(repo, 'preloads/chat.js'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
        window.webContents.setAudioMuted(true);
        window.webContents.on('console-message', event => { if (event.level === 'error') console.error('[page]', event.message); });
        const admission = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue, validate: async () => {},
            getMainWindow: () => (window.isDestroyed() ? null : window), ipcMain });
        ipcMain.on('app-features:inactive-folders', event => { event.returnValue = []; });
        const chatHandlers = require('../modules/ipc/chatHandlers');
        chatHandlers.initialize(window, { USER_DATA_DIR: path.join(root, 'UserData'), APP_DATA_ROOT_IN_PROJECT: root,
            historyMutationQueue: historyQueue, topicAdmission: admission.service, agentConfigManager: { readAgentConfig: async () => ({}) } });
        const run = code => window.webContents.executeJavaScript(code);
        const text = () => run('view.text');
        window.showInactive();
        await window.loadFile(path.join(root, 'page.html'));
        await waitFor(() => run('window.ready === true'), 'page');

        // 1. 刷新：旧文档收一半，新文档补全并收尾。
        await run(`ask(${JSON.stringify(url)}, 'u1')`);
        await waitFor(() => response, 'request');
        emit('刷新前');
        await waitFor(async () => await text() === '刷新前', 'first chunk');
        const reloaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        window.webContents.reload();
        emit('刷新中');
        await reloaded;
        await waitFor(async () => await text() === '刷新前刷新中', 'replay');
        emit('刷新后');
        response.end('data: [DONE]\n\n');
        await waitFor(() => run('view.settled.length === 1'), 'settled');
        const view = await run('view');
        assert.deepEqual([view.text, view.commits, view.settled[0].success, view.errors], ['刷新前刷新中刷新后', 1, true, []]);
        assert.equal(history().at(-1).content, '刷新前刷新中刷新后');
        assert.equal(assistantWrites, 1);
        console.log('reload: ok');

        // 2. 关窗：没有任何窗口，宿主写完并释放。
        response = null;
        await run(`ask(${JSON.stringify(url)}, 'u2')`);
        await waitFor(() => response, 'second request');
        emit('关窗前');
        await waitFor(async () => (await text()).endsWith('关窗前'), 'chunk before close');
        window.destroy();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(BrowserWindow.getAllWindows().length, 0);
        assert.equal(closed, false, '关窗不得断开上游');
        emit('关窗后');
        response.end('data: [DONE]\n\n');
        await waitFor(() => !admission.service.hasActiveWork(), 'release without window');
        assert.equal(history().at(-1).content, '关窗前关窗后');
        assert.equal(history().filter(message => message.role === 'assistant').length, 2);
        assert.equal(assistantWrites, 2);
        assert.equal(chatHandlers.getVcpStreamTaskSnapshot().length, 0);
        console.log('close: ok');

        clearTimeout(watchdog);
        server.closeAllConnections();
        await admission.dispose();
        await historyQueue.dispose();
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
