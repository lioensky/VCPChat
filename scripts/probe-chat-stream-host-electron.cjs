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
    const watchdog = setTimeout(() => { console.error('probe timeout'); app.exit(2); }, 90000);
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
        import { createHostedStreamFeed } from '${pathToFileURL(path.join(repo, 'modules/renderer/hostedStreamFeed.js'))}';
        import { createMainChatStreamConsumer } from '${pathToFileURL(path.join(repo, 'modules/renderer/mainChatStreamConsumer.js'))}';
        const api = window.chatAPI, scope = ${JSON.stringify(scope)};
        window.view = { text: '', calls: 0, commits: 0, settled: [], errors: [], visible: true, decisions: 0 };
        const bridge = createVcpStreamBridge({ reportError: (...a) => view.errors.push(a.map(String).join(' ')),
            createConsumer: event => createMainChatStreamConsumer(event, {
                start() {}, append(_id, value) { if (typeof value === 'string') view.text += value;
                    else if (value.vcpHostedToolCalls) view.calls += value.vcpHostedToolCalls.length; },
                onToolReturnBoundary() { view.decisions++; },
                projectTerminal: (_id, _reason, _context, payload) => payload.terminalMessage,
                async persistTerminal(message) {
                    const receipt = await api.topicAdmissionPersistAssistant(scope, message);
                    if (!receipt.success) throw new Error(receipt.error);
                    view.commits++;
                    return message;
                },
                async afterPersist({ context }) { view.settled.push(await api.topicAdmissionRelease(scope, context.admissionToken, { saved: true })); },
            }) });
        const feed = createHostedStreamFeed({ chatAPI: api });
        feed.onVCPStreamEvent(event => bridge.accept(event), () => view.visible);
        window.show = value => { view.visible = value; feed.refresh(); };
        window.stop = id => bridge.cancelOperation(id, 'user-stop', null,
            streamOperationId => api.interruptVcpRequest({ messageId: id, streamOperationId, stopSnapshot: true }));
        api.onTopicAdmissionAdvance(async request => {
            await api.topicAdmissionAck(request.token);
            window.lastId = 'admission_' + request.token;
            if (window.holdStart) { window.held = true; return; } // 已确认、还没发出
            await api.sendToVCP(localStorage.serverUrl, '', [], { stream: true }, 'admission_' + request.token, false,
                { agentId: scope.itemId, topicId: scope.topicId, agentName: '甲', admissionToken: request.token });
        });
        // 与 mainChatSendOwner 相同：先告诉宿主撤回，再停止。
        window.retract = userMessageId => {
            const token = lastId.slice('admission_'.length);
            const done = api.retractStreamReply(scope, token, { messageId: lastId, userMessageId });
            void bridge.cancelOperation(lastId, 'user-stop', null);
            void api.interruptVcpRequest({ messageId: lastId, closeLocal: true });
            return done;
        };
        window.ask = (url, id) => { localStorage.serverUrl = url;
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
        const sse = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
        const emit = content => sse({ choices: [{ delta: { content } }] });
        const tool = id => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'Probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
        const RECEIPT = '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';

        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
        const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');
        let assistantWrites = 0;
        const historyQueue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData'),
            onHistoryWritten: value => { if (value.history.at(-1)?.role === 'assistant') assistantWrites++; } });
        const sent = []; // 主进程发出的正文包
        let failWrites = 0;
        const write = historyQueue.write.bind(historyQueue);
        historyQueue.write = async (...args) => { if (failWrites > 0) { failWrites--; throw new Error('磁盘已满'); } return write(...args); };
        const openWindow = () => {
        const window = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: {
            preload: path.join(repo, 'preloads/chat.js'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
        window.webContents.setAudioMuted(true);
        window.webContents.on('console-message', event => { if (event.level === 'error') console.error('[page]', event.message); });
        const send = window.webContents.send.bind(window.webContents);
        window.webContents.send = (channel, ...args) => {
            const [packet] = args;
            if (packet?.type === 'stream-batch' || ['snapshot', 'delta'].includes(packet?.type)
                || (channel === 'vcp-stream-event' && packet?.chunk?.choices)) sent.push(packet.type);
            return send(channel, ...args);
        };
        return window;
        };
        let window = openWindow();
        const admission = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue, validate: async () => {},
            getMainWindow: () => (window.isDestroyed() ? null : window), ipcMain });
        ipcMain.on('app-features:inactive-folders', event => { event.returnValue = []; });
        const hostModule = require('../modules/services/chatStreamHost');
        const createHost = hostModule.createChatStreamHost;
        hostModule.createChatStreamHost = options => createHost({ ...options, settleTimeoutMs: 1500 }); // 自动重试原为 60 秒
        const chatHandlers = require('../modules/ipc/chatHandlers');
        chatHandlers.initialize(window, { USER_DATA_DIR: path.join(root, 'UserData'), APP_DATA_ROOT_IN_PROJECT: root,
            historyMutationQueue: historyQueue, topicAdmission: admission.service, agentConfigManager: { readAgentConfig: async () => ({}) },
            getMainWindow: () => (window.isDestroyed() ? null : window) });
        const run = code => window.webContents.executeJavaScript(code);
        const text = () => run('view.text');
        const openPage = async () => {
            window.showInactive();
            await window.loadFile(path.join(root, 'page.html'));
            await waitFor(() => run('window.ready === true'), 'page');
        };
        let asked = 0;
        const ask = async () => {
            response = null;
            await run(`view.text = ''; view.calls = 0; ask(${JSON.stringify(url)}, 'u${++asked}')`);
            await waitFor(() => response, 'request');
        };
        const replies = () => history().filter(message => message.role === 'assistant');
        const idle = () => waitFor(() => !admission.service.hasActiveWork(), 'admission released');
        await openPage();

        // 1. 刷新：工具循环中途换文档，新文档补全并收尾。
        await ask();
        emit('刷新前'); tool('c1');
        await waitFor(async () => await text() === '刷新前' && await run('view.calls') === 1, 'first chunk');
        const reloaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        window.webContents.reload();
        emit(RECEIPT + '刷新中');
        await reloaded;
        await waitFor(async () => await text() === `刷新前${RECEIPT}刷新中`, 'snapshot');
        tool('c2'); emit(RECEIPT + '刷新后');
        response.end('data: [DONE]\n\n');
        await waitFor(() => run('view.settled.length === 1'), 'settled');
        const view = await run('view');
        assert.deepEqual([view.text, view.calls, view.commits, view.settled[0].success, view.errors],
            [`刷新前${RECEIPT}刷新中${RECEIPT}刷新后`, 2, 1, true, []]);
        assert.equal(replies().at(-1).content, view.text);
        assert.equal(replies().at(-1).assistantSegments.filter(segment => segment.tool_calls).length, 2);
        assert.equal(assistantWrites, 1);
        console.log('reload: ok');

        // 2. 后台：没有人要正文时 0 个正文包；切回一次补齐；再切走后由终稿收尾。
        await run('show(false)');
        await ask();
        sent.length = 0;
        for (let i = 0; i < 50; i++) { emit(`第${i}片`); await new Promise(resolve => setTimeout(resolve, 5)); }
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.deepEqual([sent.length, await text()], [0, '']);
        const full = Array.from({ length: 50 }, (_, i) => `第${i}片`).join('');
        await run('show(true)');
        await waitFor(async () => await text() === full, 'catch up');
        assert.equal(sent.length, 0, '快照随订阅回执返回，不逐片重放');
        emit('前台');
        await waitFor(async () => await text() === `${full}前台`, 'live again');
        assert.deepEqual(sent, ['delta']);
        await run('show(false)');
        await new Promise(resolve => setTimeout(resolve, 50));
        emit('尾');
        response.end('data: [DONE]\n\n');
        await idle();
        assert.equal(sent.length, 1);
        assert.equal(replies().at(-1).content, `${full}前台尾`);
        await run('show(true)');
        console.log('background: ok, body packets 0 while unobserved, one snapshot on return');

        // 3. 显式停止：保存已收部分，上游连接关闭。
        await ask();
        emit('停止前');
        await waitFor(async () => await text() === '停止前', 'chunk before stop');
        const before = assistantWrites;
        await run('stop(lastId).then(() => true)');
        await idle();
        await waitFor(() => closed, 'upstream closed');
        assert.deepEqual([replies().at(-1).content, replies().at(-1).finishReason, assistantWrites - before], ['停止前', 'cancelled', 1]);
        console.log('stop: ok');

        // 4. 保存失败：不释放；刷新后重试写成一次再释放。
        await ask();
        emit('要保住');
        await waitFor(async () => await text() === '要保住', 'chunk before failure');
        failWrites = 1;
        response.end('data: [DONE]\n\n');
        await waitFor(() => admission.service.snapshot(scope)[0]?.state === 'uncertain', 'uncertain');
        assert.equal(admission.service.hasActiveWork(), true);
        assert.notEqual(replies().at(-1).content, '要保住');
        const failed = assistantWrites;
        const retried = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        window.webContents.reload();
        await retried;
        await idle();
        assert.deepEqual([replies().at(-1).content, assistantWrites - failed], ['要保住', 1]);
        console.log('save failure: ok');

        // 5. 关窗：没有任何窗口，宿主做完工具循环、写一次并释放。
        await ask();
        emit('关窗前'); tool('c3');
        await waitFor(async () => await text() === '关窗前', 'chunk before close');
        const closing = assistantWrites;
        window.destroy();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(BrowserWindow.getAllWindows().length, 0);
        assert.equal(closed, false, '关窗不得断开上游');
        emit(RECEIPT + '关窗后');
        response.end('data: [DONE]\n\n');
        await idle();
        assert.deepEqual([replies().at(-1).content, assistantWrites - closing], [`关窗前${RECEIPT}关窗后`, 1]);
        assert.equal(chatHandlers.getVcpStreamTaskSnapshot().length, 0);
        console.log('close: ok');

        // 6. 重建窗口：补做一次提交后动作，不再写历史；新请求照常受管，中途再关再开也能接回。
        window = openWindow();
        await openPage();
        await waitFor(() => run('view.settled.length === 1'), 'claimed');
        assert.equal(assistantWrites - closing, 1);
        await ask();
        emit('一');
        await waitFor(async () => await text() === '一', 'chunk in rebuilt window');
        window.destroy();
        emit('二');
        window = openWindow();
        await openPage();
        await waitFor(async () => await text() === '一二', 'reattach');
        response.end('data: [DONE]\n\n');
        await idle();
        assert.deepEqual([replies().at(-1).content, assistantWrites - closing], ['一二', 2]);
        assert.equal(new Set(history().map(message => message.id)).size, history().length);
        console.log('rebuild: ok');

        // 7. 没有窗口、有排队：保存先失败后成功，存上就归还；下一条入场后等窗口回来才发出，不丢。
        await ask();
        emit('先失败');
        await waitFor(async () => await text() === '先失败', 'chunk before windowless failure');
        await run(`ask(${JSON.stringify(url)}, 'q-next')`);
        window.destroy();
        failWrites = 1;
        response.end('data: [DONE]\n\n');
        response = null;
        await waitFor(() => admission.service.snapshot(scope).some(entry => entry.state === 'uncertain'), 'windowless uncertain');
        await waitFor(() => replies().at(-1).content === '先失败', 'windowless retry');
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.deepEqual([admission.service.queuePreview(scope).map(entry => [entry.message.id, entry.state]), response], [[['q-next', 'advancing']], null]);
        window = openWindow();
        await openPage();
        await waitFor(() => response, 'queued request after rebuild');
        emit('下一条');
        response.end('data: [DONE]\n\n');
        await idle();
        assert.deepEqual(history().slice(-3).map(m => m.content), ['先失败', '问题', '下一条']);
        console.log('windowless retry with queue: ok');

        // 8. 提问后立即撤回：首包前、首包刚发出、已有正文，都不留问答。
        for (const mode of ['before', 'racing', 'after']) {
            const kept = history();
            await ask();
            if (mode !== 'before') emit('不该留下');
            if (mode === 'after') await waitFor(async () => await text() === '不该留下', 'chunk before retract');
            assert.deepEqual(await run(`retract('u${asked}')`), { success: true });
            await idle();
            await waitFor(() => closed, 'upstream closed after retract');
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.deepEqual(history(), kept, mode);
        }
        console.log('retract: ok');

        // 9. 推进已确认、请求没发出时刷新：新文档接着发出，不留占用。
        await run('window.holdStart = true');
        await run(`ask(${JSON.stringify(url)}, 'u${++asked}')`);
        await waitFor(() => run('window.held === true'), 'acknowledged');
        response = null;
        const relaunched = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        window.webContents.reload();
        await relaunched;
        await waitFor(() => response, 'relaunched request');
        emit('接着回');
        response.end('data: [DONE]\n\n');
        await idle();
        assert.deepEqual([replies().at(-1).content, history().filter(m => m.id === `u${asked}`).length], ['接着回', 1]);
        assert.deepEqual(await run('view.errors'), []);
        console.log('reload after ack: ok');

        // 10. 推进已确认、请求没发出时撤回并立刻刷新：问答不留、不发请求、占用归还，下一条照常。
        const untouched = history();
        await run('window.holdStart = true');
        await run(`ask(${JSON.stringify(url)}, 'u${++asked}')`);
        await waitFor(() => run('window.held === true'), 'held before retract');
        response = null;
        const cleared = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
        void run(`retract('u${asked}'); location.reload()`).catch(() => {});
        await cleared;
        await idle();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.deepEqual([history(), response], [untouched, null]);
        await waitFor(() => run('window.ready === true'), 'ready after retract');
        await ask();
        emit('照常');
        response.end('data: [DONE]\n\n');
        await idle();
        assert.equal(replies().at(-1).content, '照常');
        console.log('retract before dispatch, then reload: ok');

        clearTimeout(watchdog);
        server.closeAllConnections();
        await admission.dispose();
        await historyQueue.dispose();
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
