const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');
const DistributedServer = require('../VCPDistributedServer/VCPDistributedServer.js');

const INTERVAL = 40;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 真实的 WebSocket 主服务端；autoPong 为 false 时连接看似正常，但不再回应。 */
async function setup(t, { autoPong }) {
    const main = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong });
    await once(main, 'listening');
    const client = new DistributedServer({ mainServerUrl: `http://127.0.0.1:${main.address().port}`, vcpKey: 'k', serverName: 'test' });
    client.heartbeatIntervalMs = INTERVAL;
    const stats = { connections: [], registered: 0 };
    main.on('connection', socket => stats.connections.push(socket));
    client.registerTools = () => { stats.registered += 1; };
    client.reportIPAddress = async () => {};
    client.pushMusicPlaylistUpdate = async () => {};
    client.setupStaticPlaceholderUpdates = () => {};
    client.scheduleReconnect = () => { if (!client.stopped) client.connect(); };
    t.after(async () => {
        await client.stop();
        for (const socket of main.clients) socket.terminate();
        await new Promise(resolve => main.close(resolve));
    });
    client.connect();
    while (stats.registered < 1) await wait(5);
    return { client, stats };
}

test('a connection the main server no longer answers is dropped, then tools are registered again', async t => {
    const { stats } = await setup(t, { autoPong: false });
    const deadline = Date.now() + INTERVAL * 30;
    while (stats.registered < 2 && Date.now() < deadline) await wait(5);
    assert.ok(stats.registered >= 2, 'the client kept treating a dead connection as connected');
    assert.ok(stats.connections.length >= 2);
});

test('an idle but healthy connection is kept', async t => {
    const { stats } = await setup(t, { autoPong: true });
    await wait(INTERVAL * 10);
    assert.equal(stats.connections.length, 1);
});

test('messages from the main server count as a sign of life', async t => {
    const { client, stats } = await setup(t, { autoPong: false });
    client.handleMainServerMessage = () => {};
    const timer = setInterval(() => stats.connections[0].send('{}'), INTERVAL / 2);
    t.after(() => clearInterval(timer));
    await wait(INTERVAL * 10);
    assert.equal(stats.connections.length, 1);
});

test('a large result still being uploaded is not mistaken for a dead connection', async t => {
    const { client, stats } = await setup(t, { autoPong: false });
    let left = 100;
    // 慢链路上积压的数据在减少，说明对端仍在接收
    Object.defineProperty(client.ws, 'bufferedAmount', { get: () => Math.max(left -= 1, 0), configurable: true });
    await wait(INTERVAL * 10);
    assert.equal(stats.connections.length, 1);
});

test('stopping the server ends the heartbeat', async t => {
    const { client, stats } = await setup(t, { autoPong: false });
    await client.stop();
    await wait(INTERVAL * 6);
    assert.equal(stats.connections.length, 1);
});

test('cancel_tool aborts in-flight executionContext.signal and transient disconnect flushes buffered result on reconnect', async t => {
    const pluginManager = require('../VCPDistributedServer/Plugin.js');
    const main = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong: true });
    await once(main, 'listening');

    const signals = new Map();
    const resolvers = new Map();
    const origProcessToolCall = pluginManager.processToolCall;
    const origGetAllManifests = pluginManager.getAllPluginManifests;
    const origGetPlugin = pluginManager.getPlugin;
    t.after(() => {
        pluginManager.processToolCall = origProcessToolCall;
        pluginManager.getAllPluginManifests = origGetAllManifests;
        pluginManager.getPlugin = origGetPlugin;
    });

    const demoManifest = {
        name: 'DemoForge',
        pluginType: 'hybridservice',
        communication: { protocol: 'direct', timeout: 1860000 },
        entryPoint: { script: 'demo.js' }
    };
    pluginManager.getAllPluginManifests = () => [demoManifest];
    pluginManager.getPlugin = name => (name === 'DemoForge' ? demoManifest : undefined);
    pluginManager.processToolCall = (toolName, toolArgs, executionContext) => new Promise((resolve, reject) => {
        signals.set(executionContext.requestId, executionContext.signal);
        executionContext.signal.addEventListener('abort', () => {
            reject(executionContext.signal.reason || new Error('aborted'));
        }, { once: true });
        resolvers.set(executionContext.requestId, resolve);
    });

    const received = [];
    const sockets = [];
    main.on('connection', socket => {
        sockets.push(socket);
        socket.on('message', raw => received.push({ socket, msg: JSON.parse(raw) }));
    });

    const client = new DistributedServer({
        mainServerUrl: `http://127.0.0.1:${main.address().port}`,
        vcpKey: 'k',
        serverName: 'node-scheme-b',
        reconnectInterval: 30,
        reconnectGraceMs: 600,
        reconnectJitterRatio: 0.2
    });
    client.reportIPAddress = async () => {};
    client.pushMusicPlaylistUpdate = async () => {};
    client.setupStaticPlaceholderUpdates = () => {};
    t.after(async () => {
        await client.stop();
        for (const s of main.clients) s.terminate();
        await new Promise(resolve => main.close(resolve));
    });

    client.connect();
    while (!received.some(r => r.msg.type === 'register_tools')) await wait(5);
    const firstReg = received.find(r => r.msg.type === 'register_tools').msg.data;
    assert.equal(firstReg.capabilities.cancelTool, true);
    assert.ok(typeof firstReg.nodeInstanceId === 'string' && firstReg.nodeInstanceId.length >= 16);

    // 1. Verify cancel_tool aborts signal and suppresses tool_result
    sockets[0].send(JSON.stringify({ type: 'execute_tool', data: { requestId: 'req-cancel', toolName: 'DemoForge', toolArgs: {} } }));
    while (!signals.has('req-cancel')) await wait(5);
    sockets[0].send(JSON.stringify({ type: 'cancel_tool', data: { requestId: 'req-cancel' } }));
    while (!signals.get('req-cancel').aborted) await wait(5);
    assert.equal(signals.get('req-cancel').aborted, true);
    assert.equal(received.some(r => r.msg.type === 'tool_result' && r.msg.data.requestId === 'req-cancel'), false);

    // 2. Verify transient disconnect keeps job alive, buffers completion, and flushes after register_tools on reconnect
    sockets[0].send(JSON.stringify({ type: 'execute_tool', data: { requestId: 'req-survive', toolName: 'DemoForge', toolArgs: {} } }));
    while (!resolvers.has('req-survive')) await wait(5);

    // Drop WS connection while tool is running, then resolve tool while offline!
    sockets[0].terminate();
    while (client.ws.readyState === 1) await wait(5);
    assert.equal(signals.get('req-survive').aborted, false, 'job must survive transient disconnect within grace window');
    resolvers.get('req-survive')({ content: [{ type: 'text', text: 'survived-reconnect' }] });

    // Wait for automatic jittered reconnect and result flush
    const deadline = Date.now() + 1500;
    while (!received.some(r => r.msg.type === 'tool_result' && r.msg.data.requestId === 'req-survive') && Date.now() < deadline) {
        await wait(10);
    }
    const regMessages = received.filter(r => r.msg.type === 'register_tools');
    assert.ok(regMessages.length >= 2);
    assert.equal(regMessages[1].msg.data.nodeInstanceId, firstReg.nodeInstanceId);

    const surviveIdx = received.findIndex(r => r.msg.type === 'tool_result' && r.msg.data.requestId === 'req-survive');
    const secondRegIdx = received.findIndex((r, idx) => idx > 0 && r.msg.type === 'register_tools');
    assert.ok(surviveIdx > secondRegIdx, 'buffered tool_result must flush strictly after register_tools rebinds nodeInstanceId');
    assert.equal(received[surviveIdx].msg.data.status, 'success');
});
