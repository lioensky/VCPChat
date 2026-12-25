'use strict';
// 一次性请求（modules/services/vcpComplete.js）：对着本机的真实 HTTP 服务发，断言服务端实际收到的内容。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createVcpComplete } = require('../modules/services/vcpComplete.js');
const { createScholarDispatch } = require('../modules/scholar/taskDispatch.js');
const { hostHooks } = require('../modules/hostHooks.js');

async function upstream(t, reply) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const call = { path: req.url, auth: req.headers.authorization, body: JSON.parse(raw) };
            seen.push(call);
            reply(call, res);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { seen, url: `http://127.0.0.1:${server.address().port}` };
}
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
const answer = text => ({ choices: [{ message: { role: 'assistant', content: text } }] });
const silence = t => {
    const saved = { log: console.log, error: console.error };
    console.log = console.error = () => {};
    t.after(() => Object.assign(console, saved));
};

test('complete posts one non-stream request and returns the reply text', async t => {
    silence(t);
    const { seen, url } = await upstream(t, (_call, res) => json(res, 200, answer('好的')));
    const hooked = [];
    for (const name of ['chat:request-start', 'chat:stream-payload', 'chat:full-response']) {
        t.after(hostHooks.on(name, () => hooked.push(name)));
    }
    t.after(hostHooks.on('chat:request-messages', messages => { hooked.push('chat:request-messages'); return messages; }));
    const service = createVcpComplete({ readSettings: async () => ({ vcpServerUrl: url, vcpApiKey: 'k-fixture' }) });
    const text = await service.complete({
        messages: [{ role: 'user', content: [{ type: 'text', text: '问' }], id: 'private' }],
        model: 'm-1', modelConfig: { temperature: 0.2, max_tokens: null, stream: true }, requestId: 'one-1',
    });
    assert.equal(text, '好的');
    assert.deepEqual(seen, [{
        path: '/v1/chat/completions', auth: 'Bearer k-fixture',
        body: { messages: [{ role: 'user', content: '问' }], temperature: 0.2, stream: false, model: 'm-1', requestId: 'one-1' },
    }]);
    // 不是聊天：桌宠等聊天挂钩一个都不触发
    assert.deepEqual(hooked, []);
    // 聊天管线没有被拉进来
    assert.equal(Object.keys(require.cache).some(file => /[\\/]ipc[\\/]chatHandlers\.js$/.test(file)), false);
});

test('tool injection setting picks the route; settings may be handed in', async t => {
    silence(t);
    const { seen, url } = await upstream(t, (_call, res) => json(res, 200, answer([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])));
    const service = createVcpComplete({ readSettings: async () => { throw new Error('不该再读设置'); } });
    const text = await service.complete({
        messages: [{ role: 'user', content: 'q' }], model: 'm',
        settings: { vcpServerUrl: url, vcpApiKey: 'k', enableVcpToolInjection: true },
    });
    assert.equal(text, 'ab');
    assert.equal(seen[0].path, '/v1/chatvcp/completions');
    assert.match(seen[0].body.requestId, /^complete_[0-9a-f-]{36}$/);
});

test('failures throw: HTTP status, error payload, malformed reply, missing input', async t => {
    silence(t);
    const replies = [
        res => json(res, 503, { error: { message: '上游不可用' } }),
        res => json(res, 200, { error: { message: '模型拒绝', status: 429 } }),
        res => json(res, 200, { ok: true }),
    ];
    const { seen, url } = await upstream(t, (_call, res) => replies.shift()(res));
    const service = createVcpComplete({ readSettings: async () => ({ vcpServerUrl: url, vcpApiKey: 'k' }) });
    const send = () => service.complete({ messages: [{ role: 'user', content: 'q' }], model: 'm' });
    await assert.rejects(send(), error => error.status === 503 && error.message === 'HTTP 503：上游不可用');
    await assert.rejects(send(), error => error.status === 429 && /模型拒绝/.test(error.message));
    await assert.rejects(send(), /未返回有效回复/);
    await assert.rejects(service.complete({ messages: [], model: 'm' }), /messages/);
    await assert.rejects(service.complete({ messages: [{ role: 'user', content: 'q' }] }), /model/);
    await assert.rejects(createVcpComplete({ readSettings: async () => ({}) }).complete({ messages: [{ role: 'user', content: 'q' }], model: 'm' }), /VCP 服务器 URL/);
    assert.equal(seen.length, 3);
});

test('abort closes the request; interrupt asks the server with the same requestId', async t => {
    silence(t);
    let arrived;
    const waiting = new Promise(resolve => { arrived = resolve; });
    const { seen, url } = await upstream(t, (call, res) => {
        if (call.path === '/v1/interrupt') return json(res, call.body.requestId === 'refused' ? 500 : 200, { message: 'ok' });
        arrived(); // 聊天请求挂着不答
    });
    const service = createVcpComplete({ readSettings: async () => ({ vcpServerUrl: url, vcpApiKey: 'k' }) });
    const controller = new AbortController();
    const pending = service.complete({ messages: [{ role: 'user', content: 'q' }], model: 'm', requestId: 'job-9', signal: controller.signal });
    await waiting;
    assert.equal(await service.interrupt('job-9'), true);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual(seen.at(-1), { path: '/v1/interrupt', auth: 'Bearer k', body: { requestId: 'job-9' } });
    assert.equal(await service.interrupt('refused'), false);
    await assert.rejects(service.complete({ messages: [{ role: 'user', content: 'q' }], model: 'm', signal: controller.signal }), { name: 'AbortError' });
    assert.equal(seen.filter(call => call.path !== '/v1/interrupt').length, 1);
});

test('scholar dispatch sends its task through complete, with the agent identity and no history', async t => {
    silence(t);
    const { seen, url } = await upstream(t, (_call, res) => json(res, 200, answer('')));
    const readSettings = async () => ({ vcpServerUrl: url, vcpApiKey: 'k' });
    const prepare = createScholarDispatch({
        readSettings, readAgent: async () => ({ name: '学者', model: 'fixture-model', systemPrompt: '你是学者。' }),
        service: createVcpComplete({ readSettings }),
        resolveConversationContext: async () => ({ success: true, rules: [] }),
        expandWorkspacePlaceholders: async text => ({ success: true, text }),
    });
    const handle = await prepare({ agent: { id: 'scholar-a', name: '学者' }, messageId: 'scholar_job1' });
    await handle.send({ type: 'radar', taskId: 'ticket-1', criteria: '只要综述', papers: [{ id: 'p1', title: 'T1', abstract: 'A1' }] });
    assert.equal(seen.length, 1);
    const { body, path } = seen[0];
    assert.equal(path, '/v1/chat/completions');
    assert.equal(body.stream, false);
    assert.equal(body.model, 'fixture-model');
    assert.equal(body.requestId, 'scholar_job1');
    assert.deepEqual(body.messages.map(message => message.role), ['system', 'user']);
    assert.match(body.messages[1].content, /交卷 taskId：ticket-1/);
    assert.match(body.messages[1].content, /论文 ID：p1/);
    assert.deepEqual(body.vcpchatExtensions.requestContext, {
        requestId: 'scholar_job1', agentId: 'scholar-a', agentName: '学者', topicId: 'scholar_job1', ownerType: 'agent', isGroupMessage: false,
    });
    assert.equal(body.vcpchatExtensions.messageTimestampBindings[0].messageId, 'scholar_job1_input');
    assert.equal(await handle.interrupt(), true);
    assert.deepEqual(seen.at(-1).body, { requestId: 'scholar_job1' });
});
