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
