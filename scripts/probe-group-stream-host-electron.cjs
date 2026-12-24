// Run: node scripts/probe-group-stream-host-electron.cjs
// 隔离验证群聊接入运行事实：真实 Electron、preload、groupChatHandlers、groupchat、准入与历史队列，页面用真实 feed、桥、
// 消费端、streamManager 和暂存历史；只有正文排版从简。本地假 SSE 服务，临时目录自带自清。
const electron = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..');

if (!process.versions.electron) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vchat-group-probe-'));
    try {
        const child = require('node:child_process').spawnSync(electron, [__filename, dir], { stdio: 'inherit' });
        process.exitCode = child.status ?? 1;
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
} else {
    const assert = require('node:assert/strict');
    const { app, BrowserWindow, ipcMain } = electron;
    const root = process.argv[2];
    const GROUP = 'g1';
    const RECEIPT = '[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]';
    app.setPath('userData', path.join(root, 'profile'));
    app.commandLine.appendSwitch('mute-audio');
    app.on('window-all-closed', () => {}); // 关窗后应用仍存活，正是要验证的情形
    for (const name of ['log', 'warn']) { const original = console[name]; console[name] = (...args) => { if (String(args[0]).startsWith('probe')) original(...args); }; }
    const watchdog = setTimeout(() => { console.error('probe timeout'); app.exit(2); }, 120000);
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async (predicate, label) => {
        const deadline = Date.now() + 10000;
        while (!await predicate()) {
            if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
            await pause(20);
        }
    };
    const url = file => pathToFileURL(path.join(repo, file));
    const page = `<!doctype html><meta charset="utf-8"><main></main><script type="module">
        import { createVcpStreamBridge } from '${url('modules/chat/vcpStreamBridge.js')}';
        import { createStreamTransientHistory } from '${url('modules/chat/streamTransientHistory.js')}';
        import { createHostedStreamFeed } from '${url('modules/renderer/hostedStreamFeed.js')}';
        import { createGroupStreamSource } from '${url('modules/renderer/groupStreamSource.js')}';
        import { createMainChatStreamConsumer } from '${url('modules/renderer/mainChatStreamConsumer.js')}';
        import { createStreamProjection } from '${url('modules/renderer/streamManager.js')}';
        const api = window.chatAPI, main = document.querySelector('main');
        window.topicId = new URLSearchParams(location.search).get('topic');
        window.view = { errors: [], queue: [], finals: 0, current: topicId };
        const report = (...args) => view.errors.push(args.map(String).join(' '));
        let history = [];
        const currentHistory = { get: () => history, replace: value => { history = value; } };
        const renderMessage = message => {
            const item = document.createElement('article');
            item.className = 'message-item';
            item.dataset.messageId = message.id;
            item.innerHTML = '<div class="md-content"></div>';
            item.firstChild.textContent = message.content || '';
            main.append(item);
            return item;
        };
        const projection = createStreamProjection();
        projection.attachStreamProjection({ window, document, chatMessagesDiv: main,
            currentSelectedItemRef: { get: () => ({ id: '${GROUP}', type: 'group' }) }, currentTopicIdRef: { get: () => view.current },
            viewAuthority: { isCurrent: context => context?.groupId === '${GROUP}' && context.topicId === view.current },
            globalSettingsRef: { get: () => ({ enableSmoothStreaming: false }) },
            transientStreamHistory: createStreamTransientHistory({ currentHistory,
                repository: { getHistory: (id, _type, topic) => api.getGroupChatHistory(id, topic) } }),
            electronAPI: { onDesktopStatus: () => () => {} }, uiHelper: { scrollToBottom() {} }, renderMessage,
            parseTail: text => text, parseFull: text => text, renderPostProcessedHtml: async (target, html) => { target.textContent = html; } });
        const bridge = createVcpStreamBridge({ reportError: report, createConsumer: event => createMainChatStreamConsumer(event, {
            start: projection.startStreamingMessage, append: projection.appendStreamChunk, projectTerminal: projection.projectStreamTerminal,
            async persistTerminal(value) { view.finals++; view.lastFinal = value.content; return value; } }) });
        const feed = createHostedStreamFeed({ chatAPI: createGroupStreamSource(api), reportError: report });
        feed.onVCPStreamEvent(async event => {
            if (bridge.accept(event)) return;
            if (event.type === 'remove_message') { projection.discardStreamingMessage(event.messageId);
                history = history.filter(message => message.id !== event.messageId);
                main.querySelector('[data-message-id="' + event.messageId + '"]')?.remove(); }
            else view.queue.push(event.type + ':' + (event.reason ?? ''));
        }, context => context?.groupId === '${GROUP}' && context.topicId === view.current);
        // 与主窗切话题相同：换当前视图、重载历史、把仍在进行的发言放回来。
        window.show = async topic => {
            view.current = topic;
            const loaded = topic === topicId ? await api.getGroupChatHistory('${GROUP}', topic) : [];
            history = loaded; main.replaceChildren(); loaded.forEach(renderMessage);
            await projection.reconcileConversation({ itemType: 'group', itemId: '${GROUP}', topicId: topic });
            feed.refresh();
        };
        window.bubbles = () => [...main.children].map(item => ({ id: item.dataset.messageId, text: item.textContent, live: item.classList.contains('streaming') || item.classList.contains('thinking') }));
        window.lastBubble = () => bubbles().at(-1) ?? null;
        await show(topicId);
        window.attached = await api.attachGroupStreams();
        window.ready = true;
    </script>`;

    app.whenReady().then(async () => {
        const json = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
        const replies = [];
        const server = require('node:http').createServer((request, reply) => {
            if (request.url.endsWith('/interrupt')) { reply.end('{"success":true}'); return; }
            reply.writeHead(200, { 'content-type': 'text/event-stream' });
            reply.on('close', () => { reply.gone = true; });
            reply.write(': open\n\n');
            replies.push(reply);
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const topics = ['message', 'invite', 'redo'];
        const userData = path.join(root, 'UserData'), agents = path.join(root, 'Agents');
        json(path.join(root, 'settings.json'), { vcpServerUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, vcpApiKey: 'probe', userName: '用户',
            groupChatStreamHost: { message: true, invite: true, redo: true } });
        for (const id of ['a', 'b']) json(path.join(agents, id, 'config.json'), { name: `成员${id}`, model: 'probe', systemPrompt: '测试', streamOutput: true });
        const config = { id: GROUP, name: '群', members: ['a', 'b'], mode: 'sequential', topics: topics.map(id => ({ id, name: `已命名 ${id}` })) };
        json(path.join(root, 'AgentGroups', GROUP, 'config.json'), config);
        const historyFile = topic => path.join(userData, GROUP, 'topics', topic, 'history.json');
        for (const topic of topics) json(historyFile(topic), [{ id: 'u0', role: 'user', content: '开场' }, { id: `old_${topic}`, role: 'assistant', agentId: 'a', name: '成员a', content: '旧回复' }]);

        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
        const { createTopicMessageAdmissionHost } = require('../modules/services/topicMessageAdmissionHost');
        let assistantWrites = 0;
        const historyQueue = new HistoryMutationQueue({ userDataDir: userData, onHistoryWritten: value => { if (value.history.at(-1)?.role === 'assistant') assistantWrites++; } });
        const groupChat = require('../Groupmodules/groupchat');
        const groupHandlers = require('../modules/ipc/groupChatHandlers');
        groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT: root, USER_DATA_DIR: userData, AGENT_DIR: agents, SETTINGS_FILE: path.join(root, 'settings.json') });
        require('../modules/services/conversationContext').initialize({ load: owner => groupChat.getAgentGroupConfig(owner.id),
            workspace: () => ({ workspaces: [], activeWorkspaceId: null }), rules: async () => ({ rules: [] }) });

        const sent = []; // 主进程发给窗口的增量正文
        const openWindow = () => {
            const window = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: {
                preload: path.join(repo, 'preloads/chat.js'), sandbox: false, contextIsolation: true, backgroundThrottling: false } });
            window.webContents.setAudioMuted(true);
            window.webContents.on('console-message', event => { if (event.level === 'error') console.error('[page]', event.message); });
            const send = window.webContents.send.bind(window.webContents);
            window.webContents.send = (channel, ...args) => {
                const [packet] = args;
                if (['snapshot', 'delta'].includes(packet?.type) || packet?.chunk?.choices) sent.push(packet.type);
                return send(channel, ...args);
            };
            return window;
        };
        let window = openWindow();
        const getMainWindow = () => (window.isDestroyed() ? null : window);
        const admission = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue, validate: async () => {}, getMainWindow, ipcMain,
            advanceGroup: request => groupHandlers.advanceTopicAdmission(request) });
        ipcMain.on('app-features:inactive-folders', event => { event.returnValue = []; });
        ipcMain.handle('interrupt-group-request', (_event, id) => groupChat.interruptGroupRequest(id)); // 与 main.js 相同
        ipcMain.handle('chat-stream:subscribe', () => null);
        groupHandlers.initialize(window, { AGENT_DIR: agents, USER_DATA_DIR: userData, historyMutationQueue: historyQueue, topicAdmission: admission.service, getMainWindow });

        const run = code => window.webContents.executeJavaScript(code);
        const last = () => run('lastBubble()');
        const live = async () => { const bubble = await last(); return bubble?.live ? bubble.text : null; };
        const openPage = async topic => {
            window.showInactive();
            await window.loadFile(path.join(root, 'page.html'), { query: { topic } });
            await waitFor(() => run('window.ready === true'), 'page');
        };
        const reload = async () => {
            const loaded = new Promise(resolve => window.webContents.once('did-finish-load', resolve));
            window.webContents.reload();
            await loaded;
            await waitFor(() => run('window.ready === true'), 'page');
        };
        fs.writeFileSync(path.join(root, 'page.html'), page);
        const idle = () => waitFor(() => !groupChat.hasActiveGroupWork() && !admission.service.hasActiveWork(), 'idle');

        for (const topic of topics) {
            const history = () => JSON.parse(fs.readFileSync(historyFile(topic), 'utf8')).filter(message => message.role === 'assistant');
            await openPage(topic);
            assert.equal(await run('attached'), true);
            let asked = 0;
            // 顺序模式有两位成员；只验证第一位，第二位用优雅停止拦下。
            const ask = async () => {
                const count = replies.length;
                const call = { message: `sendGroupChatMessage('${GROUP}', '${topic}', { id: 'u_${topic}_${++asked}', role: 'user', name: '用户', content: { text: '问题' } })`,
                    invite: `inviteAgentToSpeak('${GROUP}', '${topic}', 'a')`,
                    redo: `redoGroupChatMessage('${GROUP}', '${topic}', '${history().at(-1).id}', 'a')` }[topic];
                await run(`void chatAPI.${call}; true`);
                await waitFor(() => replies.length > count, 'request');
                if (topic === 'message') await groupChat.interruptGroupChatQueue(GROUP, topic);
                const reply = replies.at(-1);
                const sse = value => reply.write(`data: ${JSON.stringify(value)}\n\n`);
                return { reply, text: content => sse({ choices: [{ delta: { content } }] }),
                    tool: id => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'Probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }),
                    done: () => reply.end('data: [DONE]\n\n') };
            };

            // 1. 工具循环中刷新：新文档接回，终稿写一次，气泡不重复。
            let turn = await ask();
            turn.text('刷新前'); turn.tool('c1');
            await waitFor(async () => (await live())?.startsWith('刷新前'), 'first text');
            let writes = assistantWrites;
            const reloaded = reload();
            turn.text(`${RECEIPT}刷新中`);
            await reloaded;
            await waitFor(async () => { const text = await live(); return text?.includes('刷新前') && text.includes('刷新中'); }, 'reattach');
            turn.text('刷新后');
            turn.done();
            await idle();
            await waitFor(async () => await run('view.finals') === 1, 'terminal');
            const first = `刷新前${RECEIPT}刷新中刷新后`;
            assert.deepEqual([history().at(-1).content, await run('view.lastFinal'), assistantWrites - writes], [first, first, 1]);
            assert.equal(history().at(-1).assistantSegments.filter(segment => segment.tool_calls).length, 1);

            // 2. 后台零正文，切回快照追平；后台结束后切回读历史。
            await run(`show('elsewhere')`);
            turn = await ask();
            sent.length = 0;
            for (let i = 0; i < 50; i++) { turn.text(`${i},`); await pause(4); }
            await pause(80);
            assert.equal(sent.length, 0, '后台不传正文');
            await run(`show('${topic}')`);
            const full = Array.from({ length: 50 }, (_, i) => `${i},`).join('');
            await waitFor(async () => await live() === full, 'catch up');
            assert.equal(sent.length, 0, '快照随订阅回执返回，不逐片重放');
            turn.text('前台');
            await waitFor(async () => await live() === `${full}前台`, 'live again');
            await run(`show('elsewhere')`);
            await pause(50);
            const seen = sent.length;
            turn.text('尾');
            turn.done();
            await idle();
            await waitFor(async () => await run('view.finals') === 2, 'background terminal');
            assert.deepEqual([sent.length, history().at(-1).content], [seen, `${full}前台尾`]);
            await run(`show('${topic}')`);
            assert.equal((await last()).text, `${full}前台尾`);

            // 3. 停止当前发言。
            turn = await ask();
            turn.text('停止前');
            await waitFor(async () => await live() === '停止前', 'text before stop');
            writes = assistantWrites;
            await run('chatAPI.interruptGroupRequest(lastBubble().id)');
            await idle();
            await waitFor(() => turn.reply.gone, 'upstream closed');
            assert.deepEqual([history().at(-1).content, history().at(-1).interrupted, assistantWrites - writes], ['停止前', true, 1]);

            // 4. 刷新期间恰好结束：不漏、不重。
            turn = await ask();
            turn.text('赶上');
            await waitFor(async () => await live() === '赶上', 'text before late reload');
            const late = reload();
            turn.text('结尾');
            turn.done();
            await late;
            await idle();
            await waitFor(async () => (await last()).text === '赶上结尾' && !(await last()).live, 'missed terminal');
            let ids = (await run('bubbles()')).map(bubble => bubble.id);
            assert.equal(new Set(ids).size, ids.length);

            // 5. 关窗后做完并写一次；重建窗口接回下一条。
            turn = await ask();
            turn.text('关窗前');
            await waitFor(async () => await live() === '关窗前', 'text before close');
            writes = assistantWrites;
            window.destroy();
            await pause(150);
            assert.equal(Boolean(turn.reply.gone), false, '关窗不得断开上游');
            turn.text('关窗后');
            window = openWindow();
            await openPage(topic);
            await waitFor(async () => await live() === '关窗前关窗后', 'rebuild');
            turn.done();
            await idle();
            await waitFor(async () => (await last()).text === '关窗前关窗后' && !(await last()).live, 'rebuilt terminal');
            assert.deepEqual([history().at(-1).content, assistantWrites - writes], ['关窗前关窗后', 1]);
            ids = history().map(message => message.id);
            assert.equal(new Set(ids).size, ids.length);
            assert.deepEqual(await run('view.errors'), []);
            console.log(`probe ${topic}: ok (reload, background 0 body packets, stop, late reload, close and rebuild)`);
        }
        clearTimeout(watchdog);
        server.closeAllConnections();
        await admission.dispose();
        await historyQueue.dispose();
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
