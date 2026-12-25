'use strict';
const { createHmac, randomBytes } = require('node:crypto');
const http = require('node:http');
const { STREAM_LEVELS } = require('../streamSubscriptions');

const HOST = '127.0.0.1';
const LIMITS = Object.freeze({
    sockets: 16, // 已授权程序同时的 TCP 连接
    unverified: 4, // 还没出示有效令牌的 TCP 连接，另算；超过时断开最早的
    unverifiedFor: 2000, // 这样的连接最多留多久（毫秒）；正在等用户决定的除外
    watchers: 8, // 同时的 /events
    perGrant: 4, // 同一授权的 /events
    tails: 4, // 每个 /events 能带几条正文尾部
    body: 4096, // 请求正文字节
    buffered: 64 * 1024, // 对方收得太慢时最多替它攒多少，超过就断开
    refusedFor: 30000, // 用户拒绝后多久内不再询问（毫秒）
    perMinute: 1024 * 1024, // 每个 /events 每分钟最多发多少字节，超过就断开
});
const RUNS_EVERY_MS = 500;
const HEARTBEAT_MS = 15000;
const NAME = /[\p{C}\p{Zl}\p{Zp}\p{Quotation_Mark}]/gu; // 名称会显示在授权窗口的引号里，不许换行、改变方向或提前收尾

class HttpError extends Error {
    constructor(status, code) { super(code); this.status = status; this.code = code; }
}

/**
 * 供本机 CLI、经本机转发的移动端查看运行状态。默认不启动；只监听 127.0.0.1，除前两项外都要令牌。
 *   POST   /v1/grants  请求授权，由用户在 VChat 的窗口里决定
 *   GET    /v1/hello   证明自己就是写下连接信息的 VChat：?nonce=，回 HMAC-SHA256(key, nonce)
 *   DELETE /v1/grants  撤销自己
 *   GET    /v1/runs    当前状态（L1）和上次中断的回复
 *   GET    /v1/events  SSE：状态变化；?tail=消息ID 另带正文尾部（L2，须单独授权）
 *   POST   /v1/stop    停止一次运行，消息 ID、操作号、代际三项都要对上（须单独授权）
 */
function createAccessServer({ registry, grants, snapshot, refresh = async () => {}, stop, confirm, port = 0, limits = {}, logger = console, onChange = () => {},
    runsEveryMs = RUNS_EVERY_MS, now = Date.now }) {
    const limit = { ...LIMITS, ...limits };
    const watchers = new Set();
    const verified = new Set(), unverified = new Map(); // 连接 → 到点断开的定时器
    const key = randomBytes(32).toString('hex');
    let asking = false, closing = false, askAfter = -Infinity;

    const reply = (response, status, value) => {
        if (response.destroyed || response.headersSent) return;
        const body = JSON.stringify(value);
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff', connection: 'close' });
        response.end(body);
    };

    async function readJson(request) {
        let size = 0;
        const parts = [];
        for await (const part of request) {
            size += part.length;
            if (size > limit.body) throw new HttpError(413, 'BODY_TOO_LARGE');
            parts.push(part);
        }
        try {
            const value = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
            if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        } catch { /* 见下 */ }
        throw new HttpError(400, 'INVALID_JSON');
    }

    function forgive(socket) {
        clearTimeout(unverified.get(socket));
        unverified.delete(socket);
    }

    /** 没有令牌的连接不占授权程序的名额，也不许赖着不走。 */
    function admit(socket) {
        if (unverified.size >= limit.unverified) unverified.keys().next().value.destroy();
        unverified.set(socket, setTimeout(() => socket.destroy(), limit.unverifiedFor));
        socket.once('close', () => { forgive(socket); verified.delete(socket); });
    }

    function authorize(request) {
        const [, token] = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '') ?? [];
        const grant = token && grants.verify(token);
        if (!grant) throw new HttpError(401, 'UNAUTHORIZED');
        if (!verified.has(request.socket) && verified.size >= limit.sockets) throw new HttpError(429, 'TOO_MANY_CONNECTIONS');
        forgive(request.socket);
        verified.add(request.socket);
        return grant;
    }

    /** 网页能让浏览器访问本机端口：带来源的、主机名不是本机的一律不理。 */
    function refuseBrowsers({ headers }) {
        const { port: own } = server.address();
        if (headers.origin !== undefined || headers['sec-fetch-site'] !== undefined
            || ![`${HOST}:${own}`, `localhost:${own}`].includes(headers.host)) throw new HttpError(403, 'FORBIDDEN');
    }

    async function pair(request, response) {
        const { name, tail = false, stop: canStop = false } = await readJson(request);
        const label = typeof name === 'string' ? name.replace(NAME, '').trim() : '';
        if (!label || [...label].length > 40 || typeof tail !== 'boolean' || typeof canStop !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST');
        if (grants.full) throw new HttpError(409, 'TOO_MANY_GRANTS');
        if (asking || now() < askAfter) throw new HttpError(429, 'AUTHORIZATION_PENDING');
        asking = true;
        forgive(request.socket); // 等用户决定，同时只有一个
        let allowed = false;
        try { allowed = await confirm({ name: label, tail, stop: canStop }) === true; }
        finally { asking = false; }
        if (!allowed) { askAfter = now() + limit.refusedFor; throw new HttpError(403, 'DENIED'); }
        if (response.destroyed || closing) return; // 对方已经走了，不留下没人用的授权
        const { token, grant } = await grants.create({ name: label, tail, stop: canStop });
        onChange();
        reply(response, 201, { token, grant });
    }

    function watch(request, response, grant, url) {
        const tails = [...new Set(url.searchParams.getAll('tail'))];
        if (tails.length && !grant.tail) throw new HttpError(403, 'TAIL_NOT_GRANTED');
        if (tails.length > limit.tails) throw new HttpError(429, 'TOO_MANY_SUBSCRIPTIONS');
        if (watchers.size >= limit.watchers || [...watchers].filter(entry => entry.grantId === grant.id).length >= limit.perGrant) {
            throw new HttpError(429, 'TOO_MANY_CONNECTIONS');
        }
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff', connection: 'close' });
        const watcher = { grantId: grant.id, observing: new Map(), timer: null, due: 0, minute: now(), sent: 0 };

        const close = reason => {
            if (!watchers.delete(watcher)) return;
            clearTimeout(watcher.timer);
            clearInterval(watcher.heartbeat);
            unsubscribe();
            for (const observer of watcher.observing.values()) observer.unsubscribe();
            watcher.observing.clear();
            if (reason) logger.log?.(`[StreamRuntime] 外部连接已断开：${reason}`);
            response.destroy();
        };
        const write = (text, done) => {
            const size = Buffer.byteLength(text);
            if (now() - watcher.minute >= 60000) { watcher.minute = now(); watcher.sent = 0; }
            watcher.sent += size;
            if (watcher.sent > limit.perMinute) return close('byte-limit');
            if (response.writableLength + size > limit.buffered) return close('slow-reader');
            response.write(text, done);
        };
        const event = (type, value, done) => write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`, done);

        const sendRuns = () => {
            watcher.timer = null;
            watcher.due = now() + runsEveryMs;
            event('runs', snapshot());
        };
        const touch = () => { watcher.timer ??= setTimeout(sendRuns, Math.max(0, watcher.due - now())); };

        const sendTail = run => event('tail', { messageId: run.messageId, operationId: run.operationId, generation: run.generation, ...registry.tailOf(run) });

        /** 正文尾部沿用订阅层的 L2：每次一个在途包，写出去了才确认，对方慢只拖慢自己。 */
        function observe(run) {
            if (run.temporary || watcher.observing.has(run.messageId)) return; // 临时会话的正文不外传
            let writing = false, observer = null;
            observer = run.subscriptions.subscribe(run.messageId, packet => {
                if (writing) return; // 重发：上一份还在路上
                const acknowledge = () => {
                    writing = false;
                    observer.ack({ operationId: packet.operationId, generation: packet.generation, revision: packet.revision,
                        control: packet.type === 'control' ? packet.events.at(-1).seq : packet.control });
                };
                if (packet.type !== 'tail') { setImmediate(acknowledge); return; } // 状态由 runs 给出
                writing = true;
                event('tail', { messageId: run.messageId, operationId: run.operationId, generation: run.generation, length: packet.length, text: packet.text }, acknowledge);
            }, { level: STREAM_LEVELS.TAIL });
            if (!observer) return;
            watcher.observing.set(run.messageId, observer);
            if (observer.snapshot.tail.length) sendTail(run);
        }
        const unsubscribe = registry.subscribe((type, run) => {
            if (type === 'text') return;
            touch();
            if (!tails.includes(run.messageId)) return;
            if (type === 'open') setImmediate(() => { if (watchers.has(watcher) && registry.match(run)) observe(run); });
            else if (type === 'end') {
                const observer = watcher.observing.get(run.messageId);
                if (!observer) return;
                observer.unsubscribe();
                watcher.observing.delete(run.messageId);
                if (run.outcome === 'saved') sendTail(run); // 最后一段可能还没轮到
            }
        });

        watcher.close = close;
        watchers.add(watcher);
        response.on('close', () => close());
        watcher.heartbeat = setInterval(() => write(': \n\n'), HEARTBEAT_MS);
        sendRuns();
        for (const id of tails) { const run = registry.get(id); if (run && watchers.has(watcher)) observe(run); }
    }

    async function handle(request, response) {
        refuseBrowsers(request);
        const url = new URL(request.url, `http://${HOST}`), route = `${request.method} ${url.pathname}`;
        if (closing) throw new HttpError(503, 'CLOSING');
        if (route === 'POST /v1/grants') return pair(request, response);
        if (route === 'GET /v1/hello') {
            const nonce = url.searchParams.get('nonce') ?? '';
            if (!/^[0-9a-f]{32,128}$/.test(nonce)) throw new HttpError(400, 'INVALID_REQUEST');
            return reply(response, 200, { proof: createHmac('sha256', key).update(nonce).digest('hex') });
        }
        const grant = authorize(request);
        if (route === 'GET /v1/runs') {
            await refresh();
            return reply(response, 200, snapshot());
        }
        if (route === 'GET /v1/events') return watch(request, response, grant, url);
        if (route === 'DELETE /v1/grants') {
            await grants.revoke(grant.id);
            onChange();
            return reply(response, 200, { success: true });
        }
        if (route === 'POST /v1/stop') {
            if (!grant.stop) throw new HttpError(403, 'STOP_NOT_GRANTED');
            const target = await readJson(request);
            if (!grants.has(grant.id)) throw new HttpError(401, 'UNAUTHORIZED'); // 读请求期间被撤销
            // 核对和停止在同一同步段里，中间换不了代际。
            const run = registry.match(target);
            const result = run ? await stop(run) : { success: false, code: 'STALE_OPERATION' };
            return reply(response, result.success ? 200 : 409, result.success ? { success: true } : { success: false, code: result.code ?? 'STOP_FAILED' });
        }
        throw new HttpError(404, 'NOT_FOUND');
    }

    const server = http.createServer({ maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, (request, response) => {
        request.on('error', () => {});
        response.on('error', () => {});
        handle(request, response).catch(error => {
            if (!(error instanceof HttpError)) logger.warn('[StreamRuntime] 外部请求处理失败:', error?.message || error);
            reply(response, error.status ?? 500, { success: false, code: error.code && error.status ? error.code : 'INTERNAL' });
        });
    });
    server.on('connection', admit);
    server.headersTimeout = 5000;
    server.requestTimeout = 10000;

    return Object.freeze({
        listen: () => new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, HOST, () => { server.removeListener('error', reject); server.on('error', error => logger.warn('[StreamRuntime]', error.message)); resolve(server.address().port); });
        }),
        /** 撤销授权：它的连接当场断开。 */
        disconnect(grantId) { for (const watcher of [...watchers]) if (watcher.grantId === grantId) watcher.close('revoked'); },
        key,
        get connections() { return watchers.size; },
        async close() {
            closing = true;
            for (const watcher of [...watchers]) watcher.close();
            if (!server.listening) return;
            await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        },
    });
}

module.exports = { createAccessServer, LIMITS, HOST };
